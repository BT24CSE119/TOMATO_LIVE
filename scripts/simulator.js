import crypto from 'node:crypto';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { prisma, disconnectDatabase } from '../src/config/database.js';
import { redis, disconnectRedis } from '../src/config/redis.js';
import { closeDispatchQueue, getDispatchQueue } from '../src/queues/dispatch.queue.js';
import { startDispatchWorker } from '../src/workers/dispatch.worker.js';
import { RIDERS_GEO_KEY, riderLocKey, riderActiveOrdersKey } from '../src/modules/riders/riders.service.js';

const RIDER_COUNT = 100;
const ORDER_COUNT = 300;
const RIDER_CAPACITY = 2;
const CENTER = { lat: 21.1458, lng: 79.0882 };
const SKIP_CLEANUP = process.argv.includes('--no-cleanup');

function signWebhook(bodyObj, secret) {
  const raw = JSON.stringify(bodyObj);
  const ts = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${ts}.${raw}`, 'utf8').digest('hex');
  return { raw, signature: `t=${ts},v1=${v1}` };
}

async function jsonFetch(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function runSimulation() {
  const [{ db }] = await prisma.$queryRaw`SELECT current_database() AS db`;
  if (db !== 'tomato_live_test') {
    throw new Error(`Refusing to run simulator against non-test database: ${db}`);
  }

  env.ENABLE_EVAL_ENDPOINTS = true;
  const startTime = Date.now();

  const app = createApp();
  const worker = startDispatchWorker();
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let failedRequests = 0;
  let totalOrdersCreated = 0;
  const assignmentLatencies = [];
  const orderIds = [];
  let createdActorIds = { riders: [], restaurants: [], customers: [] };

  try {
    console.log(`Provisioning ${RIDER_COUNT} riders, 10 restaurants, 300 customers...`);
    const actorsRes = await jsonFetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: RIDER_COUNT,
        restaurants: 10,
        customers: 300,
        near: CENTER,
        rider_capacity: RIDER_CAPACITY,
      }),
    });

    if (actorsRes.status !== 201) {
      throw new Error(`Failed to provision actors: ${JSON.stringify(actorsRes)}`);
    }

    const { riders, restaurants, customers } = actorsRes.data;
    createdActorIds = {
      riders: riders.map((r) => r.id),
      restaurants: restaurants.map((r) => r.id),
      customers: customers.map((c) => c.id),
    };

    // Initial rider location pings
    await Promise.all(
      riders.map((rider, idx) =>
        jsonFetch(`${baseUrl}/api/riders/${rider.id}/location`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${rider.token}`,
          },
          body: JSON.stringify({
            lat: CENTER.lat + ((idx % 10) - 5) * 0.004,
            lng: CENTER.lng + (Math.floor(idx / 10) - 5) * 0.004,
            available: true,
          }),
        })
      )
    );

    const moveInterval = setInterval(() => {
      Promise.all(
        riders.slice(0, 25).map((rider) =>
          jsonFetch(`${baseUrl}/api/riders/${rider.id}/location`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${rider.token}`,
            },
            body: JSON.stringify({
              lat: CENTER.lat + (Math.random() - 0.5) * 0.02,
              lng: CENTER.lng + (Math.random() - 0.5) * 0.02,
              available: true,
            }),
          }).catch(() => {})
        )
      );
    }, 2000);

    console.log(`Creating, paying, and dispatching ${ORDER_COUNT} orders...`);
    const orderReadyTimes = new Map();

    for (let batch = 0; batch < ORDER_COUNT; batch += 25) {
      const batchPromises = [];
      for (let i = batch; i < Math.min(batch + 25, ORDER_COUNT); i++) {
        const customer = customers[i % customers.length];
        const restaurant = restaurants[i % restaurants.length];

        batchPromises.push(
          (async () => {
            const createRes = await jsonFetch(`${baseUrl}/api/orders`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${customer.token}`,
                'Idempotency-Key': `sim-${startTime}-${i}`,
              },
              body: JSON.stringify({
                restaurant_id: restaurant.id,
                delivery_lat: CENTER.lat + (Math.random() - 0.5) * 0.02,
                delivery_lng: CENTER.lng + (Math.random() - 0.5) * 0.02,
                items: [{ name: 'Combo Meal', quantity: 1, unit_price: 100 }],
              }),
            });

            if (createRes.status !== 201) {
              failedRequests++;
              return;
            }
            totalOrdersCreated++;
            const oid = createRes.data.id;
            orderIds.push(oid);

            const wh = signWebhook(
              {
                id: `sim-evt-${oid}`,
                type: 'payment.succeeded',
                data: { order_id: oid, amount: 100 },
              },
              process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test'
            );

            const payRes = await jsonFetch(`${baseUrl}/api/payments/webhook`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Signature': wh.signature,
              },
              body: wh.raw,
            });
            if (payRes.status !== 200) failedRequests++;

            const accRes = await jsonFetch(`${baseUrl}/api/orders/${oid}/status`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${restaurant.token}`,
              },
              body: JSON.stringify({ status: 'ACCEPTED' }),
            });
            if (accRes.status !== 200) failedRequests++;

            orderReadyTimes.set(oid, Date.now());
            const readyRes = await jsonFetch(`${baseUrl}/api/orders/${oid}/status`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${restaurant.token}`,
              },
              body: JSON.stringify({ status: 'READY' }),
            });
            if (readyRes.status !== 200) failedRequests++;
          })()
        );
      }
      await Promise.all(batchPromises);
    }

    // Rider polling loop: simulates concurrent acceptance, duplicate acceptance, and occasional rejection
    const deadline = Date.now() + 30000;
    let rejectionCount = 0;

    while (Date.now() < deadline) {
      const unassignedCount = await prisma.order.count({
        where: { id: { in: orderIds }, riderId: null },
      });
      if (unassignedCount === 0) break;

      await Promise.all(
        riders.map(async (rider, idx) => {
          const offersRes = await jsonFetch(`${baseUrl}/api/riders/${rider.id}/offers`, {
            headers: { Authorization: `Bearer ${rider.token}` },
          });
          const offers = offersRes.data?.offers || [];
          for (const offer of offers) {
            // Simulate 5% initial rejections to exercise re-dispatch
            if (rejectionCount < 10 && idx % 20 === 0) {
              rejectionCount++;
              await jsonFetch(
                `${baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/reject`,
                {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${rider.token}` },
                }
              );
              continue;
            }

            // Fire two concurrent accept requests for the same offer to verify idempotent concurrency safety
            const [a1, a2] = await Promise.all([
              jsonFetch(`${baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${rider.token}` },
              }),
              jsonFetch(`${baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${rider.token}` },
              }),
            ]);

            if (a1.status === 200 || a2.status === 200) {
              const readyAt = orderReadyTimes.get(offer.order_id);
              if (readyAt) assignmentLatencies.push(Date.now() - readyAt);
            }
          }
        })
      );

      await new Promise((r) => setTimeout(r, 250));
    }

    clearInterval(moveInterval);

    const queue = getDispatchQueue();
    const [failedQueueJobs, waitingJobsList, activeJobsList, delayedJobsList] = await Promise.all([
      queue.getFailedCount(),
      queue.getWaiting(0, 2000),
      queue.getActive(0, 2000),
      queue.getDelayed(0, 2000),
    ]);
    const delayedDispatchJobs = delayedJobsList.filter((j) => j.name === 'dispatch-order');
    const delayedExpireJobs = delayedJobsList.filter((j) => j.name === 'expire-offer');
    const pendingQueueJobs = waitingJobsList.length + activeJobsList.length + delayedJobsList.length;

    const distinctDelayedOrderIds = new Set(delayedDispatchJobs.map((j) => j.data?.orderId).filter(Boolean));
    const allDispatchJobs = [...waitingJobsList, ...activeJobsList, ...delayedDispatchJobs].filter(
      (j) => j.name === 'dispatch-order'
    );
    const seenOrderAttempt = new Set();
    let duplicateDispatchJobs = 0;
    for (const j of allDispatchJobs) {
      const key = `${j.data?.orderId}:${j.data?.attempt ?? 0}`;
      if (seenOrderAttempt.has(key)) duplicateDispatchJobs++;
      seenOrderAttempt.add(key);
    }

    const [orders, acceptedByOrder, pendingOffersByOrder, exhaustedEvents, expiredOffersCount, supersededOffersCount, ridersDb] =
      await Promise.all([
        prisma.order.findMany({
          where: { id: { in: orderIds } },
          select: { id: true, riderId: true, status: true },
        }),
        prisma.deliveryOffer.groupBy({
          by: ['orderId'],
          where: { orderId: { in: orderIds }, status: 'ACCEPTED' },
          _count: { id: true },
        }),
        prisma.deliveryOffer.groupBy({
          by: ['orderId'],
          where: { orderId: { in: orderIds }, status: 'PENDING', expiresAt: { gt: new Date() } },
          _count: { id: true },
        }),
        prisma.orderEvent.findMany({
          where: { orderId: { in: orderIds }, eventType: 'DISPATCH_EXHAUSTED' },
          select: { orderId: true },
        }),
        prisma.deliveryOffer.count({
          where: { orderId: { in: orderIds }, status: 'EXPIRED' },
        }),
        prisma.deliveryOffer.count({
          where: { orderId: { in: orderIds }, status: 'SUPERSEDED' },
        }),
        prisma.rider.findMany({
          where: { id: { in: createdActorIds.riders } },
          select: { activeOrderCount: true, capacity: true },
        }),
      ]);

    const pendingOfferSet = new Set(pendingOffersByOrder.map((g) => g.orderId));
    const exhaustedOrderSet = new Set(exhaustedEvents.map((e) => e.orderId));
    const assignedOrders = orders.filter((o) => o.riderId !== null).length;
    const waitingOrders = orders.filter((o) => o.riderId === null && pendingOfferSet.has(o.id)).length;
    const exhaustedOrders = orders.filter(
      (o) => o.riderId === null && !pendingOfferSet.has(o.id) && exhaustedOrderSet.has(o.id)
    ).length;
    const retryingOrders = orders.length - assignedOrders - waitingOrders - exhaustedOrders;
    const duplicateAssignments = acceptedByOrder.filter((g) => g._count.id > 1).length;
    const capacityViolations = ridersDb.filter((r) => r.activeOrderCount > r.capacity).length;
    const totalDurationMs = Date.now() - startTime;
    const avgLatencyMs =
      assignmentLatencies.length > 0
        ? Math.round(assignmentLatencies.reduce((a, b) => a + b, 0) / assignmentLatencies.length)
        : 0;
    const maxLatencyMs =
      assignmentLatencies.length > 0 ? Math.max(...assignmentLatencies) : 0;

    console.log('\n=== TOMATO LIVE DISPATCH SIMULATION REPORT ===');
    console.log(`Total orders submitted:       ${ORDER_COUNT}`);
    console.log(`Orders created:               ${totalOrdersCreated}`);
    console.log(`Assigned orders:              ${assignedOrders}`);
    console.log(`Pending-offer orders:         ${waitingOrders}`);
    console.log(`Retrying orders:              ${retryingOrders}`);
    console.log(`Retry-exhausted orders:       ${exhaustedOrders}`);
    console.log(`Expired offers:               ${expiredOffersCount}`);
    console.log(`Superseded offers:            ${supersededOffersCount}`);
    console.log(`Duplicate assignments:        ${duplicateAssignments}`);
    console.log(`Duplicate dispatch jobs:      ${duplicateDispatchJobs}`);
    console.log(`Distinct delayed orders:      ${distinctDelayedOrderIds.size}`);
    console.log(`Capacity violations:          ${capacityViolations}`);
    console.log(`Failed queue jobs:            ${failedQueueJobs}`);
    console.log(
      `Pending queue jobs:           ${pendingQueueJobs} (waiting=${waitingJobsList.length}, active=${activeJobsList.length}, delayed_dispatch=${delayedDispatchJobs.length}, delayed_expire=${delayedExpireJobs.length})`
    );
    console.log(`Failed HTTP requests:      ${failedRequests}`);
    console.log(`Dispatch duration:         ${totalDurationMs} ms`);
    console.log(`Average dispatch latency:  ${avgLatencyMs} ms`);
    console.log(`Max dispatch latency:      ${maxLatencyMs} ms`);
    console.log('==============================================\n');

    if (!SKIP_CLEANUP) {
      if (orderIds.length > 0) {
        await prisma.webhookEvent.deleteMany({
          where: { eventId: { in: orderIds.map((id) => `sim-evt-${id}`) } },
        });
        await prisma.idempotencyRecord.deleteMany({
          where: { orderId: { in: orderIds } },
        });
        await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
      }

      const [rUsers, restUsers, custUsers] = await Promise.all([
        prisma.rider.findMany({ where: { id: { in: createdActorIds.riders } }, select: { userId: true } }),
        prisma.restaurant.findMany({ where: { id: { in: createdActorIds.restaurants } }, select: { userId: true } }),
        prisma.customer.findMany({ where: { id: { in: createdActorIds.customers } }, select: { userId: true } }),
      ]);
      const userIdsToDelete = [...rUsers, ...restUsers, ...custUsers].map((u) => u.userId);
      if (userIdsToDelete.length > 0) {
        await prisma.user.deleteMany({ where: { id: { in: userIdsToDelete } } });
      }

      if (createdActorIds.riders.length > 0) {
        await redis.zrem(RIDERS_GEO_KEY, ...createdActorIds.riders);
        const locKeys = createdActorIds.riders.flatMap((id) => [
          riderLocKey(id),
          riderActiveOrdersKey(id),
        ]);
        await redis.del(...locKeys);
      }

      await queue.obliterate({ force: true }).catch(() => {});
      console.log(`Cleaned up simulator-owned DB records (orders=${orderIds.length}, users=${userIdsToDelete.length}) and Redis keys.`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await worker.close();
    await closeDispatchQueue();
    await disconnectRedis();
    await disconnectDatabase();
  }
}

runSimulation().catch((err) => {
  console.error('Simulation failed:', err);
  process.exit(1);
});
