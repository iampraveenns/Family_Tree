import mongoose from 'mongoose';
import { config } from './index.ts';
import { logger } from '../utils/logger.ts';

export type DatabaseProvider = 'atlas' | 'in-memory' | 'external' | 'disconnected';

interface DatabaseStatus {
  isConnected: boolean;
  readyState: number;
  provider: DatabaseProvider;
  host?: string;
  name?: string;
}

export function redactMongoUris(message: string): string {
  return message.replace(/mongodb(?:\+srv)?:\/\/[^\s'"`<>]+/gi, '[REDACTED_MONGODB_URI]');
}

class Database {
  private static instance: Database;
  private isConnecting = false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private memoryServer: any = null;
  private fallbackReason: string | null = null;
  private lastConnectionError: string | null = null;

  private constructor() {
    mongoose.set('bufferCommands', false);
    this.setupListeners();
  }

  public static getInstance(): Database {
    if (!Database.instance) {
      Database.instance = new Database();
    }
    return Database.instance;
  }

  private setupListeners(): void {
    mongoose.connection.on('connected', () => {
      logger.info({ db: mongoose.connection.name }, 'MongoDB connected successfully');
    });

    mongoose.connection.on('error', (err) => {
      if (mongoose.connection.readyState === 1) {
        logger.warn({ err: redactMongoUris(err.message) }, 'MongoDB connection warning');
      }
    });

    mongoose.connection.on('disconnected', () => {
      logger.info('MongoDB disconnected');
    });
  }

  private async connectMemoryServer(): Promise<boolean> {
    try {
      const { MongoMemoryServer } = await import('mongodb-memory-server');
      this.memoryServer = await MongoMemoryServer.create({
        instance: {
          dbName: 'familyroots',
        },
      });
      const memoryUri = this.memoryServer.getUri();
      logger.info('Embedded MongoDB Memory Server active. Connecting Mongoose...');
      await mongoose.connect(memoryUri);
      this.isConnecting = false;
      return true;
    } catch (memErr: unknown) {
      this.isConnecting = false;
      const errorObj = memErr instanceof Error ? memErr : new Error('MongoDB Memory Server initialization error');
      errorObj.message = redactMongoUris(errorObj.message);
      logger.error({ error: errorObj.message }, 'Failed to initialize MongoDB Memory Server');
      throw errorObj;
    }
  }

  public async connect(): Promise<boolean> {
    if (mongoose.connection.readyState === 1) {
      return true;
    }

    if (this.isConnecting) {
      return false;
    }

    this.isConnecting = true;

    const mongoUri = (process.env.MONGODB_URI || '').trim();
    const nodeEnv = (process.env.NODE_ENV || config.NODE_ENV || 'development').trim().toLowerCase();

    if (!mongoUri) {
      if (nodeEnv === 'production') {
        this.isConnecting = false;
        const missingUriError = new Error(
          'MONGODB_URI environment variable is required in production. Startup aborted.'
        );
        logger.error({ error: missingUriError.message }, 'Missing required MONGODB_URI in production');
        throw missingUriError;
      }

      if (nodeEnv !== 'development' && nodeEnv !== 'test') {
        this.isConnecting = false;
        const missingUriError = new Error(
          `MONGODB_URI environment variable is required when NODE_ENV=${nodeEnv}. Startup aborted.`
        );
        logger.error({ error: missingUriError.message }, 'Missing required MONGODB_URI');
        throw missingUriError;
      }

      logger.info('MONGODB_URI is not configured; bootstrapping embedded MongoDB Memory Server for local development/tests...');
      this.fallbackReason = null;
      this.lastConnectionError = null;
      return this.connectMemoryServer();
    }

    // Attempt connecting to explicitly configured external MongoDB cluster (no silent fallback)
    try {
      logger.info('Connecting to external MongoDB cluster configured via MONGODB_URI...');
      await mongoose.connect(mongoUri, {
        serverSelectionTimeoutMS: 10000,
        connectTimeoutMS: 10000,
      });
      this.isConnecting = false;
      this.fallbackReason = null;
      this.lastConnectionError = null;
      return true;
    } catch (err: unknown) {
      this.isConnecting = false;
      const errorObj = err instanceof Error ? err : new Error(String(err));
      errorObj.message = redactMongoUris(errorObj.message);

      const serverErrors: Array<{ server: string; error: string }> = [];
      const reason = (err as { reason?: { servers?: Map<string, { error?: Error }> } })?.reason;
      if (reason?.servers && typeof reason.servers.entries === 'function') {
        for (const [serverAddr, desc] of reason.servers.entries()) {
          if (desc?.error?.message) {
            serverErrors.push({
              server: serverAddr,
              error: redactMongoUris(`${desc.error.name || 'Error'}: ${desc.error.message}`),
            });
          }
        }
      }

      const errorSummary = `${errorObj.name}: ${errorObj.message}${
        serverErrors.length > 0 ? ` (${serverErrors.map((s) => s.error).join('; ')})` : ''
      }`;
      this.lastConnectionError = redactMongoUris(errorSummary);

      logger.error(
        {
          errorName: errorObj.name,
          errorMessage: errorObj.message,
          ...(serverErrors.length > 0 ? { serverErrors } : {}),
        },
        'Failed to connect to external MongoDB cluster'
      );
      throw errorObj;
    }
  }

  public async connectMemoryFallback(reason: string): Promise<boolean> {
    const nodeEnv = (process.env.NODE_ENV || config.NODE_ENV || 'development').trim().toLowerCase();
    if (nodeEnv === 'production') {
      throw new Error('In-memory MongoDB fallback is disabled in production.');
    }
    if (mongoose.connection.readyState === 1) {
      return true;
    }
    if (this.isConnecting) {
      return false;
    }
    this.isConnecting = true;
    const sanitizedReason = redactMongoUris(reason);
    this.fallbackReason = sanitizedReason;
    this.lastConnectionError = sanitizedReason;
    logger.warn(
      { reason: sanitizedReason },
      'Falling back to embedded MongoDB Memory Server after external MongoDB connection failure'
    );
    return this.connectMemoryServer();
  }

  public async disconnect(): Promise<void> {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
      logger.info('MongoDB connection closed');
    }
    if (this.memoryServer) {
      await this.memoryServer.stop();
      this.memoryServer = null;
      logger.info('Embedded MongoDB Memory Server stopped');
    }
    this.fallbackReason = null;
    this.lastConnectionError = null;
  }

  private resolveProvider(isConnected: boolean): DatabaseProvider {
    if (!isConnected) {
      return 'disconnected';
    }

    const activeHosts: string[] = [];
    if (mongoose.connection.host) {
      activeHosts.push(mongoose.connection.host);
    }

    try {
      const client =
        typeof mongoose.connection.getClient === 'function'
          ? (mongoose.connection.getClient() as {
              options?: { srvHost?: string; hosts?: Array<{ host?: string; toString?: () => string }> };
              topology?: { description?: { servers?: Map<string, unknown> } };
            })
          : undefined;

      if (client?.options?.srvHost) {
        activeHosts.push(client.options.srvHost);
      }
      if (Array.isArray(client?.options?.hosts)) {
        for (const h of client.options.hosts) {
          if (h?.host) activeHosts.push(h.host);
          else if (typeof h?.toString === 'function') activeHosts.push(h.toString());
        }
      }
      const serversMap = client?.topology?.description?.servers;
      if (serversMap && typeof serversMap.keys === 'function') {
        for (const addr of serversMap.keys()) {
          activeHosts.push(addr);
        }
      }
    } catch {
      // Ignore if underlying MongoClient topology is unavailable
    }

    const normalizedHosts = activeHosts.map((h) => h.toLowerCase());
    if (normalizedHosts.some((h) => /\.mongodb\.net(?::\d+)?$/i.test(h))) {
      return 'atlas';
    }

    if (this.memoryServer !== null) {
      return 'in-memory';
    }

    const isLoopback =
      normalizedHosts.length > 0 &&
      normalizedHosts.every((h) => /^(?:127\.0\.0\.1|localhost|::1|\[::1\])(?::\d+)?$/.test(h));
    if (isLoopback) {
      return 'in-memory';
    }

    return 'external';
  }

  public getStatus(): DatabaseStatus {
    const isConnected = mongoose.connection.readyState === 1;
    const dbName = isConnected
      ? mongoose.connection.db?.databaseName || mongoose.connection.name || undefined
      : undefined;

    return {
      isConnected,
      readyState: mongoose.connection.readyState,
      provider: this.resolveProvider(isConnected),
      host: isConnected ? mongoose.connection.host || undefined : undefined,
      name: dbName,
    };
  }

  public getDiagnostics() {
    const status = this.getStatus();
    const configuredExternalUri = Boolean((process.env.MONGODB_URI || '').trim());
    return {
      ...status,
      configuredExternalUri,
      fallbackActive: status.isConnected && status.provider === 'in-memory' && configuredExternalUri,
      fallbackReason: this.fallbackReason,
      lastConnectionError: this.lastConnectionError,
    };
  }
}

export const database = Database.getInstance();
