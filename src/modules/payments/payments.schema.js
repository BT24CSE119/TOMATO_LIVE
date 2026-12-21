import { z } from 'zod';

export const webhookBodySchema = z.object({
  id: z.string().min(1),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().nonnegative(),
  }),
});
