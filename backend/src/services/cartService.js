import { and, asc, eq, sql } from 'drizzle-orm';
import { cartItems, carts, cities, dishes, profiles, restaurants } from '../db/schema.js';
import { runSafeTransaction } from '../db/tx.js';
import { getDishAllergenConflicts, isDishAllowedByDiet } from '../lib/diet.js';
import { HttpError } from '../lib/errors.js';
import { computeEtaMinutes, haversineKm } from '../lib/geo.js';
import { isRestaurantOpen } from '../lib/time.js';
import {
  QUANTITY_MAX,
  addToCartInputSchema,
  cartOutputSchema,
  updateCartItemInputSchema,
} from '../schemas/cart.js';

// Explicit allow-list: NEVER select restaurants.description.
export const safeCartRestaurantColumns = {
  id: restaurants.id,
  name: restaurants.name,
  city: restaurants.city,
  cuisine: restaurants.cuisine,
  lat: restaurants.lat,
  lng: restaurants.lng,
  open_hours: restaurants.open_hours,
  is_open: restaurants.is_open,
};

/**
 * Acquires the per-user lock used by all cart mutations, preview_order, and
 * place_order so lock order is strictly identical (profiles -> confirmations -> carts)
 * and concurrent cart edits vs place_order are strictly serialized.
 */
export async function lockUserProfile(tx, userId) {
  await tx.execute(sql`SELECT user_id FROM profiles WHERE user_id = ${userId} FOR UPDATE`);
  return loadFullProfileWithCity(tx, userId);
}

export async function loadFullProfileWithCity(dbOrTx, userId) {
  const rows = await dbOrTx
    .select({
      user_id: profiles.user_id,
      diet: profiles.diet,
      allergens: profiles.allergens,
      default_budget: profiles.default_budget,
      address_street: profiles.address_street,
      address_area: profiles.address_area,
      address_city: profiles.address_city,
      address_pincode: profiles.address_pincode,
      address_lat: profiles.address_lat,
      address_lng: profiles.address_lng,
      city_lat: cities.lat,
      city_lng: cities.lng,
    })
    .from(profiles)
    .innerJoin(cities, eq(profiles.address_city, cities.name))
    .where(eq(profiles.user_id, userId));

  if (rows.length === 0) {
    throw new HttpError(404, 'Profile not found', undefined, 'PROFILE_NOT_FOUND');
  }
  return rows[0];
}

export function getDestinationCoords(profile) {
  const hasCoords = profile.address_lat !== null && profile.address_lng !== null;
  return {
    lat: hasCoords ? profile.address_lat : profile.city_lat,
    lng: hasCoords ? profile.address_lng : profile.city_lng,
  };
}

export function evaluateDishBlockedReasons({ dish, restaurant, profile, now, skipOpenHoursCheck }) {
  const reasons = [];
  if (!isRestaurantOpen(restaurant, now, skipOpenHoursCheck)) {
    reasons.push('closed');
  }
  if (restaurant.city !== profile.address_city) {
    reasons.push('other_city');
  }
  if (!isDishAllowedByDiet(dish, profile.diet)) {
    reasons.push('diet');
  }
  if (getDishAllergenConflicts(dish, profile.allergens).length > 0) {
    reasons.push('allergen');
  }
  return reasons;
}

export function mapPrimaryBlockError(reasons, dishName, restaurantName) {
  if (reasons.includes('closed')) {
    return new HttpError(
      409,
      `Restaurant "${restaurantName}" is currently closed.`,
      { blocked_reasons: reasons },
      'RESTAURANT_CLOSED'
    );
  }
  if (reasons.includes('other_city')) {
    return new HttpError(
      409,
      `Restaurant "${restaurantName}" is in a different city than your delivery address.`,
      { blocked_reasons: reasons },
      'OTHER_CITY'
    );
  }
  if (reasons.includes('diet')) {
    return new HttpError(
      409,
      `Dish "${dishName}" does not match your dietary preference.`,
      { blocked_reasons: reasons },
      'DIET_VIOLATION'
    );
  }
  return new HttpError(
    409,
    `Dish "${dishName}" contains one of your excluded allergens.`,
    { blocked_reasons: reasons },
    'ALLERGEN_VIOLATION'
  );
}

/**
 * Loads the user's cart snapshot (with current dish prices and live rule checks).
 * Used internally by view_cart, add/update/remove, preview_order, and place_order.
 */
export async function loadCartSnapshot(
  dbOrTx,
  userId,
  profile,
  { now, skipOpenHoursCheck = false, lockCart = false }
) {
  if (lockCart) {
    await dbOrTx.execute(sql`SELECT id FROM carts WHERE user_id = ${userId} FOR UPDATE`);
  }

  const cartRows = await dbOrTx
    .select({
      id: carts.id,
      user_id: carts.user_id,
      restaurant_id: carts.restaurant_id,
    })
    .from(carts)
    .where(eq(carts.user_id, userId));

  if (cartRows.length === 0) {
    return { cart: null, restaurant: null, items: [], total: 0, longestPrepMinutes: 0, etaMinutes: 0, hasBlockedItems: false };
  }

  const cart = cartRows[0];
  const restRows = await dbOrTx
    .select(safeCartRestaurantColumns)
    .from(restaurants)
    .where(eq(restaurants.id, cart.restaurant_id));

  if (restRows.length === 0) {
    throw new HttpError(404, 'Restaurant not found', undefined, 'RESTAURANT_NOT_FOUND');
  }
  const restaurant = restRows[0];

  const rows = await dbOrTx
    .select({
      dish_id: dishes.id,
      name: dishes.name,
      price: dishes.price,
      quantity: cartItems.quantity,
      veg_type: dishes.veg_type,
      jain_friendly: dishes.jain_friendly,
      spice_level: dishes.spice_level,
      allergens: dishes.allergens,
      prep_minutes: dishes.prep_minutes,
    })
    .from(cartItems)
    .innerJoin(dishes, eq(cartItems.dish_id, dishes.id))
    .where(eq(cartItems.cart_id, cart.id))
    .orderBy(asc(dishes.id));

  if (rows.length === 0) {
    return { cart, restaurant, items: [], total: 0, longestPrepMinutes: 0, etaMinutes: 0, hasBlockedItems: false };
  }

  const dest = getDestinationCoords(profile);
  const distanceKm = haversineKm(dest.lat, dest.lng, restaurant.lat, restaurant.lng);

  let total = 0;
  let longestPrepMinutes = 0;
  let hasBlockedItems = false;

  const items = rows.map((row) => {
    const blockedReasons = evaluateDishBlockedReasons({
      dish: row,
      restaurant,
      profile,
      now,
      skipOpenHoursCheck,
    });
    const blocked = blockedReasons.length > 0;
    if (blocked) hasBlockedItems = true;
    const lineTotal = row.price * row.quantity;
    total += lineTotal;
    if (row.prep_minutes > longestPrepMinutes) {
      longestPrepMinutes = row.prep_minutes;
    }

    return {
      dish_id: row.dish_id,
      name: row.name,
      price: row.price,
      quantity: row.quantity,
      line_total: lineTotal,
      veg_type: row.veg_type,
      jain_friendly: row.jain_friendly,
      spice_level: row.spice_level,
      allergens: row.allergens,
      prep_minutes: row.prep_minutes,
      blocked,
      blocked_reasons: blockedReasons,
    };
  });

  const etaMinutes = computeEtaMinutes(longestPrepMinutes, distanceKm);

  return {
    cart,
    restaurant,
    items,
    total,
    longestPrepMinutes,
    etaMinutes,
    hasBlockedItems,
  };
}

export function formatCartOutput(snapshot) {
  return cartOutputSchema.parse({
    restaurant: snapshot.restaurant
      ? {
          id: snapshot.restaurant.id,
          name: snapshot.restaurant.name,
          city: snapshot.restaurant.city,
          cuisine: snapshot.restaurant.cuisine,
          open_hours: snapshot.restaurant.open_hours,
          is_open: snapshot.restaurant.is_open,
        }
      : null,
    items: snapshot.items,
    total: snapshot.total,
    has_blocked_items: snapshot.hasBlockedItems,
  });
}

export async function viewCart(
  db,
  userId,
  { now = () => new Date(), skipOpenHoursCheck = false } = {}
) {
  const profile = await loadFullProfileWithCity(db, userId);
  const snapshot = await loadCartSnapshot(db, userId, profile, {
    now: now(),
    skipOpenHoursCheck,
  });
  return formatCartOutput(snapshot);
}

export async function addToCart(
  db,
  userId,
  rawInput,
  { now = () => new Date(), skipOpenHoursCheck = false, pool, retry } = {}
) {
  const parsed = addToCartInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid cart item input (quantity must be 1-50).', parsed.error.issues, 'INVALID_QUANTITY');
  }
  const { dish_id: dishId, quantity } = parsed.data;
  const currentTime = now();

  const snapshot = await runSafeTransaction(
    db,
    async (tx) => {
      const profile = await lockUserProfile(tx, userId);

      const dishRows = await tx.select().from(dishes).where(eq(dishes.id, dishId));
      if (dishRows.length === 0) {
        throw new HttpError(404, `Dish "${dishId}" not found.`, undefined, 'DISH_NOT_FOUND');
      }
      const dish = dishRows[0];

      const restRows = await tx
        .select(safeCartRestaurantColumns)
        .from(restaurants)
        .where(eq(restaurants.id, dish.restaurant_id));
      if (restRows.length === 0) {
        throw new HttpError(404, 'Restaurant not found.', undefined, 'RESTAURANT_NOT_FOUND');
      }
      const restaurant = restRows[0];

      const blockedReasons = evaluateDishBlockedReasons({
        dish,
        restaurant,
        profile,
        now: currentTime,
        skipOpenHoursCheck,
      });
      if (blockedReasons.length > 0) {
        throw mapPrimaryBlockError(blockedReasons, dish.name, restaurant.name);
      }

      const existingCartRows = await tx
        .select()
        .from(carts)
        .where(eq(carts.user_id, userId));

      let cart;
      if (existingCartRows.length === 0) {
        const [created] = await tx
          .insert(carts)
          .values({
            user_id: userId,
            restaurant_id: restaurant.id,
            created_at: currentTime,
            updated_at: currentTime,
          })
          .returning();
        cart = created;
      } else {
        cart = existingCartRows[0];
        if (cart.restaurant_id !== restaurant.id) {
          throw new HttpError(
            409,
            `Your cart already contains items from restaurant ${cart.restaurant_id}. Remove existing items before adding dishes from ${restaurant.id}.`,
            { current_restaurant_id: cart.restaurant_id, requested_restaurant_id: restaurant.id },
            'DIFFERENT_RESTAURANT'
          );
        }
      }

      const existingItemRows = await tx
        .select()
        .from(cartItems)
        .where(and(eq(cartItems.cart_id, cart.id), eq(cartItems.dish_id, dish.id)));

      if (existingItemRows.length === 0) {
        await tx.insert(cartItems).values({
          cart_id: cart.id,
          dish_id: dish.id,
          quantity,
        });
      } else {
        const newQuantity = existingItemRows[0].quantity + quantity;
        if (newQuantity > QUANTITY_MAX) {
          throw new HttpError(
            400,
            `Quantity for "${dish.name}" cannot exceed ${QUANTITY_MAX} (current ${existingItemRows[0].quantity}, adding ${quantity}).`,
            undefined,
            'INVALID_QUANTITY'
          );
        }
        await tx
          .update(cartItems)
          .set({ quantity: newQuantity })
          .where(eq(cartItems.id, existingItemRows[0].id));
      }

      await tx
        .update(carts)
        .set({ updated_at: currentTime })
        .where(eq(carts.id, cart.id));

      return loadCartSnapshot(tx, userId, profile, {
        now: currentTime,
        skipOpenHoursCheck,
      });
    },
    { pool, ...retry }
  );

  return formatCartOutput(snapshot);
}

export async function updateCartItem(
  db,
  userId,
  dishId,
  rawInput,
  { now = () => new Date(), skipOpenHoursCheck = false, pool, retry } = {}
) {
  const parsed = updateCartItemInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new HttpError(400, 'Quantity must be an integer between 1 and 50.', parsed.error.issues, 'INVALID_QUANTITY');
  }
  const { quantity } = parsed.data;
  const currentTime = now();

  const snapshot = await runSafeTransaction(
    db,
    async (tx) => {
      const profile = await lockUserProfile(tx, userId);

      const cartRows = await tx.select().from(carts).where(eq(carts.user_id, userId));
      if (cartRows.length === 0) {
        throw new HttpError(404, 'Cart item not found.', undefined, 'CART_ITEM_NOT_FOUND');
      }
      const cart = cartRows[0];

      const updated = await tx
        .update(cartItems)
        .set({ quantity })
        .where(and(eq(cartItems.cart_id, cart.id), eq(cartItems.dish_id, dishId)))
        .returning();

      if (updated.length === 0) {
        throw new HttpError(404, `Dish "${dishId}" is not in your cart.`, undefined, 'CART_ITEM_NOT_FOUND');
      }

      await tx
        .update(carts)
        .set({ updated_at: currentTime })
        .where(eq(carts.id, cart.id));

      return loadCartSnapshot(tx, userId, profile, {
        now: currentTime,
        skipOpenHoursCheck,
      });
    },
    { pool, ...retry }
  );

  return formatCartOutput(snapshot);
}

export async function removeFromCart(
  db,
  userId,
  dishId,
  { now = () => new Date(), skipOpenHoursCheck = false, pool, retry } = {}
) {
  const currentTime = now();

  const snapshot = await runSafeTransaction(
    db,
    async (tx) => {
      const profile = await lockUserProfile(tx, userId);

      const cartRows = await tx.select().from(carts).where(eq(carts.user_id, userId));
      if (cartRows.length === 0) {
        throw new HttpError(404, 'Cart item not found.', undefined, 'CART_ITEM_NOT_FOUND');
      }
      const cart = cartRows[0];

      const deleted = await tx
        .delete(cartItems)
        .where(and(eq(cartItems.cart_id, cart.id), eq(cartItems.dish_id, dishId)))
        .returning();

      if (deleted.length === 0) {
        throw new HttpError(404, `Dish "${dishId}" is not in your cart.`, undefined, 'CART_ITEM_NOT_FOUND');
      }

      const remaining = await tx
        .select({ id: cartItems.id })
        .from(cartItems)
        .where(eq(cartItems.cart_id, cart.id));

      if (remaining.length === 0) {
        await tx.delete(carts).where(eq(carts.id, cart.id));
      } else {
        await tx
          .update(carts)
          .set({ updated_at: currentTime })
          .where(eq(carts.id, cart.id));
      }

      return loadCartSnapshot(tx, userId, profile, {
        now: currentTime,
        skipOpenHoursCheck,
      });
    },
    { pool, ...retry }
  );

  return formatCartOutput(snapshot);
}
