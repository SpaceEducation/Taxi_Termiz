import { env } from '../src/config/env.js';
import { setBotMenu } from '../src/bots/botManager.js';

if (!env.taxiBotToken || !env.clientBotToken) throw new Error('Bot tokenlari sozlanmagan');
if (!env.driverWebAppUrl?.startsWith('https://') || !env.clientWebAppUrl?.startsWith('https://')) throw new Error('Mini App HTTPS URL\lari sozlanmagan');

await setBotMenu(env.taxiBotToken, env.driverWebAppUrl, 'Haydovchi Mini App');
await setBotMenu(env.clientBotToken, env.clientWebAppUrl, 'Buyurtma berish');
console.log('Bot Web App menyulari sozlandi');
