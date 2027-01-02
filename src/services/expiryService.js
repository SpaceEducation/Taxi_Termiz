import { randomUUID } from 'node:crypto';
import Order from '../models/Order.js';
import Passenger from '../models/Passenger.js';
import Driver from '../models/Driver.js';
import Route from '../models/Route.js';
import User from '../models/User.js';
import NotificationOutbox from '../models/NotificationOutbox.js';
import { expireSelectedOrder, getExpiringOrders } from './bookingService.js';
import { sendMessage } from '../bots/botManager.js';

const EXPIRY_BATCH = 50;
const NOTIFICATION_BATCH = 20;
const LEASE_MS = 120_000;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 3_600_000;

const plain = (value, max = 120) => String(value || '—').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, max);
function phone(value) {
  const raw = String(value || '').trim();
  if (!/^\+?[\d ()-]+$/.test(raw)) return '—';
  const normalized = raw.replace(/[ ()-]/g, '');
  return /^\+?\d{9,15}$/.test(normalized) ? normalized : '—';
}
const inline = (rows) => ({ reply_markup: { inline_keyboard: rows } });
const button = (text, action, orderId) => ({ text, callback_data: `o:${action}:${orderId}` });

async function prepareNotification(event, deps) {
  const { orders, passengers, drivers, routes, users, now } = deps;
  const order = await orders.findById(event.orderId);
  if (!order) return null;
  const type = event.type || 'expired';
  const recipient = type === 'expired' ? 'passenger' : event.recipient;
  const valid = (type === 'offer' && recipient === 'driver') ||
    (type === 'rejected' && recipient === 'passenger') ||
    (['accepted', 'cancelled', 'completed'].includes(type) && ['passenger', 'driver'].includes(recipient)) || type === 'expired';
  if (!valid) throw new Error('Invalid notification');
  const filter = { _id: event.orderId };
  if (type !== 'expired') {
    filter.botManaged = true;
    filter.passengerId = order.passengerId;
    if (type === 'offer') Object.assign(filter, { status: 'pending', driverId: event.driverId, offerExpiresAt: { $eq: event.offerExpiresAt, $gt: now() } });
    if (type === 'accepted') Object.assign(filter, { status: 'accepted', driverId: event.driverId });
    if (type === 'rejected') Object.assign(filter, { status: 'pending', driverId: null, excludedDriverIds: event.excludedDriverIds });
    if (type === 'cancelled') Object.assign(filter, { status: 'cancelled', driverId: event.driverId || null });
    if (type === 'completed') Object.assign(filter, { status: 'completed', driverId: event.driverId });
  } else Object.assign(filter, { status: 'pending', driverId: null });

  if (!await orders.findOne(filter)) return null;
  const passenger = await passengers.findById(order.passengerId);
  const driver = event.driverId && type !== 'expired' ? await drivers.findById(event.driverId) : null;
  const pUser = passenger && await users.findById(passenger.userId);
  const dUser = driver && await users.findById(driver.userId);
  const user = recipient === 'passenger' ? pUser : dUser;
  if (!user?.telegramId || !/^[1-9]\d*$/.test(String(user.telegramId)) || (type !== 'expired' && user.role !== recipient)) throw new Error('Recipient unavailable');
  const choose = inline([[button('🚕 Haydovchi tanlash', 'choose', event.orderId)], [button('🚫 Buyurtmani bekor qilish', 'cancel', event.orderId)]]);
  let text; let extra = {};
  if (type === 'expired') {
    text = 'Haydovchining javob muddati tugadi. Boshqa haydovchini tanlang.';
    extra = inline([[button('🚕 Haydovchi tanlash', 'choose', event.orderId)]]);
  } else if (type === 'offer') {
    if (!pUser || pUser.role !== 'passenger') throw new Error('Passenger unavailable');
    const route = await routes.findById(order.routeId);
    if (!route) throw new Error('Route unavailable');
    const fare = Number.isSafeInteger(order.quotedFare) && order.quotedFare >= 0 ? `\nNarx: ${order.quotedFare.toLocaleString('en-US')} so‘m` : '';
    const title = route.kind === 'point_to_point' ? 'Aniq yo‘nalish' : plain(route.name, 60);
    text = `🟢 YANGI BUYURTMA\n━━━━━━━━━━━━━━\n📍 ${title}: ${plain(route.orderedStops?.[order.fromStop]?.name, 60)} → ${plain(route.orderedStops?.[order.toStop]?.name, 60)}\n💺 O‘rin: ${order.seats}${fare ? `\n💰 ${fare.trim()}` : ''}\n👤 Yo‘lovchi: qabul qilingach ko‘rsatiladi\n📞 Telefon: 🔒 qabul qilgandan keyin ochiladi\n⏳ 2 daqiqa ichida javob bering`;
    extra = inline([[button('✅ Qabul qilish', 'accept', event.orderId), button('❌ Rad etish', 'reject', event.orderId)]]);
  } else if (type === 'accepted') {
    if (!pUser || pUser.role !== 'passenger' || !dUser || dUser.role !== 'driver') throw new Error('Booking party unavailable');
    text = recipient === 'passenger'
      ? `✅ HAYDOVCHI SIZNI QABUL QILDI!\nSafaringiz bexatar o‘tsin. Haydovchi bilan telefon orqali bog‘laning:\n\n👤 Haydovchi: ${plain(dUser.fullName)}\n📞 Telefon: ${phone(dUser.phone)}\n🚘 Avtomobil: ${plain(driver.carModel, 80)} ${plain(driver.carNumber, 30)}`
      : `✅ BUYURTMA QABUL QILINDI\nYo‘lovchi bilan bog‘lanish uchun raqam:\n\n👤 Yo‘lovchi: ${plain(pUser.fullName)}\n📞 Telefon: ${phone(pUser.phone)}`;
    extra = inline([[button('📞 Aloqa ma’lumotlari', 'contact', event.orderId)], [button('🚫 Buyurtmani bekor qilish', 'cancel', event.orderId)]]);
  } else if (type === 'rejected') {
    text = 'Haydovchi rad etdi. Boshqa haydovchini tanlang.';
    extra = choose;
  } else if (type === 'completed') text = 'Safar yakunlandi.';
  else text = 'Buyurtma bekor qilindi.';
  // This check is intentionally last: only the current assigned parties may receive details.
  if (!await orders.findOne(filter)) return null;
  return { bot: recipient === 'driver' ? 'taxi' : 'client', chat: user.telegramId, text, extra };
}

// Overrides make failure and concurrency paths testable without Telegram or MongoDB.
export function createExpiryRunner(deps = {}) {
  const { getExpiring = getExpiringOrders, expire = expireSelectedOrder,
    outbox = NotificationOutbox, orders = Order, passengers = Passenger,
    drivers = Driver, routes = Route, users = User, send = sendMessage, now = () => new Date(), token = randomUUID } = deps;

  return async function runExpiry() {
    const result = { scanned: 0, expired: 0, expiryErrors: 0, claimed: 0, delivered: 0, suppressed: 0, notificationErrors: 0, lostLeases: 0 };
    const candidates = await getExpiring({ limit: EXPIRY_BATCH });
    result.scanned = candidates.length;
    for (const candidate of candidates) {
      try {
        if (await expire({ orderId: candidate._id })) result.expired++;
      } catch (error) {
        result.expiryErrors++;
        console.error('[EXPIRY_ERROR]');
      }
    }

    for (let i = 0; i < NOTIFICATION_BATCH; i++) {
      const currentTime = now();
      const leaseToken = token();
      const event = await outbox.findOneAndUpdate({ $or: [
        { status: 'pending', nextAttemptAt: { $lte: currentTime } },
        { status: 'processing', leaseUntil: { $lte: currentTime } }
      ] }, { $set: { status: 'processing', leaseToken, leaseUntil: new Date(currentTime.getTime() + LEASE_MS) },
        $inc: { attempts: 1 } }, { new: true, sort: { nextAttemptAt: 1, _id: 1 }, writeConcern: { w: 'majority' } });
      if (!event) break;
      result.claimed++;
      const owned = { _id: event._id, status: 'processing', leaseToken };
      try {
        const message = await prepareNotification(event, { orders, passengers, drivers, routes, users, now });
        if (!message) {
          const updated = await outbox.updateOne(owned, { $set: { status: 'suppressed' }, $unset: { leaseToken: 1, leaseUntil: 1, lastError: 1 } }, { writeConcern: { w: 'majority' } });
          if (updated.modifiedCount) result.suppressed++; else result.lostLeases++;
          continue;
        }
        const leaseTime = now();
        const renewed = await outbox.updateOne({ ...owned, leaseUntil: { $gt: leaseTime } },
          { $set: { leaseUntil: new Date(leaseTime.getTime() + LEASE_MS) } }, { writeConcern: { w: 'majority' } });
        if (!renewed.matchedCount && !renewed.modifiedCount) { result.lostLeases++; continue; }
        await send(message.bot, message.chat, message.text, message.extra);
        const updated = await outbox.updateOne(owned, { $set: { status: 'delivered', deliveredAt: now() }, $unset: { leaseToken: 1, leaseUntil: 1, lastError: 1 } }, { writeConcern: { w: 'majority' } });
        if (updated.modifiedCount) result.delivered++; else result.lostLeases++;
      } catch (error) {
        result.notificationErrors++;
        console.error('[EXPIRY_NOTIFICATION_ERROR]');
        const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(Math.max(event.attempts - 1, 0), 6));
        const updated = await outbox.updateOne(owned, { $set: { status: 'pending', nextAttemptAt: new Date(now().getTime() + delay), lastError: 'delivery_failed' },
          $unset: { leaseToken: 1, leaseUntil: 1 } }, { writeConcern: { w: 'majority' } });
        if (!updated.modifiedCount) result.lostLeases++;
      }
    }
    return result;
  };
}

const run = createExpiryRunner();
export async function runExpiry() {
  await NotificationOutbox.init();
  return run();
}