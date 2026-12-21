import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import swaggerUi from 'swagger-ui-express';
import yaml from 'js-yaml';

import { env } from './config/env.js';
import { prisma } from './config/database.js';
import { redis } from './config/redis.js';
import { errorHandler } from './middleware/errorHandler.js';
import { NotFoundError } from './utils/errors.js';
import apiRoutes from './routes/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const openApiPath = path.resolve(__dirname, '../openapi.yaml');
const openApiSpec = yaml.load(fs.readFileSync(openApiPath, 'utf8'));

export function createApp() {
  const app = express();

  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          scriptSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:'],
        },
      },
    })
  );

  app.use(
    cors({
      origin: env.CORS_ORIGIN === '*' ? true : env.CORS_ORIGIN.split(',').map((s) => s.trim()),
      credentials: true,
    })
  );

  const limiter = rateLimit({
    windowMs: 60 * 1000,
    max: env.NODE_ENV === 'production' ? 1000 : 5000,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.path === '/health' || req.path.startsWith('/docs'),
  });
  app.use(limiter);

  // Capture rawBody for HMAC-SHA256 webhook verification
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        req.rawBody = buf.toString('utf8');
      },
    })
  );

  app.get('/health/live', (_req, res) => {
    res.status(200).json({
      status: 'alive',
      service: 'tomato-live',
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/health', async (_req, res) => {
    const withTimeout = (fn, ms = 1500) => {
      const p = Promise.resolve().then(fn);
      p.catch(() => {});
      return Promise.race([
        p,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Health check timeout')), ms)),
      ]);
    };

    const checks = { database: 'down', redis: 'down' };
    try {
      await withTimeout(() => prisma.$queryRaw`SELECT 1`);
      checks.database = 'up';
    } catch {
      checks.database = 'down';
    }
    try {
      const pong = await withTimeout(() => redis.ping());
      checks.redis = pong === 'PONG' ? 'up' : 'down';
    } catch {
      checks.redis = 'down';
    }

    const healthy = checks.database === 'up' && checks.redis === 'up';
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      service: 'tomato-live',
      timestamp: new Date().toISOString(),
      checks,
    });
  });

  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use('/api', apiRoutes);

  app.use((req, _res, next) => {
    next(new NotFoundError(`Route ${req.method} ${req.originalUrl} not found`, 'ROUTE_NOT_FOUND'));
  });

  app.use(errorHandler);

  return app;
}

export default createApp;
