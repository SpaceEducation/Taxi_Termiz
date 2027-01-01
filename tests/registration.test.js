import test from 'node:test';
import assert from 'node:assert/strict';
import { createRegistrationHandler } from '../src/bots/registration.js';

const copy = (value) => value == null ? value : structuredClone(value);
const get = (obj, path) => path.split('.').reduce((value, key) => value?.[key], obj);
function set(obj, path, value) {
  const keys = path.split('.');
  const last = keys.pop();
  for (const key of keys) obj = obj[key] ||= {};
  obj[last] = value;
}
function matches(doc, query) {
  return Object.entries(query).every(([key, expected]) => {
    if (key === '$or') return expected.some((part) => matches(doc, part));
    const actual = get(doc, key);
    if (expected && typeof expected === 'object') {
      if ('$exists' in expected) return (actual !== undefined) === expected.$exists;
      if ('$lt' in expected) return actual < expected.$lt;
    }
    return actual === expected;
  });
}
function model(kind) {
  const records = [];
  return {
    records,
    async findOne(query) { return copy(records.find((doc) => matches(doc, query)) || null); },
    async findOneAndUpdate(query, update, options = {}) {
      let doc = records.find((item) => matches(item, query));
      if (!doc && options.upsert) {
        doc = { _id: `${kind}-${records.length + 1}` };
        for (const [key, value] of Object.entries(query)) if (!key.startsWith('$') && typeof value !== 'object') set(doc, key, value);
        Object.assign(doc, copy(update.$setOnInsert || {}));
        if (kind === 'driver') Object.assign(doc, { totalSeats: 4, availableSeats: 4 });
        records.push(doc);
      }
      if (!doc) return null;
      for (const [key, value] of Object.entries(update.$set || {})) set(doc, key, value);
      return copy(doc);
    }
  };
}
function setup() {
  const UserModel = model('user');
  const DriverModel = model('driver');
  const PassengerModel = model('passenger');
  const sent = [];
  let fail = false;
  const send = async (...args) => { if (fail) { fail = false; throw new Error('simulated send failure'); } sent.push(args); };
  const create = () => createRegistrationHandler({ UserModel, DriverModel, PassengerModel, send });
  return { UserModel, DriverModel, PassengerModel, sent, create, failNextSend() { fail = true; } };
}
function message(id, text, extras = {}) {
  return { message: { message_id: id, chat: { id: 44, type: 'private' }, from: { id: 44, first_name: 'Ali', last_name: 'Valiyev' }, text, ...extras } };
}
function contact(id, owner = 44, phone = '+998901234567') {
  return message(id, undefined, { contact: { user_id: owner, phone_number: phone } });
}

test('passenger registration resumes across handler instances and synchronizes profile', async () => {
  const db = setup();
  let handle = db.create();
  await handle(message(1, '/start'), 'passenger');
  assert.equal(db.UserModel.records[0].registration.step, 'name');
  assert.equal(db.PassengerModel.records.length, 0);
  assert.equal(db.sent.at(-1)[3].reply_markup.keyboard[0][0].text, 'Telegram ismimdan foydalanish');
  await handle(message(2, 'Telegram ismimdan foydalanish'), 'passenger');
  assert.equal(db.UserModel.records[0].fullName, 'Ali Valiyev');
  assert.equal(db.UserModel.records[0].registration.step, 'phone');
  handle = db.create();
  await handle(message(3, '/start'), 'passenger');
  assert.equal(db.sent.at(-1)[3].reply_markup.keyboard[0][0].request_contact, true);
  await handle(contact(4, 999), 'passenger');
  assert.equal(db.UserModel.records[0].registration.step, 'phone');
  assert.equal(db.PassengerModel.records.length, 0);
  await handle(message(4, undefined, { contact: { phone_number: '+998901234567' } }), 'passenger');
  assert.equal(db.UserModel.records[0].registration.step, 'phone');
  await handle(contact(5), 'passenger');
  assert.equal(db.UserModel.records[0].registration.completed, true);
  assert.equal(db.PassengerModel.records[0].phone, db.UserModel.records[0].phone);
  assert.equal(db.PassengerModel.records[0].fullName, 'Ali Valiyev');
  assert.equal(db.sent.at(-1)[3].reply_markup.keyboard[0][0].text, 'Profilim');
  await handle(message(6, '/start'), 'passenger');
  assert.equal(db.UserModel.records.length, 1);
  assert.equal(db.PassengerModel.records.length, 1);
});

test('driver completes each step; retry after send failure does not consume the next step', async () => {
  const db = setup();
  let handle = db.create();
  await handle(message(1, '/start'), 'driver');
  await handle(message(2, 'Aziz Karimov'), 'driver');
  await handle(contact(3), 'driver');
  assert.equal(db.DriverModel.records.length, 0);
  handle = db.create();
  db.failNextSend();
  await assert.rejects(handle(message(4, 'Cobalt'), 'driver'), /simulated send failure/);
  assert.equal(db.UserModel.records[0].registration.carModel, 'Cobalt');
  assert.equal(db.UserModel.records[0].registration.step, 'carNumber');
  await handle(message(4, 'Cobalt'), 'driver');
  assert.equal(db.UserModel.records[0].registration.step, 'carNumber');
  await handle(message(5, 'x'), 'driver');
  assert.equal(db.UserModel.records[0].registration.step, 'carNumber');
  await handle(message(6, '01 a 123 bc'), 'driver');
  assert.equal(db.UserModel.records[0].registration.completed, true);
  assert.equal(db.DriverModel.records[0].carModel, 'Cobalt');
  assert.equal(db.DriverModel.records[0].carNumber, '01 A 123 BC');
  assert.equal(db.DriverModel.records[0].totalSeats, 4);
  await handle(message(7, 'Profilim'), 'driver');
  assert.match(db.sent.at(-1)[2], /Cobalt/);
});

test('existing profile resumes without overwriting fields, rejects cross-role and ignores group chats', async () => {
  const db = setup();
  db.UserModel.records.push({ _id: 'existing', telegramId: '44', role: 'passenger', fullName: 'Old Name', phone: '+998901234567' });
  db.PassengerModel.records.push({ _id: 'passenger-1', userId: 'existing', fullName: 'Old Name', phone: '+998901234567' });
  const handle = db.create();
  await handle(message(1, '/start'), 'driver');
  assert.equal(db.DriverModel.records.length, 0);
  assert.match(db.sent.at(-1)[2], /boshqa rolga/);
  await handle(message(2, '/start', { chat: { id: -10, type: 'group' } }), 'passenger');
  assert.equal(db.UserModel.records[0].registration, undefined);
  await handle(message(3, '/start'), 'passenger');
  assert.equal(db.UserModel.records[0].registration.completed, true);
  assert.equal(db.PassengerModel.records.length, 1);
  db.UserModel.records[0].phone = '+998909999999';
  db.PassengerModel.records[0].phone = '+998909999999';
  await handle(message(4, '/start'), 'passenger');
  assert.equal(db.PassengerModel.records[0].phone, '+998909999999');
});

test('partial legacy passenger phone stays synchronized before completion', async () => {
  const db = setup();
  db.UserModel.records.push({ _id: 'legacy', telegramId: '44', role: 'passenger' });
  db.PassengerModel.records.push({ _id: 'passenger-1', userId: 'legacy', phone: '+998901111111' });
  const handle = db.create();
  await handle(message(1, '/start'), 'passenger');
  await handle(message(2, 'Ali Valiyev'), 'passenger');
  assert.equal(db.UserModel.records[0].registration.completed, true);
  assert.equal(db.PassengerModel.records[0].phone, db.UserModel.records[0].phone);
});

test('profile write failure is recoverable on retry without repeating the contact', async () => {
  const db = setup();
  const handle = db.create();
  await handle(message(1, '/start'), 'passenger');
  await handle(message(2, 'Ali Valiyev'), 'passenger');
  const original = db.PassengerModel.findOneAndUpdate;
  let first = true;
  db.PassengerModel.findOneAndUpdate = async (...args) => {
    if (first) { first = false; throw new Error('simulated database failure'); }
    return original(...args);
  };
  await assert.rejects(handle(contact(3), 'passenger'), /simulated database failure/);
  assert.equal(db.UserModel.records[0].registration.step, 'complete');
  assert.equal(db.UserModel.records[0].registration.completed, false);
  await handle(contact(3), 'passenger');
  assert.equal(db.UserModel.records[0].registration.completed, true);
  assert.equal(db.PassengerModel.records[0].phone, '+998901234567');
});

test('existing partial driver resumes with its model and preserves its other fields', async () => {
  const db = setup();
  db.UserModel.records.push({ _id: 'legacy', telegramId: '44', role: 'driver', fullName: 'Ali Valiyev', phone: '+998901111111' });
  db.DriverModel.records.push({ _id: 'driver-1', userId: 'legacy', carModel: 'Nexia', carColor: 'Oq', totalSeats: 3, availableSeats: 2 });
  const handle = db.create();
  await handle(message(1, '/start'), 'driver');
  assert.equal(db.UserModel.records[0].registration.step, 'carNumber');
  await handle(message(2, '01 A 123 BC'), 'driver');
  assert.equal(db.DriverModel.records.length, 1);
  assert.equal(db.DriverModel.records[0].carColor, 'Oq');
  assert.equal(db.DriverModel.records[0].availableSeats, 2);
});