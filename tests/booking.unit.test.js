import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Route from '../src/models/Route.js';
import Driver from '../src/models/Driver.js';
import Order from '../src/models/Order.js';
import Passenger from '../src/models/Passenger.js';
import User from '../src/models/User.js';
import NotificationOutbox from '../src/models/NotificationOutbox.js';
import { getMyOrders, acceptOrder, createOrder } from '../src/controllers/orderController.js';
import { listMatchingDrivers, createPendingOrder, assignDriver, acceptSelectedOrder, cancelBooking, getExpiringOrders,
  rejectSelectedOrder, expireSelectedOrder, completeBooking } from '../src/services/bookingService.js';

const oid = () => new mongoose.Types.ObjectId();
const query = (value) => ({ session: async () => value, then: (resolve, reject) => Promise.resolve(value).then(resolve, reject) });

test('invalid inputs never reach the database', async () => {
  await assert.rejects(listMatchingDrivers({ routeId: { $ne: null }, fromStop: 0, toStop: 1, seats: 1 }), { status: 400 });
  await assert.rejects(listMatchingDrivers({ routeId: oid(), fromStop: 0, toStop: 1, seats: 1, excludedDriverIds: [null] }), { status: 400 });
  await assert.rejects(acceptSelectedOrder({ orderId: 'bad', driverId: oid() }), { status: 400 });
  await assert.rejects(completeBooking({ orderId: 'bad', driverId: oid() }), { status: 400 });
  await assert.rejects(completeBooking({ orderId: oid(), driverId: { $ne: null } }), { status: 400 });
  await assert.rejects(cancelBooking({ orderId: oid(), actorRole: 'admin', actorId: oid() }), { status: 400 });
  await assert.rejects(getExpiringOrders({ limit: 0 }), { status: 400 });
});

test('matching validates trip and constructs directed, bounded database predicates', async (t) => {
  const route = { _id: oid(), isActive: true, orderedStops: [{}, {}, {}, {}, {}] };
  t.mock.method(Route, 'findById', () => query(route));
  let filter;
  t.mock.method(Driver, 'find', (value) => { filter = value; return []; });
  const excluded = oid();
  await listMatchingDrivers({ routeId: route._id, fromStop: 1, toStop: 3, seats: 2, excludedDriverIds: [excluded] });
  assert.equal(filter.direction, 'forward');
  assert.deepEqual(filter.fromStopIndex, { $gte: 0, $lte: 1, $mod: [1, 0] });
  assert.deepEqual(filter.toStopIndex, { $gte: 3, $lte: 4, $mod: [1, 0] });
  assert.deepEqual(filter._id.$nin, [excluded]);
  await listMatchingDrivers({ routeId: route._id, fromStop: 3, toStop: 1, seats: 1 });
  assert.equal(filter.direction, 'reverse');
  assert.deepEqual(filter.fromStopIndex, { $gte: 3, $lte: 4, $mod: [1, 0] });
  assert.deepEqual(filter.toStopIndex, { $gte: 0, $lte: 1, $mod: [1, 0] });
  for (const [fromStop, toStop, seats] of [[1, 1, 1], [-1, 1, 1], [1, 5, 1], [0, 1, 1.5], [0, 1, 13]]) {
    await assert.rejects(listMatchingDrivers({ routeId: route._id, fromStop, toStop, seats }), { status: 400 });
  }
});

test('accept requires selected driver and deadline and transaction rolls back on unavailable seats', async (t) => {
  const driverId = oid(); const orderId = oid(); const routeId = oid();
  const order = { _id: orderId, driverId, routeId, fromStop: 0, toStop: 1, seats: 2, status: 'pending' };
  const route = { _id: routeId, isActive: true, orderedStops: [{}, {}] };
  let ended = false; let aborted = false; let orderFilter; let seatFilter;
  const session = { async withTransaction(fn, options) {
    assert.equal(options.writeConcern.w, 'majority');
    try { await fn(); } catch (error) { aborted = true; throw error; }
  }, async endSession() { ended = true; } };
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(Order, 'findOne', (filter) => { assert.equal(filter.$or[0].driverId, driverId); return query(order); });
  t.mock.method(Route, 'findById', () => query(route));
  t.mock.method(Order, 'findOneAndUpdate', async (filter, update, options) => {
    orderFilter = filter; assert.equal(update.$set.status, 'accepted'); assert.equal(options.session, session); return order;
  });
  t.mock.method(Driver, 'updateOne', async (filter, update, options) => {
    seatFilter = filter; assert.equal(update.$inc.availableSeats, -2); assert.equal(options.session, session); return { modifiedCount: 0 };
  });
  await assert.rejects(acceptSelectedOrder({ orderId, driverId }), { status: 409 });
  assert.equal(orderFilter.$or.length, 1);
  assert.equal(orderFilter.$or[0].driverId, driverId);
  assert.ok(orderFilter.$or[0].offerExpiresAt.$gt instanceof Date);
  assert.equal(seatFilter.availableSeats.$gte, 2);
  assert.equal(aborted, true);
  assert.equal(ended, true);
});

test('cancellation authorizes actors and refunds only accepted orders', async (t) => {
  const passengerId = oid(); const driverId = oid(); const orderId = oid();
  const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
  t.mock.method(mongoose, 'startSession', async () => session);
  let order = { _id: orderId, passengerId, driverId, seats: 2, status: 'accepted' };
  let refunds = 0;
  t.mock.method(Order, 'findById', () => query(order));
  t.mock.method(Order, 'findOneAndUpdate', async (filter, update, options) => {
    assert.equal(filter.status, order.status);
    assert.equal(options.session, session);
    assert.equal(update.$set.status, 'cancelled');
    return { ...order, status: 'cancelled' };
  });
  t.mock.method(Driver, 'updateOne', async (filter, update, options) => {
    assert.equal(filter._id, driverId);
    assert.equal(update.$inc.availableSeats, 2);
    assert.equal(options.session, session);
    refunds++;
    return { modifiedCount: 1 };
  });
  await assert.rejects(cancelBooking({ orderId, actorRole: 'driver', actorId: oid() }), { status: 403 });
  assert.equal(refunds, 0);
  await cancelBooking({ orderId, actorRole: 'passenger', actorId: passengerId });
  assert.equal(refunds, 1);
  order = { ...order, status: 'pending', driverId: undefined };
  await assert.rejects(cancelBooking({ orderId, actorRole: 'driver', actorId: driverId }), { status: 403 });
  await cancelBooking({ orderId, actorRole: 'passenger', actorId: passengerId });
  assert.equal(refunds, 1);
});

test('completion checks ownership and status, rechecks the write, and never modifies seats', async (t) => {
  const orderId = oid(); const driverId = oid(); const other = oid();
  let order = { _id: orderId, driverId, status: 'accepted', botManaged: false };
  let writes = 0; let loseRace = false; let ended = 0;
  const session = { async withTransaction(fn, options) {
    assert.deepEqual(options, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
    await fn();
  }, async endSession() { ended++; } };
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(Order, 'findById', () => query(order));
  t.mock.method(Driver, 'updateOne', async () => { throw new Error('completion must not touch seats'); });
  t.mock.method(NotificationOutbox, 'create', async () => { throw new Error('non-bot order enqueued'); });
  t.mock.method(Order, 'findOneAndUpdate', async (filter, update, options) => {
    writes++;
    assert.equal(filter._id, orderId);
    assert.equal(String(filter.driverId).toLowerCase(), String(driverId));
    assert.equal(filter.status, order.status);
    assert.deepEqual(update, { $set: { status: 'completed' } });
    assert.deepEqual(options, { new: true, session });
    if (loseRace) return null;
    order = { ...order, status: 'completed' };
    return order;
  });
  order = null;
  await assert.rejects(completeBooking({ orderId, driverId }), { status: 404 });
  order = { _id: orderId, driverId, status: 'accepted' };
  await assert.rejects(completeBooking({ orderId, driverId: other }), { status: 403 });
  order.driverId = undefined;
  await assert.rejects(completeBooking({ orderId, driverId }), { status: 403 });
  order.driverId = driverId;
  for (const status of ['pending', 'completed', 'cancelled']) {
    order.status = status;
    await assert.rejects(completeBooking({ orderId, driverId }), { status: 409 });
  }
  assert.equal(writes, 0);
  for (const status of ['accepted', 'in_progress']) {
    order.status = status;
    const result = await completeBooking({ orderId, driverId: String(driverId).toUpperCase() });
    assert.equal(result.status, 'completed');
    await assert.rejects(completeBooking({ orderId, driverId }), { status: 409 });
  }
  order.status = 'accepted'; loseRace = true;
  await assert.rejects(completeBooking({ orderId, driverId }), { status: 409 });
  assert.equal(writes, 3);
  assert.equal(ended, 11);
});

test('bot completion validates and queues both events transactionally; insertion failure aborts', async (t) => {
  const orderId = oid(); const driverId = oid();
  const order = { _id: orderId, driverId, status: 'accepted', botManaged: true };
  let failInsert = true; let aborted = 0; let ended = 0; let events;
  const session = { async withTransaction(fn) { try { await fn(); } catch (error) { aborted++; throw error; } },
    async endSession() { ended++; } };
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(Order, 'findById', () => query(order));
  t.mock.method(Order, 'findOneAndUpdate', async () => ({ ...order, status: 'completed' }));
  t.mock.method(NotificationOutbox, 'create', async (documents, options) => {
    assert.deepEqual(options, { session });
    if (failInsert) throw new Error('injected outbox failure');
    events = documents;
    return documents;
  });
  await assert.rejects(completeBooking({ orderId, driverId }), /injected outbox failure/);
  failInsert = false;
  await completeBooking({ orderId: String(orderId).toUpperCase(), driverId: String(driverId).toUpperCase() });
  assert.equal(aborted, 1);
  assert.equal(ended, 2);
  assert.deepEqual(events.map((event) => ({ id: event._id, orderId: event.orderId, driverId: event.driverId,
    type: event.type, recipient: event.recipient, status: event.status, attempts: event.attempts })),
  ['passenger', 'driver'].map((recipient) => ({ id: `${orderId}:completed:${recipient}`, orderId, driverId,
    type: 'completed', recipient, status: 'pending', attempts: 0 })));
  for (const event of events) {
    assert.ok(event.nextAttemptAt instanceof Date);
    await event.validate();
  }
});

test('rejection and expiration exclude the selected driver and guard the deadline', async (t) => {
  const orderId = oid(); const driverId = oid();
  const deadline = new Date(Date.now() - 1000);
  const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
  t.mock.method(mongoose, 'startSession', async () => session);
  let operation;
  t.mock.method(Order, 'findOneAndUpdate', async (filter, update, options) => {
    operation = { filter, update, options };
    return { _id: orderId, status: 'pending' };
  });
  await rejectSelectedOrder({ orderId, driverId });
  assert.equal(operation.filter.driverId, driverId);
  assert.ok(operation.filter.offerExpiresAt.$gt instanceof Date);
  assert.equal(operation.update.$addToSet.excludedDriverIds, driverId);
  assert.equal(operation.update.$unset.driverId, 1);
  assert.equal(operation.update.$unset.quotedFare, 1);
  assert.equal(operation.update.$unset.creationQuotedFare, undefined);
  t.mock.method(Order, 'findOne', (filter) => {
    assert.ok(filter.offerExpiresAt.$lte instanceof Date);
    return query({ _id: orderId, driverId, offerExpiresAt: deadline });
  });
  t.mock.method(NotificationOutbox, 'create', async (documents, options) => {
    assert.deepEqual(documents, [{ _id: `${orderId}:${driverId}:${deadline.getTime()}`,
      orderId, driverId, offerExpiresAt: deadline, status: 'pending' }]);
    assert.equal(options.session, session);
    return documents;
  });
  await expireSelectedOrder({ orderId });
  assert.equal(operation.filter.driverId, driverId);
  assert.equal(operation.filter.offerExpiresAt, deadline);
  assert.equal(operation.update.$addToSet.excludedDriverIds, driverId);
  assert.equal(operation.update.$unset.quotedFare, 1);
  assert.equal(operation.update.$unset.creationQuotedFare, undefined);
});

// Small matcher for the MongoDB predicates exercised below (including missing fields).
function matches(document, filter) {
  const equal = (a, b) => b == null ? a == null : a != null && String(a) === String(b);
  return Object.entries(filter).every(([key, condition]) => {
    if (key === '$or') return condition.some((branch) => matches(document, branch));
    const value = document[key];
    if (condition && typeof condition === 'object' && !(condition instanceof Date) && !(condition instanceof mongoose.Types.ObjectId)) {
      if ('$ne' in condition && (Array.isArray(value) ? value.some((v) => equal(v, condition.$ne)) : equal(value, condition.$ne))) return false;
      if ('$gt' in condition && !(value != null && value > condition.$gt)) return false;
      return true;
    }
    return equal(value, condition);
  });
}

test('legacy HTTP eligibility preserves bot exclusivity and rechecks the write', async (t) => {
  const driverId = oid(); const other = oid(); const orderId = oid(); const routeId = oid();
  const route = { _id: routeId, isActive: true, orderedStops: [{}, {}] };
  const base = { _id: orderId, status: 'pending', routeId, fromStop: 0, toStop: 1, seats: 1 };
  const future = new Date(Date.now() + 60000); const past = new Date(Date.now() - 60000);
  let current; let beforeWrite; let writes = 0;
  const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(NotificationOutbox, 'create', async (events) => events);
  t.mock.method(Route, 'findById', () => query(route));
  t.mock.method(Order, 'findOne', (filter) => query(matches(current, filter) ? { ...current } : null));
  t.mock.method(Order, 'findOneAndUpdate', async (filter, update, options) => {
    assert.equal(options.session, session);
    if (beforeWrite) beforeWrite();
    if (!matches(current, filter)) return null;
    writes++;
    current = { ...current, ...update.$set };
    delete current.offerExpiresAt;
    return current;
  });
  t.mock.method(Driver, 'updateOne', async (filter, update, options) => {
    assert.equal(filter._id, driverId);
    assert.equal(filter.availableSeats.$gte, 1);
    assert.equal(update.$inc.availableSeats, -1);
    assert.equal(options.session, session);
    return { modifiedCount: 1 };
  });
  const cases = [
    ['missing source and assignment', {}, true, true],
    ['explicit normal source and null fields', { botManaged: false, driverId: null, offerExpiresAt: null }, true, true],
    ['legacy selected', { driverId }, true, true],
    ['legacy selected by another', { driverId: other }, true, false],
    ['legacy excluded driver', { excludedDriverIds: [driverId] }, true, false],
    ['unassigned priced offer requires a new selection', { quotedFare: 10000 }, true, false],
    ['legacy unassigned without opt-in', {}, false, false],
    ['legacy selected without opt-in', { driverId }, false, false],
    ['bot unassigned', { botManaged: true }, true, false],
    ['bot selected without deadline', { botManaged: true, driverId }, true, false],
    ['bot selected by another', { botManaged: true, driverId: other, offerExpiresAt: future }, true, false],
    ['bot selected and unexpired', { botManaged: true, driverId, offerExpiresAt: future }, false, true],
    ['API selected and unexpired', { botManaged: false, driverId, offerExpiresAt: future }, true, true],
    ['expired selected', { driverId, offerExpiresAt: past }, true, false],
    ['unassigned with deadline', { offerExpiresAt: future }, true, false]
  ];
  for (const [label, fields, allowLegacy, allowed] of cases) {
    current = { ...base, ...fields };
    const promise = acceptSelectedOrder({ orderId, driverId, allowLegacy });
    if (allowed) {
      const result = await promise;
      assert.equal(result.status, 'accepted', label);
      assert.equal(result.driverId, driverId, label);
    } else await assert.rejects(promise, { status: 409 }, label);
  }
  const previousWrites = writes;
  current = { ...base };
  beforeWrite = () => { current.driverId = other; current.botManaged = true; current.offerExpiresAt = future; };
  await assert.rejects(acceptSelectedOrder({ orderId, driverId, allowLegacy: true }), { status: 409 });
  assert.equal(writes, previousWrites);
  current = { ...base, driverId, botManaged: true, offerExpiresAt: future };
  beforeWrite = () => { current.offerExpiresAt = past; };
  await assert.rejects(acceptSelectedOrder({ orderId, driverId, allowLegacy: true }), { status: 409 });
  assert.equal(writes, previousWrites);
});

test('source flag defaults to API and bot creation requires an explicit flag', async (t) => {
  const passengerId = oid(); const routeId = oid();
  const route = { _id: routeId, isActive: true, orderedStops: [{}, {}] };
  const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(Route, 'findById', () => query(route));
  t.mock.method(Passenger, 'exists', () => query(true));
  t.mock.method(Order, 'create', async ([fields], options) => {
    assert.equal(options.session, session);
    return [fields];
  });
  const args = { passengerId, routeId, fromStop: 0, toStop: 1, seats: 1 };
  assert.equal((await createPendingOrder(args)).botManaged, false);
  assert.equal((await createPendingOrder({ ...args, botManaged: true })).botManaged, true);
  await assert.rejects(createPendingOrder({ ...args, botManaged: 'bot' }), { status: 400 });
  assert.equal(new Order({ ...args }).botManaged, false);
  assert.equal(Order.hydrate({ ...args }).botManaged, false);
});

test('creation identity validates the exact original request even after order transitions', async (t) => {
  const passengerId = oid(); const routeId = oid(); const driverId = oid(); const orderId = oid();
  const args = { orderId, passengerId, routeId, fromStop: 0, toStop: 1, seats: 2, driverId, botManaged: true };
  const route = { _id: routeId, isActive: true, orderedStops: [{}, {}] };
  const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
  let stored; let creates = 0;
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(Order, 'findById', () => query(stored));
  t.mock.method(Route, 'findById', () => query(route));
  t.mock.method(Passenger, 'exists', () => query(true));
  t.mock.method(Driver, 'findOne', () => query({ _id: driverId }));
  t.mock.method(Driver, 'updateOne', async () => ({ matchedCount: 1 }));
  t.mock.method(NotificationOutbox, 'create', async (events, options) => {
    assert.equal(options.session, session);
    assert.equal(events[0].type, 'offer');
    return events;
  });
  t.mock.method(Order, 'create', async ([doc], options) => {
    assert.equal(options.session, session);
    creates++;
    stored = Order.hydrate(doc.toObject());
    return [stored];
  });
  const first = await createPendingOrder(args);
  assert.equal(String(first._id), String(orderId));
  assert.equal(String(first.get('creationDriverId')), String(driverId));
  stored.status = 'cancelled';
  stored.driverId = oid();
  assert.equal(await createPendingOrder(args), stored);
  assert.equal(creates, 1);
  for (const change of [{ passengerId: oid() }, { routeId: oid() }, { fromStop: 1 }, { toStop: 0 },
    { seats: 1 }, { driverId: oid() }, { driverId: undefined }, { botManaged: false }]) {
    await assert.rejects(createPendingOrder({ ...args, ...change }), { status: 409 });
  }
  stored = Order.hydrate({ ...stored.toObject(), creationDriverId: undefined });
  await assert.rejects(createPendingOrder(args), { status: 409 });
  await assert.rejects(createPendingOrder({ ...args, orderId: 'invalid' }), { status: 400 });
});

test('duplicate insertion resolves only from a fresh majority read of the winning request', async (t) => {
  const args = { orderId: oid(), passengerId: oid(), routeId: oid(), fromStop: 0, toStop: 1, seats: 1, botManaged: false };
  const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
  let reads = 0; let winner;
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(Order, 'findById', () => {
    reads++;
    if (reads % 2 === 1) return query(null);
    return { read(value) { assert.equal(value, 'primary'); return this; }, readConcern(value) { assert.equal(value, 'majority'); return Promise.resolve(winner); } };
  });
  t.mock.method(Route, 'findById', () => query({ _id: args.routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Passenger, 'exists', () => query(true));
  t.mock.method(Order, 'create', async ([doc]) => { winner = Order.hydrate(doc.toObject()); throw Object.assign(new Error('duplicate'), { code: 11000 }); });
  const order = await createPendingOrder(args);
  assert.equal(order.get('creationDriverId'), null);
  assert.equal(String(order._id), String(args.orderId));
  assert.equal(reads, 2);
});

test('duplicate insertion never adopts a conflicting or absent winner', async (t) => {
  const args = { orderId: oid(), passengerId: oid(), routeId: oid(), fromStop: 0, toStop: 1, seats: 1, botManaged: true };
  const duplicate = Object.assign(new Error('duplicate'), { code: 11000 });
  let winner = Order.hydrate({ _id: args.orderId, passengerId: oid(), routeId: args.routeId, fromStop: 0, toStop: 1, seats: 1, botManaged: true, creationDriverId: null });
  let inTransaction = true;
  t.mock.method(mongoose, 'startSession', async () => ({ async withTransaction(fn) { inTransaction = true; await fn(); }, async endSession() { inTransaction = false; } }));
  t.mock.method(Order, 'findById', () => inTransaction ? query(null) : { read() { return this; }, readConcern: async () => winner });
  t.mock.method(Route, 'findById', () => query({ _id: args.routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Passenger, 'exists', () => query(true));
  t.mock.method(Order, 'create', async () => { throw duplicate; });
  await assert.rejects(createPendingOrder(args), { status: 409 });
  winner = null;
  await assert.rejects(createPendingOrder(args), (error) => error === duplicate);
});

test('real replica set serializes idempotent creation and fences abandoned claims',
  { skip: !process.env.MONGODB_TEST_URI && 'MONGODB_TEST_URI is not configured' }, async () => {
    await mongoose.connect(process.env.MONGODB_TEST_URI, { dbName: `creation_test_${oid()}`, serverSelectionTimeoutMS: 10000 });
    try {
      const route = await Route.create({ name: 'Test', orderedStops: [0, 1].map((n) => ({ name: `S${n}`, order: n, latitude: 0, longitude: 0 })) });
      const passenger = await Passenger.create({ userId: oid() });
      const driver = await Driver.create({ userId: oid(), isActive: true, activeRoute: route._id, direction: 'forward', fromStopIndex: 0, toStopIndex: 1, pickupAlongRoute: true, totalSeats: 2, availableSeats: 2 });
      const orderId = oid();
      const user = await User.create({ telegramId: String(oid()), role: 'passenger', botState: { step: 'creating', nonce: 'claim', orderId, operation: 'create', selectedDriverId: driver._id, routeId: route._id, fromStop: 0, toStop: 1, seats: 1 } });
      const args = { orderId, passengerId: passenger._id, routeId: route._id, fromStop: 0, toStop: 1, seats: 1, driverId: driver._id, botManaged: true, claim: { userId: user._id, nonce: 'claim' } };
      const orders = await Promise.all(Array.from({ length: 4 }, () => createPendingOrder(args)));
      assert.ok(orders.every((order) => String(order._id) === String(orderId)));
      assert.equal(await Order.countDocuments({ _id: orderId }), 1);
      await assert.rejects(createPendingOrder({ ...args, seats: 2 }), { status: 409 });
      const nextId = oid();
      await User.updateOne({ _id: user._id }, { $set: { 'botState.step': 'drivers', 'botState.orderId': nextId } });
      await assert.rejects(createPendingOrder({ ...args, orderId: nextId }), { status: 409 });
      assert.equal(await Order.countDocuments({ _id: nextId }), 0);

      await User.updateOne({ _id: user._id }, { $set: { 'botState.step': 'creating', 'botState.nonce': 'race', 'botState.orderId': nextId } });
      const abandon = async () => {
        const session = await mongoose.startSession();
        try {
          await session.withTransaction(async () => {
            if (await Order.findById(nextId).session(session)) return;
            await User.updateOne({ _id: user._id, 'botState.step': 'creating', 'botState.nonce': 'race', 'botState.orderId': nextId },
              { $set: { 'botState.step': 'drivers', 'botState.nonce': 'abandoned' } }, { session });
          }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
        } finally { await session.endSession(); }
      };
      const results = await Promise.allSettled([createPendingOrder({ ...args, orderId: nextId, claim: { userId: user._id, nonce: 'race' } }), abandon()]);
      assert.equal(results[1].status, 'fulfilled');
      const created = await Order.exists({ _id: nextId });
      const current = await User.findById(user._id);
      assert.equal(current.botState.step, created ? 'creating' : 'drivers');
      if (!created) assert.equal(results[0].reason?.status, 409);
    } finally {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

test('HTTP lists only eligible matching orders and opts in to legacy acceptance', async (t) => {
  const userId = oid(); const driverId = oid(); const other = oid(); const routeId = oid();
  const driver = { _id: driverId, isActive: true, activeRoute: routeId, direction: 'forward', pickupAlongRoute: true, availableSeats: 2, fromStopIndex: 0, toStopIndex: 2 };
  const base = { _id: oid(), routeId, status: 'pending', fromStop: 0, toStop: 1, seats: 1 };
  const future = new Date(Date.now() + 60000);
  const orders = [
    { ...base, label: 'legacy unassigned' },
    { ...base, label: 'legacy selected', driverId },
    { ...base, label: 'API targeted', driverId, offerExpiresAt: future },
    { ...base, label: 'bot targeted', botManaged: true, driverId, offerExpiresAt: future },
    { ...base, label: 'bot unassigned', botManaged: true },
    { ...base, label: 'bot missing deadline', botManaged: true, driverId },
    { ...base, label: 'other driver', driverId: other },
    { ...base, label: 'excluded', excludedDriverIds: [driverId] },
    { ...base, label: 'expired', driverId, offerExpiresAt: new Date(Date.now() - 1000) },
    { ...base, label: 'wrong segment', fromStop: 1, toStop: 0 },
    { ...base, label: 'too many seats', seats: 3 }
  ];
  t.mock.method(User, 'findOne', async () => ({ _id: userId }));
  t.mock.method(Driver, 'findOne', async () => driver);
  t.mock.method(Order, 'find', (filter) => ({ sort() { return this; }, populate: async () => orders.filter((o) => matches(o, filter)) }));
  const req = { requestedRole: 'driver', telegramUser: { telegramId: '1' }, params: { id: String(base._id) } };
  const res = { json(body) { this.body = body; return this; } };
  await getMyOrders(req, res);
  assert.deepEqual(res.body.orders.map((o) => o.label), ['legacy unassigned', 'legacy selected', 'API targeted', 'bot targeted']);
  const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(Order, 'findOne', (filter) => query(matches(base, filter) ? base : null));
  t.mock.method(Route, 'findById', () => query({ _id: routeId, isActive: true, orderedStops: [{}, {}, {}] }));
  t.mock.method(Order, 'findOneAndUpdate', async (filter, update) => matches(base, filter) ? { ...base, ...update.$set } : null);
  t.mock.method(Driver, 'updateOne', async () => ({ matchedCount: 1, modifiedCount: 1 }));
  await acceptOrder(req, res, (error) => { throw error; });
  assert.equal(res.body.order.driverId, driverId);
  assert.equal(res.body.order.status, 'accepted');
});

test('HTTP creation cannot set the bot-origin flag', async (t) => {
  const userId = oid(); const passengerId = oid(); const routeId = oid();
  t.mock.method(User, 'findOne', async () => ({ _id: userId }));
  t.mock.method(Passenger, 'findOne', async () => ({ _id: passengerId }));
  t.mock.method(Passenger, 'exists', () => query(true));
  t.mock.method(Route, 'findById', () => query({ _id: routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(mongoose, 'startSession', async () => ({ async withTransaction(fn) { await fn(); }, async endSession() {} }));
  t.mock.method(Order, 'create', async ([fields]) => [fields]);
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await createOrder({ telegramUser: { telegramId: '1' }, body: { routeId: String(routeId), fromStop: 0, toStop: 1, seats: 1, botManaged: true } }, res, (error) => { throw error; });
  assert.equal(res.code, 201);
  assert.equal(res.body.order.botManaged, false);
});

test('bot transitions enqueue stable role events inside the transaction; legacy transitions do not', async (t) => {
  const orderId = oid(); const passengerId = oid(); const driverId = oid(); const routeId = oid();
  const deadline = new Date(Date.now() + 120000);
  let botManaged = true; let operation; let failInsert = false; let aborted = 0;
  const inserted = [];
  const session = { async withTransaction(fn) { try { await fn(); } catch (error) { aborted++; throw error; } }, async endSession() {} };
  t.mock.method(mongoose, 'startSession', async () => session);
  const base = () => ({ _id: orderId, passengerId, driverId, routeId, fromStop: 0, toStop: 1,
    seats: 1, status: 'pending', botManaged, offerExpiresAt: deadline, excludedDriverIds: [driverId] });
  t.mock.method(Route, 'findById', () => query({ _id: routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Driver, 'findOne', () => query({ _id: driverId }));
  t.mock.method(Driver, 'updateOne', async () => ({ matchedCount: 1, modifiedCount: 1 }));
  t.mock.method(Order, 'findOne', () => query(operation === 'assign' ? { ...base(), driverId: undefined, excludedDriverIds: [] } : base()));
  t.mock.method(Order, 'findById', () => query({ ...base(), status: 'accepted' }));
  t.mock.method(Order, 'findOneAndUpdate', async (filter, update) => {
    if (operation === 'assign') return { ...base(), offerExpiresAt: deadline };
    if (operation === 'accept') return { ...base(), status: 'accepted' };
    if (operation === 'reject') return { ...base(), driverId: undefined };
    return { ...base(), status: 'cancelled' };
  });
  t.mock.method(NotificationOutbox, 'create', async (events, options) => {
    assert.equal(options.session, session);
    if (failInsert) throw new Error('injected outbox failure');
    inserted.push(...events);
    return events;
  });
  const calls = {
    assign: () => assignDriver({ orderId, passengerId, driverId }),
    accept: () => acceptSelectedOrder({ orderId, driverId }),
    reject: () => rejectSelectedOrder({ orderId, driverId }),
    cancel: () => cancelBooking({ orderId, actorRole: 'passenger', actorId: passengerId })
  };
  for (operation of Object.keys(calls)) {
    failInsert = true;
    await assert.rejects(calls[operation](), /injected outbox failure/);
    failInsert = false;
    await calls[operation]();
  }
  assert.equal(aborted, 4);
  assert.deepEqual(inserted.map((e) => e._id), [
    `${orderId}:offer:${driverId}:${deadline.getTime()}`,
    `${orderId}:accepted:passenger`, `${orderId}:accepted:driver`,
    `${orderId}:rejected:${driverId}:passenger`,
    `${orderId}:cancelled:passenger`, `${orderId}:cancelled:driver`
  ]);
  assert.deepEqual(inserted.map((e) => e.type), ['offer', 'accepted', 'accepted', 'rejected', 'cancelled', 'cancelled']);
  assert.deepEqual(inserted[3].excludedDriverIds, [driverId]);
  botManaged = false;
  for (operation of Object.keys(calls)) await calls[operation]();
  assert.equal(inserted.length, 6);
});

test('unassigned bot cancellation queues only its passenger', async (t) => {
  const orderId = oid(); const passengerId = oid();
  const order = { _id: orderId, passengerId, status: 'pending', botManaged: true };
  const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(Order, 'findById', () => query(order));
  t.mock.method(Order, 'findOneAndUpdate', async () => ({ ...order, status: 'cancelled' }));
  const create = t.mock.method(NotificationOutbox, 'create', async (events, options) => {
    assert.equal(options.session, session);
    return events;
  });
  await cancelBooking({ orderId, actorRole: 'passenger', actorId: passengerId });
  const [events] = create.mock.calls[0].arguments;
  assert.equal(events.length, 1);
  assert.equal(events[0]._id, `${orderId}:cancelled:passenger`);
  assert.equal(events[0].driverId, undefined);
  await new NotificationOutbox(events[0]).validate();
  await new NotificationOutbox({ _id: 'legacy', orderId, driverId: oid(), offerExpiresAt: new Date(), status: 'pending' }).validate();
});

test('creation fences the exact quote, preserves its original identity, and rejects missing or changed fares', async (t) => {
  const args = { orderId: oid(), passengerId: oid(), routeId: oid(), driverId: oid(), fromStop: 0, toStop: 1, seats: 1, quotedFare: 0, botManaged: true };
  const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
  let stored; let driverFare = 0; let fenceAllowed = true; let writes = 0;
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(Order, 'findById', () => query(stored));
  t.mock.method(Route, 'findById', () => query({ _id: args.routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Passenger, 'exists', () => query(true));
  t.mock.method(Driver, 'findOne', (filter) => query((filter.fare ?? undefined) === driverFare ? { _id: args.driverId, fare: driverFare } : null));
  t.mock.method(Driver, 'updateOne', async (filter, update, options) => {
    assert.equal(filter.fare, 0); assert.deepEqual(update, { $inc: { __v: 1 } }); assert.equal(options.session, session);
    return { matchedCount: fenceAllowed ? 1 : 0 };
  });
  t.mock.method(Order, 'create', async ([doc]) => { writes++; stored = Order.hydrate(doc.toObject()); return [stored]; });
  t.mock.method(NotificationOutbox, 'create', async (docs) => docs);
  await assert.rejects(createPendingOrder({ ...args, quotedFare: undefined }), { status: 409 });
  driverFare = 1;
  await assert.rejects(createPendingOrder(args), { status: 409 });
  driverFare = 0; fenceAllowed = false;
  await assert.rejects(createPendingOrder(args), { status: 409 });
  assert.equal(writes, 0);
  fenceAllowed = true;
  const order = await createPendingOrder(args);
  assert.equal(order.quotedFare, 0); assert.equal(order.creationQuotedFare, 0);
  order.quotedFare = 50000; order.driverId = oid();
  assert.equal(await createPendingOrder(args), order);
  await assert.rejects(createPendingOrder({ ...args, quotedFare: 50000 }), { status: 409 });
  await assert.rejects(createPendingOrder({ ...args, quotedFare: undefined }), { status: 409 });
  for (const value of [-1, 0.1, 1000000001, NaN, null, '0']) {
    await assert.rejects(createPendingOrder({ ...args, quotedFare: value }), { status: 400 });
  }
});

test('unquoted API creation accepts any driver fare and preserves request identity across retries', async (t) => {
  const args = { orderId: oid(), passengerId: oid(), routeId: oid(), driverId: oid(), fromStop: 0, toStop: 1, seats: 1 };
  let driverFare; let stored; let fenceAllowed = true; let creates = 0; let queries = 0; let simulateRetry = false;
  const session = { async withTransaction(fn) { if (simulateRetry) await fn(); await fn(); }, async endSession() {} };
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(Route, 'findById', () => query({ _id: args.routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Passenger, 'exists', () => query(true));
  t.mock.method(Order, 'findById', () => query(stored));
  t.mock.method(Driver, 'findOne', (filter) => {
    queries++;
    assert.equal('fare' in filter, false);
    return query({ _id: args.driverId, fare: driverFare });
  });
  t.mock.method(Driver, 'updateOne', async (filter, update, options) => {
    assert.equal('fare' in filter, false);
    assert.deepEqual(update, { $inc: { __v: 1 } });
    assert.equal(options.session, session);
    return { matchedCount: fenceAllowed ? 1 : 0 };
  });
  t.mock.method(Order, 'create', async ([doc]) => { creates++; stored = Order.hydrate(doc.toObject()); return [stored]; });
  for (const fare of [undefined, null, 0, 25000]) {
    driverFare = fare; stored = undefined;
    const order = await createPendingOrder(args);
    assert.equal(order.quotedFare, undefined);
    assert.equal(order.creationQuotedFare, undefined);
    assert.equal(String(order.creationDriverId), String(args.driverId));
    driverFare = 50000;
    assert.equal(await createPendingOrder(args), order);
    await assert.rejects(createPendingOrder({ ...args, quotedFare: 25000 }), { status: 409 });
  }
  const previous = creates;
  stored = undefined; fenceAllowed = false;
  await assert.rejects(createPendingOrder(args), { status: 409 });
  assert.equal(creates, previous);
  stored = undefined; fenceAllowed = true; simulateRetry = true;
  const retried = await createPendingOrder(args);
  assert.equal(retried.quotedFare, undefined);
  assert.equal(creates, previous + 1);
  assert.ok(queries >= 6);
});

test('duplicate unquoted API creation adopts the original winning request after a fare change', async (t) => {
  const args = { orderId: oid(), passengerId: oid(), routeId: oid(), driverId: oid(), fromStop: 0, toStop: 1, seats: 1 };
  let inTransaction = true; let winner;
  const session = { async withTransaction(fn) { await fn(); }, async endSession() { inTransaction = false; } };
  t.mock.method(mongoose, 'startSession', async () => { inTransaction = true; return session; });
  t.mock.method(Order, 'findById', () => inTransaction ? query(null) : {
    read(value) { assert.equal(value, 'primary'); return this; },
    async readConcern(value) { assert.equal(value, 'majority'); return winner; }
  });
  t.mock.method(Route, 'findById', () => query({ _id: args.routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Passenger, 'exists', () => query(true));
  t.mock.method(Driver, 'findOne', (filter) => { assert.equal('fare' in filter, false); return query({ fare: 25000 }); });
  t.mock.method(Driver, 'updateOne', async (filter) => { assert.equal('fare' in filter, false); return { matchedCount: 1 }; });
  t.mock.method(Order, 'create', async ([doc]) => {
    winner = Order.hydrate(doc.toObject());
    winner.status = 'cancelled';
    throw Object.assign(new Error('duplicate'), { code: 11000 });
  });
  const result = await createPendingOrder(args);
  assert.equal(result, winner);
  assert.equal(result.creationQuotedFare, undefined);
  assert.equal(result.quotedFare, undefined);
  assert.equal(result.status, 'cancelled');
});

test('unquoted API driver assignment and HTTP creation ignore a current fare', async (t) => {
  const passengerId = oid(); const routeId = oid(); const driverId = oid(); const orderId = oid();
  const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
  const order = { _id: orderId, passengerId, routeId, fromStop: 0, toStop: 1, seats: 1, status: 'pending', botManaged: false, quotedFare: 10000 };
  let reads = 0; let fences = 0;
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(Route, 'findById', () => query({ _id: routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Passenger, 'exists', () => query(true));
  t.mock.method(Passenger, 'findOne', async () => ({ _id: passengerId }));
  t.mock.method(User, 'findOne', async () => ({ _id: oid() }));
  t.mock.method(Driver, 'findOne', (filter) => {
    reads++; assert.equal('fare' in filter, false); return query({ _id: driverId, fare: 25000 });
  });
  t.mock.method(Driver, 'updateOne', async (filter, update, options) => {
    fences++; assert.equal('fare' in filter, false); assert.equal(options.session, session);
    assert.deepEqual(update, { $inc: { __v: 1 } }); return { matchedCount: 1 };
  });
  t.mock.method(Order, 'findOne', () => query(order));
  t.mock.method(Order, 'findOneAndUpdate', async (filter, update) => {
    assert.deepEqual(filter.botManaged, { $ne: true });
    assert.equal(update.$unset.quotedFare, 1);
    return { ...order, ...update.$set, quotedFare: undefined };
  });
  t.mock.method(Order, 'create', async ([fields]) => [fields]);
  const assigned = await assignDriver({ orderId, passengerId, driverId });
  assert.equal(assigned.quotedFare, undefined);
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await createOrder({ telegramUser: { telegramId: '1' }, body: { routeId: String(routeId), driverId: String(driverId), fromStop: 0, toStop: 1, seats: 1 } }, res, (error) => { throw error; });
  assert.equal(res.code, 201);
  assert.equal(res.body.order.quotedFare, undefined);
  assert.equal(reads, 2); assert.equal(fences, 2);
});

test('explicit API quotes still require an exact fare and transactional fence', async (t) => {
  const args = { passengerId: oid(), routeId: oid(), driverId: oid(), fromStop: 0, toStop: 1, seats: 1, quotedFare: 0 };
  let driverFare = 1; let fenceAllowed = true; let writes = 0;
  const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(Route, 'findById', () => query({ _id: args.routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Passenger, 'exists', () => query(true));
  t.mock.method(Driver, 'findOne', (filter) => {
    assert.equal(filter.fare, 0);
    return query(driverFare === 0 ? { fare: driverFare } : null);
  });
  t.mock.method(Driver, 'updateOne', async (filter, update, options) => {
    assert.equal(filter.fare, 0); assert.equal(options.session, session);
    assert.deepEqual(update, { $inc: { __v: 1 } });
    return { matchedCount: fenceAllowed ? 1 : 0 };
  });
  t.mock.method(Order, 'create', async ([fields]) => { writes++; return [fields]; });
  await assert.rejects(createPendingOrder(args), { status: 409 });
  driverFare = 0; fenceAllowed = false;
  await assert.rejects(createPendingOrder(args), { status: 409 });
  assert.equal(writes, 0);
  fenceAllowed = true;
  assert.equal((await createPendingOrder(args)).quotedFare, 0);
  assert.equal(writes, 1);
});

test('acceptance guards absent bot fares but preserves unpriced legacy API acceptance', async (t) => {
  const driverId = oid(); const orderId = oid(); const routeId = oid();
  let order; let driverFare; let seatFilter; let aborted = 0;
  const session = { async withTransaction(fn) { try { await fn(); } catch (error) { aborted++; throw error; } }, async endSession() {} };
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(Route, 'findById', () => query({ _id: routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Order, 'findOne', () => query(order));
  t.mock.method(Order, 'findOneAndUpdate', async (filter, update) => {
    assert.equal(filter.quotedFare, order.quotedFare ?? null);
    assert.deepEqual(filter.botManaged, order.botManaged ? true : { $ne: true });
    return { ...order, ...update.$set };
  });
  t.mock.method(Driver, 'updateOne', async (filter) => {
    seatFilter = filter;
    return { modifiedCount: !('fare' in filter) || (filter.fare ?? null) === (driverFare ?? null) ? 1 : 0 };
  });
  t.mock.method(NotificationOutbox, 'create', async (events) => events);
  const base = { _id: orderId, routeId, driverId, fromStop: 0, toStop: 1, seats: 1, status: 'pending' };
  for (const quotedFare of [undefined, null]) {
    order = { ...base, botManaged: true, quotedFare }; driverFare = 0;
    await assert.rejects(acceptSelectedOrder({ orderId, driverId }), { status: 409 });
    assert.equal(seatFilter.fare, null);
    driverFare = undefined;
    await acceptSelectedOrder({ orderId, driverId });
    assert.equal(seatFilter.fare, null);
    order = { ...base, botManaged: false, quotedFare }; driverFare = 25000;
    await acceptSelectedOrder({ orderId, driverId, allowLegacy: true });
    assert.equal('fare' in seatFilter, false);
  }
  order = { ...base, botManaged: false, quotedFare: 0 }; driverFare = 25000;
  await assert.rejects(acceptSelectedOrder({ orderId, driverId, allowLegacy: true }), { status: 409 });
  assert.equal(seatFilter.fare, 0);
  assert.equal(aborted, 3);
});

test('rejected and expired quotes are removed without changing creation identity or blocking legacy acceptance', async (t) => {
  const passengerId = oid(); const routeId = oid(); const driverId = oid(); const nextDriver = oid(); const orderId = oid();
  const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
  let current; let phase;
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(Order, 'findById', () => query(current));
  t.mock.method(Order, 'findOne', () => query({ ...current }));
  t.mock.method(Route, 'findById', () => query({ _id: routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Order, 'findOneAndUpdate', async (filter, update) => {
    if (phase === 'accept') {
      assert.equal(matches(current, filter), true);
      current = { ...current, ...update.$set };
    } else {
      assert.equal(filter.driverId, driverId);
      assert.equal(update.$unset.quotedFare, 1);
      current.excludedDriverIds = [driverId];
    }
    for (const key of Object.keys(update.$unset || {})) delete current[key];
    return current;
  });
  t.mock.method(Driver, 'updateOne', async (filter) => {
    assert.equal('fare' in filter, false);
    return { modifiedCount: 1 };
  });
  t.mock.method(NotificationOutbox, 'create', async (events) => events);
  const args = { orderId, passengerId, routeId, driverId, fromStop: 0, toStop: 1, seats: 1, quotedFare: 10000 };
  for (const operation of ['reject', 'expire']) {
    phase = operation;
    current = { _id: orderId, passengerId, routeId, driverId, creationDriverId: driverId, creationQuotedFare: 10000,
      fromStop: 0, toStop: 1, seats: 1, quotedFare: 10000, botManaged: false, status: 'pending',
      offerExpiresAt: new Date(Date.now() + (operation === 'reject' ? 60000 : -60000)) };
    if (operation === 'reject') await rejectSelectedOrder({ orderId, driverId });
    else await expireSelectedOrder({ orderId });
    assert.equal(current.quotedFare, undefined);
    assert.equal(current.creationQuotedFare, 10000);
    assert.equal(await createPendingOrder(args), current);
    await assert.rejects(createPendingOrder({ ...args, quotedFare: undefined }), { status: 409 });
    phase = 'accept';
    const accepted = await acceptSelectedOrder({ orderId, driverId: nextDriver, allowLegacy: true });
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.driverId, nextDriver);
    assert.equal(accepted.creationQuotedFare, 10000);
  }
});

test('reassignment replaces only the selected quote and acceptance guards that snapshot', async (t) => {
  const orderId = oid(); const passengerId = oid(); const driverId = oid(); const routeId = oid();
  const session = { async withTransaction(fn) { await fn(); }, async endSession() {} };
  let order = { _id: orderId, passengerId, routeId, fromStop: 0, toStop: 1, seats: 2, status: 'pending', quotedFare: 12000, botManaged: true };
  let driverFare = 25000; let seatFilter; let available = true;
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(NotificationOutbox, 'create', async (events) => events);
  t.mock.method(Route, 'findById', () => query({ _id: routeId, isActive: true, orderedStops: [{}, {}] }));
  t.mock.method(Order, 'findOne', () => query(order));
  t.mock.method(Driver, 'findOne', (filter) => query((filter.fare ?? undefined) === driverFare ? { fare: driverFare } : null));
  t.mock.method(Driver, 'updateOne', async (filter, update) => {
    if (update.$inc.__v) return { matchedCount: filter.fare === (driverFare ?? null) ? 1 : 0 };
    seatFilter = filter;
    return { modifiedCount: available && (!('fare' in filter) || (filter.fare ?? undefined) === driverFare) ? 1 : 0 };
  });
  t.mock.method(Order, 'findOneAndUpdate', async (filter, update) => {
    if (update.$set.status === 'accepted') {
      assert.equal(filter.quotedFare, order.quotedFare ?? null);
      return { ...order, status: 'accepted' };
    }
    order = { ...order, ...update.$set };
    if (update.$unset?.quotedFare) delete order.quotedFare;
    return order;
  });
  await assert.rejects(assignDriver({ orderId, passengerId, driverId, quotedFare: 12000 }), { status: 409 });
  await assert.rejects(assignDriver({ orderId, passengerId, driverId }), { status: 409 });
  await assignDriver({ orderId, passengerId, driverId, quotedFare: 25000 });
  assert.equal(order.quotedFare, 25000);
  driverFare = 30000;
  await assert.rejects(acceptSelectedOrder({ orderId, driverId }), { status: 409 });
  assert.equal(seatFilter.fare, 25000);
  driverFare = 25000;
  assert.equal((await acceptSelectedOrder({ orderId, driverId })).status, 'accepted');
  order = { ...order, driverId: null }; driverFare = undefined;
  await assignDriver({ orderId, passengerId, driverId });
  assert.equal(order.quotedFare, undefined);
  await acceptSelectedOrder({ orderId, driverId });
  assert.equal(seatFilter.fare, null);
});

test('real replica set commits fare snapshots and rejects changed prices without consuming seats',
  { skip: !process.env.MONGODB_TEST_URI && 'MONGODB_TEST_URI is not configured' }, async () => {
    await mongoose.connect(process.env.MONGODB_TEST_URI, { dbName: `fare_test_${oid()}`, serverSelectionTimeoutMS: 10000 });
    try {
      const route = await Route.create({ name: 'Fare test', orderedStops: [0, 1].map((n) => ({ name: `S${n}`, order: n, latitude: 0, longitude: 0 })) });
      const passenger = await Passenger.create({ userId: oid() });
      const common = { isActive: true, activeRoute: route._id, direction: 'forward', fromStopIndex: 0, toStopIndex: 1,
        pickupAlongRoute: true, totalSeats: 2, availableSeats: 2 };
      const first = await Driver.create({ ...common, userId: oid(), fare: 10000 });
      const second = await Driver.create({ ...common, userId: oid(), fare: 20000 });
      const args = { orderId: oid(), passengerId: passenger._id, routeId: route._id, fromStop: 0, toStop: 1,
        seats: 1, driverId: first._id, quotedFare: 10000, botManaged: true };
      const order = await createPendingOrder(args);
      assert.equal(order.quotedFare, 10000);
      await Driver.updateOne({ _id: first._id }, { $set: { fare: 15000 } });
      await assert.rejects(acceptSelectedOrder({ orderId: order._id, driverId: first._id }), { status: 409 });
      assert.equal((await Driver.findById(first._id)).availableSeats, 2);
      assert.equal((await Order.findById(order._id)).status, 'pending');
      await rejectSelectedOrder({ orderId: order._id, driverId: first._id });
      const rejected = await Order.findById(order._id);
      assert.equal(rejected.quotedFare, undefined);
      assert.equal(rejected.creationQuotedFare, 10000);
      assert.equal((await createPendingOrder(args)).quotedFare, undefined);
      await assert.rejects(assignDriver({ orderId: order._id, passengerId: passenger._id, driverId: second._id, quotedFare: 10000 }), { status: 409 });
      const reassigned = await assignDriver({ orderId: order._id, passengerId: passenger._id, driverId: second._id, quotedFare: 20000 });
      assert.equal(reassigned.quotedFare, 20000); assert.equal(reassigned.creationQuotedFare, 10000);
      assert.equal((await createPendingOrder(args)).quotedFare, 20000);
      await assert.rejects(createPendingOrder({ ...args, quotedFare: 20000 }), { status: 409 });
      const accepted = await acceptSelectedOrder({ orderId: order._id, driverId: second._id });
      assert.equal(accepted.quotedFare, 20000);
      assert.equal((await Driver.findById(second._id)).availableSeats, 1);
    } finally {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

test('real replica set preserves unpriced API compatibility and fences unpriced bot offers',
  { skip: !process.env.MONGODB_TEST_URI && 'MONGODB_TEST_URI is not configured' }, async () => {
    await mongoose.connect(process.env.MONGODB_TEST_URI, { dbName: `unpriced_test_${oid()}`, serverSelectionTimeoutMS: 10000 });
    try {
      const route = await Route.create({ name: 'Unpriced test', orderedStops: [0, 1].map((n) => ({ name: `S${n}`, order: n, latitude: 0, longitude: 0 })) });
      const passenger = await Passenger.create({ userId: oid() });
      const common = { isActive: true, activeRoute: route._id, direction: 'forward', fromStopIndex: 0, toStopIndex: 1,
        pickupAlongRoute: true, totalSeats: 4, availableSeats: 4 };
      const apiDriver = await Driver.create({ ...common, userId: oid(), fare: 25000 });
      const botDriver = await Driver.create({ ...common, userId: oid() });
      const base = { passengerId: passenger._id, routeId: route._id, fromStop: 0, toStop: 1, seats: 1 };
      const apiArgs = { ...base, orderId: oid(), driverId: apiDriver._id };
      const orders = await Promise.all(Array.from({ length: 4 }, () => createPendingOrder(apiArgs)));
      assert.ok(orders.every((item) => String(item._id) === String(apiArgs.orderId) && item.quotedFare == null));
      assert.equal(await Order.countDocuments({ _id: apiArgs.orderId }), 1);
      await Driver.updateOne({ _id: apiDriver._id }, { $set: { fare: 30000 } });
      assert.equal((await createPendingOrder(apiArgs)).creationQuotedFare, undefined);
      assert.equal((await acceptSelectedOrder({ orderId: apiArgs.orderId, driverId: apiDriver._id, allowLegacy: true })).status, 'accepted');
      assert.equal((await Driver.findById(apiDriver._id)).availableSeats, 3);

      const botArgs = { ...base, orderId: oid(), driverId: botDriver._id, botManaged: true };
      await createPendingOrder(botArgs);
      await Driver.updateOne({ _id: botDriver._id }, { $set: { fare: 0 } });
      await assert.rejects(acceptSelectedOrder({ orderId: botArgs.orderId, driverId: botDriver._id }), { status: 409 });
      assert.equal((await Driver.findById(botDriver._id)).availableSeats, 4);
      assert.equal((await Order.findById(botArgs.orderId)).status, 'pending');
      await Driver.updateOne({ _id: botDriver._id }, { $unset: { fare: 1 } });
      assert.equal((await acceptSelectedOrder({ orderId: botArgs.orderId, driverId: botDriver._id })).status, 'accepted');
    } finally {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });