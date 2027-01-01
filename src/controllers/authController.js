import User from '../models/User.js';
import Passenger from '../models/Passenger.js';
import Driver from '../models/Driver.js';
import { verifyTelegramInitData } from '../utils/telegram.js';
import { env } from '../config/env.js';
import { assertNoActiveDriverOrders, withDriverInvariantTransaction } from './driverController.js';

function normalizePhone(value) {
  return String(value || '').replace(/[^+0-9]/g, '');
}

function isValidPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 9 && digits.length <= 15;
}

async function verifyRequest(req, role) {
  const initData = req.headers['x-telegram-init-data'];
  const botToken = role === 'driver' ? env.taxiBotToken : env.clientBotToken;
  if (!botToken) throw Object.assign(new Error('Bot konfiguratsiyasi mavjud emas'), { status: 503 });
  const telegramUser = verifyTelegramInitData(initData, botToken);
  if (!telegramUser) throw Object.assign(new Error('Telegram autentifikatsiyasi yaroqsiz yoki eskirgan'), { status: 401 });
  return telegramUser;
}

export async function authTelegram(req, res) {
  const role = req.body?.role;
  if (!['driver', 'passenger'].includes(role)) {
    return res.status(400).json({ success: false, message: 'Rol noto‘g‘ri' });
  }

  let telegramUser;
  try {
    telegramUser = await verifyRequest(req, role);
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }

  let user = await User.findOne({ telegramId: telegramUser.telegramId });

  if (user && user.role !== role) {
    return res.status(409).json({ success: false, message: 'Bu Telegram foydalanuvchisi boshqa rolga biriktirilgan' });
  }

  if (!user) {
    user = await User.create({
      telegramId: telegramUser.telegramId,
      role,
      fullName: [telegramUser.firstName, telegramUser.lastName].filter(Boolean).join(' ').trim()
    });
  }

  let profile = null;
  let registered = false;

  if (role === 'driver') {
    profile = await Driver.findOne({ userId: user._id });
    registered = Boolean(profile?.carModel && profile?.carNumber && (profile?.carColor || user.registration?.completed) && profile?.totalSeats && user.phone);
  } else {
    profile = await Passenger.findOne({ userId: user._id });
    registered = Boolean(profile?.phone && (profile?.fullName || user.fullName));
  }

  res.json({
    success: true,
    registered,
    profile,
    user: { id: user._id, telegramId: user.telegramId, role: user.role, fullName: user.fullName, phone: user.phone }
  });
}

export async function registerDriver(req, res, next) {
  let telegramUser;
  try {
    telegramUser = await verifyRequest(req, 'driver');
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
  const { firstName, lastName, phone, carModel, carNumber, carColor, totalSeats } = req.body || {};
  const values = [firstName, lastName, phone, carModel, carNumber, carColor];
  if (values.some((value) => !String(value || '').trim())) {
    return res.status(400).json({ success: false, message: 'Barcha majburiy maydonlarni to‘ldiring' });
  }
  if (!isValidPhone(normalizePhone(phone))) {
    return res.status(400).json({ success: false, message: 'Telefon raqam noto‘g‘ri formatda' });
  }
  if (!/^[A-ZА-ЯЁ0-9\s-]{5,12}$/iu.test(String(carNumber).trim().toUpperCase())) {
    return res.status(400).json({ success: false, message: 'Avtomobil davlat raqami noto‘g‘ri formatda' });
  }
  const seats = Number(totalSeats);
  if (!Number.isInteger(seats) || seats < 1 || seats > 12) {
    return res.status(400).json({ success: false, message: 'O‘rindiqlar soni 1 dan 12 gacha bo‘lishi kerak' });
  }

  try {
    const result = await withDriverInvariantTransaction(async (session) => {
      let user = await User.findOne({ telegramId: telegramUser.telegramId }, null, { session });
      if (user && user.role !== 'driver') throw Object.assign(new Error('Bu Telegram foydalanuvchisi yo‘lovchi roliga biriktirilgan'), { status: 409 });
      if (!user) [user] = await User.create([{ telegramId: telegramUser.telegramId, role: 'driver' }], { session });

      const existing = await Driver.findOne({ userId: user._id }, null, { session });
      if (existing) await assertNoActiveDriverOrders(existing._id, session);
      const fields = { userId: user._id, carModel: String(carModel).trim(), carNumber: String(carNumber).trim().toUpperCase(), carColor: String(carColor).trim(), totalSeats: seats, availableSeats: seats };
      let driver;
      if (existing) {
        // A non-no-op write forces a conflict with concurrent seat reservations.
        driver = await Driver.findOneAndUpdate({ _id: existing._id }, { $set: fields, $inc: { __v: 1 } }, { new: true, session });
        if (!driver) throw Object.assign(new Error('Haydovchi topilmadi'), { status: 404 });
      } else {
        [driver] = await Driver.create([fields], { session });
      }

      user.fullName = `${String(firstName).trim()} ${String(lastName).trim()}`.trim();
      user.phone = normalizePhone(phone);
      await user.save({ session });

      // An in-progress bot conversation must not later overwrite a completed Mini App profile.
      await User.updateOne({ _id: user._id, 'registration.step': { $exists: true } }, {
        $set: { 'registration.step': 'complete', 'registration.completed': true, 'registration.carModel': driver.carModel, 'registration.carNumber': driver.carNumber }
      }, { session });
      return { user, driver };
    });
    const { user, driver } = result;
    return res.status(201).json({ success: true, registered: true, user: { id: user._id, role: user.role, fullName: user.fullName, phone: user.phone }, profile: driver });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, message: error.message });
    if (next) return next(error);
    throw error;
  }
}

export async function registerPassenger(req, res) {
  let telegramUser;
  try {
    telegramUser = await verifyRequest(req, 'passenger');
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
  const { firstName, lastName, phone } = req.body || {};
  if (!String(firstName || '').trim() || !String(lastName || '').trim() || !String(phone || '').trim()) {
    return res.status(400).json({ success: false, message: 'Ism, familiya va telefon majburiy' });
  }
  const normalizedPhone = normalizePhone(phone);
  if (!isValidPhone(normalizedPhone)) {
    return res.status(400).json({ success: false, message: 'Telefon raqam noto‘g‘ri formatda' });
  }

  let user = await User.findOne({ telegramId: telegramUser.telegramId });
  if (user && user.role !== 'passenger') return res.status(409).json({ success: false, message: 'Bu Telegram foydalanuvchisi haydovchi roliga biriktirilgan' });
  if (!user) user = await User.create({ telegramId: telegramUser.telegramId, role: 'passenger' });

  user.fullName = `${String(firstName).trim()} ${String(lastName).trim()}`.trim();
  user.phone = normalizedPhone;
  await user.save();

  const passenger = await Passenger.findOneAndUpdate(
    { userId: user._id },
    { $set: { userId: user._id, fullName: user.fullName, phone: normalizedPhone } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

  await User.updateOne({ _id: user._id, 'registration.step': { $exists: true } }, {
    $set: { 'registration.step': 'complete', 'registration.completed': true }
  });

  res.status(201).json({ success: true, registered: true, user: { id: user._id, role: user.role, fullName: user.fullName, phone: user.phone }, profile: passenger });
}
