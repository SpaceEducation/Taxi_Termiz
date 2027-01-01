import mongoose from 'mongoose';
import Driver from '../models/Driver.js';
import User from '../models/User.js';
import Route from '../models/Route.js';
import Order from '../models/Order.js';
import DriverLocation from '../models/DriverLocation.js';
import { env } from '../config/env.js';
import { locationSchema, startRouteSchema } from '../utils/validators.js';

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

export async function startRoute(req, res) {
  const parsed = startRouteSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Ma\'lumotlar noto\'g\'ri', details: parsed.error.flatten() });
  const driver = await getDriver(req);
  if (!driver) return res.status(404).json({ success: false, message: 'Haydovchi topilmadi' });
  const route = await Route.findById(parsed.data.routeId);
  if (!route || !route.isActive) return res.status(404).json({ success: false, message: 'Yo\'nalish topilmadi' });
  if (parsed.data.fromStopIndex === parsed.data.toStopIndex) return res.status(400).json({ success: false, message: 'Boshlang\'ich va yakuniy nuqtalar bir xil' });

  const direction = parsed.data.fromStopIndex < parsed.data.toStopIndex ? 'forward' : 'reverse';
  driver.activeRoute = route._id;
  driver.direction = direction;
  driver.fromStopIndex = parsed.data.fromStopIndex;
  driver.toStopIndex = parsed.data.toStopIndex;
  driver.pickupAlongRoute = parsed.data.pickupAlongRoute;
  driver.isActive = true;
  if (parsed.data.seats !== undefined) {
    driver.totalSeats = parsed.data.seats;
    driver.availableSeats = parsed.data.seats;
  }
  await driver.save();
  res.json({ success: true, activeRoute: { route, fromStopIndex: parsed.data.fromStopIndex, toStopIndex: parsed.data.toStopIndex, direction } });
}

export async function endRoute(req, res) {
  const driver = await getDriver(req);
  if (!driver) return res.status(404).json({ success: false, message: 'Haydovchi topilmadi' });
  driver.isActive = false;
  driver.activeRoute = undefined;
  driver.direction = undefined;
  driver.fromStopIndex = undefined;
  driver.toStopIndex = undefined;
  await driver.save();
  res.json({ success: true });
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
