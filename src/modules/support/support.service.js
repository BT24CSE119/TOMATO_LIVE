import { prisma } from '../../config/database.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { ForbiddenError, NotFoundError } from '../../utils/errors.js';
import { estimateEtaMinutes, haversineDistanceKm } from '../../utils/geo.js';
import { getRiderLiveState } from '../riders/riders.service.js';
import { executeSupportTool } from './support.tools.js';
import { runSupportChatModel } from './ai.adapter.js';

async function loadAuthorizedOrder(orderId, customerId, role) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: { select: { id: true, name: true, lat: true, lng: true } },
      rider: { select: { id: true, lastLat: true, lastLng: true, lastSeenAt: true } },
    },
  });

  if (!order) {
    throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
  }

  if (role !== 'ADMIN' && order.customerId !== customerId) {
    throw new ForbiddenError('You do not have access to this order');
  }

  return order;
}

export async function getOrderStatus(orderId, customerId, role = 'CUSTOMER') {
  const order = await loadAuthorizedOrder(orderId, customerId, role);
  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.paymentStatus,
    total: Number(order.total),
    restaurant_name: order.restaurant.name,
    rider_assigned: Boolean(order.riderId),
    rider_id: order.riderId,
    placed_at: order.placedAt,
    accepted_at: order.acceptedAt,
    ready_at: order.readyAt,
    assigned_at: order.assignedAt,
    picked_up_at: order.pickedUpAt,
    delivered_at: order.deliveredAt,
  };
}

export async function getRiderLocation(orderId, customerId, role = 'CUSTOMER') {
  const order = await loadAuthorizedOrder(orderId, customerId, role);
  if (!order.riderId) {
    return { available: false, reason: 'No rider assigned yet' };
  }

  const live = await getRiderLiveState(order.riderId);
  if (!live.online) {
    return {
      available: false,
      rider_id: order.riderId,
      reason: 'Rider location update unavailable (offline or silent > 60s)',
    };
  }

  return {
    available: true,
    rider_id: order.riderId,
    lat: live.lat,
    lng: live.lng,
    updated_at: new Date(live.updatedAt).toISOString(),
  };
}

export async function getOrderTimeline(orderId, customerId, role = 'CUSTOMER') {
  await loadAuthorizedOrder(orderId, customerId, role);
  const events = await prisma.orderEvent.findMany({
    where: { orderId },
    orderBy: { createdAt: 'asc' },
    select: { status: true, note: true, createdAt: true },
  });

  return events.map((e) => ({
    status: e.status,
    note: e.note,
    created_at: e.createdAt,
  }));
}

export async function calculateOrderETA(orderId, customerId, role = 'CUSTOMER') {
  const order = await loadAuthorizedOrder(orderId, customerId, role);

  if (order.status === 'DELIVERED') {
    return { eta_minutes: 0, available: true, note: 'Order has already been delivered' };
  }
  if (order.status === 'CANCELLED') {
    return { eta_minutes: null, available: false, note: 'Order was cancelled' };
  }

  let originLat = order.restaurant.lat;
  let originLng = order.restaurant.lng;
  let source = 'restaurant';

  if (order.riderId) {
    const live = await getRiderLiveState(order.riderId);
    if (live.online && live.lat !== null && live.lng !== null) {
      originLat = live.lat;
      originLng = live.lng;
      source = 'rider_live';
    } else if (order.rider?.lastLat != null && order.rider?.lastLng != null) {
      originLat = order.rider.lastLat;
      originLng = order.rider.lastLng;
      source = 'rider_last_known';
    }
  }

  const distanceKm = haversineDistanceKm(originLat, originLng, order.deliveryLat, order.deliveryLng);
  const etaMinutes = estimateEtaMinutes({ distanceKm, status: order.status });

  return {
    available: true,
    eta_minutes: etaMinutes,
    distance_km: Number(distanceKm.toFixed(2)),
    source,
  };
}

export async function classifyDeliveryDelay(orderId) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
  });
  if (!order) return 'Unknown delay.';

  const nowMs = Date.now();
  const minutesSince = (dt) => (dt ? (nowMs - new Date(dt).getTime()) / 60000 : 0);

  if (order.status === 'PLACED' && minutesSince(order.placedAt) > 10) {
    return 'Restaurant preparation delay.';
  }
  if (order.status === 'ACCEPTED' && minutesSince(order.acceptedAt) > 20) {
    return 'Restaurant preparation delay.';
  }
  if (order.status === 'READY' && !order.riderId && minutesSince(order.readyAt) > 5) {
    return 'Rider assignment delay.';
  }
  if (order.riderId && ['READY', 'PICKED_UP'].includes(order.status)) {
    const live = await getRiderLiveState(order.riderId);
    if (!live.online) {
      return 'Location update unavailable.';
    }
    if (order.status === 'PICKED_UP' && minutesSince(order.pickedUpAt) > 30) {
      return 'Rider travel delay.';
    }
    if (order.status === 'READY' && minutesSince(order.assignedAt) > 15) {
      return 'Traffic or route delay.';
    }
  }

  return 'No significant delay detected.';
}

function buildGroundedFallbackAnswer({ question, orderStatus, riderLocation, eta, delayReason }) {
  const q = question.toLowerCase();

  if (q.includes('late') || q.includes('delay') || q.includes('why')) {
    return `Your order (${orderStatus.order_id}) is currently ${orderStatus.status}. Delay assessment: ${delayReason}${eta.eta_minutes !== null ? ` Current estimated delivery time is ${eta.eta_minutes} minutes.` : ''}`;
  }

  if (q.includes('rider') || q.includes('assigned') || q.includes('who')) {
    if (!orderStatus.rider_assigned) {
      return `Your order (${orderStatus.order_id}) is currently ${orderStatus.status} and does not have an assigned rider yet.`;
    }
    return riderLocation.available
      ? `A rider (${riderLocation.rider_id}) is assigned to your order (${orderStatus.order_id}). Their last reported location is (${riderLocation.lat}, ${riderLocation.lng}).`
      : `A rider (${riderLocation.rider_id}) is assigned to your order (${orderStatus.order_id}), but their live location is currently unavailable.`;
  }

  if (q.includes('eta') || q.includes('when') || q.includes('time') || q.includes('long')) {
    if (!eta.available) {
      return `ETA is currently unavailable: ${eta.note}. Order status: ${orderStatus.status}.`;
    }
    return `Your order (${orderStatus.order_id}) is ${orderStatus.status}. Estimated delivery time is ${eta.eta_minutes} minutes (${eta.distance_km} km away).`;
  }

  const locSummary = riderLocation.available
    ? `Rider is at (${riderLocation.lat}, ${riderLocation.lng}).`
    : orderStatus.rider_assigned
      ? 'Rider is assigned, but live location is currently unavailable.'
      : 'No rider has been assigned yet.';

  const etaSummary = eta.available ? `Estimated delivery in ${eta.eta_minutes} minutes.` : '';

  return `Order ${orderStatus.order_id} from ${orderStatus.restaurant_name} is currently ${orderStatus.status} (payment: ${orderStatus.payment_status}). ${locSummary} ${etaSummary}`.trim();
}

export async function answerSupportQuestion({ orderId, question, user }) {
  const customerId = user.actorId;

  const [orderStatus, riderLocation, timeline, eta, delayReason] = await Promise.all([
    getOrderStatus(orderId, customerId, user.role),
    getRiderLocation(orderId, customerId, user.role),
    getOrderTimeline(orderId, customerId, user.role),
    calculateOrderETA(orderId, customerId, user.role),
    classifyDeliveryDelay(orderId),
  ]);

  const facts = {
    order_status: orderStatus,
    rider_location: riderLocation,
    eta,
    delay_classification: delayReason,
    timeline,
  };

  let answer = null;
  let provider = 'grounded-fallback';

  if (env.AI_PROVIDER !== 'fallback') {
    try {
      const result = await runSupportChatModel({
        message: question,
        orderId,
        executeTool: (toolName, requestedOrderId) =>
          executeSupportTool({
            toolName,
            orderId: requestedOrderId,
            authorizedOrderId: orderId,
            user,
          }),
      });
      answer = result.answer;
      provider = result.provider;
    } catch (err) {
      logger.warn({ errName: err.name }, 'External AI provider failed; using grounded fallback');
    }
  }

  if (!answer) {
    answer = buildGroundedFallbackAnswer({
      question,
      orderStatus,
      riderLocation,
      eta,
      delayReason,
    });
  }

  return {
    order_id: orderId,
    answer,
    provider,
    grounded_data: facts,
  };
}

/**
 * Milestone 8 tool-calling support chat endpoint handler.
 * Enforces per-tool authorization and fails explicitly (503) if AI provider is unconfigured/unavailable.
 */
export async function chatSupport({ orderId, message, user }) {
  // Pre-verify order access before calling external AI provider
  await executeSupportTool({
    toolName: 'get_order_status',
    orderId,
    authorizedOrderId: orderId,
    user,
  });

  const toolsUsed = [];
  const result = await runSupportChatModel({
    message,
    orderId,
    executeTool: async (toolName, requestedOrderId) => {
      const data = await executeSupportTool({
        toolName,
        orderId: requestedOrderId,
        authorizedOrderId: orderId,
        user,
      });
      toolsUsed.push(toolName);
      return data;
    },
  });

  return {
    order_id: orderId,
    reply: result.answer,
    provider: result.provider,
    model: result.model,
    tools_used: toolsUsed,
  };
}
