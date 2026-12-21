import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database.js';
import { env } from '../../config/env.js';
import {
  BadRequestError,
  NotFoundError,
  UnauthorizedError,
  UnprocessableError,
} from '../../utils/errors.js';
import { publishOrderUpdate } from '../orders/orders.service.js';

export function parseSignatureHeader(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') {
    throw new UnauthorizedError('Missing X-Signature header', 'MISSING_SIGNATURE');
  }

  const parts = headerValue.split(',').map((p) => p.trim());
  let timestamp = null;
  let v1 = null;

  for (const part of parts) {
    const [key, value] = part.split('=');
    if (key === 't') timestamp = value;
    if (key === 'v1') v1 = value;
  }

  if (!timestamp || !v1 || !/^\d+$/.test(timestamp) || !/^[0-9a-fA-F]{64}$/.test(v1)) {
    throw new UnauthorizedError('Malformed X-Signature header', 'MALFORMED_SIGNATURE');
  }

  return { timestamp: Number(timestamp), v1: v1.toLowerCase() };
}

export function verifyWebhookSignature({ rawBody, signatureHeader }) {
  if (!env.PAYMENT_WEBHOOK_SECRET) {
    throw new UnauthorizedError('Webhook secret is not configured', 'WEBHOOK_SECRET_MISSING');
  }

  const { timestamp, v1 } = parseSignatureHeader(signatureHeader);

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - timestamp) > env.WEBHOOK_TOLERANCE_SECONDS) {
    throw new UnauthorizedError('Webhook timestamp is outside tolerance window', 'STALE_TIMESTAMP');
  }

  const signedPayload = `${timestamp}.${rawBody}`;
  const expectedHex = crypto
    .createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET)
    .update(signedPayload, 'utf8')
    .digest('hex');

  const sigBuf = Buffer.from(v1, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    throw new UnauthorizedError('Invalid webhook signature', 'INVALID_SIGNATURE');
  }
}

export async function processPaymentWebhook({ rawBody, signatureHeader, payload }) {
  verifyWebhookSignature({ rawBody, signatureHeader });

  const { id: eventId, type, data } = payload;

  // Idempotent replay check
  const existingEvent = await prisma.webhookEvent.findUnique({
    where: { eventId },
  });

  if (existingEvent) {
    return {
      received: true,
      idempotent: true,
      event_id: eventId,
      order_id: existingEvent.orderId,
    };
  }

  let result;
  try {
    result = await prisma.$transaction(async (tx) => {
      // Re-check inside transaction to handle concurrent duplicate deliveries
      const dup = await tx.webhookEvent.findUnique({ where: { eventId } });
      if (dup) {
        return { idempotent: true, orderId: dup.orderId, paymentStatus: null };
      }

      // Lock order row first to serialize against concurrent cancellation
      const lockedOrders = await tx.$queryRaw`
        SELECT id, status, payment_status, total
        FROM orders
        WHERE id = ${data.order_id}
        FOR UPDATE
      `;
      const order = lockedOrders[0];

      if (!order) {
        throw new NotFoundError('Order not found for payment webhook', 'ORDER_NOT_FOUND');
      }

      const orderTotal = new Prisma.Decimal(order.total).toDecimalPlaces(2);
      const paymentAmount = new Prisma.Decimal(data.amount).toDecimalPlaces(2);

      if (!orderTotal.equals(paymentAmount)) {
        throw new UnprocessableError(
          `Payment amount ${paymentAmount.toFixed(2)} does not match order total ${orderTotal.toFixed(2)}`,
          'AMOUNT_MISMATCH'
        );
      }

      if (type === 'payment.succeeded') {
        if (order.status === 'CANCELLED') {
          throw new BadRequestError('Cannot apply payment to a cancelled order', null, 'ORDER_CANCELLED');
        }

        if (order.payment_status === 'SUCCEEDED') {
          await tx.webhookEvent.create({
            data: { eventId, orderId: order.id, type, amount: paymentAmount },
          });
          return { idempotent: true, orderId: order.id, paymentStatus: 'SUCCEEDED' };
        }

        await tx.order.update({
          where: { id: order.id },
          data: { paymentStatus: 'SUCCEEDED' },
        });

        await tx.payment.create({
          data: {
            orderId: order.id,
            amount: paymentAmount,
            status: 'SUCCEEDED',
            providerEventId: eventId,
          },
        });

        await tx.webhookEvent.create({
          data: {
            eventId,
            orderId: order.id,
            type,
            amount: paymentAmount,
          },
        });

        await tx.orderEvent.create({
          data: {
            orderId: order.id,
            eventType: 'PAYMENT_SUCCEEDED',
            status: order.status,
            note: 'Payment succeeded via signed webhook',
            metadata: { event_id: eventId, amount: paymentAmount.toFixed(2) },
          },
        });

        return { idempotent: false, orderId: order.id, paymentStatus: 'SUCCEEDED' };
      }

      if (type === 'payment.failed') {
        // Never allow a late failure event to overwrite an already-succeeded payment
        if (order.payment_status === 'SUCCEEDED') {
          await tx.webhookEvent.create({
            data: { eventId, orderId: order.id, type, amount: paymentAmount },
          });
          return {
            idempotent: true,
            orderId: order.id,
            paymentStatus: 'SUCCEEDED',
            ignoredReason: 'Payment already succeeded',
          };
        }

        await tx.order.update({
          where: { id: order.id },
          data: { paymentStatus: 'FAILED' },
        });

        await tx.payment.create({
          data: {
            orderId: order.id,
            amount: paymentAmount,
            status: 'FAILED',
            providerEventId: eventId,
          },
        });

        await tx.webhookEvent.create({
          data: {
            eventId,
            orderId: order.id,
            type,
            amount: paymentAmount,
          },
        });

        await tx.orderEvent.create({
          data: {
            orderId: order.id,
            eventType: 'PAYMENT_FAILED',
            status: order.status,
            note: 'Payment failed via signed webhook',
            metadata: { event_id: eventId, amount: paymentAmount.toFixed(2) },
          },
        });

        return { idempotent: false, orderId: order.id, paymentStatus: 'FAILED' };
      }

      throw new BadRequestError(`Unsupported webhook event type: ${type}`);
    });
  } catch (err) {
    // Handle concurrent duplicate webhook race on WebhookEvent.eventId unique constraint
    if (err?.code === 'P2002') {
      const existing = await prisma.webhookEvent.findUnique({ where: { eventId } });
      if (existing) {
        return {
          received: true,
          idempotent: true,
          event_id: eventId,
          order_id: existing.orderId,
        };
      }
    }
    throw err;
  }

  if (!result.idempotent && result.paymentStatus) {
    await publishOrderUpdate(result.orderId, {
      type: 'payment',
      payment_status: result.paymentStatus,
    });
  }

  return {
    received: true,
    idempotent: result.idempotent,
    event_id: eventId,
    order_id: result.orderId,
    ...(result.paymentStatus ? { payment_status: result.paymentStatus } : {}),
    ...(result.ignoredReason ? { ignored_reason: result.ignoredReason } : {}),
  };
}
