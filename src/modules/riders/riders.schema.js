import { z } from 'zod';

export const updateLocationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  available: z.boolean().optional(),
});

export const riderIdParamSchema = z.object({
  id: z.string().uuid(),
});

export const offerAcceptParamSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});
