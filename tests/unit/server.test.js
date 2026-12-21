import { jest } from '@jest/globals';

const callOrder = [];
const mockHttpServer = {
  close: jest.fn((cb) => {
    callOrder.push('server.close');
    if (cb) cb();
  }),
};
const mockApp = {
  listen: jest.fn((_port, cb) => {
    if (cb) cb();
    return mockHttpServer;
  }),
};

const mockWorker = {
  close: jest.fn(async () => {
    callOrder.push('worker.close');
  }),
};
const mockStartDispatchWorker = jest.fn(() => mockWorker);
const mockTrackingClose = jest.fn(async () => {
  callOrder.push('trackingGateway.close');
});
const mockCloseDispatchQueue = jest.fn(async () => {
  callOrder.push('closeDispatchQueue');
});
const mockDisconnectRedis = jest.fn(async () => {
  callOrder.push('disconnectRedis');
});
const mockDisconnectDatabase = jest.fn(async () => {
  callOrder.push('disconnectDatabase');
});

const mockEnv = {
  NODE_ENV: 'test',
  PORT: 3000,
  EMBEDDED_WORKER: false,
};

jest.unstable_mockModule('../../src/app.js', () => ({
  createApp: () => mockApp,
}));
jest.unstable_mockModule('../../src/config/env.js', () => ({
  env: mockEnv,
  default: mockEnv,
}));
jest.unstable_mockModule('../../src/config/database.js', () => ({
  prisma: {},
  disconnectDatabase: mockDisconnectDatabase,
}));
jest.unstable_mockModule('../../src/config/redis.js', () => ({
  redis: {},
  disconnectRedis: mockDisconnectRedis,
}));
jest.unstable_mockModule('../../src/queues/dispatch.queue.js', () => ({
  closeDispatchQueue: mockCloseDispatchQueue,
}));
jest.unstable_mockModule('../../src/modules/tracking/tracking.gateway.js', () => ({
  trackingGateway: { close: mockTrackingClose },
}));
jest.unstable_mockModule('../../src/workers/dispatch.worker.js', () => ({
  startDispatchWorker: mockStartDispatchWorker,
}));

const { bootServer } = await import('../../src/server.js');

describe('Server Embedded Worker & Graceful Shutdown Unit Tests', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    callOrder.length = 0;
    mockEnv.EMBEDDED_WORKER = false;
  });

  test('EMBEDDED_WORKER=false starts API without starting embedded worker', () => {
    const ctrl = bootServer({ registerSignals: false });
    expect(mockStartDispatchWorker).not.toHaveBeenCalled();
    expect(ctrl.worker).toBeNull();
  });

  test('EMBEDDED_WORKER=true starts embedded worker once and shuts down in safe order', async () => {
    mockEnv.EMBEDDED_WORKER = true;
    const ctrl = bootServer({ registerSignals: false });
    expect(mockStartDispatchWorker).toHaveBeenCalledTimes(1);
    expect(ctrl.worker).toBe(mockWorker);

    const exitFn = jest.fn();
    await ctrl.shutdown('SIGTERM', exitFn);
    // Second shutdown call is ignored (idempotent)
    await ctrl.shutdown('SIGINT', exitFn);

    expect(exitFn).toHaveBeenCalledTimes(1);
    expect(exitFn).toHaveBeenCalledWith(0);
    expect(callOrder).toEqual([
      'server.close',
      'worker.close',
      'trackingGateway.close',
      'closeDispatchQueue',
      'disconnectRedis',
      'disconnectDatabase',
    ]);
  });

  test('handles embedded worker startup failure safely without crashing API', () => {
    mockEnv.EMBEDDED_WORKER = true;
    mockStartDispatchWorker.mockImplementationOnce(() => {
      throw new Error('WORKER_BOOT_FAIL');
    });

    const ctrl = bootServer({ registerSignals: false });
    expect(ctrl.worker).toBeNull();
    expect(mockApp.listen).toHaveBeenCalledTimes(1);
  });
});
