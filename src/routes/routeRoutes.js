import { Router } from 'express';
import Route from '../models/Route.js';

const router = Router();
router.get('/', async (req, res) => {
  const routes = await Route.find({ isActive: true }).sort({ name: 1 }).lean();
  routes.forEach((route) => route.orderedStops.sort((a, b) => a.order - b.order));
  res.json({ success: true, routes });
});
export default router;
