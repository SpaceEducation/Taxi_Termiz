import { env } from '../src/config/env.js';
import { setWebhook } from '../src/bots/botManager.js';

if (!env.taxiBotToken || !env.clientBotToken) throw new Error('Bot tokenlari sozlanmagan');
if (!env.taxiWebhookUrl?.startsWith('https://') || !env.clientWebhookUrl?.startsWith('https://')) throw new Error('TAXI_WEBHOOK_URL va CLIENT_WEBHOOK_URL HTTPS bo\lishi kerak');

await setWebhook(env.taxiBotToken, env.taxiWebhookUrl, env.taxiWebhookSecret);
await setWebhook(env.clientBotToken, env.clientWebhookUrl, env.clientWebhookSecret);
console.log('Ikkala webhook muvaffaqiyatli ulandi');
