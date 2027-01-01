import { env } from '../src/config/env.js';
import { deleteWebhook } from '../src/bots/botManager.js';

if (!env.taxiBotToken || !env.clientBotToken) throw new Error('Bot tokenlari sozlanmagan');
await deleteWebhook(env.taxiBotToken);
await deleteWebhook(env.clientBotToken);
console.log('Ikkala webhook o\chirildi');
