import { Queue } from 'bullmq';
import { createBullMQConnection } from '../config/redis.js';
import { logger } from '../config/logger.js';

export const DISPATCH_QUEUE_NAME = 'order-dispatch';

let dispatchQueueInstance = null;
let dispatchQueueConnection = null;

export function getDispatchQueue() {
  if (!dispatchQueueInstance) {
    dispatchQueueConnection = createBullMQConnection('dispatch-queue');
    dispatchQueueInstance = new Queue(DISPATCH_QUEUE_NAME, {
      connection: dispatchQueueConnection,
      defaultJobOptions: {
        attempts: 10,
        backoff: {
          type: 'exponential',
          delay: 2000,
        },
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    });
  }
  return dispatchQueueInstance;
}

/**
 * Enqueue an asynchronous dispatch job for a READY order.
 * Uses deterministic jobId per (orderId, attempt) so concurrent identical retries deduplicate
 * while distinct sequential attempts (0, 1, 2, ...) remain uniquely schedulable.
 */
export async function enqueueOrderDispatch(orderId, { attempt = 0, delayMs = 0, excludedRiderIds = [] } = {}) {
  const queue = getDispatchQueue();
  const jobId = attempt === 0 ? `dispatch-${orderId}` : `dispatch-${orderId}-attempt-${attempt}`;

  await queue.add(
    'dispatch-order',
    {
      orderId,
      attempt,
      excludedRiderIds,
    },
    {
      jobId,
      delay: delayMs,
    }
  );

  logger.info({ orderId, attempt, delayMs, jobId }, 'Enqueued order dispatch job');
  return jobId;
}

export async function closeDispatchQueue() {
  if (dispatchQueueInstance) {
    await dispatchQueueInstance.close();
    dispatchQueueInstance = null;
  }
  if (dispatchQueueConnection) {
    try {
      await dispatchQueueConnection.quit();
    } catch {
      dispatchQueueConnection.disconnect();
    }
    dispatchQueueConnection = null;
  }
}
