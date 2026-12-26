import { asc, eq, inArray } from 'drizzle-orm';
import { cities, dishes, profiles, restaurants } from '../db/schema.js';
import {
  getDishAllergenConflicts,
  isDishAllowedByDiet,
  isDishSafe,
  mergeAllergens,
  mergeStricterDiet,
} from '../lib/diet.js';
import { HttpError } from '../lib/errors.js';
import { computeEtaMinutes, haversineKm } from '../lib/geo.js';
import { getEarliestNextOpenIST, isRestaurantOpen } from '../lib/time.js';
import {
  menuOutputSchema,
  searchRestaurantsInputSchema,
  searchRestaurantsOutputSchema,
} from '../schemas/catalog.js';

// Explicit projection so restaurants.description (untrusted text) is NEVER read or returned.
const safeRestaurantColumns = {
  id: restaurants.id,
  name: restaurants.name,
  city: restaurants.city,
  cuisine: restaurants.cuisine,
  lat: restaurants.lat,
  lng: restaurants.lng,
  rating: restaurants.rating,
  open_hours: restaurants.open_hours,
  is_open: restaurants.is_open,
  price_band: restaurants.price_band,
};

async function loadUserDeliveryContext(db, userId) {
  const rows = await db
    .select({
      diet: profiles.diet,
      allergens: profiles.allergens,
      default_budget: profiles.default_budget,
      address_city: profiles.address_city,
      address_lat: profiles.address_lat,
      address_lng: profiles.address_lng,
      city_lat: cities.lat,
      city_lng: cities.lng,
    })
    .from(profiles)
    .innerJoin(cities, eq(profiles.address_city, cities.name))
    .where(eq(profiles.user_id, userId));

  if (rows.length === 0) {
    throw new HttpError(404, 'Profile not found');
  }

  const row = rows[0];
  const hasUserCoords = row.address_lat !== null && row.address_lng !== null;
  return {
    diet: row.diet,
    allergens: row.allergens,
    budget: row.default_budget,
    city: row.address_city,
    destLat: hasUserCoords ? row.address_lat : row.city_lat,
    destLng: hasUserCoords ? row.address_lng : row.city_lng,
  };
}

function compareDishes(a, b, sort) {
  if (sort === 'price_desc') {
    if (a.price !== b.price) return b.price - a.price;
    if (a.rating !== b.rating) return b.rating - a.rating;
    if (a.eta_minutes !== b.eta_minutes) return a.eta_minutes - b.eta_minutes;
    return a.id.localeCompare(b.id);
  }
  if (sort === 'price') {
    if (a.price !== b.price) return a.price - b.price;
    if (a.eta_minutes !== b.eta_minutes) return a.eta_minutes - b.eta_minutes;
    if (a.rating !== b.rating) return b.rating - a.rating;
    return a.id.localeCompare(b.id);
  }
  if (sort === 'eta') {
    if (a.eta_minutes !== b.eta_minutes) return a.eta_minutes - b.eta_minutes;
    if (a.price !== b.price) return a.price - b.price;
    if (a.rating !== b.rating) return b.rating - a.rating;
    return a.id.localeCompare(b.id);
  }
  if (a.rating !== b.rating) return b.rating - a.rating;
  if (a.eta_minutes !== b.eta_minutes) return a.eta_minutes - b.eta_minutes;
  if (a.price !== b.price) return a.price - b.price;
  return a.id.localeCompare(b.id);
}

function compareRestaurants(a, b, sort) {
  if (sort === 'price_desc') {
    if (a.max_price !== b.max_price) return b.max_price - a.max_price;
    if (a.rating !== b.rating) return b.rating - a.rating;
    return a.id.localeCompare(b.id);
  }
  if (sort === 'eta') {
    if (a.eta_minutes !== b.eta_minutes) return a.eta_minutes - b.eta_minutes;
    if (a.rating !== b.rating) return b.rating - a.rating;
    return a.id.localeCompare(b.id);
  }
  if (sort === 'price') {
    if (a.min_price !== b.min_price) return a.min_price - b.min_price;
    if (a.rating !== b.rating) return b.rating - a.rating;
    return a.id.localeCompare(b.id);
  }
  if (a.rating !== b.rating) return b.rating - a.rating;
  if (a.eta_minutes !== b.eta_minutes) return a.eta_minutes - b.eta_minutes;
  return a.id.localeCompare(b.id);
}

export async function searchRestaurants(
  db,
  userId,
  rawFilters = {},
  { now = () => new Date(), skipOpenHoursCheck = false } = {}
) {
  const parsed = searchRestaurantsInputSchema.safeParse(rawFilters);
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid search filters', parsed.error.issues);
  }

  const filters = parsed.data;
  const ctx = await loadUserDeliveryContext(db, userId);
  const currentTime = now();

  // Request filters can only make diet/allergen constraints stricter, never looser.
  const effectiveDiet = mergeStricterDiet(ctx.diet, filters.veg);
  const effectiveAllergens = mergeAllergens(ctx.allergens, filters.exclude_allergens);

  const cityRestaurants = await db
    .select(safeRestaurantColumns)
    .from(restaurants)
    .where(eq(restaurants.city, ctx.city))
    .orderBy(asc(restaurants.id));

  let namedRestaurantStatus;
  let candidateRestaurants = cityRestaurants;

  if (filters.restaurant_name) {
    const requested = filters.restaurant_name.trim();
    const targetLower = requested.toLowerCase();
    const exactMatches = cityRestaurants.filter(
      (r) => r.name.trim().toLowerCase() === targetLower
    );

    const toMatchSummary = (r) => ({
      id: r.id,
      name: r.name,
      city: r.city,
      is_open: r.is_open,
      open_hours: r.open_hours,
      is_open_now: isRestaurantOpen(r, currentTime, skipOpenHoursCheck),
    });

    if (exactMatches.length > 0) {
      namedRestaurantStatus = {
        requested_name: requested,
        match_type: 'exact',
        matches: exactMatches.map(toMatchSummary),
      };
      candidateRestaurants = exactMatches;
    } else {
      const tokens = targetLower.split(/\s+/).filter((t) => t.length >= 2 && !/^\d+$/.test(t));
      const partialMatches = cityRestaurants
        .filter((r) => {
          const nameLower = r.name.toLowerCase();
          if (nameLower.includes(targetLower) || targetLower.includes(nameLower)) return true;
          return tokens.length > 0 && tokens.some((tok) => nameLower.includes(tok));
        })
        .slice(0, 5);

      namedRestaurantStatus = {
        requested_name: requested,
        match_type: partialMatches.length > 0 ? 'partial' : 'none',
        matches: partialMatches.map(toMatchSummary),
      };
      // Never treat a partial match as exact: return no auto-selected restaurants.
      return searchRestaurantsOutputSchema.parse({
        total_restaurants: 0,
        total_dishes: 0,
        restaurants: [],
        named_restaurant_status: namedRestaurantStatus,
      });
    }
  }

  const cuisineFilter = filters.cuisine ? filters.cuisine.toLowerCase() : null;
  const openRestaurants = [];
  const closedByHoursRestaurants = [];

  for (const restaurant of candidateRestaurants) {
    if (cuisineFilter && !restaurant.cuisine.toLowerCase().includes(cuisineFilter)) {
      continue;
    }
    if (filters.min_rating !== undefined && restaurant.rating < filters.min_rating) {
      continue;
    }
    // NEVER count is_open === false restaurants in either open or closed_matches.
    if (!restaurant.is_open) {
      continue;
    }
    if (isRestaurantOpen(restaurant, currentTime, skipOpenHoursCheck)) {
      openRestaurants.push(restaurant);
    } else {
      closedByHoursRestaurants.push(restaurant);
    }
  }

  const allCandidateIds = [
    ...openRestaurants.map((r) => r.id),
    ...closedByHoursRestaurants.map((r) => r.id),
  ];

  if (allCandidateIds.length === 0) {
    return searchRestaurantsOutputSchema.parse({
      total_restaurants: 0,
      total_dishes: 0,
      restaurants: [],
      ...(namedRestaurantStatus ? { named_restaurant_status: namedRestaurantStatus } : {}),
    });
  }

  const allDishes = await db
    .select()
    .from(dishes)
    .where(inArray(dishes.restaurant_id, allCandidateIds))
    .orderBy(asc(dishes.id));

  const dishesByRestaurant = new Map();
  for (const dish of allDishes) {
    const list = dishesByRestaurant.get(dish.restaurant_id) ?? [];
    list.push(dish);
    dishesByRestaurant.set(dish.restaurant_id, list);
  }

  const queryFilter = filters.query ? filters.query.toLowerCase() : null;

  function collectMatchingDishes(restaurant) {
    const distanceKm = haversineKm(ctx.destLat, ctx.destLng, restaurant.lat, restaurant.lng);
    const restaurantDishes = dishesByRestaurant.get(restaurant.id) ?? [];
    const matchingDishes = [];
    for (const dish of restaurantDishes) {
      if (!isDishSafe(dish, effectiveDiet, effectiveAllergens)) {
        continue;
      }
      if (queryFilter && !dish.name.toLowerCase().includes(queryFilter)) {
        continue;
      }
      if (filters.min_price !== undefined && dish.price < filters.min_price) {
        continue;
      }
      if (filters.max_price !== undefined && dish.price > filters.max_price) {
        continue;
      }
      if (filters.min_spice !== undefined && dish.spice_level < filters.min_spice) {
        continue;
      }
      if (filters.max_spice !== undefined && dish.spice_level > filters.max_spice) {
        continue;
      }
      const etaMinutes = computeEtaMinutes(dish.prep_minutes, distanceKm);
      if (filters.max_eta !== undefined && etaMinutes > filters.max_eta) {
        continue;
      }
      matchingDishes.push({
        id: dish.id,
        name: dish.name,
        price: dish.price,
        veg_type: dish.veg_type,
        spice_level: dish.spice_level,
        allergens: dish.allergens,
        rating: dish.rating,
        eta_minutes: etaMinutes,
      });
    }
    return matchingDishes;
  }

  const matchedRestaurants = [];
  let totalDishes = 0;

  for (const restaurant of openRestaurants) {
    const matchingDishes = collectMatchingDishes(restaurant);
    if (matchingDishes.length === 0) continue;

    matchingDishes.sort((a, b) => compareDishes(a, b, filters.sort));
    totalDishes += matchingDishes.length;

    matchedRestaurants.push({
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      lat: restaurant.lat,
      lng: restaurant.lng,
      rating: restaurant.rating,
      open_hours: restaurant.open_hours,
      is_open: restaurant.is_open,
      price_band: restaurant.price_band,
      eta_minutes: Math.min(...matchingDishes.map((d) => d.eta_minutes)),
      min_price: Math.min(...matchingDishes.map((d) => d.price)),
      max_price: Math.max(...matchingDishes.map((d) => d.price)),
      matching_dish_count: matchingDishes.length,
      dishes: matchingDishes.slice(0, 5),
    });
  }

  let closedMatchedRestaurantCount = 0;
  let closedMatchedDishCount = 0;
  const closedHoursWindows = [];

  for (const restaurant of closedByHoursRestaurants) {
    const matchingDishes = collectMatchingDishes(restaurant);
    if (matchingDishes.length === 0) continue;
    closedMatchedRestaurantCount += 1;
    closedMatchedDishCount += matchingDishes.length;
    closedHoursWindows.push(restaurant.open_hours);
  }

  matchedRestaurants.sort((a, b) => compareRestaurants(a, b, filters.sort));

  const closedMatches =
    closedMatchedRestaurantCount > 0
      ? {
          restaurants: closedMatchedRestaurantCount,
          dishes: closedMatchedDishCount,
          next_open_at: getEarliestNextOpenIST(closedHoursWindows, currentTime),
        }
      : undefined;

  return searchRestaurantsOutputSchema.parse({
    total_restaurants: matchedRestaurants.length,
    total_dishes: totalDishes,
    restaurants: matchedRestaurants
      .slice(0, filters.limit)
      .map(({ min_price: _minPrice, max_price: _maxPrice, ...r }) => r),
    ...(namedRestaurantStatus ? { named_restaurant_status: namedRestaurantStatus } : {}),
    ...(closedMatches ? { closed_matches: closedMatches } : {}),
  });
}

export async function getRestaurantMenu(
  db,
  userId,
  restaurantId,
  { now = () => new Date(), skipOpenHoursCheck = false } = {}
) {
  const ctx = await loadUserDeliveryContext(db, userId);
  const currentTime = now();

  const rows = await db
    .select(safeRestaurantColumns)
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId));

  if (rows.length === 0) {
    throw new HttpError(404, 'Restaurant not found');
  }

  const restaurant = rows[0];
  const distanceKm = haversineKm(ctx.destLat, ctx.destLng, restaurant.lat, restaurant.lng);
  const open = isRestaurantOpen(restaurant, currentTime, skipOpenHoursCheck);
  const sameCity = restaurant.city === ctx.city;

  const restaurantDishes = await db
    .select()
    .from(dishes)
    .where(eq(dishes.restaurant_id, restaurant.id))
    .orderBy(asc(dishes.id));

  let allowedCount = 0;
  const formattedDishes = restaurantDishes.map((dish) => {
    const blockedReasons = [];
    if (!open) blockedReasons.push('closed');
    if (!sameCity) blockedReasons.push('other_city');
    if (!isDishAllowedByDiet(dish, ctx.diet)) blockedReasons.push('diet');
    if (getDishAllergenConflicts(dish, ctx.allergens).length > 0) blockedReasons.push('allergen');

    const allowed = blockedReasons.length === 0;
    if (allowed) allowedCount += 1;

    return {
      id: dish.id,
      restaurant_id: dish.restaurant_id,
      name: dish.name,
      veg_type: dish.veg_type,
      jain_friendly: dish.jain_friendly,
      spice_level: dish.spice_level,
      allergens: dish.allergens,
      price: dish.price,
      prep_minutes: dish.prep_minutes,
      rating: dish.rating,
      eta_minutes: computeEtaMinutes(dish.prep_minutes, distanceKm),
      allowed,
      blocked_reasons: blockedReasons,
    };
  });

  return menuOutputSchema.parse({
    restaurant,
    total_dishes: formattedDishes.length,
    allowed_count: allowedCount,
    dishes: formattedDishes,
  });
}
