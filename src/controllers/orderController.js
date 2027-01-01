import User from '../models/User.js';
import Passenger from '../models/Passenger.js';
import Driver from '../models/Driver.js';
import Order from '../models/Order.js';
import { orderSchema } from '../utils/validators.js';
import { isOrderOnDriverSegment } from '../services/matchingService.js';
import { createPendingOrder, acceptSelectedOrder, cancelBooking } from '../services/bookingService.js';

async function getPassenger(req) {
  const user = await User.findOne({ telegramId: req.telegramUser.telegramId, role: 'passenger' });
  return user ? Passenger.findOne({ userId: user._id }) : null;
}

async function getDriver(req) {
  const user = await User.findOne({ telegramId: req.telegramUser.telegramId, role: 'driver' });
  return user ? Driver.findOne({ userId: user._id }) : null;
}

export async function createOrder(req, res, next) {
  try {
    const parsed = orderSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, message: 'Buyurtma ma\'lumotlari noto\'g\'ri', details: parsed.error.flatten() });
    const passenger = await getPassenger(req);
    if (!passenger) return res.status(404).json({ success: false, message: 'Yo\'lovchi topilmadi' });
    const order = await createPendingOrder({ passengerId: passenger._id, ...parsed.data, botManaged: false });
    res.status(201).json({ success: true, order });
  } catch (error) { next(error); }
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
    $or: [
      { driverId: driver._id, offerExpiresAt: { $gt: new Date() } },
      { botManaged: { $ne: true }, driverId: driver._id, offerExpiresAt: null },
      { botManaged: { $ne: true }, driverId: null, offerExpiresAt: null, excludedDriverIds: { $ne: driver._id } }
    ]
  }).sort({ createdAt: -1 }).populate('passengerId');
  const matched = pending.filter((order) => order.fromStop !== order.toStop && driver.availableSeats >= order.seats &&
    isOrderOnDriverSegment({ driver, routeId: order.routeId, direction: order.fromStop < order.toStop ? 'forward' : 'reverse', fromStop: order.fromStop, toStop: order.toStop }));
  res.json({ success: true, orders: matched });
}

export async function acceptOrder(req, res, next) {
  try {
    const driver = await getDriver(req);
    if (!driver || !driver.isActive) return res.status(404).json({ success: false, message: 'Faol haydovchi topilmadi' });
    const order = await acceptSelectedOrder({ orderId: req.params.id, driverId: driver._id, allowLegacy: true });
    res.json({ success: true, order });
  } catch (error) { next(error); }
}

export async function cancelOrder(req, res, next) {
  try {
    const actor = req.requestedRole === 'passenger' ? await getPassenger(req) : await getDriver(req);
    if (!actor) return res.status(403).json({ success: false, message: 'Ruxsat yo\'q' });
    const order = await cancelBooking({ orderId: req.params.id, actorRole: req.requestedRole, actorId: actor._id });
    res.json({ success: true, order });
  } catch (error) { next(error); }
}
