import { Router } from 'express';
import { createTelegramAuth } from '../middleware/telegramAuth.js';
import { getNearbyDrivers } from '../controllers/passengerController.js';

const router = Router();
router.get('/nearby', createTelegramAuth('passenger'), getNearbyDrivers);
export default router;
