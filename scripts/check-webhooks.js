import { env } from '../src/config/env.js';
import { getWebhookInfo } from '../src/bots/botManager.js';

for (const [name, token] of [['taxi', env.taxiBotToken], ['client', env.clientBotToken]]) {
  if (!token) throw new Error(`${name} bot tokeni sozlanmagan`);
  const info = await getWebhookInfo(token);
  console.log(`${name}:`, JSON.stringify({ url: info.url, pending_update_count: info.pending_update_count, has_custom_certificate: info.has_custom_certificate }));
}
