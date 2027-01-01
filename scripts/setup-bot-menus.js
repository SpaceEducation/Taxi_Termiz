import { env } from '../src/config/env.js';
import { getBotMenu, setBotMenu } from '../src/bots/botManager.js';

if (!env.taxiBotToken || !env.clientBotToken) throw new Error('Bot tokenlari sozlanmagan');

const bots = [
	{ name: 'Haydovchi', token: env.taxiBotToken },
	{ name: 'Yo‘lovchi', token: env.clientBotToken }
];

const results = await Promise.allSettled(bots.map(async ({ name, token }) => {
	await setBotMenu(token);
	const menu = await getBotMenu(token);
	if (menu?.type !== 'default' && menu?.type !== 'commands') throw new Error('Telegram menyusi yangilanmadi');
	console.log(`${name} boti: Mini App menyusi olib tashlandi (${menu.type})`);
}));

for (const [index, result] of results.entries()) {
	if (result.status === 'rejected') console.error(`${bots[index].name} boti menyusini yangilab bo‘lmadi`);
}
if (results.some((result) => result.status === 'rejected')) process.exitCode = 1;
