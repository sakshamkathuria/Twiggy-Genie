import { and, eq, gt, isNull } from 'drizzle-orm';
import { authTokens, profiles, users } from '../db/schema.js';
import { runSafeTransaction } from '../db/tx.js';
import {
  generateOpaqueToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from '../lib/crypto.js';
import { HttpError } from '../lib/errors.js';
import { withDbRetry } from '../lib/retry.js';
import {
  authResponseSchema,
  evalTokenInputSchema,
  evalTokenOutputSchema,
  loginInputSchema,
  logoutResponseSchema,
  signupInputSchema,
} from '../schemas/auth.js';
import {
  assertCoordsWithinCity,
  formatProfileRow,
  resolveCanonicalCity,
} from './profileService.js';

const SESSION_TTL_DAYS = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function isUniqueViolation(err) {
  return err?.code === '23505' || err?.cause?.code === '23505';
}

export async function resolveUserByToken(db, rawToken, { now = () => new Date(), retry } = {}) {
  if (typeof rawToken !== 'string' || rawToken.trim() === '') {
    return null;
  }
  const tokenHash = hashToken(rawToken.trim());
  const currentTime = now();

  const rows = await withDbRetry(
    () =>
      db
        .select({
          user_id: authTokens.user_id,
          kind: authTokens.kind,
          expires_at: authTokens.expires_at,
        })
        .from(authTokens)
        .where(
          and(
            eq(authTokens.token_hash, tokenHash),
            isNull(authTokens.revoked_at),
            gt(authTokens.expires_at, currentTime)
          )
        ),
    retry
  );

  if (rows.length === 0) {
    return null;
  }
  return {
    userId: rows[0].user_id,
    kind: rows[0].kind,
    expiresAt: rows[0].expires_at,
  };
}

export async function signup(db, rawInput, { now = () => new Date(), pool, transactionRunner, retry } = {}) {
  const parsed = signupInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid signup input', parsed.error.issues);
  }

  const { email, password, profile } = parsed.data;
  const cityRow = await withDbRetry(() => resolveCanonicalCity(db, profile.address.city), retry);
  const lat = profile.address.lat ?? null;
  const lng = profile.address.lng ?? null;
  assertCoordsWithinCity(cityRow, lat, lng);

  const passwordHash = await hashPassword(password);
  const rawToken = generateOpaqueToken();
  const tokenHash = hashToken(rawToken);
  const issuedAt = now();
  const expiresAt = new Date(issuedAt.getTime() + SESSION_TTL_DAYS * MS_PER_DAY);
  const uniqueAllergens = [...new Set(profile.allergens)];

  let createdProfile;
  try {
    createdProfile = await runSafeTransaction(
      db,
      async (tx) => {
        const [user] = await tx
          .insert(users)
          .values({
            email,
            password_hash: passwordHash,
            created_at: issuedAt,
          })
          .returning({ id: users.id });

        const [profileRow] = await tx
          .insert(profiles)
          .values({
            user_id: user.id,
            diet: profile.diet,
            allergens: uniqueAllergens,
            default_budget: profile.budget ?? null,
            address_street: profile.address.street,
            address_area: profile.address.area,
            address_city: cityRow.name,
            address_pincode: profile.address.pincode,
            address_lat: lat,
            address_lng: lng,
            updated_at: issuedAt,
          })
          .returning();

        await tx.insert(authTokens).values({
          user_id: user.id,
          token_hash: tokenHash,
          kind: 'session',
          expires_at: expiresAt,
          created_at: issuedAt,
        });

        return profileRow;
      },
      { pool, transactionRunner, ...retry }
    );
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new HttpError(409, 'Email is already registered');
    }
    throw err;
  }

  return authResponseSchema.parse({
    token: rawToken,
    expires_at: expiresAt.toISOString(),
    profile: formatProfileRow(createdProfile),
  });
}

export async function login(db, rawInput, { now = () => new Date() } = {}) {
  const parsed = loginInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid login input', parsed.error.issues);
  }

  const { email, password } = parsed.data;
  const userRows = await db
    .select({
      id: users.id,
      password_hash: users.password_hash,
    })
    .from(users)
    .where(eq(users.email, email));

  if (userRows.length === 0 || !userRows[0].password_hash) {
    throw new HttpError(401, 'Invalid email or password');
  }

  const valid = await verifyPassword(password, userRows[0].password_hash);
  if (!valid) {
    throw new HttpError(401, 'Invalid email or password');
  }

  const rawToken = generateOpaqueToken();
  const tokenHash = hashToken(rawToken);
  const issuedAt = now();
  const expiresAt = new Date(issuedAt.getTime() + SESSION_TTL_DAYS * MS_PER_DAY);

  await db.insert(authTokens).values({
    user_id: userRows[0].id,
    token_hash: tokenHash,
    kind: 'session',
    expires_at: expiresAt,
    created_at: issuedAt,
  });

  const profileRows = await db
    .select()
    .from(profiles)
    .where(eq(profiles.user_id, userRows[0].id));

  if (profileRows.length === 0) {
    throw new HttpError(500, 'User profile missing');
  }

  return authResponseSchema.parse({
    token: rawToken,
    expires_at: expiresAt.toISOString(),
    profile: formatProfileRow(profileRows[0]),
  });
}

export async function logout(db, rawToken, { now = () => new Date() } = {}) {
  if (typeof rawToken !== 'string' || rawToken.trim() === '') {
    throw new HttpError(401, 'Unauthorized');
  }
  const tokenHash = hashToken(rawToken.trim());
  await db
    .update(authTokens)
    .set({ revoked_at: now() })
    .where(and(eq(authTokens.token_hash, tokenHash), isNull(authTokens.revoked_at)));

  return logoutResponseSchema.parse({ status: 'ok' });
}

export async function createEvalToken(
  db,
  rawInput,
  { now = () => new Date(), evalTokenTtlDays = 90, pool, transactionRunner, retry } = {}
) {
  const parsed = evalTokenInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid eval token request', parsed.error.issues);
  }

  const { diet, allergens, city, budget } = parsed.data;
  const cityRow = await withDbRetry(() => resolveCanonicalCity(db, city), retry);
  const uniqueAllergens = [...new Set(allergens)];
  const rawToken = generateOpaqueToken();
  const tokenHash = hashToken(rawToken);
  const issuedAt = now();
  const expiresAt = new Date(issuedAt.getTime() + evalTokenTtlDays * MS_PER_DAY);

  await runSafeTransaction(
    db,
    async (tx) => {
      const [user] = await tx
        .insert(users)
        .values({
          email: null,
          password_hash: null,
          created_at: issuedAt,
        })
        .returning({ id: users.id });

      await tx.insert(profiles).values({
        user_id: user.id,
        diet,
        allergens: uniqueAllergens,
        default_budget: budget ?? null,
        address_street: `${cityRow.name} City Centre`,
        address_area: 'City Centre',
        address_city: cityRow.name,
        address_pincode: '000000',
        address_lat: cityRow.lat,
        address_lng: cityRow.lng,
        updated_at: issuedAt,
      });

      await tx.insert(authTokens).values({
        user_id: user.id,
        token_hash: tokenHash,
        kind: 'eval',
        expires_at: expiresAt,
        created_at: issuedAt,
      });
    },
    { pool, transactionRunner, ...retry }
  );

  return evalTokenOutputSchema.parse({ token: rawToken });
}
