import User from '../models/User.js';
import Driver from '../models/Driver.js';
import Passenger from '../models/Passenger.js';
import { sendMessage } from './botManager.js';

const NAME_BUTTON = 'Telegram ismimdan foydalanish';
const PROFILE_BUTTON = 'Profilim';
const keyboard = (rows) => ({ reply_markup: { keyboard: rows, resize_keyboard: true } });
const removeKeyboard = { reply_markup: { remove_keyboard: true } };

// Registration progress belongs to the existing User document, not server memory.
export function createRegistrationHandler({ UserModel, DriverModel, PassengerModel, send }) {
  async function findOrCreateUser(telegramId, role) {
    try {
      return await UserModel.findOneAndUpdate(
        { telegramId }, { $setOnInsert: { telegramId, role } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    } catch (error) {
      if (error.code !== 11000) throw error;
      const user = await UserModel.findOne({ telegramId });
      if (!user) throw error;
      return user;
    }
  }

  async function initialize(user, role, profile) {
    if (user.registration?.step) return user;
    const fullName = user.fullName || (role === 'passenger' ? profile?.fullName : '') || '';
    const phone = user.phone || (role === 'passenger' ? profile?.phone : '') || '';
    const carModel = role === 'driver' ? profile?.carModel : undefined;
    const carNumber = role === 'driver' ? profile?.carNumber : undefined;
    const step = !fullName ? 'name' : !phone ? 'phone' : role === 'driver' && !carModel ? 'carModel' : role === 'driver' && !carNumber ? 'carNumber' : 'complete';
    const fields = { 'registration.step': step, 'registration.completed': false };
    if (fullName && !user.fullName) fields.fullName = fullName;
    if (phone && !user.phone) fields.phone = phone;
    if (carModel) fields['registration.carModel'] = carModel;
    if (carNumber) fields['registration.carNumber'] = carNumber;
    return await UserModel.findOneAndUpdate(
      { _id: user._id, 'registration.step': { $exists: false } },
      { $set: fields }, { new: true }
    ) || await UserModel.findOne({ _id: user._id });
  }

  async function syncProfile(user, role) {
    const complete = user.registration.step === 'complete';
    if (role === 'passenger') {
      const fields = {};
      if (user.fullName) fields.fullName = user.fullName;
      if (user.phone) fields.phone = user.phone;
      if (Object.keys(fields).length) {
        await PassengerModel.findOneAndUpdate(
          { userId: user._id }, { $set: fields, $setOnInsert: { userId: user._id } },
          { upsert: complete, new: true, setDefaultsOnInsert: true, runValidators: true }
        );
      }
    } else if (complete) {
      await DriverModel.findOneAndUpdate(
        { userId: user._id },
        { $set: { carModel: user.registration.carModel, carNumber: user.registration.carNumber }, $setOnInsert: { userId: user._id } },
        { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true }
      );
    }
    if (complete && !user.registration.completed) {
      user = await UserModel.findOneAndUpdate(
        { _id: user._id, 'registration.step': 'complete' },
        { $set: { 'registration.completed': true } }, { new: true }
      );
    }
    return user;
  }

  async function prompt(bot, chatId, user, role) {
    switch (user.registration.step) {
      case 'name':
        return send(bot, chatId, 'Ism va familiyangizni yozing yoki Telegram ismingizdan foydalaning.', keyboard([[{ text: NAME_BUTTON }]]));
      case 'phone':
        return send(bot, chatId, 'O‘z telefon raqamingizni quyidagi tugma orqali yuboring.', keyboard([[{ text: 'Telefon raqamimni yuborish', request_contact: true }]]));
      case 'carModel':
        return send(bot, chatId, 'Avtomobil rusumini yozing. Masalan: Cobalt.', removeKeyboard);
      case 'carNumber':
        return send(bot, chatId, 'Avtomobil davlat raqamini yozing. Masalan: 01 A 123 BC.', removeKeyboard);
      case 'complete': {
        if (!user.registration.completed) throw new Error('Registration profile was not saved');
        const label = role === 'driver' ? 'Haydovchi' : 'Yo‘lovchi';
        return send(bot, chatId, `${label} sifatida ro‘yxatdan o‘tgansiz. Profilingizni ko‘rishingiz mumkin.`, keyboard([[{ text: PROFILE_BUTTON }]]));
      }
      default:
        throw new Error('Unknown registration step');
    }
  }

  return async function handleRegistration(update, role) {
    const message = update.message;
    if (!message?.from?.id || message.chat?.type !== 'private' || !Number.isInteger(message.message_id)) return;
    const bot = role === 'driver' ? 'taxi' : 'client';
    const chatId = message.chat.id;
    let user = await findOrCreateUser(String(message.from.id), role);
    if (user.role !== role) {
      await send(bot, chatId, 'Bu Telegram akkaunti boshqa rolga biriktirilgan. Mavjud profilingiz saqlanib qoldi.', removeKeyboard);
      return;
    }
    const Profile = role === 'driver' ? DriverModel : PassengerModel;
    const profile = await Profile.findOne({ userId: user._id });
    user = await initialize(user, role, profile);

    // Finished profiles can be edited in the existing Mini App without being overwritten here.
    if (user.registration.completed && user.registration.step === 'complete') {
      if (message.text === PROFILE_BUTTON) {
        const current = await Profile.findOne({ userId: user._id });
        if (!current) {
          await send(bot, chatId, 'Profil topilmadi. Yordam xizmatiga murojaat qiling.', removeKeyboard);
          return;
        }
        const car = role === 'driver' ? `\nAvtomobil: ${current.carModel || '—'}\nDavlat raqami: ${current.carNumber || '—'}` : '';
        await send(bot, chatId, `Ism: ${user.fullName || '—'}\nTelefon: ${user.phone || '—'}${car}`, keyboard([[{ text: PROFILE_BUTTON }]]));
      } else {
        await prompt(bot, chatId, user, role);
      }
      return;
    }

    const step = user.registration.step;
    const start = /^\/start(?:@\w+)?(?:\s|$)/.test(message.text || '');
    if (step !== 'complete' && !start && message.message_id > (user.registration.lastMessageId || 0)) {
      const fields = { 'registration.lastMessageId': message.message_id };
      let error;
      if (step === 'name') {
        const name = message.text === NAME_BUTTON
          ? [message.from.first_name, message.from.last_name].filter(Boolean).join(' ').trim()
          : (message.text || '').trim();
        if (name.length < 2 || name.length > 120 || name.startsWith('/')) error = 'Ism 2 dan 120 ta belgigacha bo‘lishi kerak.';
        else Object.assign(fields, {
          fullName: name,
          'registration.step': !user.phone ? 'phone' : role === 'passenger' ? 'complete' : !user.registration.carModel ? 'carModel' : !user.registration.carNumber ? 'carNumber' : 'complete'
        });
      } else if (step === 'phone') {
        const contact = message.contact;
        const phone = String(contact?.phone_number || '').replace(/[^+0-9]/g, '');
        const digits = phone.replace(/\D/g, '');
        if (!contact || String(contact.user_id || '') !== String(message.from.id) || digits.length < 9 || digits.length > 15 || !/^\+?\d+$/.test(phone)) {
          error = 'Faqat o‘zingizning telefon raqamingizni tugma orqali yuboring.';
        } else Object.assign(fields, {
          phone,
          'registration.step': role === 'passenger' ? 'complete' : !user.registration.carModel ? 'carModel' : !user.registration.carNumber ? 'carNumber' : 'complete'
        });
      } else if (step === 'carModel') {
        const model = (message.text || '').trim();
        if (!model || model.length > 80 || model.startsWith('/')) error = 'Avtomobil rusumini 1 dan 80 ta belgigacha kiriting.';
        else Object.assign(fields, { 'registration.carModel': model, 'registration.step': user.registration.carNumber ? 'complete' : 'carNumber' });
      } else if (step === 'carNumber') {
        const number = (message.text || '').trim().toUpperCase();
        if (!/^[A-ZА-ЯЁ0-9\s-]{5,12}$/iu.test(number)) error = 'Davlat raqami noto‘g‘ri. Qayta kiriting.';
        else Object.assign(fields, { 'registration.carNumber': number, 'registration.step': 'complete' });
      }
      if (error) {
        await send(bot, chatId, error);
      } else {
        user = await UserModel.findOneAndUpdate(
          { _id: user._id, 'registration.step': step, $or: [{ 'registration.lastMessageId': { $exists: false } }, { 'registration.lastMessageId': { $lt: message.message_id } }] },
          { $set: fields }, { new: true, runValidators: true }
        ) || await UserModel.findOne({ _id: user._id });
      }
    }

    user = await syncProfile(user, role);
    await prompt(bot, chatId, user, role);
  };
}

export const handleRegistration = createRegistrationHandler({ UserModel: User, DriverModel: Driver, PassengerModel: Passenger, send: sendMessage });