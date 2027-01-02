import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { env } from '../src/config/env.js';
import User from '../src/models/User.js';
import Passenger from '../src/models/Passenger.js';
import Driver from '../src/models/Driver.js';
import Route from '../src/models/Route.js';
import Order from '../src/models/Order.js';
import NotificationOutbox from '../src/models/NotificationOutbox.js';
import { handleBookingUpdate, notifyOfferExpired } from '../src/bots/bookingBot.js';

const oid = () => String(new mongoose.Types.ObjectId());
const query = (value) => ({ session: async () => value, read() { return this; }, readConcern() { return this; }, then: (resolve, reject) => Promise.resolve(value).then(resolve, reject) });
const snapshot = (value) => value && { ...value, botState: value.botState && { ...value.botState } };
function callback(data, id = 'cb', actor = 44, chat = 44) {
  return { callback_query: { id, data, from: { id: actor }, message: { message_id: 123, chat: { id: chat, type: 'private' } } } };
}
function message(text) {
  return { message: { from: { id: 44 }, chat: { id: 44, type: 'private' }, text } };
}
function mockTelegram(t) {
  t.mock.property(env, 'clientBotToken', String(1));
  t.mock.property(env, 'taxiBotToken', String(2));
  t.mock.method(NotificationOutbox, 'create', async (documents) => documents);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ method: url.split('/').pop(), ...JSON.parse(options.body) });
    return { ok: true, async json() { return { ok: true, result: true }; } };
  });
  return calls;
}

test('old, unauthorized and non-private callbacks are acknowledged without touching orders', async (t) => {
  const calls = mockTelegram(t);
  const user = { _id: oid(), telegramId: '44', role: 'passenger', fullName: '<b>Ali</b>', phone: '+123456789', registration: { completed: true, step: 'complete' }, botState: { step: 'route', nonce: 'new', updatedAt: new Date() } };
  t.mock.method(User, 'findOne', async () => user);
  t.mock.method(Passenger, 'findOne', async () => ({ _id: oid(), userId: user._id }));
  t.mock.method(Order, 'findOne', async () => { throw new Error('must not inspect unrelated order'); });
  await handleBookingUpdate(callback('b:old:route:' + oid()), 'passenger');
  await handleBookingUpdate(callback('o:cancel:' + oid(), 'other', 99, 44), 'passenger');
  assert.equal(calls.filter((c) => c.method === 'answerCallbackQuery').length, 2);
  assert.ok(calls.every((c) => !c.parse_mode));
  assert.ok(calls.every((c) => c.method !== 'sendMessage'));
  user.botState.nonce = 'old';
  user.botState.updatedAt = new Date(Date.now() - 31 * 60 * 1000);
  await handleBookingUpdate(callback('b:old:route:' + oid()), 'passenger');
  assert.match(calls.at(-1).text, /eskirgan/);
});

test('simultaneous repeated driver selections claim the conversation once', async (t) => {
  const calls = mockTelegram(t);
  const passengerId = oid(); const driverId = oid(); const routeId = oid(); const driverUserId = oid();
  const user = { _id: oid(), telegramId: '44', role: 'passenger', fullName: '<b>Ali</b>', phone: '+123456789', registration: { completed: true, step: 'complete' }, botState: { step: 'drivers', nonce: 'same', routeId, fromStop: 0, toStop: 1, seats: 1, updatedAt: new Date() } };
  const driver = { _id: driverId, userId: driverUserId, carModel: 'Car' };
  const route = { _id: routeId, isActive: true, orderedStops: [{ name: 'A' }, { name: 'B' }] };
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(User, 'findById', async (id) => String(id) === driverUserId ? { _id: driverUserId, telegramId: '55', fullName: 'Driver' } : user);
  t.mock.method(User, 'findOneAndUpdate', async (filter, update) => {
    if (filter['botState.step'] !== user.botState.step || filter['botState.nonce'] !== user.botState.nonce) return null;
    user.botState = { ...update.$set.botState };
    return snapshot(user);
  });
  t.mock.method(User, 'updateOne', async (filter, update) => {
    assert.equal(filter['botState.nonce'], user.botState.nonce);
    assert.equal(String(filter['botState.orderId']), String(user.botState.orderId));
    assert.equal(String(filter['botState.selectedDriverId']), driverId);
    assert.equal(String(filter['botState.routeId']), routeId);
    assert.equal(filter['botState.fromStop'], 0); assert.equal(filter['botState.toStop'], 1); assert.equal(filter['botState.seats'], 1);
    assert.equal(update.$inc.__v, 1);
    return { matchedCount: 1 };
  });
  t.mock.method(Passenger, 'findOne', async () => ({ _id: passengerId, userId: user._id }));
  t.mock.method(Passenger, 'findById', async () => ({ userId: user._id }));
  t.mock.method(Passenger, 'exists', () => query(true));
  t.mock.method(Driver, 'findOne', () => query(driver));
  t.mock.method(Driver, 'updateOne', async () => ({ matchedCount: 1 }));
  t.mock.method(Driver, 'findById', async () => driver);
  t.mock.method(Route, 'findById', () => query(route));
  const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
  t.mock.method(mongoose, 'startSession', async () => session);
  let created = 0;
  t.mock.method(Order, 'findById', () => query(null));
  t.mock.method(Order, 'create', async ([fields]) => { assert.equal(fields.botManaged, true); created++; return [fields]; });
  t.mock.method(Order, 'findOne', async (filter) => ({ ...filter, offerExpiresAt: new Date(Date.now() + 120000) }));
  const data = `b:same:pick:${driverId}`;
  await Promise.all([handleBookingUpdate(callback(data, 'one'), 'passenger'), handleBookingUpdate(callback(data, 'two'), 'passenger')]);
  assert.equal(created, 1);
  assert.equal(user.botState.step, 'offered');
  assert.equal(calls.filter((c) => c.method === 'answerCallbackQuery').length, 2);
  const offer = calls.find((c) => c.method === 'sendMessage' && c.chat_id === '55');
  assert.ok(offer);
  assert.ok(!offer.text.includes('+123456789'));
  assert.ok(!offer.text.includes('Ali'));
  assert.match(offer.text, /📞 Telefon: 🔒 qabul qilgandan keyin ochiladi/);
  assert.deepEqual(offer.reply_markup.inline_keyboard[0].map((item) => item.text), ['✅ Qabul qilish', '❌ Rad etish']);
  assert.ok(!offer.parse_mode);
  const removed = calls.filter((c) => c.method === 'editMessageReplyMarkup');
  assert.equal(removed.length, 1);
  assert.equal(removed[0].message_id, 123);
  assert.deepEqual(removed[0].reply_markup, { inline_keyboard: [] });
  const confirmation = calls.find((c) => c.method === 'sendMessage' && c.chat_id === '44');
  assert.match(confirmation.text, /🟡 Buyurtma haydovchiga yuborildi/);
  assert.match(confirmation.reply_markup.inline_keyboard[0][0].callback_data, /^o:cancel:/);
  await handleBookingUpdate(callback(data, 'retry'), 'passenger');
  assert.equal(created, 1);
});

test('unknown creation outcome retains its stable identity when recovery also fails', async (t) => {
  const calls = mockTelegram(t);
  const passengerId = oid(); const driverId = oid(); const routeId = oid();
  const user = { _id: oid(), telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789', registration: { completed: true, step: 'complete' }, botState: { step: 'drivers', nonce: 'once', routeId, fromStop: 0, toStop: 1, seats: 1, updatedAt: new Date() } };
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(User, 'findOneAndUpdate', async (filter, update) => {
    if (filter['botState.step'] !== user.botState.step || filter['botState.nonce'] !== user.botState.nonce) return null;
    user.botState = update.$set ? { ...update.$set.botState } : undefined; return snapshot(user);
  });
  t.mock.method(Passenger, 'findOne', async () => ({ _id: passengerId }));
  t.mock.method(Order, 'findById', () => query(null));
  t.mock.method(mongoose, 'startSession', async () => { throw new Error('ambiguous database failure'); });
  t.mock.method(console, 'error', () => {});
  const data = `b:once:pick:${driverId}`;
  await handleBookingUpdate(callback(data), 'passenger');
  assert.equal(user.botState.step, 'creating');
  const savedId = String(user.botState.orderId);
  assert.equal(user.botState.selectedDriverId, driverId);
  await handleBookingUpdate(callback(data, 'retry'), 'passenger');
  assert.equal(user.botState.step, 'creating');
  assert.equal(String(user.botState.orderId), savedId);
  assert.equal(calls.filter((c) => c.method === 'answerCallbackQuery').length, 2);
});

for (const scenario of ['committed', 'not committed']) {
  test(`passenger recovers a ${scenario} creation using the saved id and driver`, async (t) => {
    const calls = mockTelegram(t);
    const passengerId = oid(); const driverId = oid(); const routeId = oid(); const driverUserId = oid();
    const user = { _id: oid(), telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789', registration: { completed: true, step: 'complete' }, botState: { step: 'drivers', nonce: 'once', routeId, fromStop: 0, toStop: 1, seats: 1, updatedAt: new Date() } };
    let order; let attempts = 0;
    t.mock.method(console, 'error', () => {});
    t.mock.method(User, 'findOne', async () => snapshot(user));
    t.mock.method(User, 'findById', async (id) => String(id) === driverUserId ? { telegramId: '55' } : user);
    t.mock.method(User, 'findOneAndUpdate', async (filter, update) => {
      if (filter['botState.step'] !== user.botState.step || filter['botState.nonce'] !== user.botState.nonce) return null;
      user.botState = { ...update.$set.botState }; return snapshot(user);
    });
    t.mock.method(User, 'updateOne', async (filter, update) => {
      assert.equal(filter['botState.nonce'], user.botState.nonce);
      assert.equal(String(filter['botState.orderId']), String(user.botState.orderId));
      assert.equal(update.$inc.__v, 1);
      return { matchedCount: 1 };
    });
    t.mock.method(Passenger, 'findOne', async () => ({ _id: passengerId }));
    t.mock.method(Passenger, 'findById', async () => ({ userId: user._id }));
    t.mock.method(Passenger, 'exists', () => query(true));
    t.mock.method(Driver, 'findOne', () => query({ _id: driverId }));
    t.mock.method(Driver, 'updateOne', async () => ({ matchedCount: 1 }));
    t.mock.method(Driver, 'findById', async () => ({ userId: driverUserId }));
    t.mock.method(Route, 'findById', () => query({ _id: routeId, isActive: true, orderedStops: [{ name: 'A' }, { name: 'B' }] }));
    t.mock.method(Order, 'findById', () => query(order));
    t.mock.method(Order, 'findOne', async (filter) => order && String(filter.driverId) === String(order.driverId) && order.status === 'pending' ? order : null);
    t.mock.method(Order, 'find', () => ({ sort: () => ({ limit: async () => order ? [order] : [] }) }));
    t.mock.method(Order, 'create', async ([doc]) => {
      attempts++;
      assert.equal(String(doc._id), String(user.botState.orderId));
      assert.equal(String(doc.driverId), driverId);
      if (attempts === 1) {
        if (scenario === 'committed') order = Order.hydrate(doc.toObject());
        throw new Error('ambiguous commit');
      }
      order = Order.hydrate(doc.toObject());
      return [order];
    });
    t.mock.method(mongoose, 'startSession', async () => ({ async withTransaction(fn) { await fn(); }, async endSession() {} }));
    await handleBookingUpdate(callback(`b:once:pick:${driverId}`), 'passenger');
    const savedId = String(user.botState.orderId);
    assert.equal(user.botState.step, 'creating');
    const text = scenario === 'committed' ? '/start' : 'Buyurtmalarim';
    await handleBookingUpdate({ message: { from: { id: 44 }, chat: { id: 44, type: 'private' }, text } }, 'passenger');
    assert.equal(user.botState.step, 'offered');
    assert.equal(String(order._id), savedId);
    assert.equal(attempts, scenario === 'committed' ? 1 : 2);
    assert.equal(calls.filter((c) => c.method === 'sendMessage' && c.chat_id === '55').length, 1);
    await handleBookingUpdate(callback(`b:once:pick:${driverId}`, 'again'), 'passenger');
    assert.equal(attempts, scenario === 'committed' ? 1 : 2);
  });
}

test('callback recovery completes only an exact committed request and never reassigns it', async (t) => {
  const calls = mockTelegram(t);
  const passengerId = oid(); const routeId = oid(); const driverId = oid(); const orderId = oid();
  const state = { step: 'creating', nonce: 'claim', orderId, operation: 'create', selectedDriverId: driverId, routeId, fromStop: 0, toStop: 1, seats: 1, quotedFare: 12000, updatedAt: new Date() };
  const user = { _id: oid(), telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789', registration: { completed: true, step: 'complete' }, botState: state };
  let order = Order.hydrate({ _id: orderId, passengerId, routeId, fromStop: 0, toStop: 1, seats: 1, status: 'pending', botManaged: true, creationDriverId: driverId, creationQuotedFare: 13000, driverId: oid() });
  t.mock.method(console, 'error', () => {});
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(User, 'findOneAndUpdate', async (filter, update) => {
    if (filter['botState.step'] !== user.botState.step || filter['botState.nonce'] !== user.botState.nonce) return null;
    user.botState = { ...update.$set.botState }; return snapshot(user);
  });
  t.mock.method(Passenger, 'findOne', async () => ({ _id: passengerId }));
  t.mock.method(Order, 'findById', () => query(order));
  t.mock.method(Order, 'findOne', async () => assert.fail('must not notify a different driver'));
  t.mock.method(mongoose, 'startSession', async () => assert.fail('must not create or assign'));
  order.seats = 2;
  await handleBookingUpdate(callback('b:old:pick:' + driverId), 'passenger');
  assert.equal(user.botState.step, 'creating');
  order.seats = 1;
  await handleBookingUpdate(callback('b:old:pick:' + driverId, 'wrong-fare'), 'passenger');
  assert.equal(user.botState.step, 'creating');
  order.creationQuotedFare = 12000;
  await handleBookingUpdate(callback('b:old:pick:' + driverId, 'again'), 'passenger');
  assert.equal(user.botState.step, 'offered');
  assert.ok(calls.filter((c) => c.method === 'sendMessage').every((c) => c.chat_id === '44'));
});

test('legacy and uncertain assignment claims never create or reassign an order', async (t) => {
  const calls = mockTelegram(t);
  const passengerId = oid(); const routeId = oid(); const driverId = oid(); const orderId = oid();
  const user = { _id: oid(), telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789', registration: { completed: true, step: 'complete' }, botState: { step: 'creating', nonce: 'legacy', routeId, fromStop: 0, toStop: 1, seats: 1 } };
  t.mock.method(console, 'error', () => {});
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(Passenger, 'findOne', async () => ({ _id: passengerId }));
  t.mock.method(mongoose, 'startSession', async () => assert.fail('must not retry an uncertain assignment'));
  t.mock.method(Order, 'findById', () => query({ _id: orderId, passengerId, routeId, fromStop: 0, toStop: 1, seats: 1, status: 'pending', excludedDriverIds: [] }));
  const message = { message: { from: { id: 44 }, chat: { id: 44, type: 'private' }, text: '/start' } };
  await handleBookingUpdate(message, 'passenger');
  assert.equal(user.botState.step, 'creating');
  assert.match(calls.at(-1).text, /yordam/);
  user.botState = { ...user.botState, orderId, selectedDriverId: driverId, operation: 'assign' };
  await handleBookingUpdate(message, 'passenger');
  assert.equal(user.botState.step, 'creating');
});

test('a definitive creation failure restores selection only behind the transaction fence', async (t) => {
  mockTelegram(t);
  const passengerId = oid(); const routeId = oid(); const driverId = oid();
  const user = { _id: oid(), telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789', registration: { completed: true, step: 'complete' }, botState: { step: 'drivers', nonce: 'once', routeId, fromStop: 0, toStop: 1, seats: 1, updatedAt: new Date() } };
  const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(User, 'updateOne', async (filter, update, options) => {
    assert.equal(filter['botState.operation'], 'create'); assert.equal(update.$inc.__v, 1); assert.equal(options.session, session);
    return { matchedCount: 1 };
  });
  t.mock.method(User, 'findOneAndUpdate', async (filter, update, options) => {
    if (filter['botState.step'] !== user.botState.step || filter['botState.nonce'] !== user.botState.nonce) return null;
    if (options.session) {
      assert.equal(options.session, session); assert.equal(filter['botState.operation'], 'create');
      assert.equal(String(filter['botState.orderId']), String(user.botState.orderId));
    }
    user.botState = { ...update.$set.botState }; return snapshot(user);
  });
  t.mock.method(Passenger, 'findOne', async () => ({ _id: passengerId }));
  t.mock.method(Passenger, 'exists', () => query(true));
  t.mock.method(Route, 'findById', () => query({ _id: routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Route, 'findOne', async () => ({ _id: routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Driver, 'findOne', () => query(null));
  t.mock.method(Driver, 'find', async () => []);
  t.mock.method(Order, 'findById', () => query(null));
  t.mock.method(Order, 'create', async () => assert.fail('unavailable driver must not create an order'));
  t.mock.method(mongoose, 'startSession', async () => session);
  await handleBookingUpdate(callback(`b:once:pick:${driverId}`), 'passenger');
  assert.equal(user.botState.step, 'drivers');
  assert.equal(user.botState.orderId, undefined);
  assert.notEqual(user.botState.nonce, 'once');
});

test('history replays an active offered notification only to the original selected driver', async (t) => {
  const calls = mockTelegram(t);
  const passengerId = oid(); const routeId = oid(); const driverId = oid(); const orderId = oid(); const driverUserId = oid();
  const user = { _id: oid(), telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789', registration: { completed: true, step: 'complete' }, botState: { step: 'offered', nonce: 'done', orderId, operation: 'create', selectedDriverId: driverId, routeId, fromStop: 0, toStop: 1, seats: 1 } };
  const order = Order.hydrate({ _id: orderId, passengerId, routeId, fromStop: 0, toStop: 1, seats: 1, status: 'pending', botManaged: true, creationDriverId: driverId, driverId, offerExpiresAt: new Date(Date.now() + 60000) });
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(User, 'findById', async (id) => String(id) === driverUserId ? { telegramId: '55' } : user);
  t.mock.method(Passenger, 'findOne', async () => ({ _id: passengerId }));
  t.mock.method(Passenger, 'findById', async () => ({ userId: user._id }));
  t.mock.method(Driver, 'findById', async () => ({ userId: driverUserId }));
  t.mock.method(Route, 'findById', async () => ({ name: 'Route', orderedStops: [{ name: 'A' }, { name: 'B' }] }));
  t.mock.method(Order, 'findById', () => query(order));
  t.mock.method(Order, 'findOne', async (filter) => {
    assert.equal(String(filter.driverId), driverId); assert.ok(filter.offerExpiresAt.$gt instanceof Date); return order;
  });
  t.mock.method(Order, 'find', () => ({ sort: () => ({ limit: async () => [order] }) }));
  const history = { message: { from: { id: 44 }, chat: { id: 44, type: 'private' }, text: 'Buyurtmalarim' } };
  await handleBookingUpdate(history, 'passenger');
  assert.equal(calls.filter((c) => c.method === 'sendMessage' && c.chat_id === '55').length, 1);
  order.driverId = oid();
  await handleBookingUpdate(history, 'passenger');
  assert.equal(calls.filter((c) => c.method === 'sendMessage' && c.chat_id === '55').length, 1);
});

test('driver configuration always performs a version write in its transaction', async (t) => {
  mockTelegram(t);
  const driverId = oid(); const routeId = oid();
  const user = { _id: oid(), telegramId: '44', role: 'driver', fullName: 'Driver', phone: '+123456789', registration: { completed: true, step: 'complete' }, botState: { step: 'review', nonce: 'seats', routeId, fromStop: 0, toStop: 1, seats: 4, fare: 50000, updatedAt: new Date() } };
  const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(User, 'findOneAndUpdate', async (filter, update) => {
    if (filter['botState.step'] !== user.botState.step || filter['botState.nonce'] !== user.botState.nonce) return null;
    user.botState = update.$set ? { ...update.$set.botState } : undefined; return snapshot(user);
  });
  t.mock.method(Driver, 'findOne', async () => ({ _id: driverId, carModel: 'Car', carNumber: '12345' }));
  t.mock.method(Route, 'findOne', () => query({ _id: routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Order, 'exists', () => query(null));
  t.mock.method(Driver, 'updateOne', async (filter, update, options) => {
    assert.equal(update.$inc.__v, 1); assert.equal(options.session, session); return { matchedCount: 1, modifiedCount: 1 };
  });
  t.mock.method(mongoose, 'startSession', async () => session);
  await handleBookingUpdate(callback('b:seats:activate'), 'driver');
  assert.equal(user.botState, undefined);
  assert.equal(Driver.updateOne.mock.callCount(), 1);
});

test('expiry notification goes only to the passenger if the order is still unassigned', async (t) => {
  const calls = mockTelegram(t);
  const order = { _id: oid(), passengerId: oid() };
  let current = order;
  t.mock.method(Order, 'findOne', async (filter) => {
    assert.equal(filter.status, 'pending'); assert.equal(filter.driverId, null); return current;
  });
  t.mock.method(Passenger, 'findById', async () => ({ userId: oid() }));
  t.mock.method(User, 'findById', async () => ({ telegramId: '44' }));
  await notifyOfferExpired(order);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].chat_id, '44');
  current = null;
  await notifyOfferExpired(order);
  assert.equal(calls.length, 1);
});

test('driver cannot reset seats while an accepted or in-progress booking exists', async (t) => {
  mockTelegram(t);
  const driverId = oid(); const routeId = oid();
  const user = { _id: oid(), telegramId: '44', role: 'driver', fullName: 'Driver', phone: '+123456789', registration: { completed: true, step: 'complete' }, botState: { step: 'review', nonce: 'seats', routeId, fromStop: 0, toStop: 1, seats: 4, fare: 50000, updatedAt: new Date() } };
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(User, 'findOneAndUpdate', async (filter, update) => {
    if (filter['botState.step'] !== user.botState.step || filter['botState.nonce'] !== user.botState.nonce) return null;
    user.botState = { ...update.$set.botState }; return snapshot(user);
  });
  t.mock.method(Driver, 'findOne', async () => ({ _id: driverId, carModel: 'Car', carNumber: '12345' }));
  t.mock.method(Driver, 'findById', () => query({ _id: driverId }));
  t.mock.method(Driver, 'updateOne', async (filter, update) => {
    assert.deepEqual(update, { $inc: { __v: 1 } });
    return { matchedCount: 1 };
  });
  t.mock.method(Route, 'findOne', () => query({ _id: routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Order, 'exists', (filter) => {
    assert.deepEqual(filter.status.$in, ['accepted', 'in_progress']);
    return query({ _id: oid() });
  });
  t.mock.method(mongoose, 'startSession', async () => ({ async withTransaction(fn) { await fn(); }, async endSession() {} }));
  await handleBookingUpdate(callback('b:seats:activate'), 'driver');
  assert.equal(user.botState.step, 'review');
});

test('contact details are only shown to an authorized party of an accepted order', async (t) => {
  const calls = mockTelegram(t);
  const userId = oid(); const passengerId = oid(); const driverId = oid(); const orderId = oid();
  const user = { _id: userId, telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789', registration: { completed: true, step: 'complete' } };
  t.mock.method(User, 'findOne', async () => user);
  t.mock.method(Passenger, 'findOne', async () => ({ _id: passengerId }));
  let allowed = false;
  t.mock.method(Order, 'findOne', async (filter) => {
    assert.equal(filter.passengerId, passengerId);
    return allowed ? { _id: orderId, passengerId, driverId, status: 'accepted' } : null;
  });
  t.mock.method(Driver, 'findById', async () => ({ userId: oid(), carModel: '<Car>', carNumber: '123' }));
  t.mock.method(User, 'findById', async () => ({ fullName: '<Driver>', phone: '+987654321' }));
  await handleBookingUpdate(callback(`o:contact:${orderId}`), 'passenger');
  assert.ok(!calls.some((c) => c.method === 'sendMessage'));
  allowed = true;
  await handleBookingUpdate(callback(`o:contact:${orderId}`, 'allowed'), 'passenger');
  const message = calls.find((c) => c.method === 'sendMessage');
  assert.equal(message.chat_id, '44');
  assert.match(message.text, /\+987654321/);
  assert.ok(!message.parse_mode);
});

test('passenger confirms the journey before seeing complete driver details and can retry no matches', async (t) => {
  const calls = mockTelegram(t);
  const passengerId = oid(); const routeId = oid(); const driverId = oid(); const driverUserId = oid();
  const route = { _id: routeId, name: 'Termiz – Denov', isActive: true, orderedStops: [{ name: 'Termiz' }, { name: 'Denov' }, { name: 'Sariosiyo' }] };
  const user = { _id: oid(), telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789', registration: { completed: true, step: 'complete' }, botState: { step: 'seats', nonce: 'seats', routeId, fromStop: 0, toStop: 1, updatedAt: new Date() } };
  let drivers = [{ _id: driverId, userId: driverUserId, carModel: 'Cobalt LT', carNumber: '01 A 123 BC', fromStopIndex: 0, toStopIndex: 2, availableSeats: 3 }];
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(User, 'findById', async () => ({ fullName: 'Very Long Driver Name With Family Name', phone: '+999999999' }));
  t.mock.method(User, 'findOneAndUpdate', async (filter, update) => {
    if (filter['botState.step'] !== user.botState.step || filter['botState.nonce'] !== user.botState.nonce) return null;
    user.botState = { ...update.$set.botState }; return snapshot(user);
  });
  t.mock.method(Passenger, 'findOne', async () => ({ _id: passengerId }));
  t.mock.method(Route, 'findOne', async () => route);
  t.mock.method(Route, 'findById', () => query(route));
  t.mock.method(Driver, 'find', async () => drivers);
  await handleBookingUpdate(callback('b:seats:seats:2'), 'passenger');
  assert.equal(user.botState.step, 'seats');
  const summary = calls.find((c) => c.method === 'sendMessage');
  assert.match(summary.text, /Safarni tasdiqlang/);
  assert.match(summary.text, /Termiz → Denov/);
  assert.match(summary.text, /O‘rin: 2/);
  assert.equal(summary.reply_markup.inline_keyboard[0][0].callback_data, `b:${user.botState.nonce}:confirm`);
  assert.equal(Driver.find.mock.callCount(), 0);
  await handleBookingUpdate(callback(`b:${user.botState.nonce}:confirm`), 'passenger');
  const list = calls.filter((c) => c.method === 'sendMessage').at(-1);
  for (const detail of ['Very Long Driver Name With Family Name', 'Cobalt LT', '01 A 123 BC', 'Termiz – Denov', 'Termiz → Sariosiyo', 'Bo‘sh o‘rin: 3']) assert.ok(list.text.includes(detail), detail);
  assert.ok(!list.text.includes('+999999999'));
  assert.ok(list.reply_markup.inline_keyboard.flat().every((b) => Buffer.byteLength(b.callback_data) <= 64));
  drivers = Array.from({ length: 9 }, (_, i) => ({ _id: oid(), userId: driverUserId, carModel: `Car ${i + 1}`, carNumber: '01 A 123 BC', fromStopIndex: 0, toStopIndex: 2, availableSeats: 3 }));
  await handleBookingUpdate(callback(`b:${user.botState.nonce}:refresh`), 'passenger');
  const firstPage = calls.filter((c) => c.method === 'sendMessage').at(-1);
  assert.match(firstPage.text, /Sahifa: 1\/2/);
  assert.ok(!firstPage.text.includes('Car 9'));
  const next = firstPage.reply_markup.inline_keyboard.flat().find((b) => b.text === 'Keyingi ➡️');
  assert.ok(Buffer.byteLength(next.callback_data) <= 64);
  await handleBookingUpdate(callback(next.callback_data), 'passenger');
  const secondPage = calls.filter((c) => c.method === 'sendMessage').at(-1);
  assert.match(secondPage.text, /Car 9/);
  assert.match(secondPage.text, /Sahifa: 2\/2/);
  drivers = [];
  await handleBookingUpdate(callback(`b:${user.botState.nonce}:refresh`), 'passenger');
  const empty = calls.filter((c) => c.method === 'sendMessage').at(-1);
  assert.match(empty.text, /mos haydovchi yo‘q/);
  assert.ok(empty.reply_markup.inline_keyboard.flat().some((b) => b.text === 'Qayta qidirish'));
});

test('priced selections are signed, reject stale or forged fares, and display the committed snapshot', async (t) => {
  const calls = mockTelegram(t);
  const passengerId = oid(); const routeId = oid(); const driverId = oid(); const ownerId = oid();
  const user = { _id: oid(), telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789',
    registration: { completed: true, step: 'complete' }, botState: { step: 'drivers', nonce: '123456789abc', routeId,
      fromStop: 0, toStop: 1, seats: 1, updatedAt: new Date() } };
  const route = { _id: routeId, name: 'Route', isActive: true, orderedStops: [{ name: 'A' }, { name: 'B' }] };
  const driver = { _id: driverId, userId: ownerId, fare: 1000000000, carModel: 'Car', carNumber: '12345', fromStopIndex: 0, toStopIndex: 1, availableSeats: 2 };
  let order; let fences = 0;
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(User, 'findById', async (id) => String(id) === ownerId ? { telegramId: '55', fullName: 'Driver' } : user);
  t.mock.method(User, 'findOneAndUpdate', async (filter, update) => {
    if (filter['botState.step'] !== user.botState.step || filter['botState.nonce'] !== user.botState.nonce) return null;
    user.botState = { ...update.$set.botState }; return snapshot(user);
  });
  t.mock.method(User, 'updateOne', async (filter) => {
    assert.equal(filter['botState.quotedFare'], user.botState.quotedFare ?? null);
    return { matchedCount: 1 };
  });
  t.mock.method(Passenger, 'findOne', async () => ({ _id: passengerId }));
  t.mock.method(Passenger, 'exists', () => query(true));
  t.mock.method(Driver, 'find', async () => [driver]);
  t.mock.method(Driver, 'findOne', (filter) => query(filter.fare === driver.fare ? driver : null));
  t.mock.method(Driver, 'updateOne', async (filter) => { fences++; return { matchedCount: filter.fare === driver.fare ? 1 : 0 }; });
  t.mock.method(Driver, 'findById', async () => driver);
  t.mock.method(Route, 'findOne', async () => route);
  t.mock.method(Route, 'findById', () => query(route));
  t.mock.method(Order, 'findById', () => query(order));
  t.mock.method(Order, 'create', async ([doc]) => { order = Order.hydrate(doc.toObject()); return [order]; });
  t.mock.method(Order, 'findOne', async () => order);
  t.mock.method(Order, 'find', () => ({ sort: () => ({ limit: async () => order ? [order] : [] }) }));
  t.mock.method(mongoose, 'startSession', async () => ({ async withTransaction(fn) { await fn(); }, async endSession() {} }));
  const lastList = () => calls.filter((c) => c.method === 'sendMessage' && c.reply_markup?.inline_keyboard?.flat().some((b) => b.callback_data.includes(':pick:'))).at(-1);
  const pick = () => lastList().reply_markup.inline_keyboard.flat().find((b) => b.callback_data.includes(':pick:')).callback_data;
  await handleBookingUpdate(message('continue'), 'passenger');
  let data = pick();
  assert.equal(Buffer.byteLength(data), 64);
  assert.match(lastList().text, /Narx: 1,000,000,000 so‘m/);
  await handleBookingUpdate(callback(data.replace(':1000000000:', ':999999999:')), 'passenger');
  assert.equal(user.botState.step, 'drivers');
  assert.equal(fences, 0);
  // An old unpriced callback must not bypass a driver's configured fare.
  await handleBookingUpdate(callback(`b:${user.botState.nonce}:pick:${driverId}`), 'passenger');
  assert.equal(user.botState.step, 'drivers'); assert.equal(order, undefined);
  data = pick(); driver.fare = 50000;
  await handleBookingUpdate(callback(data), 'passenger');
  assert.equal(user.botState.step, 'drivers'); assert.equal(order, undefined);
  data = pick();
  assert.match(lastList().text, /Narx: 50,000 so‘m/);
  await handleBookingUpdate(callback(data), 'passenger');
  assert.equal(user.botState.step, 'offered'); assert.equal(user.botState.quotedFare, 50000);
  assert.equal(order.quotedFare, 50000); assert.equal(order.creationQuotedFare, 50000);
  assert.ok(calls.some((c) => c.chat_id === '55' && /Narx: 50,000 so‘m/.test(c.text)));
  assert.ok(calls.some((c) => c.chat_id === '44' && /Buyurtma haydovchiga yuborildi.*\nNarx: 50,000 so‘m/.test(c.text)));
  driver.fare = 90000;
  await handleBookingUpdate(message('Buyurtmalarim'), 'passenger');
  const history = calls.filter((c) => c.chat_id === '44' && /Holat:/.test(c.text)).at(-1);
  assert.match(history.text, /Narx: 50,000 so‘m/);
  assert.doesNotMatch(history.text, /90,000|joriy narxi/);
});

test('a rejection notifies only the passenger with actionable choose and cancel buttons', async (t) => {
  const calls = mockTelegram(t);
  const driverId = oid(); const passengerId = oid(); const orderId = oid(); const passengerUserId = oid();
  const user = { _id: oid(), telegramId: '44', role: 'driver', fullName: 'Driver', phone: '+123456789', registration: { completed: true, step: 'complete' } };
  t.mock.method(User, 'findOne', async () => user);
  t.mock.method(User, 'findById', async (id) => String(id) === passengerUserId ? { telegramId: '66' } : null);
  t.mock.method(Driver, 'findOne', async () => ({ _id: driverId, carModel: 'Car', carNumber: '12345' }));
  t.mock.method(Passenger, 'findById', async () => ({ userId: passengerUserId }));
  t.mock.method(Order, 'findOne', async (filter) => {
    assert.equal(filter.driverId, driverId);
    return { _id: orderId, passengerId, driverId, status: 'pending' };
  });
  t.mock.method(Order, 'findOneAndUpdate', (filter) => {
    assert.equal(filter.driverId, driverId);
    return query({ _id: orderId, passengerId, status: 'pending' });
  });
  t.mock.method(mongoose, 'startSession', async () => ({ async withTransaction(fn) { await fn(); }, async endSession() {} }));
  await handleBookingUpdate(callback(`o:reject:${orderId}`), 'driver');
  const notice = calls.find((c) => c.method === 'sendMessage' && c.chat_id === '66');
  assert.match(notice.text, /rad etdi/);
  assert.deepEqual(notice.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), [`o:choose:${orderId}`, `o:cancel:${orderId}`]);
  assert.ok(calls.filter((c) => c.method === 'sendMessage').every((c) => ['44', '66'].includes(c.chat_id)));
});

test('support menu is present, and oversized UTF-8 callbacks are rejected', async (t) => {
  const calls = mockTelegram(t);
  const user = { _id: oid(), telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789', registration: { completed: true, step: 'complete' } };
  t.mock.method(User, 'findOne', async () => user);
  t.mock.method(Passenger, 'findOne', async () => ({ _id: oid() }));
  t.mock.method(Order, 'findOne', async () => assert.fail('oversized callback must not read an order'));
  const originalContact = process.env.BOT_SUPPORT_CONTACT;
  process.env.BOT_SUPPORT_CONTACT = '@taxi_support';
  t.after(() => { if (originalContact === undefined) delete process.env.BOT_SUPPORT_CONTACT; else process.env.BOT_SUPPORT_CONTACT = originalContact; });
  await handleBookingUpdate({ message: { from: { id: 44 }, chat: { id: 44, type: 'private' }, text: 'Yordam' } }, 'passenger');
  assert.match(calls[0].text, /@taxi_support/);
  assert.ok(calls[0].reply_markup.keyboard.flat().some((b) => b.text === 'Yordam'));
  await handleBookingUpdate(callback(`o:cancel:${'é'.repeat(30)}`), 'passenger');
  assert.match(calls.at(-1).text, /eskirgan/);
});

test('pending history does not expose passenger contact details', async (t) => {
  const calls = mockTelegram(t);
  const driverId = oid(); const passengerId = oid(); const orderId = oid();
  const user = { _id: oid(), telegramId: '44', role: 'driver', fullName: 'Driver', phone: '+123456789', registration: { completed: true, step: 'complete' } };
  const order = { _id: orderId, passengerId, driverId, routeId: oid(), fromStop: 0, toStop: 1, seats: 1, status: 'pending', offerExpiresAt: new Date(Date.now() + 60000) };
  t.mock.method(User, 'findOne', async () => user);
  t.mock.method(Driver, 'findOne', async () => ({ _id: driverId, carModel: 'Car', carNumber: '12345' }));
  t.mock.method(Order, 'find', (filter) => {
    assert.deepEqual(filter, { driverId });
    return { sort: () => ({ limit: async () => [order] }) };
  });
  t.mock.method(Passenger, 'findById', async () => ({ userId: oid() }));
  t.mock.method(User, 'findById', async () => ({ fullName: 'Ali\nInjected', phone: '+123456789\nInjected' }));
  t.mock.method(Route, 'findById', async () => ({ name: 'Route', orderedStops: [{ name: 'A' }, { name: 'B' }] }));
  await handleBookingUpdate({ message: { from: { id: 44 }, chat: { id: 44, type: 'private' }, text: 'Buyurtmalarim' } }, 'driver');
  const offer = calls.filter((c) => c.method === 'sendMessage').at(-1);
  assert.ok(!offer.text.includes('Ali'));
  assert.ok(!offer.text.includes('+123456789'));
  assert.equal(offer.chat_id, '44');
});

test('passenger cancellation button uses the authorized booking transition', async (t) => {
  const calls = mockTelegram(t);
  const userId = oid(); const passengerId = oid(); const driverId = oid(); const orderId = oid(); const driverUserId = oid();
  const user = { _id: userId, telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789', registration: { completed: true, step: 'complete' } };
  const order = { _id: orderId, passengerId, driverId, status: 'pending', seats: 1 };
  t.mock.method(User, 'findOne', async () => user);
  t.mock.method(User, 'findById', async (id) => String(id) === userId ? user : { _id: driverUserId, telegramId: '55' });
  t.mock.method(Passenger, 'findOne', async () => ({ _id: passengerId }));
  t.mock.method(Passenger, 'findById', async () => ({ userId }));
  t.mock.method(Driver, 'findById', async () => ({ userId: driverUserId }));
  t.mock.method(Order, 'findOne', async (filter) => { assert.equal(filter.passengerId, passengerId); return order; });
  t.mock.method(Order, 'findById', () => query(order));
  t.mock.method(Order, 'findOneAndUpdate', (filter) => { assert.equal(filter.passengerId, passengerId); return query({ ...order, status: 'cancelled' }); });
  t.mock.method(mongoose, 'startSession', async () => ({ async withTransaction(fn) { await fn(); }, async endSession() {} }));
  await handleBookingUpdate(callback(`o:cancel:${orderId}`), 'passenger');
  assert.ok(calls.some((c) => c.method === 'sendMessage' && c.chat_id === '44' && /bekor qilindi/.test(c.text)));
  assert.ok(calls.some((c) => c.method === 'sendMessage' && c.chat_id === '55' && /bekor qilindi/.test(c.text)));
});

for (const initialStatus of ['accepted', 'in_progress']) {
  test(`assigned driver completes an ${initialStatus} booking once and queues both notifications`, async (t) => {
    const calls = mockTelegram(t);
    const driverId = oid(); const passengerId = oid(); const orderId = oid();
    const user = { _id: oid(), telegramId: '44', role: 'driver', fullName: 'Driver', phone: '+123456789', registration: { completed: true, step: 'complete' } };
    let order = { _id: orderId, passengerId, driverId, status: initialStatus, seats: 2, botManaged: true };
    const session = { async withTransaction(fn, options) {
      assert.equal(options.readConcern.level, 'snapshot'); assert.equal(options.writeConcern.w, 'majority');
      await fn();
    }, async endSession() {} };
    t.mock.method(User, 'findOne', async () => user);
    t.mock.method(Driver, 'findOne', async (filter) => {
      assert.equal(filter.userId, user._id); return { _id: driverId, carModel: 'Car', carNumber: '12345' };
    });
    t.mock.method(Order, 'findOne', async (filter) => {
      assert.deepEqual(filter, { _id: orderId, driverId }); return { ...order };
    });
    t.mock.method(Order, 'findById', (id) => { assert.equal(id, orderId); return query({ ...order }); });
    t.mock.method(Order, 'findOneAndUpdate', (filter, update, options) => {
      assert.deepEqual(filter, { _id: orderId, driverId, status: initialStatus });
      assert.deepEqual(update, { $set: { status: 'completed' } }); assert.equal(options.session, session);
      order = { ...order, status: 'completed' }; return query(order);
    });
    t.mock.method(Driver, 'updateOne', async () => assert.fail('completion must not refund seats'));
    t.mock.method(mongoose, 'startSession', async () => session);
    await handleBookingUpdate(callback(`o:complete:${orderId}`, 'complete'), 'driver');
    assert.equal(order.status, 'completed');
    assert.equal(Order.findOneAndUpdate.mock.callCount(), 1);
    assert.equal(NotificationOutbox.create.mock.callCount(), 1);
    const [events, options] = NotificationOutbox.create.mock.calls[0].arguments;
    assert.equal(options.session, session);
    assert.deepEqual(events.map((event) => ({ id: event._id, orderId: String(event.orderId), driverId: String(event.driverId), type: event.type, recipient: event.recipient, status: event.status })),
      ['passenger', 'driver'].map((recipient) => ({ id: `${orderId}:completed:${recipient}`, orderId, driverId, type: 'completed', recipient, status: 'pending' })));
    assert.deepEqual(calls.filter((c) => c.method === 'sendMessage').map((c) => [c.chat_id, c.text]), [['44', 'Safar yakunlandi.']]);
    assert.equal(calls.find((c) => c.callback_query_id === 'complete').text, 'Bajarildi');
    await handleBookingUpdate(callback(`o:complete:${orderId}`, 'repeat'), 'driver');
    assert.match(calls.find((c) => c.callback_query_id === 'repeat').text, /eskirgan/);
    assert.equal(Order.findOneAndUpdate.mock.callCount(), 1);
    assert.equal(NotificationOutbox.create.mock.callCount(), 1);
    assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 1);
  });
}

test('completion rejects non-owners, passengers, and assignments changed before the transaction', async (t) => {
  const calls = mockTelegram(t);
  const driverId = oid(); const passengerId = oid(); const orderId = oid(); const otherDriverId = oid();
  const user = { _id: oid(), telegramId: '44', role: 'driver', fullName: 'Driver', phone: '+123456789', registration: { completed: true, step: 'complete' } };
  let visible = false;
  t.mock.method(User, 'findOne', async () => user);
  t.mock.method(Driver, 'findOne', async () => ({ _id: driverId, carModel: 'Car', carNumber: '12345' }));
  t.mock.method(Passenger, 'findOne', async () => ({ _id: passengerId }));
  t.mock.method(Order, 'findOne', async (filter) => {
    assert.equal(filter._id, orderId);
    if (user.role === 'driver') assert.equal(filter.driverId, driverId);
    else assert.equal(filter.passengerId, passengerId);
    return visible ? { _id: orderId, driverId, passengerId, status: 'accepted' } : null;
  });
  t.mock.method(Order, 'findById', () => query({ _id: orderId, driverId: otherDriverId, passengerId, status: 'accepted' }));
  t.mock.method(Order, 'findOneAndUpdate', () => assert.fail('unauthorized completion must not write'));
  t.mock.method(mongoose, 'startSession', async () => ({ async withTransaction(fn) { await fn(); }, async endSession() {} }));
  await handleBookingUpdate(callback(`o:complete:${orderId}`, 'not-owner'), 'driver');
  assert.equal(mongoose.startSession.mock.callCount(), 0);
  visible = true;
  await handleBookingUpdate(callback(`o:complete:${orderId}`, 'changed-owner'), 'driver');
  assert.equal(mongoose.startSession.mock.callCount(), 1);
  user.role = 'passenger';
  await handleBookingUpdate(callback(`o:complete:${orderId}`, 'passenger'), 'passenger');
  assert.equal(mongoose.startSession.mock.callCount(), 1);
  for (const id of ['not-owner', 'changed-owner', 'passenger']) assert.match(calls.find((c) => c.callback_query_id === id).text, /eskirgan/);
  assert.equal(NotificationOutbox.create.mock.callCount(), 0);
  assert.ok(calls.every((c) => c.method !== 'sendMessage'));
});

test('stale completion statuses and a lost guarded update never notify either party', async (t) => {
  const calls = mockTelegram(t);
  const driverId = oid(); const orderId = oid();
  const user = { _id: oid(), telegramId: '44', role: 'driver', fullName: 'Driver', phone: '+123456789', registration: { completed: true, step: 'complete' } };
  let status = 'pending';
  t.mock.method(User, 'findOne', async () => user);
  t.mock.method(Driver, 'findOne', async () => ({ _id: driverId, carModel: 'Car', carNumber: '12345' }));
  t.mock.method(Order, 'findOne', async (filter) => {
    assert.deepEqual(filter, { _id: orderId, driverId }); return { _id: orderId, driverId, status };
  });
  t.mock.method(Order, 'findById', () => query({ _id: orderId, driverId, status }));
  t.mock.method(Order, 'findOneAndUpdate', (filter) => {
    assert.deepEqual(filter, { _id: orderId, driverId, status: 'accepted' }); return query(null);
  });
  t.mock.method(mongoose, 'startSession', async () => ({ async withTransaction(fn) { await fn(); }, async endSession() {} }));
  for (const state of ['pending', 'cancelled', 'accepted']) {
    status = state;
    await handleBookingUpdate(callback(`o:complete:${orderId}`, state), 'driver');
    assert.match(calls.find((c) => c.callback_query_id === state).text, /eskirgan/);
  }
  assert.equal(Order.findOneAndUpdate.mock.callCount(), 1);
  assert.equal(NotificationOutbox.create.mock.callCount(), 0);
  assert.ok(calls.every((c) => c.method !== 'sendMessage'));
});

test('failed markup removal does not prevent the order from being committed', async (t) => {
  const calls = mockTelegram(t);
  const passengerId = oid(); const driverId = oid(); const routeId = oid();
  const user = { _id: oid(), telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789', registration: { completed: true, step: 'complete' }, botState: { step: 'drivers', nonce: 'once', routeId, fromStop: 0, toStop: 1, seats: 1, updatedAt: new Date() } };
  const previousFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/editMessageReplyMarkup')) throw new Error('Telegram unavailable');
    return previousFetch(url, options);
  });
  t.mock.method(console, 'error', () => {});
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(User, 'findOneAndUpdate', async (filter, update) => {
    if (filter['botState.step'] !== user.botState.step || filter['botState.nonce'] !== user.botState.nonce) return null;
    user.botState = { ...update.$set.botState }; return snapshot(user);
  });
  t.mock.method(User, 'updateOne', async () => ({ matchedCount: 1 }));
  t.mock.method(Passenger, 'findOne', async () => ({ _id: passengerId }));
  t.mock.method(Passenger, 'exists', () => query(true));
  t.mock.method(Driver, 'findOne', () => query({ _id: driverId }));
  t.mock.method(Driver, 'updateOne', async () => ({ matchedCount: 1 }));
  t.mock.method(Route, 'findById', () => query({ _id: routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Order, 'findById', () => query(null));
  t.mock.method(Order, 'create', async ([fields]) => [fields]);
  t.mock.method(Order, 'findOne', async () => null);
  t.mock.method(mongoose, 'startSession', async () => ({ async withTransaction(fn) { await fn(); }, async endSession() {} }));
  await handleBookingUpdate(callback(`b:once:pick:${driverId}`), 'passenger');
  assert.equal(user.botState.step, 'offered');
  assert.ok(calls.some((c) => c.method === 'sendMessage' && /Buyurtma haydovchiga yuborildi/.test(c.text)));
});

test('role menus expose required entries and passenger booking aliases start the same flow', async (t) => {
  const calls = mockTelegram(t);
  const user = { _id: oid(), telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789', registration: { completed: true, step: 'complete' } };
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(Passenger, 'findOne', async () => ({ _id: oid() }));
  t.mock.method(Driver, 'findOne', async () => ({ _id: oid(), carModel: 'Car', carNumber: '12345' }));
  t.mock.method(User, 'findOneAndUpdate', async (filter, update) => {
    user.botState = { ...update.$set.botState }; return snapshot(user);
  });
  t.mock.method(Route, 'find', () => ({ sort: () => ({ limit: async () => [] }) }));
  await handleBookingUpdate(message('/menu'), 'passenger');
  assert.deepEqual(calls.at(-1).reply_markup.keyboard.flat().map((b) => b.text), ['Taksi chaqirish', 'Buyurtmalarim', 'Profilim', 'Yordam']);
  for (const text of ['Taksi chaqirish', 'Buyurtma berish']) {
    await handleBookingUpdate(message(text), 'passenger');
    assert.equal(user.botState.step, 'choice');
    assert.match(calls.at(-1).text, /tanlash usulini/);
  }
  user.role = 'driver'; user.botState = undefined;
  await handleBookingUpdate(message('/menu'), 'driver');
  const driverMenu = calls.at(-1).reply_markup.keyboard.flat().map((b) => b.text);
  assert.deepEqual(driverMenu, ['🟢 Ishni boshlash', '🧭 Yo‘nalishim']);
});

test('passenger can choose an active point route in either direction from inline buttons', async (t) => {
  const calls = mockTelegram(t);
  const routeId = oid();
  const route = { _id: routeId, name: 'point-route', kind: 'point_to_point', isActive: true,
    orderedStops: [{ name: 'Toshkent (Toshkent)' }, { name: 'Termiz (Surxondaryo)' }] };
  const user = { _id: oid(), telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789', registration: { completed: true, step: 'complete' } };
  const activeDrivers = [
    { activeRoute: routeId, direction: 'forward', fromStopIndex: 0, toStopIndex: 1 },
    { activeRoute: routeId, direction: 'reverse', fromStopIndex: 1, toStopIndex: 0 }
  ];
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(User, 'findOneAndUpdate', async (_filter, update) => {
    user.botState = { ...update.$set.botState }; return snapshot(user);
  });
  t.mock.method(Passenger, 'findOne', async () => ({ _id: oid() }));
  t.mock.method(Route, 'find', () => ({ sort: () => ({ limit: async () => [route] }) }));
  t.mock.method(Route, 'findOne', async () => route);
  t.mock.method(Route, 'findById', () => query(route));
  t.mock.method(Driver, 'find', async () => activeDrivers);
  t.mock.method(Driver, 'exists', () => query(true));

  await handleBookingUpdate(message('Taksi chaqirish'), 'passenger');
  const activeRoutesButton = calls.at(-1).reply_markup.inline_keyboard[0][0];
  assert.match(activeRoutesButton.text, /Faol haydovchi yo‘nalishlari/);
  await handleBookingUpdate(callback(activeRoutesButton.callback_data), 'passenger');
  const tripMessage = calls.filter((call) => call.method === 'sendMessage').at(-1);
  const tripButtons = tripMessage.reply_markup.inline_keyboard.flat().filter((item) => item.callback_data.includes(':trip:'));
  assert.deepEqual(tripButtons.map((item) => item.text), [
    'Toshkent → Termiz',
    'Termiz → Toshkent'
  ]);

  await handleBookingUpdate(callback(tripButtons[1].callback_data), 'passenger');
  assert.equal(user.botState.step, 'seats');
  assert.equal(String(user.botState.routeId), routeId);
  assert.equal(user.botState.fromStop, 1);
  assert.equal(user.botState.toStop, 0);
  assert.match(calls.filter((call) => call.method === 'sendMessage').at(-1).text, /Nechta o‘rin kerak/);
});

test('driver route and car views show saved information and guide safe reconfiguration', async (t) => {
  const calls = mockTelegram(t);
  const routeId = oid();
  const route = { _id: routeId, name: 'Termiz – Denov', isActive: true, orderedStops: [{ name: 'Termiz' }, { name: 'Denov' }] };
  const user = { _id: oid(), telegramId: '44', role: 'driver', fullName: 'Driver', phone: '+123456789', registration: { completed: true, step: 'complete' } };
  const driver = { _id: oid(), carModel: 'Cobalt', carNumber: '01 A 123 BC', activeRoute: routeId, fromStopIndex: 1, toStopIndex: 0, isActive: false, totalSeats: 4, availableSeats: 2 };
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(Driver, 'findOne', async () => driver);
  t.mock.method(User, 'findOneAndUpdate', async (filter, update) => {
    if (update.$set) assert.deepEqual(filter['botState.step'], { $exists: false });
    user.botState = update.$set ? { ...update.$set.botState } : undefined; return snapshot(user);
  });
  t.mock.method(Route, 'findById', async () => route);
  t.mock.method(Route, 'find', () => ({ sort: () => ({ limit: async () => [route] }) }));
  await handleBookingUpdate(message('Yo‘nalishim'), 'driver');
  assert.match(calls.at(-1).text, /Termiz – Denov: Denov → Termiz/);
  assert.match(calls.at(-1).text, /to‘xtatilgan/);
  const routeButton = calls.at(-1).reply_markup.inline_keyboard[0][0];
  assert.match(routeButton.text, /o‘zgartirish/);
  await handleBookingUpdate(message('Avtomobilim'), 'driver');
  assert.match(calls.at(-1).text, /Cobalt 01 A 123 BC\nSig‘im: 4\nBo‘sh o‘rin: 2/);
  const carButton = calls.at(-1).reply_markup.inline_keyboard[0][0];
  assert.match(carButton.text, /Sig‘imni o‘zgartirish/);
  for (const data of [routeButton.callback_data, carButton.callback_data]) {
    await handleBookingUpdate(callback(data), 'driver');
    assert.equal(user.botState.step, 'originRegion');
    assert.ok(calls.some((c) => /faoliyat boshlanadi/.test(c.text || '')));
    assert.match(calls.filter((c) => c.method === 'sendMessage').at(-1).text, /Viloyatni tanlang/);
    await handleBookingUpdate(callback(`b:${user.botState.nonce}:cancel`), 'driver');
  }
  driver.activeRoute = undefined;
  await handleBookingUpdate(message('Yo‘nalishim'), 'driver');
  assert.match(calls.at(-1).text, /sozlanmagan/);
  route.isActive = false; driver.activeRoute = routeId;
  await handleBookingUpdate(message('Yo‘nalishim'), 'driver');
  assert.match(calls.at(-1).text, /hozir mavjud emas/);
});

test('driver active orders are filtered separately from history and old history alias', async (t) => {
  const calls = mockTelegram(t);
  const driverId = oid();
  const user = { _id: oid(), telegramId: '44', role: 'driver', fullName: 'Driver', phone: '+123456789', registration: { completed: true, step: 'complete' } };
  const orders = ['pending', 'accepted', 'in_progress', 'completed', 'cancelled'].map((status) => ({ _id: oid(), driverId, routeId: oid(), fromStop: 0, toStop: 1, seats: 1, status, offerExpiresAt: new Date(Date.now() + 60000) }));
  t.mock.method(User, 'findOne', async () => user);
  t.mock.method(Driver, 'findOne', async () => ({ _id: driverId, carModel: 'Car', carNumber: '12345' }));
  t.mock.method(Order, 'find', (filter) => {
    assert.equal(filter.driverId, driverId);
    if (filter.$or) {
      assert.deepEqual(filter.$or[1], { status: { $in: ['accepted', 'in_progress'] } });
      assert.equal(filter.$or[0].status, 'pending');
      assert.ok(filter.$or[0].offerExpiresAt.$gt instanceof Date);
    }
    return { sort: () => ({ limit: async () => filter.$or ? orders.slice(0, 3) : orders }) };
  });
  t.mock.method(Route, 'findById', async () => ({ name: 'Route', orderedStops: [{ name: 'A' }, { name: 'B' }] }));
  t.mock.method(Passenger, 'findById', async () => null);
  await handleBookingUpdate(message('Faol buyurtmalar'), 'driver');
  assert.match(calls[0].text, /faol buyurtma/);
  assert.deepEqual(calls.slice(1).map((c) => c.text.match(/Holat: (.+)/)[1]), ['🟡 Kutilmoqda', '✅ Qabul qilindi', '🚕 Safarda']);
  for (const [index, order] of orders.slice(0, 3).entries()) {
    const buttons = calls[index + 1].reply_markup?.inline_keyboard.flat() || [];
    assert.equal(buttons.some((b) => b.callback_data === `o:complete:${order._id}`), ['accepted', 'in_progress'].includes(order.status));
  }
  for (const text of ['Buyurtmalar tarixi', 'Buyurtmalarim']) {
    const start = calls.length;
    await handleBookingUpdate(message(text), 'driver');
    assert.match(calls[start].text, /So‘nggi 10 ta buyurtma/);
    assert.deepEqual(calls.slice(start + 1).map((c) => c.text.match(/Holat: (.+)/)[1]), orders.map((o) => ({ pending: '🟡 Kutilmoqda', accepted: '✅ Qabul qilindi', in_progress: '🚕 Safarda', completed: '🏁 Yakunlandi', cancelled: '⛔ Bekor qilindi' }[o.status])));
    for (const [index, order] of orders.entries()) {
      const buttons = calls[start + index + 1].reply_markup?.inline_keyboard.flat() || [];
      assert.equal(buttons.some((b) => b.callback_data === `o:complete:${order._id}`), ['accepted', 'in_progress'].includes(order.status));
    }
  }
});

test('old and new driver start, stop and route setup aliases remain functional', async (t) => {
  const calls = mockTelegram(t);
  const routeId = oid(); const driverId = oid();
  const user = { _id: oid(), telegramId: '44', role: 'driver', fullName: 'Driver', phone: '+123456789', registration: { completed: true, step: 'complete' } };
  const driver = { _id: driverId, carModel: 'Car', carNumber: '12345', activeRoute: routeId, fromStopIndex: 0, toStopIndex: 1, direction: 'forward', pickupAlongRoute: true, availableSeats: 2 };
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(Driver, 'findOne', async () => driver);
  t.mock.method(Driver, 'updateOne', async (filter, update) => { assert.equal(filter._id, driverId); return { matchedCount: 1, value: update.$set.isActive }; });
  t.mock.method(Order, 'find', () => ({ sort: () => ({ limit: async () => [] }) }));
  t.mock.method(Route, 'findOne', async () => ({ _id: routeId, orderedStops: [{}, {}] }));
  t.mock.method(Route, 'find', () => ({ sort: () => ({ limit: async () => [] }) }));
  t.mock.method(User, 'findOneAndUpdate', async (filter, update) => { user.botState = update.$set ? update.$set.botState : undefined; return snapshot(user); });
  for (const text of ['Ishni boshlash', 'Faollashtirish']) {
    await handleBookingUpdate(message(text), 'driver');
    assert.equal(user.botState.step, 'originRegion');
    assert.equal(Driver.updateOne.mock.callCount(), 0);
  }
  for (const text of ['Ishni to‘xtatish', 'Faollikni to‘xtatish']) {
    await handleBookingUpdate(message(text), 'driver');
    assert.ok(calls.some((call) => /to‘xtatildi/.test(call.text)));
    assert.equal(Driver.updateOne.mock.calls.at(-1).arguments[1].$set.isActive, false);
  }
  await handleBookingUpdate(message('Yo‘nalishni sozlash'), 'driver');
  assert.equal(user.botState.step, 'originRegion');
});

for (const activeStatus of [null, 'accepted', 'in_progress']) {
  test(`car capacity flow ${activeStatus ? `rejects ${activeStatus} orders` : 'uses transactional driver configuration'}`, async (t) => {
    const calls = mockTelegram(t);
    const routeId = oid(); const driverId = oid();
    const route = { _id: routeId, name: 'Route', isActive: true, orderedStops: [{ name: 'A' }, { name: 'B' }] };
    const user = { _id: oid(), telegramId: '44', role: 'driver', fullName: 'Driver', phone: '+123456789', registration: { completed: true, step: 'complete' } };
    const driver = { _id: driverId, carModel: 'Car', carNumber: '12345', totalSeats: 4, availableSeats: 2 };
    const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
    t.mock.method(User, 'findOne', async () => snapshot(user));
    t.mock.method(Driver, 'findOne', async () => driver);
    t.mock.method(Driver, 'findById', () => query(driver));
    t.mock.method(User, 'findOneAndUpdate', async (filter, update) => {
      if (filter['botState.nonce'] && (filter['botState.nonce'] !== user.botState?.nonce || filter['botState.step'] !== user.botState?.step)) return null;
      user.botState = update.$set ? { ...update.$set.botState } : undefined; return snapshot(user);
    });
    t.mock.method(Route, 'find', () => ({ sort: () => ({ limit: async () => [route] }) }));
    t.mock.method(Route, 'findOne', () => query(route));
    t.mock.method(Order, 'exists', (filter) => {
      assert.equal(filter.driverId, driverId);
      assert.deepEqual(filter.status.$in, ['accepted', 'in_progress']);
      return query(activeStatus ? { status: activeStatus } : null);
    });
    t.mock.method(Driver, 'updateOne', async (filter, update, options) => {
      assert.equal(filter._id, driverId); assert.equal(options.session, session);
      assert.equal(update.$inc.__v, 1);
      if (!update.$set) return { matchedCount: 1 };
      assert.equal(update.$set.totalSeats, 6); assert.equal(update.$set.availableSeats, 6);
      return { matchedCount: 1 };
    });
    t.mock.method(mongoose, 'startSession', async () => session);
    await handleBookingUpdate(message('Avtomobilim'), 'driver');
    await handleBookingUpdate(callback(calls.at(-1).reply_markup.inline_keyboard[0][0].callback_data), 'driver');
    for (const action of ['back', 'legacy', `route:${routeId}`, 'from:0', 'to:1', 'seats:6']) {
      await handleBookingUpdate(callback(`b:${user.botState.nonce}:${action}`), 'driver');
    }
    await handleBookingUpdate({ message: { message_id: 124, from: { id: 44 }, chat: { id: 44, type: 'private' }, text: '50000' } }, 'driver');
    await handleBookingUpdate(callback(`b:${user.botState.nonce}:activate`), 'driver');
    assert.equal(Driver.updateOne.mock.callCount(), 1);
    if (activeStatus) {
      assert.equal(user.botState.step, 'review');
      assert.ok(calls.some((c) => /Faol buyurtmalar/.test(c.text || '')));
    } else {
      assert.equal(user.botState, undefined);
      assert.ok(calls.some((c) => /Yo‘nalish faollashtirildi/.test(c.text || '')));
    }
  });
}

test('route configuration callback cannot be used by a passenger or replace an unresolved driver operation', async (t) => {
  const calls = mockTelegram(t);
  const user = { _id: oid(), telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789', registration: { completed: true, step: 'complete' } };
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(Passenger, 'findOne', async () => ({ _id: oid() }));
  t.mock.method(Driver, 'findOne', async () => ({ _id: oid(), carModel: 'Car', carNumber: '12345' }));
  t.mock.method(User, 'findOneAndUpdate', async (filter) => {
    assert.deepEqual(filter['botState.step'], { $nin: ['creating', 'resolving'] }); return null;
  });
  await handleBookingUpdate(callback('m:route'), 'passenger');
  assert.equal(User.findOneAndUpdate.mock.callCount(), 0);
  assert.match(calls.at(-1).text, /eskirgan/);
  user.role = 'driver'; user.botState = { step: 'creating', nonce: 'unresolved' };
  await handleBookingUpdate(callback('m:route'), 'driver');
  assert.equal(user.botState.step, 'creating');
  assert.match(calls.at(-1).text, /eskirgan/);
});

function assignmentFixture(t, { excluded = false, conflict = false, fail = false, quotedFare, fareQuoteVersion } = {}) {
  const calls = mockTelegram(t);
  const passengerId = oid(); const routeId = oid(); const driverId = oid(); const orderId = oid();
  const user = { _id: oid(), telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789',
    registration: { completed: true, step: 'complete' }, botState: { step: 'creating', nonce: 'claim',
      operation: 'assign', orderId, selectedDriverId: driverId, routeId, fromStop: 0, toStop: 1, seats: 2, quotedFare, fareQuoteVersion, updatedAt: new Date() } };
  let order = { _id: orderId, passengerId, routeId, fromStop: 0, toStop: 1, seats: 2,
    status: 'pending', botManaged: true, excludedDriverIds: excluded ? [driverId] : [] };
  const session = { async withTransaction(fn, options) {
    assert.equal(options.readConcern.level, 'snapshot'); assert.equal(options.writeConcern.w, 'majority');
    await fn();
  }, async endSession() {} };
  t.mock.method(console, 'error', () => {});
  t.mock.method(User, 'findOne', async () => snapshot(user));
  t.mock.method(User, 'findById', async () => user);
  t.mock.method(User, 'updateOne', async (filter, update, options) => {
    assert.equal(filter['botState.operation'], 'assign'); assert.equal(filter['botState.nonce'], 'claim');
    assert.equal(String(filter['botState.orderId']), orderId); assert.equal(String(filter['botState.selectedDriverId']), driverId);
    assert.equal(filter['botState.quotedFare'], quotedFare ?? null);
    assert.equal(update.$inc.__v, 1); assert.equal(options.session, session);
    return { matchedCount: user.botState?.nonce === 'claim' ? 1 : 0 };
  });
  t.mock.method(User, 'findOneAndUpdate', async (filter, update) => {
    if (filter['botState.nonce'] !== user.botState?.nonce || filter['botState.step'] !== user.botState?.step) return null;
    user.botState = update.$set ? { ...update.$set.botState } : undefined; return snapshot(user);
  });
  t.mock.method(Passenger, 'findOne', async () => ({ _id: passengerId }));
  t.mock.method(Passenger, 'findById', async () => ({ userId: user._id }));
  t.mock.method(Driver, 'findById', async () => null);
  t.mock.method(Driver, 'findOne', (filter) => {
    assert.equal(String(filter._id), driverId); assert.equal(filter.direction, 'forward');
    assert.equal(filter.availableSeats.$gte, 2);
    return query(fail ? null : { _id: driverId, fare: quotedFare });
  });
  t.mock.method(Driver, 'updateOne', async () => ({ matchedCount: 1 }));
  t.mock.method(Route, 'findById', () => query({ _id: routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Order, 'findById', () => {
    const q = query(order);
    q.read = (mode) => { assert.equal(mode, 'primary'); return q; };
    q.readConcern = (level) => { assert.equal(level, 'majority'); return q; };
    return q;
  });
  t.mock.method(Order, 'findOne', (filter) => {
    if (filter.routeId) {
      assert.equal(String(filter.passengerId), passengerId); assert.equal(String(filter._id), orderId);
      assert.equal(filter.driverId, null); assert.equal(String(filter.excludedDriverIds.$ne), driverId);
      return query(order.status === 'pending' && !order.driverId && !order.excludedDriverIds.some((id) => String(id) === driverId) ? order : null);
    }
    return query(filter.passengerId === passengerId ? order : null);
  });
  t.mock.method(Order, 'findOneAndUpdate', (filter, update, options) => {
    if (update.$set.status === 'cancelled') {
      assert.equal(String(filter.passengerId), passengerId);
      order = { ...order, status: 'cancelled' }; return query(order);
    }
    assert.equal(options.session, session); assert.equal(filter.driverId, null);
    assert.equal(String(filter.excludedDriverIds.$ne), driverId);
    order = { ...order, ...update.$set };
    if (conflict) throw Object.assign(new Error('competing commit'), { status: 409 });
    return query(order);
  });
  t.mock.method(mongoose, 'startSession', async () => session);
  return { calls, user, passengerId, driverId, orderId, getOrder: () => order };
}

test('abandoned unassigned selection is retried atomically with the original identity', async (t) => {
  const f = assignmentFixture(t);
  await handleBookingUpdate(message('/menu'), 'passenger');
  assert.equal(f.user.botState.step, 'offered');
  assert.equal(String(f.getOrder().driverId), f.driverId);
  assert.equal(User.updateOne.mock.callCount(), 1);
  assert.equal(NotificationOutbox.create.mock.callCount(), 1);
  const [events, options] = NotificationOutbox.create.mock.calls[0].arguments;
  assert.equal(String(events[0].orderId), f.orderId); assert.equal(String(events[0].driverId), f.driverId);
  assert.ok(options.session);
});

test('assignment conflict is resolved by a fresh majority read without a second offer', async (t) => {
  const f = assignmentFixture(t, { conflict: true });
  await handleBookingUpdate(message('/menu'), 'passenger');
  assert.equal(f.user.botState.step, 'offered');
  assert.equal(Order.findById.mock.callCount(), 2);
  assert.equal(Order.findOneAndUpdate.mock.callCount(), 1);
});

test('priced assignment recovery uses the saved fare and refuses a conflicting committed quote', async (t) => {
  const f = assignmentFixture(t, { quotedFare: 25000 });
  Object.assign(f.getOrder(), { driverId: f.driverId, quotedFare: 30000, offerExpiresAt: new Date(Date.now() + 60000) });
  await handleBookingUpdate(message('/menu'), 'passenger');
  assert.equal(f.user.botState.step, 'creating');
  assert.equal(NotificationOutbox.create.mock.callCount(), 0);
  f.getOrder().quotedFare = 25000;
  await handleBookingUpdate(message('/menu'), 'passenger');
  assert.equal(f.user.botState.step, 'offered');
  assert.equal(f.user.botState.quotedFare, 25000);
});

test('a stale priced assignment restores selection behind the claim fence', async (t) => {
  const f = assignmentFixture(t, { quotedFare: 25000, fail: true });
  t.mock.method(Route, 'findOne', async () => ({ _id: f.user.botState.routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Driver, 'find', async () => []);
  await handleBookingUpdate(message('/menu'), 'passenger');
  assert.equal(f.user.botState.step, 'drivers');
  assert.equal(String(f.user.botState.orderId), f.orderId);
  assert.equal(f.user.botState.quotedFare, undefined);
  assert.equal(f.getOrder().driverId, undefined);
  assert.ok(f.calls.some((c) => /narx o‘zgardi/.test(c.text || '')));
});

test('a newly selected fareless driver can be reselected if its fare becomes unavailable', async (t) => {
  const f = assignmentFixture(t, { fareQuoteVersion: 1, fail: true });
  t.mock.method(Route, 'findOne', async () => ({ _id: f.user.botState.routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Driver, 'find', async () => []);
  await handleBookingUpdate(message('/menu'), 'passenger');
  assert.equal(f.user.botState.step, 'drivers');
  assert.equal(String(f.user.botState.orderId), f.orderId);
  assert.equal(f.getOrder().driverId, undefined);
});

test('expired or rejected assignment is never retried', async (t) => {
  const f = assignmentFixture(t, { excluded: true });
  await handleBookingUpdate(message('/menu'), 'passenger');
  assert.equal(f.user.botState.step, 'offered');
  assert.equal(User.updateOne.mock.callCount(), 0);
  assert.equal(Order.findOneAndUpdate.mock.callCount(), 0);
});

test('an expired assigned offer is not retried or announced as a fresh offer', async (t) => {
  const f = assignmentFixture(t);
  Object.assign(f.getOrder(), { driverId: f.driverId, offerExpiresAt: new Date(Date.now() - 1000) });
  await handleBookingUpdate(message('/menu'), 'passenger');
  assert.equal(f.user.botState.step, 'offered');
  assert.equal(User.updateOne.mock.callCount(), 0);
  assert.ok(!f.calls.some((c) => c.text === 'Buyurtma haydovchiga yuborildi.'));
});

test('another pending driver does not release an unresolved legacy assignment claim', async (t) => {
  const f = assignmentFixture(t);
  f.getOrder().driverId = oid();
  await handleBookingUpdate(message('/menu'), 'passenger');
  assert.equal(f.user.botState.step, 'creating');
  assert.equal(User.updateOne.mock.callCount(), 0);
});

test('uncertain assignment remains locked but its owner can cancel the order', async (t) => {
  const f = assignmentFixture(t, { fail: true });
  await handleBookingUpdate(message('/menu'), 'passenger');
  assert.equal(f.user.botState.step, 'creating');
  assert.equal(String(f.user.botState.orderId), f.orderId);
  await handleBookingUpdate(callback(`o:cancel:${f.orderId}`, 'cancel', 99, 44), 'passenger');
  assert.equal(f.getOrder().status, 'pending');
  await handleBookingUpdate(callback(`o:cancel:${f.orderId}`), 'passenger');
  assert.equal(f.getOrder().status, 'cancelled');
  assert.equal(f.user.botState, undefined);
});

for (const matches of [true, false]) {
  test(`driver recovery ${matches ? 'recognizes a committed configuration' : 'resumes without resetting seats'}`, async (t) => {
    mockTelegram(t);
    const routeId = oid(); const driverId = oid();
    const user = { _id: oid(), telegramId: '44', role: 'driver', fullName: 'Driver', phone: '+123456789',
      registration: { completed: true, step: 'complete' }, botState: { step: 'creating', nonce: 'driverclaim', routeId,
        fromStop: 0, toStop: 1, seats: 4, updatedAt: new Date() } };
    const driver = { _id: driverId, carModel: 'Car', carNumber: '12345', activeRoute: matches ? routeId : oid(),
      fromStopIndex: 0, toStopIndex: 1, direction: 'forward', totalSeats: 4, availableSeats: 1, pickupAlongRoute: true, isActive: true };
    const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
    t.mock.method(User, 'findOne', async () => snapshot(user));
    t.mock.method(Driver, 'findOne', async () => driver);
    t.mock.method(Driver, 'findById', () => query(driver));
    t.mock.method(Driver, 'updateOne', async (filter, update, options) => {
      assert.deepEqual(update, { $inc: { __v: 1 } }); assert.equal(options.session, session); return { matchedCount: 1 };
    });
    t.mock.method(User, 'findOneAndUpdate', async (filter, update, options) => {
      assert.equal(filter['botState.nonce'], 'driverclaim'); assert.equal(options.session, session);
      user.botState = update.$set ? update.$set.botState : undefined; return snapshot(user);
    });
    t.mock.method(Route, 'findOne', () => query({ _id: routeId, isActive: true, orderedStops: [{}, {}] }));
    t.mock.method(mongoose, 'startSession', async () => session);
    await handleBookingUpdate(message('/menu'), 'driver');
    assert.equal(driver.availableSeats, 1);
    assert.equal(user.botState?.step, matches ? undefined : 'seats');
  });
}

test('real replica set serializes concurrent recovery and preserves occupied seats',
  { skip: !process.env.MONGODB_TEST_URI && 'MONGODB_TEST_URI is not configured' }, async (t) => {
    mockTelegram(t);
    NotificationOutbox.create.mock.restore();
    await mongoose.connect(process.env.MONGODB_TEST_URI, { dbName: `bot_recovery_${oid()}`, serverSelectionTimeoutMS: 10000 });
    try {
      await Promise.all([User.createCollection(), Passenger.createCollection(), Driver.createCollection(),
        Route.createCollection(), Order.createCollection(), NotificationOutbox.createCollection()]);
      const route = await Route.create({ name: 'Test', orderedStops: [0, 1].map((n) => ({ name: `S${n}`, order: n, latitude: 0, longitude: 0 })) });
      const passengerUser = await User.create({ telegramId: '44', role: 'passenger', fullName: 'Ali', phone: '+123456789',
        registration: { completed: true, step: 'complete' } });
      const passenger = await Passenger.create({ userId: passengerUser._id });
      const driverUser = await User.create({ telegramId: '55', role: 'driver', fullName: 'Driver', phone: '+123456789',
        registration: { completed: true, step: 'complete' } });
      const driver = await Driver.create({ userId: driverUser._id, carModel: 'Car', carNumber: '12345', isActive: true,
        activeRoute: route._id, fromStopIndex: 0, toStopIndex: 1, direction: 'forward', pickupAlongRoute: true, totalSeats: 4, availableSeats: 4 });
      const order = await Order.create({ passengerId: passenger._id, routeId: route._id, fromStop: 0, toStop: 1,
        seats: 2, status: 'pending', botManaged: true });
      await User.updateOne({ _id: passengerUser._id }, { $set: { botState: { step: 'creating', nonce: 'claim', operation: 'assign',
        orderId: order._id, selectedDriverId: driver._id, routeId: route._id, fromStop: 0, toStop: 1, seats: 2, updatedAt: new Date() } } });
      await Promise.all(Array.from({ length: 4 }, () => handleBookingUpdate(message('/menu'), 'passenger')));
      assert.equal(String((await Order.findById(order._id)).driverId), String(driver._id));
      assert.equal(await NotificationOutbox.countDocuments({ orderId: order._id, type: 'offer' }), 1);
      assert.equal((await User.findById(passengerUser._id)).botState.step, 'offered');

      const { acceptSelectedOrder } = await import('../src/services/bookingService.js');
      await acceptSelectedOrder({ orderId: order._id, driverId: driver._id });
      await User.updateOne({ _id: driverUser._id }, { $set: { botState: { step: 'creating', nonce: 'driverclaim', routeId: route._id,
        fromStop: 0, toStop: 1, seats: 4, updatedAt: new Date() } } });
      const driverMenu = { message: { from: { id: 55 }, chat: { id: 55, type: 'private' }, text: '/menu' } };
      await Promise.all([handleBookingUpdate(driverMenu, 'driver'), handleBookingUpdate(driverMenu, 'driver')]);
      assert.equal((await Driver.findById(driver._id)).availableSeats, 2);
      assert.equal((await User.findById(driverUser._id)).botState?.step, undefined);
    } finally {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });