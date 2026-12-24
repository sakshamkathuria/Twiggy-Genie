import { z } from 'zod';
import { ORDER_STATUSES } from '../db/constants.js';
import { cartItemOutputSchema } from './cart.js';

export const confirmationReasonSchema = z.enum(['above_2000', 'over_budget']);

export const addressSnapshotSchema = z
  .object({
    street: z.string(),
    area: z.string(),
    city: z.string(),
    pincode: z.string(),
    // Explicit bounds match DB checks and make Zod v4 emit portable anyOf instead of type:["number","null"].
    lat: z.number().min(-90).max(90).nullable(),
    lng: z.number().min(-180).max(180).nullable(),
  })
  .strict();

export const previewOrderInputSchema = z.object({
  max_total: z.number().int().min(0).nullable().optional(),
  acknowledgement_id: z.string().trim().min(1).optional(),
});

export const previewNeedsConfirmationOutputSchema = z
  .object({
    status: z.literal('needs_confirmation'),
    acknowledgement_id: z.string(),
    reasons: z.array(confirmationReasonSchema).min(1),
    total: z.number().int().min(0),
    max_total: z.number().int().min(0).nullable(),
    restaurant_id: z.string(),
    eta_minutes: z.number().int().min(0),
    address: addressSnapshotSchema.optional(),
    items: z.array(cartItemOutputSchema),
    expires_at: z.string(),
  })
  .strict();

export const previewReadyOutputSchema = z
  .object({
    status: z.literal('ready'),
    confirmation_id: z.string(),
    reasons: z.array(confirmationReasonSchema),
    total: z.number().int().min(0),
    max_total: z.number().int().min(0).nullable(),
    restaurant_id: z.string(),
    eta_minutes: z.number().int().min(0),
    address: addressSnapshotSchema.optional(),
    items: z.array(cartItemOutputSchema),
    expires_at: z.string(),
  })
  .strict();

export const placeOrderInputSchema = z.object({
  confirmation_id: z.string().trim().min(1),
});

export const orderItemOutputSchema = z
  .object({
    dish_id: z.string(),
    name: z.string(),
    price: z.number().int().min(0),
    quantity: z.number().int().min(1),
    line_total: z.number().int().min(0),
  })
  .strict();

export const orderOutputSchema = z
  .object({
    order_id: z.string(),
    restaurant_id: z.string(),
    status: z.enum(ORDER_STATUSES),
    total: z.number().int().min(0),
    longest_prep_minutes: z.number().int().min(0),
    eta_minutes: z.number().int().min(0),
    address: addressSnapshotSchema,
    items: z.array(orderItemOutputSchema),
    placed_at: z.string(),
    // Non-empty ISO timestamp when cancelled; makes Zod v4 emit portable anyOf instead of type:["string","null"].
    cancelled_at: z.string().min(1).nullable(),
  })
  .strict();
