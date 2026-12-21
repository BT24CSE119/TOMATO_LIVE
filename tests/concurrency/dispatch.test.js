import crypto from 'node:crypto';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { prisma, disconnectDatabase } from '../../src/config/database.js';
import { redis, disconnectRedis } from '../../src/config/redis.js';
import { closeDispatchQueue, getDispatchQueue, enqueueOrderDispatch } from '../../src/queues/dispatch.queue.js';
import { processDispatchOrder, processExpireOffer } from '../../src/modules/dispatch/dispatch.service.js';
import { flushDispatchOutbox, claimOutboxBatch, purgePublishedOutbox } from '../../src/modules/dispatch/outbox.service.js';
import { RIDERS_GEO_KEY } from '../../src/modules/riders/riders.service.js';

const app = createApp();

function signWebhook(bodyObj) {
  const raw = JSON.stringify(bodyObj);
  const ts = Math.floor(Date.now() / 1000);
  const v1 = crypto
    .createHmac('sha256', process.env.PAYMENT_WEBHOOK_SECRET)
    .update(`${ts}.${raw}`, 'utf8')
    .digest('hex');
  return { raw, signature: `t=${ts},v1=${v1}` };
}

beforeAll(async () => {
  const [{ db }] = await prisma.$queryRaw`SELECT current_database() AS db`;
  if (db !== 'tomato_live_test') {
    throw new Error(`Refusing to run concurrency tests against non-test database: ${db}`);
  }
  await redis.ping();
  await redis.del(RIDERS_GEO_KEY);
});

afterAll(async () => {
  await closeDispatchQueue();
  await disconnectRedis();
  await disconnectDatabase();
});

describe('Dispatch Concurrency, Capacity, Expiry & Nearest Rider Tests', () => {
  test('11, 12, 13, 14, 15, 16: Nearest rider, capacity, expiry, late accept, simultaneous accept & dispatch', async () => {
    const actorsRes = await request(app).post('/api/eval/actors').send({
      riders: 3,
      restaurants: 1,
      customers: 1,
      near: { lat: 26.9124, lng: 75.7873 },
      rider_capacity: 1,
    });
    expect(actorsRes.status).toBe(201);

    const [riderNear, riderMid, riderFar] = actorsRes.body.riders;
    const [restActor] = actorsRes.body.restaurants;
    const [customer] = actorsRes.body.customers;

    const restDetailRes = await request(app).get(`/api/restaurants/${restActor.id}`);
    expect(restDetailRes.status).toBe(200);
    const restaurant = { ...restActor, lat: restDetailRes.body.restaurant.lat, lng: restDetailRes.body.restaurant.lng };

    // Position riders at distinct distances from restaurant
    await request(app)
      .post(`/api/riders/${riderNear.id}/location`)
      .set('Authorization', `Bearer ${riderNear.token}`)
      .send({ lat: restaurant.lat, lng: restaurant.lng, available: true });

    await request(app)
      .post(`/api/riders/${riderMid.id}/location`)
      .set('Authorization', `Bearer ${riderMid.token}`)
      .send({ lat: restaurant.lat + 0.01, lng: restaurant.lng + 0.01, available: true });

    await request(app)
      .post(`/api/riders/${riderFar.id}/location`)
      .set('Authorization', `Bearer ${riderFar.token}`)
      .send({ lat: restaurant.lat + 0.03, lng: restaurant.lng + 0.03, available: true });

    // Create 2 orders and transition them to READY
    const createReadyOrder = async () => {
      const orderRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({
          restaurant_id: restaurant.id,
          delivery_lat: restaurant.lat + 0.02,
          delivery_lng: restaurant.lng + 0.02,
          items: [{ name: 'Burger', quantity: 1, unit_price: 100 }],
        });
      const oid = orderRes.body.id;

      const wh = signWebhook({
        id: `evt-${oid}`,
        type: 'payment.succeeded',
        data: { order_id: oid, amount: 100 },
      });
      await request(app)
        .post('/api/payments/webhook')
        .set('X-Signature', wh.signature)
        .set('Content-Type', 'application/json')
        .send(wh.raw);

      await request(app)
        .post(`/api/orders/${oid}/status`)
        .set('Authorization', `Bearer ${restaurant.token}`)
        .send({ status: 'ACCEPTED' });

      await prisma.order.update({
        where: { id: oid },
        data: { status: 'READY', readyAt: new Date() },
      });

      return oid;
    };

    const order1Id = await createReadyOrder();
    const order2Id = await createReadyOrder();

    // Simultaneous dispatch on order1Id must create only ONE pending offer for nearest rider
    const [d1, d2] = await Promise.all([
      processDispatchOrder({ orderId: order1Id }),
      processDispatchOrder({ orderId: order1Id }),
    ]);

    const createdOffers = [d1, d2].filter((r) => r.status === 'offer_created');
    expect(createdOffers.length).toBe(1);
    expect(createdOffers[0].riderId).toBe(riderNear.id);

    const offerId = createdOffers[0].offerId;

    // Test expiry & late acceptance
    await prisma.deliveryOffer.update({
      where: { id: offerId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    const lateAccept = await request(app)
      .post(`/api/riders/${riderNear.id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${riderNear.token}`);
    expect(lateAccept.status).toBe(409);

    // Expire offer and re-dispatch to next nearest rider (riderMid)
    await processExpireOffer({
      offerId,
      orderId: order1Id,
      riderId: riderNear.id,
      attempt: 0,
      excludedRiderIds: [],
    });

    const redispatch = await processDispatchOrder({
      orderId: order1Id,
      attempt: 1,
      excludedRiderIds: [riderNear.id],
    });
    expect(redispatch.status).toBe('offer_created');
    expect(redispatch.riderId).toBe(riderMid.id);

    // Simultaneous acceptance race on the same offer
    const [a1, a2] = await Promise.all([
      request(app)
        .post(`/api/riders/${riderMid.id}/offers/${redispatch.offerId}/accept`)
        .set('Authorization', `Bearer ${riderMid.token}`),
      request(app)
        .post(`/api/riders/${riderMid.id}/offers/${redispatch.offerId}/accept`)
        .set('Authorization', `Bearer ${riderMid.token}`),
    ]);
    const successes = [a1, a2].filter((r) => r.status === 200);
    const conflicts = [a1, a2].filter((r) => r.status === 409);
    expect(successes.length).toBe(1);
    expect(conflicts.length).toBe(1);

    // riderMid is now at capacity (1/1); dispatching order2Id must NOT pick riderMid
    const dOrder2 = await processDispatchOrder({ orderId: order2Id });
    expect(dOrder2.status).toBe('offer_created');
    expect(dOrder2.riderId).not.toBe(riderMid.id);
  });

  test('100 riders and 300 orders concurrent dispatch produces zero double assignments and zero capacity violations', async () => {
    const actorsRes = await request(app).post('/api/eval/actors').send({
      riders: 100,
      restaurants: 10,
      customers: 20,
      near: { lat: 26.9124, lng: 75.7873 },
      rider_capacity: 3,
    });
    expect(actorsRes.status).toBe(201);

    const { riders, restaurants, customers } = actorsRes.body;

    // Position all 100 riders online
    await Promise.all(
      riders.map((rider, i) =>
        request(app)
          .post(`/api/riders/${rider.id}/location`)
          .set('Authorization', `Bearer ${rider.token}`)
          .send({
            lat: 26.9124 + ((i % 10) - 5) * 0.002,
            lng: 75.7873 + (Math.floor(i / 10) - 5) * 0.002,
            available: true,
          })
      )
    );

    // Create 300 READY & paid orders
    const orderIds = [];
    for (let batch = 0; batch < 300; batch += 50) {
      const created = await Promise.all(
        Array.from({ length: 50 }, async (_, idx) => {
          const i = batch + idx;
          const customer = customers[i % customers.length];
          const restaurant = restaurants[i % restaurants.length];
          const order = await prisma.order.create({
            data: {
              customerId: customer.id,
              restaurantId: restaurant.id,
              status: 'READY',
              paymentStatus: 'SUCCEEDED',
              total: 100,
              deliveryLat: 26.92,
              deliveryLng: 75.79,
              readyAt: new Date(),
            },
          });
          return order.id;
        })
      );
      orderIds.push(...created);
    }

    // Dispatch all 300 orders concurrently
    await Promise.all(orderIds.map((oid) => processDispatchOrder({ orderId: oid })));

    // Simulate simultaneous rider offer acceptance
    await Promise.all(
      riders.map(async (rider) => {
        const offersRes = await request(app)
          .get(`/api/riders/${rider.id}/offers`)
          .set('Authorization', `Bearer ${rider.token}`);
        for (const offer of offersRes.body.offers || []) {
          await request(app)
            .post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`)
            .set('Authorization', `Bearer ${rider.token}`);
        }
      })
    );

    const acceptedByOrder = await prisma.deliveryOffer.groupBy({
      by: ['orderId'],
      where: { orderId: { in: orderIds }, status: 'ACCEPTED' },
      _count: { id: true },
    });
    const doubleAssignments = acceptedByOrder.filter((g) => g._count.id > 1);
    expect(doubleAssignments.length).toBe(0);

    const ridersDb = await prisma.rider.findMany({
      where: { id: { in: riders.map((r) => r.id) } },
      select: { activeOrderCount: true, capacity: true },
    });
    const capacityViolations = ridersDb.filter((r) => r.activeOrderCount > r.capacity);
    expect(capacityViolations.length).toBe(0);
  }, 60000);

  test('P0: Pending-offer UTC comparison works identically in UTC and Asia/Kolkata PostgreSQL sessions', async () => {
    const actorsRes = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 26.9124, lng: 75.7873 },
      rider_capacity: 1,
    });
    const [rider] = actorsRes.body.riders;
    const [rest] = actorsRes.body.restaurants;
    const [cust] = actorsRes.body.customers;

    const order = await prisma.order.create({
      data: {
        customerId: cust.id,
        restaurantId: rest.id,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        total: 100,
        deliveryLat: 26.92,
        deliveryLng: 75.79,
      },
    });

    await prisma.deliveryOffer.create({
      data: {
        orderId: order.id,
        riderId: rider.id,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 25000),
      },
    });

    const expiredOfferOrder = await prisma.order.create({
      data: {
        customerId: cust.id,
        restaurantId: rest.id,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        total: 100,
        deliveryLat: 26.92,
        deliveryLng: 75.79,
      },
    });
    await prisma.deliveryOffer.create({
      data: {
        orderId: expiredOfferOrder.id,
        riderId: rider.id,
        status: 'PENDING',
        expiresAt: new Date(Date.now() - 5000),
      },
    });

    for (const tz of ['UTC', 'Asia/Kolkata']) {
      const counts = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${tz}'`);
        return tx.$queryRaw`
          SELECT COUNT(*)::int AS cnt
          FROM delivery_offers d
          WHERE d.rider_id = ${rider.id}
            AND d.status = 'PENDING'::"OfferStatus"
            AND d.expires_at > (NOW() AT TIME ZONE 'UTC')
        `;
      });
      expect(counts[0].cnt).toBe(1);
    }
  });

  test('P0 & P1: SKIP LOCKED schedules bounded retry when riders are locked, and Tier 2 caps pending offers', async () => {
    await redis.del(RIDERS_GEO_KEY);
    const actorsRes = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 26.9124, lng: 75.7873 },
      rider_capacity: 1,
    });
    const [rider] = actorsRes.body.riders;
    const [restActor] = actorsRes.body.restaurants;
    const [cust] = actorsRes.body.customers;

    const restRes = await request(app).get(`/api/restaurants/${restActor.id}`);
    const rest = restRes.body.restaurant;

    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: rest.lat, lng: rest.lng, available: true });

    const createReady = () =>
      prisma.order.create({
        data: {
          customerId: cust.id,
          restaurantId: rest.id,
          status: 'READY',
          paymentStatus: 'SUCCEEDED',
          total: 100,
          deliveryLat: 26.92,
          deliveryLng: 75.79,
        },
      });

    const o1 = await createReady();
    const o2 = await createReady();
    const o3 = await createReady();

    // Hold rider row locked in an independent transaction
    let releaseLock;
    const lockHeld = new Promise((resolve) => {
      releaseLock = resolve;
    });
    let lockAcquiredResolve;
    const lockAcquired = new Promise((resolve) => {
      lockAcquiredResolve = resolve;
    });

    const lockingTx = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM riders WHERE id = ${rider.id} FOR UPDATE`;
      lockAcquiredResolve();
      await lockHeld;
    });

    await lockAcquired;
    const contendedRes = await processDispatchOrder({ orderId: o1.id, attempt: 0 });
    expect(contendedRes.status).toBe('contended_retry_scheduled');
    expect(contendedRes.attempt).toBe(1);

    // Max attempts bound respected
    const maxRes = await processDispatchOrder({ orderId: o1.id, attempt: 15 });
    expect(maxRes.status).toBe('max_attempts_reached');

    releaseLock();
    await lockingTx;

    // Tier 2 cap: capacity=1 -> max 2 pending offers (o1, o2), o3 must retry instead of piling onto rider
    const r1 = await processDispatchOrder({ orderId: o1.id });
    const r2 = await processDispatchOrder({ orderId: o2.id });
    const r3 = await processDispatchOrder({ orderId: o3.id });

    expect(r1.status).toBe('offer_created');
    expect(r2.status).toBe('offer_created');
    expect(r3.status).toBe('contended_retry_scheduled');
  });

  test('P1: CAPACITY_EXCEEDED supersedes offer into DispatchOutbox and recovers via flushDispatchOutbox', async () => {
    await redis.del(RIDERS_GEO_KEY);
    const actorsRes = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 26.9124, lng: 75.7873 },
      rider_capacity: 1,
    });
    const [rider] = actorsRes.body.riders;
    const [rest] = actorsRes.body.restaurants;
    const [cust] = actorsRes.body.customers;

    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 26.9124, lng: 75.7873, available: true });

    const o1 = await prisma.order.create({
      data: {
        customerId: cust.id,
        restaurantId: rest.id,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        total: 100,
        deliveryLat: 26.92,
        deliveryLng: 75.79,
      },
    });
    const o2 = await prisma.order.create({
      data: {
        customerId: cust.id,
        restaurantId: rest.id,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        total: 100,
        deliveryLat: 26.92,
        deliveryLng: 75.79,
      },
    });

    const off1 = await prisma.deliveryOffer.create({
      data: { orderId: o1.id, riderId: rider.id, status: 'PENDING', expiresAt: new Date(Date.now() + 30000) },
    });
    const off2 = await prisma.deliveryOffer.create({
      data: { orderId: o2.id, riderId: rider.id, status: 'PENDING', expiresAt: new Date(Date.now() + 30000) },
    });

    // Accept o1 -> fills rider capacity (1/1)
    const acc1 = await request(app)
      .post(`/api/riders/${rider.id}/offers/${off1.id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(acc1.status).toBe(200);

    // Simulate BullMQ failure during o2 acceptance -> CAPACITY_EXCEEDED
    const queue = getDispatchQueue();
    const origAdd = queue.add.bind(queue);
    queue.add = async () => {
      throw new Error('SIMULATED_REDIS_DOWN');
    };

    const acc2 = await request(app)
      .post(`/api/riders/${rider.id}/offers/${off2.id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(acc2.status).toBe(409);
    expect(acc2.body.error.code).toBe('CAPACITY_EXCEEDED');

    // Offer is SUPERSEDED and DispatchOutbox retains PENDING entry with excludedRiderIds=[rider.id]
    const updatedOff2 = await prisma.deliveryOffer.findUnique({ where: { id: off2.id } });
    expect(updatedOff2.status).toBe('SUPERSEDED');

    const pendingOutbox = await prisma.dispatchOutbox.findFirst({
      where: { orderId: o2.id, status: 'PENDING' },
    });
    expect(pendingOutbox).toBeTruthy();
    expect(pendingOutbox.excludedRiderIds).toContain(rider.id);

    // Restore queue and flush outbox
    queue.add = origAdd;
    const flushed = await flushDispatchOutbox({ orderId: o2.id });
    expect(flushed.flushed).toBeGreaterThanOrEqual(1);

    const publishedOutbox = await prisma.dispatchOutbox.findUnique({
      where: { id: pendingOutbox.id },
    });
    expect(publishedOutbox.status).toBe('PUBLISHED');
  });

  test('P0 & P1 & P2: Deterministic retry jobId deduplication, outbox claim/lease recovery, exhaustion event, and retention purge', async () => {
    const actorsRes = await request(app).post('/api/eval/actors').send({
      riders: 0,
      restaurants: 1,
      customers: 1,
      near: { lat: 26.9124, lng: 75.7873 },
      rider_capacity: 1,
    });
    const [rest] = actorsRes.body.restaurants;
    const [cust] = actorsRes.body.customers;

    const order = await prisma.order.create({
      data: {
        customerId: cust.id,
        restaurantId: rest.id,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        total: 100,
        deliveryLat: 26.92,
        deliveryLng: 75.79,
      },
    });

    // 1. Concurrent identical enqueueOrderDispatch calls deduplicate to 1 BullMQ job
    const queue = getDispatchQueue();
    await queue.obliterate({ force: true }).catch(() => {});
    await Promise.all([
      enqueueOrderDispatch(order.id, { attempt: 1, delayMs: 5000 }),
      enqueueOrderDispatch(order.id, { attempt: 1, delayMs: 5000 }),
      enqueueOrderDispatch(order.id, { attempt: 2, delayMs: 5000 }),
    ]);
    const delayed = await queue.getDelayed(0, 100);
    const attempt1Jobs = delayed.filter((j) => j.id === `dispatch-${order.id}-attempt-1`);
    const attempt2Jobs = delayed.filter((j) => j.id === `dispatch-${order.id}-attempt-2`);
    expect(attempt1Jobs).toHaveLength(1);
    expect(attempt2Jobs).toHaveLength(1);

    // 2. Two simultaneous outbox publishers racing on the same PENDING row -> only 1 claims it
    const outboxRow = await prisma.dispatchOutbox.create({
      data: {
        orderId: order.id,
        excludedRiderIds: ['r-x'],
        attempt: 3,
        status: 'PENDING',
      },
    });

    const [c1, c2] = await Promise.all([
      claimOutboxBatch({ orderId: order.id, ownerId: 'pub-A', leaseMs: 10000 }),
      claimOutboxBatch({ orderId: order.id, ownerId: 'pub-B', leaseMs: 10000 }),
    ]);
    expect(c1.claimed.length + c2.claimed.length).toBe(1);

    // 3. Simulate worker crash after claim -> expire lease and verify recovery via flushDispatchOutbox
    await prisma.dispatchOutbox.update({
      where: { id: outboxRow.id },
      data: { claimExpiresAt: new Date(Date.now() - 1000) },
    });
    const recovered = await flushDispatchOutbox({ orderId: order.id, ownerId: 'pub-C' });
    expect(recovered.flushed).toBe(1);

    const finalOutbox = await prisma.dispatchOutbox.findUnique({ where: { id: outboxRow.id } });
    expect(finalOutbox.status).toBe('PUBLISHED');
    expect(finalOutbox.publishAttempts).toBe(2);

    // 4. Retry exhaustion records exactly one idempotent DISPATCH_EXHAUSTED OrderEvent
    await redis.del(RIDERS_GEO_KEY);
    const ex1 = await processDispatchOrder({ orderId: order.id, attempt: 15 });
    const ex2 = await processDispatchOrder({ orderId: order.id, attempt: 15 });
    expect(ex1.status).toBe('max_attempts_reached');
    expect(ex2.status).toBe('max_attempts_reached');

    const exhaustedEvents = await prisma.orderEvent.findMany({
      where: { orderId: order.id, eventType: 'DISPATCH_EXHAUSTED' },
    });
    expect(exhaustedEvents).toHaveLength(1);

    // 5. Retention purge deletes old PUBLISHED rows while preserving PENDING rows
    const oldPub = await prisma.dispatchOutbox.create({
      data: {
        orderId: order.id,
        status: 'PUBLISHED',
        publishedAt: new Date(Date.now() - 26 * 60 * 60 * 1000),
      },
    });
    const activePending = await prisma.dispatchOutbox.create({
      data: { orderId: order.id, status: 'PENDING' },
    });

    await purgePublishedOutbox({ olderThanHours: 24, batchSize: 100 });
    expect(await prisma.dispatchOutbox.findUnique({ where: { id: oldPub.id } })).toBeNull();
    expect(await prisma.dispatchOutbox.findUnique({ where: { id: activePending.id } })).not.toBeNull();
    await prisma.dispatchOutbox.delete({ where: { id: activePending.id } });
  });
});
