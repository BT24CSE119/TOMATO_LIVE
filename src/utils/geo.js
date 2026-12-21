const EARTH_RADIUS_KM = 6371;

function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

/**
 * Calculate great-circle distance in kilometers between two coordinates.
 */
export function haversineDistanceKm(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2;

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Estimate delivery ETA in minutes based on distance and order status.
 * Assumes ~25 km/h urban rider speed plus pickup/handoff buffer.
 */
export function estimateEtaMinutes({ distanceKm, status }) {
  const averageSpeedKmPerMin = 25 / 60; // ~0.417 km/min
  const travelMinutes = distanceKm / averageSpeedKmPerMin;

  let bufferMinutes = 0;
  if (status === 'PLACED' || status === 'ACCEPTED') {
    bufferMinutes = 12;
  } else if (status === 'READY') {
    bufferMinutes = 5;
  } else if (status === 'PICKED_UP') {
    bufferMinutes = 2;
  } else if (status === 'DELIVERED') {
    return 0;
  }

  return Math.max(1, Math.round(travelMinutes + bufferMinutes));
}
