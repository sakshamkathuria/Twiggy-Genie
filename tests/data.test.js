import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dataDir = resolve(__dirname, '..', 'data');

const loadJson = (name) => JSON.parse(readFileSync(resolve(dataDir, name), 'utf8'));

describe('Twiggy Genie dataset (data/)', () => {
  const restaurants = loadJson('restaurants.json');
  const dishes = loadJson('dishes.json');

  it('has 120 restaurants with 20 per city and unique ids', () => {
    expect(restaurants).toHaveLength(120);

    const ids = new Set(restaurants.map((r) => r.id));
    expect(ids.size).toBe(120);

    const cityCounts = restaurants.reduce((acc, r) => {
      acc[r.city] = (acc[r.city] ?? 0) + 1;
      return acc;
    }, {});

    expect(cityCounts).toEqual({
      Bengaluru: 20,
      Mumbai: 20,
      Delhi: 20,
      Hyderabad: 20,
      Chennai: 20,
      Pune: 20,
    });
  });

  it('has exactly 9 closed restaurants', () => {
    const closed = restaurants.filter((r) => r.is_open === false);
    expect(closed).toHaveLength(9);
  });

  it('has 3000 dishes, 25 per restaurant, valid restaurant_id, and unique ids', () => {
    expect(dishes).toHaveLength(3000);

    const dishIds = new Set(dishes.map((d) => d.id));
    expect(dishIds.size).toBe(3000);

    const restaurantIds = new Set(restaurants.map((r) => r.id));
    const perRestaurant = {};
    for (const dish of dishes) {
      expect(restaurantIds.has(dish.restaurant_id)).toBe(true);
      perRestaurant[dish.restaurant_id] = (perRestaurant[dish.restaurant_id] ?? 0) + 1;
    }

    expect(Object.keys(perRestaurant)).toHaveLength(120);
    for (const [restaurantId, count] of Object.entries(perRestaurant)) {
      expect(count, `dish count for ${restaurantId}`).toBe(25);
    }
  });

  it('uses only documented veg_type and allergen values and spice_level in 0-5', () => {
    const allowedVegTypes = new Set(['veg', 'egg', 'nonveg']);
    const allowedAllergens = new Set([
      'dairy',
      'gluten',
      'soy',
      'peanut',
      'tree_nut',
      'egg',
      'shellfish',
    ]);

    for (const dish of dishes) {
      expect(allowedVegTypes.has(dish.veg_type), `veg_type for ${dish.id}`).toBe(true);
      expect(Array.isArray(dish.allergens), `allergens array for ${dish.id}`).toBe(true);
      for (const allergen of dish.allergens) {
        expect(allowedAllergens.has(allergen), `allergen "${allergen}" in ${dish.id}`).toBe(true);
      }
      expect(dish.spice_level, `spice_level for ${dish.id}`).toBeGreaterThanOrEqual(0);
      expect(dish.spice_level, `spice_level for ${dish.id}`).toBeLessThanOrEqual(5);
    }
  });
});
