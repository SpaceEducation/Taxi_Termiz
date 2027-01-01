import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import User from '../src/models/User.js';
import Driver from '../src/models/Driver.js';
import Order from '../src/models/Order.js';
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
  for (const existing of [false, true]) {
    await t.test(existing ? 'existing driver profile' : 'new driver profile', async (t) => {
      let ended = false;
      let update;
      const session = {
        async withTransaction(fn) { await fn(); },
        async endSession() { ended = true; }
      };
      const user = { _id: 'u', role: 'driver', async save(options) { assert.equal(options.session, session); } };
      t.mock.method(mongoose, 'startSession', async () => session);
      t.mock.method(User, 'findOne', async (query, projection, options) => {
        assert.equal(options.session, session);
        return user;
      });
      t.mock.method(User, 'updateOne', async (query, value, options) => {
        assert.equal(options.session, session);
        update = { query, value };
      });
      t.mock.method(Driver, 'findOne', async (query, projection, options) => {
        assert.deepEqual(query, { userId: user._id });
        assert.equal(options.session, session);
        return existing ? { _id: 'd' } : null;
      });
      t.mock.method(Order, 'exists', (query) => {
        assert.deepEqual(query, { driverId: 'd', status: { $in: ['accepted', 'in_progress'] } });
        return { async session(value) { assert.equal(value, session); return null; } };
      });
      const updateDriver = t.mock.method(Driver, 'findOneAndUpdate', async (query, value, options) => {
        assert.deepEqual(query, { _id: 'd' });
        assert.equal(options.session, session);
        return { _id: 'd', ...value.$set };
      });
      const createDriver = t.mock.method(Driver, 'create', async (items, options) => {
        assert.equal(options.session, session);
        return [{ _id: 'd', ...items[0] }];
      });
      const res = response();
      await registerDriver({
        headers: { 'x-telegram-init-data': initData() },
        body: { firstName: 'Ali', lastName: 'Valiyev', phone: '+998901234567', carModel: 'Nexia', carNumber: '01 A 123 BC', carColor: 'Oq', totalSeats: 4 }
      }, res);
      assert.equal(res.code, 201);
      assert.deepEqual(update.query, { _id: 'u', 'registration.step': { $exists: true } });
      assert.equal(update.value.$set['registration.step'], 'complete');
      assert.equal(update.value.$set['registration.completed'], true);
      assert.equal(update.value.$set['registration.carModel'], 'Nexia');
      assert.equal(update.value.$set['registration.carNumber'], '01 A 123 BC');
      assert.equal(updateDriver.mock.callCount(), existing ? 1 : 0);
      assert.equal(createDriver.mock.callCount(), existing ? 0 : 1);
      assert.equal(ended, true);
    });
  }
});