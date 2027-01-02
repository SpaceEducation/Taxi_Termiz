import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Order from '../src/models/Order.js';
import NotificationOutbox from '../src/models/NotificationOutbox.js';
import { expireSelectedOrder } from '../src/services/bookingService.js';
import { createExpiryRunner } from '../src/services/expiryService.js';

const oid = () => new mongoose.Types.ObjectId();

test('expiration writes offer identity in the same transaction and propagates insert failure', async (t) => {
  const orderId = oid(); const driverId = oid(); const deadline = new Date(Date.now() - 1000);
  let aborted = false; let failed = false; let updated = true;
  const session = { async withTransaction(fn, options) {
    assert.equal(options.writeConcern.w, 'majority');
    try { await fn(); } catch (error) { aborted = true; throw error; }
  }, async endSession() {} };
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(Order, 'findOne', () => ({ session: async () => ({ driverId, offerExpiresAt: deadline }) }));
  t.mock.method(Order, 'findOneAndUpdate', async (filter, update, options) => {
    assert.equal(options.session, session);
    assert.equal(filter.driverId, driverId);
    assert.equal(filter.offerExpiresAt, deadline);
    assert.equal(update.$addToSet.excludedDriverIds, driverId);
    return updated ? { _id: orderId } : null;
  });
  const create = t.mock.method(NotificationOutbox, 'create', async ([event], options) => {
    assert.equal(options.session, session);
    assert.equal(event._id, `${orderId}:${driverId}:${deadline.getTime()}`);
    assert.equal(event.orderId, orderId);
    assert.equal(event.status, 'pending');
    if (failed) throw new Error('insert failed');
  });
  assert.ok(await expireSelectedOrder({ orderId }));
  failed = true;
  await assert.rejects(expireSelectedOrder({ orderId }), /insert failed/);
  assert.equal(aborted, true);
  updated = false;
  assert.equal(await expireSelectedOrder({ orderId }), null);
  assert.equal(create.mock.callCount(), 2);
});

function fixture() {
  let clock = new Date('2027-01-01T00:00:00Z');
  let tokens = 0; let active = true; let shouldFail = false; let sent = 0;
  const events = [];
  const outbox = {
    async findOneAndUpdate(filter, update, options) {
      assert.equal(options.writeConcern.w, 'majority');
      const current = filter.$or[0].nextAttemptAt.$lte;
      const event = events.find((e) => (e.status === 'pending' && e.nextAttemptAt <= current) || (e.status === 'processing' && e.leaseUntil <= current));
      if (!event) return null;
      Object.assign(event, update.$set); event.attempts++;
      return { ...event };
    },
    async updateOne(filter, update, options) {
      assert.equal(options.writeConcern.w, 'majority');
      const event = events.find((e) => e._id === filter._id && e.status === filter.status && e.leaseToken === filter.leaseToken);
      if (!event) return { modifiedCount: 0 };
      Object.assign(event, update.$set);
      for (const key of Object.keys(update.$unset || {})) delete event[key];
      return { modifiedCount: 1 };
    }
  };
  const deps = {
    getExpiring: async ({ limit }) => { assert.equal(limit, 50); return []; },
    outbox,
    orders: { findById: async () => ({ passengerId: 'p' }), findOne: async (filter) => {
      assert.equal(filter.status, 'pending'); assert.equal(filter.driverId, null); return active ? {} : null;
    } },
    passengers: { findById: async () => ({ userId: 'u' }) },
    users: { findById: async () => ({ telegramId: '123' }) },
    send: async (bot, chat, text, extra) => {
      assert.equal(bot, 'client'); assert.equal(chat, '123');
      assert.equal(extra.reply_markup.inline_keyboard[0][0].callback_data, 'o:choose:order');
      sent++;
      if (shouldFail) throw new Error('offline');
    },
    now: () => new Date(clock), token: () => `token${++tokens}`
  };
  return { deps, events, add: (overrides = {}) => {
    const event = { _id: `event${events.length}`, orderId: 'order', status: 'pending', attempts: 0, nextAttemptAt: new Date(clock), ...overrides };
    events.push(event); return event;
  }, advance: (ms) => { clock = new Date(clock.getTime() + ms); },
  active: (v) => { active = v; }, fail: (v) => { shouldFail = v; }, sent: () => sent };
}

test('failed Telegram sends retry later and never mark delivered prematurely', async () => {
  const f = fixture(); const event = f.add(); const run = createExpiryRunner(f.deps);
  f.fail(true);
  assert.equal((await run()).notificationErrors, 1);
  assert.equal(event.status, 'pending');
  assert.equal(event.attempts, 1);
  assert.equal((await run()).claimed, 0);
  f.advance(60_000); f.fail(false);
  assert.equal((await run()).delivered, 1);
  assert.equal(event.status, 'delivered');
  assert.equal(f.sent(), 2);
});

test('suppresses changed orders, recovers expired leases, and fences stale owners', async () => {
  const f = fixture(); const event = f.add(); const run = createExpiryRunner(f.deps);
  f.active(false);
  assert.equal((await run()).suppressed, 1);
  assert.equal(event.status, 'suppressed'); assert.equal(f.sent(), 0);
  const abandoned = f.add({ status: 'processing', leaseToken: 'old', leaseUntil: new Date('2026-12-31T23:59:59Z') });
  f.active(true);
  assert.equal((await run()).delivered, 1);
  assert.equal(abandoned.status, 'delivered');
  assert.equal((await f.deps.outbox.updateOne({ _id: abandoned._id, status: 'processing', leaseToken: 'old' }, { $set: { status: 'pending' } }, { writeConcern: { w: 'majority' } })).modifiedCount, 0);
});

test('concurrent sweeps share atomic claims and each invocation is bounded', async () => {
  const f = fixture();
  for (let i = 0; i < 45; i++) f.add();
  const run = createExpiryRunner(f.deps);
  const results = await Promise.all([run(), run()]);
  assert.equal(results[0].claimed, 20); assert.equal(results[1].claimed, 20);
  assert.equal(f.sent(), 40);
  assert.equal(f.events.filter((e) => e.status === 'pending').length, 5);
  assert.equal((await run()).delivered, 5);
});

test('expiry candidates are handled individually and lost claims are not marked delivered', async () => {
  const f = fixture(); const event = f.add();
  f.deps.getExpiring = async ({ limit }) => {
    assert.equal(limit, 50);
    return [{ _id: 'changed' }, { _id: 'expired' }, { _id: 'error' }];
  };
  f.deps.expire = async ({ orderId }) => {
    if (orderId === 'error') throw new Error('transaction failed');
    return orderId === 'expired' ? {} : null;
  };
  f.deps.send = async () => { event.leaseToken = 'new-owner'; };
  const result = await createExpiryRunner(f.deps)();
  assert.equal(result.scanned, 3);
  assert.equal(result.expired, 1);
  assert.equal(result.expiryErrors, 1);
  assert.equal(result.lostLeases, 1);
  assert.equal(result.delivered, 0);
  assert.equal(event.status, 'processing');
});

function bookingFixture(type, recipient, overrides = {}) {
  const f = fixture();
  const deadline = new Date('2027-01-01T00:01:00Z');
  let order = { _id: 'order', passengerId: 'p', driverId: 'd', routeId: 'r', botManaged: true,
    status: ['accepted', 'cancelled', 'completed'].includes(type) ? type : 'pending',
    offerExpiresAt: deadline, excludedDriverIds: [], fromStop: 0, toStop: 1, seats: 2 };
  if (type === 'rejected') order = { ...order, driverId: null, excludedDriverIds: ['d'] };
  let passengerUser = { role: 'passenger', telegramId: '101', fullName: 'Passenger', phone: '+998901234567' };
  let driverUser = { role: 'driver', telegramId: '202', fullName: 'Driver', phone: '+998907654321' };
  const messages = [];
  f.deps.orders = { findById: async () => ({ ...order }), findOne: async (filter) => {
    const same = (a, b) => String(a) === String(b);
    if (filter.botManaged && !order.botManaged) return null;
    if (filter.passengerId && !same(order.passengerId, filter.passengerId)) return null;
    if (filter.status !== order.status || !same(order.driverId, filter.driverId)) return null;
    if (filter.offerExpiresAt && (+order.offerExpiresAt !== +filter.offerExpiresAt.$eq || !(order.offerExpiresAt > filter.offerExpiresAt.$gt))) return null;
    if (filter.excludedDriverIds && JSON.stringify(order.excludedDriverIds) !== JSON.stringify(filter.excludedDriverIds)) return null;
    return order;
  } };
  f.deps.passengers = { findById: async () => ({ userId: 'pu' }) };
  f.deps.drivers = { findById: async () => ({ userId: 'du', carModel: 'Car', carNumber: '123' }) };
  f.deps.routes = { findById: async () => ({ name: 'Route', orderedStops: [{ name: 'From' }, { name: 'To' }] }) };
  f.deps.users = { findById: async (id) => id === 'pu' ? passengerUser : driverUser };
  f.deps.send = async (...args) => { messages.push(args); };
  const event = f.add({ type, recipient, driverId: 'd', offerExpiresAt: deadline,
    ...(type === 'rejected' ? { excludedDriverIds: ['d'] } : {}), ...overrides });
  return { ...f, event, messages, order: (fields) => { order = { ...order, ...fields }; },
    passenger: (fields) => { passengerUser = { ...passengerUser, ...fields }; },
    driver: (fields) => { driverUser = { ...driverUser, ...fields }; } };
}

test('booking notifications target the correct private parties with current callbacks', async () => {
  const cases = [
    ['offer', 'driver', 'taxi', '202', null, 'accept'],
    ['accepted', 'driver', 'taxi', '202', '+998901234567', 'contact'],
    ['accepted', 'passenger', 'client', '101', '+998907654321', 'contact'],
    ['rejected', 'passenger', 'client', '101', null, 'choose'],
    ['cancelled', 'driver', 'taxi', '202', null, null],
    ['cancelled', 'passenger', 'client', '101', null, null],
    ['completed', 'driver', 'taxi', '202', null, null],
    ['completed', 'passenger', 'client', '101', null, null]
  ];
  for (const [type, role, bot, chat, sharedPhone, action] of cases) {
    const f = bookingFixture(type, role);
    assert.equal((await createExpiryRunner(f.deps)()).delivered, 1, `${type}:${role}`);
    const [sentBot, sentChat, text, extra] = f.messages[0];
    assert.equal(sentBot, bot); assert.equal(sentChat, chat);
    if (sharedPhone) assert.ok(text.includes(sharedPhone));
    else assert.doesNotMatch(text, /99890/);
    if (type === 'offer') assert.match(text, /📞 Telefon: 🔒 qabul qilgandan keyin ochiladi/);
    if (type === 'accepted' && role === 'passenger') assert.match(text, /HAYDOVCHI SIZNI QABUL QILDI[\s\S]*📞 Telefon:/);
    const ownPhone = role === 'driver' ? '+998907654321' : '+998901234567';
    assert.ok(!text.includes(ownPhone));
    if (action) assert.ok(extra.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === `o:${action}:order`));
    if (type === 'completed') {
      assert.equal(text, 'Safar yakunlandi.');
      assert.deepEqual(extra, {});
      assert.equal(f.messages.length, 1);
      assert.equal(f.event.status, 'delivered');
    }
  }
});

test('booking events suppress stale state and reject wrong-role and group recipients', async () => {
  for (const [type, role, changed] of [
    ['offer', 'driver', { driverId: 'other' }],
    ['offer', 'driver', { offerExpiresAt: new Date('2026-01-01') }],
    ['accepted', 'passenger', { status: 'cancelled' }],
    ['accepted', 'driver', { driverId: 'other' }],
    ['rejected', 'passenger', { excludedDriverIds: ['d', 'other'] }],
    ['rejected', 'passenger', { driverId: 'other' }],
    ['cancelled', 'driver', { botManaged: false }],
    ['completed', 'driver', { status: 'accepted' }],
    ['completed', 'passenger', { status: 'cancelled' }],
    ['completed', 'driver', { driverId: 'other' }],
    ['completed', 'passenger', { driverId: 'other' }],
    ['completed', 'passenger', { botManaged: false }]
  ]) {
    const f = bookingFixture(type, role); f.order(changed);
    assert.equal((await createExpiryRunner(f.deps)()).suppressed, 1, type);
    assert.equal(f.messages.length, 0);
  }
  for (const change of [{ role: 'passenger' }, { telegramId: '-123' }]) {
    const f = bookingFixture('offer', 'driver'); f.driver(change);
    assert.equal((await createExpiryRunner(f.deps)()).notificationErrors, 1);
    assert.equal(f.event.status, 'pending'); assert.equal(f.messages.length, 0);
  }
});

test('booking events recheck state after rendering and fence expired delivery leases', async () => {
  const stale = bookingFixture('accepted', 'driver');
  stale.deps.users.findById = async (id) => {
    stale.order({ status: 'cancelled' });
    return id === 'pu' ? { role: 'passenger', telegramId: '101' } : { role: 'driver', telegramId: '202' };
  };
  assert.equal((await createExpiryRunner(stale.deps)()).suppressed, 1);
  assert.equal(stale.messages.length, 0);
  const lost = bookingFixture('offer', 'driver');
  const update = lost.deps.outbox.updateOne;
  lost.deps.outbox.updateOne = async (filter, ...rest) => filter.leaseUntil ? { matchedCount: 0, modifiedCount: 0 } : update(filter, ...rest);
  assert.equal((await createExpiryRunner(lost.deps)()).lostLeases, 1);
  assert.equal(lost.messages.length, 0);
});

test('typed notification failures retry and then deliver to the same party', async () => {
  const f = bookingFixture('accepted', 'passenger');
  let attempts = 0;
  const send = f.deps.send;
  f.deps.send = async (...args) => { if (!attempts++) throw new Error('offline'); await send(...args); };
  const run = createExpiryRunner(f.deps);
  assert.equal((await run()).notificationErrors, 1);
  assert.equal(f.event.status, 'pending');
  assert.equal((await run()).claimed, 0);
  f.advance(60_000);
  assert.equal((await run()).delivered, 1);
  assert.equal(f.messages[0][0], 'client');
  assert.equal(f.messages[0][1], '101');
});

test('completed notification rechecks assignment immediately before delivery', async () => {
  for (const recipient of ['passenger', 'driver']) {
    const f = bookingFixture('completed', recipient);
    let checks = 0;
    const findOne = f.deps.orders.findOne;
    f.deps.orders.findOne = async (filter) => {
      assert.deepEqual(filter, { _id: 'order', botManaged: true, passengerId: 'p', status: 'completed', driverId: 'd' });
      if (++checks === 2) f.order({ driverId: 'other' });
      return findOne(filter);
    };
    assert.equal((await createExpiryRunner(f.deps)()).suppressed, 1);
    assert.equal(checks, 2);
    assert.equal(f.event.status, 'suppressed');
    assert.deepEqual(f.messages, []);
  }
});

test('completed notification failures retry for the same recipient', async () => {
  for (const [recipient, bot, chat] of [['passenger', 'client', '101'], ['driver', 'taxi', '202']]) {
    const f = bookingFixture('completed', recipient);
    let attempts = 0;
    const send = f.deps.send;
    f.deps.send = async (...args) => { if (!attempts++) throw new Error('offline'); await send(...args); };
    const run = createExpiryRunner(f.deps);
    assert.equal((await run()).notificationErrors, 1);
    assert.equal(f.event.status, 'pending');
    assert.equal((await run()).claimed, 0);
    f.advance(60_000);
    assert.equal((await run()).delivered, 1);
    assert.deepEqual(f.messages, [[bot, chat, 'Safar yakunlandi.', {}]]);
    assert.equal(f.event.status, 'delivered');
  }
});

test('offer notifications show the quoted fare without disclosing a phone number', async () => {
  const f = bookingFixture('offer', 'driver');
  f.order({ quotedFare: 50000 });
  assert.equal((await createExpiryRunner(f.deps)()).delivered, 1);
  assert.match(f.messages[0][2], /Narx: 50,000 so‘m/);
  assert.doesNotMatch(f.messages[0][2], /99890/);
});