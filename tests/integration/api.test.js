import crypto from 'node:crypto';
import http from 'node:http';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { prisma, disconnectDatabase } from '../../src/config/database.js';
import { redis, disconnectRedis } from '../../src/config/redis.js';
import { closeDispatchQueue, getDispatchQueue } from '../../src/queues/dispatch.queue.js';
import { startDispatchWorker } from '../../src/workers/dispatch.worker.js';
import { riderLocKey, RIDERS_GEO_KEY } from '../../src/modules/riders/riders.service.js';
import { trackingGateway } from '../../src/modules/tracking/tracking.gateway.js';

const app = createApp();
let worker;

function signWebhook(bodyObj, secret = process.env.PAYMENT_WEBHOOK_SECRET) {
  const raw = JSON.stringify(bodyObj);
  const ts = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${ts}.${raw}`, 'utf8').digest('hex');
  return { raw, signature: `t=${ts},v1=${v1}` };
}

beforeAll(async () => {
  const [{ db }] = await prisma.$queryRaw`SELECT current_database() AS db`;
  if (db !== 'tomato_live_test') {
    throw new Error(`Refusing to run integration tests against non-test database: ${db}`);
  }
  await redis.ping();
  await redis.del(RIDERS_GEO_KEY);
  await getDispatchQueue().obliterate({ force: true }).catch(() => {});
  worker = startDispatchWorker();
});

afterAll(async () => {
  await trackingGateway.close();
  if (worker) await worker.close();
  await closeDispatchQueue();
  await disconnectRedis();
  await disconnectDatabase();
});

describe('Tomato Live API Integration Tests', () => {
  let customerToken;
  let customer2Token;
  let restaurantId;
  let restaurantToken;
  let riderId;
  let riderToken;
  let orderId;

  afterAll(async () => {
    if (riderId) {
      await redis.zrem(RIDERS_GEO_KEY, riderId).catch(() => {});
      await redis.del(riderLocKey(riderId)).catch(() => {});
    }
    if (orderId) {
      await prisma.order.deleteMany({ where: { id: orderId } }).catch(() => {});
    }
  });

  test('1. Customer, Restaurant, and Rider registration & login', async () => {
    const suffix = Date.now();

    const custReg = await request(app).post('/api/auth/register').send({
      email: `cust1-${suffix}@test.com`,
      password: 'Password123!',
      name: 'Customer One',
      role: 'CUSTOMER',
    });
    expect(custReg.status).toBe(201);
    expect(custReg.body.token).toBeTruthy();

    const custLogin = await request(app).post('/api/auth/login').send({
      email: `cust1-${suffix}@test.com`,
      password: 'Password123!',
    });
    expect(custLogin.status).toBe(200);
    customerToken = custLogin.body.token;

    // Duplicate email rejected
    const dupReg = await request(app).post('/api/auth/register').send({
      email: `cust1-${suffix}@test.com`,
      password: 'Password123!',
      name: 'Duplicate',
      role: 'CUSTOMER',
    });
    expect(dupReg.status).toBe(409);

    // Invalid credentials rejected
    const badLogin = await request(app).post('/api/auth/login').send({
      email: `cust1-${suffix}@test.com`,
      password: 'WrongPassword!',
    });
    expect(badLogin.status).toBe(401);

    const cust2Reg = await request(app).post('/api/auth/register').send({
      email: `cust2-${suffix}@test.com`,
      password: 'Password123!',
      name: 'Customer Two',
      role: 'CUSTOMER',
    });
    expect(cust2Reg.status).toBe(201);
    customer2Token = cust2Reg.body.token;

    const restReg = await request(app).post('/api/auth/register').send({
      email: `rest-${suffix}@test.com`,
      password: 'Password123!',
      name: 'Spice Garden',
      role: 'RESTAURANT',
      lat: 26.9124,
      lng: 75.7873,
    });
    expect(restReg.status).toBe(201);
    restaurantId = restReg.body.user.actorId;
    restaurantToken = restReg.body.token;

    const riderReg = await request(app).post('/api/auth/register').send({
      email: `rider-${suffix}@test.com`,
      password: 'Password123!',
      name: 'Rider One',
      role: 'RIDER',
      capacity: 2,
    });
    expect(riderReg.status).toBe(201);
    riderId = riderReg.body.user.actorId;
    riderToken = riderReg.body.token;
  });

  test('2. Role-based access control', async () => {
    const res = await request(app)
      .post(`/api/riders/${riderId}/location`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ lat: 26.9124, lng: 75.7873 });
    expect(res.status).toBe(403);
  });

  test('3 & 4. Order creation and duplicate Idempotency-Key handling', async () => {
    const idemKey = `idem-${Date.now()}`;
    const payload = {
      restaurant_id: restaurantId,
      delivery_lat: 26.92,
      delivery_lng: 75.79,
      items: [{ name: 'Paneer Tikka', quantity: 2, unit_price: 50 }],
    };

    const res1 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', idemKey)
      .send(payload);
    expect(res1.status).toBe(201);
    expect(res1.body.id).toBeTruthy();
    expect(res1.body.status).toBe('PLACED');
    expect(res1.body.total).toBe(100);
    orderId = res1.body.id;

    const res2 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', idemKey)
      .send(payload);
    expect(res2.status).toBe(201);
    expect(res2.body.id).toBe(orderId);

    // Different idempotency key creates a distinct order
    const res3 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `${idemKey}-different`)
      .send(payload);
    expect(res3.status).toBe(201);
    expect(res3.body.id).not.toBe(orderId);
  });

  test('5. Illegal order transitions & payment-before-accept enforcement', async () => {
    // Cannot accept before payment succeeds
    const acceptBeforePay = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(acceptBeforePay.status).toBe(409);

    // Cannot skip directly to DELIVERED
    const skipToDelivered = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'DELIVERED' });
    expect([403, 409]).toContain(skipToDelivered.status);
  });

  test('6, 7 & 8. Payment webhook valid signature, invalid signature, and replay protection', async () => {
    const eventBody = {
      id: `evt-${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 100 },
    };

    // Invalid signature
    const bad = signWebhook(eventBody, 'wrong_secret');
    const badRes = await request(app)
      .post('/api/payments/webhook')
      .set('X-Signature', bad.signature)
      .set('Content-Type', 'application/json')
      .send(bad.raw);
    expect(badRes.status).toBe(401);

    // Valid signature
    const good = signWebhook(eventBody);
    const goodRes = await request(app)
      .post('/api/payments/webhook')
      .set('X-Signature', good.signature)
      .set('Content-Type', 'application/json')
      .send(good.raw);
    expect(goodRes.status).toBe(200);
    expect(goodRes.body.payment_status).toBe('SUCCEEDED');

    // Replayed webhook
    const replayRes = await request(app)
      .post('/api/payments/webhook')
      .set('X-Signature', good.signature)
      .set('Content-Type', 'application/json')
      .send(good.raw);
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.idempotent).toBe(true);
  });

  test('9 & 10. Rider location updates and offline detection (>60s)', async () => {
    const locRes = await request(app)
      .post(`/api/riders/${riderId}/location`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ lat: 26.9125, lng: 75.7874, available: true });
    expect(locRes.status).toBe(200);

    // Simulate rider silent for 65 seconds
    await redis.hset(riderLocKey(riderId), 'updatedAt', String(Date.now() - 65000));
    const { getRiderLiveState } = await import('../../src/modules/riders/riders.service.js');
    const staleState = await getRiderLiveState(riderId);
    expect(staleState.online).toBe(false);

    // Refresh rider ping so rider is online for dispatch
    await request(app)
      .post(`/api/riders/${riderId}/location`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ lat: 26.9125, lng: 75.7874, available: true });
  });

  test('11. Asynchronous dispatch on READY & rider offer acceptance', async () => {
    const acceptRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(acceptRes.status).toBe(200);

    const readyRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });
    expect(readyRes.status).toBe(200);

    // Poll briefly for BullMQ worker to create offer
    let offers = [];
    for (let i = 0; i < 20; i++) {
      const offersRes = await request(app)
        .get(`/api/riders/${riderId}/offers`)
        .set('Authorization', `Bearer ${riderToken}`);
      if (offersRes.body.offers.length > 0) {
        offers = offersRes.body.offers;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    expect(offers.length).toBeGreaterThan(0);
    const offerId = offers[0].offer_id;

    const claimRes = await request(app)
      .post(`/api/riders/${riderId}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${riderToken}`);
    expect(claimRes.status).toBe(200);
    expect(claimRes.body.accepted).toBe(true);
    expect(claimRes.body.order_id).toBe(orderId);
  });

  test('17. SSE live tracking streams initial event, live rider.location to multiple clients, and replays Last-Event-ID', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const { port } = server.address();

    // A. Health endpoint (real PostgreSQL + Redis)
    const healthRes = await request(app).get('/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe('ok');
    expect(healthRes.body.checks).toEqual({ database: 'up', redis: 'up' });

    // B. Swagger /docs endpoint
    const docsRes = await request(app).get('/docs/');
    expect(docsRes.status).toBe(200);
    expect(docsRes.text.toLowerCase()).toContain('swagger');

    // C. Tracking token issuance & authorization
    const tokForbidden = await request(app)
      .post(`/api/orders/${orderId}/track-token`)
      .set('Authorization', `Bearer ${customer2Token}`);
    expect(tokForbidden.status).toBe(403);

    const tokRes = await request(app)
      .post(`/api/orders/${orderId}/track-token`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(tokRes.status).toBe(200);
    const trackingToken = tokRes.body.tracking_token;
    expect(trackingToken).toBeTruthy();

    // Scoped tracking token cannot be used as general API JWT
    const generalUseRes = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${trackingToken}`);
    expect(generalUseRes.status).toBe(403);

    // D. Two simultaneous SSE clients (Bearer + tracking_token) receive snapshot & live rider.location
    const openSseClient = (path, headers = {}) =>
      new Promise((resolve, reject) => {
        let buffer = '';
        let snapshotResolved = false;
        const waiters = [];
        const req = http.get(`http://127.0.0.1:${port}${path}`, { headers }, (res) => {
          if (res.statusCode !== 200) {
            req.destroy();
            return reject(new Error(`SSE failed with status ${res.statusCode}`));
          }
          res.on('data', (chunk) => {
            buffer += chunk.toString();
            for (let i = waiters.length - 1; i >= 0; i--) {
              if (waiters[i].pred(buffer)) {
                const w = waiters.splice(i, 1)[0];
                w.res(buffer);
              }
            }
            if (!snapshotResolved && buffer.includes('event: order.snapshot') && buffer.includes('\n\n')) {
              snapshotResolved = true;
              resolve({
                req,
                getBuffer: () => buffer,
                waitFor: (pred, timeoutMs = 4000) =>
                  new Promise((resW, rejW) => {
                    if (pred(buffer)) return resW(buffer);
                    const timer = setTimeout(() => rejW(new Error(`SSE wait timeout; buffer=${buffer}`)), timeoutMs);
                    waiters.push({
                      pred,
                      res: (b) => {
                        clearTimeout(timer);
                        resW(b);
                      },
                    });
                  }),
              });
            }
          });
        });
        req.on('error', (err) => {
          if (err.code !== 'ECONNRESET' && !snapshotResolved) reject(err);
        });
      });

    const client1 = await openSseClient(`/api/orders/${orderId}/track`, {
      Authorization: `Bearer ${customerToken}`,
    });
    const client2 = await openSseClient(
      `/api/orders/${orderId}/track?tracking_token=${encodeURIComponent(trackingToken)}`
    );

    expect(client1.getBuffer()).toContain('event: order.snapshot');
    expect(client1.getBuffer()).toContain(orderId);
    expect(client2.getBuffer()).toContain('event: order.snapshot');

    // Publish real rider location update via API
    const newLat = 26.9188;
    const newLng = 75.7922;
    const locUpdateRes = await request(app)
      .post(`/api/riders/${riderId}/location`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ lat: newLat, lng: newLng, available: true });
    expect(locUpdateRes.status).toBe(200);

    await Promise.all([
      client1.waitFor((b) => b.includes('event: rider.location') && b.includes(String(newLat))),
      client2.waitFor((b) => b.includes('event: rider.location') && b.includes(String(newLat))),
    ]);

    expect(client1.getBuffer()).toContain('event: delivery.eta');
    expect(client2.getBuffer()).toContain(String(newLng));

    client1.req.destroy();
    client2.req.destroy();

    // E. Last-Event-ID replay over real PostgreSQL OrderEvent
    const anchorEvent = await prisma.orderEvent.findFirst({
      where: { orderId },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    expect(anchorEvent).toBeTruthy();

    const pickRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ status: 'PICKED_UP' });
    expect(pickRes.status).toBe(200);

    const replayClient = await openSseClient(`/api/orders/${orderId}/track`, {
      Authorization: `Bearer ${customerToken}`,
      'Last-Event-ID': anchorEvent.id,
    });
    const replayBuf = replayClient.getBuffer();
    expect(replayBuf).toContain('ORDER_PICKED_UP');
    expect(replayBuf).toContain('event: order.snapshot');
    expect(replayBuf.match(/ORDER_PICKED_UP/g)?.length).toBe(1);

    replayClient.req.destroy();
    await new Promise((resolve) => server.close(resolve));
  });

  test('18 & 19. Customer data isolation & AI support grounding', async () => {
    // Customer 2 cannot view Customer 1's order
    const isolatedRes = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${customer2Token}`);
    expect(isolatedRes.status).toBe(403);

    // Customer 2 cannot ask support about Customer 1's order
    const supportIsolated = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer2Token}`)
      .send({ order_id: orderId, question: 'Where is my order?' });
    expect(supportIsolated.status).toBe(403);

    // Customer 1 receives grounded support answer
    const supportRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ order_id: orderId, question: 'Where is my order?' });
    expect(supportRes.status).toBe(200);
    expect(supportRes.body.grounded_data.order_status.order_id).toBe(orderId);
    expect(supportRes.body.answer).toContain(orderId);
  });
});
