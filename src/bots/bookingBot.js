import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import User from '../models/User.js';
import Driver from '../models/Driver.js';
import Passenger from '../models/Passenger.js';
import Route from '../models/Route.js';
import Order from '../models/Order.js';
import * as booking from '../services/bookingService.js';
import { regions, getRegion, getPlaces, getPlace } from '../services/placeCatalog.js';
import { ensurePointRoute, findPointRoute } from '../services/pointRouteService.js';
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
const menu = (role, profile) => ({ reply_markup: { resize_keyboard: true, keyboard: role === 'driver'
  ? (profile?.isActive ? [[{ text: '🔴 Ishni tugatish' }], [{ text: '🧭 Yo‘nalishim' }], [{ text: '⚙️ Profil sozlamalari' }, { text: '💰 Balans' }], [{ text: 'Faol buyurtmalar' }, { text: 'Buyurtmalar tarixi' }], [{ text: 'Yordam' }]] : [[{ text: '🟢 Ishni boshlash' }], [{ text: '🧭 Yo‘nalishim' }]])
  : [[{ text: 'Taksi chaqirish' }, { text: 'Buyurtmalarim' }], [{ text: 'Profilim' }, { text: 'Yordam' }]] } });
const isId = (id) => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id);
const fareText = (fare) => Number.isSafeInteger(fare) && fare >= 0 && fare <= 1000000000 ? `\nNarx: ${fare.toLocaleString('en-US')} so‘m` : '';
// The compact tag binds the displayed fare to this passenger and menu nonce.
// Never issue a priced callback without a configured bot token.
function quoteTag(user, token, driverId, fare) {
  if (!env.clientBotToken) return null;
  return createHmac('sha256', env.clientBotToken).update(`${user._id}:${token}:${driverId}:${fare}`).digest('base64url').slice(0, 8);
}
function validQuoteTag(user, token, driverId, fare, tag) {
  const expected = quoteTag(user, token, driverId, fare);
  return !!expected && typeof tag === 'string' && /^[A-Za-z0-9_-]{8}$/.test(tag) &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(tag));
}
const routeName = (route) => route?.kind === 'point_to_point' ? 'Aniq yo‘nalish' : label(route?.name);
const orderStatusBadge = (status) => ({ pending: '🟡 Kutilmoqda', accepted: '✅ Qabul qilindi', in_progress: '🚕 Safarda', completed: '🏁 Yakunlandi', cancelled: '⛔ Bekor qilindi' }[status] || label(status));
const stateData = (state) => ({ routeId: state.routeId, fromStop: state.fromStop, toStop: state.toStop, seats: state.seats,
  orderId: state.orderId, originRegion: state.originRegion, originPlace: state.originPlace, destRegion: state.destRegion,
  destPlace: state.destPlace, fare: state.fare, fareAfterMessageId: state.fareAfterMessageId, nationwide: state.nationwide, noRoute: state.noRoute });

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

async function setState(user, state, expected, idleOnly = false) {
  const filter = { _id: user._id, ...(expected ? { 'botState.step': expected.step, 'botState.nonce': expected.nonce } : { 'botState.step': idleOnly ? { $exists: false } : { $nin: ['creating', 'resolving'] } }) };
  return User.findOneAndUpdate(filter, { $set: { botState: { ...state, nonce: nonce(), updatedAt: new Date() } } }, { new: true, runValidators: true });
}

async function clearState(user, expected) {
  return User.findOneAndUpdate({ _id: user._id, 'botState.step': expected.step, 'botState.nonce': expected.nonce }, { $unset: { botState: 1 } }, { new: true });
}

async function renderState(user, role, profile, requestedPage = 0) {
  const state = user.botState;
  if (!state?.step) return deliver(botFor(role), user.telegramId, 'Bosh menyu.', menu(role, profile));
  if (['creating', 'resolving'].includes(state.step)) return deliver(botFor(role), user.telegramId, 'So‘rov tekshirilmoqda. Agar uzoq davom etsa, yordam xizmatiga murojaat qiling.', menu(role, profile));
  if (state.step === 'offered') return deliver(botFor(role), user.telegramId, 'Buyurtma yuborilgan. Holatini Buyurtmalarim orqali ko‘ring.', menu(role, profile));
  const prefix = `b:${state.nonce}:`;
  const rows = [];
  let title;
  if (state.step === 'settings' && role === 'driver') {
    title = `Ism: ${plain(user.fullName)}\nTelefon: ${phone(user.phone)}\nAvtomobil: ${label(profile.carModel)} ${label(profile.carNumber)}${profile.carColor ? `\nRang: ${label(profile.carColor)}` : ''}\nSig‘im: ${profile.totalSeats ?? '—'}`;
    rows.push([button('🧭 Yo‘nalishni tanlash / o‘zgartirish', `${prefix}settingsRoute`)]);
  } else if (state.step === 'choice') {
    title = 'Yo‘nalish tanlash usulini tanlang:';
    rows.push([button('🚕 Faol haydovchi yo‘nalishlari', `${prefix}activeTrips`)], [button('🇺🇿 Manzilni o‘zim tanlayman', `${prefix}nation`)], [button('Mavjud yo‘nalishlar', `${prefix}legacy`)]);
  } else if (state.step === 'trips' && role === 'passenger') {
    title = 'Faol haydovchilar bor yo‘nalishni tanlang (borish va qaytish alohida):';
    const routes = await Route.find({ isActive: true, kind: 'point_to_point' }).sort({ name: 1 }).limit(100);
    const routeIds = routes.map((route) => route._id);
    const activeDrivers = routeIds.length
      ? await Driver.find({ isActive: true, availableSeats: { $gte: 1 }, activeRoute: { $in: routeIds }, direction: { $in: ['forward', 'reverse'] } })
      : [];
    const directions = new Set();
    for (const driver of activeDrivers) {
      const routeId = String(driver.activeRoute?._id || driver.activeRoute);
      const route = routes.find((item) => String(item._id) === routeId);
      if (!route || route.orderedStops?.length !== 2) continue;
      if (driver.direction === 'forward' && driver.fromStopIndex === 0 && driver.toStopIndex === 1) directions.add(`${routeId}:0:1`);
      if (driver.direction === 'reverse' && driver.fromStopIndex === 1 && driver.toStopIndex === 0) directions.add(`${routeId}:1:0`);
    }
    for (const route of routes) {
      const from = label(route.orderedStops?.[0]?.name).replace(/\s+\([^)]*\)$/, '');
      const to = label(route.orderedStops?.[1]?.name).replace(/\s+\([^)]*\)$/, '');
      for (const [fromStop, toStop, name] of [[0, 1, `${from} → ${to}`], [1, 0, `${to} → ${from}`]]) {
        if (directions.has(`${route._id}:${fromStop}:${toStop}`)) rows.push([button(name, `${prefix}trip:${route._id}:${fromStop}:${toStop}`)]);
      }
    }
    if (!rows.length) title = 'Hozircha faol haydovchisi bor yo‘nalish topilmadi. Keyinroq qayta urinib ko‘ring.';
  } else if (['originRegion', 'destRegion'].includes(state.step)) {
    title = state.step === 'originRegion' ? 'Qayerdan? Viloyatni tanlang:' : 'Qayerga? Viloyatni tanlang:';
    for (const region of regions) rows.push([button(region.name, `${prefix}region:${region.id}`)]);
  } else if (['originPlace', 'destPlace'].includes(state.step)) {
    title = state.noRoute ? 'Bu yo‘nalishda hozir haydovchi yo‘q. Boshqa manzil tanlang yoki orqaga qayting:' : 'Shahar yoki tumanni tanlang:';
    const regionId = state.step === 'originPlace' ? state.originRegion : state.destRegion;
    for (const place of getPlaces(regionId)) {
      if (state.step !== 'destPlace' || place.id !== state.originPlace) rows.push([button(place.name, `${prefix}place:${place.id}`)]);
    }
  } else if (state.step === 'fare' && role === 'driver') {
    title = 'Narxni so‘mda butun son bilan kiriting (0–1 000 000 000):';
  } else if (state.step === 'seats' && state.nationwide && role === 'driver') {
    title = 'Avtomobil sig‘imini tanlang:';
    for (let i = 1; i <= 12; i += 3) rows.push([i, i + 1, i + 2].map((n) => button(String(n), `${prefix}seats:${n}`)));
  } else if (state.step === 'review' && role === 'driver') {
    const from = getPlace(state.originPlace); const to = getPlace(state.destPlace);
    if (state.nationwide && (!from || !to)) return deliver('taxi', user.telegramId, 'Manzil mavjud emas. Bekor qilib qaytadan boshlang.', inline([[button('Bekor qilish', `${prefix}cancel`)]]));
    const route = !state.nationwide && await Route.findOne({ _id: state.routeId, isActive: true });
    if (!state.nationwide && !route) return deliver('taxi', user.telegramId, 'Yo‘nalish mavjud emas.', inline([[button('Bekor qilish', `${prefix}cancel`)]]));
    const trip = state.nationwide ? `${label(from.name)} (${label(getRegion(from.regionId)?.name)}) → ${label(to.name)} (${label(getRegion(to.regionId)?.name)})` : `${label(route.orderedStops[state.fromStop]?.name)} → ${label(route.orderedStops[state.toStop]?.name)}`;
    title = `Sozlamalarni tasdiqlang:\n${trip}\nSig‘im: ${state.seats}${fareText(state.fare)}`;
    rows.push([button('✅ Tasdiqlash', `${prefix}activate`)]);
  } else if (state.step === 'route') {
    title = 'Yo‘nalishni tanlang:';
    const routes = await Route.find({ isActive: true, kind: { $ne: 'point_to_point' } }).sort({ name: 1 }).limit(50);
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
        title = `Safarni tasdiqlang:\nYo‘nalish: ${routeName(route)}\n${label(route.orderedStops[state.fromStop]?.name)} → ${label(route.orderedStops[state.toStop]?.name)}\nO‘rin: ${state.seats}`;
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
        const price = fareText(driver.fare);
        if (driver.fare != null && !price) continue;
        const tag = price && quoteTag(user, state.nonce, String(driver._id), driver.fare);
        const data = `${prefix}pick:${driver._id}${price ? `:${driver.fare}:${tag}` : ''}`;
        if ((price && !tag) || Buffer.byteLength(data, 'utf8') > 64) continue;
        title += `\n\n${number}. ${plain(owner?.fullName).slice(0, 120)}\nAvtomobil: ${plain(driver.carModel).slice(0, 80)}\nDavlat raqami: ${plain(driver.carNumber).slice(0, 30)}\nYo‘nalish: ${routeName(route)}: ${label(route.orderedStops[driver.fromStopIndex]?.name)} → ${label(route.orderedStops[driver.toStopIndex]?.name)}\nBo‘sh o‘rin: ${driver.availableSeats}${price}`;
        rows.push([button(`${number}-haydovchini tanlash`, data)]);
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
  if (!['choice', 'settings'].includes(state.step) && !state.orderId) rows.push([button('⬅️ Orqaga', `${prefix}back`)]);
  if (state.orderId) rows.push([button('Buyurtmani bekor qilish', `o:cancel:${state.orderId}`)]);
  rows.push([button(state.orderId ? 'Tanlashni bekor qilish' : 'Bekor qilish', `${prefix}cancel`)]);
  await deliver(botFor(role), user.telegramId, title || 'Tanlang:', inline(rows));
}

async function orderSummary(order) {
  const route = await Route.findById(order.routeId);
  return `📍 ${routeName(route)}: ${label(route?.orderedStops?.[order.fromStop]?.name)} → ${label(route?.orderedStops?.[order.toStop]?.name)}\n💺 O‘rin: ${order.seats}\n📌 Holat: ${orderStatusBadge(order.status)}${fareText(order.quotedFare) ? `\n💰 ${fareText(order.quotedFare).trim()}` : ''}`;
}

async function history(user, role, profile, activeOnly = false) {
  const filter = role === 'driver' ? { driverId: profile._id } : { passengerId: profile._id };
  if (activeOnly) filter.$or = [
    { status: 'pending', offerExpiresAt: { $gt: new Date() } },
    { status: { $in: ['accepted', 'in_progress'] } }
  ];
  const orders = await Order.find(filter).sort({ createdAt: -1 }).limit(10);
  if (!orders.length) return deliver(botFor(role), user.telegramId, activeOnly ? 'Faol buyurtmalar yo‘q.' : 'Buyurtmalar yo‘q.', menu(role, profile));
  await deliver(botFor(role), user.telegramId, activeOnly ? 'So‘nggi 10 ta faol buyurtma:' : 'So‘nggi 10 ta buyurtma:', menu(role, profile));
  for (const order of orders) {
    const rows = [];
    if (role === 'driver' && order.status === 'pending' && order.offerExpiresAt > new Date()) rows.push([button('✅ Qabul qilish', `o:accept:${order._id}`), button('❌ Rad etish', `o:reject:${order._id}`)]);
    if (role === 'driver' && ['accepted', 'in_progress'].includes(order.status)) rows.push([button('🏁 Safarni yakunlash', `o:complete:${order._id}`)]);
    if (role === 'passenger' && order.status === 'pending' && !order.driverId) rows.push([button('🚕 Haydovchi tanlash', `o:choose:${order._id}`)]);
    if (['pending', 'accepted'].includes(order.status)) rows.push([button('🚫 Buyurtmani bekor qilish', `o:cancel:${order._id}`)]);
    if (order.status === 'accepted') rows.push([button('📞 Aloqa ma’lumotlari', `o:contact:${order._id}`)]);
    await deliver(botFor(role), user.telegramId, await orderSummary(order), rows.length ? inline(rows) : {});
  }
}

async function startRouteConfiguration(user, profile, idleOnly = false) {
  const updated = await setState(user, { step: 'originRegion', nationwide: true }, undefined, idleOnly);
  if (!updated) {
    await deliver('taxi', user.telegramId, 'Avvalgi so‘rov natijasi noma’lum. Yordam xizmatiga murojaat qiling.', menu('driver', profile));
    return false;
  }
  await deliver('taxi', user.telegramId, 'Yo‘nalish va sig‘imni tanlash yakunida faoliyat boshlanadi. Qabul qilingan yoki davom etayotgan buyurtmalar bo‘lsa, sozlash saqlanmaydi.');
  await renderState(updated, 'driver', profile);
  return true;
}

async function showDriverRoute(user, profile) {
  const route = profile.activeRoute && await Route.findById(profile.activeRoute);
  const routeText = route
    ? `${routeName(route)}: ${label(route.orderedStops?.[profile.fromStopIndex]?.name)} → ${label(route.orderedStops?.[profile.toStopIndex]?.name)}${fareText(profile.fare)}${route.isActive ? '' : '\nYo‘nalish hozir mavjud emas.'}`
    : 'Yo‘nalish sozlanmagan yoki mavjud emas.';
  await deliver('taxi', user.telegramId, `Yo‘nalishim: ${routeText}\nFaoliyat: ${profile.isActive ? 'faol' : 'to‘xtatilgan'}`, inline([[button('🧭 Yo‘nalishni tanlash / o‘zgartirish', 'm:route')]]));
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
  const text = `🟢 YANGI BUYURTMA\n━━━━━━━━━━━━━━\n${await orderSummary(current)}\n👤 Yo‘lovchi: qabul qilingach ko‘rsatiladi\n📞 Telefon: 🔒 qabul qilgandan keyin ochiladi\n⏳ 2 daqiqa ichida javob bering`;
  await deliver('taxi', owner.telegramId, text, inline([[button('✅ Qabul qilish', `o:accept:${order._id}`), button('❌ Rad etish', `o:reject:${order._id}`)]]));
}

async function notifyParties(order, kind) {
  const [passenger, driver] = await Promise.all([Passenger.findById(order.passengerId), order.driverId ? Driver.findById(order.driverId) : null]);
  const [pUser, dUser] = await Promise.all([passenger ? User.findById(passenger.userId) : null, driver ? User.findById(driver.userId) : null]);
  if (kind === 'accepted') {
    // Only the two authenticated parties to this accepted order receive contact details.
    if (pUser && dUser) {
      await deliver('client', pUser.telegramId, `✅ HAYDOVCHI SIZNI QABUL QILDI!\nSafaringiz bexatar o‘tsin. Haydovchi bilan telefon orqali bog‘laning:\n\n👤 Haydovchi: ${plain(dUser.fullName)}\n📞 Telefon: ${phone(dUser.phone)}\n🚘 Avtomobil: ${plain(driver.carModel)} ${plain(driver.carNumber)}`,
        inline([[button('📞 Aloqa ma’lumotlari', `o:contact:${order._id}`)]]));
      await deliver('taxi', dUser.telegramId, `✅ BUYURTMA QABUL QILINDI\nYo‘lovchi bilan bog‘lanish uchun raqam:\n\n👤 Yo‘lovchi: ${plain(pUser.fullName)}\n📞 Telefon: ${phone(pUser.phone)}`,
        inline([[button('📞 Aloqa ma’lumotlari', `o:contact:${order._id}`)]]));
    }
  } else {
    if (pUser) await deliver('client', pUser.telegramId, kind === 'rejected' ? '⚠️ Haydovchi buyurtmani rad etdi. Boshqa haydovchini tanlang.' : '⛔ Buyurtma bekor qilindi.', kind === 'rejected' ? inline([[button('🚕 Haydovchi tanlash', `o:choose:${order._id}`)], [button('🚫 Buyurtmani bekor qilish', `o:cancel:${order._id}`)]]) : menu('passenger'));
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
  'botState.fromStop': state.fromStop, 'botState.toStop': state.toStop, 'botState.seats': state.seats,
  ...(state.fare != null ? { 'botState.fare': state.fare } : {}) });
const transactionOptions = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } };

async function configureDriver(user, driverId, state) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const route = await Route.findOne({ _id: state.routeId, isActive: true }).session(session);
      if (!route || !Number.isInteger(state.fromStop) || !Number.isInteger(state.toStop) || state.fromStop === state.toStop || state.fromStop < 0 || state.toStop < 0 || state.fromStop >= route.orderedStops.length || state.toStop >= route.orderedStops.length || !Number.isInteger(state.seats) || state.seats < 1 || state.seats > 12) throw Object.assign(new Error('Invalid route'), { status: 409 });
      if (await Order.exists({ driverId, status: { $in: ['accepted', 'in_progress'] } }).session(session)) throw Object.assign(new Error('Active orders exist'), { status: 409 });
      if (state.fare != null && (!Number.isSafeInteger(state.fare) || state.fare < 0 || state.fare > 1000000000)) throw Object.assign(new Error('Invalid fare'), { status: 409 });
      const result = await Driver.updateOne({ _id: driverId }, { $set: { activeRoute: route._id, fromStopIndex: state.fromStop, toStopIndex: state.toStop, direction: state.fromStop < state.toStop ? 'forward' : 'reverse', totalSeats: state.seats, availableSeats: state.seats, pickupAlongRoute: true, isActive: true, ...(state.fare != null ? { fare: state.fare } : {}) }, $inc: { __v: 1 } }, { session, runValidators: true });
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
    await deliver('taxi', user.telegramId, 'Avvalgi sozlash noma’lum. Yordam xizmatiga murojaat qiling.', menu('driver', profile));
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
          driver.totalSeats === state.seats && driver.pickupAlongRoute && driver.isActive && (state.fare == null || driver.fare === state.fare);
        const fence = await Driver.updateOne({ _id: profile._id }, { $inc: { __v: 1 } }, { session });
        if (fence.matchedCount !== 1) throw new Error('Driver changed');
        const update = matches ? { $unset: { botState: 1 } } : { $set: { botState: {
          ...stateData(state), step: state.fare != null ? 'review' : 'seats', routeId: state.routeId, fromStop: state.fromStop, toStop: state.toStop,
          nonce: nonce(), updatedAt: new Date()
        } } };
        updated = await User.findOneAndUpdate(claimFilter(user, state), update, { new: true, runValidators: true, session });
        if (!updated) throw Object.assign(new Error('Configuration claim changed'), { status: 409 });
      }, transactionOptions);
    } finally { await session.endSession(); }
    if (matches) await deliver('taxi', user.telegramId, 'Yo‘nalish sozlamalari saqlangan.', menu('driver', { isActive: true }));
    else {
      await deliver('taxi', user.telegramId, 'Sozlashni davom ettiring. Mavjud o‘rinlar o‘zgartirilmadi.');
      await renderState(updated, 'driver', profile);
    }
  } catch (error) {
    console.error('[BOT_RECOVERY_ERROR]', { error: error.name });
    await deliver('taxi', user.telegramId, 'Sozlash natijasi noma’lum. Qayta urinib ko‘ring yoki yordam xizmatiga murojaat qiling.', menu('driver', profile));
  }
}

async function assignClaim(user, state, passengerId) {
  return booking.assignDriver({ orderId: state.orderId, passengerId, driverId: state.selectedDriverId,
    quotedFare: state.quotedFare, claim: { userId: user._id, nonce: state.nonce, routeId: state.routeId,
      fromStop: state.fromStop, toStop: state.toStop, seats: state.seats } });
}

function creationRequest(state, passengerId, userId) {
  return { orderId: state.orderId, passengerId, routeId: state.routeId, fromStop: state.fromStop,
    toStop: state.toStop, seats: state.seats, driverId: state.selectedDriverId, quotedFare: state.quotedFare, botManaged: true,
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
        'botState.seats': state.seats, 'botState.selectedDriverId': state.selectedDriverId,
        'botState.quotedFare': state.quotedFare ?? null },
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

// Fence the same claim that assignment writes before returning to selection.
async function restoreFailedAssignment(user, state, profile) {
  const session = await mongoose.startSession();
  let restored;
  try {
    await session.withTransaction(async () => {
      restored = null;
      const order = await Order.findOne({ _id: state.orderId, passengerId: profile._id, routeId: state.routeId,
        fromStop: state.fromStop, toStop: state.toStop, seats: state.seats, status: 'pending', driverId: null,
        excludedDriverIds: { $ne: state.selectedDriverId } }).session(session);
      if (!order) return;
      restored = await User.findOneAndUpdate({ _id: user._id, 'botState.step': 'creating',
        'botState.nonce': state.nonce, 'botState.operation': 'assign', 'botState.orderId': state.orderId,
        'botState.selectedDriverId': state.selectedDriverId, 'botState.routeId': state.routeId,
        'botState.fromStop': state.fromStop, 'botState.toStop': state.toStop, 'botState.seats': state.seats,
        'botState.quotedFare': state.quotedFare ?? null,
        ...(state.fareQuoteVersion != null ? { 'botState.fareQuoteVersion': state.fareQuoteVersion } : {}) },
      { $set: { botState: { step: 'drivers', orderId: state.orderId, routeId: state.routeId,
        fromStop: state.fromStop, toStop: state.toStop, seats: state.seats, nonce: nonce(), updatedAt: new Date() } } },
      { new: true, runValidators: true, session });
    }, transactionOptions);
  } finally { await session.endSession(); }
  if (!restored) return false;
  await deliver('client', user.telegramId, 'Haydovchi yoki narx o‘zgardi. Qayta tanlang.');
  await renderState(restored, 'passenger', profile);
  return true;
}

async function completePassengerClaim(user, state, order) {
  const updated = await setState(user, { ...state, step: 'offered' }, state);
  if (!updated) return;
  if (order.status === 'pending' && String(order.driverId) === String(state.selectedDriverId) && order.offerExpiresAt > new Date()) {
    try { await offerNotification(order); }
    catch (error) { console.error('[BOT_OFFER_ERROR]', { error: error.name }); }
    await deliver('client', user.telegramId, `🟡 Buyurtma haydovchiga yuborildi.${fareText(order.quotedFare)}`, inline([[button('🚫 Buyurtmani bekor qilish', `o:cancel:${order._id}`)]]));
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
      if (order.driverId && String(order.driverId) === String(state.selectedDriverId) &&
          (order.quotedFare ?? undefined) !== (state.quotedFare ?? undefined)) {
        throw Object.assign(new Error('Assignment fare conflicts with claim'), { status: 409 });
      }
    }
    await completePassengerClaim(user, state, order);
  } catch (error) {
    if (state.operation === 'create' && error.status && error.status < 500) {
      try { if (await restoreFailedCreation(user, state, profile)) return; }
      catch (restoreError) { console.error('[BOT_RECOVERY_ERROR]', { error: restoreError.name }); }
    }
    if (state.operation === 'assign' && (state.fareQuoteVersion === 1 || state.quotedFare != null) && error.status && error.status < 500) {
      try { if (await restoreFailedAssignment(user, state, profile)) return; }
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
        order.status !== 'pending' || String(order.driverId) !== String(state.selectedDriverId) ||
        (order.quotedFare ?? undefined) !== (state.quotedFare ?? undefined)) return;
    if (state.operation === 'create' && !booking.matchesCreationRequest(order, creationRequest(state, profile._id, user._id))) return;
    await offerNotification(order);
  } catch (error) { console.error('[BOT_OFFER_ERROR]', { error: error.name }); }
}

// Persist confirmation before creating the shared route. Retrying resolution is
// safe after a crash; only one CAS winner proceeds to the fenced transaction.
async function resolveDriverRoute(user, profile) {
  const state = user.botState;
  try {
    const pair = await ensurePointRoute(state.originPlace, state.destPlace);
    const updated = await setState(user, { ...stateData(state), step: 'creating', routeId: pair.route._id,
      fromStop: pair.fromStopIndex, toStop: pair.toStopIndex }, state);
    if (updated) await finishDriverConfiguration(updated, profile);
  } catch (error) {
    if (error.status && error.status < 500) {
      const restored = await setState(user, { ...stateData(state), step: 'review' }, state);
      if (restored) {
        await deliver('taxi', user.telegramId, 'Yo‘nalishni saqlab bo‘lmadi. Boshqa manzil tanlang.');
        await renderState(restored, 'driver', profile);
      }
    } else {
      console.error('[BOT_ROUTE_ERROR]', { error: error.name });
      await deliver('taxi', user.telegramId, 'Yo‘nalish natijasi noma’lum. /menu orqali qayta urinib ko‘ring.', menu('driver', profile));
    }
  }
}

async function finishDriverConfiguration(user, profile) {
  try {
    await configureDriver(user, profile._id, user.botState);
    await deliver('taxi', user.telegramId, 'Yo‘nalish faollashtirildi.', menu('driver', { isActive: true }));
  } catch (error) {
    if (error.status && error.status < 500) {
      await deliver('taxi', user.telegramId, 'Faol buyurtmalar yoki noto‘g‘ri yo‘nalish sababli sozlab bo‘lmadi.');
      await recoverDriverClaim(user, profile);
    } else {
      console.error('[BOT_BOOKING_ERROR]', { error: error.name });
      await deliver('taxi', user.telegramId, 'Natijani aniqlab bo‘lmadi. /menu orqali qayta urinib ko‘ring.', menu('driver', profile));
    }
  }
}

async function handleStateCallback(user, role, profile, parts, message) {
  const [, token, action, value, fare, tag] = parts;
  const state = user.botState;
  if (!state?.step || state.nonce !== token || ['creating', 'resolving', 'offered'].includes(state.step) || !state.updatedAt || Date.now() - new Date(state.updatedAt).getTime() > 30 * 60 * 1000) return false;
  if (action === 'cancel') {
    if (!await clearState(user, state)) return false;
    await deliver(botFor(role), user.telegramId, 'Tanlash bekor qilindi.', menu(role, profile));
    return true;
  }
  let next = { ...stateData(state), step: state.step };
  let page = 0;
  if (action === 'back' && !state.orderId) {
    if (state.step === 'seats' && role === 'passenger' && state.seats) next.seats = undefined;
    else {
      const previous = { route: 'choice', trips: 'choice', originRegion: 'choice', originPlace: 'originRegion', destRegion: 'originPlace', destPlace: 'destRegion', from: 'route', to: 'from', seats: state.nationwide ? 'destPlace' : 'to', fare: 'seats', review: 'fare', drivers: 'seats' };
      if (!previous[state.step]) return false;
      next.step = previous[state.step];
      next.noRoute = false;
      if (next.step === 'seats' && role === 'passenger') next.seats = undefined;
    }
  } else if (action === 'settingsRoute' && state.step === 'settings' && role === 'driver') {
    next = { step: 'originRegion', nationwide: true };
  } else if (action === 'nation' && state.step === 'choice') {
    next = { step: 'originRegion', nationwide: true };
  } else if (action === 'legacy' && state.step === 'choice') {
    next = { step: 'route' };
  } else if (action === 'activeTrips' && state.step === 'choice' && role === 'passenger') {
    next = { step: 'trips' };
  } else if (action === 'trip' && state.step === 'trips' && role === 'passenger' && isId(value) && /^(?:0|1)$/.test(fare || '') && /^(?:0|1)$/.test(tag || '') && fare !== tag) {
    const fromStop = Number(fare); const toStop = Number(tag);
    const route = await Route.findOne({ _id: value, isActive: true, kind: 'point_to_point' });
    const available = route?.orderedStops?.length === 2 && await Driver.exists({ isActive: true, availableSeats: { $gte: 1 }, activeRoute: value,
      direction: fromStop === 0 ? 'forward' : 'reverse', fromStopIndex: fromStop, toStopIndex: toStop });
    if (!available) return false;
    next = { step: 'seats', routeId: route._id, fromStop, toStop };
  } else if (action === 'region' && ['originRegion', 'destRegion'].includes(state.step) && getRegion(value)) {
    if (state.step === 'originRegion') next = { step: 'originPlace', nationwide: true, originRegion: value };
    else next = { step: 'destPlace', nationwide: true, originRegion: state.originRegion, originPlace: state.originPlace, destRegion: value };
  } else if (action === 'place' && ['originPlace', 'destPlace'].includes(state.step)) {
    const place = getPlace(value);
    const regionId = state.step === 'originPlace' ? state.originRegion : state.destRegion;
    if (!place || place.regionId !== regionId) return false;
    if (state.step === 'originPlace') next = { step: 'destRegion', nationwide: true, originRegion: state.originRegion, originPlace: value };
    else {
      if (!getPlace(state.originPlace) || value === state.originPlace) return false;
      next.destPlace = value;
      if (role === 'passenger') {
        const pair = await findPointRoute(state.originPlace, value);
        if (!pair) { next.noRoute = true; next.destPlace = undefined; }
        else Object.assign(next, { step: 'seats', routeId: pair.route._id, fromStop: pair.fromStopIndex, toStop: pair.toStopIndex, seats: undefined, noRoute: false });
      } else next = { ...next, step: 'seats', seats: undefined, noRoute: false };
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
    next.step = role === 'driver' ? 'fare' : 'seats';
    if (role === 'driver') { next.fare = undefined; next.fareAfterMessageId = message?.message_id; }
  } else if (action === 'activate' && state.step === 'review' && role === 'driver' && Number.isSafeInteger(state.fare) && state.fare >= 0 && state.fare <= 1000000000 && Number.isInteger(state.seats) && state.seats >= 1 && state.seats <= 12) {
    if (state.nationwide && (!getPlace(state.originPlace) || !getPlace(state.destPlace) || state.originPlace === state.destPlace)) return false;
    next.step = state.nationwide ? 'resolving' : 'creating';
  } else if (action === 'confirm' && state.step === 'seats' && role === 'passenger' && Number.isInteger(state.seats) && state.seats >= 1 && state.seats <= 12) {
    next.step = 'drivers';
  } else if (action === 'refresh' && state.step === 'drivers' && role === 'passenger') {
    next.step = 'drivers';
  } else if (action === 'page' && state.step === 'drivers' && role === 'passenger' && /^\d{1,6}$/.test(value || '')) {
    page = Number(value);
  } else if (action === 'pick' && state.step === 'drivers' && role === 'passenger' && isId(value)) {
    if (parts.length !== 4 && parts.length !== 6) return false;
    if (parts.length === 6) {
      if (!/^(?:0|[1-9]\d{0,9})$/.test(fare) || Number(fare) > 1000000000 || !validQuoteTag(user, token, value, fare, tag)) return false;
      next.quotedFare = Number(fare);
    }
    next.step = 'creating';
    next.fareQuoteVersion = 1;
    next.operation = state.orderId ? 'assign' : 'create';
    next.orderId = state.orderId || new mongoose.Types.ObjectId();
    next.selectedDriverId = value;
  } else return false;

  const updated = await setState(user, next, state);
  if (!updated) return false;
  if (next.step === 'resolving') { await resolveDriverRoute(updated, profile); return true; }
  if (next.step !== 'creating') { await renderState(updated, role, profile, page); return true; }
  if (role === 'passenger' && Number.isInteger(message?.message_id)) {
    try { await editMessageReplyMarkup('client', message.chat.id, message.message_id); }
    catch (error) { console.error('[BOT_MARKUP_ERROR]', { error: error.name }); }
  }
  try {
    if (role === 'driver') {
      await finishDriverConfiguration(updated, profile);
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
      await deliver('taxi', user.telegramId, 'Buyurtma rad etildi.', menu(role, profile));
    } else if (action === 'complete' && role === 'driver') {
      await booking.completeBooking({ orderId: id, driverId: profile._id });
      await deliver('taxi', user.telegramId, 'Safar yakunlandi.', menu(role, profile));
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
        } else if (role === 'driver' && user.botState?.step === 'resolving') {
          await resolveDriverRoute(user, profile);
        } else if (role === 'driver' && user.botState?.step === 'creating') {
          await recoverDriverClaim(user, profile);
        } else {
          const ok = parts[0] === 'b' ? await handleStateCallback(user, role, profile, parts, message) : parts[0] === 'o' ? await handleOrderCallback(user, role, profile, parts[1], parts[2]) : role === 'driver' && callback.data === 'm:route' && !user.botState?.step ? await startRouteConfiguration(user, profile, true) : false;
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
    if (profile) await deliver(bot, user.telegramId, 'Bosh menyu.', menu(role, profile));
    return;
  }
  const text = message.text || '';
  if (role === 'driver' && user.botState?.step === 'resolving') return resolveDriverRoute(user, profile);
  if (role === 'driver' && user.botState?.step === 'creating') {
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
    return deliver(bot, user.telegramId, contact ? `Yordam: ${plain(contact).slice(0, 200)}` : 'Yordam aloqasi hali sozlanmagan. Iltimos, xizmat operatoriga murojaat qiling.', menu(role, profile));
  }
  if (role === 'driver' && ['⚙️ Profil sozlamalari', 'Profil sozlamalari'].includes(text)) {
    const updated = await setState(user, { step: 'settings' });
    if (updated) return renderState(updated, role, profile);
    return deliver(bot, user.telegramId, 'Avvalgi so‘rov natijasi noma’lum. Qayta urinib ko‘ring.', menu(role, profile));
  }
  if (role === 'driver' && ['💰 Balans', 'Balans'].includes(text)) return deliver(bot, user.telegramId, 'Balans funksiyasi hali joriy qilinmagan.', menu(role, profile));
  if (text === 'Profilim') {
    const car = role === 'driver' ? `\nAvtomobil: ${label(profile.carModel)} ${label(profile.carNumber)}\nFaol: ${profile.isActive ? 'ha' : 'yo‘q'}\nBo‘sh o‘rin: ${profile.availableSeats}/${profile.totalSeats}` : '';
    return deliver(bot, user.telegramId, `Ism: ${plain(user.fullName)}\nTelefon: ${phone(user.phone)}${car}`, menu(role, profile));
  }
  if (text === 'Buyurtmalarim' || (role === 'driver' && text === 'Buyurtmalar tarixi')) return history(user, role, profile);
  if (role === 'driver' && text === 'Faol buyurtmalar') return history(user, role, profile, true);
  if (role === 'driver' && ['Yo‘nalishim', '🧭 Yo‘nalishim'].includes(text)) return showDriverRoute(user, profile);
  if (role === 'driver' && text === 'Avtomobilim') return showDriverCar(user, profile);
  if (role === 'driver' && ['Faollikni to‘xtatish', 'Ishni to‘xtatish', 'Ishni tugatish', '🔴 Ishni tugatish'].includes(text)) {
    if (user.botState?.step && !await clearState(user, user.botState)) return deliver(bot, user.telegramId, 'Sozlash holati o‘zgardi. Qayta urinib ko‘ring.', menu(role, profile));
    await Driver.updateOne({ _id: profile._id }, { $set: { isActive: false } });
    await deliver(bot, user.telegramId, 'Faollik to‘xtatildi. Mavjud buyurtmalar saqlanadi.', menu(role, { isActive: false }));
    return history(user, role, profile, true);
  }
  if (role === 'driver' && ['Faollashtirish', 'Ishni boshlash', '🟢 Ishni boshlash'].includes(text)) return startRouteConfiguration(user, profile);
  if (role === 'driver' && text === 'Yo‘nalishni sozlash') return startRouteConfiguration(user, profile);
  if (role === 'passenger' && (text === 'Buyurtma berish' || text === 'Taksi chaqirish')) {
    const updated = await setState(user, { step: 'choice' });
    if (!updated) return deliver(bot, user.telegramId, 'Avvalgi so‘rov natijasi noma’lum. Yordam xizmatiga murojaat qiling.', menu(role));
    return renderState(updated, role, profile);
  }
  if (/^\/start(?:@\w+)?(?:\s|$)/.test(text) || text === '/menu') return deliver(bot, user.telegramId, 'Bosh menyu.', menu(role, profile));
  if (role === 'driver' && user.botState?.step === 'fare') {
    const state = user.botState;
    if (!state.updatedAt || Date.now() - new Date(state.updatedAt).getTime() > 30 * 60 * 1000) return deliver(bot, user.telegramId, 'Tanlash eskirdi. Qaytadan boshlang.', menu(role, profile));
    const id = message.message_id;
    if (!Number.isSafeInteger(id) || id <= (state.fareAfterMessageId || 0)) return;
    if (!/^\d{1,10}$/.test(text.trim()) || Number(text.trim()) > 1000000000) return deliver(bot, user.telegramId, 'Narxni 0 dan 1 000 000 000 gacha butun son bilan kiriting.');
    const updated = await User.findOneAndUpdate({ _id: user._id, 'botState.step': 'fare', 'botState.nonce': state.nonce,
      $or: [{ lastFareMessageId: { $exists: false } }, { lastFareMessageId: { $lt: id } }] },
    { $set: { lastFareMessageId: id, botState: { ...stateData(state), step: 'review', fare: Number(text.trim()), nonce: nonce(), updatedAt: new Date() } } }, { new: true, runValidators: true });
    if (updated) await renderState(updated, role, profile);
    return;
  }
  if (user.botState?.step && user.botState.step !== 'offered') return renderState(user, role, profile);
  await deliver(bot, user.telegramId, 'Bosh menyudan tanlang.', menu(role, profile));
}