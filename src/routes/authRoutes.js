import { Router } from 'express';
import { authTelegram } from '../controllers/authController.js';

const router = Router();
router.post('/telegram', authTelegram);
export default router;
