import { z } from 'zod';
import { ALLERGENS, VEG_TYPES } from '../db/constants.js';
import { blockedReasonSchema } from './catalog.js';

export const QUANTITY_MIN = 1;
export const QUANTITY_MAX = 50;

export const addToCartInputSchema = z.object({
  dish_id: z.string().trim().min(1),
  quantity: z.number().int().min(QUANTITY_MIN).max(QUANTITY_MAX),
});

export const updateCartItemInputSchema = z.object({
  quantity: z.number().int().min(QUANTITY_MIN).max(QUANTITY_MAX),
});

export const cartItemOutputSchema = z
  .object({
    dish_id: z.string(),
    name: z.string(),
    price: z.number().int().min(0),
    quantity: z.number().int().min(1),
    line_total: z.number().int().min(0),
    veg_type: z.enum(VEG_TYPES),
    jain_friendly: z.boolean(),
    spice_level: z.number().int().min(0).max(5),
    allergens: z.array(z.enum(ALLERGENS)),
    prep_minutes: z.number().int().min(0),
    blocked: z.boolean(),
    blocked_reasons: z.array(blockedReasonSchema),
  })
  .strict();

export const cartRestaurantOutputSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    city: z.string(),
    cuisine: z.string(),
    open_hours: z.string(),
    is_open: z.boolean(),
  })
  .strict();

export const cartOutputSchema = z
  .object({
    restaurant: cartRestaurantOutputSchema.nullable(),
    items: z.array(cartItemOutputSchema),
    total: z.number().int().min(0),
    has_blocked_items: z.boolean(),
  })
  .strict();
