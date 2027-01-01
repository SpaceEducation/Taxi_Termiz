import { env, validateRequiredEnv } from '../config/env.js';

validateRequiredEnv({ requireBots: false });

async function apiRequest(token, method, payload) {
  if (!token) throw new Error('Telegram bot token mavjud emas');
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(`Telegram API so'rovini bajarib bo'lmadi: ${method}`);
  return data.result;
}

export async function sendMessage(bot, chatId, text, extra = {}) {
  const token = bot === 'taxi' ? env.taxiBotToken : env.clientBotToken;
  return apiRequest(token, 'sendMessage', { chat_id: chatId, text, ...extra });
}

export async function answerCallbackQuery(bot, callbackQueryId, text) {
  const token = bot === 'taxi' ? env.taxiBotToken : env.clientBotToken;
  return apiRequest(token, 'answerCallbackQuery', { callback_query_id: callbackQueryId, ...(text ? { text } : {}) });
}

export async function editMessageReplyMarkup(bot, chatId, messageId, replyMarkup = { inline_keyboard: [] }) {
  const token = bot === 'taxi' ? env.taxiBotToken : env.clientBotToken;
  return apiRequest(token, 'editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: replyMarkup });
}

export async function setWebhook(token, url, secretToken) {
  return apiRequest(token, 'setWebhook', { url, secret_token: secretToken, allowed_updates: ['message', 'callback_query'] });
}

export async function deleteWebhook(token) {
  return apiRequest(token, 'deleteWebhook', { drop_pending_updates: false });
}

export async function getWebhookInfo(token) {
  return apiRequest(token, 'getWebhookInfo', {});
}

export async function setBotMenu(token) {
  return apiRequest(token, 'setChatMenuButton', {
    menu_button: { type: 'default' }
  });
}

export async function getBotMenu(token) {
  return apiRequest(token, 'getChatMenuButton', {});
}

export { apiRequest };
