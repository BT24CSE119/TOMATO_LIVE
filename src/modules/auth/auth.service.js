import bcrypt from 'bcryptjs';
import { prisma } from '../../config/database.js';
import { signAccessToken } from '../../middleware/auth.js';
import { ConflictError, UnauthorizedError, BadRequestError } from '../../utils/errors.js';

const SALT_ROUNDS = 10;

export async function registerUser(input) {
  const existing = await prisma.user.findUnique({ where: { email: input.email.toLowerCase() } });
  if (existing) {
    throw new ConflictError('Email is already registered', 'EMAIL_EXISTS');
  }

  if (input.role === 'RESTAURANT' && (input.lat === undefined || input.lng === undefined)) {
    throw new BadRequestError('Restaurants must provide lat and lng coordinates');
  }

  const passwordHash = await bcrypt.hash(input.password, SALT_ROUNDS);

  const result = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        email: input.email.toLowerCase(),
        passwordHash,
        name: input.name,
        role: input.role,
      },
    });

    let actorId = null;

    if (input.role === 'CUSTOMER') {
      const customer = await tx.customer.create({
        data: {
          userId: user.id,
          phone: input.phone || null,
          defaultLat: input.lat ?? null,
          defaultLng: input.lng ?? null,
        },
      });
      actorId = customer.id;
    } else if (input.role === 'RESTAURANT') {
      const restaurant = await tx.restaurant.create({
        data: {
          userId: user.id,
          name: input.name,
          lat: input.lat,
          lng: input.lng,
          address: input.address || null,
        },
      });
      actorId = restaurant.id;
    } else if (input.role === 'RIDER') {
      const rider = await tx.rider.create({
        data: {
          userId: user.id,
          capacity: input.capacity ?? 2,
          isAvailable: true,
        },
      });
      actorId = rider.id;
    }

    return { user, actorId };
  });

  const token = signAccessToken({
    userId: result.user.id,
    role: result.user.role,
    actorId: result.actorId,
    email: result.user.email,
  });

  return {
    token,
    user: {
      id: result.user.id,
      email: result.user.email,
      name: result.user.name,
      role: result.user.role,
      actorId: result.actorId,
    },
  };
}

export async function loginUser({ email, password }) {
  const user = await prisma.user.findUnique({
    where: { email: email.toLowerCase() },
    include: {
      customer: { select: { id: true } },
      restaurant: { select: { id: true } },
      rider: { select: { id: true } },
    },
  });

  if (!user) {
    throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const actorId = user.customer?.id || user.restaurant?.id || user.rider?.id || null;

  const token = signAccessToken({
    userId: user.id,
    role: user.role,
    actorId,
    email: user.email,
  });

  return {
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      actorId,
    },
  };
}
