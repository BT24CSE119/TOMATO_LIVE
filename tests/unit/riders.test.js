import { jest } from '@jest/globals';

const mockPipeline = {
  geoadd: jest.fn().mockReturnThis(),
  hset: jest.fn().mockReturnThis(),
  expire: jest.fn().mockReturnThis(),
  publish: jest.fn().mockReturnThis(),
  exec: jest.fn().mockResolvedValue([]),
};

const mockRedis = {
  hgetall: jest.fn(),
  geosearch: jest.fn(),
  smembers: jest.fn().mockResolvedValue([]),
  pipeline: jest.fn(() => mockPipeline),
};

const mockPrisma = {
  rider: {
    update: jest.fn().mockResolvedValue({}),
  },
  order: {
    findMany: jest.fn().mockResolvedValue([]),
  },
};

jest.unstable_mockModule('../../src/config/redis.js', () => ({
  redis: mockRedis,
  createBullMQConnection: jest.fn(),
  createSubscriberClient: jest.fn(),
  disconnectRedis: jest.fn(),
}));

jest.unstable_mockModule('../../src/config/database.js', () => ({
  prisma: mockPrisma,
  disconnectDatabase: jest.fn(),
}));

const { updateLocationSchema } = await import('../../src/modules/riders/riders.schema.js');
const {
  updateRiderLocation,
  getRiderLiveState,
  findNearbyAvailableRiders,
  RIDERS_GEO_KEY,
} = await import('../../src/modules/riders/riders.service.js');

describe('Rider Location Management Unit Tests (Mocked Redis/DB)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRedis.hgetall.mockResolvedValue({});
    mockRedis.smembers.mockResolvedValue([]);
    mockPipeline.exec.mockResolvedValue([]);
  });

  test('valid location update stores coordinates in Redis GEO and hash with 60s TTL', async () => {
    const res = await updateRiderLocation({
      riderId: 'rider-1',
      lat: 26.9124,
      lng: 75.7873,
      available: true,
      user: { userId: 'u-1', role: 'RIDER', actorId: 'rider-1' },
    });

    expect(res.rider_id).toBe('rider-1');
    expect(res.lat).toBe(26.9124);
    expect(res.lng).toBe(75.7873);
    expect(res.available).toBe(true);
    expect(mockPipeline.geoadd).toHaveBeenCalledWith(RIDERS_GEO_KEY, 75.7873, 26.9124, 'rider-1');
    expect(mockPipeline.expire).toHaveBeenCalledWith('rider:loc:rider-1', 60);
  });

  test('rejects invalid latitude and longitude via Zod schema', () => {
    expect(updateLocationSchema.safeParse({ lat: 95, lng: 75 }).success).toBe(false);
    expect(updateLocationSchema.safeParse({ lat: -91, lng: 75 }).success).toBe(false);
    expect(updateLocationSchema.safeParse({ lat: 26, lng: 185 }).success).toBe(false);
    expect(updateLocationSchema.safeParse({ lat: 26, lng: -185 }).success).toBe(false);
    expect(updateLocationSchema.safeParse({ lat: 26.91, lng: 75.78 }).success).toBe(true);
  });

  test('rejects unauthorized rider updating another rider location', async () => {
    await expect(
      updateRiderLocation({
        riderId: 'rider-2',
        lat: 26.9124,
        lng: 75.7873,
        user: { userId: 'u-1', role: 'RIDER', actorId: 'rider-1' },
      })
    ).rejects.toThrow('You are not authorized to act as this rider');
  });

  test('allows ADMIN to update any rider location', async () => {
    const res = await updateRiderLocation({
      riderId: 'rider-2',
      lat: 26.9124,
      lng: 75.7873,
      user: { userId: 'admin-1', role: 'ADMIN', actorId: null },
    });

    expect(res.rider_id).toBe('rider-2');
    expect(mockPipeline.geoadd).toHaveBeenCalledWith(RIDERS_GEO_KEY, 75.7873, 26.9124, 'rider-2');
  });

  test('detects stale rider location (>60s) as offline', async () => {
    mockRedis.hgetall.mockResolvedValue({
      lat: '26.9124',
      lng: '75.7873',
      updatedAt: String(Date.now() - 65000),
      available: '1',
    });

    const state = await getRiderLiveState('rider-1');
    expect(state.online).toBe(false);
    expect(state.available).toBe(false);
  });

  test('findNearbyAvailableRiders filters out stale or unavailable riders', async () => {
    mockRedis.geosearch.mockResolvedValue([
      ['rider-fresh', '0.5'],
      ['rider-stale', '0.8'],
      ['rider-busy', '1.2'],
    ]);

    mockRedis.hgetall
      .mockResolvedValueOnce({
        lat: '26.91',
        lng: '75.78',
        updatedAt: String(Date.now() - 5000),
        available: '1',
      })
      .mockResolvedValueOnce({
        lat: '26.92',
        lng: '75.79',
        updatedAt: String(Date.now() - 70000),
        available: '1',
      })
      .mockResolvedValueOnce({
        lat: '26.93',
        lng: '75.80',
        updatedAt: String(Date.now() - 5000),
        available: '0',
      });

    const nearby = await findNearbyAvailableRiders({ lat: 26.9124, lng: 75.7873 });
    expect(nearby).toHaveLength(1);
    expect(nearby[0].riderId).toBe('rider-fresh');
    expect(nearby[0].distanceKm).toBe(0.5);
  });

  test('handles Redis connection failure safely with 503 AppError', async () => {
    mockRedis.hgetall.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(
      updateRiderLocation({
        riderId: 'rider-1',
        lat: 26.9124,
        lng: 75.7873,
        user: { userId: 'u-1', role: 'RIDER', actorId: 'rider-1' },
      })
    ).rejects.toMatchObject({
      statusCode: 503,
      code: 'REDIS_UNAVAILABLE',
    });
  });
});
