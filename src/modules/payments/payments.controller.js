import { asyncHandler } from '../../utils/asyncHandler.js';
import { webhookBodySchema } from './payments.schema.js';
import { processPaymentWebhook } from './payments.service.js';
import { BadRequestError } from '../../utils/errors.js';

export const handleWebhook = asyncHandler(async (req, res) => {
  const rawBody = req.rawBody;
  if (typeof rawBody !== 'string') {
    throw new BadRequestError('Missing raw request body for signature verification');
  }

  const parsedBody = webhookBodySchema.parse(req.body);
  const signatureHeader = req.headers['x-signature']?.toString();

  const result = await processPaymentWebhook({
    rawBody,
    signatureHeader,
    payload: parsedBody,
  });

  res.status(200).json(result);
});
