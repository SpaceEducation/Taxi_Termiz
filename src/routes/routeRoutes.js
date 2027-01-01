import { Router } from 'express';
import Route from '../models/Route.js';

const router = Router();
router.get('/', async (req, res) => {
  // Point-to-point bot routes deliberately have no map coordinates.
  const routes = await Route.find({ isActive: true, kind: { $ne: 'point_to_point' } }).sort({ name: 1 }).lean();
  routes.forEach((route) => route.orderedStops.sort((a, b) => a.order - b.order));
  res.json({ success: true, routes });
});
export default router;
