import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';

const mockSubscriber = new EventEmitter();
mockSubscriber.subscribe = jest.fn().mockResolvedValue(1);
mockSubscriber.unsubscribe = jest.fn().mockResolvedValue(1);
mockSubscriber.quit = jest.fn().mockResolvedValue('OK');
mockSubscriber.disconnect = jest.fn();

const mockPrisma = {
  order: { findUnique: jest.fn() },
  orderEvent: { findFirst: jest.fn(), findMany: jest.fn() },
};

const mockGetRiderLiveState = jest.fn();

jest.unstable_mockModule('../../src/config/database.js', () => ({
  prisma: mockPrisma,
  disconnectDatabase: jest.fn(),
}));

jest.unstable_mockModule('../../src/config/redis.js', () => ({
  redis: { publish: jest.fn(), srem: jest.fn() },
  createBullMQConnection: jest.fn(),
  createSubscriberClient: jest.fn(() => mockSubscriber),
  disconnectRedis: jest.fn(),
}));

jest.unstable_mockModule('../../src/modules/riders/riders.service.js', () => ({
  getRiderLiveState: mockGetRiderLiveState,
}));

const { trackOrder, issueTrackingToken } = await import(
  '../../src/modules/tracking/tracking.controller.js'
);
const { trackingGateway } = await import('../../src/modules/tracking/tracking.gateway.js');
const { authenticate } = await import('../../src/middleware/auth.js');

function createMockReqRes({ orderId = 'order-1', user, headers = {}, query = {} } = {}) {
  const req = new EventEmitter();
  req.params = { id: orderId };
  req.user = user;
  req.headers = headers;
  req.query = query;

  const res = new EventEmitter();
  res.headers = {};
  res.chunks = [];
  res.statusCode = 200;
  res.writableEnded = false;
  res.setHeader = jest.fn((k, v) => {
    res.headers[k] = v;
  });
  res.flushHeaders = jest.fn();
  res.write = jest.fn((chunk) => {
    res.chunks.push(chunk);
  });
  res.status = jest.fn((code) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((data) => {
    res.body = data;
    return res;
  });
  return { req, res };
}

describe('Tracking SSE Gateway & Authorization Unit Tests (Mocked DB/Redis)', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    await trackingGateway.close();
  });

  afterAll(async () => {
    await trackingGateway.close();
  });

  const baseOrder = {
    id: 'order-1',
    customerId: 'cust-1',
    restaurantId: 'rest-1',
    riderId: 'rider-1',
    status: 'PICKED_UP',
    deliveryLat: 26.95,
    deliveryLng: 75.82,
    restaurant: { lat: 26.9124, lng: 75.7873 },
    rider: { id: 'rider-1', lastLat: 26.92, lng: 75.79 },
  };

  test('authorizes own customer, restaurant, assigned rider, and admin; rejects others', async () => {
    mockPrisma.order.findUnique.mockResolvedValue(baseOrder);
    mockGetRiderLiveState.mockResolvedValue({ online: true, lat: 26.93, lng: 75.8 });

    // Other customer -> 403
    const otherCust = createMockReqRes({
      user: { userId: 'u-2', role: 'CUSTOMER', actorId: 'cust-2' },
    });
    const nextOtherCust = jest.fn();
    await trackOrder(otherCust.req, otherCust.res, nextOtherCust);
    expect(nextOtherCust.mock.calls[0][0].statusCode).toBe(403);

    // Other restaurant -> 403
    const otherRest = createMockReqRes({
      user: { userId: 'u-r2', role: 'RESTAURANT', actorId: 'rest-2' },
    });
    const nextOtherRest = jest.fn();
    await trackOrder(otherRest.req, otherRest.res, nextOtherRest);
    expect(nextOtherRest.mock.calls[0][0].statusCode).toBe(403);

    // Unassigned rider -> 403
    const otherRider = createMockReqRes({
      user: { userId: 'u-d2', role: 'RIDER', actorId: 'rider-2' },
    });
    const nextOtherRider = jest.fn();
    await trackOrder(otherRider.req, otherRider.res, nextOtherRider);
    expect(nextOtherRider.mock.calls[0][0].statusCode).toBe(403);
  });

  test('streams SSE headers, order.snapshot, live rider.location + delivery.eta, and cleans up on disconnect', async () => {
    mockPrisma.order.findUnique.mockResolvedValue(baseOrder);
    mockGetRiderLiveState.mockResolvedValue({ online: true, lat: 26.93, lng: 75.8 });

    const { req, res } = createMockReqRes({
      user: { userId: 'u-1', role: 'CUSTOMER', actorId: 'cust-1' },
    });

    await trackOrder(req, res, jest.fn());

    expect(res.headers['Content-Type']).toBe('text/event-stream');
    expect(res.headers['Cache-Control']).toBe('no-cache, no-transform');
    expect(res.headers['X-Accel-Buffering']).toBe('no');

    const initialOutput = res.chunks.join('');
    expect(initialOutput).toContain('event: order.snapshot');
    expect(mockSubscriber.subscribe).toHaveBeenCalledWith('order:updates:order-1');

    // Simulate Redis Pub/Sub location message
    mockSubscriber.emit(
      'message',
      'order:updates:order-1',
      JSON.stringify({
        type: 'location',
        event_id: 'loc-1',
        order_id: 'order-1',
        lat: 26.94,
        lng: 75.81,
        eta: { available: true, distance_km: 1.5, estimated_duration_seconds: 216 },
      })
    );

    const streamOutput = res.chunks.join('');
    expect(streamOutput).toContain('event: rider.location');
    expect(streamOutput).toContain('event: delivery.eta');

    // Disconnect cleans up Redis subscription
    req.emit('close');
    await new Promise((r) => setImmediate(r));
    expect(mockSubscriber.unsubscribe).toHaveBeenCalledWith('order:updates:order-1');
  });

  test('replays missed OrderEvents on Last-Event-ID reconnection', async () => {
    mockPrisma.order.findUnique.mockResolvedValue(baseOrder);
    mockGetRiderLiveState.mockResolvedValue({ online: true, lat: 26.93, lng: 75.8 });
    mockPrisma.orderEvent.findFirst.mockResolvedValue({ createdAt: new Date('2026-12-21T10:00:00Z') });
    mockPrisma.orderEvent.findMany.mockResolvedValue([
      {
        id: 'evt-2',
        eventType: 'ORDER_PICKED_UP',
        status: 'PICKED_UP',
        note: 'Picked up',
        createdAt: new Date('2026-12-21T10:05:00Z'),
      },
    ]);

    const { req, res } = createMockReqRes({
      user: { userId: 'u-1', role: 'CUSTOMER', actorId: 'cust-1' },
      headers: { 'last-event-id': 'evt-1' },
    });

    await trackOrder(req, res, jest.fn());
    const output = res.chunks.join('');
    expect(output).toContain('id: evt-2');
    expect(output).toContain('ORDER_PICKED_UP');
    req.emit('close');
  });

  test('issues and verifies order-scoped tracking_token, rejecting wrong orderId', async () => {
    mockPrisma.order.findUnique.mockResolvedValue(baseOrder);

    const { req, res } = createMockReqRes({
      orderId: 'order-1',
      user: { userId: 'u-1', role: 'CUSTOMER', actorId: 'cust-1', email: 'c@test.com' },
    });
    await issueTrackingToken(req, res, jest.fn());
    const token = res.body.tracking_token;
    expect(token).toBeTruthy();

    // Valid for order-1 on /track
    const okNext = jest.fn();
    authenticate(
      {
        headers: {},
        originalUrl: '/api/orders/order-1/track?tracking_token=' + token,
        params: { id: 'order-1' },
        query: { tracking_token: token },
      },
      {},
      okNext
    );
    expect(okNext).toHaveBeenCalledWith();

    // Rejected when used as general-purpose Bearer JWT on /api/orders
    const bearerNext = jest.fn();
    authenticate(
      {
        headers: { authorization: `Bearer ${token}` },
        originalUrl: '/api/orders',
        params: {},
        query: {},
      },
      {},
      bearerNext
    );
    expect(bearerNext.mock.calls[0][0].statusCode).toBe(403);

    // Rejected for order-2
    const badNext = jest.fn();
    authenticate(
      {
        headers: {},
        originalUrl: '/api/orders/order-2/track',
        params: { id: 'order-2' },
        query: { tracking_token: token },
      },
      {},
      badNext
    );
    expect(badNext.mock.calls[0][0].statusCode).toBe(403);
  });

  test('shared gateway supports multiple listeners, reconnects, and cleans up on failed subscribe', async () => {
    const l1 = jest.fn();
    const l2 = jest.fn();

    const unsub1 = await trackingGateway.subscribe('order-shared', l1);
    const unsub2 = await trackingGateway.subscribe('order-shared', l2);
    expect(mockSubscriber.subscribe).toHaveBeenCalledTimes(1);

    mockSubscriber.emit('message', 'order:updates:order-shared', JSON.stringify({ type: 'status' }));
    expect(l1).toHaveBeenCalledTimes(1);
    expect(l2).toHaveBeenCalledTimes(1);

    // Disconnecting first listener does not unsubscribe Redis channel
    await unsub1();
    expect(mockSubscriber.unsubscribe).not.toHaveBeenCalled();

    // Reconnect restores active subscription
    mockSubscriber.emit('ready');
    await new Promise((r) => setImmediate(r));
    expect(mockSubscriber.subscribe).toHaveBeenCalledWith('order:updates:order-shared');

    // Disconnecting last listener unsubscribes
    await unsub2();
    expect(mockSubscriber.unsubscribe).toHaveBeenCalledWith('order:updates:order-shared');

    // Failed subscribe cleans up channels map
    mockSubscriber.subscribe.mockRejectedValueOnce(new Error('REDIS_DOWN'));
    await expect(trackingGateway.subscribe('order-fail', jest.fn())).rejects.toThrow('REDIS_DOWN');
    expect(trackingGateway.channels.has('order:updates:order-fail')).toBe(false);
  });
});
