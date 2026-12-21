import crypto from 'node:crypto';
import { jest } from '@jest/globals';

const mockTx = {
  $queryRaw: jest.fn(),
  webhookEvent: { findUnique: jest.fn(), create: jest.fn() },
  order: { update: jest.fn() },
  payment: { create: jest.fn() },
  orderEvent: { create: jest.fn() },
};

const mockPrisma = {
  $transaction: jest.fn(async (cb) => cb(mockTx)),
  webhookEvent: { findUnique: jest.fn() },
};

jest.unstable_mockModule('../../src/config/database.js', () => ({
  prisma: mockPrisma,
  disconnectDatabase: jest.fn(),
}));

jest.unstable_mockModule('../../src/config/redis.js', () => ({
  redis: { publish: jest.fn().mockResolvedValue(1) },
  createBullMQConnection: jest.fn(),
  createSubscriberClient: jest.fn(),
  disconnectRedis: jest.fn(),
}));

const {
  verifyWebhookSignature,
  parseSignatureHeader,
  processPaymentWebhook,
} = await import('../../src/modules/payments/payments.service.js');

function signPayload(rawBody, timestamp, secret = 'whsec_aiopen_r2_test') {
  const sig = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

describe('Payment Webhook Security, Idempotency & Integrity Unit Tests (Mocked DB)', () => {
  const payload = {
    id: 'evt_1',
    type: 'payment.succeeded',
    data: { order_id: '00000000-0000-0000-0000-000000000001', amount: 100 },
  };
  const rawBody = JSON.stringify(payload);

  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.webhookEvent.findUnique.mockResolvedValue(null);
    mockTx.webhookEvent.findUnique.mockResolvedValue(null);
  });

  test('accepts valid HMAC-SHA256 signature within tolerance', () => {
    const ts = Math.floor(Date.now() / 1000);
    const header = signPayload(rawBody, ts);
    expect(() => verifyWebhookSignature({ rawBody, signatureHeader: header })).not.toThrow();
  });

  test('rejects forged signature, wrong secret, and whitespace-altered raw body', () => {
    const ts = Math.floor(Date.now() / 1000);
    const header = signPayload(rawBody, ts);
    const wrongSecretHeader = signPayload(rawBody, ts, 'wrong_secret');

    expect(() => verifyWebhookSignature({ rawBody, signatureHeader: wrongSecretHeader })).toThrow(
      'Invalid webhook signature'
    );

    const alteredRaw = `{ "id": "evt_1", "type": "payment.succeeded", "data": { "order_id": "00000000-0000-0000-0000-000000000001", "amount": 100 } }`;
    expect(() => verifyWebhookSignature({ rawBody: alteredRaw, signatureHeader: header })).toThrow(
      'Invalid webhook signature'
    );
  });

  test('rejects stale past timestamp and future timestamp outside tolerance', () => {
    const staleTs = Math.floor(Date.now() / 1000) - 1000;
    expect(() =>
      verifyWebhookSignature({ rawBody, signatureHeader: signPayload(rawBody, staleTs) })
    ).toThrow('outside tolerance window');

    const futureTs = Math.floor(Date.now() / 1000) + 1000;
    expect(() =>
      verifyWebhookSignature({ rawBody, signatureHeader: signPayload(rawBody, futureTs) })
    ).toThrow('outside tolerance window');
  });

  test('rejects missing or malformed signature header', () => {
    expect(() => parseSignatureHeader('')).toThrow('Missing X-Signature header');
    expect(() => parseSignatureHeader('t=abc,v1=123')).toThrow('Malformed X-Signature header');
    expect(() => parseSignatureHeader('t=1700000000,v1=short')).toThrow('Malformed X-Signature header');
  });

  test('handles concurrent duplicate P2002 on WebhookEvent idempotently', async () => {
    const ts = Math.floor(Date.now() / 1000);
    const sig = signPayload(rawBody, ts);

    mockPrisma.$transaction.mockRejectedValueOnce({ code: 'P2002' });
    mockPrisma.webhookEvent.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ eventId: 'evt_1', orderId: payload.data.order_id });

    const res = await processPaymentWebhook({ rawBody, signatureHeader: sig, payload });
    expect(res).toEqual({
      received: true,
      idempotent: true,
      event_id: 'evt_1',
      order_id: payload.data.order_id,
    });
  });

  test('rejects amount mismatch with 422', async () => {
    const ts = Math.floor(Date.now() / 1000);
    const sig = signPayload(rawBody, ts);
    mockTx.$queryRaw.mockResolvedValue([
      { id: payload.data.order_id, status: 'PLACED', payment_status: 'PENDING', total: '99.99' },
    ]);

    await expect(
      processPaymentWebhook({ rawBody, signatureHeader: sig, payload })
    ).rejects.toMatchObject({ statusCode: 422, code: 'AMOUNT_MISMATCH' });
  });

  test('payment.failed after SUCCEEDED does not overwrite SUCCEEDED', async () => {
    const failPayload = { ...payload, id: 'evt_fail_late', type: 'payment.failed' };
    const failRaw = JSON.stringify(failPayload);
    const ts = Math.floor(Date.now() / 1000);
    const sig = signPayload(failRaw, ts);

    mockTx.$queryRaw.mockResolvedValue([
      { id: failPayload.data.order_id, status: 'ACCEPTED', payment_status: 'SUCCEEDED', total: '100.00' },
    ]);

    const res = await processPaymentWebhook({ rawBody: failRaw, signatureHeader: sig, payload: failPayload });
    expect(res.payment_status).toBe('SUCCEEDED');
    expect(res.ignored_reason).toBe('Payment already succeeded');
    expect(mockTx.order.update).not.toHaveBeenCalled();
  });

  test('rejects payment.succeeded for a CANCELLED order', async () => {
    const ts = Math.floor(Date.now() / 1000);
    const sig = signPayload(rawBody, ts);
    mockTx.$queryRaw.mockResolvedValue([
      { id: payload.data.order_id, status: 'CANCELLED', payment_status: 'PENDING', total: '100.00' },
    ]);

    await expect(
      processPaymentWebhook({ rawBody, signatureHeader: sig, payload })
    ).rejects.toMatchObject({ statusCode: 400, code: 'ORDER_CANCELLED' });
  });
});
