import { Router } from 'express';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import {
  updateLocationSchema,
  riderIdParamSchema,
  offerAcceptParamSchema,
} from './riders.schema.js';
import { updateLocation, listOffers, acceptOffer, rejectOffer } from './riders.controller.js';

const router = Router();

router.post(
  '/:id/location',
  authenticate,
  authorize('RIDER', 'ADMIN'),
  validate({ params: riderIdParamSchema, body: updateLocationSchema }),
  updateLocation
);

router.get(
  '/:id/offers',
  authenticate,
  authorize('RIDER', 'ADMIN'),
  validate({ params: riderIdParamSchema }),
  listOffers
);

router.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  authorize('RIDER', 'ADMIN'),
  validate({ params: offerAcceptParamSchema }),
  acceptOffer
);

router.post(
  '/:id/offers/:offerId/reject',
  authenticate,
  authorize('RIDER', 'ADMIN'),
  validate({ params: offerAcceptParamSchema }),
  rejectOffer
);

export default router;
