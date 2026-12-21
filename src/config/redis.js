import Redis from 'ioredis';
import { env } from './env.js';
import { logger } from './logger.js';

function createRedisClient(name, options = {}) {
  const client = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: options.bullmq ? null : 3,
    enableReadyCheck: true,
    lazyConnect: options.lazyConnect ?? false,
    retryStrategy(times) {
      return Math.min(times * 100, 3000);
    },
    ...options.extra,
  });

  client.on('error', (err) => {
    logger.error({ err, redisClient: name }, 'Redis connection error');
  });

  client.on('connect', () => {
    logger.debug({ redisClient: name }, 'Redis connected');
  });

  return client;
}

export const redis = createRedisClient('main');

export function createBullMQConnection(name = 'bullmq') {
  return createRedisClient(name, { bullmq: true });
}

export function createSubscriberClient(name = 'pubsub') {
  return createRedisClient(name);
}

export async function disconnectRedis() {
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}

export default redis;
