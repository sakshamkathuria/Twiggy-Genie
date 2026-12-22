import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const ROOT_ENV_PATH = resolve(PROJECT_ROOT, '.env');

/**
 * Loads environment variables from a `.env` file located at the project root
 * (resolved from this module's path, not process.cwd()). Existing environment
 * variables always take precedence over values in `.env`.
 */
export function loadRootEnv(options = {}) {
  const envPath = options.path ?? ROOT_ENV_PATH;
  const result = dotenv.config({
    path: envPath,
    override: false,
    quiet: true,
    processEnv: options.processEnv ?? process.env,
  });
  return { path: envPath, error: result.error, parsed: result.parsed ?? {} };
}
