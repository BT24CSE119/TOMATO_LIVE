import crypto from 'node:crypto';
import { prisma } from '../../config/database.js';
import { logger } from '../../config/logger.js';
import { getDispatchQueue } from '../../queues/dispatch.queue.js';

const DEFAULT_LEASE_MS = 15000;
const DEFAULT_RETENTION_HOURS = 24;

/**
 * Atomically claim a bounded batch of PENDING or expired-lease PROCESSING outbox rows.
 * Commits the PostgreSQL claim before any Redis/BullMQ I/O occurs.
 */
export async function claimOutboxBatch({
  orderId = null,
  limit = 50,
  ownerId = `pub-${crypto.randomBytes(4).toString('hex')}`,
  leaseMs = DEFAULT_LEASE_MS,
} = {}) {
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);

  const claimed = await prisma.$transaction(async (tx) => {
    return tx.$queryRaw`
      UPDATE dispatch_outbox
      SET status = 'PROCESSING'::"OutboxStatus",
          claimed_by = ${ownerId},
          claim_expires_at = ${leaseExpiresAt},
          publish_attempts = publish_attempts + 1
      WHERE id IN (
        SELECT id
        FROM dispatch_outbox
        WHERE (
          status = 'PENDING'::"OutboxStatus"
          OR (status = 'PROCESSING'::"OutboxStatus" AND claim_expires_at <= ${now})
        )
        AND (${orderId}::text IS NULL OR order_id = ${orderId})
        ORDER BY created_at ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, order_id, excluded_rider_ids, attempt, publish_attempts
    `;
  });

  return { ownerId, claimed };
}

/**
 * Flush pending/expired-lease DispatchOutbox rows to BullMQ idempotently.
 * Uses deterministic jobId `outbox-${entry.id}` so duplicate flushes cannot enqueue duplicate jobs.
 */
export async function flushDispatchOutbox({
  orderId = null,
  limit = 50,
  ownerId = `pub-${crypto.randomBytes(4).toString('hex')}`,
  leaseMs = DEFAULT_LEASE_MS,
} = {}) {
  const { claimed } = await claimOutboxBatch({ orderId, limit, ownerId, leaseMs });

  if (claimed.length === 0) {
    return { claimed: 0, flushed: 0, failed: 0 };
  }

  const queue = getDispatchQueue();
  let flushed = 0;
  let failed = 0;

  for (const entry of claimed) {
    try {
      const order = await prisma.order.findUnique({
        where: { id: entry.order_id },
        select: { status: true, paymentStatus: true, riderId: true },
      });

      if (order && order.paymentStatus === 'SUCCEEDED' && order.status === 'READY' && order.riderId === null) {
        await queue.add(
          'dispatch-order',
          {
            orderId: entry.order_id,
            attempt: entry.attempt,
            excludedRiderIds: entry.excluded_rider_ids || [],
          },
          {
            jobId: `outbox-${entry.id}`,
            delay: 0,
          }
        );
      }

      await prisma.dispatchOutbox.updateMany({
        where: { id: entry.id, status: 'PROCESSING', claimedBy: ownerId },
        data: {
          status: 'PUBLISHED',
          publishedAt: new Date(),
          claimedBy: null,
          claimExpiresAt: null,
          lastError: null,
        },
      });
      flushed++;
    } catch (err) {
      failed++;
      logger.warn({ err, outboxId: entry.id, orderId: entry.order_id }, 'Failed to publish dispatch outbox entry');
      await prisma.dispatchOutbox
        .updateMany({
          where: { id: entry.id, status: 'PROCESSING', claimedBy: ownerId },
          data: {
            status: 'PENDING',
            claimedBy: null,
            claimExpiresAt: null,
            lastError: err.message?.slice(0, 250) || 'Queue publish failed',
          },
        })
        .catch(() => {});
    }
  }

  return { claimed: claimed.length, flushed, failed };
}

/**
 * Bounded retention cleanup for PUBLISHED outbox records older than `olderThanHours` (default 24h).
 * Never deletes PENDING or PROCESSING records.
 */
export async function purgePublishedOutbox({
  olderThanHours = DEFAULT_RETENTION_HOURS,
  batchSize = 500,
} = {}) {
  const cutoff = new Date(Date.now() - olderThanHours * 60 * 60 * 1000);
  const deleted = await prisma.$executeRaw`
    DELETE FROM dispatch_outbox
    WHERE id IN (
      SELECT id
      FROM dispatch_outbox
      WHERE status = 'PUBLISHED'::"OutboxStatus"
        AND published_at IS NOT NULL
        AND published_at < ${cutoff}
      ORDER BY published_at ASC
      LIMIT ${batchSize}
    )
  `;

  if (deleted > 0) {
    logger.info({ deleted, olderThanHours }, 'Purged expired PUBLISHED dispatch outbox records');
  }
  return { deleted };
}
