import compression from 'compression';
import cors from 'cors';
import express, { Router, type Express, type Request } from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { config } from './config';
import { env } from './config/env';
import { pool } from './db/pool';
import { errorHandler, limiter, notFound, REQUEST_ID_HEADER, requestId } from './http/middleware';
import { logger } from './lib/logger';
import { filesRouter } from './modules/files';
import { mountDocs } from './openapi';
import { apiRouter } from './routes';

function healthRouter(): Router {
  const r = Router();
  r.get('/', (_req, res) => {
    res.json({ success: true, status: 200, message: 'ok', data: { uptime: Math.round(process.uptime()) } });
  });
  r.get('/ready', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ success: true, status: 200, message: 'ready', data: { database: 'up' } });
    } catch {
      res.status(503).json({ success: false, status: 503, message: 'database unavailable', data: null, error: { code: 'SERVICE_UNAVAILABLE' } });
    }
  });
  return r;
}

/* Builds the app (no listening, no jobs), so tests can drive it. */
export function createApp(): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);

  app.use(requestId);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as Request & { id: string }).id,
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
      /* Query strings and paths may hold tokens (file links): only the route, never the full URL, is logged. */
      serializers: {
        req: (r: { id: string; method: string; url: string }) => ({ id: r.id, method: r.method, path: r.url.split('?')[0]!.replace(/\/files\/[^/]+/, '/files/[link]') }),
        res: (r: { statusCode: number }) => ({ status: r.statusCode }),
      },
    }),
  );
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-site' } }));
  app.use(
    cors({
      origin: (origin, cb) => cb(null, !origin || env.corsOrigins.includes(origin)),
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', REQUEST_ID_HEADER, 'X-Resume-Token'],
      exposedHeaders: [REQUEST_ID_HEADER, 'Content-Disposition'],
      maxAge: 600,
    }),
  );
  app.use(compression());
  app.use(`${config.apiPrefix}/health`, healthRouter());
  app.use(limiter(config.rateLimit.max));
  app.use(express.json({ limit: '1mb' }));

  if (config.apiDocs) mountDocs(app);
  app.use(config.apiPrefix, filesRouter());
  app.use(config.apiPrefix, apiRouter());

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
