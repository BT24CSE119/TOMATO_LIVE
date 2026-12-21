import { z } from 'zod';

const orderItemInputSchema = z
  .object({
    menu_item_id: z.string().uuid().optional(),
    name: z.string().min(1).max(120).optional(),
    quantity: z.number().int().min(1).max(50),
    unit_price: z.number().positive().optional(),
    price: z.number().positive().optional(),
  })
  .refine((item) => item.menu_item_id || (item.name && (item.unit_price !== undefined || item.price !== undefined)), {
    message: 'Each item must include menu_item_id or (name and unit_price/price)',
  });

export const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  customer_id: z.string().uuid().optional(),
  delivery_lat: z.number().min(-90).max(90),
  delivery_lng: z.number().min(-180).max(180),
  delivery_address: z.string().max(255).optional(),
  items: z.array(orderItemInputSchema).min(1, 'Order must contain at least one item'),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  note: z.string().max(255).optional(),
});

export const orderIdParamSchema = z.object({
  id: z.string().uuid(),
});
