import { prisma } from '../../config/database.js';
import { ForbiddenError, NotFoundError } from '../../utils/errors.js';
import { getRiderLiveState } from '../riders/riders.service.js';
import { calculateDetailedETA } from '../tracking/eta.service.js';
import { classifyOrderDelay } from './delay.service.js';

function assertSupportOrderAccess(order, user) {
  if (!user) {
    throw new ForbiddenError('Authentication required');
  }
  if (user.role === 'ADMIN') return;
  if (user.role === 'CUSTOMER' && order.customerId === user.actorId) return;
  if (user.role === 'RESTAURANT' && order.restaurantId === user.actorId) return;
  if (user.role === 'RIDER' && order.riderId === user.actorId) return;
  throw new ForbiddenError('You do not have access to this order');
}

async function loadAuthorizedOrder(orderId, user) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: { select: { id: true, name: true, lat: true, lng: true } },
      rider: { select: { id: true, lastLat: true, lastLng: true, lastSeenAt: true } },
      payments: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { id: true, status: true, amount: true, createdAt: true },
      },
    },
  });

  if (!order) {
    throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
  }

  assertSupportOrderAccess(order, user);
  return order;
}

export const TOOL_DEFINITIONS = [
  {
    name: 'get_order_status',
    description: 'Get the current order status and lifecycle timestamps for an authorized order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_payment_status',
    description: 'Get the current payment status, order total, and safe payment reference.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_delivery_tracking',
    description: 'Get assigned rider availability, latest valid coordinates, and live/stale state.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
  {
    name: 'estimate_delivery_time',
    description: 'Calculate approximate delivery ETA using the Haversine ETA service.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_order_history',
    description: 'Get chronological OrderEvent records and deterministic delay classification.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
];

const ALLOWLISTED_TOOLS = {
  async get_order_status(orderId, user) {
    const order = await loadAuthorizedOrder(orderId, user);
    return {
      order_id: order.id,
      status: order.status,
      restaurant_name: order.restaurant.name,
      rider_assigned: Boolean(order.riderId),
      placed_at: order.placedAt,
      accepted_at: order.acceptedAt,
      ready_at: order.readyAt,
      assigned_at: order.assignedAt,
      picked_up_at: order.pickedUpAt,
      delivered_at: order.deliveredAt,
      cancelled_at: order.cancelledAt,
    };
  },

  async get_payment_status(orderId, user) {
    const order = await loadAuthorizedOrder(orderId, user);
    const latestPayment = order.payments?.[0] || null;
    return {
      order_id: order.id,
      payment_status: order.paymentStatus,
      amount: Number(order.total),
      payment_reference: latestPayment ? latestPayment.id : null,
    };
  },

  async get_delivery_tracking(orderId, user) {
    const order = await loadAuthorizedOrder(orderId, user);
    if (!order.riderId) {
      return {
        available: false,
        rider_assigned: false,
        state: 'UNASSIGNED',
        reason: 'No rider assigned yet',
      };
    }

    const live = await getRiderLiveState(order.riderId);
    if (!live.online) {
      return {
        available: false,
        rider_assigned: true,
        state: 'STALE',
        reason: 'Rider location update unavailable or stale (>60s)',
      };
    }

    return {
      available: true,
      rider_assigned: true,
      state: 'LIVE',
      lat: live.lat,
      lng: live.lng,
      updated_at: new Date(live.updatedAt).toISOString(),
    };
  },

  async estimate_delivery_time(orderId, user) {
    const order = await loadAuthorizedOrder(orderId, user);
    const live = order.riderId ? await getRiderLiveState(order.riderId) : null;
    return calculateDetailedETA({
      status: order.status,
      riderLocation: live,
      restaurantLocation: order.restaurant,
      deliveryLocation: { lat: order.deliveryLat, lng: order.deliveryLng },
    });
  },

  async get_order_history(orderId, user) {
    const order = await loadAuthorizedOrder(orderId, user);
    const [events, live] = await Promise.all([
      prisma.orderEvent.findMany({
        where: { orderId },
        orderBy: { createdAt: 'asc' },
        select: { eventType: true, status: true, note: true, createdAt: true },
      }),
      order.riderId ? getRiderLiveState(order.riderId) : Promise.resolve(null),
    ]);

    const eta = calculateDetailedETA({
      status: order.status,
      riderLocation: live,
      restaurantLocation: order.restaurant,
      deliveryLocation: { lat: order.deliveryLat, lng: order.deliveryLng },
    });

    const delay = classifyOrderDelay({ order, riderLiveState: live, eta });

    return {
      order_id: order.id,
      delay_classification: delay,
      events: events.map((e) => ({
        event_type: e.eventType,
        status: e.status,
        note: e.note,
        created_at: e.createdAt,
      })),
    };
  },
};

export async function executeSupportTool({ toolName, orderId, authorizedOrderId, user }) {
  const fn = ALLOWLISTED_TOOLS[toolName];
  if (!fn) {
    throw new ForbiddenError(`Tool "${toolName}" is not allowlisted`, 'TOOL_NOT_ALLOWED');
  }
  // Enforce that tools cannot be redirected to another order_id via prompt injection
  if (authorizedOrderId && orderId !== authorizedOrderId) {
    throw new ForbiddenError('Tool order_id does not match authorized request order_id');
  }
  return fn(orderId || authorizedOrderId, user);
}
