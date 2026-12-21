import { Router } from 'express';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../../config/database.js';
import { env } from '../../config/env.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { signAccessToken } from '../../middleware/auth.js';
import { NotFoundError } from '../../utils/errors.js';

const router = Router();

export const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

export async function provisionEvalActors({
  riders: riderCount,
  restaurants: restaurantCount,
  customers: customerCount,
  near,
  rider_capacity,
}) {
  const batchId = crypto.randomBytes(4).toString('hex');
  const defaultPasswordHash = await bcrypt.hash('EvalPassword123!', 6);

  const createdRiders = [];
  const createdRestaurants = [];
  const createdCustomers = [];

  await prisma.$transaction(async (tx) => {
    for (let i = 0; i < riderCount; i++) {
      const email = `eval-rider-${batchId}-${i}@tomato.local`;
      const user = await tx.user.create({
        data: {
          email,
          passwordHash: defaultPasswordHash,
          name: `Eval Rider ${i + 1}`,
          role: 'RIDER',
        },
      });
      const rider = await tx.rider.create({
        data: {
          userId: user.id,
          capacity: rider_capacity,
          isAvailable: true,
        },
      });
      createdRiders.push({
        id: rider.id,
        token: signAccessToken({ userId: user.id, role: 'RIDER', actorId: rider.id, email }),
        capacity: rider.capacity,
      });
    }

    for (let i = 0; i < restaurantCount; i++) {
      const email = `eval-rest-${batchId}-${i}@tomato.local`;
      const offsetLat = (Math.random() - 0.5) * 0.01;
      const offsetLng = (Math.random() - 0.5) * 0.01;
      const user = await tx.user.create({
        data: {
          email,
          passwordHash: defaultPasswordHash,
          name: `Eval Restaurant ${i + 1}`,
          role: 'RESTAURANT',
        },
      });
      const restaurant = await tx.restaurant.create({
        data: {
          userId: user.id,
          name: `Eval Restaurant ${i + 1}`,
          lat: near.lat + offsetLat,
          lng: near.lng + offsetLng,
          isOpen: true,
        },
      });
      createdRestaurants.push({
        id: restaurant.id,
        token: signAccessToken({ userId: user.id, role: 'RESTAURANT', actorId: restaurant.id, email }),
      });
    }

    for (let i = 0; i < customerCount; i++) {
      const email = `eval-cust-${batchId}-${i}@tomato.local`;
      const user = await tx.user.create({
        data: {
          email,
          passwordHash: defaultPasswordHash,
          name: `Eval Customer ${i + 1}`,
          role: 'CUSTOMER',
        },
      });
      const customer = await tx.customer.create({
        data: {
          userId: user.id,
          defaultLat: near.lat,
          defaultLng: near.lng,
        },
      });
      createdCustomers.push({
        id: customer.id,
        token: signAccessToken({ userId: user.id, role: 'CUSTOMER', actorId: customer.id, email }),
      });
    }
  }, { timeout: 30000 });

  return {
    batchId,
    riders: createdRiders,
    restaurants: createdRestaurants,
    customers: createdCustomers,
  };
}

router.post(
  '/actors',
  (req, _res, next) => {
    if (!env.ENABLE_EVAL_ENDPOINTS) {
      return next(new NotFoundError('Evaluation endpoints are disabled'));
    }
    return next();
  },
  validate({ body: evalActorsSchema }),
  asyncHandler(async (req, res) => {
    const result = await provisionEvalActors(req.body);
    res.status(201).json({
      riders: result.riders,
      restaurants: result.restaurants,
      customers: result.customers,
    });
  })
);

export default router;
