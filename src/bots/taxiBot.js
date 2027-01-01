import User from '../models/User.js';
import Driver from '../models/Driver.js';
import { sendMessage } from './botManager.js';

export async function handleTaxiUpdate(update) {
  const message = update.message;
  if (!message) return;
  const chatId = message.chat.id;
  const telegramId = String(message.from.id);

  if (message.text === '/start') {
    await User.findOneAndUpdate({ telegramId, role: 'driver' }, { telegramId, role: 'driver' }, { upsert: true, new: true, setDefaultsOnInsert: true });
    await sendMessage('taxi', chatId, "Xush kelibsiz, haydovchi! Ro'yxatdan o'tish uchun telefon raqamingizni yuboring.", { reply_markup: { keyboard: [[{ text: 'Telefon raqamni yuborish', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true } });
    return;
  }

  if (message.contact?.phone_number) {
    await User.findOneAndUpdate({ telegramId, role: 'driver' }, { phone: message.contact.phone_number }, { upsert: true, new: true });
    const user = await User.findOne({ telegramId, role: 'driver' });
    await Driver.findOneAndUpdate({ userId: user._id }, { userId: user._id }, { upsert: true, setDefaultsOnInsert: true });
    await sendMessage('taxi', chatId, 'Telefon raqam qabul qilindi. Endi Mini App orqali ism-familiya va avtomobil ma\'lumotlarini to\'ldiring.', { reply_markup: { remove_keyboard: true } });
  }
}
