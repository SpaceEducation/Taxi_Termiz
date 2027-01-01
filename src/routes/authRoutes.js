import { Router } from 'express';
import { authTelegram, registerDriver, registerPassenger } from '../controllers/authController.js';

const router = Router();
router.post('/telegram', authTelegram);
router.post('/driver/register', registerDriver);
router.post('/passenger/register', registerPassenger);
export default router;
