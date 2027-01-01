import User from '../models/User.js';
import Passenger from '../models/Passenger.js';
import { sendMessage } from './botManager.js';

export async function handleClientUpdate(update) {
  const message = update.message;
  if (!message) return;
  const chatId = message.chat.id;
  const telegramId = String(message.from.id);

  if (message.text === '/start') {
    await User.findOneAndUpdate({ telegramId, role: 'passenger' }, { telegramId, role: 'passenger' }, { upsert: true, new: true, setDefaultsOnInsert: true });
    await sendMessage('client', chatId, "Xush kelibsiz! Buyurtma berish uchun telefon raqamingizni yuboring.", { reply_markup: { keyboard: [[{ text: 'Telefon raqamni yuborish', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true } });
    return;
  }

  if (message.contact?.phone_number) {
    await User.findOneAndUpdate({ telegramId, role: 'passenger' }, { phone: message.contact.phone_number }, { upsert: true, new: true });
    const user = await User.findOne({ telegramId, role: 'passenger' });
    await Passenger.findOneAndUpdate({ userId: user._id }, { userId: user._id, phone: message.contact.phone_number }, { upsert: true, setDefaultsOnInsert: true });
    await sendMessage('client', chatId, 'Telefon raqam saqlandi. Mini App orqali manzillaringizni tanlang.', { reply_markup: { remove_keyboard: true } });
  }
}
