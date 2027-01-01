import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import User from '../src/models/User.js';
import Driver from '../src/models/Driver.js';
import Passenger from '../src/models/Passenger.js';
import Route from '../src/models/Route.js';
import Order from '../src/models/Order.js';
import { env } from '../src/config/env.js';
import { startRoute, endRoute } from '../src/controllers/driverController.js';
import { registerDriver } from '../src/controllers/authController.js';
import { createPendingOrder, acceptSelectedOrder } from '../src/services/bookingService.js';

const uri = process.env.MONGODB_TEST_URI;
const oid = () => new mongoose.Types.ObjectId();
const token = 'seat-integration-token';
const response = () => ({ status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });
function initData(id) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id, first_name: 'Ali' }) });
  const data = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  params.set('hash', crypto.createHmac('sha256', secret).update(data).digest('hex'));
  return params.toString();
}
function gate() {
  let signal; let release;
  const reached = new Promise((resolve) => { signal = resolve; });
  const proceed = new Promise((resolve) => { release = resolve; });
  return { reached, release, async wait() { signal(); await proceed; } };
}

test('seat invariants on a real MongoDB replica set', { skip: !uri && 'MONGODB_TEST_URI is not configured', timeout: 120000 }, async (t) => {
  await mongoose.connect(uri, { dbName: `seat_invariants_${oid()}`, serverSelectionTimeoutMS: 10000 });
  const oldToken = env.taxiBotToken; env.taxiBotToken = token;
  try {
    let serial = 100;
    async function fixture() {
      const telegramId = ++serial;
      const user = await User.create({ telegramId: String(telegramId), role: 'driver', fullName: 'Original Name', phone: '+998901234567' });
      const route = await Route.create({ name: `route-${telegramId}`, orderedStops: [0, 1, 2].map((n) => ({ name: `S${n}`, order: n, latitude: 0, longitude: 0 })) });
      const driver = await Driver.create({ userId: user._id, isActive: true, activeRoute: route._id, direction: 'forward', fromStopIndex: 0, toStopIndex: 2, pickupAlongRoute: true, totalSeats: 4, availableSeats: 4, carModel: 'Old', carNumber: 'OLD123', carColor: 'Old' });
      const passenger = await Passenger.create({ userId: oid() });
      const order = await createPendingOrder({ passengerId: passenger._id, routeId: route._id, fromStop: 0, toStop: 2, seats: 2, driverId: driver._id });
      const routeRequest = { telegramUser: { telegramId: String(telegramId) }, body: { routeId: String(route._id), fromStopIndex: 0, toStopIndex: 2, seats: 4 } };
      const registration = { headers: { 'x-telegram-init-data': initData(telegramId) }, body: { firstName: 'New', lastName: 'Name', phone: '+998901234568', carModel: 'New', carNumber: 'NEW123', carColor: 'White', totalSeats: 4 } };
      return { user, route, driver, order, routeRequest, registration };
    }

    for (const operation of ['start', 'end', 'register']) {
      await t.test(`acceptance wins against ${operation}`, async (t) => {
        const f = await fixture();
        const barrier = gate();
        const method = operation === 'register' ? 'findOneAndUpdate' : 'updateOne';
        const original = Driver[method];
        let paused = false;
        t.mock.method(Driver, method, async function (...args) {
          if (!paused && args[1]?.$inc?.__v === 1) { paused = true; await barrier.wait(); }
          return original.apply(this, args);
        });
        const res = response();
        const changing = operation === 'start' ? startRoute(f.routeRequest, res) : operation === 'end' ? endRoute(f.routeRequest, res) : registerDriver(f.registration, res);
        try {
          await barrier.reached;
          await acceptSelectedOrder({ orderId: f.order._id, driverId: f.driver._id });
        } finally { barrier.release(); }
        await changing;
        assert.equal(res.code, 409);
        const driver = await Driver.findById(f.driver._id);
        assert.equal(driver.availableSeats, 2);
        assert.equal(driver.totalSeats, 4);
        assert.equal(driver.isActive, true);
        assert.equal(String(driver.activeRoute), String(f.route._id));
        assert.equal(driver.carModel, 'Old');
        assert.equal((await User.findById(f.user._id)).fullName, 'Original Name');
        assert.equal((await Order.findById(f.order._id)).status, 'accepted');
      });
    }

    for (const operation of ['start', 'end', 'register']) {
      await t.test(`${operation} commits before acceptance`, async (t) => {
        const f = await fixture(); const barrier = gate();
        const original = Driver.updateOne; let paused = false;
        t.mock.method(Driver, 'updateOne', async function (...args) {
          if (!paused && args[1]?.$inc?.availableSeats === -2) { paused = true; await barrier.wait(); }
          return original.apply(this, args);
        });
        const accepting = acceptSelectedOrder({ orderId: f.order._id, driverId: f.driver._id });
        const settled = Promise.allSettled([accepting]);
        try {
          await barrier.reached;
          const res = response();
          if (operation === 'start') await startRoute(f.routeRequest, res);
          else if (operation === 'end') await endRoute(f.routeRequest, res);
          else await registerDriver(f.registration, res);
          assert.equal(res.body.success, true);
        } finally { barrier.release(); }
        const [result] = await settled;
        if (operation === 'end') {
          assert.equal(result.status, 'rejected');
          assert.equal(result.reason.status, 409);
          assert.equal((await Driver.findById(f.driver._id)).availableSeats, 4);
          assert.equal((await Order.findById(f.order._id)).status, 'pending');
        } else {
          assert.equal(result.status, 'fulfilled');
          assert.equal((await Driver.findById(f.driver._id)).availableSeats, 2);
          assert.equal((await Order.findById(f.order._id)).status, 'accepted');
        }
      });
    }
  } finally {
    env.taxiBotToken = oldToken;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});