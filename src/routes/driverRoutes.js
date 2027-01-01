import { Router } from 'express';
import { createTelegramAuth } from '../middleware/telegramAuth.js';
import { getDriverMe, startRoute, endRoute, getActiveRoute, updateLocation } from '../controllers/driverController.js';

const router = Router();
const auth = createTelegramAuth('driver');
router.get('/me', auth, getDriverMe);
router.post('/start-route', auth, startRoute);
router.post('/end-route', auth, endRoute);
router.get('/active-route', auth, getActiveRoute);
router.post('/location', auth, updateLocation);
export default router;
