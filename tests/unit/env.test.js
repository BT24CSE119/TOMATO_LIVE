import { parseEnv } from '../../src/config/env.js';

describe('Environment Configuration Validation (src/config/env.js)', () => {
  const validBase = {
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/tomato_live_test?schema=public',
    REDIS_URL: 'redis://127.0.0.1:6379',
    JWT_SECRET: 'unit-test-jwt-secret-16chars',
    PAYMENT_WEBHOOK_SECRET: 'whsec_test_value',
  };

  test('accepts valid configuration with defaults', () => {
    const res = parseEnv(validBase);
    expect(res.success).toBe(true);
    expect(res.data.PORT).toBe(3000);
    expect(res.data.ENABLE_EVAL_ENDPOINTS).toBe(false);
    expect(res.data.AI_PROVIDER).toBe('fallback');
  });

  test('strictly parses ENABLE_EVAL_ENDPOINTS and EMBEDDED_WORKER as "true" or "false" only', () => {
    expect(parseEnv({ ...validBase, ENABLE_EVAL_ENDPOINTS: 'true' }).data.ENABLE_EVAL_ENDPOINTS).toBe(true);
    expect(parseEnv({ ...validBase, ENABLE_EVAL_ENDPOINTS: 'false' }).data.ENABLE_EVAL_ENDPOINTS).toBe(false);
    expect(parseEnv({ ...validBase, ENABLE_EVAL_ENDPOINTS: 'yes' }).success).toBe(false);
    expect(parseEnv({ ...validBase, ENABLE_EVAL_ENDPOINTS: '1' }).success).toBe(false);

    expect(parseEnv(validBase).data.EMBEDDED_WORKER).toBe(false);
    expect(parseEnv({ ...validBase, EMBEDDED_WORKER: 'true' }).data.EMBEDDED_WORKER).toBe(true);
    expect(parseEnv({ ...validBase, EMBEDDED_WORKER: 'false' }).data.EMBEDDED_WORKER).toBe(false);
    expect(parseEnv({ ...validBase, EMBEDDED_WORKER: 'yes' }).success).toBe(false);
  });

  test('validates DATABASE_URL and REDIS_URL protocols, hostnames, and rejects whitespace-only', () => {
    expect(parseEnv({ ...validBase, DATABASE_URL: 'not-a-url' }).success).toBe(false);
    expect(parseEnv({ ...validBase, DATABASE_URL: '   ' }).success).toBe(false);
    expect(parseEnv({ ...validBase, DATABASE_URL: 'postgresql:///tomato_live' }).success).toBe(false);
    expect(parseEnv({ ...validBase, DATABASE_URL: 'mysql://localhost/db' }).success).toBe(false);
    expect(parseEnv({ ...validBase, DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/db' }).success).toBe(true);
    expect(parseEnv({ ...validBase, REDIS_URL: '   ' }).success).toBe(false);
    expect(parseEnv({ ...validBase, REDIS_URL: 'redis://' }).success).toBe(false);
    expect(parseEnv({ ...validBase, REDIS_URL: 'http://localhost:6379' }).success).toBe(false);
    expect(parseEnv({ ...validBase, REDIS_URL: 'rediss://localhost:6380' }).success).toBe(true);
  });

  test('trims AI_MODEL and normalizes whitespace-only values to empty string', () => {
    expect(parseEnv({ ...validBase, AI_MODEL: '   ' }).data.AI_MODEL).toBe('');
    expect(parseEnv({ ...validBase, AI_MODEL: '  gemini-2.0-flash  ' }).data.AI_MODEL).toBe('gemini-2.0-flash');
  });

  test('enforces JWT_SECRET and PAYMENT_WEBHOOK_SECRET minimum requirements', () => {
    expect(parseEnv({ ...validBase, JWT_SECRET: 'short' }).success).toBe(false);
    expect(parseEnv({ ...validBase, JWT_SECRET: '                ' }).success).toBe(false);
    expect(parseEnv({ ...validBase, PAYMENT_WEBHOOK_SECRET: '   ' }).success).toBe(false);
  });

  test('enforces numeric boundaries for PORT and dispatch/tracking settings', () => {
    expect(parseEnv({ ...validBase, PORT: '70000' }).success).toBe(false);
    expect(parseEnv({ ...validBase, PORT: '0' }).success).toBe(false);
    expect(parseEnv({ ...validBase, OFFER_TTL_SECONDS: '1' }).success).toBe(false);
    expect(parseEnv({ ...validBase, DISPATCH_SEARCH_RADIUS_KM: '-5' }).success).toBe(false);
    expect(parseEnv({ ...validBase, AI_TIMEOUT_MS: '100' }).success).toBe(false);
  });
});
