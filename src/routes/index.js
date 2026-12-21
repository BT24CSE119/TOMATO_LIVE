import { Router } from 'express';
import authRoutes from '../modules/auth/auth.routes.js';
import restaurantRoutes from '../modules/restaurants/restaurants.routes.js';
import orderRoutes from '../modules/orders/orders.routes.js';
import riderRoutes from '../modules/riders/riders.routes.js';
import paymentRoutes from '../modules/payments/payments.routes.js';
import supportRoutes from '../modules/support/support.routes.js';
import evalRoutes from '../modules/eval/eval.routes.js';

const router = Router();

router.use('/auth', authRoutes);
router.use('/restaurants', restaurantRoutes);
router.use('/orders', orderRoutes);
router.use('/riders', riderRoutes);
router.use('/payments', paymentRoutes);
router.use('/support', supportRoutes);
router.use('/eval', evalRoutes);

export default router;
