import { env } from '../../config/env.js';
import { haversineDistanceKm } from '../../utils/geo.js';

function isValidCoord(lat, lng) {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

/**
 * Calculate approximate delivery ETA using Haversine straight-line distance
 * and configurable AVERAGE_RIDER_SPEED_KMH. Returns explicit unavailable state
 * when coordinates are missing, invalid, or rider location is stale.
 */
export function calculateDetailedETA({
  status,
  riderLocation,
  restaurantLocation,
  deliveryLocation,
  speedKmh = env.AVERAGE_RIDER_SPEED_KMH,
}) {
  const calculatedAt = new Date().toISOString();

  if (status === 'DELIVERED') {
    return {
      available: true,
      distance_meters: 0,
      distance_km: 0,
      estimated_duration_seconds: 0,
      estimated_arrival_at: calculatedAt,
      calculated_at: calculatedAt,
      estimate_type: 'approximate_haversine',
      segments: {},
    };
  }

  if (status === 'CANCELLED') {
    return {
      available: false,
      reason: 'Order is cancelled',
      calculated_at: calculatedAt,
      estimate_type: 'approximate_haversine',
    };
  }

  if (!isValidCoord(deliveryLocation?.lat, deliveryLocation?.lng)) {
    return {
      available: false,
      reason: 'Delivery coordinates unavailable or invalid',
      calculated_at: calculatedAt,
      estimate_type: 'approximate_haversine',
    };
  }

  const hasValidRest = isValidCoord(restaurantLocation?.lat, restaurantLocation?.lng);
  const hasLiveRider =
    riderLocation &&
    riderLocation.online === true &&
    isValidCoord(riderLocation.lat, riderLocation.lng);

  if (!hasLiveRider && status === 'PICKED_UP') {
    return {
      available: false,
      reason: 'Live rider location unavailable or stale',
      calculated_at: calculatedAt,
      estimate_type: 'approximate_haversine',
    };
  }

  let totalDistanceKm = 0;
  let bufferSeconds = 0;
  const segments = {};

  if (hasValidRest) {
    const restToCustKm = haversineDistanceKm(
      restaurantLocation.lat,
      restaurantLocation.lng,
      deliveryLocation.lat,
      deliveryLocation.lng
    );
    segments.restaurant_to_customer_km = Number(restToCustKm.toFixed(3));
  }

  if (hasLiveRider) {
    const riderToCustKm = haversineDistanceKm(
      riderLocation.lat,
      riderLocation.lng,
      deliveryLocation.lat,
      deliveryLocation.lng
    );
    segments.rider_to_customer_km = Number(riderToCustKm.toFixed(3));

    if (status === 'PICKED_UP') {
      totalDistanceKm = riderToCustKm;
      bufferSeconds = 120;
    } else if (hasValidRest) {
      const riderToRestKm = haversineDistanceKm(
        riderLocation.lat,
        riderLocation.lng,
        restaurantLocation.lat,
        restaurantLocation.lng
      );
      segments.rider_to_restaurant_km = Number(riderToRestKm.toFixed(3));
      totalDistanceKm = riderToRestKm + segments.restaurant_to_customer_km;
      bufferSeconds = status === 'READY' ? 300 : 720;
    } else {
      totalDistanceKm = riderToCustKm;
      bufferSeconds = 300;
    }
  } else if (hasValidRest) {
    totalDistanceKm = segments.restaurant_to_customer_km;
    bufferSeconds = status === 'READY' ? 300 : 720;
  } else {
    return {
      available: false,
      reason: 'Origin coordinates unavailable',
      calculated_at: calculatedAt,
      estimate_type: 'approximate_haversine',
    };
  }

  const speedKmPerSec = speedKmh / 3600;
  const travelSeconds = Math.round(totalDistanceKm / speedKmPerSec);
  const estimatedDurationSeconds = Math.max(60, travelSeconds + bufferSeconds);
  const estimatedArrivalAt = new Date(Date.now() + estimatedDurationSeconds * 1000).toISOString();

  return {
    available: true,
    distance_meters: Math.round(totalDistanceKm * 1000),
    distance_km: Number(totalDistanceKm.toFixed(2)),
    estimated_duration_seconds: estimatedDurationSeconds,
    estimated_arrival_at: estimatedArrivalAt,
    calculated_at: calculatedAt,
    estimate_type: 'approximate_haversine',
    segments,
  };
}
