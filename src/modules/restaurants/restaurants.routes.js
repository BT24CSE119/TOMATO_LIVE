import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/database.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ForbiddenError, NotFoundError } from '../../utils/errors.js';

const router = Router();

const createMenuItemSchema = z.object({
  name: z.string().min(1).max(120),
  price: z.number().positive(),
  is_available: z.boolean().optional().default(true),
});

router.get(
  '/',
  asyncHandler(async (_req, res) => {
    const restaurants = await prisma.restaurant.findMany({
      include: { menuItems: true },
    });
    res.json({ restaurants });
  })
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const restaurant = await prisma.restaurant.findUnique({
      where: { id: req.params.id },
      include: { menuItems: true },
    });
    if (!restaurant) throw new NotFoundError('Restaurant not found');
    res.json({ restaurant });
  })
);

router.post(
  '/:id/menu',
  authenticate,
  authorize('RESTAURANT', 'ADMIN'),
  validate({ body: createMenuItemSchema }),
  asyncHandler(async (req, res) => {
    if (req.user.role === 'RESTAURANT' && req.user.actorId !== req.params.id) {
      throw new ForbiddenError('You can only manage your own restaurant menu');
    }

    const item = await prisma.menuItem.create({
      data: {
        restaurantId: req.params.id,
        name: req.body.name,
        price: req.body.price,
        isAvailable: req.body.is_available,
      },
    });
    res.status(201).json({ menu_item: item });
  })
);

export default router;
