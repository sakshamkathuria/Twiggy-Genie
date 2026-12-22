import { eq, sql } from 'drizzle-orm';
import { cities, profiles } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { haversineKm } from '../lib/geo.js';
import { profileInputSchema, profileOutputSchema } from '../schemas/profile.js';

const MAX_CITY_DISTANCE_KM = 50;

export async function resolveCanonicalCity(db, cityInput) {
  const normalized = String(cityInput).trim().toLowerCase();
  const rows = await db
    .select({ name: cities.name, lat: cities.lat, lng: cities.lng })
    .from(cities)
    .where(sql`lower(${cities.name}) = ${normalized}`);

  if (rows.length === 0) {
    throw new HttpError(400, `Unknown city: ${cityInput}`);
  }
  return rows[0];
}

export function assertCoordsWithinCity(cityRow, lat, lng) {
  if (lat === undefined || lat === null || lng === undefined || lng === null) {
    return;
  }
  const distanceKm = haversineKm(lat, lng, cityRow.lat, cityRow.lng);
  if (distanceKm > MAX_CITY_DISTANCE_KM) {
    throw new HttpError(
      400,
      `Address coordinates are ${distanceKm.toFixed(1)} km from ${cityRow.name} centre (max ${MAX_CITY_DISTANCE_KM} km)`
    );
  }
}

export function formatProfileRow(row) {
  return profileOutputSchema.parse({
    diet: row.diet,
    allergens: row.allergens,
    budget: row.default_budget ?? null,
    address: {
      street: row.address_street,
      area: row.address_area,
      city: row.address_city,
      pincode: row.address_pincode,
      lat: row.address_lat ?? null,
      lng: row.address_lng ?? null,
    },
  });
}

export async function getProfile(db, userId) {
  const rows = await db
    .select()
    .from(profiles)
    .where(eq(profiles.user_id, userId));

  if (rows.length === 0) {
    throw new HttpError(404, 'Profile not found');
  }
  return formatProfileRow(rows[0]);
}

export async function updateProfile(db, userId, rawInput, { now = () => new Date() } = {}) {
  const parsed = profileInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid profile input', parsed.error.issues);
  }

  const input = parsed.data;
  const cityRow = await resolveCanonicalCity(db, input.address.city);
  const lat = input.address.lat ?? null;
  const lng = input.address.lng ?? null;
  assertCoordsWithinCity(cityRow, lat, lng);

  const uniqueAllergens = [...new Set(input.allergens)];
  const [updated] = await db
    .update(profiles)
    .set({
      diet: input.diet,
      allergens: uniqueAllergens,
      default_budget: input.budget ?? null,
      address_street: input.address.street,
      address_area: input.address.area,
      address_city: cityRow.name,
      address_pincode: input.address.pincode,
      address_lat: lat,
      address_lng: lng,
      updated_at: now(),
    })
    .where(eq(profiles.user_id, userId))
    .returning();

  if (!updated) {
    throw new HttpError(404, 'Profile not found');
  }
  return formatProfileRow(updated);
}
