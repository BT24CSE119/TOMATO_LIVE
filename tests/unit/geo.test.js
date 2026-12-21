import { haversineDistanceKm, estimateEtaMinutes } from '../../src/utils/geo.js';

describe('Geo & ETA utilities', () => {
  test('haversineDistanceKm returns 0 for identical coordinates', () => {
    expect(haversineDistanceKm(26.9124, 75.7873, 26.9124, 75.7873)).toBe(0);
  });

  test('haversineDistanceKm computes reasonable city distance', () => {
    const dist = haversineDistanceKm(26.9124, 75.7873, 26.95, 75.82);
    expect(dist).toBeGreaterThan(4);
    expect(dist).toBeLessThan(7);
  });

  test('estimateEtaMinutes returns 0 for DELIVERED orders', () => {
    expect(estimateEtaMinutes({ distanceKm: 5, status: 'DELIVERED' })).toBe(0);
  });

  test('estimateEtaMinutes scales with distance and status', () => {
    const etaPlaced = estimateEtaMinutes({ distanceKm: 5, status: 'PLACED' });
    const etaPickedUp = estimateEtaMinutes({ distanceKm: 5, status: 'PICKED_UP' });
    expect(etaPlaced).toBeGreaterThan(etaPickedUp);
    expect(etaPickedUp).toBeGreaterThanOrEqual(10);
  });
});
