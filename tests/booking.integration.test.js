import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Route from '../src/models/Route.js';
import Driver from '../src/models/Driver.js';
import Passenger from '../src/models/Passenger.js';
import Order from '../src/models/Order.js';
import NotificationOutbox from '../src/models/NotificationOutbox.js';
import User from '../src/models/User.js';
import { startRoute } from '../src/controllers/driverController.js';
import { listMatchingDrivers, createPendingOrder, assignDriver, acceptSelectedOrder,
  rejectSelectedOrder, expireSelectedOrder, cancelBooking, getExpiringOrders, completeBooking } from '../src/services/bookingService.js';

const uri = process.env.MONGODB_TEST_URI;
const oid = () => new mongoose.Types.ObjectId();

test('booking transactions on a real MongoDB replica set', { skip: !uri && 'MONGODB_TEST_URI is not configured' }, async (t) => {
  // Use an isolated disposable database, never the database specified in the URI.
  await mongoose.connect(uri, { dbName: `booking_test_${oid()}`, serverSelectionTimeoutMS: 10000 });
  try {
    const route = await Route.create({ name: 'test', orderedStops: [0, 1, 2, 3].map((n) => ({ name: `S${n}`, order: n, latitude: 0, longitude: 0 })) });
    const passenger = await Passenger.create({ userId: oid() });
    const otherPassenger = await Passenger.create({ userId: oid() });
    const driver = await Driver.create({ userId: oid(), isActive: true, activeRoute: route._id, direction: 'forward', fromStopIndex: 0, toStopIndex: 3, pickupAlongRoute: true, totalSeats: 2, availableSeats: 2 });
    const reverse = await Driver.create({ userId: oid(), isActive: true, activeRoute: route._id, direction: 'reverse', fromStopIndex: 3, toStopIndex: 0, pickupAlongRoute: true, totalSeats: 2, availableSeats: 2 });
    const create = (extra = {}) => createPendingOrder({ passengerId: passenger._id, routeId: route._id, fromStop: 0, toStop: 2, seats: 2, ...extra });

    await t.test('bot outbox records commit atomically with transitions and seat changes', async () => {
      await NotificationOutbox.createCollection();
      const order = await create({ botManaged: true });
      const inject = t.mock.method(NotificationOutbox, 'create', async () => { throw new Error('injected outbox failure'); });
      await assert.rejects(assignDriver({ orderId: order._id, passengerId: passenger._id, driverId: driver._id }), /injected outbox failure/);
      assert.equal((await Order.findById(order._id)).driverId, undefined);
      inject.mock.restore();
      await assignDriver({ orderId: order._id, passengerId: passenger._id, driverId: driver._id });
      assert.equal(await NotificationOutbox.countDocuments({ orderId: order._id, type: 'offer' }), 1);
      const failAccept = t.mock.method(NotificationOutbox, 'create', async () => { throw new Error('injected outbox failure'); });
      await assert.rejects(acceptSelectedOrder({ orderId: order._id, driverId: driver._id }), /injected outbox failure/);
      assert.equal((await Order.findById(order._id)).status, 'pending');
      assert.equal((await Driver.findById(driver._id)).availableSeats, 2);
      failAccept.mock.restore();
      await acceptSelectedOrder({ orderId: order._id, driverId: driver._id });
      assert.equal(await NotificationOutbox.countDocuments({ orderId: order._id, type: 'accepted' }), 2);
      const failCancel = t.mock.method(NotificationOutbox, 'create', async () => { throw new Error('injected outbox failure'); });
      await assert.rejects(cancelBooking({ orderId: order._id, actorRole: 'passenger', actorId: passenger._id }), /injected outbox failure/);
      assert.equal((await Order.findById(order._id)).status, 'accepted');
      assert.equal((await Driver.findById(driver._id)).availableSeats, 0);
      failCancel.mock.restore();
      await cancelBooking({ orderId: order._id, actorRole: 'passenger', actorId: passenger._id });
      assert.equal(await NotificationOutbox.countDocuments({ orderId: order._id, type: 'cancelled' }), 2);
      assert.equal((await Driver.findById(driver._id)).availableSeats, 2);

      const rejected = await create({ driverId: driver._id, botManaged: true });
      const failReject = t.mock.method(NotificationOutbox, 'create', async () => { throw new Error('injected outbox failure'); });
      await assert.rejects(rejectSelectedOrder({ orderId: rejected._id, driverId: driver._id }), /injected outbox failure/);
      assert.equal(String((await Order.findById(rejected._id)).driverId), String(driver._id));
      failReject.mock.restore();
      await rejectSelectedOrder({ orderId: rejected._id, driverId: driver._id });
      assert.equal(await NotificationOutbox.countDocuments({ orderId: rejected._id, type: 'rejected' }), 1);
    });

    await t.test('matching checks direction, segment, capacity and exclusions', async () => {
      const base = { routeId: route._id, fromStop: 0, toStop: 2, seats: 2 };
      assert.deepEqual((await listMatchingDrivers(base)).map((d) => String(d._id)), [String(driver._id)]);
      assert.equal((await listMatchingDrivers({ ...base, excludedDriverIds: [driver._id] })).length, 0);
      assert.deepEqual((await listMatchingDrivers({ ...base, fromStop: 2, toStop: 0 })).map((d) => String(d._id)), [String(reverse._id)]);
      await assert.rejects(create({ fromStop: 3, toStop: 4 }), { status: 400 });
    });

    await t.test('legacy documents remain claimable without exposing bot orders', async () => {
      const peer = await Driver.create({ userId: oid(), isActive: true, activeRoute: route._id, direction: 'forward', fromStopIndex: 0, toStopIndex: 3, pickupAlongRoute: true, totalSeats: 2, availableSeats: 2 });
      const raw = async (extra = {}) => {
        const doc = { _id: oid(), passengerId: passenger._id, routeId: route._id, fromStop: 0, toStop: 2, seats: 2, status: 'pending', ...extra };
        await Order.collection.insertOne(doc);
        return doc;
      };
      const legacy = await raw();
      await assert.rejects(acceptSelectedOrder({ orderId: legacy._id, driverId: driver._id }), { status: 409 });
      const claims = await Promise.allSettled([driver, peer].map((d) => acceptSelectedOrder({ orderId: legacy._id, driverId: d._id, allowLegacy: true })));
      assert.equal(claims.filter((r) => r.status === 'fulfilled').length, 1);
      const winner = claims.find((r) => r.status === 'fulfilled').value;
      assert.ok([String(driver._id), String(peer._id)].includes(String(winner.driverId)));
      assert.equal((await Driver.findById(winner.driverId)).availableSeats, 0);
      await cancelBooking({ orderId: legacy._id, actorRole: 'passenger', actorId: passenger._id });
      assert.equal((await Driver.findById(winner.driverId)).availableSeats, 2);

      const selected = await raw({ driverId: driver._id });
      await assert.rejects(acceptSelectedOrder({ orderId: selected._id, driverId: peer._id, allowLegacy: true }), { status: 409 });
      await acceptSelectedOrder({ orderId: selected._id, driverId: driver._id, allowLegacy: true });
      await cancelBooking({ orderId: selected._id, actorRole: 'passenger', actorId: passenger._id });

      const bot = await create({ driverId: driver._id, botManaged: true });
      await assert.rejects(acceptSelectedOrder({ orderId: bot._id, driverId: peer._id, allowLegacy: true }), { status: 409 });
      await rejectSelectedOrder({ orderId: bot._id, driverId: driver._id });
      await assert.rejects(acceptSelectedOrder({ orderId: bot._id, driverId: peer._id, allowLegacy: true }), { status: 409 });
      const noDeadline = await raw({ botManaged: true, driverId: driver._id });
      await assert.rejects(acceptSelectedOrder({ orderId: noDeadline._id, driverId: driver._id, allowLegacy: true }), { status: 409 });
      const timed = await create({ driverId: driver._id, botManaged: true });
      await assert.rejects(acceptSelectedOrder({ orderId: timed._id, driverId: peer._id, allowLegacy: true }), { status: 409 });
      await acceptSelectedOrder({ orderId: timed._id, driverId: driver._id, allowLegacy: true });
      await cancelBooking({ orderId: timed._id, actorRole: 'passenger', actorId: passenger._id });
      await Driver.deleteOne({ _id: peer._id });
    });

    await t.test('selection, deadline, rejection and expiration persist exclusions', async () => {
      let order = await create();
      await assert.rejects(acceptSelectedOrder({ orderId: order._id, driverId: driver._id }), { status: 409 });
      await assert.rejects(assignDriver({ orderId: order._id, passengerId: otherPassenger._id, driverId: driver._id }), { status: 404 });
      order = await assignDriver({ orderId: order._id, passengerId: passenger._id, driverId: driver._id });
      assert.ok(order.offerExpiresAt.getTime() > Date.now() + 110000);
      await assert.rejects(rejectSelectedOrder({ orderId: order._id, driverId: reverse._id }), { status: 409 });
      order = await rejectSelectedOrder({ orderId: order._id, driverId: driver._id });
      assert.equal(order.status, 'pending');
      assert.equal(order.driverId, undefined);
      assert.ok(order.excludedDriverIds.some((v) => String(v) === String(driver._id)));
      await assert.rejects(assignDriver({ orderId: order._id, passengerId: passenger._id, driverId: driver._id }), { status: 409 });

      order = await create({ driverId: driver._id, botManaged: true });
      await Order.updateOne({ _id: order._id }, { $set: { offerExpiresAt: new Date(Date.now() - 1000) } });
      assert.ok((await getExpiringOrders({ limit: 10 })).some((o) => String(o._id) === String(order._id)));
      await assert.rejects(acceptSelectedOrder({ orderId: order._id, driverId: driver._id }), { status: 409 });
      const expired = await expireSelectedOrder({ orderId: order._id });
      assert.equal(expired.status, 'pending');
      assert.ok(expired.excludedDriverIds.some((v) => String(v) === String(driver._id)));
      assert.equal(await expireSelectedOrder({ orderId: order._id }), null);
    });

    await t.test('concurrent accept and cancel never double charge or refund', async () => {
      const order = await create({ driverId: driver._id, botManaged: true });
      await assert.rejects(acceptSelectedOrder({ orderId: order._id, driverId: reverse._id }), { status: 409 });
      await assert.rejects(cancelBooking({ orderId: order._id, actorRole: 'driver', actorId: reverse._id }), { status: 403 });
      const args = { orderId: order._id, driverId: driver._id };
      const results = await Promise.allSettled([acceptSelectedOrder(args), acceptSelectedOrder(args)]);
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
      assert.equal((await Driver.findById(driver._id)).availableSeats, 0);
      const cancel = { orderId: order._id, actorRole: 'passenger', actorId: passenger._id };
      const cancellations = await Promise.allSettled([cancelBooking(cancel), cancelBooking(cancel)]);
      assert.equal(cancellations.filter((r) => r.status === 'fulfilled').length, 1);
      assert.equal((await Driver.findById(driver._id)).availableSeats, 2);
    });

    await t.test('competing orders cannot overbook and accept/cancel races preserve seats', async () => {
      const [a, b] = await Promise.all([create({ driverId: driver._id, botManaged: true }), create({ driverId: driver._id, botManaged: true })]);
      const results = await Promise.allSettled([a, b].map((o) => acceptSelectedOrder({ orderId: o._id, driverId: driver._id })));
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
      assert.equal((await Driver.findById(driver._id)).availableSeats, 0);
      const winner = results.find((r) => r.status === 'fulfilled').value;
      await cancelBooking({ orderId: winner._id, actorRole: 'passenger', actorId: passenger._id });
      const race = await create({ driverId: driver._id, botManaged: true });
      await Promise.allSettled([
        acceptSelectedOrder({ orderId: race._id, driverId: driver._id }),
        cancelBooking({ orderId: race._id, actorRole: 'passenger', actorId: passenger._id })
      ]);
      assert.equal((await Order.findById(race._id)).status, 'cancelled');
      assert.equal((await Driver.findById(driver._id)).availableSeats, 2);
    });

    await t.test('completion is atomic, concurrent-safe and unblocks configuration only after the last active order', async () => {
      const owner = await User.create({ telegramId: String(oid()), role: 'driver' });
      const car = await Driver.create({ userId: owner._id, isActive: true, activeRoute: route._id, direction: 'forward',
        fromStopIndex: 0, toStopIndex: 3, pickupAlongRoute: true, totalSeats: 4, availableSeats: 4 });
      const orderArgs = { passengerId: passenger._id, routeId: route._id, fromStop: 0, toStop: 2, seats: 1, driverId: car._id, botManaged: true };
      const first = await createPendingOrder(orderArgs);
      const second = await createPendingOrder(orderArgs);
      for (const order of [first, second]) await acceptSelectedOrder({ orderId: order._id, driverId: car._id });
      const args = { orderId: first._id, driverId: car._id };
      const failOutbox = t.mock.method(NotificationOutbox, 'create', async () => { throw new Error('injected completion failure'); });
      await assert.rejects(completeBooking(args), /injected completion failure/);
      failOutbox.mock.restore();
      assert.equal((await Order.findById(first._id)).status, 'accepted');
      assert.equal(await NotificationOutbox.countDocuments({ orderId: first._id, type: 'completed' }), 0);
      assert.equal((await Driver.findById(car._id)).availableSeats, 2);

      const attempts = await Promise.allSettled([completeBooking(args), completeBooking(args)]);
      assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 1);
      assert.equal(attempts.find((result) => result.status === 'rejected').reason.status, 409);
      const events = await NotificationOutbox.find({ orderId: first._id, type: 'completed' }).lean();
      assert.deepEqual(events.map((event) => event.recipient).sort(), ['driver', 'passenger']);
      assert.ok(events.every((event) => event.status === 'pending' && event.nextAttemptAt instanceof Date && event.attempts === 0));
      assert.equal((await Driver.findById(car._id)).availableSeats, 2);

      const request = { telegramUser: { telegramId: owner.telegramId }, body: { routeId: String(route._id), fromStopIndex: 0, toStopIndex: 3, seats: 4 } };
      const response = () => ({ status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });
      let res = response();
      await startRoute(request, res);
      assert.equal(res.code, 409);
      await Order.updateOne({ _id: second._id }, { $set: { status: 'in_progress' } });
      res = response();
      await startRoute(request, res);
      assert.equal(res.code, 409);
      await completeBooking({ orderId: second._id, driverId: car._id });
      assert.equal((await Driver.findById(car._id)).availableSeats, 2);
      res = response();
      await startRoute(request, res);
      assert.equal(res.body.success, true);
      assert.equal((await Driver.findById(car._id)).availableSeats, 4);
    });

    await t.test('completion racing cancellation produces one terminal state and consistent seats', async () => {
      const car = await Driver.create({ userId: oid(), isActive: true, activeRoute: route._id, direction: 'forward',
        fromStopIndex: 0, toStopIndex: 3, pickupAlongRoute: true, totalSeats: 2, availableSeats: 2 });
      const order = await create({ driverId: car._id, botManaged: true });
      await acceptSelectedOrder({ orderId: order._id, driverId: car._id });
      const results = await Promise.allSettled([
        completeBooking({ orderId: order._id, driverId: car._id }),
        cancelBooking({ orderId: order._id, actorRole: 'passenger', actorId: passenger._id })
      ]);
      assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
      assert.equal(results.find((result) => result.status === 'rejected').reason.status, 409);
      const status = (await Order.findById(order._id)).status;
      assert.ok(['completed', 'cancelled'].includes(status));
      assert.equal((await Driver.findById(car._id)).availableSeats, status === 'completed' ? 0 : 2);
      assert.equal(await NotificationOutbox.countDocuments({ orderId: order._id, type: status }), 2);
      assert.equal(await NotificationOutbox.countDocuments({ orderId: order._id, type: status === 'completed' ? 'cancelled' : 'completed' }), 0);
    });
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});