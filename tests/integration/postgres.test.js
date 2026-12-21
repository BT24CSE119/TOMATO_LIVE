import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma, disconnectDatabase } from '../../src/config/database.js';

describe('Real PostgreSQL Integration Tests (tomato_live_test)', () => {
  const runPrefix = `pgint-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const createdUserIds = [];
  const createdOrderIds = [];
  const createdWebhookIds = [];
  const createdIdempotencyIds = [];

  beforeAll(async () => {
    const [{ db }] = await prisma.$queryRaw`SELECT current_database() AS db`;
    if (db !== 'tomato_live_test') {
      throw new Error(`Refusing to run integration tests against non-test database: ${db}`);
    }
  });

  afterEach(async () => {
    if (createdWebhookIds.length > 0) {
      await prisma.webhookEvent.deleteMany({ where: { id: { in: createdWebhookIds.splice(0) } } });
    }
    if (createdIdempotencyIds.length > 0) {
      await prisma.idempotencyRecord.deleteMany({
        where: { id: { in: createdIdempotencyIds.splice(0) } },
      });
    }
    if (createdOrderIds.length > 0) {
      await prisma.order.deleteMany({ where: { id: { in: createdOrderIds.splice(0) } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds.splice(0) } } });
    }
  });

  afterAll(async () => {
    await disconnectDatabase();
  });

  async function createActorFixtures(suffix) {
    const custUser = await prisma.user.create({
      data: {
        email: `${runPrefix}-cust-${suffix}@test.local`,
        passwordHash: 'hash',
        name: 'PG Cust',
        role: 'CUSTOMER',
        customer: { create: { phone: '9999999999', defaultLat: 26.91, defaultLng: 75.78 } },
      },
      include: { customer: true },
    });
    createdUserIds.push(custUser.id);

    const restUser = await prisma.user.create({
      data: {
        email: `${runPrefix}-rest-${suffix}@test.local`,
        passwordHash: 'hash',
        name: 'PG Rest',
        role: 'RESTAURANT',
        restaurant: {
          create: {
            name: 'PG Rest',
            lat: 26.9124,
            lng: 75.7873,
            menuItems: {
              create: [
                { name: 'Item A', price: new Prisma.Decimal('0.10') },
                { name: 'Item B', price: new Prisma.Decimal('0.20') },
                { name: 'Item C', price: new Prisma.Decimal('19.99') },
              ],
            },
          },
        },
      },
      include: { restaurant: { include: { menuItems: true } } },
    });
    createdUserIds.push(restUser.id);

    const riderUser = await prisma.user.create({
      data: {
        email: `${runPrefix}-rider-${suffix}@test.local`,
        passwordHash: 'hash',
        name: 'PG Rider',
        role: 'RIDER',
        rider: { create: { capacity: 2, activeOrderCount: 0, isAvailable: true } },
      },
      include: { rider: true },
    });
    createdUserIds.push(riderUser.id);

    return {
      customer: custUser.customer,
      restaurant: restUser.restaurant,
      rider: riderUser.rider,
    };
  }

  test('1, 2, 3. Creates and retrieves customer, restaurant, and rider records', async () => {
    const { customer, restaurant, rider } = await createActorFixtures('actors');

    const fetchedCustomer = await prisma.customer.findUnique({ where: { id: customer.id } });
    const fetchedRestaurant = await prisma.restaurant.findUnique({
      where: { id: restaurant.id },
      include: { menuItems: true },
    });
    const fetchedRider = await prisma.rider.findUnique({ where: { id: rider.id } });

    expect(fetchedCustomer.phone).toBe('9999999999');
    expect(fetchedRestaurant.menuItems).toHaveLength(3);
    expect(fetchedRider.capacity).toBe(2);
    expect(fetchedRider.activeOrderCount).toBe(0);
  });

  test('4 & 7. Creates order with items, events, and exact Decimal(10,2) precision', async () => {
    const { customer, restaurant } = await createActorFixtures('decimal');
    const items = restaurant.menuItems;

    const total = items[0].price
      .add(items[1].price)
      .add(items[2].price.mul(3))
      .toDecimalPlaces(2);

    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        restaurantId: restaurant.id,
        status: 'PLACED',
        paymentStatus: 'PENDING',
        total,
        deliveryLat: 26.92,
        deliveryLng: 75.79,
        items: {
          create: [
            { menuItemId: items[0].id, name: items[0].name, quantity: 1, unitPrice: items[0].price },
            { menuItemId: items[1].id, name: items[1].name, quantity: 1, unitPrice: items[1].price },
            { menuItemId: items[2].id, name: items[2].name, quantity: 3, unitPrice: items[2].price },
          ],
        },
        events: {
          create: { eventType: 'ORDER_CREATED', status: 'PLACED', note: 'Placed in PG test' },
        },
      },
      include: { items: true, events: true },
    });
    createdOrderIds.push(order.id);

    expect(order.total).toBeInstanceOf(Prisma.Decimal);
    expect(order.total.toFixed(2)).toBe('60.27');
    expect(order.items).toHaveLength(3);
    expect(order.events).toHaveLength(1);
  });

  test('5. Enforces foreign-key constraints on Order creation', async () => {
    const { customer } = await createActorFixtures('fk');

    await expect(
      prisma.order.create({
        data: {
          customerId: customer.id,
          restaurantId: crypto.randomUUID(),
          total: new Prisma.Decimal('50.00'),
          deliveryLat: 26.92,
          deliveryLng: 75.79,
        },
      })
    ).rejects.toMatchObject({ code: 'P2003' });
  });

  test('6. Enforces unique constraints on User.email, WebhookEvent.eventId, and IdempotencyRecord', async () => {
    const { customer, restaurant } = await createActorFixtures('uniq');

    await expect(
      prisma.user.create({
        data: {
          email: `${runPrefix}-cust-uniq@test.local`,
          passwordHash: 'hash',
          name: 'Dup',
          role: 'CUSTOMER',
        },
      })
    ).rejects.toMatchObject({ code: 'P2002' });

    const wh = await prisma.webhookEvent.create({
      data: {
        eventId: `${runPrefix}-evt-1`,
        type: 'payment.succeeded',
        amount: new Prisma.Decimal('100.00'),
      },
    });
    createdWebhookIds.push(wh.id);

    await expect(
      prisma.webhookEvent.create({
        data: {
          eventId: `${runPrefix}-evt-1`,
          type: 'payment.succeeded',
          amount: new Prisma.Decimal('100.00'),
        },
      })
    ).rejects.toMatchObject({ code: 'P2002' });

    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        restaurantId: restaurant.id,
        total: new Prisma.Decimal('100.00'),
        deliveryLat: 26.92,
        deliveryLng: 75.79,
      },
    });
    createdOrderIds.push(order.id);

    const idem = await prisma.idempotencyRecord.create({
      data: {
        key: `${runPrefix}-idem-1`,
        customerId: customer.id,
        requestHash: 'abc',
        orderId: order.id,
        responseStatus: 201,
        responseBody: { id: order.id },
      },
    });
    createdIdempotencyIds.push(idem.id);

    await expect(
      prisma.idempotencyRecord.create({
        data: {
          key: `${runPrefix}-idem-1`,
          customerId: customer.id,
          requestHash: 'abc',
          orderId: order.id,
          responseStatus: 201,
          responseBody: { id: order.id },
        },
      })
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  test('8. Rolls back entire PostgreSQL transaction on failure', async () => {
    const { customer, restaurant } = await createActorFixtures('rollback');
    const badOrderId = crypto.randomUUID();

    await expect(
      prisma.$transaction(async (tx) => {
        await tx.order.create({
          data: {
            id: badOrderId,
            customerId: customer.id,
            restaurantId: restaurant.id,
            total: new Prisma.Decimal('75.00'),
            deliveryLat: 26.92,
            deliveryLng: 75.79,
          },
        });
        throw new Error('FORCE_ROLLBACK');
      })
    ).rejects.toThrow('FORCE_ROLLBACK');

    const persisted = await prisma.order.findUnique({ where: { id: badOrderId } });
    expect(persisted).toBeNull();
  });

  test('9 & 10. Persists order status lifecycle, delivery offers, and rider capacity', async () => {
    const { customer, restaurant, rider } = await createActorFixtures('offer');

    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        restaurantId: restaurant.id,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        total: new Prisma.Decimal('120.00'),
        deliveryLat: 26.92,
        deliveryLng: 75.79,
        readyAt: new Date(),
      },
    });
    createdOrderIds.push(order.id);

    const offer = await prisma.deliveryOffer.create({
      data: {
        orderId: order.id,
        riderId: rider.id,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 30000),
      },
    });
    expect(offer.status).toBe('PENDING');

    await prisma.$transaction([
      prisma.deliveryOffer.update({
        where: { id: offer.id },
        data: { status: 'ACCEPTED', respondedAt: new Date() },
      }),
      prisma.rider.update({
        where: { id: rider.id },
        data: { activeOrderCount: { increment: 1 } },
      }),
      prisma.order.update({
        where: { id: order.id },
        data: { riderId: rider.id, assignedAt: new Date(), status: 'PICKED_UP', pickedUpAt: new Date() },
      }),
    ]);

    const updatedOrder = await prisma.order.findUnique({ where: { id: order.id } });
    const updatedRider = await prisma.rider.findUnique({ where: { id: rider.id } });
    expect(updatedOrder.status).toBe('PICKED_UP');
    expect(updatedOrder.riderId).toBe(rider.id);
    expect(updatedRider.activeOrderCount).toBe(1);
  });
});
