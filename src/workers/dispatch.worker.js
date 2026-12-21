import { Worker } from 'bullmq';
import { createBullMQConnection, disconnectRedis } from '../config/redis.js';
import { disconnectDatabase } from '../config/database.js';
import { logger } from '../config/logger.js';
import { DISPATCH_QUEUE_NAME, closeDispatchQueue } from '../queues/dispatch.queue.js';
import { processDispatchOrder, processExpireOffer } from '../modules/dispatch/dispatch.service.js';
import { flushDispatchOutbox, purgePublishedOutbox } from '../modules/dispatch/outbox.service.js';

export function startDispatchWorker() {
  const workerConnection = createBullMQConnection('dispatch-worker');
  const worker = new Worker(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      if (job.name === 'dispatch-order') {
        return processDispatchOrder(job.data);
      }
      if (job.name === 'expire-offer') {
        return processExpireOffer(job.data);
      }
      logger.warn({ jobName: job.name, jobId: job.id }, 'Unknown dispatch job name');
      return null;
    },
    {
      connection: workerConnection,
      concurrency: 10,
    }
  );

  const outboxTimer = setInterval(() => {
    flushDispatchOutbox().catch((err) => {
      logger.warn({ err }, 'Outbox publisher sweep failed');
    });
  }, 5000);
  outboxTimer.unref();

  const purgeTimer = setInterval(() => {
    purgePublishedOutbox().catch((err) => {
      logger.warn({ err }, 'Outbox retention purge failed');
    });
  }, 60 * 60 * 1000);
  purgeTimer.unref();

  const originalClose = worker.close.bind(worker);
  let closed = false;
  worker.close = async (force) => {
    if (closed) return;
    closed = true;
    clearInterval(outboxTimer);
    clearInterval(purgeTimer);
    await originalClose(force);
    try {
      await workerConnection.quit();
    } catch {
      workerConnection.disconnect();
    }
  };

  worker.on('completed', (job, result) => {
    logger.debug({ jobId: job.id, jobName: job.name, result }, 'Dispatch job completed');
  });

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, jobName: job?.name, err }, 'Dispatch job failed');
  });

  worker.on('error', (err) => {
    logger.warn({ err }, 'Dispatch worker error');
  });

  return worker;
}

// Run standalone when executed directly via `npm run worker`
const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith('dispatch.worker.js') || process.argv[1].endsWith('dispatch.worker'));

if (isDirectRun) {
  const worker = startDispatchWorker();
  logger.info('Tomato Live dispatch worker started');

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down dispatch worker...');

    const forceExitTimer = setTimeout(() => {
      logger.error({ signal }, 'Forced worker shutdown after 10s timeout');
      process.exit(1);
    }, 10000);
    forceExitTimer.unref();

    const steps = [
      ['worker.close', () => worker.close()],
      ['closeDispatchQueue', () => closeDispatchQueue()],
      ['disconnectRedis', () => disconnectRedis()],
      ['disconnectDatabase', () => disconnectDatabase()],
    ];

    for (const [name, fn] of steps) {
      try {
        await fn();
      } catch (err) {
        logger.error({ err, step: name }, 'Error during dispatch worker shutdown');
      }
    }

    clearTimeout(forceExitTimer);
    logger.info('Dispatch worker shutdown complete');
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
