import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database.js';
import { redis } from '../../config/redis.js';
import { logger } from '../../config/logger.js';
import { enqueueOrderDispatch } from '../../queues/dispatch.queue.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../utils/errors.js';

const VALID_TRANSITIONS = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

function hashPayload(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function formatOrderResponse(order) {
  return {
    id: order.id,
    status: order.status,
    payment_status: order.paymentStatus,
    total: Number(order.total),
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    rider_id: order.riderId,
    delivery_lat: order.deliveryLat,
    delivery_lng: order.deliveryLng,
    delivery_address: order.deliveryAddress,
    placed_at: order.placedAt,
    accepted_at: order.acceptedAt,
    ready_at: order.readyAt,
    assigned_at: order.assignedAt,
    picked_up_at: order.pickedUpAt,
    delivered_at: order.deliveredAt,
    cancelled_at: order.cancelledAt,
    ...(order.items
      ? {
          items: order.items.map((item) => ({
            id: item.id,
            menu_item_id: item.menuItemId,
            name: item.name,
            quantity: item.quantity,
            unit_price: Number(item.unitPrice),
          })),
        }
      : {}),
  };
}

export async function publishOrderUpdate(orderId, payload) {
  try {
    await redis.publish(
      `order:updates:${orderId}`,
      JSON.stringify({
        order_id: orderId,
        timestamp: new Date().toISOString(),
        ...payload,
      })
    );
  } catch (err) {
    logger.warn({ err, orderId }, 'Failed to publish order update to Redis');
  }
}

export async function createOrder({ user, body, idempotencyKey }) {
  const customerId = user.role === 'ADMIN' && body.customer_id ? body.customer_id : user.actorId;
  if (!customerId) {
    throw new ForbiddenError('Only customers can place orders');
  }

  const requestHash = hashPayload({ customerId, ...body });

  if (idempotencyKey) {
    const existing = await prisma.idempotencyRecord.findUnique({
      where: { customerId_key: { customerId, key: idempotencyKey } },
    });

    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new ConflictError(
          'Idempotency-Key was already used with a different request payload',
          'IDEMPOTENCY_KEY_MISMATCH'
        );
      }
      return {
        statusCode: existing.responseStatus,
        data: existing.responseBody,
        idempotentReplay: true,
      };
    }
  }

  const restaurant = await prisma.restaurant.findUnique({
    where: { id: body.restaurant_id },
  });
  if (!restaurant) {
    throw new NotFoundError('Restaurant not found', 'RESTAURANT_NOT_FOUND');
  }
  if (!restaurant.isOpen) {
    throw new BadRequestError('Restaurant is currently closed', null, 'RESTAURANT_CLOSED');
  }

  const menuItemIds = body.items.map((i) => i.menu_item_id).filter(Boolean);
  const dbMenuItems = menuItemIds.length
    ? await prisma.menuItem.findMany({
        where: { id: { in: menuItemIds }, restaurantId: restaurant.id },
      })
    : [];
  const menuMap = new Map(dbMenuItems.map((m) => [m.id, m]));

  const resolvedItems = body.items.map((item) => {
    if (item.menu_item_id) {
      const menu = menuMap.get(item.menu_item_id);
      if (!menu) {
        throw new BadRequestError(`Menu item ${item.menu_item_id} not found for this restaurant`);
      }
      if (!menu.isAvailable) {
        throw new BadRequestError(`Menu item ${menu.name} is currently unavailable`);
      }
      return {
        menuItemId: menu.id,
        name: menu.name,
        quantity: item.quantity,
        unitPrice: new Prisma.Decimal(menu.price),
      };
    }

    const price = item.unit_price ?? item.price;
    return {
      menuItemId: null,
      name: item.name,
      quantity: item.quantity,
      unitPrice: new Prisma.Decimal(price),
    };
  });

  const total = resolvedItems
    .reduce((sum, item) => sum.add(item.unitPrice.mul(item.quantity)), new Prisma.Decimal(0))
    .toDecimalPlaces(2);

  try {
    const order = await prisma.$transaction(async (tx) => {
      const created = await tx.order.create({
        data: {
          customerId,
          restaurantId: restaurant.id,
          status: 'PLACED',
          paymentStatus: 'PENDING',
          total,
          deliveryLat: body.delivery_lat,
          deliveryLng: body.delivery_lng,
          deliveryAddress: body.delivery_address || null,
          items: {
            create: resolvedItems,
          },
          events: {
            create: {
              eventType: 'ORDER_CREATED',
              status: 'PLACED',
              actorRole: user.role,
              actorId: user.userId,
              note: 'Order placed by customer',
            },
          },
        },
        include: { items: true },
      });

      const formatted = formatOrderResponse(created);

      if (idempotencyKey) {
        await tx.idempotencyRecord.create({
          data: {
            key: idempotencyKey,
            customerId,
            requestHash,
            orderId: created.id,
            responseStatus: 201,
            responseBody: formatted,
          },
        });
      }

      return formatted;
    });

    return { statusCode: 201, data: order, idempotentReplay: false };
  } catch (err) {
    // Handle concurrent race on same Idempotency-Key
    if (err.code === 'P2002' && idempotencyKey) {
      const existing = await prisma.idempotencyRecord.findUnique({
        where: { customerId_key: { customerId, key: idempotencyKey } },
      });
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new ConflictError(
            'Idempotency-Key was already used with a different request payload',
            'IDEMPOTENCY_KEY_MISMATCH'
          );
        }
        return {
          statusCode: existing.responseStatus,
          data: existing.responseBody,
          idempotentReplay: true,
        };
      }
    }
    throw err;
  }
}

export async function getOrderById({ orderId, user }) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      items: true,
      restaurant: {
        select: { id: true, name: true, lat: true, lng: true, address: true },
      },
      events: {
        orderBy: { createdAt: 'asc' },
      },
    },
  });

  if (!order) {
    throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
  }

  if (user.role === 'CUSTOMER' && order.customerId !== user.actorId) {
    throw new ForbiddenError('You do not have access to this order');
  }
  if (user.role === 'RESTAURANT' && order.restaurantId !== user.actorId) {
    throw new ForbiddenError('You do not have access to this order');
  }
  if (user.role === 'RIDER' && order.riderId !== user.actorId) {
    throw new ForbiddenError('You do not have access to this order');
  }

  return {
    ...formatOrderResponse(order),
    restaurant: order.restaurant,
    events: order.events.map((e) => ({
      event_type: e.eventType,
      status: e.status,
      note: e.note,
      metadata: e.metadata || undefined,
      created_at: e.createdAt,
    })),
  };
}

const EVENT_TYPE_BY_STATUS = {
  ACCEPTED: 'ORDER_ACCEPTED',
  READY: 'ORDER_READY',
  PICKED_UP: 'ORDER_PICKED_UP',
  DELIVERED: 'ORDER_DELIVERED',
  CANCELLED: 'ORDER_CANCELLED',
};

export async function updateOrderStatus({ orderId, status: targetStatus, note, user }) {
  let previousRiderId = null;

  const updatedOrder = await prisma.$transaction(async (tx) => {
    // Lock order row first to prevent payment/cancellation/assignment races and deadlocks
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;

    const order = await tx.order.findUnique({
      where: { id: orderId },
      include: { items: true },
    });

    if (!order) {
      throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
    }

    previousRiderId = order.riderId;

    // Ownership & role checks per transition
    if (user.role === 'CUSTOMER') {
      if (order.customerId !== user.actorId || targetStatus !== 'CANCELLED') {
        throw new ForbiddenError('Customers can only cancel their own orders');
      }
      if (!['PLACED', 'ACCEPTED'].includes(order.status)) {
        throw new ConflictError('Order cannot be cancelled by customer after it is ready');
      }
    } else if (user.role === 'RESTAURANT') {
      if (order.restaurantId !== user.actorId) {
        throw new ForbiddenError('You do not own this restaurant order');
      }
      if (!['ACCEPTED', 'READY', 'CANCELLED'].includes(targetStatus)) {
        throw new ForbiddenError('Restaurants can only transition orders to ACCEPTED, READY, or CANCELLED');
      }
      if (targetStatus === 'CANCELLED' && order.status === 'PICKED_UP') {
        throw new ConflictError('Order cannot be cancelled by restaurant after pickup');
      }
    } else if (user.role === 'RIDER') {
      if (order.riderId !== user.actorId) {
        throw new ForbiddenError('You are not assigned to this order');
      }
      if (!['PICKED_UP', 'DELIVERED'].includes(targetStatus)) {
        throw new ForbiddenError('Riders can only transition orders to PICKED_UP or DELIVERED');
      }
    } else if (user.role !== 'ADMIN') {
      throw new ForbiddenError('Insufficient permissions');
    }

    const allowedNext = VALID_TRANSITIONS[order.status] || [];
    if (!allowedNext.includes(targetStatus)) {
      throw new ConflictError(
        `Invalid status transition from ${order.status} to ${targetStatus}`,
        'INVALID_STATUS_TRANSITION'
      );
    }

    // Critical Payment Rule: cannot transition to ACCEPTED until payment succeeds
    if (targetStatus === 'ACCEPTED' && order.paymentStatus !== 'SUCCEEDED') {
      throw new ConflictError(
        'Order cannot be accepted until payment has succeeded',
        'PAYMENT_REQUIRED'
      );
    }

    if (targetStatus === 'PICKED_UP' && !order.riderId) {
      throw new ConflictError('Order cannot be picked up without an assigned rider', 'RIDER_NOT_ASSIGNED');
    }

    const now = new Date();
    const timestampPatch = {};
    if (targetStatus === 'ACCEPTED') timestampPatch.acceptedAt = now;
    if (targetStatus === 'READY') timestampPatch.readyAt = now;
    if (targetStatus === 'PICKED_UP') timestampPatch.pickedUpAt = now;
    if (targetStatus === 'DELIVERED') timestampPatch.deliveredAt = now;
    if (targetStatus === 'CANCELLED') {
      timestampPatch.cancelledAt = now;
      timestampPatch.riderId = null;
    }

    // Atomic conditional update to prevent concurrent transition races
    const result = await tx.order.updateMany({
      where: {
        id: order.id,
        status: order.status,
      },
      data: {
        status: targetStatus,
        ...timestampPatch,
      },
    });

    if (result.count === 0) {
      throw new ConflictError('Order status changed concurrently; please retry', 'CONCURRENT_MODIFICATION');
    }

    // Release rider capacity when delivered or cancelled after assignment
    if ((targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') && order.riderId) {
      await tx.$executeRaw`
        UPDATE riders
        SET active_order_count = GREATEST(active_order_count - 1, 0)
        WHERE id = ${order.riderId}
      `;
    }

    if (targetStatus === 'CANCELLED') {
      await tx.deliveryOffer.updateMany({
        where: { orderId: order.id, status: 'PENDING' },
        data: { status: 'CANCELLED', respondedAt: now },
      });
    }

    const eventMetadata =
      targetStatus === 'CANCELLED'
        ? {
            refund_required: order.paymentStatus === 'SUCCEEDED',
            previous_rider_id: order.riderId,
          }
        : undefined;

    await tx.orderEvent.create({
      data: {
        orderId: order.id,
        eventType: EVENT_TYPE_BY_STATUS[targetStatus] || 'ORDER_STATUS_CHANGED',
        status: targetStatus,
        actorRole: user.role,
        actorId: user.userId,
        note: note || `Order transitioned to ${targetStatus}`,
        ...(eventMetadata ? { metadata: eventMetadata } : {}),
      },
    });

    return tx.order.findUnique({
      where: { id: order.id },
      include: { items: true },
    });
  });

  if ((targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') && previousRiderId) {
    try {
      await redis.srem(`rider:orders:${previousRiderId}`, updatedOrder.id);
    } catch (err) {
      logger.warn({ err, orderId: updatedOrder.id, riderId: previousRiderId }, 'Failed to remove active order from Redis');
    }
  }

  // Publish SSE update
  await publishOrderUpdate(updatedOrder.id, {
    type: 'status',
    status: updatedOrder.status,
    rider_id: updatedOrder.riderId,
  });

  // Enqueue asynchronous dispatch when order becomes READY
  if (updatedOrder.status === 'READY') {
    await enqueueOrderDispatch(updatedOrder.id);
  }

  return formatOrderResponse(updatedOrder);
}
