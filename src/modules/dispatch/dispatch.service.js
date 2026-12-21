import { prisma } from '../../config/database.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { findNearbyAvailableRiders } from '../riders/riders.service.js';
import { getDispatchQueue, enqueueOrderDispatch } from '../../queues/dispatch.queue.js';

const MAX_DISPATCH_ATTEMPTS = 15;
// Tier 2 allows at most (capacity * 2) total active+pending load per rider (e.g. capacity=2 -> max 4 total),
// bounding fan-out while still allowing 1 backup offer when all nearby riders have 1 pending offer.
const TIER2_WORKLOAD_MULTIPLIER = 2;

export async function recordDispatchExhausted(orderId, attempt) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;

    const existing = await tx.orderEvent.findFirst({
      where: { orderId, eventType: 'DISPATCH_EXHAUSTED' },
      select: { id: true },
    });
    if (existing) {
      return { recorded: false, alreadyExists: true };
    }

    await tx.orderEvent.create({
      data: {
        orderId,
        eventType: 'DISPATCH_EXHAUSTED',
        status: 'READY',
        note: 'Maximum dispatch attempts reached; manual intervention required',
        metadata: { attempts: attempt, max_attempts: MAX_DISPATCH_ATTEMPTS },
      },
    });

    return { recorded: true, alreadyExists: false };
  });
}

/**
 * Find nearest online, available, under-capacity riders using Milestone 3 Redis GEO service
 * combined with PostgreSQL capacity & availability state.
 */
export async function findEligibleRiders({ lat, lng, excludedRiderIds = [] }) {
  const excludedSet = new Set(excludedRiderIds);

  const nearbyRiders = await findNearbyAvailableRiders({
    lat,
    lng,
    radiusKm: env.DISPATCH_SEARCH_RADIUS_KM,
    limit: 50,
  });

  const candidateIds = [];
  const distanceMap = new Map();

  for (const r of nearbyRiders) {
    if (excludedSet.has(r.riderId)) continue;
    candidateIds.push(r.riderId);
    distanceMap.set(r.riderId, r.distanceKm);
  }

  if (candidateIds.length === 0) {
    return [];
  }

  const now = new Date();

  // Filter by authoritative PostgreSQL capacity, availability, and active pending offers
  const [riders, pendingOfferGroups] = await Promise.all([
    prisma.rider.findMany({
      where: {
        id: { in: candidateIds },
        isAvailable: true,
      },
      select: {
        id: true,
        capacity: true,
        activeOrderCount: true,
      },
    }),
    prisma.deliveryOffer.groupBy({
      by: ['riderId'],
      where: {
        riderId: { in: candidateIds },
        status: 'PENDING',
        expiresAt: { gt: now },
      },
      _count: { id: true },
    }),
  ]);

  const pendingMap = new Map(pendingOfferGroups.map((g) => [g.riderId, g._count.id]));
  const eligibleMap = new Map();
  for (const rider of riders) {
    if (rider.activeOrderCount < rider.capacity) {
      const pendingCount = pendingMap.get(rider.id) || 0;
      eligibleMap.set(rider.id, {
        ...rider,
        pendingCount,
        combinedLoad: rider.activeOrderCount + pendingCount,
      });
    }
  }

  // Tier 1: riders with remaining headroom (active + pending < capacity)
  // Tier 2: fallback riders with active < capacity when all nearby riders have pending offers
  const tier1 = [];
  const tier2 = [];

  for (const riderId of candidateIds) {
    const rider = eligibleMap.get(riderId);
    if (!rider) continue;
    const entry = {
      id: rider.id,
      distanceKm: distanceMap.get(riderId),
      capacity: rider.capacity,
      activeOrderCount: rider.activeOrderCount,
      pendingCount: rider.pendingCount,
      combinedLoad: rider.combinedLoad,
      isLightlyLoaded: rider.combinedLoad < rider.capacity,
    };
    if (entry.isLightlyLoaded) {
      tier1.push(entry);
    } else {
      tier2.push(entry);
    }
  }

  tier1.sort((a, b) => a.combinedLoad - b.combinedLoad || a.distanceKm - b.distanceKm);
  tier2.sort((a, b) => a.combinedLoad - b.combinedLoad || a.distanceKm - b.distanceKm);

  return [...tier1, ...tier2];
}

/**
 * Process a dispatch-order job: select nearest eligible rider and create a 30s DeliveryOffer.
 */
export async function processDispatchOrder({ orderId, attempt = 0, excludedRiderIds = [] }) {
  logger.info({ orderId, attempt }, 'Dispatch job received');

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: { select: { lat: true, lng: true } },
    },
  });

  if (!order) {
    logger.warn({ orderId }, 'Dispatch skipped: order not found');
    return { status: 'order_not_found' };
  }

  if (order.paymentStatus !== 'SUCCEEDED' || order.status !== 'READY' || order.riderId !== null) {
    logger.debug(
      { orderId, status: order.status, paymentStatus: order.paymentStatus, riderId: order.riderId },
      'Dispatch skipped: order not eligible or already assigned'
    );
    return { status: 'already_handled' };
  }

  // Prevent duplicate active offers for the same order
  const existingPendingOffer = await prisma.deliveryOffer.findFirst({
    where: {
      orderId,
      status: 'PENDING',
      expiresAt: { gt: new Date() },
    },
  });

  if (existingPendingOffer) {
    logger.debug({ orderId, offerId: existingPendingOffer.id }, 'Active pending offer already exists');
    return { status: 'offer_already_pending', offerId: existingPendingOffer.id };
  }

  const recentRejectedOrExpired = await prisma.deliveryOffer.findMany({
    where: {
      orderId,
      status: { in: ['REJECTED', 'EXPIRED'] },
    },
    select: { riderId: true },
  });

  const combinedExcluded = Array.from(
    new Set([...excludedRiderIds, ...recentRejectedOrExpired.map((o) => o.riderId)])
  );

  const candidates = await findEligibleRiders({
    lat: order.restaurant.lat,
    lng: order.restaurant.lng,
    excludedRiderIds: combinedExcluded,
  });

  logger.info({ orderId, candidateCount: candidates.length }, 'Candidate riders found');

  if (candidates.length === 0) {
    if (attempt < MAX_DISPATCH_ATTEMPTS) {
      await enqueueOrderDispatch(orderId, {
        attempt: attempt + 1,
        delayMs: 3000,
        excludedRiderIds: [],
      });
      logger.info({ orderId, attempt: attempt + 1 }, 'Dispatch retry scheduled (no eligible rider)');
      return { status: 'no_riders_available', attempt };
    }
    await recordDispatchExhausted(orderId, attempt);
    logger.warn({ orderId, attempt }, 'No eligible rider available; max dispatch attempts reached');
    return { status: 'max_attempts_reached', attempt };
  }

  const expiresAt = new Date(Date.now() + env.OFFER_TTL_SECONDS * 1000);
  let chosenCandidate = null;
  let txOutcome = 'race_skipped';

  const offer = await prisma.$transaction(async (tx) => {
    // Row-level lock on order to prevent concurrent workers creating competing offers
    const lockedOrders = await tx.$queryRaw`
      SELECT id, status, payment_status, rider_id
      FROM orders
      WHERE id = ${orderId}
      FOR UPDATE
    `;

    const freshOrder = lockedOrders[0];
    if (
      !freshOrder ||
      freshOrder.payment_status !== 'SUCCEEDED' ||
      freshOrder.status !== 'READY' ||
      freshOrder.rider_id !== null
    ) {
      txOutcome = 'already_handled';
      return null;
    }

    const activeOffer = await tx.deliveryOffer.findFirst({
      where: {
        orderId,
        status: 'PENDING',
        expiresAt: { gt: new Date() },
      },
    });
    if (activeOffer) {
      txOutcome = 'offer_already_pending';
      return null;
    }

    // Single-query FOR UPDATE SKIP LOCKED selection (orders -> riders -> delivery_offers)
    // Uses (NOW() AT TIME ZONE 'UTC') because delivery_offers.expires_at is UTC timestamp without time zone.
    const candidateIds = candidates.map((c) => c.id);

    let lockedRiders = await tx.$queryRaw`
      SELECT r.id, r.capacity, r.active_order_count
      FROM riders r
      WHERE r.id = ANY(${candidateIds}::text[])
        AND r.is_available = true
        AND r.active_order_count < r.capacity
        AND (
          r.active_order_count + (
            SELECT COUNT(*)::int
            FROM delivery_offers d
            WHERE d.rider_id = r.id
              AND d.status = 'PENDING'::"OfferStatus"
              AND d.expires_at > (NOW() AT TIME ZONE 'UTC')
          )
        ) < r.capacity
      ORDER BY array_position(${candidateIds}::text[], r.id)
      LIMIT 1
      FOR UPDATE OF r SKIP LOCKED
    `;

    if (lockedRiders.length === 0) {
      // Tier 2 bounded fallback: cap combined active + pending workload at (capacity * TIER2_WORKLOAD_MULTIPLIER)
      lockedRiders = await tx.$queryRaw`
        SELECT r.id, r.capacity, r.active_order_count
        FROM riders r
        WHERE r.id = ANY(${candidateIds}::text[])
          AND r.is_available = true
          AND r.active_order_count < r.capacity
          AND (
            r.active_order_count + (
              SELECT COUNT(*)::int
              FROM delivery_offers d
              WHERE d.rider_id = r.id
                AND d.status = 'PENDING'::"OfferStatus"
                AND d.expires_at > (NOW() AT TIME ZONE 'UTC')
            )
          ) < (r.capacity * ${TIER2_WORKLOAD_MULTIPLIER})
        ORDER BY array_position(${candidateIds}::text[], r.id)
        LIMIT 1
        FOR UPDATE OF r SKIP LOCKED
      `;
    }

    if (lockedRiders.length === 0) {
      txOutcome = 'contended_retry';
      return null;
    }

    chosenCandidate = candidates.find((c) => c.id === lockedRiders[0].id) || {
      id: lockedRiders[0].id,
      distanceKm: null,
    };

    txOutcome = 'offer_created';
    return tx.deliveryOffer.create({
      data: {
        orderId,
        riderId: chosenCandidate.id,
        status: 'PENDING',
        expiresAt,
      },
    });
  });

  if (!offer || !chosenCandidate) {
    if (txOutcome === 'contended_retry') {
      if (attempt < MAX_DISPATCH_ATTEMPTS) {
        await enqueueOrderDispatch(orderId, {
          attempt: attempt + 1,
          delayMs: 1000,
          excludedRiderIds,
        });
        logger.info({ orderId, attempt: attempt + 1 }, 'All candidate riders locked or saturated; scheduled 1000ms retry');
        return { status: 'contended_retry_scheduled', attempt: attempt + 1 };
      }
      await recordDispatchExhausted(orderId, attempt);
      logger.warn({ orderId, attempt }, 'Contended dispatch reached MAX_DISPATCH_ATTEMPTS');
      return { status: 'max_attempts_reached', attempt };
    }
    logger.info({ orderId, txOutcome }, 'Order already handled or has active pending offer');
    return { status: txOutcome };
  }

  logger.info(
    { orderId, offerId: offer.id, riderId: chosenCandidate.id, distanceKm: chosenCandidate.distanceKm },
    'Rider offer created'
  );

  // Schedule offer expiration check
  const queue = getDispatchQueue();
  await queue.add(
    'expire-offer',
    {
      offerId: offer.id,
      orderId,
      riderId: chosenCandidate.id,
      attempt,
      excludedRiderIds,
    },
    {
      jobId: `expire-${offer.id}`,
      delay: env.OFFER_TTL_SECONDS * 1000,
    }
  );

  return {
    status: 'offer_created',
    offerId: offer.id,
    riderId: chosenCandidate.id,
  };
}

/**
 * Process an expire-offer job: if offer is still PENDING, mark EXPIRED and dispatch to next rider.
 */
export async function processExpireOffer({
  offerId,
  orderId,
  riderId,
  attempt = 0,
  excludedRiderIds = [],
}) {
  const updated = await prisma.deliveryOffer.updateMany({
    where: {
      id: offerId,
      status: 'PENDING',
    },
    data: {
      status: 'EXPIRED',
      respondedAt: new Date(),
    },
  });

  if (updated.count === 0) {
    return { status: 'already_resolved' };
  }

  logger.info({ orderId, offerId, riderId }, 'Offer expired');

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { status: true, paymentStatus: true, riderId: true },
  });

  if (order && order.paymentStatus === 'SUCCEEDED' && order.status === 'READY' && order.riderId === null) {
    const nextExcluded = Array.from(new Set([...excludedRiderIds, riderId]));
    await enqueueOrderDispatch(orderId, {
      attempt: attempt + 1,
      delayMs: 0,
      excludedRiderIds: nextExcluded,
    });
    logger.info({ orderId, expiredOfferId: offerId, riderId, attempt: attempt + 1 }, 'Dispatch retry after expiry');
    return { status: 'expired_and_requeued' };
  }

  return { status: 'expired' };
}
