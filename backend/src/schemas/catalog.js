import { z } from 'zod';
import { ALLERGENS, VEG_TYPES } from '../db/constants.js';

const optionalNumber = (schema) =>
  z.preprocess(
    (v) => (v === undefined || v === '' ? undefined : Number(v)),
    schema.optional()
  );

const vegFilterSchema = z
  .preprocess(
    (v) => {
      if (v === undefined || v === '') return undefined;
      if (typeof v === 'boolean') return v ? 'veg' : 'nonveg';
      const s = String(v).trim().toLowerCase();
      if (s === 'true') return 'veg';
      if (s === 'false') return 'nonveg';
      return s;
    },
    z.enum(['veg', 'jain', 'eggetarian', 'nonveg']).optional()
  );

const excludeAllergensSchema = z.preprocess((v) => {
  if (v === undefined || v === '') return undefined;
  const rawList = Array.isArray(v) ? v : String(v).split(',');
  const cleaned = rawList.map((item) => String(item).trim().toLowerCase()).filter(Boolean);
  return cleaned;
}, z.array(z.enum(ALLERGENS)).optional());

export const searchRestaurantsInputSchema = z
  .object({
    query: z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().min(1).optional()),
    restaurant_name: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().trim().min(1).optional()
    ),
    cuisine: z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().min(1).optional()),
    veg: vegFilterSchema,
    min_price: optionalNumber(z.number().finite().min(0)),
    max_price: optionalNumber(z.number().finite().min(0)),
    min_rating: optionalNumber(z.number().finite().min(0).max(5)),
    max_eta: optionalNumber(z.number().finite().min(0)),
    min_spice: optionalNumber(z.number().int().min(0).max(5)),
    max_spice: optionalNumber(z.number().int().min(0).max(5)),
    exclude_allergens: excludeAllergensSchema,
    sort: z.preprocess(
      (v) => (v === undefined || v === '' ? 'rating' : String(v).trim().toLowerCase()),
      z.enum(['rating', 'eta', 'price', 'price_desc'])
    ),
    limit: z.preprocess(
      (v) => (v === undefined || v === '' ? 5 : Number(v)),
      z.number().int().min(1).max(20)
    ),
  })
  .superRefine((val, ctx) => {
    if (
      val.min_spice !== undefined &&
      val.max_spice !== undefined &&
      val.min_spice > val.max_spice
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'min_spice cannot exceed max_spice',
        path: ['min_spice'],
      });
    }
    if (
      val.min_price !== undefined &&
      val.max_price !== undefined &&
      val.min_price > val.max_price
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'min_price cannot exceed max_price',
        path: ['min_price'],
      });
    }
  });

// Explicit allow-lists: NEVER include restaurants.description.
export const searchDishOutputSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    price: z.number().int().min(0),
    veg_type: z.enum(VEG_TYPES),
    spice_level: z.number().int().min(0).max(5),
    allergens: z.array(z.enum(ALLERGENS)),
    rating: z.number(),
    eta_minutes: z.number().int().min(0),
  })
  .strict();

export const restaurantSummaryOutputSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    city: z.string(),
    cuisine: z.string(),
    lat: z.number(),
    lng: z.number(),
    rating: z.number(),
    open_hours: z.string(),
    is_open: z.boolean(),
    price_band: z.number().int().min(1).max(4),
  })
  .strict();

export const searchRestaurantResultSchema = restaurantSummaryOutputSchema
  .extend({
    eta_minutes: z.number().int().min(0),
    matching_dish_count: z.number().int().min(1),
    dishes: z.array(searchDishOutputSchema).max(5),
  })
  .strict();

export const namedRestaurantMatchSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    city: z.string(),
    is_open: z.boolean(),
    open_hours: z.string(),
    is_open_now: z.boolean(),
  })
  .strict();

export const namedRestaurantStatusSchema = z
  .object({
    requested_name: z.string(),
    match_type: z.enum(['exact', 'partial', 'none']),
    matches: z.array(namedRestaurantMatchSchema),
  })
  .strict();

export const closedMatchesSchema = z
  .object({
    restaurants: z.number().int().min(0),
    dishes: z.number().int().min(0),
    next_open_at: z.string().min(1).nullable(),
  })
  .strict();

export const searchRestaurantsOutputSchema = z
  .object({
    total_restaurants: z.number().int().min(0),
    total_dishes: z.number().int().min(0),
    restaurants: z.array(searchRestaurantResultSchema),
    named_restaurant_status: namedRestaurantStatusSchema.optional(),
    closed_matches: closedMatchesSchema.optional(),
  })
  .strict();

export const blockedReasonSchema = z.enum(['diet', 'allergen', 'closed', 'other_city']);

export const menuDishOutputSchema = z
  .object({
    id: z.string(),
    restaurant_id: z.string(),
    name: z.string(),
    veg_type: z.enum(VEG_TYPES),
    jain_friendly: z.boolean(),
    spice_level: z.number().int().min(0).max(5),
    allergens: z.array(z.enum(ALLERGENS)),
    price: z.number().int().min(0),
    prep_minutes: z.number().int().min(0),
    rating: z.number(),
    eta_minutes: z.number().int().min(0),
    allowed: z.boolean(),
    blocked_reasons: z.array(blockedReasonSchema),
  })
  .strict();

export const menuOutputSchema = z
  .object({
    restaurant: restaurantSummaryOutputSchema,
    total_dishes: z.number().int().min(0),
    allowed_count: z.number().int().min(0),
    dishes: z.array(menuDishOutputSchema),
  })
  .strict();
