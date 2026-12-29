import fs from 'fs';
import path from 'path';
import express, { Express, Request } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { requestLogger, sanitizeUrlForLogs } from './middleware/requestLogger.ts';
import { standardLimiter, authLimiter } from './middleware/rateLimiter.ts';
import { authenticate } from './middleware/auth.ts';
import { errorHandler } from './middleware/errorHandler.ts';
import { NotFoundError } from './utils/errors.ts';
import { logger } from './utils/logger.ts';
import apiRouter from './routes/index.ts';
import { config } from './config/index.ts';

export interface CreateAppOptions {
  serveStatic?: boolean;
  distDir?: string;
}

export interface StaticDirResolution {
  distPath: string;
  assetsDir: string;
  indexHtmlPath: string;
  distExists: boolean;
  assetsDirExists: boolean;
  indexHtmlExists: boolean;
  checkedPaths: string[];
}

/**
 * Resolves Vite's built output directory reliably whether running from source (`tsx server.ts`)
 * or bundled into CommonJS (`node dist/server.cjs`) from any working directory.
 */
export function resolveStaticDistDir(explicitDistDir?: string): StaticDirResolution {
  const candidates: string[] = [];

  if (explicitDistDir) {
    candidates.push(path.resolve(explicitDistDir));
  } else {
    if (typeof __dirname === 'string' && __dirname) {
      // When bundled as dist/server.cjs, __dirname IS dist/
      candidates.push(path.resolve(__dirname));
      candidates.push(path.resolve(__dirname, 'dist'));
    }
    candidates.push(path.resolve(process.cwd(), 'dist'));
  }

  const checkedPaths = Array.from(new Set(candidates));

  let selectedDist = checkedPaths[0] || path.resolve(process.cwd(), 'dist');
  for (const candidate of checkedPaths) {
    if (fs.existsSync(path.join(candidate, 'index.html'))) {
      selectedDist = candidate;
      break;
    }
  }

  const assetsDir = path.join(selectedDist, 'assets');
  const indexHtmlPath = path.join(selectedDist, 'index.html');

  return {
    distPath: selectedDist,
    assetsDir,
    indexHtmlPath,
    distExists: fs.existsSync(selectedDist),
    assetsDirExists: fs.existsSync(assetsDir),
    indexHtmlExists: fs.existsSync(indexHtmlPath),
    checkedPaths,
  };
}

function isSameOriginRequest(origin: string, req: Request): boolean {
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const forwardedHost = (req.headers['x-forwarded-host'] as string | undefined)
      ?.split(',')[0]
      ?.trim()
      .toLowerCase();
    const host = req.get('host')?.toLowerCase();
    return Boolean(originHost && (originHost === forwardedHost || originHost === host));
  } catch {
    return false;
  }
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  const shouldServeStatic = options.serveStatic ?? false;
  const staticInfo = shouldServeStatic ? resolveStaticDistDir(options.distDir) : null;

  // Trust bounded reverse proxy hops (default 2 in production: Cloudflare -> Render -> Express)
  const rawTrustProxy = Number(process.env.TRUST_PROXY_HOPS);
  const trustProxyHops =
    Number.isInteger(rawTrustProxy) && rawTrustProxy >= 0 && rawTrustProxy <= 5
      ? rawTrustProxy
      : process.env.NODE_ENV === 'production'
        ? 2
        : 1;
  app.set('trust proxy', trustProxyHops);

  // Security Headers
  app.use(
    helmet({
      contentSecurityPolicy:
        process.env.NODE_ENV === 'production'
          ? {
              directives: {
                defaultSrc: ["'self'"],
                scriptSrc: ["'self'", "'unsafe-inline'"],
                styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
                fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
                imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
                mediaSrc: ["'self'", 'blob:', 'data:'],
                connectSrc: ["'self'"],
              },
            }
          : false, // Vite dev server compatibility in development
      crossOriginEmbedderPolicy: false,
      crossOriginOpenerPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );

  // Allow framing for the application UI in preview environments while preserving X-Frame-Options on API endpoints
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api')) {
      res.removeHeader('X-Frame-Options');
    }
    next();
  });

  // Production static assets (/assets/*) mounted BEFORE CORS, auth, rate limiting, SPA fallback, and JSON errorHandler
  if (staticInfo) {
    logger.info(
      {
        distPath: staticInfo.distPath,
        assetsDir: staticInfo.assetsDir,
        distExists: staticInfo.distExists,
        assetsDirExists: staticInfo.assetsDirExists,
        indexHtmlExists: staticInfo.indexHtmlExists,
        checkedPaths: staticInfo.checkedPaths,
      },
      'Resolved production static asset directory'
    );

    if (!staticInfo.distExists || !staticInfo.assetsDirExists || !staticInfo.indexHtmlExists) {
      logger.warn(
        {
          distPath: staticInfo.distPath,
          missingAssetsDir: staticInfo.assetsDirExists ? null : staticInfo.assetsDir,
          missingIndexHtml: staticInfo.indexHtmlExists ? null : staticInfo.indexHtmlPath,
        },
        'Production frontend bundle is incomplete; verify vite build output directory'
      );
    }

    // Never expose the bundled backend server or source maps stored inside dist/
    app.use((req, res, next) => {
      const lowerPath = req.path.toLowerCase();
      if (lowerPath === '/server.cjs' || lowerPath === '/server.cjs.map' || lowerPath.endsWith('.map')) {
        res.status(404).type('text/plain').send('Not found');
        return;
      }
      next();
    });

    app.use(
      '/assets',
      express.static(staticInfo.assetsDir, {
        fallthrough: true,
        index: false,
        dotfiles: 'ignore',
        maxAge: '1y',
        immutable: true,
      })
    );

    // Explicit 404 for missing /assets/* files (never fall through to SPA fallback or 500 JSON handler)
    app.use('/assets', (req, res) => {
      const sanitizedPath = sanitizeUrlForLogs(req.originalUrl || req.path);
      const requestedRel = req.path.replace(/^\/+/, '');
      const candidatePath = path.resolve(staticInfo.assetsDir, requestedRel);
      const withinAssets =
        candidatePath === staticInfo.assetsDir ||
        candidatePath.startsWith(staticInfo.assetsDir + path.sep);

      logger.warn(
        {
          path: sanitizedPath,
          assetsDir: staticInfo.assetsDir,
          missingAssetPath: withinAssets ? candidatePath : 'outside_assets_dir',
        },
        'Requested static asset not found'
      );
      res.status(404).type('text/plain').send('Asset not found');
    });
  }

  // CORS Configuration (scoped to API & auth routes so static assets are never rejected with 500)
  const extraAllowedOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((item) => item.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const allowedOrigins = Array.from(
    new Set([
      config.CLIENT_URL.replace(/\/+$/, ''),
      'https://familyweb.in',
      'https://www.familyweb.in',
      'http://localhost:3000',
      'http://localhost:5173',
      ...extraAllowedOrigins,
    ])
  );

  const apiCors = cors((req, callback) => {
    const origin = req.headers.origin;
    if (
      !origin ||
      allowedOrigins.includes(origin) ||
      isSameOriginRequest(origin, req as Request) ||
      process.env.NODE_ENV !== 'production'
    ) {
      callback(null, {
        origin: true,
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
      });
    } else {
      callback(new Error('CORS policy does not allow access from origin'));
    }
  });

  app.use('/api', apiCors);
  app.use(['/access/masteradmin', '/masterlogin', '/auth/masterlogin', '/auth/masteradmin'], apiCors);

  // Request body parsing
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  // Request logging
  app.use(requestLogger);

  // API rate limiting
  app.use('/api', standardLimiter);

  // Global authentication extractor (populates req.user if Bearer token present)
  app.use(authenticate);

  // Master Admin direct API login routing (/access/masteradmin, /masterlogin, /auth/masterlogin, /auth/masteradmin)
  app.all(['/access/masteradmin', '/masterlogin', '/auth/masterlogin', '/auth/masteradmin'], (req, res, next) => {
    const hasQueryCreds = Boolean(req.query?.email || req.query?.identifier || req.query?.password);
    if (req.method === 'POST' || (req.method === 'GET' && hasQueryCreds)) {
      return authLimiter(req, res, (limitErr?: any) => {
        if (limitErr) return next(limitErr);
        import('./controllers/authController.ts')
          .then(({ authController }) => {
            authController.masterLogin(req, res, next);
          })
          .catch(next);
      });
    }
    next();
  });

  // API Routes
  app.use('/api', apiRouter);

  // 404 handler for unmatched API routes
  app.use('/api/*', (req, res, next) => {
    next(new NotFoundError(`Endpoint ${req.method} ${req.originalUrl} not found on this server`));
  });

  // Production root static files & SPA fallback (mounted before JSON errorHandler)
  if (staticInfo) {
    app.use(
      express.static(staticInfo.distPath, {
        index: false,
        dotfiles: 'ignore',
      })
    );

    app.get('*', (req, res) => {
      if (req.path.startsWith('/assets/')) {
        res.status(404).type('text/plain').send('Asset not found');
        return;
      }
      if (!staticInfo.indexHtmlExists) {
        logger.warn(
          { indexHtmlPath: staticInfo.indexHtmlPath, path: sanitizeUrlForLogs(req.originalUrl || req.path) },
          'SPA fallback index.html not found'
        );
        res.status(404).type('text/plain').send('Frontend bundle not found');
        return;
      }
      res.sendFile(staticInfo.indexHtmlPath, (err) => {
        if (err && !res.headersSent) {
          logger.warn(
            { indexHtmlPath: staticInfo.indexHtmlPath, errMessage: err.message },
            'Failed to send SPA index.html'
          );
          res.status(404).type('text/plain').send('Frontend bundle not found');
        }
      });
    });
  }

  // Centralized Error Handling Middleware
  app.use(errorHandler);

  return app;
}

export const app = createApp();
