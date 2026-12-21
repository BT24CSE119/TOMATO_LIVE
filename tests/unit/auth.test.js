import jwt from 'jsonwebtoken';
import { authenticate, authorize, signAccessToken } from '../../src/middleware/auth.js';

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
}

describe('Auth middleware', () => {
  test('signAccessToken and authenticate populate req.user', () => {
    const token = signAccessToken({
      userId: 'u1',
      role: 'CUSTOMER',
      actorId: 'c1',
      email: 'c1@test.com',
    });

    const req = { headers: { authorization: `Bearer ${token}` }, query: {} };
    const res = createMockRes();
    let nextErr = null;

    authenticate(req, res, (err) => {
      nextErr = err;
    });

    expect(nextErr).toBeUndefined();
    expect(req.user).toEqual({
      userId: 'u1',
      role: 'CUSTOMER',
      actorId: 'c1',
      email: 'c1@test.com',
    });
  });

  test('authenticate rejects invalid or expired tokens', () => {
    const expired = jwt.sign({ sub: 'u1', role: 'CUSTOMER' }, process.env.JWT_SECRET, {
      expiresIn: -10,
    });
    const req = { headers: { authorization: `Bearer ${expired}` }, query: {} };
    let capturedErr = null;
    authenticate(req, createMockRes(), (err) => {
      capturedErr = err;
    });
    expect(capturedErr.statusCode).toBe(401);
  });

  test('authorize enforces role-based access', () => {
    const req = { user: { userId: 'u1', role: 'CUSTOMER' } };
    let capturedErr = null;
    authorize('RESTAURANT', 'ADMIN')(req, createMockRes(), (err) => {
      capturedErr = err;
    });
    expect(capturedErr.statusCode).toBe(403);
  });
});
