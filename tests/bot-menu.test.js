import test from 'node:test';
import assert from 'node:assert/strict';
import { getBotMenu, setBotMenu } from '../src/bots/botManager.js';

test('bot setup resets the menu to Telegram default and reads it back', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ ok: true, result: url.endsWith('/getChatMenuButton') ? { type: 'default' } : true }) };
  });
  await setBotMenu('test-token');
  assert.deepEqual(await getBotMenu('test-token'), { type: 'default' });
  assert.equal(requests.length, 2);
  assert.ok(requests[0].url.endsWith('/setChatMenuButton'));
  assert.deepEqual(requests[0].body, { menu_button: { type: 'default' } });
  assert.ok(requests[1].url.endsWith('/getChatMenuButton'));
  assert.deepEqual(requests[1].body, {});
});