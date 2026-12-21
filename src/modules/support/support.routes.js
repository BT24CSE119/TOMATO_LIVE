import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { supportAskSchema, supportChatSchema } from './support.schema.js';
import { askSupport, handleSupportChat } from './support.controller.js';

const router = Router();

const supportChatLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
});

router.post(
  '/ask',
  authenticate,
  authorize('CUSTOMER', 'ADMIN'),
  validate({ body: supportAskSchema }),
  askSupport
);

router.post(
  '/chat',
  authenticate,
  authorize('CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'),
  supportChatLimiter,
  validate({ body: supportChatSchema }),
  handleSupportChat
);

export default router;
