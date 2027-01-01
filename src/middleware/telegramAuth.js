import { verifyTelegramInitData } from '../utils/telegram.js';
import { env } from '../config/env.js';

export function createTelegramAuth(role) {
  return (req, res, next) => {
    const initData = req.headers['x-telegram-init-data'];
    const botToken = role === 'driver' ? env.taxiBotToken : env.clientBotToken;
    if (!botToken) {
      res.status(503).json({ success: false, message: 'Bot konfiguratsiyasi mavjud emas' });
      return;
    }
    const telegramUser = verifyTelegramInitData(initData, botToken);
    if (!telegramUser) {
      res.status(401).json({ success: false, message: 'Telegram autentifikatsiyasi xato yoki eskirgan' });
      return;
    }
    req.telegramUser = telegramUser;
    req.requestedRole = role;
    next();
  };
}
