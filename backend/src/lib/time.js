const IST_OFFSET_MINUTES = 5 * 60 + 30;

function parseTimeToMinutes(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) {
    throw new Error(`Invalid time format: ${value}`);
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    throw new Error(`Out-of-range time: ${value}`);
  }
  return hours * 60 + minutes;
}

export function getIstMinutesOfDay(date) {
  const utcMinutes = date.getUTCHours() * 60 + date.getUTCMinutes();
  return (utcMinutes + IST_OFFSET_MINUTES) % (24 * 60);
}

/**
 * Checks whether `date` (converted to IST, UTC+05:30) falls within `openHours`
 * formatted as "HH:MM-HH:MM". Start is inclusive, end is exclusive.
 * Windows where start > end cross midnight (e.g. "18:00-02:00").
 */
export function isWithinOpenHoursIST(openHours, date) {
  const parts = String(openHours).split('-');
  if (parts.length !== 2) {
    throw new Error(`Invalid open_hours window: ${openHours}`);
  }
  const start = parseTimeToMinutes(parts[0]);
  const end = parseTimeToMinutes(parts[1]);
  const current = getIstMinutesOfDay(date);

  if (start === end) {
    return true;
  }
  if (start < end) {
    return current >= start && current < end;
  }
  return current >= start || current < end;
}

/**
 * `is_open: false` is ALWAYS enforced (Project Rule 3).
 * `skipOpenHoursCheck` skips only the IST `open_hours` window check.
 */
export function isRestaurantOpen(restaurant, now, skipOpenHoursCheck = false) {
  if (!restaurant.is_open) {
    return false;
  }
  if (skipOpenHoursCheck === true) {
    return true;
  }
  return isWithinOpenHoursIST(restaurant.open_hours, now);
}

/**
 * Returns the earliest upcoming opening time (in IST) among the supplied
 * `open_hours` windows relative to `now`, e.g. "10:00 IST".
 */
export function getEarliestNextOpenIST(openHoursList, now) {
  if (!Array.isArray(openHoursList) || openHoursList.length === 0) {
    return null;
  }
  const current = getIstMinutesOfDay(now);
  let bestDelta = Infinity;
  let bestStartLabel = null;

  for (const windowStr of openHoursList) {
    const parts = String(windowStr).split('-');
    if (parts.length !== 2) continue;
    const startLabel = parts[0].trim();
    const startMin = parseTimeToMinutes(startLabel);
    let delta = startMin - current;
    if (delta <= 0) delta += 24 * 60;
    if (delta < bestDelta) {
      bestDelta = delta;
      bestStartLabel = `${startLabel} IST`;
    }
  }
  return bestStartLabel;
}
