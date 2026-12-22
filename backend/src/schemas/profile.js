import { z } from 'zod';
import { ALLERGENS, DIETS } from '../db/constants.js';

export const addressInputSchema = z
  .object({
    street: z.string().trim().min(1),
    area: z.string().trim().min(1),
    city: z.string().trim().min(1),
    pincode: z.string().trim().min(1),
    lat: z.number().finite().min(-90).max(90).nullable().optional(),
    lng: z.number().finite().min(-180).max(180).nullable().optional(),
  })
  .superRefine((val, ctx) => {
    const hasLat = val.lat !== undefined && val.lat !== null;
    const hasLng = val.lng !== undefined && val.lng !== null;
    if (hasLat !== hasLng) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'address.lat and address.lng must be provided together',
        path: [hasLat ? 'lng' : 'lat'],
      });
    }
  });

export const profileInputSchema = z.object({
  diet: z.enum(DIETS),
  allergens: z.array(z.enum(ALLERGENS)),
  budget: z.number().int().positive().nullable().optional(),
  address: addressInputSchema,
});

export const profileOutputSchema = z
  .object({
    diet: z.enum(DIETS),
    allergens: z.array(z.enum(ALLERGENS)),
    budget: z.number().int().positive().nullable(),
    address: z
      .object({
        street: z.string(),
        area: z.string(),
        city: z.string(),
        pincode: z.string(),
        lat: z.number().nullable(),
        lng: z.number().nullable(),
      })
      .strict(),
  })
  .strict();
