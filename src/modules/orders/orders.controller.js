import { asyncHandler } from '../../utils/asyncHandler.js';
import { createOrder, getOrderById, updateOrderStatus } from './orders.service.js';

export const create = asyncHandler(async (req, res) => {
  const idempotencyKey = req.headers['idempotency-key']?.toString().trim() || null;
  const result = await createOrder({
    user: req.user,
    body: req.body,
    idempotencyKey,
  });

  if (result.idempotentReplay) {
    res.setHeader('X-Idempotent-Replay', 'true');
  }
  res.status(result.statusCode).json(result.data);
});

export const getById = asyncHandler(async (req, res) => {
  const order = await getOrderById({
    orderId: req.params.id,
    user: req.user,
  });
  res.status(200).json(order);
});

export const updateStatus = asyncHandler(async (req, res) => {
  const order = await updateOrderStatus({
    orderId: req.params.id,
    status: req.body.status,
    note: req.body.note,
    user: req.user,
  });
  res.status(200).json(order);
});
