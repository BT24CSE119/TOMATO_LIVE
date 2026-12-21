import { asyncHandler } from '../../utils/asyncHandler.js';
import {
  updateRiderLocation,
  getRiderOffers,
  acceptRiderOffer,
  rejectRiderOffer,
} from './riders.service.js';

export const updateLocation = asyncHandler(async (req, res) => {
  const result = await updateRiderLocation({
    riderId: req.params.id,
    lat: req.body.lat,
    lng: req.body.lng,
    available: req.body.available,
    user: req.user,
  });
  res.status(200).json(result);
});

export const listOffers = asyncHandler(async (req, res) => {
  const result = await getRiderOffers({
    riderId: req.params.id,
    user: req.user,
  });
  res.status(200).json(result);
});

export const acceptOffer = asyncHandler(async (req, res) => {
  const result = await acceptRiderOffer({
    riderId: req.params.id,
    offerId: req.params.offerId,
    user: req.user,
  });
  res.status(200).json(result);
});

export const rejectOffer = asyncHandler(async (req, res) => {
  const result = await rejectRiderOffer({
    riderId: req.params.id,
    offerId: req.params.offerId,
    user: req.user,
  });
  res.status(200).json(result);
});
