/**
 * In-memory fixed-window rate limiter with injectable clock.
 */
export function createRateLimiter({ max, windowMs, now = () => new Date() }) {
  const buckets = new Map();

  function prune(currentMs) {
    if (buckets.size < 1000) return;
    for (const [key, entry] of buckets) {
      if (entry.resetAt <= currentMs) {
        buckets.delete(key);
      }
    }
  }

  return {
    consume(key) {
      const currentMs = now().getTime();
      prune(currentMs);
      let entry = buckets.get(key);
      if (!entry || entry.resetAt <= currentMs) {
        entry = { count: 0, resetAt: currentMs + windowMs };
        buckets.set(key, entry);
      }
      entry.count += 1;
      return {
        allowed: entry.count <= max,
        remaining: Math.max(0, max - entry.count),
        resetAt: entry.resetAt,
      };
    },
    isBlocked(key) {
      const currentMs = now().getTime();
      const entry = buckets.get(key);
      if (!entry || entry.resetAt <= currentMs) {
        return false;
      }
      return entry.count >= max;
    },
    recordFailure(key) {
      return this.consume(key);
    },
    reset(key) {
      buckets.delete(key);
    },
  };
}
