import Route from '../models/Route.js';
import { getPlace, getRegion } from './placeCatalog.js';

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function pairFor(fromId, toId) {
  const from = getPlace(fromId);
  const to = getPlace(toId);
  if (!from || !to) throw badRequest('Invalid place ID');
  if (from.id === to.id) throw badRequest('Route endpoints must be different');
  const pointIds = [from.id, to.id].sort();
  return { pointIds, name: `point_to_point:${pointIds[0]}:${pointIds[1]}`,
    fromStopIndex: pointIds.indexOf(from.id), toStopIndex: pointIds.indexOf(to.id) };
}

function resultFor(route, pair, { inactiveIsAbsent = false } = {}) {
  if (!route) return null;
  // Never reuse a legacy route or a malformed/colliding name as an exact pair.
  if (route.kind !== 'point_to_point' || !Array.isArray(route.pointIds) ||
      route.pointIds.length !== 2 || route.pointIds.some((id, i) => id !== pair.pointIds[i]) ||
      !Array.isArray(route.orderedStops) || route.orderedStops.length !== 2 ||
      route.orderedStops.some((stop, i) => !stop || stop.order !== i)) {
    throw Object.assign(new Error('Point route name conflicts with an existing route'), { status: 409 });
  }
  if (route.isActive !== true) {
    if (inactiveIsAbsent) return null;
    throw Object.assign(new Error('Point route is inactive'), { status: 409 });
  }
  return { route, fromStopIndex: pair.fromStopIndex, toStopIndex: pair.toStopIndex };
}

export async function findPointRoute(fromId, toId) {
  const pair = pairFor(fromId, toId);
  const route = await Route.findOne({ name: pair.name });
  return resultFor(route, pair, { inactiveIsAbsent: true });
}

export async function ensurePointRoute(fromId, toId) {
  const pair = pairFor(fromId, toId);
  const now = new Date();
  const fields = {
    name: pair.name,
    kind: 'point_to_point',
    pointIds: pair.pointIds,
    orderedStops: pair.pointIds.map((id, order) => {
      const place = getPlace(id);
      return { name: `${place.name} (${getRegion(place.regionId).name})`, order };
    }),
    coordinates: [],
    isActive: true,
    createdAt: now,
    updatedAt: now
  };
  // Validate the complete insert as a document, including nested stops.
  await new Route(fields).validate();
  // A unique index must exist before concurrent upserts; never drop/rebuild it.
  await Route.collection.createIndex({ name: 1 }, { unique: true });
  let route;
  try {
    route = await Route.findOneAndUpdate({ name: pair.name }, { $setOnInsert: fields }, {
      upsert: true, new: true, runValidators: true, setDefaultsOnInsert: false, timestamps: false
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    // The competing insert is read outside any transaction/snapshot.
    route = await Route.findOne({ name: pair.name });
    if (!route) throw error;
  }
  if (!route) throw new Error('Point route upsert returned no route');
  return resultFor(route, pair);
}