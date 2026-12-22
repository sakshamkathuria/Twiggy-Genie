import { z } from 'zod';
import { ALLERGENS, DIETS } from '../db/constants.js';
import { profileInputSchema, profileOutputSchema } from './profile.js';

export const signupInputSchema = z.object({
  email: z.email().transform((v) => v.trim().toLowerCase()),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  profile: profileInputSchema,
});

export const loginInputSchema = z.object({
  email: z.email().transform((v) => v.trim().toLowerCase()),
  password: z.string().min(1),
});

export const authResponseSchema = z
  .object({
    token: z.string().min(1),
    expires_at: z.string(),
    profile: profileOutputSchema,
  })
  .strict();

export const logoutResponseSchema = z
  .object({
    status: z.literal('ok'),
  })
  .strict();

/**
 * Eval token request schema.
 * Extra unknown keys are stripped (ignored). Unknown diet, allergen, or city fails with 400.
 */
export const evalTokenInputSchema = z.object({
  diet: z.enum(DIETS),
  allergens: z.array(z.enum(ALLERGENS)),
  city: z.string().trim().min(1),
  budget: z.number().int().positive().nullable().optional(),
});

export const evalTokenOutputSchema = z
  .object({
    token: z.string().min(1),
  })
  .strict();
