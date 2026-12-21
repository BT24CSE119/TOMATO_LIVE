import { PrismaClient } from '@prisma/client';
import { logger } from './logger.js';

const globalForPrisma = globalThis;

export const prisma =
  globalForPrisma.__tomatoPrisma ||
  new PrismaClient({
    log: [
      { level: 'error', emit: 'event' },
      { level: 'warn', emit: 'event' },
    ],
  });

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.__tomatoPrisma = prisma;
}

prisma.$on('error', (e) => {
  logger.error({ err: e }, 'Prisma error');
});

prisma.$on('warn', (e) => {
  logger.warn({ warn: e }, 'Prisma warning');
});

export async function disconnectDatabase() {
  try {
    await prisma.$disconnect();
  } catch {
    // Ignore disconnect errors during shutdown
  }
}

export default prisma;
