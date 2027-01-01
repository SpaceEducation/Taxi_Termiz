import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import User from '../models/User.js';
import Driver from '../models/Driver.js';
import Passenger from '../models/Passenger.js';
import Route from '../models/Route.js';
import Order from '../models/Order.js';
import NotificationOutbox from '../models/NotificationOutbox.js';
import * as booking from '../services/bookingService.js';
import { handleRegistration } from './registration.js';
import { sendMessage, answerCallbackQuery, editMessageReplyMarkup } from './botManager.js';

const nonce = () => randomBytes(6).toString('hex');
const botFor = (role) => role === 'driver' ? 'taxi' : 'client';
const label = (value) => String(value || '—').replace(/[\r\n]/g, ' ').slice(0, 60);
const plain = (value) => String(value || '—').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ');
const phone = (value) => {
  const raw = String(value || '').trim();
  if (!/^\+?[\d ()-]+$/.test(raw)) return '—';
  const normalized = raw.replace(/[ ()-]/g, '');
  return /^\+?\d{9,15}$/.test(normalized) ? normalized : '—';
};
const inline = (rows) => ({ reply_markup: { inline_keyboard: rows } });
const button = (text, data) => ({ text: label(text), callback_data: data });
const menu = (role) => ({ reply_markup: { resize_keyboard: true, keyboard: role === 'driver'
  ? [[{ text: 'Ishni boshlash' }, { text: 'Ishni to‘xtatish' }], [{ text: 'Faol buyurtmalar' }, { text: 'Buyurtmalar tarixi' }], [{ text: 'Yo‘nalishim' }, { text: 'Avtomobilim' }], [{ text: 'Profilim' }, { text: 'Yordam' }]]
  : [[{ text: 'Taksi chaqirish' }, { text: 'Buyurtmalarim' }], [{ text: 'Profilim' }, { text: 'Yordam' }]] } });
const isId = (id) => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id);

// Telegram delivery is best effort: an already committed booking must not be repeated
// merely because Telegram was unavailable. History is the recovery path.
async function deliver(bot, chat, text, extra) {
  try { await sendMessage(bot, chat, text, extra); }
  catch (error) { console.error('[BOT_DELIVERY_ERROR]', { bot, error: error.name }); }
}

async function profileFor(user, role) {
  if (!user || user.role !== role || !user.fullName || !user.phone || !user.registration?.completed || user.registration.step !== 'complete') return null;
  const profile = await (role === 'driver' ? Driver : Passenger).findOne({ userId: user._id });
  if (!profile || (role === 'driver' && (!profile.carModel || !profile.carNumber))) return null;
  return profile;
}

async function setState(user, state, expected) {
  const filter = { _id: user._id, ...(expected ? { 'botState.step': expected.step, 'botState.nonce': expected.nonce } : { 'botState.step': { $ne: 'creating' } }) };
  return User.findOneAndUpdate(filter, { $set: { botState: { ...state, nonce: nonce(), updatedAt: new Date() } } }, { new: true, runValidators: true });
}

async function clearState(user, expected) {
  return User.findOneAndUpdate({ _id: user._id, 'botState.step': expected.step, 'botState.nonce': expected.nonce }, { $unset: { botState: 1 } }, { new: true });
}

async function renderState(user, role, profile, requestedPage = 0) {
  const state = user.botState;
  if (!state?.step) return deliver(botFor(role), user.telegramId, 'Bosh menyu.', menu(role));
  if (state.step === 'creating') return deliver(botFor(role), user.telegramId, 'So‘rov tekshirilmoqda. Agar uzoq davom etsa, yordam xizmatiga murojaat qiling.', menu(role));
  if (state.step === 'offered') return deliver(botFor(role), user.telegramId, 'Buyurtma yuborilgan. Holatini Buyurtmalarim orqali ko‘ring.', menu(role));
  const prefix = `b:${state.nonce}:`;
  const rows = [];
  let title;
  if (state.step === 'route') {
    title = 'Yo‘nalishni tanlang:';
    const routes = await Route.find({ isActive: true }).sort({ name: 1 }).limit(50);
    for (const route of routes) rows.push([button(route.name, `${prefix}route:${route._id}`)]);
  } else {
    const route = await Route.findOne({ _id: state.routeId, isActive: true });
    if (!route || !Array.isArray(route.orderedStops)) return deliver(botFor(role), user.telegramId, 'Yo‘nalish endi mavjud emas. Bekor qilib qaytadan boshlang.', inline([[button('Bekor qilish', `${prefix}cancel`)]]));
    if (state.step === 'from' || state.step === 'to') {
      title = state.step === 'from' ? 'Qayerdan?' : 'Qayerga?';
      route.orderedStops.slice(0, 96).forEach((stop, index) => {
        if (state.step !== 'to' || index !== state.fromStop) rows.push([button(stop.name, `${prefix}${state.step}:${index}`)]);
      });
    } else if (state.step === 'seats') {
      if (role === 'passenger' && state.seats) {
        title = `Safarni tasdiqlang:\nYo‘nalish: ${label(route.name)}\n${label(route.orderedStops[state.fromStop]?.name)} → ${label(route.orderedStops[state.toStop]?.name)}\nO‘rin: ${state.seats}`;
        rows.push([button('Tasdiqlash', `${prefix}confirm`)]);
      } else {
        title = role === 'driver' ? 'Avtomobil sig‘imini tanlang:' : 'Nechta o‘rin kerak?';
        for (let i = 1; i <= 12; i += 3) rows.push([i, i + 1, i + 2].map((n) => button(String(n), `${prefix}seats:${n}`)));
      }
    } else if (state.step === 'drivers' && role === 'passenger') {
      title = 'Haydovchini tanlang:';
      let existing;
      if (state.orderId) {
        existing = await Order.findOne({ _id: state.orderId, passengerId: profile._id, status: 'pending', driverId: null });
        if (!existing) return deliver('client', user.telegramId, 'Buyurtma holati o‘zgargan. Buyurtmalarimni tekshiring.', menu(role));
      }
      let drivers;
      try {
        drivers = await booking.listMatchingDrivers({ routeId: state.routeId, fromStop: state.fromStop, toStop: state.toStop, seats: state.seats, excludedDriverIds: existing?.excludedDriverIds || [] });
      } catch (error) {
        if (!error.status || error.status >= 500) throw error;
        return deliver('client', user.telegramId, 'Safar endi mavjud emas. Bekor qilib qaytadan boshlang.', inline([[button('Bekor qilish', `${prefix}cancel`)]]));
      }
      // Paginate to keep the detailed message below Telegram's size limit.
      const page = Math.min(requestedPage, Math.max(0, Math.ceil(drivers.length / 8) - 1));
      for (const [index, driver] of drivers.slice(page * 8, page * 8 + 8).entries()) {
        const owner = await User.findById(driver.userId);
        const number = page * 8 + index + 1;
        title += `\n\n${number}. ${plain(owner?.fullName).slice(0, 120)}\nAvtomobil: ${plain(driver.carModel).slice(0, 80)}\nDavlat raqami: ${plain(driver.carNumber).slice(0, 30)}\nYo‘nalish: ${label(route.name)}: ${label(route.orderedStops[driver.fromStopIndex]?.name)} → ${label(route.orderedStops[driver.toStopIndex]?.name)}\nBo‘sh o‘rin: ${driver.availableSeats}`;
        rows.push([button(`${number}-haydovchini tanlash`, `${prefix}pick:${driver._id}`)]);
      }
      if (drivers.length > 8) {
        title += `\n\nSahifa: ${page + 1}/${Math.ceil(drivers.length / 8)}`;
        const navigation = [];
        if (page > 0) navigation.push(button('⬅️ Oldingi', `${prefix}page:${page - 1}`));
        if ((page + 1) * 8 < drivers.length) navigation.push(button('Keyingi ➡️', `${prefix}page:${page + 1}`));
        rows.push(navigation);
      }
      if (!drivers.length) {
        title = 'Hozir mos haydovchi yo‘q. Keyinroq qayta urinib ko‘ring.';
        rows.push([button('Qayta qidirish', `${prefix}refresh`)]);
      }
    }
  }
  if (state.step !== 'route' && !state.orderId) rows.push([button('⬅️ Orqaga', `${prefix}back`)]);
  if (state.orderId) rows.push([button('Buyurtmani bekor qilish', `o:cancel:${state.orderId}`)]);
  rows.push([button(state.orderId ? 'Tanlashni bekor qilish' : 'Bekor qilish', `${prefix}cancel`)]);
  await deliver(botFor(role), user.telegramId, title || 'Tanlang:', inline(rows));
}

async function orderSummary(order) {
  const route = await Route.findById(order.routeId);
  return `${label(route?.name)}: ${label(route?.orderedStops?.[order.fromStop]?.name)} → ${label(route?.orderedStops?.[order.toStop]?.name)}\nO‘rin: ${order.seats}\nHolat: ${order.status}`;
}

async function passengerDetails(order) {
  const passenger = await Passenger.findById(order.passengerId);
  const user = passenger && await User.findById(passenger.userId);
  return `Yo‘lovchi: ${plain(user?.fullName)}\nTelefon: ${phone(user?.phone)}`;
}

async function history(user, role, profile, activeOnly = false) {
  const filter = role === 'driver' ? { driverId: profile._id } : { passengerId: profile._id };
  if (activeOnly) filter.$or = [
    { status: 'pending', offerExpiresAt: { $gt: new Date() } },
    { status: { $in: ['accepted', 'in_progress'] } }
  ];
  const orders = await Order.find(filter).sort({ createdAt: -1 }).limit(10);
  if (!orders.length) return deliver(botFor(role), user.telegramId, activeOnly ? 'Faol buyurtmalar yo‘q.' : 'Buyurtmalar yo‘q.', menu(role));
  await deliver(botFor(role), user.telegramId, activeOnly ? 'So‘nggi 10 ta faol buyurtma:' : 'So‘nggi 10 ta buyurtma:', menu(role));
  for (const order of orders) {
    const rows = [];
    if (role === 'driver' && order.status === 'pending' && order.offerExpiresAt > new Date()) rows.push([button('Qabul qilish', `o:accept:${order._id}`), button('Rad etish', `o:reject:${order._id}`)]);
    if (role === 'driver' && ['accepted', 'in_progress'].includes(order.status)) rows.push([button('Safarni yakunlash', `o:complete:${order._id}`)]);
    if (role === 'passenger' && order.status === 'pending' && !order.driverId) rows.push([button('Haydovchi tanlash', `o:choose:${order._id}`)]);
    if (['pending', 'accepted'].includes(order.status)) rows.push([button('Buyurtmani bekor qilish', `o:cancel:${order._id}`)]);
    if (order.status === 'accepted') rows.push([button('Aloqa ma’lumotlari', `o:contact:${order._id}`)]);
    const details = role === 'driver' && order.status === 'pending' && order.offerExpiresAt > new Date() ? `\n${await passengerDetails(order)}` : '';
    await deliver(botFor(role), user.telegramId, `${await orderSummary(order)}${details}`, rows.length ? inline(rows) : {});
  }
}

async function startRouteConfiguration(user, profile) {
  const updated = await setState(user, { step: 'route' });
  if (!updated) {
    await deliver('taxi', user.telegramId, 'Avvalgi so‘rov natijasi noma’lum. Yordam xizmatiga murojaat qiling.', menu('driver'));
    return false;
  }
  await deliver('taxi', user.telegramId, 'Yo‘nalish va sig‘imni tanlash yakunida faoliyat boshlanadi. Qabul qilingan yoki davom etayotgan buyurtmalar bo‘lsa, sozlash saqlanmaydi.');
  await renderState(updated, 'driver', profile);
  return true;
}

async function showDriverRoute(user, profile) {
  const route = profile.activeRoute && await Route.findById(profile.activeRoute);
  const routeText = route
    ? `${label(route.name)}: ${label(route.orderedStops?.[profile.fromStopIndex]?.name)} → ${label(route.orderedStops?.[profile.toStopIndex]?.name)}${route.isActive ? '' : '\nYo‘nalish hozir mavjud emas.'}`
    : 'Yo‘nalish sozlanmagan yoki mavjud emas.';
  await deliver('taxi', user.telegramId, `Yo‘nalishim: ${routeText}\nFaoliyat: ${profile.isActive ? 'faol' : 'to‘xtatilgan'}`, inline([[button('Yo‘nalishni o‘zgartirish', 'm:route')]]));
}

async function showDriverCar(user, profile) {
  await deliver('taxi', user.telegramId, `Avtomobil: ${label(profile.carModel)} ${label(profile.carNumber)}\nSig‘im: ${profile.totalSeats ?? '—'}\nBo‘sh o‘rin: ${profile.availableSeats ?? '—'}\nSig‘imni o‘zgartirish uchun yo‘nalishni qayta sozlang.`, inline([[button('Sig‘imni o‘zgartirish', 'm:route')]]));
}

async function offerNotification(order) {
  const current = await Order.findOne({ _id: order._id, passengerId: order.passengerId, driverId: order.driverId, status: 'pending', offerExpiresAt: { $gt: new Date() } });
  if (!current) return;
  const driver = await Driver.findById(order.driverId);
  const owner = driver && await User.findById(driver.userId);
  if (!owner) return;
  const text = `Yangi buyurtma (2 daqiqa ichida javob bering):\n${await orderSummary(order)}\n${await passengerDetails(order)}`;
  await deliver('taxi', owner.telegramId, text, inline([[button('Qabul qilish', `o:accept:${order._id}`), button('Rad etish', `o:reject:${order._id}`)]]));
}

async function notifyParties(order, kind) {
  const [passenger, driver] = await Promise.all([Passenger.findById(order.passengerId), order.driverId ? Driver.findById(order.driverId) : null]);
  const [pUser, dUser] = await Promise.all([passenger ? User.findById(passenger.userId) : null, driver ? User.findById(driver.userId) : null]);
  if (kind === 'accepted') {
    // Only the two authenticated parties to this accepted order receive contact details.
    if (pUser && dUser) {
      await deliver('client', pUser.telegramId, `Buyurtmangiz tasdiqlandi! Safaringiz bexatar o‘tsin!\nHaydovchi: ${plain(dUser.fullName)}\nTelefon: ${phone(dUser.phone)}\nAvtomobil: ${plain(driver.carModel)} ${plain(driver.carNumber)}`);
      await deliver('taxi', dUser.telegramId, `Buyurtma qabul qilindi.\nYo‘lovchi: ${plain(pUser.fullName)}\nTelefon: ${phone(pUser.phone)}`);
    }
  } else {
    if (pUser) await deliver('client', pUser.telegramId, kind === 'rejected' ? 'Haydovchi rad etdi. Boshqa haydovchini tanlang.' : 'Buyurtma bekor qilindi.', kind === 'rejected' ? inline([[button('Haydovchi tanlash', `o:choose:${order._id}`)], [button('Buyurtmani bekor qilish', `o:cancel:${order._id}`)]]) : menu('passenger'));
    if (dUser && kind === 'cancelled') await deliver('taxi', dUser.telegramId, 'Buyurtma bekor qilindi.');
  }
}

// Called only after expireSelectedOrder has committed. Re-read to avoid advertising
// a stale expiration after another offer or cancellation has already occurred.
export async function notifyOfferExpired(order) {
  if (!order?._id) return;
  const current = await Order.findOne({ _id: order._id, passengerId: order.passengerId, status: 'pending', driverId: null });
  if (!current) return;
  const passenger = await Passenger.findById(current.passengerId);
  const user = passenger && await User.findById(passenger.userId);
  if (user) await deliver('client', user.telegramId, 'Haydovchining javob muddati tugadi. Buyurtmalarim orqali boshqasini tanlang.');
}

// A snapshot transaction serializes configuration with bookingService's driver
// seat updates. Never reset capacity while an accepted/in-progress order exists.
const claimFilter = (user, state) => ({ _id: user._id, 'botState.step': 'creating',
  'botState.nonce': state.nonce, 'botState.routeId': state.routeId,
  'botState.fromStop': state.fromStop, 'botState.toStop': state.toStop, 'botState.seats': state.seats });
const transactionOptions = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } };

async function configureDriver(user, driverId, state) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const route = await Route.findOne({ _id: state.routeId, isActive: true }).session(session);
      if (!route || !Number.isInteger(state.fromStop) || !Number.isInteger(state.toStop) || state.fromStop === state.toStop || state.fromStop < 0 || state.toStop < 0 || state.fromStop >= route.orderedStops.length || state.toStop >= route.orderedStops.length || !Number.isInteger(state.seats) || state.seats < 1 || state.seats > 12) throw Object.assign(new Error('Invalid route'), { status: 409 });
      if (await Order.exists({ driverId, status: { $in: ['accepted', 'in_progress'] } }).session(session)) throw Object.assign(new Error('Active orders exist'), { status: 409 });
      const result = await Driver.updateOne({ _id: driverId }, { $set: { activeRoute: route._id, fromStopIndex: state.fromStop, toStopIndex: state.toStop, direction: state.fromStop < state.toStop ? 'forward' : 'reverse', totalSeats: state.seats, availableSeats: state.seats, pickupAlongRoute: true, isActive: true }, $inc: { __v: 1 } }, { session, runValidators: true });
      if (result.matchedCount !== 1) throw Object.assign(new Error('Driver not found'), { status: 404 });
      const claim = await User.findOneAndUpdate(claimFilter(user, state), { $unset: { botState: 1 } }, { new: true, session });
      if (!claim) throw Object.assign(new Error('Configuration claim changed'), { status: 409 });
    }, transactionOptions);
  } finally { await session.endSession(); }
}

// Resolving a claim never rewrites capacity. The driver version write fences a
// concurrent configuration or seat change; the user write fences this bot's
// original configuration. An already matching configuration is left untouched.
async function recoverDriverClaim(user, profile) {
  const state = user.botState;
  if (!state?.nonce || !state.routeId || !Number.isInteger(state.fromStop) || !Number.isInteger(state.toStop) ||
      !Number.isInteger(state.seats) || state.seats < 1 || state.seats > 12) {
    await deliver('taxi', user.telegramId, 'Avvalgi sozlash noma’lum. Yordam xizmatiga murojaat qiling.', menu('driver'));
    return;
  }
  let updated; let matches;
  try {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        updated = null;
        const driver = await Driver.findById(profile._id).session(session);
        if (!driver) throw new Error('Driver not found');
        matches = String(driver.activeRoute) === String(state.routeId) && driver.fromStopIndex === state.fromStop &&
          driver.toStopIndex === state.toStop && driver.direction === (state.fromStop < state.toStop ? 'forward' : 'reverse') &&
          driver.totalSeats === state.seats && driver.pickupAlongRoute && driver.isActive;
        const fence = await Driver.updateOne({ _id: profile._id }, { $inc: { __v: 1 } }, { session });
        if (fence.matchedCount !== 1) throw new Error('Driver changed');
        const update = matches ? { $unset: { botState: 1 } } : { $set: { botState: {
          step: 'seats', routeId: state.routeId, fromStop: state.fromStop, toStop: state.toStop,
          nonce: nonce(), updatedAt: new Date()
        } } };
        updated = await User.findOneAndUpdate(claimFilter(user, state), update, { new: true, runValidators: true, session });
        if (!updated) throw Object.assign(new Error('Configuration claim changed'), { status: 409 });
      }, transactionOptions);
    } finally { await session.endSession(); }
    if (matches) await deliver('taxi', user.telegramId, 'Yo‘nalish sozlamalari saqlangan.', menu('driver'));
    else {
      await deliver('taxi', user.telegramId, 'Sozlashni davom ettiring. Mavjud o‘rinlar o‘zgartirilmadi.');
      await renderState(updated, 'driver', profile);
    }
  } catch (error) {
    console.error('[BOT_RECOVERY_ERROR]', { error: error.name });
    await deliver('taxi', user.telegramId, 'Sozlash natijasi noma’lum. Qayta urinib ko‘ring yoki yordam xizmatiga murojaat qiling.', menu('driver'));
  }
}

// assignDriver has no session/claim parameter. Perform the equivalent guarded
// transition here, so the claim, offer, and outbox commit in one transaction.
async function assignClaim(user, state, passengerId) {
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      result = null;
      const claim = await User.updateOne({ ...claimFilter(user, state), 'botState.operation': 'assign',
        'botState.orderId': state.orderId, 'botState.selectedDriverId': state.selectedDriverId },
      { $inc: { __v: 1 } }, { session });
      if (claim.matchedCount !== 1) throw Object.assign(new Error('Assignment claim changed'), { status: 409 });
      const order = await Order.findOne({ _id: state.orderId, passengerId, routeId: state.routeId,
        fromStop: state.fromStop, toStop: state.toStop, seats: state.seats, status: 'pending',
        driverId: null, excludedDriverIds: { $ne: state.selectedDriverId } }).session(session);
      if (!order) throw Object.assign(new Error('Order changed'), { status: 409 });
      const route = await Route.findById(state.routeId).session(session);
      if (!route?.isActive || !Array.isArray(route.orderedStops) || !Number.isInteger(state.fromStop) ||
          !Number.isInteger(state.toStop) || state.fromStop < 0 || state.toStop < 0 ||
          state.fromStop >= route.orderedStops.length || state.toStop >= route.orderedStops.length ||
          state.fromStop === state.toStop || !Number.isInteger(state.seats) || state.seats < 1 || state.seats > 12) {
        throw Object.assign(new Error('Invalid trip'), { status: 409 });
      }
      const forward = state.fromStop < state.toStop; const last = route.orderedStops.length - 1;
      const driver = await Driver.findOne({ _id: state.selectedDriverId, isActive: true, activeRoute: route._id,
        direction: forward ? 'forward' : 'reverse', pickupAlongRoute: true,
        availableSeats: { $gte: state.seats, $lte: 12, $mod: [1, 0] },
        fromStopIndex: forward ? { $gte: 0, $lte: state.fromStop, $mod: [1, 0] } : { $gte: state.fromStop, $lte: last, $mod: [1, 0] },
        toStopIndex: forward ? { $gte: state.toStop, $lte: last, $mod: [1, 0] } : { $gte: 0, $lte: state.toStop, $mod: [1, 0] }
      }).session(session);
      if (!driver) throw Object.assign(new Error('Driver unavailable'), { status: 409 });
      result = await Order.findOneAndUpdate({ _id: state.orderId, passengerId, routeId: state.routeId,
        fromStop: state.fromStop, toStop: state.toStop, seats: state.seats, status: 'pending', driverId: null,
        excludedDriverIds: { $ne: state.selectedDriverId } },
      { $set: { driverId: state.selectedDriverId, offerExpiresAt: new Date(Date.now() + 120000) } }, { new: true, session });
      if (!result) throw Object.assign(new Error('Order changed'), { status: 409 });
      if (result.botManaged) await NotificationOutbox.create([{ _id: `${state.orderId}:offer:${state.selectedDriverId}:${result.offerExpiresAt.getTime()}`,
        orderId: state.orderId, driverId: state.selectedDriverId, offerExpiresAt: result.offerExpiresAt,
        type: 'offer', recipient: 'driver', status: 'pending' }], { session });
    }, transactionOptions);
    return result;
  } finally { await session.endSession(); }
}

function creationRequest(state, passengerId, userId) {
  return { orderId: state.orderId, passengerId, routeId: state.routeId, fromStop: state.fromStop,
    toStop: state.toStop, seats: state.seats, driverId: state.selectedDriverId, botManaged: true,
    claim: { userId, nonce: state.nonce } };
}

async function restoreFailedCreation(user, state, profile) {
  const session = await mongoose.startSession();
  let restored;
  try {
    await session.withTransaction(async () => {
      restored = null;
      if (await Order.findById(state.orderId).session(session)) return;
      // The service writes this same user document before inserting the order.
      // Consequently a concurrent creation and this rollback cannot both commit.
      restored = await User.findOneAndUpdate({ _id: user._id, 'botState.step': 'creating',
        'botState.nonce': state.nonce, 'botState.orderId': state.orderId, 'botState.operation': 'create',
        'botState.routeId': state.routeId, 'botState.fromStop': state.fromStop, 'botState.toStop': state.toStop,
        'botState.seats': state.seats, 'botState.selectedDriverId': state.selectedDriverId },
      { $set: { botState: { step: 'drivers', routeId: state.routeId, fromStop: state.fromStop,
        toStop: state.toStop, seats: state.seats, nonce: nonce(), updatedAt: new Date() } } },
      { new: true, runValidators: true, session });
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
  } finally { await session.endSession(); }
  if (!restored) return false;
  await deliver('client', user.telegramId, 'Haydovchi endi mavjud emas. Boshqasini tanlang.');
  await renderState(restored, 'passenger', profile);
  return true;
}

async function completePassengerClaim(user, state, order) {
  const updated = await setState(user, { ...state, step: 'offered' }, state);
  if (!updated) return;
  if (order.status === 'pending' && String(order.driverId) === String(state.selectedDriverId) && order.offerExpiresAt > new Date()) {
    try { await offerNotification(order); }
    catch (error) { console.error('[BOT_OFFER_ERROR]', { error: error.name }); }
    await deliver('client', user.telegramId, 'Buyurtma haydovchiga yuborildi.', inline([[button('Buyurtmani bekor qilish', `o:cancel:${order._id}`)]]));
  } else {
    await deliver('client', user.telegramId, 'Buyurtma holatini Buyurtmalarim orqali ko‘ring.', menu('passenger'));
  }
}

// Old creating claims lack an id or selected driver. They cannot safely be
// recreated: the old request may already have committed with an unknown id.
async function recoverPassengerClaim(user, profile) {
  const state = user.botState;
  if (!state?.orderId || !state.selectedDriverId || typeof state.nonce !== 'string' || !state.nonce || !['create', 'assign'].includes(state.operation)) {
    await deliver('client', user.telegramId, 'Avvalgi so‘rov natijasi noma’lum. Buyurtmalarimni tekshiring va yordam xizmatiga murojaat qiling.', menu('passenger'));
    return;
  }
  try {
    const request = creationRequest(state, profile._id, user._id);
    let order = await Order.findById(state.orderId).read('primary').readConcern('majority');
    if (state.operation === 'create') {
      if (order && !booking.matchesCreationRequest(order, request)) throw Object.assign(new Error('Conflicting order'), { status: 409 });
      if (!order) order = await booking.createPendingOrder(request);
    } else {
      const matches = (value) => value && String(value.passengerId) === String(profile._id) && String(value.routeId) === String(state.routeId) &&
        value.fromStop === state.fromStop && value.toStop === state.toStop && value.seats === state.seats;
      if (!matches(order)) throw Object.assign(new Error('Assignment outcome unknown'), { status: 409 });
      if (order.status === 'pending' && !order.driverId && !(order.excludedDriverIds || []).some((id) => String(id) === String(state.selectedDriverId))) {
        try { order = await assignClaim(user, state, profile._id); }
        catch (error) {
          // A competing transaction may have committed; never decide from its
          // aborted snapshot. Unassigned and not excluded remains ambiguous.
          order = await Order.findById(state.orderId).read('primary').readConcern('majority');
          if (!matches(order) || (order.status === 'pending' && !order.driverId &&
              !(order.excludedDriverIds || []).some((id) => String(id) === String(state.selectedDriverId)))) throw error;
        }
      }
      // Older deployments used assignDriver without a claim fence. If another
      // driver's pending offer exists, that old call could still be delayed;
      // retain the claim until the selected driver is excluded or the order is terminal.
      if (order.status === 'pending' && order.driverId && String(order.driverId) !== String(state.selectedDriverId) &&
          !(order.excludedDriverIds || []).some((id) => String(id) === String(state.selectedDriverId))) {
        throw Object.assign(new Error('Assignment outcome unknown'), { status: 409 });
      }
    }
    await completePassengerClaim(user, state, order);
  } catch (error) {
    if (state.operation === 'create' && error.status && error.status < 500) {
      try { if (await restoreFailedCreation(user, state, profile)) return; }
      catch (restoreError) { console.error('[BOT_RECOVERY_ERROR]', { error: restoreError.name }); }
    }
    console.error('[BOT_RECOVERY_ERROR]', { error: error.name });
    await deliver('client', user.telegramId, 'Natijani aniqlab bo‘lmadi. Buyurtmalarimni tekshiring va yordam xizmatiga murojaat qiling.', menu('passenger'));
  }
}

// Delivery is best effort, so a crash after the state update can lose the
// notification. Explicit menu/history requests may replay an active offer.
async function replayPassengerOffer(user, profile) {
  const state = user.botState;
  if (!state?.orderId || !state.selectedDriverId || !['create', 'assign'].includes(state.operation)) return;
  try {
    const order = await Order.findById(state.orderId).read('primary').readConcern('majority');
    if (!order || String(order.passengerId) !== String(profile._id) || String(order.routeId) !== String(state.routeId) ||
        order.fromStop !== state.fromStop || order.toStop !== state.toStop || order.seats !== state.seats ||
        order.status !== 'pending' || String(order.driverId) !== String(state.selectedDriverId)) return;
    if (state.operation === 'create' && !booking.matchesCreationRequest(order, creationRequest(state, profile._id, user._id))) return;
    await offerNotification(order);
  } catch (error) { console.error('[BOT_OFFER_ERROR]', { error: error.name }); }
}

async function handleStateCallback(user, role, profile, parts, message) {
  const [, token, action, value] = parts;
  const state = user.botState;
  if (!state?.step || state.nonce !== token || ['creating', 'offered'].includes(state.step) || !state.updatedAt || Date.now() - new Date(state.updatedAt).getTime() > 30 * 60 * 1000) return false;
  if (action === 'cancel') {
    if (!await clearState(user, state)) return false;
    await deliver(botFor(role), user.telegramId, 'Tanlash bekor qilindi.', menu(role));
    return true;
  }
  let next = { step: state.step, routeId: state.routeId, fromStop: state.fromStop, toStop: state.toStop, seats: state.seats, orderId: state.orderId };
  let page = 0;
  if (action === 'back' && !state.orderId) {
    if (state.step === 'seats' && role === 'passenger' && state.seats) next.seats = undefined;
    else {
      const previous = { from: 'route', to: 'from', seats: 'to', drivers: 'seats' };
      if (!previous[state.step]) return false;
      next.step = previous[state.step];
      if (next.step === 'seats') next.seats = undefined;
    }
  } else if (action === 'route' && state.step === 'route' && isId(value)) {
    const route = await Route.findOne({ _id: value, isActive: true });
    if (!route || route.orderedStops.length < 2) return false;
    next = { step: 'from', routeId: route._id };
  } else if ((action === 'from' || action === 'to') && action === state.step && /^\d{1,2}$/.test(value || '')) {
    const route = await Route.findOne({ _id: state.routeId, isActive: true });
    const index = Number(value);
    if (!route || index >= route.orderedStops.length || (action === 'to' && index === state.fromStop)) return false;
    next[action === 'from' ? 'fromStop' : 'toStop'] = index;
    next.step = action === 'from' ? 'to' : 'seats';
  } else if (action === 'seats' && state.step === 'seats' && /^(?:[1-9]|1[0-2])$/.test(value || '')) {
    next.seats = Number(value);
    next.step = role === 'driver' ? 'creating' : 'seats';
  } else if (action === 'confirm' && state.step === 'seats' && role === 'passenger' && Number.isInteger(state.seats) && state.seats >= 1 && state.seats <= 12) {
    next.step = 'drivers';
  } else if (action === 'refresh' && state.step === 'drivers' && role === 'passenger') {
    next.step = 'drivers';
  } else if (action === 'page' && state.step === 'drivers' && role === 'passenger' && /^\d{1,6}$/.test(value || '')) {
    page = Number(value);
  } else if (action === 'pick' && state.step === 'drivers' && role === 'passenger' && isId(value)) {
    next.step = 'creating';
    next.operation = state.orderId ? 'assign' : 'create';
    next.orderId = state.orderId || new mongoose.Types.ObjectId();
    next.selectedDriverId = value;
  } else return false;

  const updated = await setState(user, next, state);
  if (!updated) return false;
  if (next.step !== 'creating') { await renderState(updated, role, profile, page); return true; }
  if (role === 'passenger' && Number.isInteger(message?.message_id)) {
    try { await editMessageReplyMarkup('client', message.chat.id, message.message_id); }
    catch (error) { console.error('[BOT_MARKUP_ERROR]', { error: error.name }); }
  }
  try {
    if (role === 'driver') {
      await configureDriver(updated, profile._id, updated.botState);
      await deliver('taxi', user.telegramId, 'Yo‘nalish faollashtirildi.', menu(role));
    } else {
      const order = next.operation === 'assign'
        ? await assignClaim(updated, updated.botState, profile._id)
        : await booking.createPendingOrder(creationRequest(updated.botState, profile._id, user._id));
      await completePassengerClaim(updated, updated.botState, order);
    }
  } catch (error) {
    if (role === 'passenger' && next.operation === 'create' && error.status && error.status < 500) {
      try { if (await restoreFailedCreation(updated, updated.botState, profile)) return true; }
      catch (restoreError) { console.error('[BOT_RECOVERY_ERROR]', { error: restoreError.name }); }
    }
    if (role === 'driver' && error.status && error.status < 500) {
      await deliver('taxi', user.telegramId, 'Faol buyurtmalar yoki noto‘g‘ri yo‘nalish sababli sozlab bo‘lmadi.');
      await recoverDriverClaim(updated, profile);
    } else if (role === 'passenger' && next.operation === 'assign') {
      await recoverPassengerClaim(updated, profile);
    } else {
      // Another retry may still commit even if this attempt failed validation.
      // Retain the same identity until a later recovery resolves the outcome.
      console.error('[BOT_BOOKING_ERROR]', { error: error.name });
      await deliver(botFor(role), user.telegramId, 'Natijani aniqlab bo‘lmadi. Buyurtmalarimni tekshiring va yordam xizmatiga murojaat qiling.', menu(role));
    }
  }
  return true;
}

async function showContact(order, role, recipient) {
  if (role === 'passenger') {
    const driver = order.driverId && await Driver.findById(order.driverId);
    const owner = driver && await User.findById(driver.userId);
    if (!owner) return false;
    await deliver('client', recipient.telegramId, `Haydovchi: ${plain(owner.fullName)}\nTelefon: ${phone(owner.phone)}\nAvtomobil: ${plain(driver.carModel)} ${plain(driver.carNumber)}`);
  } else {
    const passenger = await Passenger.findById(order.passengerId);
    const owner = passenger && await User.findById(passenger.userId);
    if (!owner) return false;
    await deliver('taxi', recipient.telegramId, `Yo‘lovchi: ${plain(owner.fullName)}\nTelefon: ${phone(owner.phone)}`);
  }
  return true;
}

async function handleOrderCallback(user, role, profile, action, id) {
  if (!isId(id)) return false;
  const filter = role === 'driver' ? { _id: id, driverId: profile._id } : { _id: id, passengerId: profile._id };
  const before = await Order.findOne(filter);
  if (!before) return false;
  try {
    if (action === 'choose' && role === 'passenger' && before.status === 'pending' && !before.driverId) {
      const updated = await setState(user, { step: 'drivers', routeId: before.routeId, fromStop: before.fromStop, toStop: before.toStop, seats: before.seats, orderId: before._id });
      if (!updated) return false;
      await renderState(updated, role, profile);
    } else if (action === 'contact' && before.status === 'accepted') {
      return await showContact(before, role, user);
    } else if (action === 'accept' && role === 'driver') {
      const order = await booking.acceptSelectedOrder({ orderId: id, driverId: profile._id });
      await notifyParties(order, 'accepted');
    } else if (action === 'reject' && role === 'driver') {
      const order = await booking.rejectSelectedOrder({ orderId: id, driverId: profile._id });
      await notifyParties(order, 'rejected');
      await deliver('taxi', user.telegramId, 'Buyurtma rad etildi.', menu(role));
    } else if (action === 'complete' && role === 'driver') {
      await booking.completeBooking({ orderId: id, driverId: profile._id });
      await deliver('taxi', user.telegramId, 'Safar yakunlandi.', menu(role));
    } else if (action === 'cancel') {
      const order = await booking.cancelBooking({ orderId: id, actorRole: role, actorId: profile._id });
      if (role === 'passenger' && user.botState?.step === 'creating' && String(user.botState.orderId) === id) {
        await clearState(user, user.botState);
      }
      await notifyParties(order, 'cancelled');
    } else return false;
    return true;
  } catch (error) {
    if (!error.status || error.status >= 500) throw error;
    return false;
  }
}

export async function handleBookingUpdate(update, role) {
  const callback = update.callback_query;
  const message = callback?.message || update.message;
  const from = callback?.from || message?.from;
  const bot = botFor(role);
  if (!from?.id || message?.chat?.type !== 'private' || String(message.chat.id) !== String(from.id)) {
    if (callback?.id) await answerCallbackQuery(bot, callback.id, 'Bu tugma mavjud emas.');
    return;
  }
  if (callback) {
    let response = 'Bu tugma eskirgan yoki mavjud emas.';
    try {
      const user = await User.findOne({ telegramId: String(from.id) });
      const profile = await profileFor(user, role);
      if (profile && typeof callback.data === 'string' && Buffer.byteLength(callback.data, 'utf8') <= 64) {
        const parts = callback.data.split(':');
        if (role === 'passenger' && user.botState?.step === 'creating' && parts[0] === 'o' && parts[1] === 'cancel') {
          if (await handleOrderCallback(user, role, profile, parts[1], parts[2])) response = 'Bajarildi';
        } else if (role === 'passenger' && user.botState?.step === 'creating') {
          await recoverPassengerClaim(user, profile);
        } else if (role === 'driver' && user.botState?.step === 'creating') {
          await recoverDriverClaim(user, profile);
        } else {
          const ok = parts[0] === 'b' ? await handleStateCallback(user, role, profile, parts, message) : parts[0] === 'o' ? await handleOrderCallback(user, role, profile, parts[1], parts[2]) : role === 'driver' && callback.data === 'm:route' ? await startRouteConfiguration(user, profile) : false;
          if (ok) response = 'Bajarildi';
        }
      }
    } finally { await answerCallbackQuery(bot, callback.id, response); }
    return;
  }
  let user = await User.findOne({ telegramId: String(from.id) });
  let profile = await profileFor(user, role);
  if (!profile) {
    await handleRegistration(update, role);
    user = await User.findOne({ telegramId: String(from.id) });
    profile = await profileFor(user, role);
    if (profile) await deliver(bot, user.telegramId, 'Bosh menyu.', menu(role));
    return;
  }
  const text = message.text || '';
  if (role === 'driver' && user.botState?.step === 'creating' &&
      (text === '/menu' || text === 'Yo‘nalishni sozlash' || text === 'Ishni boshlash' || /^\/start(?:@\w+)?(?:\s|$)/.test(text))) {
    return recoverDriverClaim(user, profile);
  }
  if (role === 'passenger' && user.botState?.step === 'creating' &&
      (text === 'Buyurtmalarim' || text === '/menu' || /^\/start(?:@\w+)?(?:\s|$)/.test(text))) {
    await recoverPassengerClaim(user, profile);
    if (text === 'Buyurtmalarim') return history(user, role, profile);
    return;
  }
  if (role === 'passenger' && user.botState?.step === 'offered' &&
      (text === 'Buyurtmalarim' || text === '/menu' || /^\/start(?:@\w+)?(?:\s|$)/.test(text))) {
    await replayPassengerOffer(user, profile);
  }
  if (text === 'Yordam' || text === '/help') {
    const contact = process.env.BOT_SUPPORT_CONTACT;
    return deliver(bot, user.telegramId, contact ? `Yordam: ${plain(contact).slice(0, 200)}` : 'Yordam aloqasi hali sozlanmagan. Iltimos, xizmat operatoriga murojaat qiling.', menu(role));
  }
  if (text === 'Profilim') {
    const car = role === 'driver' ? `\nAvtomobil: ${label(profile.carModel)} ${label(profile.carNumber)}\nFaol: ${profile.isActive ? 'ha' : 'yo‘q'}\nBo‘sh o‘rin: ${profile.availableSeats}/${profile.totalSeats}` : '';
    return deliver(bot, user.telegramId, `Ism: ${plain(user.fullName)}\nTelefon: ${phone(user.phone)}${car}`, menu(role));
  }
  if (text === 'Buyurtmalarim' || (role === 'driver' && text === 'Buyurtmalar tarixi')) return history(user, role, profile);
  if (role === 'driver' && text === 'Faol buyurtmalar') return history(user, role, profile, true);
  if (role === 'driver' && text === 'Yo‘nalishim') return showDriverRoute(user, profile);
  if (role === 'driver' && text === 'Avtomobilim') return showDriverCar(user, profile);
  if (role === 'driver' && (text === 'Faollikni to‘xtatish' || text === 'Ishni to‘xtatish')) {
    await Driver.updateOne({ _id: profile._id }, { $set: { isActive: false } });
    return deliver(bot, user.telegramId, 'Faollik to‘xtatildi. Mavjud buyurtmalar saqlanadi.', menu(role));
  }
  if (role === 'driver' && (text === 'Faollashtirish' || text === 'Ishni boshlash')) {
    const route = profile.activeRoute && await Route.findOne({ _id: profile.activeRoute, isActive: true });
    const from = profile.fromStopIndex; const to = profile.toStopIndex;
    if (!route || !Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= route.orderedStops.length || to >= route.orderedStops.length || from === to || profile.direction !== (from < to ? 'forward' : 'reverse') || !profile.pickupAlongRoute || !Number.isInteger(profile.availableSeats) || profile.availableSeats < 0 || profile.availableSeats > 12) {
      return deliver(bot, user.telegramId, 'Avval Yo‘nalishim orqali yo‘nalishni sozlang.', menu(role));
    }
    const result = await Driver.updateOne({ _id: profile._id, activeRoute: profile.activeRoute, fromStopIndex: from, toStopIndex: to, direction: profile.direction, pickupAlongRoute: true }, { $set: { isActive: true } });
    return deliver(bot, user.telegramId, result.matchedCount ? 'Faollashtirildi.' : 'Yo‘nalish o‘zgargan. Qayta urinib ko‘ring.', menu(role));
  }
  if (role === 'driver' && text === 'Yo‘nalishni sozlash') return startRouteConfiguration(user, profile);
  if (role === 'passenger' && (text === 'Buyurtma berish' || text === 'Taksi chaqirish')) {
    const updated = await setState(user, { step: 'route' });
    if (!updated) return deliver(bot, user.telegramId, 'Avvalgi so‘rov natijasi noma’lum. Yordam xizmatiga murojaat qiling.', menu(role));
    return renderState(updated, role, profile);
  }
  if (/^\/start(?:@\w+)?(?:\s|$)/.test(text) || text === '/menu') return deliver(bot, user.telegramId, 'Bosh menyu.', menu(role));
  if (user.botState?.step && user.botState.step !== 'offered') return renderState(user, role, profile);
  await deliver(bot, user.telegramId, 'Bosh menyudan tanlang.', menu(role));
}