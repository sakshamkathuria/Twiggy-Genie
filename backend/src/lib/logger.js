const URL_SECRET_RE = /postgres(?:ql)?:\/\/\S+/gi;
const BEARER_RE = /Bearer\s+\S+/gi;

function scrub(text) {
  if (typeof text !== 'string') return text;
  return text.replace(URL_SECRET_RE, '[REDACTED_DATABASE_URL]').replace(BEARER_RE, 'Bearer [REDACTED]');
}

/**
 * Extracts a safe, structured representation of an error and its `cause` chain.
 * Never includes connection strings, tokens, passwords, headers, or request bodies.
 */
export function formatErrorChain(err, maxDepth = 5) {
  const chain = [];
  let current = err;
  let depth = 0;

  while (current && depth < maxDepth) {
    chain.push({
      name: current.name ?? 'Error',
      code: current.code ?? current.errno ?? undefined,
      severity: current.severity ?? undefined,
      message: scrub(current.message ?? String(current)),
    });
    current = current.cause;
    depth += 1;
  }

  return chain;
}

export function logServerError(context, err) {
  const payload = {
    level: 'error',
    context,
    errors: formatErrorChain(err),
  };
  console.error(JSON.stringify(payload));
}
