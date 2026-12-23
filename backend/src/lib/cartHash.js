import { createHash } from 'node:crypto';

/**
 * Deterministic SHA-256 hash covering restaurant, dish ids, quantities, prices,
 * delivery address, diet, allergens, and budget.
 */
export function computeCartHash({ restaurantId, items, profile }) {
  const canonical = {
    restaurant_id: restaurantId,
    items: [...items]
      .map((item) => ({
        dish_id: item.dish_id,
        quantity: item.quantity,
        price: item.price,
      }))
      .sort((a, b) => a.dish_id.localeCompare(b.dish_id)),
    address: {
      street: profile.address_street,
      area: profile.address_area,
      city: profile.address_city,
      pincode: profile.address_pincode,
      lat: profile.address_lat ?? null,
      lng: profile.address_lng ?? null,
    },
    diet: profile.diet,
    allergens: [...new Set(profile.allergens)].sort(),
    budget: profile.default_budget ?? null,
  };

  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function isUuid(value) {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}
