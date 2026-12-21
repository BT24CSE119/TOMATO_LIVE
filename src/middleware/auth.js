import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { UnauthorizedError, ForbiddenError } from '../utils/errors.js';

/**
 * Extract Bearer token from Authorization header, or scoped tracking_token from query for SSE.
 */
function extractToken(req) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return { token: authHeader.slice(7).trim(), isTrackingToken: false };
  }
  if (req.query && typeof req.query.tracking_token === 'string' && req.query.tracking_token.length > 0) {
    return { token: req.query.tracking_token, isTrackingToken: true };
  }
  return { token: null, isTrackingToken: false };
}

export function authenticate(req, _res, next) {
  const { token, isTrackingToken } = extractToken(req);
  if (!token) {
    return next(new UnauthorizedError('Authentication token is required', 'MISSING_TOKEN'));
  }

  try {
    const payload = jwt.verify(token, env.JWT_SECRET);

    if (payload.scope === 'order:track') {
      const cleanPath = (req.originalUrl || req.url || '').split('?')[0];
      const expectedPath = `/api/orders/${payload.orderId}/track`;
      if (!isTrackingToken || !payload.orderId || payload.orderId !== req.params?.id || cleanPath !== expectedPath) {
        return next(new ForbiddenError('Tracking token is restricted to SSE tracking for its assigned order'));
      }
    } else if (isTrackingToken) {
      return next(new ForbiddenError('Invalid tracking token scope'));
    }

    req.user = {
      userId: payload.sub,
      role: payload.role,
      actorId: payload.actorId || null,
      email: payload.email,
    };
    return next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return next(new UnauthorizedError('Authentication token has expired', 'TOKEN_EXPIRED'));
    }
    return next(new UnauthorizedError('Invalid authentication token', 'INVALID_TOKEN'));
  }
}

export function signTrackingToken({ userId, role, actorId, email, orderId }) {
  return jwt.sign(
    {
      sub: userId,
      role,
      actorId,
      email,
      scope: 'order:track',
      orderId,
    },
    env.JWT_SECRET,
    { expiresIn: '5m' }
  );
}

export function authorize(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new UnauthorizedError('Authentication required'));
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(new ForbiddenError('Insufficient permissions for this action'));
    }
    return next();
  };
}

export function signAccessToken({ userId, role, actorId, email }) {
  return jwt.sign(
    {
      sub: userId,
      role,
      actorId,
      email,
    },
    env.JWT_SECRET,
    { expiresIn: env.JWT_EXPIRES_IN }
  );
}
