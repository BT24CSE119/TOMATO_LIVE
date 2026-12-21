import { jest } from '@jest/globals';

const mockTx = {
  $queryRaw: jest.fn().mockResolvedValue([]),
  order: {
    findUnique: jest.fn(),
    create: jest.fn(),
    updateMany: jest.fn(),
  },
  idempotencyRecord: {
    create: jest.fn(),
  },
  orderEvent: {
    create: jest.fn(),
  },
  deliveryOffer: {
    updateMany: jest.fn(),
  },
  $executeRaw: jest.fn(),
};

const mockPrisma = {
  $transaction: jest.fn(async (cb) => cb(mockTx)),
  idempotencyRecord: { findUnique: jest.fn() },
  restaurant: { findUnique: jest.fn() },
  menuItem: { findMany: jest.fn() },
  order: { findUnique: jest.fn() },
};

const mockEnqueueOrderDispatch = jest.fn();

jest.unstable_mockModule('../../src/config/database.js', () => ({
  prisma: mockPrisma,
  disconnectDatabase: jest.fn(),
}));

jest.unstable_mockModule('../../src/config/redis.js', () => ({
  redis: { publish: jest.fn(), srem: jest.fn().mockResolvedValue(1) },
  createBullMQConnection: jest.fn(),
  createSubscriberClient: jest.fn(),
  disconnectRedis: jest.fn(),
}));

jest.unstable_mockModule('../../src/queues/dispatch.queue.js', () => ({
  enqueueOrderDispatch: mockEnqueueOrderDispatch,
  getDispatchQueue: jest.fn(),
  closeDispatchQueue: jest.fn(),
  DISPATCH_QUEUE_NAME: 'order-dispatch',
}));

const { createOrder, updateOrderStatus, getOrderById } = await import(
  '../../src/modules/orders/orders.service.js'
);

describe('Order Service & State Machine Unit Tests', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('createOrder computes total from database menu item prices', async () => {
    mockPrisma.idempotencyRecord.findUnique.mockResolvedValue(null);
    mockPrisma.restaurant.findUnique.mockResolvedValue({ id: 'rest-1', isOpen: true });
    mockPrisma.menuItem.findMany.mockResolvedValue([
      { id: 'menu-1', name: 'Biryani', price: 150, isAvailable: true },
    ]);
    mockTx.order.create.mockResolvedValue({
      id: 'order-1',
      status: 'PLACED',
      paymentStatus: 'PENDING',
      total: 300,
      customerId: 'cust-1',
      restaurantId: 'rest-1',
      riderId: null,
      deliveryLat: 26.9,
      deliveryLng: 75.7,
      items: [{ id: 'oi-1', menuItemId: 'menu-1', name: 'Biryani', quantity: 2, unitPrice: 150 }],
    });

    const result = await createOrder({
      user: { userId: 'u-1', role: 'CUSTOMER', actorId: 'cust-1' },
      body: {
        restaurant_id: 'rest-1',
        delivery_lat: 26.9,
        delivery_lng: 75.7,
        items: [{ menu_item_id: 'menu-1', quantity: 2 }],
      },
      idempotencyKey: 'idem-1',
    });

    expect(result.statusCode).toBe(201);
    expect(result.data.total).toBe(300);
    expect(result.data.status).toBe('PLACED');
  });

  test('createOrder preserves exact Decimal precision across multiple items (0.1 + 0.2)', async () => {
    const { Prisma } = await import('@prisma/client');
    mockPrisma.idempotencyRecord.findUnique.mockResolvedValue(null);
    mockPrisma.restaurant.findUnique.mockResolvedValue({ id: 'rest-1', isOpen: true });
    mockPrisma.menuItem.findMany.mockResolvedValue([
      { id: 'menu-a', name: 'Sauce A', price: new Prisma.Decimal('0.10'), isAvailable: true },
      { id: 'menu-b', name: 'Sauce B', price: new Prisma.Decimal('0.20'), isAvailable: true },
      { id: 'menu-c', name: 'Meal C', price: new Prisma.Decimal('19.99'), isAvailable: true },
    ]);
    mockTx.order.create.mockImplementation(async ({ data }) => ({
      id: 'order-dec',
      status: data.status,
      paymentStatus: data.paymentStatus,
      total: data.total,
      customerId: data.customerId,
      restaurantId: data.restaurantId,
      riderId: null,
      deliveryLat: data.deliveryLat,
      deliveryLng: data.deliveryLng,
      items: [],
    }));

    const result = await createOrder({
      user: { userId: 'u-1', role: 'CUSTOMER', actorId: 'cust-1' },
      body: {
        restaurant_id: 'rest-1',
        delivery_lat: 26.9,
        delivery_lng: 75.7,
        items: [
          { menu_item_id: 'menu-a', quantity: 1 },
          { menu_item_id: 'menu-b', quantity: 1 },
          { menu_item_id: 'menu-c', quantity: 3 },
        ],
      },
      idempotencyKey: 'idem-dec-1',
    });

    const passedTotal = mockTx.order.create.mock.calls[0][0].data.total;
    expect(passedTotal).toBeInstanceOf(Prisma.Decimal);
    expect(passedTotal.toFixed(2)).toBe('60.27');
    expect(result.data.total).toBe(60.27);
  });

  test('createOrder replays stored response for duplicate Idempotency-Key', async () => {
    mockPrisma.idempotencyRecord.findUnique.mockResolvedValue({
      key: 'idem-dup',
      customerId: 'cust-1',
      requestHash: expect.any(String),
      responseStatus: 201,
      responseBody: { id: 'order-existing', status: 'PLACED', total: 100 },
    });

    // Compute exact hash by calling with a matching hash mock
    const body = {
      restaurant_id: 'rest-1',
      delivery_lat: 26.9,
      delivery_lng: 75.7,
      items: [{ name: 'Tea', quantity: 1, unit_price: 100 }],
    };
    const crypto = await import('node:crypto');
    const hash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ customerId: 'cust-1', ...body }))
      .digest('hex');

    mockPrisma.idempotencyRecord.findUnique.mockResolvedValue({
      key: 'idem-dup',
      customerId: 'cust-1',
      requestHash: hash,
      responseStatus: 201,
      responseBody: { id: 'order-existing', status: 'PLACED', total: 100 },
    });

    const res = await createOrder({
      user: { userId: 'u-1', role: 'CUSTOMER', actorId: 'cust-1' },
      body,
      idempotencyKey: 'idem-dup',
    });

    expect(res.idempotentReplay).toBe(true);
    expect(res.data.id).toBe('order-existing');
  });

  test('updateOrderStatus rejects ACCEPTED when payment has not succeeded', async () => {
    mockTx.order.findUnique.mockResolvedValue({
      id: 'order-1',
      restaurantId: 'rest-1',
      status: 'PLACED',
      paymentStatus: 'PENDING',
    });

    await expect(
      updateOrderStatus({
        orderId: 'order-1',
        status: 'ACCEPTED',
        user: { userId: 'u-r1', role: 'RESTAURANT', actorId: 'rest-1' },
      })
    ).rejects.toThrow('Order cannot be accepted until payment has succeeded');
  });

  test('updateOrderStatus rejects illegal state transitions', async () => {
    mockTx.order.findUnique.mockResolvedValue({
      id: 'order-1',
      restaurantId: 'rest-1',
      status: 'PLACED',
      paymentStatus: 'SUCCEEDED',
    });

    await expect(
      updateOrderStatus({
        orderId: 'order-1',
        status: 'READY',
        user: { userId: 'u-r1', role: 'RESTAURANT', actorId: 'rest-1' },
      })
    ).rejects.toThrow('Invalid status transition from PLACED to READY');
  });

  test('updateOrderStatus enqueues dispatch when order becomes READY', async () => {
    mockTx.order.findUnique
      .mockResolvedValueOnce({
        id: 'order-1',
        restaurantId: 'rest-1',
        status: 'ACCEPTED',
        paymentStatus: 'SUCCEEDED',
      })
      .mockResolvedValueOnce({
        id: 'order-1',
        restaurantId: 'rest-1',
        customerId: 'cust-1',
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        total: 100,
        items: [],
      });
    mockTx.order.updateMany.mockResolvedValue({ count: 1 });

    const res = await updateOrderStatus({
      orderId: 'order-1',
      status: 'READY',
      user: { userId: 'u-r1', role: 'RESTAURANT', actorId: 'rest-1' },
    });

    expect(res.status).toBe('READY');
    expect(mockEnqueueOrderDispatch).toHaveBeenCalledWith('order-1');
  });

  test('updateOrderStatus rejects concurrent modification when updateMany count is 0', async () => {
    mockTx.order.findUnique.mockResolvedValue({
      id: 'order-1',
      restaurantId: 'rest-1',
      status: 'ACCEPTED',
      paymentStatus: 'SUCCEEDED',
    });
    mockTx.order.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      updateOrderStatus({
        orderId: 'order-1',
        status: 'READY',
        user: { userId: 'u-r1', role: 'RESTAURANT', actorId: 'rest-1' },
      })
    ).rejects.toThrow('Order status changed concurrently');
  });

  test('getOrderById blocks unauthorized customer access', async () => {
    mockPrisma.order.findUnique.mockResolvedValue({
      id: 'order-1',
      customerId: 'cust-1',
      restaurantId: 'rest-1',
      riderId: null,
      items: [],
      events: [],
    });

    await expect(
      getOrderById({
        orderId: 'order-1',
        user: { userId: 'u-2', role: 'CUSTOMER', actorId: 'cust-2' },
      })
    ).rejects.toThrow('You do not have access to this order');
  });

  test('assigned rider transitions READY -> PICKED_UP -> DELIVERED and decrements capacity once', async () => {
    mockTx.order.findUnique
      .mockResolvedValueOnce({
        id: 'order-1',
        riderId: 'rider-1',
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
      })
      .mockResolvedValueOnce({
        id: 'order-1',
        riderId: 'rider-1',
        customerId: 'cust-1',
        restaurantId: 'rest-1',
        status: 'PICKED_UP',
        paymentStatus: 'SUCCEEDED',
        total: 100,
        items: [],
      });
    mockTx.order.updateMany.mockResolvedValue({ count: 1 });

    const pickedUp = await updateOrderStatus({
      orderId: 'order-1',
      status: 'PICKED_UP',
      user: { userId: 'u-rider', role: 'RIDER', actorId: 'rider-1' },
    });
    expect(pickedUp.status).toBe('PICKED_UP');
    expect(mockTx.orderEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ eventType: 'ORDER_PICKED_UP' }),
      })
    );
    expect(mockTx.$executeRaw).not.toHaveBeenCalled();

    mockTx.order.findUnique
      .mockResolvedValueOnce({
        id: 'order-1',
        riderId: 'rider-1',
        status: 'PICKED_UP',
        paymentStatus: 'SUCCEEDED',
      })
      .mockResolvedValueOnce({
        id: 'order-1',
        riderId: 'rider-1',
        customerId: 'cust-1',
        restaurantId: 'rest-1',
        status: 'DELIVERED',
        paymentStatus: 'SUCCEEDED',
        total: 100,
        items: [],
      });

    const delivered = await updateOrderStatus({
      orderId: 'order-1',
      status: 'DELIVERED',
      user: { userId: 'u-rider', role: 'RIDER', actorId: 'rider-1' },
    });
    expect(delivered.status).toBe('DELIVERED');
    expect(mockTx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(mockTx.$queryRaw).toHaveBeenCalled();
    expect(mockTx.orderEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ eventType: 'ORDER_DELIVERED' }),
      })
    );
  });

  test('customer cannot cancel after READY; restaurant cancel clears riderId, decrements capacity, and marks refund_required', async () => {
    mockTx.order.findUnique.mockResolvedValueOnce({
      id: 'order-1',
      customerId: 'cust-1',
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
    });

    await expect(
      updateOrderStatus({
        orderId: 'order-1',
        status: 'CANCELLED',
        user: { userId: 'u-c1', role: 'CUSTOMER', actorId: 'cust-1' },
      })
    ).rejects.toThrow('Order cannot be cancelled by customer after it is ready');

    mockTx.order.findUnique
      .mockResolvedValueOnce({
        id: 'order-1',
        restaurantId: 'rest-1',
        riderId: 'rider-1',
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
      })
      .mockResolvedValueOnce({
        id: 'order-1',
        restaurantId: 'rest-1',
        customerId: 'cust-1',
        riderId: null,
        status: 'CANCELLED',
        paymentStatus: 'SUCCEEDED',
        total: 100,
        items: [],
      });
    mockTx.order.updateMany.mockResolvedValue({ count: 1 });

    const cancelled = await updateOrderStatus({
      orderId: 'order-1',
      status: 'CANCELLED',
      user: { userId: 'u-r1', role: 'RESTAURANT', actorId: 'rest-1' },
    });

    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.rider_id).toBeNull();
    expect(mockTx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(mockTx.deliveryOffer.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'CANCELLED' }),
      })
    );
    expect(mockTx.orderEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          eventType: 'ORDER_CANCELLED',
          metadata: { refund_required: true, previous_rider_id: 'rider-1' },
        }),
      })
    );
  });
});
