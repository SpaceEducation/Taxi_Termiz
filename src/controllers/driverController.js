import mongoose from 'mongoose';
import Driver from '../models/Driver.js';
import User from '../models/User.js';
import Route from '../models/Route.js';
import Order from '../models/Order.js';
import DriverLocation from '../models/DriverLocation.js';
import { env } from '../config/env.js';
import { locationSchema, startRouteSchema } from '../utils/validators.js';

// Booking acceptance also writes the driver in its transaction. Incrementing the
// version key guarantees a real write even when the requested route is unchanged.
export async function withDriverInvariantTransaction(work) {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => { result = await work(session); }, {
      readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }
    });
    return result;
  } finally {
    await session.endSession();
  }
}

export async function assertNoActiveDriverOrders(driverId, session) {
  if (await Order.exists({ driverId, status: { $in: ['accepted', 'in_progress'] } }).session(session)) {
    throw Object.assign(new Error('Faol buyurtmalar mavjud'), { status: 409 });
  }
}

function driverError(error, res, next) {
  if (error.status) return res.status(error.status).json({ success: false, message: error.message });
  if (next) return next(error);
  throw error;
}

async function getDriver(req) {
  const user = await User.findOne({ telegramId: req.telegramUser.telegramId, role: 'driver' });
  if (!user) return null;
  return Driver.findOne({ userId: user._id }).populate('activeRoute').populate('userId');
}

export async function getDriverMe(req, res) {
  const driver = await getDriver(req);
  if (!driver) return res.status(404).json({ success: false, message: 'Haydovchi topilmadi' });
  res.json({ success: true, driver });
}

export async function startRoute(req, res, next) {
  const parsed = startRouteSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Ma\'lumotlar noto\'g\'ri', details: parsed.error.flatten() });
  if (!mongoose.isObjectIdOrHexString(parsed.data.routeId)) return res.status(400).json({ success: false, message: 'Yo\'nalish ID noto\'g\'ri' });
  try {
    const activeRoute = await withDriverInvariantTransaction(async (session) => {
      const user = await User.findOne({ telegramId: req.telegramUser.telegramId, role: 'driver' }, null, { session });
      const driver = user && await Driver.findOne({ userId: user._id }, null, { session });
      if (!driver) throw Object.assign(new Error('Haydovchi topilmadi'), { status: 404 });
      const route = await Route.findById(parsed.data.routeId, null, { session });
      if (!route || !route.isActive) throw Object.assign(new Error('Yo\'nalish topilmadi'), { status: 404 });
      const { fromStopIndex, toStopIndex, pickupAlongRoute, seats } = parsed.data;
      if (fromStopIndex === toStopIndex) throw Object.assign(new Error('Boshlang\'ich va yakuniy nuqtalar bir xil'), { status: 400 });
      if (!Array.isArray(route.orderedStops) || fromStopIndex >= route.orderedStops.length || toStopIndex >= route.orderedStops.length) {
        throw Object.assign(new Error('Yo\'nalish bekatlari noto\'g\'ri'), { status: 400 });
      }
      await assertNoActiveDriverOrders(driver._id, session);
      const direction = fromStopIndex < toStopIndex ? 'forward' : 'reverse';
      const fields = { activeRoute: route._id, direction, fromStopIndex, toStopIndex, pickupAlongRoute, isActive: true };
      if (seats !== undefined) Object.assign(fields, { totalSeats: seats, availableSeats: seats });
      const updated = await Driver.updateOne({ _id: driver._id }, { $set: fields, $unset: { fare: 1 }, $inc: { __v: 1 } }, { session, runValidators: true });
      if (updated.matchedCount !== 1) throw Object.assign(new Error('Haydovchi topilmadi'), { status: 404 });
      return { route, fromStopIndex, toStopIndex, direction };
    });
    return res.json({ success: true, activeRoute });
  } catch (error) { return driverError(error, res, next); }
}

export async function endRoute(req, res, next) {
  try {
    await withDriverInvariantTransaction(async (session) => {
      const user = await User.findOne({ telegramId: req.telegramUser.telegramId, role: 'driver' }, null, { session });
      const driver = user && await Driver.findOne({ userId: user._id }, null, { session });
      if (!driver) throw Object.assign(new Error('Haydovchi topilmadi'), { status: 404 });
      await assertNoActiveDriverOrders(driver._id, session);
      const updated = await Driver.updateOne({ _id: driver._id }, {
        $set: { isActive: false }, $unset: { activeRoute: 1, direction: 1, fromStopIndex: 1, toStopIndex: 1 }, $inc: { __v: 1 }
      }, { session });
      if (updated.matchedCount !== 1) throw Object.assign(new Error('Haydovchi topilmadi'), { status: 404 });
    });
    return res.json({ success: true });
  } catch (error) { return driverError(error, res, next); }
}

export async function getActiveRoute(req, res) {
  const driver = await getDriver(req);
  if (!driver) return res.status(404).json({ success: false, message: 'Haydovchi topilmadi' });
  if (!driver.isActive || !driver.activeRoute) return res.json({ success: true, activeRoute: null });
  res.json({ success: true, activeRoute: { route: driver.activeRoute, direction: driver.direction, fromStopIndex: driver.fromStopIndex, toStopIndex: driver.toStopIndex, pickupAlongRoute: driver.pickupAlongRoute } });
}

export async function updateLocation(req, res) {
  const parsed = locationSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'GPS ma\'lumotlari noto\'g\'ri' });
  const driver = await getDriver(req);
  if (!driver) return res.status(404).json({ success: false, message: 'Haydovchi topilmadi' });
  if (parsed.data.accuracy > env.gpsMaxAccuracyMeters) return res.status(422).json({ success: false, message: 'GPS aniqligi yetarli emas' });
  const timestamp = parsed.data.timestamp ? new Date(parsed.data.timestamp) : new Date();
  if (Number.isNaN(timestamp.getTime())) return res.status(400).json({ success: false, message: 'GPS vaqti noto\'g\'ri' });
  const location = { latitude: parsed.data.latitude, longitude: parsed.data.longitude, accuracy: parsed.data.accuracy, timestamp };
  driver.currentLocation = location;
  driver.lastLocationUpdate = timestamp;
  await driver.save();
  await DriverLocation.create({ driverId: driver._id, ...location });
  res.json({ success: true });
}
