import { z } from 'zod';

export const supportAskSchema = z
  .object({
    order_id: z.string().uuid().optional(),
    orderId: z.string().uuid().optional(),
    question: z.string().min(2).max(500),
  })
  .refine((d) => d.order_id || d.orderId, {
    message: 'order_id is required',
  });

export const supportChatSchema = z.object({
  order_id: z.string().uuid(),
  message: z.string().trim().min(1, 'Message cannot be empty').max(500, 'Message exceeds 500 characters'),
});
