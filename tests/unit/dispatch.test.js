import { jest } from '@jest/globals';
import { AppError } from '../../src/utils/errors.js';

const mockTx = {
  $queryRaw: jest.fn(),
  deliveryOffer: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    count: jest.fn().mockResolvedValue(0),
    create: jest.fn(),
    updateMany: jest.fn(),
  },
  orderEvent: {
    findFirst: jest.fn().mockResolvedValue(null),
    create: jest.fn(),
  },
};

const mockPrisma = {
  $transaction: jest.fn(async (cb) => cb(mockTx)),
  order: {
    findUnique: jest.fn(),
  },
  rider: {
    findMany: jest.fn(),
  },
  deliveryOffer: {
    findFirst: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
    groupBy: jest.fn().mockResolvedValue([]),
    findUnique: jest.fn(),
    updateMany: jest.fn(),
  },
};

const mockQueue = {
  add: jest.fn().mockResolvedValue({}),
};

const mockEnqueueOrderDispatch = jest.fn().mockResolvedValue({});
const mockFindNearbyAvailableRiders = jest.fn();
const mockGetRiderLiveState = jest.fn();

const mockRedis = {
  sadd: jest.fn().mockResolvedValue(1),
  expire: jest.fn().mockResolvedValue(1),
  publish: jest.fn().mockResolvedValue(1),
};

jest.unstable_mockModule('../../src/config/database.js', () => ({
  prisma: mockPrisma,
  disconnectDatabase: jest.fn(),
}));

jest.unstable_mockModule('../../src/config/redis.js', () => ({
  redis: mockRedis,
  createBullMQConnection: jest.fn(),
  createSubscriberClient: jest.fn(),
  disconnectRedis: jest.fn(),
}));

jest.unstable_mockModule('../../src/queues/dispatch.queue.js', () => ({
  getDispatchQueue: jest.fn(() => mockQueue),
  enqueueOrderDispatch: mockEnqueueOrderDispatch,
  closeDispatchQueue: jest.fn(),
  DISPATCH_QUEUE_NAME: 'order-dispatch',
}));

jest.unstable_mockModule('../../src/modules/riders/riders.service.js', async () => {
  return {
    findNearbyAvailableRiders: mockFindNearbyAvailableRiders,
    getRiderLiveState: mockGetRiderLiveState,
    RIDERS_GEO_KEY: 'riders:geo',
    riderLocKey: (id) => `rider:loc:${id}`,
    riderActiveOrdersKey: (id) => `rider:orders:${id}`,
  };
});

const { processDispatchOrder, processExpireOffer, findEligibleRiders } = await import(
  '../../src/modules/dispatch/dispatch.service.js'
);

describe('Dispatch Engine Unit Tests (Mocked DB/Redis/BullMQ)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('nearest rider selection & capacity filtering', async () => {
    mockFindNearbyAvailableRiders.mockResolvedValue([
      { riderId: 'r-full', distanceKm: 0.2 },
      { riderId: 'r-near', distanceKm: 0.5 },
      { riderId: 'r-far', distanceKm: 1.8 },
    ]);
    mockPrisma.rider.findMany.mockResolvedValue([
      { id: 'r-full', capacity: 2, activeOrderCount: 2 },
      { id: 'r-near', capacity: 2, activeOrderCount: 1 },
      { id: 'r-far', capacity: 2, activeOrderCount: 0 },
    ]);
    mockPrisma.deliveryOffer.groupBy.mockResolvedValue([]);

    const ranked = await findEligibleRiders({ lat: 26.9, lng: 75.7 });
    expect(ranked.map((r) => r.id)).toEqual(['r-far', 'r-near']);
  });

  test('prefers riders with fewer pending offers and falls back when all riders are loaded', async () => {
    mockFindNearbyAvailableRiders.mockResolvedValue([
      { riderId: 'r-busy', distanceKm: 0.2 },
      { riderId: 'r-idle', distanceKm: 0.9 },
    ]);
    mockPrisma.rider.findMany.mockResolvedValue([
      { id: 'r-busy', capacity: 2, activeOrderCount: 0 },
      { id: 'r-idle', capacity: 2, activeOrderCount: 0 },
    ]);
    mockPrisma.deliveryOffer.groupBy.mockResolvedValue([
      { riderId: 'r-busy', _count: { id: 3 } },
    ]);

    const ranked = await findEligibleRiders({ lat: 26.9, lng: 75.7 });
    expect(ranked.map((r) => r.id)).toEqual(['r-idle', 'r-busy']);
    expect(ranked[0].isLightlyLoaded).toBe(true);
    expect(ranked[1].isLightlyLoaded).toBe(false);
  });

  test('creates offer and schedules 30s expiration job for nearest eligible rider', async () => {
    mockPrisma.order.findUnique.mockResolvedValue({
      id: 'ord-1',
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
      riderId: null,
      restaurant: { lat: 26.9, lng: 75.7 },
    });
    mockPrisma.deliveryOffer.findFirst.mockResolvedValue(null);
    mockFindNearbyAvailableRiders.mockResolvedValue([{ riderId: 'r-1', distanceKm: 0.4 }]);
    mockPrisma.rider.findMany.mockResolvedValue([{ id: 'r-1', capacity: 2, activeOrderCount: 0 }]);

    mockTx.$queryRaw
      .mockResolvedValueOnce([{ id: 'ord-1', status: 'READY', payment_status: 'SUCCEEDED', rider_id: null }])
      .mockResolvedValueOnce([{ id: 'r-1', capacity: 2, active_order_count: 0, is_available: true }]);
    mockTx.deliveryOffer.findFirst.mockResolvedValue(null);
    mockTx.deliveryOffer.count.mockResolvedValue(0);
    mockTx.deliveryOffer.create.mockResolvedValue({ id: 'off-1', orderId: 'ord-1', riderId: 'r-1' });

    const res = await processDispatchOrder({ orderId: 'ord-1' });
    expect(res).toEqual({ status: 'offer_created', offerId: 'off-1', riderId: 'r-1' });
    expect(mockQueue.add).toHaveBeenCalledWith(
      'expire-offer',
      expect.objectContaining({ offerId: 'off-1', orderId: 'ord-1', riderId: 'r-1' }),
      expect.objectContaining({ jobId: 'expire-off-1', delay: 30000 })
    );
  });

  test('skips cancelled or unpaid orders', async () => {
    mockPrisma.order.findUnique.mockResolvedValue({
      id: 'ord-cancelled',
      status: 'CANCELLED',
      paymentStatus: 'SUCCEEDED',
      riderId: null,
      restaurant: { lat: 26.9, lng: 75.7 },
    });
    const res = await processDispatchOrder({ orderId: 'ord-cancelled' });
    expect(res.status).toBe('already_handled');
    expect(mockFindNearbyAvailableRiders).not.toHaveBeenCalled();
  });

  test('skips duplicate dispatch job when active pending offer exists', async () => {
    mockPrisma.order.findUnique.mockResolvedValue({
      id: 'ord-1',
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
      riderId: null,
      restaurant: { lat: 26.9, lng: 75.7 },
    });
    mockPrisma.deliveryOffer.findFirst.mockResolvedValue({ id: 'off-existing' });

    const res = await processDispatchOrder({ orderId: 'ord-1' });
    expect(res).toEqual({ status: 'offer_already_pending', offerId: 'off-existing' });
  });

  test('schedules bounded retry when no eligible riders are available', async () => {
    mockPrisma.order.findUnique.mockResolvedValue({
      id: 'ord-1',
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
      riderId: null,
      restaurant: { lat: 26.9, lng: 75.7 },
    });
    mockPrisma.deliveryOffer.findFirst.mockResolvedValue(null);
    mockFindNearbyAvailableRiders.mockResolvedValue([]);

    const res = await processDispatchOrder({ orderId: 'ord-1', attempt: 0 });
    expect(res.status).toBe('no_riders_available');
    expect(mockEnqueueOrderDispatch).toHaveBeenCalledWith('ord-1', {
      attempt: 1,
      delayMs: 3000,
      excludedRiderIds: [],
    });
  });

  test('offer expiration marks EXPIRED and re-queues excluding timed-out rider', async () => {
    mockPrisma.deliveryOffer.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.order.findUnique.mockResolvedValue({
      id: 'ord-1',
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
      riderId: null,
    });

    const res = await processExpireOffer({
      offerId: 'off-1',
      orderId: 'ord-1',
      riderId: 'r-1',
      attempt: 0,
      excludedRiderIds: [],
    });

    expect(res.status).toBe('expired_and_requeued');
    expect(mockEnqueueOrderDispatch).toHaveBeenCalledWith('ord-1', {
      attempt: 1,
      delayMs: 0,
      excludedRiderIds: ['r-1'],
    });
  });

  test('expiration job does not expire an already accepted offer', async () => {
    mockPrisma.deliveryOffer.updateMany.mockResolvedValue({ count: 0 });

    const res = await processExpireOffer({
      offerId: 'off-1',
      orderId: 'ord-1',
      riderId: 'r-1',
    });

    expect(res.status).toBe('already_resolved');
    expect(mockEnqueueOrderDispatch).not.toHaveBeenCalled();
  });

  test('propagates Redis unavailability error safely', async () => {
    mockPrisma.order.findUnique.mockResolvedValue({
      id: 'ord-1',
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
      riderId: null,
      restaurant: { lat: 26.9, lng: 75.7 },
    });
    mockPrisma.deliveryOffer.findFirst.mockResolvedValue(null);
    mockFindNearbyAvailableRiders.mockRejectedValue(
      new AppError('Location search temporarily unavailable', 503, 'REDIS_UNAVAILABLE')
    );

    await expect(processDispatchOrder({ orderId: 'ord-1' })).rejects.toMatchObject({
      statusCode: 503,
      code: 'REDIS_UNAVAILABLE',
    });
  });
});
