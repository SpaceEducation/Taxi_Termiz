import { Router } from 'express';
import { createTelegramAuth } from '../middleware/telegramAuth.js';
import { updateLocation } from '../controllers/driverController.js';

const router = Router();
router.post('/', createTelegramAuth('driver'), updateLocation);
export default router;
