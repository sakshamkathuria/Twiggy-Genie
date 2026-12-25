/**
 * Matches "my usual", "the usual", "usual order", "order my usual",
 * "my usual from <restaurant>", "mera usual", etc.
 * Returns `{ restaurantName: string | null }` or `null`.
 */
export function parseUsualRequest(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim().replace(/[.!]+$/g, '');
  if (!trimmed) return null;

  const withRest =
    /^(?:order\s+|get\s+me\s+|repeat\s+|bring\s+me\s+)?(?:my|the|mera)\s+usual(?:\s+order)?\s+from\s+(.+)$/i.exec(
      trimmed
    ) || /^usual(?:\s+order)?\s+from\s+(.+)$/i.exec(trimmed);
  if (withRest) {
    const rest = withRest[1].trim();
    return rest ? { restaurantName: rest } : { restaurantName: null };
  }

  if (
    /^(?:order\s+|get\s+me\s+|repeat\s+|bring\s+me\s+)?(?:my|the|mera)\s+usual(?:\s+order)?$/i.test(
      trimmed
    )
  ) {
    return { restaurantName: null };
  }

  return null;
}

/**
 * Computes "usual" from past non-cancelled orders:
 * the most frequent set of (restaurant_id, sorted dish_id:quantity pairs),
 * with ties broken by the most recent `placed_at` timestamp.
 */
export function selectUsualOrder(pastOrders, { restaurantId = null } = {}) {
  const candidates = (pastOrders ?? []).filter((o) => {
    if (!o || o.status === 'CANCELLED') return false;
    if (!Array.isArray(o.items) || o.items.length === 0) return false;
    if (restaurantId && o.restaurant_id !== restaurantId) return false;
    return true;
  });

  if (candidates.length === 0) return null;

  const groups = new Map();
  for (const order of candidates) {
    const sortedItems = [...order.items].sort((a, b) =>
      String(a.dish_id).localeCompare(String(b.dish_id))
    );
    const sig = `${order.restaurant_id}|${sortedItems
      .map((i) => `${i.dish_id}:${i.quantity}`)
      .join(',')}`;
    const placedMs = new Date(order.placed_at).getTime() || 0;
    const prev = groups.get(sig);
    if (!prev) {
      groups.set(sig, {
        signature: sig,
        restaurant_id: order.restaurant_id,
        count: 1,
        latestPlacedMs: placedMs,
        latestOrder: order,
        items: sortedItems.map((i) => ({
          dish_id: i.dish_id,
          name: i.name,
          quantity: i.quantity,
          price: i.price,
        })),
      });
    } else {
      prev.count += 1;
      if (placedMs > prev.latestPlacedMs) {
        prev.latestPlacedMs = placedMs;
        prev.latestOrder = order;
        prev.items = sortedItems.map((i) => ({
          dish_id: i.dish_id,
          name: i.name,
          quantity: i.quantity,
          price: i.price,
        }));
      }
    }
  }

  let best = null;
  for (const group of groups.values()) {
    if (
      !best ||
      group.count > best.count ||
      (group.count === best.count && group.latestPlacedMs > best.latestPlacedMs)
    ) {
      best = group;
    }
  }
  return best;
}
