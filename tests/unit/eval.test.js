import { jest } from '@jest/globals';

const mockTx = {
  user: { create: jest.fn() },
  rider: { create: jest.fn() },
  restaurant: { create: jest.fn() },
  customer: { create: jest.fn() },
};

const mockPrisma = {
  $transaction: jest.fn(async (cb) => cb(mockTx)),
};

jest.unstable_mockModule('../../src/config/database.js', () => ({
  prisma: mockPrisma,
  disconnectDatabase: jest.fn(),
}));

const { provisionEvalActors, evalActorsSchema } = await import(
  '../../src/modules/eval/eval.routes.js'
);

describe('Evaluation Actors & Compatibility Unit Tests (Mocked DB)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    let seq = 0;
    mockTx.user.create.mockImplementation(async ({ data }) => ({ id: `u-${++seq}`, ...data }));
    mockTx.rider.create.mockImplementation(async ({ data }) => ({ id: `r-${++seq}`, ...data }));
    mockTx.restaurant.create.mockImplementation(async ({ data }) => ({ id: `rest-${++seq}`, ...data }));
    mockTx.customer.create.mockImplementation(async ({ data }) => ({ id: `cust-${++seq}`, ...data }));
  });

  test('validates actor counts and coordinates via Zod', () => {
    expect(
      evalActorsSchema.safeParse({
        riders: 100,
        restaurants: 10,
        customers: 300,
        near: { lat: 21.1458, lng: 79.0882 },
        rider_capacity: 2,
      }).success
    ).toBe(true);

    expect(
      evalActorsSchema.safeParse({
        riders: 9999,
        near: { lat: 21.1458, lng: 79.0882 },
      }).success
    ).toBe(false);
  });

  test('provisions riders, restaurants, and customers with exact response shape and no password hashes', async () => {
    const res = await provisionEvalActors({
      riders: 2,
      restaurants: 1,
      customers: 2,
      near: { lat: 21.1458, lng: 79.0882 },
      rider_capacity: 2,
    });

    expect(res.riders).toHaveLength(2);
    expect(res.restaurants).toHaveLength(1);
    expect(res.customers).toHaveLength(2);

    expect(res.riders[0]).toEqual({
      id: expect.any(String),
      token: expect.any(String),
      capacity: 2,
    });
    expect(res.restaurants[0]).toEqual({
      id: expect.any(String),
      token: expect.any(String),
    });
    expect(res.customers[0]).toEqual({
      id: expect.any(String),
      token: expect.any(String),
    });

    expect(JSON.stringify(res)).not.toContain('passwordHash');
  });
});
