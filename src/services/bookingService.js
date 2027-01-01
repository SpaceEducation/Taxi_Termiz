import mongoose from 'mongoose';
import Driver from '../models/Driver.js';
import Order from '../models/Order.js';
import Passenger from '../models/Passenger.js';
import Route from '../models/Route.js';
import User from '../models/User.js';
import NotificationOutbox from '../models/NotificationOutbox.js';

const OFFER_MS = 120000;

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function id(value, name) {
  if (!mongoose.isObjectIdOrHexString(value)) fail(400, `Invalid ${name}`);
  return value;
}

function seatsValue(seats) {
  if (!Number.isInteger(seats) || seats < 1 || seats > 12) fail(400, 'Invalid seats');
}

function validateQuotedFare(quotedFare) {
  if (quotedFare !== undefined && (!Number.isSafeInteger(quotedFare) || quotedFare < 0 || quotedFare > 1000000000)) fail(400, 'Invalid quoted fare');
}

// A read alone does not conflict with a concurrent fare change under snapshot
// isolation. This conditional write fences all driver changes until commit.
async function fenceDriverFare(filter, quotedFare, session, enforceFare = true) {
  const result = await Driver.updateOne({ ...filter, ...(enforceFare ? { fare: quotedFare ?? null } : {}) }, { $inc: { __v: 1 } }, { session });
  if (result.matchedCount !== 1) fail(409, 'Driver or quoted fare changed');
}

function validateTrip(route, fromStop, toStop, seats) {
  seatsValue(seats);
  if (!route || !route.isActive) fail(404, 'Active route not found');
  if (!Array.isArray(route.orderedStops) || !Number.isInteger(fromStop) || !Number.isInteger(toStop) ||
      fromStop < 0 || toStop < 0 || fromStop >= route.orderedStops.length ||
      toStop >= route.orderedStops.length || fromStop === toStop) fail(400, 'Invalid route stops');
}

// Every bound is included in the database predicate, including driver direction.
function driverFilter({ route, fromStop, toStop, seats }) {
  const forward = fromStop < toStop;
  const last = route.orderedStops.length - 1;
  return {
    isActive: true, activeRoute: route._id, direction: forward ? 'forward' : 'reverse',
    pickupAlongRoute: true, availableSeats: { $gte: seats, $lte: 12, $mod: [1, 0] },
    fromStopIndex: forward ? { $gte: 0, $lte: fromStop, $mod: [1, 0] } : { $gte: fromStop, $lte: last, $mod: [1, 0] },
    toStopIndex: forward ? { $gte: toStop, $lte: last, $mod: [1, 0] } : { $gte: 0, $lte: toStop, $mod: [1, 0] }
  };
}

async function transaction(work) {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => { result = await work(session); }, {
      readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }
    });
    return result;
  } finally {
    await session.endSession();
  }
}

async function routeForTrip(routeId, fromStop, toStop, seats, session) {
  id(routeId, 'routeId');
  const query = Route.findById(routeId);
  const route = await (session ? query.session(session) : query);
  validateTrip(route, fromStop, toStop, seats);
  return route;
}

export async function listMatchingDrivers({ routeId, fromStop, toStop, seats, excludedDriverIds = [] }) {
  if (!Array.isArray(excludedDriverIds)) fail(400, 'Invalid excludedDriverIds');
  excludedDriverIds.forEach((value) => id(value, 'excluded driverId'));
  const route = await routeForTrip(routeId, fromStop, toStop, seats);
  return Driver.find({ ...driverFilter({ route, fromStop, toStop, seats }), _id: { $nin: excludedDriverIds } });
}

// Creation identity remains unchanged even when a later offer replaces its fare.
export function matchesCreationRequest(order, { passengerId, routeId, fromStop, toStop, seats, driverId, quotedFare, botManaged = false }) {
  const originalDriver = typeof order?.get === 'function' ? order.get('creationDriverId') : order?.creationDriverId;
  return !!order && originalDriver !== undefined && String(order.passengerId) === String(passengerId) &&
    String(order.routeId) === String(routeId) && order.fromStop === fromStop && order.toStop === toStop &&
    order.seats === seats && order.botManaged === botManaged &&
    (order.creationQuotedFare ?? undefined) === quotedFare &&
    (driverId === undefined ? originalDriver === null : originalDriver != null && String(originalDriver) === String(driverId));
}

// driverId is an optional extension for atomic creation by the existing HTTP API.
export async function createPendingOrder({ orderId, passengerId, routeId, fromStop, toStop, seats, driverId, quotedFare, botManaged = false, claim }) {
  id(passengerId, 'passengerId');
  id(routeId, 'routeId');
  if (orderId !== undefined) id(orderId, 'orderId');
  if (driverId !== undefined) id(driverId, 'driverId');
  validateQuotedFare(quotedFare);
  if (quotedFare !== undefined && driverId === undefined) fail(400, 'Quoted fare requires a driver');
  if (typeof botManaged !== 'boolean') fail(400, 'Invalid botManaged');
  if (claim !== undefined) {
    if (!claim || !botManaged || orderId === undefined || driverId === undefined || typeof claim.nonce !== 'string' || !claim.nonce) fail(400, 'Invalid creation claim');
    id(claim.userId, 'claim userId');
  }
  const request = { passengerId, routeId, fromStop, toStop, seats, driverId, quotedFare, botManaged };
  const existingResult = (order) => {
    if (!matchesCreationRequest(order, request)) fail(409, 'Order ID conflicts with another request');
    return order;
  };
  try { return await transaction(async (session) => {
    if (orderId !== undefined) {
      const existing = await Order.findById(orderId).session(session);
      if (existing) return existingResult(existing);
    }
    if (claim) {
      // This write fences any concurrent abandonment of the same claim. A
      // no-op update would not reliably conflict with the other transaction.
      const guarded = await User.updateOne({ _id: claim.userId, role: 'passenger', 'botState.step': 'creating',
        'botState.nonce': claim.nonce, 'botState.orderId': orderId, 'botState.operation': 'create',
        'botState.routeId': routeId, 'botState.fromStop': fromStop, 'botState.toStop': toStop,
        'botState.seats': seats, 'botState.selectedDriverId': driverId, 'botState.quotedFare': quotedFare ?? null },
      { $inc: { __v: 1 } }, { session });
      if (guarded.matchedCount !== 1) fail(409, 'Creation claim changed');
    }
    const route = await routeForTrip(routeId, fromStop, toStop, seats, session);
    if (!await Passenger.exists({ _id: passengerId }).session(session)) fail(404, 'Passenger not found');
    const fields = { passengerId, routeId, fromStop, toStop, seats, status: 'pending', botManaged };
    if (driverId !== undefined) {
      const filter = { ...driverFilter({ route, fromStop, toStop, seats }), _id: driverId };
      const enforceFare = botManaged || quotedFare !== undefined;
      const driver = await Driver.findOne({ ...filter, ...(enforceFare ? { fare: quotedFare ?? null } : {}) }).session(session);
      if (!driver) fail(409, 'Driver is not available for this trip');
      // Check the returned value too, including when a test double or unusual
      // stored data does not implement the predicate faithfully.
      if (enforceFare && (driver.fare ?? undefined) !== quotedFare) fail(409, 'Driver or quoted fare changed');
      await fenceDriverFare(filter, quotedFare, session, enforceFare);
      fields.driverId = driverId;
      if (quotedFare !== undefined) fields.quotedFare = quotedFare;
      if (botManaged) fields.offerExpiresAt = new Date(Date.now() + OFFER_MS);
    }
    // Include the request identity in the same transaction and document insert.
    const document = orderId === undefined ? fields : new Order({ ...fields, _id: orderId, creationDriverId: driverId ?? null, creationQuotedFare: quotedFare });
    const [order] = await Order.create([document], { session });
    if (botManaged && driverId !== undefined) await NotificationOutbox.create([{
      _id: `${order._id}:offer:${driverId}:${order.offerExpiresAt.getTime()}`,
      orderId: order._id, driverId, offerExpiresAt: order.offerExpiresAt,
      type: 'offer', recipient: 'driver', status: 'pending'
    }], { session });
    return order;
  }); } catch (error) {
    // A competing transaction may have won the _id insert. Its commit must be
    // read outside the aborted transaction, never from its stale snapshot.
    if (orderId === undefined || error.code !== 11000) throw error;
    const existing = await Order.findById(orderId).read('primary').readConcern('majority');
    if (!existing) throw error;
    return existingResult(existing);
  }
}

export async function assignDriver({ orderId, passengerId, driverId, quotedFare, claim }) {
  id(orderId, 'orderId'); id(passengerId, 'passengerId'); id(driverId, 'driverId');
  validateQuotedFare(quotedFare);
  if (claim !== undefined) {
    if (!claim || typeof claim.nonce !== 'string' || !claim.nonce) fail(400, 'Invalid assignment claim');
    id(claim.userId, 'claim userId');
  }
  return transaction(async (session) => {
    if (claim) {
      const guarded = await User.updateOne({ _id: claim.userId, role: 'passenger', 'botState.step': 'creating',
        'botState.nonce': claim.nonce, 'botState.operation': 'assign', 'botState.orderId': orderId,
        'botState.selectedDriverId': driverId, 'botState.routeId': claim.routeId, 'botState.fromStop': claim.fromStop,
        'botState.toStop': claim.toStop, 'botState.seats': claim.seats, 'botState.quotedFare': quotedFare ?? null },
      { $inc: { __v: 1 } }, { session });
      if (guarded.matchedCount !== 1) fail(409, 'Assignment claim changed');
    }
    const order = await Order.findOne({ _id: orderId, passengerId }).session(session);
    if (!order) fail(404, 'Order not found');
    if (claim && (String(order.routeId) !== String(claim.routeId) || order.fromStop !== claim.fromStop || order.toStop !== claim.toStop || order.seats !== claim.seats)) fail(409, 'Order changed');
    if (order.status !== 'pending' || order.driverId || (order.excludedDriverIds || []).some((v) => String(v) === String(driverId))) {
      fail(409, 'Order cannot be offered to this driver');
    }
    const route = await routeForTrip(order.routeId, order.fromStop, order.toStop, order.seats, session);
    const filter = { ...driverFilter({ route, fromStop: order.fromStop, toStop: order.toStop, seats: order.seats }), _id: driverId };
    const enforceFare = order.botManaged === true || quotedFare !== undefined;
    const driver = await Driver.findOne({ ...filter, ...(enforceFare ? { fare: quotedFare ?? null } : {}) }).session(session);
    if (!driver) fail(409, 'Driver is not available for this trip');
    if (enforceFare && (driver.fare ?? undefined) !== quotedFare) fail(409, 'Driver or quoted fare changed');
    await fenceDriverFare(filter, quotedFare, session, enforceFare);
    const updated = await Order.findOneAndUpdate({
      _id: orderId, passengerId, routeId: order.routeId, fromStop: order.fromStop, toStop: order.toStop, seats: order.seats,
      status: 'pending', driverId: null, excludedDriverIds: { $ne: driverId },
      botManaged: order.botManaged === true ? true : { $ne: true }
    }, { $set: { driverId, offerExpiresAt: new Date(Date.now() + OFFER_MS), ...(quotedFare !== undefined ? { quotedFare } : {}) },
      ...(quotedFare === undefined ? { $unset: { quotedFare: 1 } } : {}) }, { new: true, session });
    if (!updated) fail(409, 'Order changed');
    if (updated.botManaged) await NotificationOutbox.create([{ _id: `${orderId}:offer:${driverId}:${updated.offerExpiresAt.getTime()}`,
      orderId, driverId, offerExpiresAt: updated.offerExpiresAt, type: 'offer', recipient: 'driver', status: 'pending' }], { session });
    return updated;
  });
}

export async function acceptSelectedOrder({ orderId, driverId, allowLegacy = false }) {
  id(orderId, 'orderId'); id(driverId, 'driverId');
  if (typeof allowLegacy !== 'boolean') fail(400, 'Invalid allowLegacy');
  return transaction(async (session) => {
    const eligible = {
      _id: orderId, status: 'pending',
      $or: [
        { driverId, offerExpiresAt: { $gt: new Date() } },
        ...(allowLegacy ? [
          { botManaged: { $ne: true }, driverId, offerExpiresAt: null },
          { botManaged: { $ne: true }, driverId: null, offerExpiresAt: null, quotedFare: null, excludedDriverIds: { $ne: driverId } }
        ] : [])
      ]
    };
    const order = await Order.findOne(eligible).session(session);
    if (!order) fail(409, 'No pending offer for this driver');
    const route = await routeForTrip(order.routeId, order.fromStop, order.toStop, order.seats, session);
    const accepted = await Order.findOneAndUpdate({
      ...eligible,
      routeId: order.routeId, fromStop: order.fromStop, toStop: order.toStop, seats: order.seats,
      quotedFare: order.quotedFare ?? null, botManaged: order.botManaged === true ? true : { $ne: true },
      // Recheck the deadline at the write, not just at the initial read.
      $or: [{ driverId, offerExpiresAt: { $gt: new Date() } }, ...eligible.$or.slice(1)]
    }, { $set: { status: 'accepted', driverId }, $unset: { offerExpiresAt: 1 } }, { new: true, session });
    if (!accepted) fail(409, 'Offer expired or order changed');
    const updated = await Driver.updateOne({
      ...driverFilter({ route, fromStop: order.fromStop, toStop: order.toStop, seats: order.seats }), _id: driverId,
      ...(order.botManaged === true || order.quotedFare != null ? { fare: order.quotedFare ?? null } : {})
    }, { $inc: { availableSeats: -order.seats } }, { session });
    if (updated.modifiedCount !== 1) fail(409, 'Driver is not available for this trip');
    if (accepted.botManaged) await NotificationOutbox.create(['passenger', 'driver'].map((recipient) => ({
      _id: `${orderId}:accepted:${recipient}`, orderId, driverId, type: 'accepted', recipient, status: 'pending'
    })), { session });
    return accepted;
  });
}

export async function rejectSelectedOrder({ orderId, driverId }) {
  id(orderId, 'orderId'); id(driverId, 'driverId');
  return transaction(async (session) => {
    const order = await Order.findOneAndUpdate({
      _id: orderId, status: 'pending', driverId, offerExpiresAt: { $gt: new Date() }
    }, { $addToSet: { excludedDriverIds: driverId }, $unset: { driverId: 1, offerExpiresAt: 1, quotedFare: 1 } }, { new: true, session });
    if (!order) fail(409, 'No unexpired offer for this driver');
    if (order.botManaged) await NotificationOutbox.create([{ _id: `${orderId}:rejected:${driverId}:passenger`,
      orderId, driverId, excludedDriverIds: order.excludedDriverIds, type: 'rejected', recipient: 'passenger', status: 'pending' }], { session });
    return order;
  });
}

export async function expireSelectedOrder({ orderId }) {
  id(orderId, 'orderId');
  return transaction(async (session) => {
    const now = new Date();
    const order = await Order.findOne({ _id: orderId, status: 'pending', driverId: { $ne: null }, offerExpiresAt: { $lte: now } }).session(session);
    if (!order) return null;
    // Include the identity and deadline to avoid expiring a newer offer.
    const expired = await Order.findOneAndUpdate({ _id: orderId, status: 'pending', driverId: order.driverId, offerExpiresAt: order.offerExpiresAt },
      { $addToSet: { excludedDriverIds: order.driverId }, $unset: { driverId: 1, offerExpiresAt: 1, quotedFare: 1 } }, { new: true, session });
    if (!expired) return null;
    // The primary key is the offer identity, so uniqueness does not depend on
    // asynchronously built secondary indexes. A transaction retry uses the same key.
    const eventId = `${orderId}:${order.driverId}:${order.offerExpiresAt.getTime()}`;
    await NotificationOutbox.create([{ _id: eventId, orderId, driverId: order.driverId,
      offerExpiresAt: order.offerExpiresAt, status: 'pending' }], { session });
    return expired;
  });
}

export async function cancelBooking({ orderId, actorRole, actorId }) {
  id(orderId, 'orderId'); id(actorId, 'actorId');
  if (!['passenger', 'driver'].includes(actorRole)) fail(400, 'Invalid actorRole');
  return transaction(async (session) => {
    const order = await Order.findById(orderId).session(session);
    if (!order) fail(404, 'Order not found');
    const ownerId = actorRole === 'passenger' ? order.passengerId : order.driverId;
    if (!ownerId || String(ownerId) !== String(actorId)) fail(403, 'Not authorized');
    if (!['pending', 'accepted'].includes(order.status)) fail(409, 'Order cannot be cancelled');
    if (order.status === 'accepted') {
      seatsValue(order.seats);
      if (!order.driverId) fail(409, 'Accepted order has no driver');
    }
    const cancelled = await Order.findOneAndUpdate({ _id: orderId, status: order.status,
      ...(actorRole === 'passenger' ? { passengerId: actorId } : { driverId: actorId })
    }, { $set: { status: 'cancelled' }, $unset: { offerExpiresAt: 1 } }, { new: true, session });
    if (!cancelled) fail(409, 'Order changed');
    if (order.status === 'accepted') {
      const updated = await Driver.updateOne({ _id: order.driverId }, { $inc: { availableSeats: order.seats } }, { session });
      if (updated.modifiedCount !== 1) fail(409, 'Driver not found for seat refund');
    }
    if (order.botManaged) await NotificationOutbox.create(['passenger', ...(order.driverId ? ['driver'] : [])].map((recipient) => ({
      _id: `${orderId}:cancelled:${recipient}`, orderId, driverId: order.driverId, type: 'cancelled', recipient, status: 'pending'
    })), { session });
    return cancelled;
  });
}

export async function completeBooking({ orderId, driverId }) {
  id(orderId, 'orderId'); id(driverId, 'driverId');
  return transaction(async (session) => {
    const order = await Order.findById(orderId).session(session);
    if (!order) fail(404, 'Order not found');
    if (!order.driverId || !new mongoose.Types.ObjectId(driverId).equals(order.driverId)) fail(403, 'Not authorized');
    if (!['accepted', 'in_progress'].includes(order.status)) fail(409, 'Order cannot be completed');

    const completed = await Order.findOneAndUpdate({ _id: orderId, driverId, status: order.status },
      { $set: { status: 'completed' } }, { new: true, session });
    if (!completed) fail(409, 'Order changed');
    // The occupied seats stay consumed until the driver configures a new trip.
    if (completed.botManaged) {
      const events = ['passenger', 'driver'].map((recipient) => new NotificationOutbox({
        _id: `${completed._id}:completed:${recipient}`, orderId: completed._id, driverId: completed.driverId,
        type: 'completed', recipient, status: 'pending'
      }));
      await NotificationOutbox.create(events, { session });
    }
    return completed;
  });
}

export async function getExpiringOrders({ limit = 100 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) fail(400, 'Invalid limit');
  return Order.find({ status: 'pending', driverId: { $ne: null }, offerExpiresAt: { $lte: new Date() } })
    .sort({ offerExpiresAt: 1, _id: 1 }).limit(limit);
}