const EARTH_RADIUS_KM = 6371;
const AVERAGE_SPEED_KMH = 20;

function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

export function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export function computeEtaMinutes(prepMinutes, distanceKm) {
  return Math.ceil(prepMinutes + (distanceKm / AVERAGE_SPEED_KMH) * 60);
}
