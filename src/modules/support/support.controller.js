import { asyncHandler } from '../../utils/asyncHandler.js';
import { answerSupportQuestion, chatSupport } from './support.service.js';

export const askSupport = asyncHandler(async (req, res) => {
  const orderId = req.body.order_id || req.body.orderId;
  const result = await answerSupportQuestion({
    orderId,
    question: req.body.question,
    user: req.user,
  });
  res.status(200).json(result);
});

export const handleSupportChat = asyncHandler(async (req, res) => {
  const result = await chatSupport({
    orderId: req.body.order_id,
    message: req.body.message,
    user: req.user,
  });
  res.status(200).json(result);
});
