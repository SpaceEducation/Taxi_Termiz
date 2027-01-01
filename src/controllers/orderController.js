import mongoose from 'mongoose';
import User from '../models/User.js';
import Passenger from '../models/Passenger.js';
import Driver from '../models/Driver.js';
import Route from '../models/Route.js';
import Order from '../models/Order.js';
import { orderSchema } from '../utils/validators.js';
import { isOrderOnDriverSegment } from '../services/matchingService.js';

async function getPassenger(req) {
  const user = await User.findOne({ telegramId: req.telegramUser.telegramId, role: 'passenger' });
  return user ? Passenger.findOne({ userId: user._id }) : null;
}

async function getDriver(req) {
  const user = await User.findOne({ telegramId: req.telegramUser.telegramId, role: 'driver' });
  return user ? Driver.findOne({ userId: user._id }) : null;
}

export async function createOrder(req, res) {
  const parsed = orderSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Buyurtma ma\'lumotlari noto\'g\'ri', details: parsed.error.flatten() });
  const passenger = await getPassenger(req);
  if (!passenger) return res.status(404).json({ success: false, message: 'Yo\'lovchi topilmadi' });
  const route = await Route.findById(parsed.data.routeId);
  if (!route || !route.isActive) return res.status(404).json({ success: false, message: 'Yo\'nalish topilmadi' });
  const { fromStop, toStop } = parsed.data;
  if (fromStop >= route.orderedStops.length || toStop >= route.orderedStops.length) return res.status(400).json({ success: false, message: 'Nuqtalar noto\'g\'ri' });
  const direction = fromStop < toStop ? 'forward' : 'reverse';
  let selectedDriverId;
  if (parsed.data.driverId) {
    if (!mongoose.isValidObjectId(parsed.data.driverId)) return res.status(400).json({ success: false, message: 'Haydovchi identifikatori noto‘g‘ri' });
    const selectedDriver = await Driver.findById(parsed.data.driverId);
    if (!selectedDriver?.isActive || String(selectedDriver.activeRoute) !== String(route._id) || selectedDriver.direction !== direction || selectedDriver.availableSeats < parsed.data.seats) {
      return res.status(409).json({ success: false, message: 'Tanlangan haydovchi ushbu yo‘nalishga mos emas yoki bo‘sh o‘rin yetarli emas' });
    }
    if (!isOrderOnDriverSegment({ driver: selectedDriver, routeId: route._id, direction, fromStop, toStop })) {
      return res.status(409).json({ success: false, message: 'Buyurtma haydovchi segmentiga mos emas' });
    }
    selectedDriverId = selectedDriver._id;
  }
  const order = await Order.create({ passengerId: passenger._id, driverId: selectedDriverId, routeId: route._id, fromStop, toStop, seats: parsed.data.seats, status: 'pending' });
  res.status(201).json({ success: true, order });
}

export async function getMyOrders(req, res) {
  const role = req.requestedRole;
  if (role === 'passenger') {
    const passenger = await getPassenger(req);
    if (!passenger) return res.status(404).json({ success: false, message: 'Yo\'lovchi topilmadi' });
    const orders = await Order.find({ passengerId: passenger._id }).sort({ createdAt: -1 }).populate({ path: 'driverId', populate: { path: 'userId' } }).populate('routeId');
    return res.json({ success: true, orders });
  }
  const driver = await getDriver(req);
  if (!driver) return res.status(404).json({ success: false, message: 'Haydovchi topilmadi' });
  const pending = await Order.find({
    status: 'pending',
    routeId: driver.activeRoute,
    $or: [{ driverId: null }, { driverId: { $exists: false } }, { driverId: driver._id }]
  }).sort({ createdAt: -1 }).populate('passengerId');
  const direction = driver.direction;
  const matched = pending.filter((order) => isOrderOnDriverSegment({ driver, routeId: order.routeId, direction, fromStop: order.fromStop, toStop: order.toStop }));
  res.json({ success: true, orders: matched });
}

export async function acceptOrder(req, res) {
  const driver = await getDriver(req);
  if (!driver || !driver.isActive) return res.status(404).json({ success: false, message: 'Faol haydovchi topilmadi' });
  const orderId = req.params.id;
  if (!mongoose.isValidObjectId(orderId)) return res.status(400).json({ success: false, message: 'Buyurtma identifikatori noto\'g\'ri' });

  const session = await mongoose.startSession();
  try {
    let accepted;
    await session.withTransaction(async () => {
      const order = await Order.findOne({ _id: orderId, status: 'pending' }).session(session);
      if (!order) throw Object.assign(new Error('Buyurtma mavjud emas yoki statusi o\'zgargan'), { status: 409 });
      const direction = order.fromStop < order.toStop ? 'forward' : 'reverse';
      const freshDriver = await Driver.findOne({ _id: driver._id, availableSeats: { $gte: order.seats }, isActive: true }).session(session);
      if (!freshDriver) throw Object.assign(new Error('Bo\'sh o\'rin yetarli emas'), { status: 409 });
      if (!isOrderOnDriverSegment({ driver: freshDriver, routeId: order.routeId, direction, fromStop: order.fromStop, toStop: order.toStop })) {
        throw Object.assign(new Error('Buyurtma haydovchi yo\'nalishiga mos emas'), { status: 409 });
      }
      const updated = await Driver.updateOne({ _id: freshDriver._id, availableSeats: { $gte: order.seats } }, { $inc: { availableSeats: -order.seats } }, { session });
      if (updated.modifiedCount !== 1) throw Object.assign(new Error('O\'rindiqlar o\'zgartirilmadi'), { status: 409 });
      order.driverId = freshDriver._id;
      order.status = 'accepted';
      await order.save({ session });
      accepted = order;
    });
    res.json({ success: true, order: accepted });
  } finally {
    await session.endSession();
  }
}

export async function cancelOrder(req, res) {
  const orderId = req.params.id;
  if (!mongoose.isValidObjectId(orderId)) return res.status(400).json({ success: false, message: 'Buyurtma identifikatori noto\'g\'ri' });
  const order = await Order.findById(orderId);
  if (!order) return res.status(404).json({ success: false, message: 'Buyurtma topilmadi' });
  if (req.requestedRole === 'passenger') {
    const passenger = await getPassenger(req);
    if (!passenger || String(order.passengerId) !== String(passenger._id)) return res.status(403).json({ success: false, message: 'Ruxsat yo\'q' });
  } else {
    const driver = await getDriver(req);
    if (!driver || (order.driverId && String(order.driverId) !== String(driver._id))) return res.status(403).json({ success: false, message: 'Ruxsat yo\'q' });
  }
  if (!['pending', 'accepted'].includes(order.status)) return res.status(409).json({ success: false, message: 'Bu buyurtma bekor qilinmaydi' });
  if (order.status === 'accepted' && order.driverId) {
    await Driver.updateOne({ _id: order.driverId }, { $inc: { availableSeats: order.seats } });
  }
  order.status = 'cancelled';
  await order.save();
  res.json({ success: true, order });
}
