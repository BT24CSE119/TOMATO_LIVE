import { prisma } from '../../config/database.js';
import { logger } from '../../config/logger.js';
import { signTrackingToken } from '../../middleware/auth.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../utils/errors.js';
import { getRiderLiveState } from '../riders/riders.service.js';
import { calculateDetailedETA } from './eta.service.js';
import { trackingGateway } from './tracking.gateway.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

function assertTrackingAuthorization(order, user) {
  if (user.role === 'ADMIN') return;
  if (user.role === 'CUSTOMER' && order.customerId === user.actorId) return;
  if (user.role === 'RESTAURANT' && order.restaurantId === user.actorId) return;
  if (user.role === 'RIDER' && order.riderId === user.actorId) return;
  throw new ForbiddenError('You do not have access to track this order');
}

export const issueTrackingToken = asyncHandler(async (req, res) => {
  const order = await prisma.order.findUnique({
    where: { id: req.params.id },
    select: { id: true, customerId: true, restaurantId: true, riderId: true },
  });

  if (!order) {
    throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
  }

  assertTrackingAuthorization(order, req.user);

  const token = signTrackingToken({
    userId: req.user.userId,
    role: req.user.role,
    actorId: req.user.actorId,
    email: req.user.email,
    orderId: order.id,
  });

  res.status(200).json({
    tracking_token: token,
    expires_in: '5m',
    order_id: order.id,
  });
});

export const trackOrder = asyncHandler(async (req, res) => {
  const orderId = req.params.id;
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      rider: {
        select: { id: true, lastLat: true, lastLng: true },
      },
      restaurant: {
        select: { lat: true, lng: true },
      },
    },
  });

  if (!order) {
    throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
  }

  assertTrackingAuthorization(order, req.user);

  if (!order.riderId) {
    throw new ConflictError('Order does not have an assigned rider yet', 'RIDER_NOT_ASSIGNED');
  }

  // Set SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const sendEvent = (eventName, data, id = null) => {
    if (res.writableEnded || res.destroyed) return;
    if (id) res.write(`id: ${id}\n`);
    res.write(`event: ${eventName}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  // Subscribe BEFORE replay/snapshot and buffer live events to prevent replay-window gaps
  let buffering = true;
  const liveBuffer = [];
  const MAX_REPLAY_IDS = 500;
  const replayedIds = new Set();

  const dispatchLivePayload = (payload) => {
    if (payload.event_id && replayedIds.has(payload.event_id)) return;

    const eventName =
      payload.type === 'location'
        ? 'rider.location'
        : payload.type === 'status' || payload.type === 'assigned'
          ? 'order.status'
          : 'order.snapshot';

    sendEvent(eventName, payload, payload.event_id || `evt-${Date.now()}`);

    if (payload.type === 'location' && payload.eta) {
      sendEvent('delivery.eta', { order_id: orderId, ...payload.eta }, `eta-${Date.now()}`);
    }
  };

  let unsubscribe = null;
  try {
    unsubscribe = await trackingGateway.subscribe(orderId, (payload) => {
      if (buffering) {
        if (liveBuffer.length < 200) liveBuffer.push(payload);
        return;
      }
      dispatchLivePayload(payload);
    });
  } catch (err) {
    logger.error({ err, orderId }, 'Failed to subscribe to SSE tracking channel');
    sendEvent('tracking.error', { message: 'Live updates temporarily unavailable' });
  }

  // Bounded replay on Last-Event-ID
  const lastEventId = req.headers['last-event-id']?.toString().trim();

  if (lastEventId) {
    const anchor = await prisma.orderEvent.findFirst({
      where: { id: lastEventId, orderId },
      select: { createdAt: true },
    });

    if (anchor) {
      const missedEvents = await prisma.orderEvent.findMany({
        where: {
          orderId,
          createdAt: { gt: anchor.createdAt },
        },
        orderBy: { createdAt: 'asc' },
        take: 50,
        select: { id: true, eventType: true, status: true, note: true, createdAt: true },
      });

      for (const ev of missedEvents) {
        if (replayedIds.size < MAX_REPLAY_IDS) replayedIds.add(ev.id);
        sendEvent(
          'order.status',
          {
            order_id: orderId,
            event_type: ev.eventType,
            status: ev.status,
            note: ev.note,
            timestamp: ev.createdAt,
          },
          ev.id
        );
      }
    }
  }

  // Send initial snapshot (real live Redis state or explicit null if unavailable/stale)
  const live = await getRiderLiveState(order.riderId);
  const eta = calculateDetailedETA({
    status: order.status,
    riderLocation: live,
    restaurantLocation: order.restaurant,
    deliveryLocation: { lat: order.deliveryLat, lng: order.deliveryLng },
  });

  sendEvent(
    'order.snapshot',
    {
      order_id: order.id,
      status: order.status,
      rider_id: order.riderId,
      lat: live.online ? live.lat : null,
      lng: live.online ? live.lng : null,
      eta_minutes: eta.available ? Math.max(1, Math.round(eta.estimated_duration_seconds / 60)) : null,
      eta,
      timestamp: new Date().toISOString(),
    },
    `snap-${Date.now()}`
  );

  // Flush buffered live events that arrived during replay/snapshot
  buffering = false;
  for (const payload of liveBuffer) {
    dispatchLivePayload(payload);
  }
  liveBuffer.length = 0;

  const heartbeatInterval = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) {
      res.write(`: heartbeat ${Date.now()}\n\n`);
    }
  }, 15000);

  let cleanedUp = false;
  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearInterval(heartbeatInterval);
    if (unsubscribe) {
      await unsubscribe();
    }
  };

  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
});
