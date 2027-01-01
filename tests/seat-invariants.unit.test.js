import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import User from '../src/models/User.js';
import Driver from '../src/models/Driver.js';
import Order from '../src/models/Order.js';
import Route from '../src/models/Route.js';
import { env } from '../src/config/env.js';
import { startRoute, endRoute } from '../src/controllers/driverController.js';
import { registerDriver } from '../src/controllers/authController.js';

const oid = () => new mongoose.Types.ObjectId();
const routeId = oid();
const driverId = oid();
const userId = oid();
const response = () => ({ status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });
const request = (body = {}) => ({ telegramUser: { telegramId: '44' }, body: { routeId: String(routeId), fromStopIndex: 0, toStopIndex: 2, ...body } });
const token = 'seat-tests-token';
function initData() {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 44, first_name: 'Ali' }) });
  const data = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  params.set('hash', crypto.createHmac('sha256', secret).update(data).digest('hex'));
  return params.toString();
}
const registerRequest = () => ({ headers: { 'x-telegram-init-data': initData() }, body: {
  firstName: 'Ali', lastName: 'Valiyev', phone: '+998901234567', carModel: 'Nexia', carNumber: '01 A 123 BC', carColor: 'Oq', totalSeats: 4
} });

function setup(t, { active = null, retry = false } = {}) {
  let ended = false; let writes = []; let saves = 0; let queries = 0;
  const user = { _id: userId, role: 'driver', async save(options) { assert.equal(options.session, session); saves++; } };
  const driver = { _id: driverId, userId, totalSeats: 4, availableSeats: 2 };
  const session = {
    async withTransaction(fn, options) {
      assert.equal(options.readConcern.level, 'snapshot');
      assert.equal(options.writeConcern.w, 'majority');
      if (retry) { await fn(); active = 'accepted'; }
      return fn();
    },
    async endSession() { ended = true; }
  };
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(User, 'findOne', async (filter, projection, options) => { assert.equal(options.session, session); return user; });
  t.mock.method(Driver, 'findOne', async (filter, projection, options) => { assert.equal(options.session, session); return driver; });
  t.mock.method(Route, 'findById', async (id, projection, options) => {
    assert.equal(options.session, session);
    return { _id: routeId, isActive: true, orderedStops: [{}, {}, {}] };
  });
  t.mock.method(Order, 'exists', (filter) => {
    assert.equal(filter.driverId, driverId);
    assert.deepEqual(filter.status.$in, ['accepted', 'in_progress']);
    return { async session(value) { assert.equal(value, session); queries++; return active ? { _id: oid() } : null; } };
  });
  t.mock.method(Driver, 'updateOne', async (filter, update, options) => {
    assert.equal(options.session, session); writes.push({ filter, update }); return { matchedCount: 1 };
  });
  t.mock.method(Driver, 'findOneAndUpdate', async (filter, update, options) => {
    assert.equal(options.session, session); writes.push({ filter, update }); return { ...driver, ...update.$set };
  });
  t.mock.method(User, 'updateOne', async (filter, update, options) => { assert.equal(options.session, session); });
  const oldToken = env.taxiBotToken; env.taxiBotToken = token;
  t.after(() => { env.taxiBotToken = oldToken; });
  return { get ended() { return ended; }, get writes() { return writes; }, get saves() { return saves; }, get queries() { return queries; } };
}

test('mock: start route validates bounds before writing', async (t) => {
  const state = setup(t);
  for (const body of [{ fromStopIndex: 3 }, { toStopIndex: 3 }, { fromStopIndex: 1, toStopIndex: 1 }]) {
    const res = response(); await startRoute(request(body), res); assert.equal(res.code, 400);
  }
  assert.equal(state.writes.length, 0);
  assert.equal(state.queries, 0);
  assert.equal(state.ended, true);
});

test('mock: route changes and seat resets reject both active statuses', async (t) => {
  for (const active of ['accepted', 'in_progress']) {
    await t.test(active, async (t) => {
      const state = setup(t, { active });
      for (const operation of [() => startRoute(request({ seats: 4 }), response()), () => endRoute(request(), response()), () => registerDriver(registerRequest(), response())]) {
        const res = await operation(); assert.equal(res.code, 409); assert.equal(res.body.success, false);
      }
      assert.equal(state.writes.length, 0);
      assert.equal(state.saves, 0);
      assert.equal(state.ended, true);
    });
  }
});

test('mock: successful route updates preserve unrelated fields and force a write', async (t) => {
  const state = setup(t);
  let res = response(); await startRoute(request(), res);
  assert.equal(res.body.success, true);
  assert.equal(res.body.activeRoute.direction, 'forward');
  assert.equal(state.writes[0].update.$inc.__v, 1);
  assert.deepEqual(state.writes[0].update.$unset, { fare: 1 });
  assert.equal('availableSeats' in state.writes[0].update.$set, false);
  res = response(); await startRoute(request({ fromStopIndex: 2, toStopIndex: 0, seats: 3 }), res);
  assert.equal(res.body.activeRoute.direction, 'reverse');
  assert.equal(state.writes[1].update.$set.availableSeats, 3);
  assert.deepEqual(state.writes[1].update.$unset, { fare: 1 });
  res = response(); await endRoute(request(), res);
  assert.equal(res.body.success, true);
  assert.deepEqual(state.writes[2].update.$unset, { activeRoute: 1, direction: 1, fromStopIndex: 1, toStopIndex: 1 });
  assert.equal(state.writes[2].update.$inc.__v, 1);
});

test('mock: re-registration preserves response shape and makes a transactional driver write', async (t) => {
  const state = setup(t);
  const res = response(); await registerDriver(registerRequest(), res);
  assert.equal(res.code, 201);
  assert.equal(res.body.registered, true);
  assert.equal(res.body.profile.availableSeats, 4);
  assert.equal(state.saves, 1);
  assert.equal(state.writes[0].update.$inc.__v, 1);
});

test('mock: retried transaction rechecks active orders after a conflicting acceptance', async (t) => {
  const state = setup(t, { retry: true });
  const res = response(); await startRoute(request({ seats: 4 }), res);
  assert.equal(res.code, 409);
  assert.equal(state.queries, 2);
  assert.deepEqual(state.writes[0].update.$unset, { fare: 1 });
  assert.equal(state.writes.length, 1);
  assert.equal(state.ended, true);
});

test('mock: first registration creates user and driver within the transaction', async (t) => {
  const oldToken = env.taxiBotToken; env.taxiBotToken = token;
  t.after(() => { env.taxiBotToken = oldToken; });
  let ended = false; let saved = false;
  const session = { async withTransaction(fn) { await fn(); }, async endSession() { ended = true; } };
  const user = { _id: userId, role: 'driver', async save(options) { assert.equal(options.session, session); saved = true; } };
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(User, 'findOne', async () => null);
  t.mock.method(User, 'create', async (items, options) => { assert.equal(options.session, session); return [user]; });
  t.mock.method(Driver, 'findOne', async () => null);
  t.mock.method(Driver, 'create', async (items, options) => { assert.equal(options.session, session); return [{ _id: driverId, ...items[0] }]; });
  t.mock.method(User, 'updateOne', async (filter, update, options) => { assert.equal(options.session, session); });
  const res = response(); await registerDriver(registerRequest(), res);
  assert.equal(res.code, 201);
  assert.equal(res.body.profile.availableSeats, 4);
  assert.equal(saved, true);
  assert.equal(ended, true);
});

test('mock: database errors propagate and the transaction session ends', async (t) => {
  const failure = new Error('transaction unavailable'); let ended = false;
  const session = { async withTransaction() { throw failure; }, async endSession() { ended = true; } };
  t.mock.method(mongoose, 'startSession', async () => session);
  let received;
  await endRoute(request(), response(), (error) => { received = error; });
  assert.equal(received, failure);
  assert.equal(ended, true);
});