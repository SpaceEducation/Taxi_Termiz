import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { env } from '../src/config/env.js';
import User from '../src/models/User.js';
import Driver from '../src/models/Driver.js';
import Passenger from '../src/models/Passenger.js';
import Route from '../src/models/Route.js';
import Order from '../src/models/Order.js';
import { regions, getPlaces } from '../src/services/placeCatalog.js';
import { handleBookingUpdate } from '../src/bots/bookingBot.js';

const oid = () => String(new mongoose.Types.ObjectId());
const q = (value) => ({ session: async () => value, then: (yes, no) => Promise.resolve(value).then(yes, no) });
const copy = (u) => ({ ...u, botState: u.botState && { ...u.botState } });
const msg = (text, id = 200) => ({ message: { message_id: id, text, from: { id: 44 }, chat: { id: 44, type: 'private' } } });
const cb = (data) => ({ callback_query: { id: 'callback', data, from: { id: 44 }, message: { message_id: 100, chat: { id: 44, type: 'private' } } } });

function fixture(t, role = 'driver') {
  t.mock.property(env, 'taxiBotToken', '2'); t.mock.property(env, 'clientBotToken', '1');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ method: url.split('/').pop(), ...JSON.parse(options.body) });
    return { ok: true, async json() { return { ok: true, result: true }; } };
  });
  const user = { _id: oid(), telegramId: '44', role, fullName: 'Ali', phone: '+998901234567', registration: { completed: true, step: 'complete' } };
  const driver = { _id: oid(), userId: user._id, carModel: 'Car', carNumber: '01 A 123 BC', isActive: false, totalSeats: 4, availableSeats: 4 };
  const passenger = { _id: oid(), userId: user._id };
  let route = null; let activeOrder = false; let orders = []; let writes = 0;
  t.mock.method(User, 'findOne', async () => copy(user));
  t.mock.method(User, 'findById', async () => ({ fullName: 'Driver', phone: '+998909999999' }));
  t.mock.method(User, 'findOneAndUpdate', async (filter, update) => {
    if (typeof filter['botState.step'] === 'string' && (filter['botState.step'] !== user.botState?.step || filter['botState.nonce'] !== user.botState?.nonce)) return null;
    if (filter['botState.step']?.$nin?.includes(user.botState?.step)) return null;
    if (filter.$or && user.lastFareMessageId != null && user.lastFareMessageId >= filter.$or[1].lastFareMessageId.$lt) return null;
    if (update.$unset) user.botState = undefined;
    if (update.$set?.botState) user.botState = { ...update.$set.botState };
    if (update.$set?.lastFareMessageId) user.lastFareMessageId = update.$set.lastFareMessageId;
    return copy(user);
  });
  t.mock.method(Driver, 'findOne', async () => driver);
  t.mock.method(Passenger, 'findOne', async () => passenger);
  t.mock.method(Driver, 'findById', () => q(driver));
  t.mock.method(Driver, 'find', async (filter) => {
    if (driver.isActive && String(filter.activeRoute) === String(driver.activeRoute) && filter.direction === driver.direction) return [driver];
    return [];
  });
  t.mock.method(Driver, 'updateOne', async (filter, update) => {
    assert.equal(String(filter._id), driver._id);
    if (update.$set) Object.assign(driver, update.$set);
    if (update.$inc) driver.__v = (driver.__v || 0) + update.$inc.__v;
    writes++;
    return { matchedCount: 1 };
  });
  t.mock.method(Route.collection, 'createIndex', async () => 'name_1');
  t.mock.method(Route, 'findOneAndUpdate', async (filter, update) => {
    if (!route) route = { _id: oid(), ...update.$setOnInsert };
    assert.equal(filter.name, route.name);
    return route;
  });
  t.mock.method(Route, 'findOne', (filter) => q(route && ((filter.name && filter.name === route.name) || (filter._id && String(filter._id) === String(route._id))) ? route : null));
  t.mock.method(Route, 'findById', (id) => q(route && String(route._id) === String(id) ? route : null));
  t.mock.method(Route, 'find', () => ({ sort: () => ({ limit: async () => [] }) }));
  t.mock.method(Order, 'exists', () => q(activeOrder ? { _id: oid() } : null));
  t.mock.method(Order, 'find', () => ({ sort: () => ({ limit: async () => orders }) }));
  t.mock.method(mongoose, 'startSession', async () => ({ async withTransaction(fn) { await fn(); }, async endSession() {} }));
  const send = async (text, id) => handleBookingUpdate(msg(text, id), role);
  const act = async (action) => handleBookingUpdate(cb(`b:${user.botState.nonce}:${action}`), role);
  return { user, driver, calls, send, act, getRoute: () => route, writes: () => writes,
    setActiveOrder: (v) => { activeOrder = v; }, setOrders: (value) => { orders = value; } };
}

const regionA = regions[0]; const regionB = regions[1];
const placeA = getPlaces(regionA.id)[0]; const placeB = getPlaces(regionB.id)[0];
async function endpoints(f, fromRegion = regionA, from = placeA, toRegion = regionB, to = placeB) {
  await f.act(`region:${fromRegion.id}`); await f.act(`place:${from.id}`);
  await f.act(`region:${toRegion.id}`); await f.act(`place:${to.id}`);
}
const lastMessage = (f) => f.calls.filter((call) => call.method === 'sendMessage').at(-1);
async function clickVisibleButton(f, text) {
  const sent = f.calls.filter((call) => call.method === 'sendMessage').at(-1);
  const button = sent?.reply_markup?.inline_keyboard?.flat().find((item) => item.text === text);
  assert.ok(button, `expected visible inline button ${text}`);
  await handleBookingUpdate(cb(button.callback_data), 'driver');
}

test('nationwide destination displays clickable seat options and creates no route before confirmation', async (t) => {
  const f = fixture(t);
  await f.send('Ishni boshlash');
  await clickVisibleButton(f, regionA.name);
  await clickVisibleButton(f, placeA.name);
  await clickVisibleButton(f, regionB.name);
  assert.equal(f.user.botState.step, 'destPlace');
  assert.equal(f.getRoute(), null);
  assert.equal(Route.findOneAndUpdate.mock.callCount(), 0);
  await clickVisibleButton(f, placeB.name);

  const seatPrompt = lastMessage(f);
  assert.match(seatPrompt.text, /Avtomobil sig‘imini tanlang/);
  const seatButtons = seatPrompt.reply_markup.inline_keyboard.flat()
    .filter((button) => /^(?:[1-9]|1[0-2])$/.test(button.text));
  assert.deepEqual(seatButtons.map((button) => button.text), Array.from({ length: 12 }, (_, i) => String(i + 1)));
  assert.ok(seatButtons.every((button) => button.callback_data === `b:${f.user.botState.nonce}:seats:${button.text}`));
  assert.equal(f.getRoute(), null);
  assert.equal(Route.findOneAndUpdate.mock.callCount(), 0);

  await clickVisibleButton(f, '4');
  assert.equal(f.user.botState.step, 'fare');
  assert.equal(f.getRoute(), null);
  await f.send('50000', 202);
  assert.equal(f.user.botState.step, 'review');
  assert.equal(f.getRoute(), null);
  assert.equal(Route.findOneAndUpdate.mock.callCount(), 0);
  await clickVisibleButton(f, '✅ Tasdiqlash');
  assert.ok(f.getRoute());
  assert.equal(Route.findOneAndUpdate.mock.callCount(), 1);
  assert.equal(f.driver.isActive, true);
});

test('nationwide driver start: navigation, fare validation, confirmation, fencing, and stop', async (t) => {
  const f = fixture(t);
  await f.send('/menu');
  assert.deepEqual(lastMessage(f).reply_markup.keyboard.flat().map((b) => b.text), ['🟢 Ishni boshlash', '🧭 Yo‘nalishim']);
  await f.send('🟢 Ishni boshlash');
  assert.equal(f.user.botState.step, 'originRegion');
  assert.equal(lastMessage(f).reply_markup.inline_keyboard.flat().filter((b) => b.callback_data.includes(':region:')).length, 14);
  const stale = `b:${f.user.botState.nonce}:region:${regionA.id}`;
  await f.act(`region:${regionA.id}`);
  await handleBookingUpdate(cb(stale), 'driver');
  assert.equal(f.user.botState.step, 'originPlace');
  await f.act('back'); assert.equal(f.user.botState.step, 'originRegion');
  await endpoints(f);
  assert.equal(f.user.botState.step, 'seats'); assert.equal(f.getRoute(), null);
  assert.ok(lastMessage(f).reply_markup.inline_keyboard.flat().some((button) => button.callback_data.endsWith(':seats:4')));
  await f.act('seats:4');
  for (const bad of ['-1', '1.5', '1000000001', 'NaN']) await f.send(bad, 201);
  assert.equal(f.user.botState.step, 'fare'); assert.equal(f.getRoute(), null);
  await Promise.all([f.send('50000', 202), f.send('50000', 202)]);
  assert.equal(f.user.botState.step, 'review');
  assert.match(lastMessage(f).text, /50,000 so‘m/);
  assert.equal(f.getRoute(), null); assert.equal(f.writes(), 0);
  const confirm = `b:${f.user.botState.nonce}:activate`;
  await handleBookingUpdate(cb(confirm), 'driver');
  assert.equal(f.user.botState, undefined);
  assert.equal(f.driver.isActive, true); assert.equal(f.driver.fare, 50000);
  assert.equal(f.driver.totalSeats, 4); assert.equal(f.driver.__v, 1);
  assert.equal(f.driver.fromStopIndex, f.getRoute().pointIds.indexOf(placeA.id));
  assert.deepEqual(f.getRoute().coordinates, []);
  assert.equal(f.writes(), 1);
  await handleBookingUpdate(cb(confirm), 'driver'); assert.equal(f.writes(), 1);
  await f.send('/menu');
  const activeMenu = lastMessage(f).reply_markup.keyboard.flat().map((b) => b.text);
  for (const text of ['🔴 Ishni tugatish', '⚙️ Profil sozlamalari', '💰 Balans', 'Faol buyurtmalar', 'Buyurtmalar tarixi', 'Yordam']) assert.ok(activeMenu.includes(text));
  await f.send('⚙️ Profil sozlamalari'); assert.match(lastMessage(f).text, /Car 01 A 123 BC/);
  const settingsButton = lastMessage(f).reply_markup.inline_keyboard[0][0].callback_data;
  await handleBookingUpdate(cb(settingsButton), 'driver'); assert.equal(f.user.botState.step, 'originRegion');
  await handleBookingUpdate(cb(settingsButton), 'driver'); assert.equal(f.user.botState.step, 'originRegion');
  await f.act('cancel');
  await f.send('💰 Balans'); assert.match(lastMessage(f).text, /joriy qilinmagan/);
  await f.send('🔴 Ishni tugatish'); assert.equal(f.driver.isActive, false);
  assert.deepEqual(lastMessage(f).reply_markup.keyboard.flat().map((b) => b.text), ['🟢 Ishni boshlash', '🧭 Yo‘nalishim']);
  assert.ok(f.calls.flatMap((c) => c.reply_markup?.inline_keyboard?.flat() || []).every((b) => Buffer.byteLength(b.callback_data) < 64));
});

test('cancel and stale/wrong-role selections never create a route', async (t) => {
  const f = fixture(t);
  await f.send('Ishni boshlash'); await endpoints(f); await f.act('seats:3'); await f.send('0', 201);
  const old = `b:${f.user.botState.nonce}:activate`;
  await f.act('cancel'); assert.equal(f.getRoute(), null);
  await handleBookingUpdate(cb(old), 'driver'); assert.equal(f.getRoute(), null);
  f.user.role = 'passenger';
  await handleBookingUpdate(cb(old), 'passenger'); assert.equal(f.getRoute(), null);
});

test('passenger searches exact pairs without creation, retries, and sees driver fare without phone', async (t) => {
  const f = fixture(t, 'passenger');
  await f.send('Taksi chaqirish'); await f.act('nation'); await endpoints(f);
  assert.equal(f.user.botState.step, 'destPlace'); assert.equal(f.getRoute(), null);
  assert.match(lastMessage(f).text, /Boshqa manzil/);
  await f.act('back'); assert.equal(f.user.botState.step, 'destRegion');
  await f.act('cancel');
  // Use the real route service to seed the same exact pair, not the passenger flow.
  const { ensurePointRoute } = await import('../src/services/pointRouteService.js');
  const pair = await ensurePointRoute(placeA.id, placeB.id);
  Object.assign(f.driver, { isActive: true, activeRoute: pair.route._id, direction: pair.fromStopIndex < pair.toStopIndex ? 'forward' : 'reverse', fromStopIndex: pair.fromStopIndex, toStopIndex: pair.toStopIndex, pickupAlongRoute: true, availableSeats: 3, fare: 0 });
  await f.send('Buyurtma berish'); await f.act('nation'); await endpoints(f);
  assert.equal(f.user.botState.step, 'seats');
  await f.act('seats:2'); await f.act('confirm');
  assert.match(lastMessage(f).text, /Narx: 0 so‘m/);
  assert.ok(!lastMessage(f).text.includes('+998909999999'));
  assert.equal(Route.findOneAndUpdate.mock.callCount(), 1);
});

test('active orders prevent nationwide reconfiguration and recovery preserves fare and seats', async (t) => {
  const f = fixture(t);
  f.driver.isActive = true; f.driver.availableSeats = 2;
  f.setActiveOrder(true);
  await f.send('Yo‘nalishni sozlash'); await endpoints(f); await f.act('seats:6'); await f.send('75000', 201); await f.act('activate');
  assert.equal(f.user.botState.step, 'review'); assert.equal(f.user.botState.fare, 75000);
  assert.equal(f.driver.availableSeats, 2);
  assert.equal(f.driver.fare, undefined);
  assert.equal(f.writes(), 1); // recovery's version fence only
  await f.act('cancel'); assert.equal(f.driver.isActive, true);
});

test('stopping with an active order shows order-management actions and leaves driver inactive', async (t) => {
  const f = fixture(t);
  f.driver.isActive = true;
  f.setOrders([{ _id: oid(), routeId: oid(), fromStop: 0, toStop: 1, seats: 2, status: 'accepted', createdAt: new Date() }]);

  await f.send('🔴 Ishni tugatish');

  assert.equal(f.driver.isActive, false);
  const sent = f.calls.filter((call) => call.method === 'sendMessage');
  const inactiveMenu = sent.find((call) => call.reply_markup?.keyboard);
  assert.deepEqual(inactiveMenu.reply_markup.keyboard.flat().map((button) => button.text), ['🟢 Ishni boshlash', '🧭 Yo‘nalishim']);
  const managedOrder = sent.find((call) => call.reply_markup?.inline_keyboard?.flat().some((button) => button.callback_data?.startsWith('o:')));
  assert.ok(managedOrder, 'active order summary should include management buttons');
  assert.deepEqual(managedOrder.reply_markup.inline_keyboard.flat().map((button) => button.text), ['🏁 Safarni yakunlash', '🚫 Buyurtmani bekor qilish', '📞 Aloqa ma’lumotlari']);
  assert.equal(f.driver.isActive, false);
});

test('interrupted route resolution resumes the same confirmed configuration', async (t) => {
  const f = fixture(t);
  t.mock.method(console, 'error', () => {});
  Route.collection.createIndex.mock.mockImplementationOnce(async () => { throw new Error('connection lost'); });
  await f.send('Ishni boshlash'); await endpoints(f); await f.act('seats:4'); await f.send('45000', 201);
  await f.act('activate');
  assert.equal(f.user.botState.step, 'resolving');
  assert.equal(f.getRoute(), null); assert.equal(f.writes(), 0);
  await f.send('/menu');
  assert.equal(f.user.botState, undefined);
  assert.equal(f.driver.fare, 45000); assert.equal(f.driver.isActive, true);
  assert.equal(Route.findOneAndUpdate.mock.callCount(), 1);
});

test('old fare messages cannot be replayed after returning to fare input', async (t) => {
  const f = fixture(t);
  await f.send('Ishni boshlash'); await endpoints(f); await f.act('seats:2');
  await f.send('12000', 201); assert.equal(f.user.botState.step, 'review');
  await f.act('back'); assert.equal(f.user.botState.step, 'fare');
  await f.send('12000', 201); assert.equal(f.user.botState.step, 'fare');
  await f.send('13000', 202); assert.equal(f.user.botState.fare, 13000);
});

test('the reverse passenger pair uses the same route with reversed stop indices', async (t) => {
  const f = fixture(t, 'passenger');
  const { ensurePointRoute } = await import('../src/services/pointRouteService.js');
  const pair = await ensurePointRoute(placeA.id, placeB.id);
  await f.send('Taksi chaqirish'); await f.act('nation'); await endpoints(f, regionB, placeB, regionA, placeA);
  assert.equal(String(f.user.botState.routeId), String(pair.route._id));
  assert.equal(f.user.botState.fromStop, pair.toStopIndex);
  assert.equal(f.user.botState.toStop, pair.fromStopIndex);
  assert.equal(Route.findOneAndUpdate.mock.callCount(), 1);
});
