import { Router } from 'express';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import {
  createOrderSchema,
  updateOrderStatusSchema,
  orderIdParamSchema,
} from './orders.schema.js';
import { create, getById, updateStatus } from './orders.controller.js';
import { trackOrder, issueTrackingToken } from '../tracking/tracking.controller.js';

const router = Router();

router.post(
  '/',
  authenticate,
  authorize('CUSTOMER', 'ADMIN'),
  validate({ body: createOrderSchema }),
  create
);

router.get(
  '/:id',
  authenticate,
  validate({ params: orderIdParamSchema }),
  getById
);

router.post(
  '/:id/status',
  authenticate,
  authorize('CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'),
  validate({ params: orderIdParamSchema, body: updateOrderStatusSchema }),
  updateStatus
);

router.post(
  '/:id/track-token',
  authenticate,
  authorize('CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'),
  validate({ params: orderIdParamSchema }),
  issueTrackingToken
);

router.get(
  '/:id/track',
  authenticate,
  authorize('CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'),
  validate({ params: orderIdParamSchema }),
  trackOrder
);

export default router;
