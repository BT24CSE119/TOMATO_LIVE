import { calculateDetailedETA } from '../../src/modules/tracking/eta.service.js';

describe('ETA Service Unit Tests', () => {
  const restaurant = { lat: 26.9124, lng: 75.7873 };
  const delivery = { lat: 26.95, lng: 75.82 };

  test('calculates approximate Haversine ETA with rider_to_restaurant and restaurant_to_customer segments when READY', () => {
    const eta = calculateDetailedETA({
      status: 'READY',
      riderLocation: { online: true, lat: 26.905, lng: 75.78 },
      restaurantLocation: restaurant,
      deliveryLocation: delivery,
      speedKmh: 25,
    });

    expect(eta.available).toBe(true);
    expect(eta.estimate_type).toBe('approximate_haversine');
    expect(eta.distance_km).toBeGreaterThan(5);
    expect(eta.distance_meters).toBeGreaterThan(5000);
    expect(eta.estimated_duration_seconds).toBeGreaterThan(300);
    expect(eta.estimated_arrival_at).toBeTruthy();
    expect(eta.calculated_at).toBeTruthy();
    expect(eta.segments.rider_to_restaurant_km).toBeGreaterThan(0);
    expect(eta.segments.restaurant_to_customer_km).toBeGreaterThan(0);
    expect(eta.segments.rider_to_customer_km).toBeGreaterThan(0);
  });

  test('calculates rider_to_customer ETA directly when PICKED_UP', () => {
    const eta = calculateDetailedETA({
      status: 'PICKED_UP',
      riderLocation: { online: true, lat: 26.93, lng: 75.8 },
      restaurantLocation: restaurant,
      deliveryLocation: delivery,
      speedKmh: 25,
    });

    expect(eta.available).toBe(true);
    expect(eta.segments.rider_to_customer_km).toBeDefined();
    expect(eta.segments.rider_to_restaurant_km).toBeUndefined();
  });

  test('returns unavailable when rider location is stale during PICKED_UP', () => {
    const eta = calculateDetailedETA({
      status: 'PICKED_UP',
      riderLocation: { online: false, lat: 26.93, lng: 75.8 },
      restaurantLocation: restaurant,
      deliveryLocation: delivery,
    });

    expect(eta.available).toBe(false);
    expect(eta.reason).toContain('stale');
  });

  test('returns unavailable for missing or invalid delivery coordinates', () => {
    const missing = calculateDetailedETA({
      status: 'READY',
      riderLocation: { online: true, lat: 26.91, lng: 75.78 },
      restaurantLocation: restaurant,
      deliveryLocation: null,
    });
    expect(missing.available).toBe(false);

    const invalid = calculateDetailedETA({
      status: 'READY',
      riderLocation: { online: true, lat: 26.91, lng: 75.78 },
      restaurantLocation: restaurant,
      deliveryLocation: { lat: 120, lng: 75.8 },
    });
    expect(invalid.available).toBe(false);
  });

  test('returns 0 duration for DELIVERED and unavailable for CANCELLED', () => {
    const delivered = calculateDetailedETA({
      status: 'DELIVERED',
      deliveryLocation: delivery,
    });
    expect(delivered.available).toBe(true);
    expect(delivered.estimated_duration_seconds).toBe(0);

    const cancelled = calculateDetailedETA({
      status: 'CANCELLED',
      deliveryLocation: delivery,
    });
    expect(cancelled.available).toBe(false);
  });
});
