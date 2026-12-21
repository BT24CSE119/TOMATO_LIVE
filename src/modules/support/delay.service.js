/**
 * Deterministic delivery delay classification based strictly on database timestamps,
 * rider live state, and calculated ETA. Never infers from customer message text.
 *
 * Categories: ON_TIME | POTENTIAL_DELAY | DELAYED | UNKNOWN
 */
export function classifyOrderDelay({ order, riderLiveState, eta, nowMs = Date.now() }) {
  if (!order || !order.status) {
    return { category: 'UNKNOWN', reason: 'Order state unavailable' };
  }

  if (order.status === 'DELIVERED') {
    return { category: 'ON_TIME', reason: 'Order has been delivered' };
  }
  if (order.status === 'CANCELLED') {
    return { category: 'UNKNOWN', reason: 'Order was cancelled' };
  }

  const minutesSince = (dt) => (dt ? (nowMs - new Date(dt).getTime()) / 60000 : null);

  if (order.status === 'PLACED') {
    const mins = minutesSince(order.placedAt);
    if (mins === null) return { category: 'UNKNOWN', reason: 'Missing placedAt timestamp' };
    if (mins > 15) return { category: 'DELAYED', reason: 'Restaurant acceptance exceeded 15 minutes' };
    if (mins > 8) return { category: 'POTENTIAL_DELAY', reason: 'Awaiting restaurant acceptance (>8m)' };
    return { category: 'ON_TIME', reason: 'Order recently placed' };
  }

  if (order.status === 'ACCEPTED') {
    const mins = minutesSince(order.acceptedAt);
    if (mins === null) return { category: 'UNKNOWN', reason: 'Missing acceptedAt timestamp' };
    if (mins > 30) return { category: 'DELAYED', reason: 'Restaurant preparation exceeded 30 minutes' };
    if (mins > 20) return { category: 'POTENTIAL_DELAY', reason: 'Restaurant preparation >20 minutes' };
    return { category: 'ON_TIME', reason: 'Restaurant is preparing the order' };
  }

  if (order.status === 'READY' && !order.riderId) {
    const mins = minutesSince(order.readyAt);
    if (mins === null) return { category: 'UNKNOWN', reason: 'Missing readyAt timestamp' };
    if (mins > 10) return { category: 'DELAYED', reason: 'Rider assignment exceeded 10 minutes' };
    if (mins > 5) return { category: 'POTENTIAL_DELAY', reason: 'Searching for available rider (>5m)' };
    return { category: 'ON_TIME', reason: 'Order ready, assigning rider' };
  }

  if (order.riderId && ['READY', 'PICKED_UP'].includes(order.status)) {
    if (!riderLiveState || !riderLiveState.online) {
      return { category: 'UNKNOWN', reason: 'Live rider location unavailable or stale (>60s)' };
    }
    if (!eta || !eta.available) {
      return { category: 'UNKNOWN', reason: 'ETA unavailable for active delivery' };
    }
    const elapsedPickupMins = order.status === 'PICKED_UP' ? minutesSince(order.pickedUpAt) : minutesSince(order.assignedAt);
    if (elapsedPickupMins !== null && elapsedPickupMins > 35) {
      return { category: 'DELAYED', reason: 'Delivery transit exceeded 35 minutes' };
    }
    if (eta.estimated_duration_seconds > 2400) {
      return { category: 'POTENTIAL_DELAY', reason: 'Estimated remaining transit exceeds 40 minutes' };
    }
    return { category: 'ON_TIME', reason: 'Rider is actively en route' };
  }

  return { category: 'UNKNOWN', reason: 'Insufficient tracking data' };
}
