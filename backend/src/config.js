import { z } from 'zod';

const optionalNonEmpty = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().min(1).optional()
);

const envSchema = z.object({
  PORT: z.preprocess(
    (value) => (value === undefined || value === '' ? 3001 : Number(value)),
    z.number().int().min(1).max(65535)
  ),
  DATABASE_URL: optionalNonEmpty,
  GOOGLE_GENAI_API_KEY: optionalNonEmpty,
  GEMINI_MODEL: z.preprocess(
    (value) => (value === undefined || value === '' ? 'gemini-3.5-flash-lite' : value),
    z.string().min(1)
  ),
  SESSION_SECRET: optionalNonEmpty,
  WEB_ORIGIN: z.preprocess(
    (value) => (value === undefined || value === '' ? 'http://localhost:5173' : value),
    z.url()
  ),
  SKIP_OPEN_HOURS_CHECK: z
    .string()
    .optional()
    .transform((value) => value === 'true'),
  EVAL_TOKEN_TTL_DAYS: z.preprocess(
    (value) => (value === undefined || value === '' ? 90 : Number(value)),
    z.number().int().min(1)
  ),
  SIMULATOR_SPEED: z.preprocess(
    (value) => (value === undefined || value === '' ? 1 : Number(value)),
    z.number().finite().positive()
  ),
  MCP_URL: optionalNonEmpty,
  GEMINI_RPM: z.preprocess(
    (value) => (value === undefined || value === '' ? 12 : Number(value)),
    z.number().int().min(1)
  ),
  GEMINI_DAILY_LIMIT: z.preprocess(
    (value) => (value === undefined || value === '' ? 450 : Number(value)),
    z.number().int().min(1)
  ),
  GENIE_USER_DAILY_MESSAGES: z.preprocess(
    (value) => (value === undefined || value === '' ? 30 : Number(value)),
    z.number().int().min(1)
  ),
});

export function loadConfig(env = process.env) {
  return envSchema.parse(env);
}

/**
 * Returns a validated DATABASE_URL for database scripts and DB connections.
 * Never includes the connection string value in thrown error messages.
 */
export function requireDatabaseUrl(env = process.env) {
  const value = env.DATABASE_URL;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(
      'DATABASE_URL is required for database operations. Set it in the project root .env file or environment.'
    );
  }
  return value.trim();
}
