import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Route from '../src/models/Route.js';
import Driver from '../src/models/Driver.js';
import { getPlace, getRegion, getPlaces, regions } from '../src/services/placeCatalog.js';
import { ensurePointRoute, findPointRoute } from '../src/services/pointRouteService.js';
import { isOrderOnDriverSegment } from '../src/services/matchingService.js';

const a = 'p1722401';
const b = 'p1726';
const c = 'p1703401';
const name = (x, y) => `point_to_point:${[x, y].sort().join(':')}`;

function stubDatabase(t) {
  const routes = new Map();
  const writes = [];
  t.mock.method(Route.collection, 'createIndex', async (keys, options) => {
    assert.deepEqual(keys, { name: 1 });
    assert.deepEqual(options, { unique: true });
    return 'name_1';
  });
  t.mock.method(Route, 'findOne', async (filter) => routes.get(filter.name) ?? null);
  t.mock.method(Route, 'findOneAndUpdate', async (filter, update, options) => {
    writes.push({ filter, update, options });
    if (!routes.has(filter.name)) routes.set(filter.name, new Route(update.$setOnInsert));
    return routes.get(filter.name);
  });
  return { routes, writes };
}

test('invalid place IDs and identical endpoints are rejected before database access', async (t) => {
  t.mock.method(Route, 'findOne', () => { throw new Error('unexpected database access'); });
  t.mock.method(Route.collection, 'createIndex', () => { throw new Error('unexpected database access'); });
  for (const [from, to] of [[a, a], ['r1722', b], ['p0000', b], [null, b], [{ $ne: null }, b], [a, undefined]]) {
    await assert.rejects(ensurePointRoute(from, to), { status: 400 });
    await assert.rejects(findPointRoute(from, to), { status: 400 });
  }
});

test('canonical pairs share a route in both directions and never imply intermediate trips', async (t) => {
  const { routes, writes } = stubDatabase(t);
  assert.equal(await findPointRoute(a, b), null);
  const forward = await ensurePointRoute(a, b);
  const reverse = await ensurePointRoute(b, a);
  assert.equal(forward.route, reverse.route);
  assert.equal(forward.fromStopIndex, reverse.toStopIndex);
  assert.equal(forward.toStopIndex, reverse.fromStopIndex);
  assert.deepEqual([forward.fromStopIndex, forward.toStopIndex].sort(), [0, 1]);
  assert.equal(forward.route.name, name(a, b));
  assert.deepEqual([...forward.route.pointIds], [a, b].sort());
  assert.equal(forward.route.kind, 'point_to_point');
  assert.deepEqual([...forward.route.coordinates], []);
  for (const [i, id] of [...forward.route.pointIds].entries()) {
    const stop = forward.route.orderedStops[i];
    assert.equal(stop.order, i);
    assert.equal(stop.name, `${getPlace(id).name} (${getRegion(getPlace(id).regionId).name})`);
    assert.equal(stop.latitude, undefined);
    assert.equal(stop.longitude, undefined);
  }
  assert.equal(routes.size, 1);
  for (const { filter, update, options } of writes) {
    assert.deepEqual(filter, { name: name(a, b) });
    assert.deepEqual(Object.keys(update), ['$setOnInsert']);
    assert.equal(options.timestamps, false);
    assert.equal(options.upsert, true);
    assert.equal(options.runValidators, true);
  }
  assert.equal((await findPointRoute(b, a)).route, forward.route);
  assert.equal(await findPointRoute(a, c), null);
  const other = await ensurePointRoute(a, c);
  assert.notEqual(String(other.route._id), String(forward.route._id));
  const driver = { isActive: true, activeRoute: forward.route._id, direction: 'forward',
    pickupAlongRoute: true, availableSeats: 2, fromStopIndex: 0, toStopIndex: 1 };
  assert.equal(isOrderOnDriverSegment({ driver, routeId: forward.route._id, direction: 'forward', fromStop: 0, toStop: 1 }), true);
  assert.equal(isOrderOnDriverSegment({ driver, routeId: other.route._id, direction: 'forward', fromStop: 0, toStop: 1 }), false);
  assert.equal(isOrderOnDriverSegment({ driver, routeId: forward.route._id, direction: 'reverse', fromStop: 1, toStop: 0 }), false);
});

test('all catalog places resolve distinctly with region-qualified stop names', async (t) => {
  stubDatabase(t);
  const places = regions.flatMap((region) => getPlaces(region.id));
  for (const place of places) {
    if (place.id === a) continue;
    const { route } = await ensurePointRoute(a, place.id);
    assert.equal(route.pointIds.length, 2);
    assert.ok(route.pointIds.includes(place.id));
    const stop = route.orderedStops[route.pointIds.indexOf(place.id)];
    assert.equal(stop.name, `${place.name} (${getRegion(place.regionId).name})`);
  }
});

test('inactive and colliding routes are never changed or reused', async (t) => {
  const { routes } = stubDatabase(t);
  const original = (await ensurePointRoute(a, b)).route;
  original.isActive = false;
  const snapshot = original.toObject();
  assert.equal(await findPointRoute(a, b), null);
  await assert.rejects(ensurePointRoute(b, a), { status: 409 });
  assert.deepEqual(original.toObject(), snapshot);
  const legacy = new Route({ name: name(a, b), orderedStops: [] });
  routes.set(name(a, b), legacy);
  await assert.rejects(ensurePointRoute(a, b), { status: 409 });
  await assert.rejects(findPointRoute(a, b), { status: 409 });
  assert.equal(legacy.kind, undefined);
  routes.set(name(a, b), { ...snapshot, isActive: true, orderedStops: [{ order: 0 }, { order: 1 }, { order: 2 }] });
  await assert.rejects(findPointRoute(a, b), { status: 409 });
});

test('duplicate-key races read the winner and unrelated errors propagate', async (t) => {
  const { routes } = stubDatabase(t);
  const winner = (await ensurePointRoute(a, b)).route;
  const duplicate = Object.assign(new Error('duplicate key'), { code: 11000 });
  Route.findOneAndUpdate.mock.mockImplementation(async () => { throw duplicate; });
  const results = await Promise.all([ensurePointRoute(a, b), ensurePointRoute(b, a)]);
  assert.equal(results[0].route, winner);
  assert.equal(results[1].route, winner);
  routes.delete(name(a, b));
  await assert.rejects(ensurePointRoute(a, b), (error) => error === duplicate);
  const failure = new Error('database unavailable');
  Route.findOneAndUpdate.mock.mockImplementation(async () => { throw failure; });
  await assert.rejects(ensurePointRoute(a, b), (error) => error === failure);
});

test('coordinate validation remains mandatory for regular routes and optional for point routes', async () => {
  const stop = { name: 'Stop', order: 0 };
  await assert.rejects(new Route({ name: 'regular', orderedStops: [stop] }).validate(), /latitude and longitude/);
  await assert.rejects(new Route({ name: 'regular', orderedStops: [{ ...stop, latitude: 0 }] }).validate(), /latitude and longitude/);
  await new Route({ name: 'regular', orderedStops: [{ ...stop, latitude: 0, longitude: 0 }] }).validate();
  await new Route({ name: 'point', kind: 'point_to_point', pointIds: [a, b], orderedStops: [stop] }).validate();
  await assert.rejects(new Route({ name: 'point', kind: 'point_to_point', orderedStops: [{ ...stop, latitude: 91 }] }).validate());
  assert.ok(new Route({ name: 'regular', orderedStops: [stop] }).validateSync());
});

test('Mongoose upsert validation preserves insert-only writes and rejects invalid regular stops', async (t) => {
  t.mock.method(Route.collection, 'createIndex', async () => 'name_1');
  let operation;
  t.mock.method(Route.collection, 'findOneAndUpdate', async (filter, update, options) => {
    operation = { filter, update, options };
    return { _id: new mongoose.Types.ObjectId(), ...update.$setOnInsert };
  });
  const { route } = await ensurePointRoute(a, b);
  assert.equal(route.kind, 'point_to_point');
  assert.deepEqual(Object.keys(operation.update), ['$setOnInsert']);
  assert.equal(operation.update.$setOnInsert.orderedStops.length, 2);
  assert.equal(operation.update.$setOnInsert.orderedStops[0].latitude, undefined);
  assert.equal(operation.options.upsert, true);
  await assert.rejects(Route.findOneAndUpdate({ name: 'regular' },
    { $set: { orderedStops: [{ name: 'Stop', order: 0 }] } }, { runValidators: true }), /latitude and longitude/);
});

test('driver fare is optional, persisted in the schema and bounded', async () => {
  const base = { userId: new mongoose.Types.ObjectId() };
  for (const fare of [undefined, 0, 125000, 1000000000]) {
    const driver = new Driver({ ...base, fare });
    await driver.validate();
    assert.equal(driver.toObject().fare, fare);
  }
  for (const fare of [-1, 1000000001, Infinity, NaN, 'not-a-number']) {
    await assert.rejects(new Driver({ ...base, fare }).validate());
  }
});