import { HttpError } from './errors.js';

const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '08000', // connection_exception
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08003', // connection_does_not_exist
  '08004', // sqlserver_rejected_establishment_of_sqlconnection
  '08006', // connection_failure
  '53300', // too_many_connections
]);

const TRANSIENT_MESSAGE_PATTERNS = [
  /connection terminated/i,
  /connection timeout/i,
  /timeout expired/i,
  /client has encountered a connection error/i,
  /server closed the connection unexpectedly/i,
  /socket hang up/i,
];

function checkSingleErrorTransient(err) {
  if (!err || err instanceof HttpError) {
    return false;
  }
  const code = typeof err.code === 'string' ? err.code : '';
  // Never retry Postgres data/constraint/syntax errors (classes 22, 23, 42, etc.)
  if (/^(22|23|42|40|25|28)/.test(code)) {
    return false;
  }
  if (TRANSIENT_CODES.has(code)) {
    return true;
  }
  const msg = typeof err.message === 'string' ? err.message : '';
  return TRANSIENT_MESSAGE_PATTERNS.some((re) => re.test(msg));
}

export function isTransientDbError(err) {
  let current = err;
  let depth = 0;
  while (current && depth < 5) {
    if (checkSingleErrorTransient(current)) {
      return true;
    }
    current = current.cause;
    depth += 1;
  }
  return false;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BACKOFF_MS = [150, 350];

/**
 * Retries a safe/idempotent DB operation on recognised transient connection errors.
 * Exhaustion raises HttpError(503, ..., 'SERVICE_UNAVAILABLE').
 */
export async function withDbRetry(
  operation,
  { maxRetries = DEFAULT_MAX_RETRIES, backoffMs = DEFAULT_BACKOFF_MS, sleep = defaultSleep } = {}
) {
  let attempt = 0;
  while (true) {
    try {
      return await operation(attempt);
    } catch (err) {
      if (!isTransientDbError(err)) {
        throw err;
      }
      if (attempt >= maxRetries) {
        const error = new HttpError(
          503,
          'Database temporarily unavailable. Please try again.',
          undefined,
          'SERVICE_UNAVAILABLE'
        );
        error.cause = err;
        throw error;
      }
      const delay = backoffMs[Math.min(attempt, backoffMs.length - 1)] ?? 150;
      await sleep(delay);
      attempt += 1;
    }
  }
}

/**
 * Retries a whole transaction ONLY when the error is transient AND `COMMIT` has
 * NOT been sent. If `COMMIT` was sent and the outcome is unknown, throws 503
 * immediately without retrying to avoid duplicate writes.
 */
export async function withRetryableTransaction(
  runAttempt,
  { maxRetries = DEFAULT_MAX_RETRIES, backoffMs = DEFAULT_BACKOFF_MS, sleep = defaultSleep } = {}
) {
  let attempt = 0;
  while (true) {
    let commitSent = false;
    const markCommitSent = () => {
      commitSent = true;
    };

    try {
      return await runAttempt(markCommitSent, attempt);
    } catch (err) {
      if (commitSent) {
        const error = new HttpError(
          503,
          'Request outcome is unknown due to a connection error. Please check status before retrying.',
          undefined,
          'COMMIT_OUTCOME_UNKNOWN'
        );
        error.cause = err;
        throw error;
      }
      if (!isTransientDbError(err)) {
        throw err;
      }
      if (attempt >= maxRetries) {
        const error = new HttpError(
          503,
          'Database temporarily unavailable. Please try again.',
          undefined,
          'SERVICE_UNAVAILABLE'
        );
        error.cause = err;
        throw error;
      }
      const delay = backoffMs[Math.min(attempt, backoffMs.length - 1)] ?? 150;
      await sleep(delay);
      attempt += 1;
    }
  }
}
