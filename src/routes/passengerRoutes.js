import { Router } from 'express';
import { createTelegramAuth } from '../middleware/telegramAuth.js';
import { getNearbyDrivers } from '../controllers/passengerController.js';
import { registerPassenger } from '../controllers/authController.js';

const router = Router();
router.get('/nearby', createTelegramAuth('passenger'), getNearbyDrivers);
router.post('/register', registerPassenger);
export default router;
