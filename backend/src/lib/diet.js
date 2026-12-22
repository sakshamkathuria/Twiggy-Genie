const DIET_STRICTNESS = {
  nonveg: 0,
  eggetarian: 1,
  veg: 2,
  jain: 3,
};

export function isDishAllowedByDiet(dish, diet) {
  switch (diet) {
    case 'jain':
      return dish.veg_type === 'veg' && dish.jain_friendly === true;
    case 'veg':
      return dish.veg_type === 'veg';
    case 'eggetarian':
      return dish.veg_type === 'veg' || dish.veg_type === 'egg';
    case 'nonveg':
      return true;
    default:
      return false;
  }
}

/**
 * Combines profile diet and optional request diet filter so the result can
 * ONLY be stricter, never looser.
 */
export function mergeStricterDiet(profileDiet, filterDiet) {
  if (!filterDiet) {
    return profileDiet;
  }
  return DIET_STRICTNESS[filterDiet] > DIET_STRICTNESS[profileDiet]
    ? filterDiet
    : profileDiet;
}

export function mergeAllergens(profileAllergens, extraAllergens = []) {
  return [...new Set([...profileAllergens, ...extraAllergens])];
}

export function getDishAllergenConflicts(dish, excludedAllergens) {
  if (excludedAllergens.length === 0) {
    return [];
  }
  const blocked = new Set(excludedAllergens);
  return dish.allergens.filter((allergen) => blocked.has(allergen));
}

export function isDishSafe(dish, diet, excludedAllergens) {
  return (
    isDishAllowedByDiet(dish, diet) &&
    getDishAllergenConflicts(dish, excludedAllergens).length === 0
  );
}
