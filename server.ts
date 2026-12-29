import dns from 'dns';
import net from 'net';
import tls from 'tls';
import { createServer as createViteServer } from 'vite';
import { createApp } from './server/src/app.ts';
import { database } from './server/src/config/database.ts';
import { logger } from './server/src/utils/logger.ts';

const PORT = Number(process.env.PORT) || 3000;

async function probeSocket(host: string, port: number, useTls: boolean, timeoutMs = 2500): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };

    const socket = useTls
      ? tls.connect({ host, port, servername: host, timeout: timeoutMs }, () => finish(true))
      : net.connect({ host, port, timeout: timeoutMs }, () => finish(true));

    socket.on('timeout', () => finish(false));
    socket.on('error', () => finish(false));
  });
}

async function isConfiguredMongoReachable(): Promise<boolean> {
  const rawUri = (process.env.MONGODB_URI || '').trim();
  if (!rawUri) return true; // Local MongoMemoryServer fallback does not need network probe

  try {
    if (rawUri.startsWith('mongodb+srv://')) {
      const parsed = new URL(rawUri.replace(/^mongodb\+srv:\/\//i, 'https://'));
      const records = await dns.promises.resolveSrv(`_mongodb._tcp.${parsed.hostname}`);
      if (!records.length) return false;
      return await probeSocket(records[0].name, records[0].port || 27017, true);
    }

    if (rawUri.startsWith('mongodb://')) {
      const parsed = new URL(rawUri.replace(/^mongodb:\/\//i, 'http://'));
      const host = parsed.hostname;
      const port = Number(parsed.port) || 27017;
      const useTls =
        parsed.searchParams.get('tls') === 'true' ||
        parsed.searchParams.get('ssl') === 'true';
      if (!host) return true;
      return await probeSocket(host, port, useTls);
    }
  } catch {
    return false;
  }

  return true;
}

async function initializeDatabaseState(): Promise<void> {
  const isProduction = (process.env.NODE_ENV || '').trim().toLowerCase() === 'production';

  // Production safety: never auto-seed or auto-migrate existing MongoDB Atlas data on server startup.
  if (isProduction) {
    logger.info('Production mode: skipping automatic seed and migration hooks on startup.');
    return;
  }

  // Dynamic data architecture: Family trees build dynamically from real user accounts.
  logger.info('Dynamic data architecture active: No hardcoded trees seeded.');

  // Initialize three-tier authentication and MongoDB tenant synchronization (non-production only)
  try {
    const { authService } = await import('./server/src/services/authService.ts');
    await authService.ensureThreeTierSeed();
    logger.info('Three-tier authentication & MongoDB tenant data verified and ready.');
  } catch (demoErr) {
    logger.info({ demoErr }, 'Three-tier initialization note');
  }

  // Run idempotent memory type migration hook (non-production only; non-exiting, keeps MongoDB connected)
  try {
    const { runMemoryTypeMigration } = await import('./server/src/services/memoryTypeMigration.ts');
    await runMemoryTypeMigration();
  } catch (migErr) {
    logger.warn({ migErr }, 'Memory type migration encountered an issue, proceeding...');
  }
}

async function bootstrap() {
  const isProduction = process.env.NODE_ENV === 'production';
  const app = createApp({ serveStatic: isProduction });
  let dbInitialized = false;
  let reconnectTimer: ReturnType<typeof setInterval> | null = null;

  const connectAndInitialize = async (): Promise<boolean> => {
    const connected = await database.connect();
    if (connected && !dbInitialized) {
      dbInitialized = true;
      await initializeDatabaseState();
    }
    return connected;
  };

  if (isProduction) {
    await connectAndInitialize();
  } else {
    let connected = false;
    const hasConfiguredMongoUri = Boolean((process.env.MONGODB_URI || '').trim());

    try {
      connected = await connectAndInitialize();
    } catch (err: unknown) {
      const errorObj = err instanceof Error ? err : new Error(String(err));
      const redactedMsg = `${errorObj.name}: ${errorObj.message}`;
      logger.error(
        { errorName: errorObj.name, errorMessage: errorObj.message },
        'External MongoDB connection attempt failed during startup; initiating in-memory fallback'
      );

      if (hasConfiguredMongoUri) {
        try {
          connected = await database.connectMemoryFallback(redactedMsg);
          if (connected && !dbInitialized) {
            dbInitialized = true;
            await initializeDatabaseState();
          }
        } catch (fallbackErr: unknown) {
          const fbMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
          logger.error({ error: fbMsg }, 'Embedded MongoDB Memory Server fallback also failed');
          connected = false;
        }
      }
    }

    if (!connected && !reconnectTimer) {
      reconnectTimer = setInterval(() => {
        if (database.getStatus().isConnected) {
          if (reconnectTimer) {
            clearInterval(reconnectTimer);
            reconnectTimer = null;
          }
          return;
        }
        void isConfiguredMongoReachable().then((canReach) => {
          if (!canReach) return;
          void connectAndInitialize()
            .then((reconnected) => {
              if (reconnected && reconnectTimer) {
                clearInterval(reconnectTimer);
                reconnectTimer = null;
              }
            })
            .catch(() => {
              // Keep monitoring in dev mode
            });
        });
      }, 15000);
    }
  }

  // In development, hook Vite middleware for SPA serving and hot compilation
  if (!isProduction) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
    logger.info('Vite development middleware mounted');
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    logger.info(`FamilyRoots unified application running on http://0.0.0.0:${PORT}`);
  });

  const shutdown = async (signal: string) => {
    logger.info(`${signal} signal received: gracefully terminating server`);
    if (reconnectTimer) {
      clearInterval(reconnectTimer);
      reconnectTimer = null;
    }
    server.close(async () => {
      await database.disconnect();
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

bootstrap().catch((err) => {
  const safeMessage = err instanceof Error ? err.message : String(err);
  logger.error({ error: safeMessage }, 'Failed to start FamilyRoots application server');
  process.exit(1);
});
