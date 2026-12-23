/**
 * Computes order status purely from timestamps and SIMULATOR_SPEED so server
 * restarts never lose progress.
 *
 * - ACCEPTED after 1 min
 * - PREPARING after 2 min
 * - OUT_FOR_DELIVERY after longest_prep_minutes (at least 2 min)
 * - DELIVERED at eta_minutes (at least 1 min after OUT_FOR_DELIVERY)
 */
export function computeOrderStatus(order, now, simulatorSpeed = 1) {
  if (order.status === 'CANCELLED' || order.cancelled_at !== null) {
    return {
      status: 'CANCELLED',
      milestones: buildMilestones(order),
      elapsed_minutes: getElapsedMinutes(order.placed_at, now, simulatorSpeed),
    };
  }

  const milestones = buildMilestones(order);
  const elapsed = getElapsedMinutes(order.placed_at, now, simulatorSpeed);

  let status = 'PLACED';
  if (elapsed >= milestones.delivered_at_minutes) {
    status = 'DELIVERED';
  } else if (elapsed >= milestones.out_for_delivery_at_minutes) {
    status = 'OUT_FOR_DELIVERY';
  } else if (elapsed >= milestones.preparing_at_minutes) {
    status = 'PREPARING';
  } else if (elapsed >= milestones.accepted_at_minutes) {
    status = 'ACCEPTED';
  }

  return { status, milestones, elapsed_minutes: elapsed };
}

export function buildMilestones(order) {
  const accepted = 1;
  const preparing = 2;
  const outForDelivery = Math.max(preparing, order.longest_prep_minutes ?? 0);
  const delivered = Math.max(outForDelivery + 1, order.eta_minutes ?? 0);

  return {
    accepted_at_minutes: accepted,
    preparing_at_minutes: preparing,
    out_for_delivery_at_minutes: outForDelivery,
    delivered_at_minutes: delivered,
  };
}

function getElapsedMinutes(placedAt, now, simulatorSpeed) {
  const placedMs = placedAt instanceof Date ? placedAt.getTime() : new Date(placedAt).getTime();
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const rawMinutes = Math.max(0, (nowMs - placedMs) / 60000);
  return rawMinutes * simulatorSpeed;
}

export function canCancelStatus(status) {
  return status === 'PLACED' || status === 'ACCEPTED';
}
