import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import User from '../src/models/User.js';
import Driver from '../src/models/Driver.js';
import { env } from '../src/config/env.js';
import { authTelegram, registerDriver } from '../src/controllers/authController.js';

const token = 'test-bot-token';
function initData() {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 44, first_name: 'Ali' }) });
  const data = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  params.set('hash', crypto.createHmac('sha256', secret).update(data).digest('hex'));
  return params.toString();
}
function response() {
  return { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
}

test('completed bot driver remains registered in Mini App without invented car color', async (t) => {
  const oldToken = env.taxiBotToken;
  env.taxiBotToken = token;
  t.after(() => { env.taxiBotToken = oldToken; });
  t.mock.method(User, 'findOne', async () => ({ _id: 'u', role: 'driver', fullName: 'Ali', phone: '+998901234567', registration: { completed: true } }));
  t.mock.method(Driver, 'findOne', async () => ({ carModel: 'Cobalt', carNumber: '01 A 123 BC', totalSeats: 4 }));
  const res = response();
  await authTelegram({ body: { role: 'driver' }, headers: { 'x-telegram-init-data': initData() } }, res);
  assert.equal(res.body.registered, true);
});

test('Mini App registration marks an existing bot conversation complete', async (t) => {
  const oldToken = env.taxiBotToken;
  env.taxiBotToken = token;
  t.after(() => { env.taxiBotToken = oldToken; });
  const user = { _id: 'u', role: 'driver', async save() {} };
  let update;
  t.mock.method(User, 'findOne', async () => user);
  t.mock.method(User, 'updateOne', async (query, value) => { update = { query, value }; });
  t.mock.method(Driver, 'findOneAndUpdate', async () => ({ carModel: 'Nexia', carNumber: '01 A 123 BC' }));
  const res = response();
  await registerDriver({
    headers: { 'x-telegram-init-data': initData() },
    body: { firstName: 'Ali', lastName: 'Valiyev', phone: '+998901234567', carModel: 'Nexia', carNumber: '01 A 123 BC', carColor: 'Oq', totalSeats: 4 }
  }, res);
  assert.equal(res.code, 201);
  assert.equal(update.value.$set['registration.completed'], true);
  assert.equal(update.value.$set['registration.carModel'], 'Nexia');
});