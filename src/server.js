import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { disconnectDatabase } from './config/database.js';
import { disconnectRedis } from './config/redis.js';
import { closeDispatchQueue } from './queues/dispatch.queue.js';
import { trackingGateway } from './modules/tracking/tracking.gateway.js';
import { startDispatchWorker } from './workers/dispatch.worker.js';

export function bootServer({ registerSignals = true } = {}) {
  const app = createApp();

  const server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, env: env.NODE_ENV }, 'Tomato Live API server listening');
  });

  let worker = null;
  if (env.EMBEDDED_WORKER) {
    try {
      worker = startDispatchWorker();
      logger.info('Embedded dispatch worker started inside API process');
    } catch (err) {
      logger.error({ err }, 'Failed to start embedded dispatch worker');
      worker = null;
    }
  }

  let shuttingDown = false;
  async function shutdown(signal, exitFn = (code) => process.exit(code)) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Graceful shutdown initiated');

    const forceExitTimer = setTimeout(() => {
      logger.error('Forced shutdown after timeout');
      exitFn(1);
    }, 10000);
    forceExitTimer.unref();

    try {
      await new Promise((resolve) => server.close(() => resolve()));
    } catch (err) {
      logger.error({ err, step: 'server.close' }, 'Error closing HTTP server');
    }

    const cleanupSteps = [
      ...(worker ? [['worker.close', () => worker.close()]] : []),
      ['trackingGateway.close', () => trackingGateway.close()],
      ['closeDispatchQueue', () => closeDispatchQueue()],
      ['disconnectRedis', () => disconnectRedis()],
      ['disconnectDatabase', () => disconnectDatabase()],
    ];

    for (const [name, fn] of cleanupSteps) {
      try {
        await fn();
      } catch (err) {
        logger.error({ err, step: name }, 'Error during graceful shutdown');
      }
    }

    clearTimeout(forceExitTimer);
    logger.info('Shutdown complete');
    exitFn(0);
  }

  if (registerSignals) {
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  }

  return { app, server, worker, shutdown };
}

const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith('server.js') || process.argv[1].endsWith('server'));

if (isDirectRun) {
  bootServer();
}
