import User from '../models/User.js';
import Passenger from '../models/Passenger.js';
import Driver from '../models/Driver.js';

export async function authTelegram(req, res) {
  const role = req.body.role;
  if (!['driver', 'passenger'].includes(role)) return res.status(400).json({ success: false, message: 'role noto\'g\'ri' });
  const initData = req.headers['x-telegram-init-data'];
  const botToken = role === 'driver' ? (process.env.TAXI_BOT_TOKEN || process.env.BOT_TAXI) : (process.env.CLIENT_BOT_TOKEN || process.env.BOT_CLIENT);
  const { verifyTelegramInitData } = await import('../utils/telegram.js');
  const telegramUser = verifyTelegramInitData(initData, botToken);
  if (!telegramUser) return res.status(401).json({ success: false, message: 'Telegram autentifikatsiyasi yaroqsiz' });

  let user = await User.findOne({ telegramId: telegramUser.telegramId });
  if (user && user.role !== role) return res.status(409).json({ success: false, message: 'Bu Telegram foydalanuvchisi boshqa rolga biriktirilgan' });
  if (!user) {
    user = await User.create({ telegramId: telegramUser.telegramId, role, fullName: [telegramUser.firstName, telegramUser.lastName].filter(Boolean).join(' ').trim() });
  }
  if (role === 'passenger') await Passenger.findOneAndUpdate({ userId: user._id }, { userId: user._id, fullName: user.fullName }, { upsert: true, new: true });
  if (role === 'driver') await Driver.findOneAndUpdate({ userId: user._id }, { userId: user._id }, { upsert: true, new: true, setDefaultsOnInsert: true });

  res.json({ success: true, user: { id: user._id, telegramId: user.telegramId, role: user.role, fullName: user.fullName } });
}
