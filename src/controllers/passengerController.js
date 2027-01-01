import Driver from '../models/Driver.js';
import Route from '../models/Route.js';
import { haversineMeters } from '../utils/geo.js';

function overlaps(aFrom, aTo, bFrom, bTo) {
  const aMin = Math.min(aFrom, aTo);
  const aMax = Math.max(aFrom, aTo);
  const bMin = Math.min(bFrom, bTo);
  const bMax = Math.max(bFrom, bTo);
  return aMax >= bMin && bMax >= aMin;
}

export async function getNearbyDrivers(req, res) {
  const routeId = req.query.routeId;
  const fromStop = Number(req.query.fromStop);
  const toStop = Number(req.query.toStop);
  if (!routeId || !Number.isInteger(fromStop) || !Number.isInteger(toStop) || fromStop === toStop) {
    return res.status(400).json({ success: false, message: 'Yo\'nalish va nuqtalar talab qilinadi' });
  }
  const route = await Route.findById(routeId);
  if (!route) return res.status(404).json({ success: false, message: 'Yo\'nalish topilmadi' });
  if (fromStop < 0 || toStop >= route.orderedStops.length) return res.status(400).json({ success: false, message: 'Nuqtalar diapazondan tashqarida' });

  const passengerDirection = fromStop < toStop ? 'forward' : 'reverse';
  const cutoff = Date.now() - 5 * 60 * 1000;
  const drivers = await Driver.find({
    isActive: true,
    activeRoute: route._id,
    direction: passengerDirection,
    availableSeats: { $gte: 1 },
    pickupAlongRoute: true,
    lastLocationUpdate: { $gte: new Date(cutoff) }
  }).populate('userId');

  const matched = drivers.filter((driver) => {
    if (driver.fromStopIndex == null || driver.toStopIndex == null) return false;
    const driverMin = Math.min(driver.fromStopIndex, driver.toStopIndex);
    const driverMax = Math.max(driver.fromStopIndex, driver.toStopIndex);
    const passengerMin = Math.min(fromStop, toStop);
    const passengerMax = Math.max(fromStop, toStop);
    return passengerMin >= driverMin && passengerMax <= driverMax;
  }).map((driver) => ({
    id: driver._id,
    fullName: driver.userId?.fullName,
    carModel: driver.carModel,
    carNumber: driver.carNumber,
    carColor: driver.carColor,
    availableSeats: driver.availableSeats,
    currentLocation: driver.currentLocation,
    lastLocationUpdate: driver.lastLocationUpdate
  }));
  res.json({ success: true, drivers: matched });
}
