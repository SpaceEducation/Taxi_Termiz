import { Router } from 'express';
import { createTelegramAuth } from '../middleware/telegramAuth.js';
import { createOrder, getMyOrders, acceptOrder, cancelOrder } from '../controllers/orderController.js';

const router = Router();
router.post('/', createTelegramAuth('passenger'), createOrder);
router.get('/my', (req, res, next) => {
  const initData = req.headers['x-telegram-init-data'];
  const both = initData ? [createTelegramAuth('passenger'), createTelegramAuth('driver')] : [];
  req.requestedRole = req.headers['x-telegram-role'] === 'driver' ? 'driver' : 'passenger';
  const auth = createTelegramAuth(req.requestedRole);
  auth(req, res, () => next());
}, getMyOrders);
router.post('/:id/accept', createTelegramAuth('driver'), acceptOrder);
router.post('/:id/cancel', (req, res, next) => {
  req.requestedRole = req.headers['x-telegram-role'] === 'driver' ? 'driver' : 'passenger';
  createTelegramAuth(req.requestedRole)(req, res, next);
}, cancelOrder);
export default router;
