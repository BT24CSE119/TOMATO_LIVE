import { prisma } from '../../config/database.js';
import { redis } from '../../config/redis.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { enqueueOrderDispatch } from '../../queues/dispatch.queue.js';
import { flushDispatchOutbox } from '../dispatch/outbox.service.js';
import { recordDispatchExhausted } from '../dispatch/dispatch.service.js';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../utils/errors.js';
import { calculateDetailedETA } from '../tracking/eta.service.js';

export const RIDERS_GEO_KEY = 'riders:geo';

export function riderLocKey(riderId) {
  return `rider:loc:${riderId}`;
}

export function riderActiveOrdersKey(riderId) {
  return `rider:orders:${riderId}`;
}

function assertRiderOwnership(user, riderId) {
  if (user.role === 'ADMIN') return;
  if (user.role !== 'RIDER' || user.actorId !== riderId) {
    throw new ForbiddenError('You are not authorized to act as this rider');
  }
}

/**
 * Update rider's current coordinates in Redis GEO without hammering PostgreSQL on every 5s ping.
 */
export async function updateRiderLocation({ riderId, lat, lng, available, user }) {
  assertRiderOwnership(user, riderId);

  const nowMs = Date.now();
  const key = riderLocKey(riderId);
  let existing = {};

  try {
    existing = await redis.hgetall(key);
  } catch (err) {
    logger.error({ err, riderId }, 'Redis error reading rider state');
    throw new AppError('Location service temporarily unavailable', 503, 'REDIS_UNAVAILABLE');
  }

  const isAvailable =
    available !== undefined
      ? available
      : existing.available !== undefined
        ? existing.available === '1'
        : true;

  try {
    const pipeline = redis.pipeline();
    pipeline.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
    pipeline.hset(key, {
      lat: String(lat),
      lng: String(lng),
      updatedAt: String(nowMs),
      available: isAvailable ? '1' : '0',
    });
    pipeline.expire(key, env.RIDER_OFFLINE_SECONDS);
    await pipeline.exec();
  } catch (err) {
    logger.error({ err, riderId }, 'Redis error updating rider location');
    throw new AppError('Location service temporarily unavailable', 503, 'REDIS_UNAVAILABLE');
  }

  // Persist to PostgreSQL only when availability changes or first ping / stale > 60s
  const availabilityChanged =
    available !== undefined &&
    existing.available !== undefined &&
    (existing.available === '1') !== available;
  const shouldSyncDb = !existing.updatedAt || availabilityChanged;

  if (shouldSyncDb) {
    await prisma.rider
      .update({
        where: { id: riderId },
        data: {
          lastLat: lat,
          lastLng: lng,
          lastSeenAt: new Date(nowMs),
          ...(available !== undefined ? { isAvailable: available } : {}),
        },
      })
      .catch((err) => {
        logger.warn({ err, riderId }, 'Failed to sync rider location to DB');
      });
  }

  const coordinatesChanged =
    existing.lat === undefined ||
    existing.lng === undefined ||
    Math.abs(Number(existing.lat) - lat) > 1e-6 ||
    Math.abs(Number(existing.lng) - lng) > 1e-6;

  // Broadcast live location only when coordinates or availability meaningfully changed
  if (coordinatesChanged || availabilityChanged) {
    const activeOrderIds = await redis.smembers(riderActiveOrdersKey(riderId));
    if (activeOrderIds.length > 0) {
      const orders = await prisma.order.findMany({
        where: {
          id: { in: activeOrderIds },
          riderId,
          status: { in: ['READY', 'PICKED_UP'] },
        },
        select: {
          id: true,
          status: true,
          deliveryLat: true,
          deliveryLng: true,
          restaurant: { select: { lat: true, lng: true } },
        },
      });

      const activeSet = new Set(orders.map((o) => o.id));
      const staleIds = activeOrderIds.filter((id) => !activeSet.has(id));

      const pubPipeline = redis.pipeline();
      if (staleIds.length > 0) {
        pubPipeline.srem(riderActiveOrdersKey(riderId), ...staleIds);
      }
      for (const order of orders) {
        const eta = calculateDetailedETA({
          status: order.status,
          riderLocation: { online: true, lat, lng },
          restaurantLocation: order.restaurant,
          deliveryLocation: { lat: order.deliveryLat, lng: order.deliveryLng },
        });
        pubPipeline.publish(
          `order:updates:${order.id}`,
          JSON.stringify({
            type: 'location',
            event_id: `loc-${riderId}-${nowMs}`,
            order_id: order.id,
            rider_id: riderId,
            lat,
            lng,
            status: order.status,
            eta_minutes: eta.available ? Math.max(1, Math.round(eta.estimated_duration_seconds / 60)) : null,
            eta,
            timestamp: new Date(nowMs).toISOString(),
          })
        );
      }
      await pubPipeline.exec();
    }
  }

  return {
    rider_id: riderId,
    lat,
    lng,
    available: isAvailable,
    updated_at: new Date(nowMs).toISOString(),
  };
}

/**
 * Check if a rider is currently online (pinged within RIDER_OFFLINE_SECONDS).
 */
export async function getRiderLiveState(riderId) {
  let data;
  try {
    data = await redis.hgetall(riderLocKey(riderId));
  } catch (err) {
    logger.error({ err, riderId }, 'Redis error reading rider live state');
    return { online: false, available: false, lat: null, lng: null, updatedAt: null };
  }

  if (!data || !data.updatedAt) {
    return { online: false, available: false, lat: null, lng: null, updatedAt: null };
  }

  const ageMs = Date.now() - Number(data.updatedAt);
  const online = ageMs <= env.RIDER_OFFLINE_SECONDS * 1000;

  return {
    online,
    available: online && data.available === '1',
    lat: Number(data.lat),
    lng: Number(data.lng),
    updatedAt: Number(data.updatedAt),
  };
}

/**
 * Find nearby online & available riders sorted by distance using Redis GEOSEARCH.
 */
export async function findNearbyAvailableRiders({
  lat,
  lng,
  radiusKm = env.DISPATCH_SEARCH_RADIUS_KM,
  limit = 50,
} = {}) {
  let geoResults = [];
  try {
    geoResults = await redis.geosearch(
      RIDERS_GEO_KEY,
      'FROMLONLAT',
      lng,
      lat,
      'BYRADIUS',
      radiusKm,
      'km',
      'ASC',
      'COUNT',
      limit,
      'WITHDIST'
    );
  } catch (err) {
    logger.error({ err }, 'Redis GEOSEARCH failed');
    throw new AppError('Location search temporarily unavailable', 503, 'REDIS_UNAVAILABLE');
  }

  if (!geoResults || geoResults.length === 0) {
    return [];
  }

  const available = [];
  for (const [riderId, distStr] of geoResults) {
    const live = await getRiderLiveState(riderId);
    if (!live.online || !live.available) continue;
    available.push({
      riderId,
      distanceKm: Number(distStr),
      lat: live.lat,
      lng: live.lng,
      updatedAt: live.updatedAt,
    });
  }

  return available;
}

export async function getRiderOffers({ riderId, user }) {
  assertRiderOwnership(user, riderId);

  const offers = await prisma.deliveryOffer.findMany({
    where: {
      riderId,
      status: 'PENDING',
      expiresAt: { gt: new Date() },
    },
    include: {
      order: {
        select: {
          id: true,
          status: true,
          total: true,
          deliveryLat: true,
          deliveryLng: true,
          restaurant: {
            select: {
              id: true,
              name: true,
              lat: true,
              lng: true,
            },
          },
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });

  return {
    offers: offers.map((offer) => ({
      offer_id: offer.id,
      order_id: offer.orderId,
      status: offer.status,
      expires_at: offer.expiresAt,
      order: offer.order,
    })),
  };
}

export async function acceptRiderOffer({ riderId, offerId, user }) {
  assertRiderOwnership(user, riderId);

  // Verify rider is currently online and available in Redis GEO live state
  const live = await getRiderLiveState(riderId);
  if (!live.online || !live.available) {
    throw new ConflictError('Rider must be online and available to accept an offer', 'RIDER_OFFLINE');
  }

  let result;
  try {
    result = await prisma.$transaction(async (tx) => {
    const existingOffer = await tx.deliveryOffer.findUnique({
      where: { id: offerId },
    });

    if (!existingOffer) {
      throw new NotFoundError('Delivery offer not found', 'OFFER_NOT_FOUND');
    }

    if (existingOffer.riderId !== riderId) {
      throw new ForbiddenError('This offer does not belong to you');
    }

    const now = new Date();

    // Standardized lock order: orders -> riders -> delivery_offers (prevents deadlocks)
    // 1. Atomically assign the order only if unassigned and READY
    const assignedOrders = await tx.order.updateMany({
      where: {
        id: existingOffer.orderId,
        riderId: null,
        status: 'READY',
      },
      data: {
        riderId,
        assignedAt: now,
      },
    });

    if (assignedOrders.count === 0) {
      logger.warn({ offerId, orderId: existingOffer.orderId, riderId }, 'Transaction conflict: order already assigned');
      throw new ConflictError('Order has already been assigned or is no longer ready', 'ORDER_ALREADY_ASSIGNED');
    }

    // 2. Atomically increment rider activeOrderCount only if under capacity
    const updatedRiders = await tx.$queryRaw`
      UPDATE riders
      SET active_order_count = active_order_count + 1
      WHERE id = ${riderId}
        AND active_order_count < capacity
        AND is_available = true
      RETURNING id, capacity, active_order_count
    `;

    if (updatedRiders.length === 0) {
      logger.warn({ offerId, riderId }, 'Capacity exceeded during offer acceptance');
      throw new ConflictError('Rider has reached maximum delivery capacity', 'CAPACITY_EXCEEDED');
    }

    // 3. Atomically claim the offer only if PENDING and not expired
    const claimedOffers = await tx.deliveryOffer.updateMany({
      where: {
        id: offerId,
        riderId,
        status: 'PENDING',
        expiresAt: { gt: now },
      },
      data: {
        status: 'ACCEPTED',
        respondedAt: now,
      },
    });

    if (claimedOffers.count === 0) {
      if (existingOffer.expiresAt <= new Date() || existingOffer.status === 'EXPIRED') {
        if (existingOffer.status === 'PENDING') {
          await tx.deliveryOffer.updateMany({
            where: { id: offerId, status: 'PENDING' },
            data: { status: 'EXPIRED', respondedAt: new Date() },
          });
        }
        throw new ConflictError('Delivery offer has expired', 'OFFER_EXPIRED');
      }
      logger.warn({ offerId, riderId, status: existingOffer.status }, 'Transaction conflict: offer not pending');
      throw new ConflictError(
        `Offer is no longer pending (current status: ${existingOffer.status})`,
        'OFFER_NOT_PENDING'
      );
    }

    // 4. Supersede any other pending offers for this order
    await tx.deliveryOffer.updateMany({
      where: {
        orderId: existingOffer.orderId,
        id: { not: offerId },
        status: 'PENDING',
      },
      data: {
        status: 'SUPERSEDED',
        respondedAt: new Date(),
      },
    });

    // 5. Record timeline event
    await tx.orderEvent.create({
      data: {
        orderId: existingOffer.orderId,
        eventType: 'RIDER_ASSIGNED',
        status: 'READY',
        actorRole: user.role,
        actorId: user.userId,
        note: `Rider ${riderId} accepted delivery offer ${offerId}`,
        metadata: { rider_id: riderId, offer_id: offerId },
      },
    });

      return {
        offerId,
        orderId: existingOffer.orderId,
        riderId,
        riderCapacity: updatedRiders[0].capacity,
        activeOrderCount: updatedRiders[0].active_order_count,
      };
    });
  } catch (err) {
    if (err?.code === 'CAPACITY_EXCEEDED') {
      // Atomically supersede the conflicted offer and persist a durable DispatchOutbox entry
      const outboxOrderId = await prisma
        .$transaction(async (tx) => {
          const offerRecord = await tx.deliveryOffer.findUnique({
            where: { id: offerId },
            select: { orderId: true },
          });
          if (!offerRecord) return null;

          // Lock order first to preserve uniform lock order (orders -> delivery_offers -> dispatch_outbox)
          const lockedOrders = await tx.$queryRaw`
            SELECT id, status, payment_status, rider_id
            FROM orders
            WHERE id = ${offerRecord.orderId}
            FOR UPDATE
          `;
          const order = lockedOrders[0];

          const superseded = await tx.deliveryOffer.updateMany({
            where: { id: offerId, riderId, status: 'PENDING' },
            data: { status: 'SUPERSEDED', respondedAt: new Date() },
          });

          if (
            superseded.count > 0 &&
            order &&
            order.payment_status === 'SUCCEEDED' &&
            order.status === 'READY' &&
            order.rider_id === null
          ) {
            const priorOfferCount = await tx.deliveryOffer.count({
              where: {
                orderId: offerRecord.orderId,
                status: { in: ['REJECTED', 'EXPIRED', 'SUPERSEDED'] },
              },
            });

            if (priorOfferCount >= 15) {
              const existingExhausted = await tx.orderEvent.findFirst({
                where: { orderId: offerRecord.orderId, eventType: 'DISPATCH_EXHAUSTED' },
                select: { id: true },
              });
              if (!existingExhausted) {
                await tx.orderEvent.create({
                  data: {
                    orderId: offerRecord.orderId,
                    eventType: 'DISPATCH_EXHAUSTED',
                    status: 'READY',
                    note: 'Maximum dispatch attempts reached after capacity conflict',
                    metadata: { attempts: priorOfferCount, max_attempts: 15 },
                  },
                });
              }
              return null;
            }

            await tx.dispatchOutbox.create({
              data: {
                orderId: offerRecord.orderId,
                excludedRiderIds: [riderId],
                attempt: priorOfferCount,
                status: 'PENDING',
              },
            });
            return offerRecord.orderId;
          }
          return null;
        })
        .catch((outboxErr) => {
          logger.error({ err: outboxErr, offerId, riderId }, 'Failed to record capacity-conflict outbox entry');
          return null;
        });

      if (outboxOrderId) {
        await flushDispatchOutbox({ orderId: outboxOrderId }).catch(() => {});
      }
    }
    throw err;
  }

  logger.info(
    { offerId: result.offerId, orderId: result.orderId, riderId: result.riderId },
    'Offer accepted and assignment confirmed'
  );

  // Track active order in Redis for fast location broadcasting
  await redis.sadd(riderActiveOrdersKey(riderId), result.orderId);
  await redis.expire(riderActiveOrdersKey(riderId), 60 * 60 * 4);

  await redis.publish(
    `order:updates:${result.orderId}`,
    JSON.stringify({
      type: 'assigned',
      order_id: result.orderId,
      rider_id: riderId,
      status: 'READY',
      timestamp: new Date().toISOString(),
    })
  );

  return {
    accepted: true,
    offer_id: result.offerId,
    order_id: result.orderId,
    rider_id: result.riderId,
    active_order_count: result.activeOrderCount,
    capacity: result.riderCapacity,
  };
}

export async function rejectRiderOffer({ riderId, offerId, user }) {
  assertRiderOwnership(user, riderId);

  const existingOffer = await prisma.deliveryOffer.findUnique({
    where: { id: offerId },
  });

  if (!existingOffer) {
    throw new NotFoundError('Delivery offer not found', 'OFFER_NOT_FOUND');
  }
  if (existingOffer.riderId !== riderId) {
    throw new ForbiddenError('This offer does not belong to you');
  }

  const updated = await prisma.deliveryOffer.updateMany({
    where: {
      id: offerId,
      riderId,
      status: 'PENDING',
      expiresAt: { gt: new Date() },
    },
    data: {
      status: 'REJECTED',
      respondedAt: new Date(),
    },
  });

  if (updated.count === 0) {
    throw new ConflictError('Offer is no longer pending or has expired', 'OFFER_NOT_PENDING');
  }

  logger.info({ offerId, orderId: existingOffer.orderId, riderId }, 'Offer rejected by rider');

  const order = await prisma.order.findUnique({
    where: { id: existingOffer.orderId },
    select: { status: true, paymentStatus: true, riderId: true },
  });

  if (order && order.paymentStatus === 'SUCCEEDED' && order.status === 'READY' && order.riderId === null) {
    await enqueueOrderDispatch(existingOffer.orderId, {
      attempt: 1,
      delayMs: 0,
      excludedRiderIds: [riderId],
    });
  }

  return {
    rejected: true,
    offer_id: offerId,
    order_id: existingOffer.orderId,
  };
}
