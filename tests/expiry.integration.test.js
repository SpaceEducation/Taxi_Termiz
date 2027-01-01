import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Order from '../src/models/Order.js';
import NotificationOutbox from '../src/models/NotificationOutbox.js';
import { expireSelectedOrder } from '../src/services/bookingService.js';

const uri = process.env.MONGODB_TEST_URI;
const oid = () => new mongoose.Types.ObjectId();

test('expiry and outbox commit or roll back together on a replica set', { skip: !uri && 'MONGODB_TEST_URI is not configured' }, async (t) => {
  await mongoose.connect(uri, { dbName: `expiry_test_${oid()}`, serverSelectionTimeoutMS: 10000 });
  try {
    await Promise.all([Order.createCollection(), NotificationOutbox.createCollection()]);
    const driverId = oid();
    const order = await Order.create({ passengerId: oid(), routeId: oid(), fromStop: 0, toStop: 1, seats: 1,
      driverId, offerExpiresAt: new Date(Date.now() - 1000), status: 'pending' });
    const create = t.mock.method(NotificationOutbox, 'create', async () => { throw new Error('injected failure'); });
    await assert.rejects(expireSelectedOrder({ orderId: order._id }), /injected failure/);
    create.mock.restore();
    let current = await Order.findById(order._id);
    assert.equal(String(current.driverId), String(driverId));
    assert.equal(current.excludedDriverIds.length, 0);
    assert.equal(await NotificationOutbox.countDocuments(), 0);
    const results = await Promise.all([expireSelectedOrder({ orderId: order._id }), expireSelectedOrder({ orderId: order._id })]);
    assert.equal(results.filter(Boolean).length, 1);
    current = await Order.findById(order._id);
    assert.equal(current.driverId, undefined);
    assert.equal(String(current.excludedDriverIds[0]), String(driverId));
    assert.equal(await NotificationOutbox.countDocuments({ orderId: order._id, status: 'pending' }), 1);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});