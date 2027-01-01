export function isOrderOnDriverSegment({ driver, routeId, direction, fromStop, toStop }) {
  if (!driver?.isActive || String(driver.activeRoute) !== String(routeId)) return false;
  if (driver.direction !== direction) return false;
  if (!driver.pickupAlongRoute || driver.availableSeats < 1) return false;
  if (driver.fromStopIndex == null || driver.toStopIndex == null) return false;
  const driverMin = Math.min(driver.fromStopIndex, driver.toStopIndex);
  const driverMax = Math.max(driver.fromStopIndex, driver.toStopIndex);
  const passengerMin = Math.min(fromStop, toStop);
  const passengerMax = Math.max(fromStop, toStop);
  return passengerMin >= driverMin && passengerMax <= driverMax;
}
