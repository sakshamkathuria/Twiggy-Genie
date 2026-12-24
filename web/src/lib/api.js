const RAW_API_URL = import.meta.env.VITE_API_URL || 'http://localhost:3001';
export const API_URL = RAW_API_URL.replace(/\/+$/, '');

export const REQUEST_TIMEOUT_MS = 120_000;
export const SLOW_SERVER_DELAY_MS = 3_000;

export class ApiError extends Error {
  constructor(message, { status = 0, code = null, kind = 'unknown', fieldErrors = {} } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.kind = kind;
    this.fieldErrors = fieldErrors;
  }
}

function mapFieldErrors(details) {
  const fieldErrors = {};
  if (!Array.isArray(details)) return fieldErrors;
  for (const issue of details) {
    const path = Array.isArray(issue?.path) ? issue.path : [];
    const key = path[path.length - 1];
    if (key === 'lat' || key === 'lng') {
      fieldErrors.location = issue.message || 'Invalid location coordinates.';
    } else if (typeof key === 'string' && !fieldErrors[key]) {
      fieldErrors[key] = issue.message || 'Invalid value.';
    }
  }
  return fieldErrors;
}

export function normalizeApiError(status, body, context = 'generic') {
  const serverMessage = typeof body?.error === 'string' ? body.error : '';
  const code = typeof body?.code === 'string' ? body.code : null;
  const fieldErrors = mapFieldErrors(body?.details);

  if (status === 401) {
    if (context === 'login') {
      return new ApiError('Wrong email or password. Please check and try again.', {
        status,
        code,
        kind: 'wrong_credentials',
      });
    }
    return new ApiError('Your session has expired. Please log in again.', {
      status,
      code,
      kind: 'unauthorized',
    });
  }

  if (status === 409 && context === 'signup') {
    return new ApiError('An account with this email already exists. Try logging in instead.', {
      status,
      code,
      kind: 'duplicate_email',
      fieldErrors: { email: 'This email is already registered.' },
    });
  }

  if (status === 429) {
    return new ApiError('Too many attempts. Please wait a bit before trying again.', {
      status,
      code,
      kind: 'rate_limited',
    });
  }

  if (status === 503) {
    if (context === 'signup') {
      return new ApiError(
        'The server had a temporary issue and we cannot confirm if your account was created. Please try logging in first.',
        { status, code, kind: 'signup_unknown' }
      );
    }
    return new ApiError(
      'The service is temporarily unavailable (503). Please try again in a moment.',
      { status, code, kind: 'service_unavailable' }
    );
  }

  if (status === 400 && /km from .* centre/i.test(serverMessage)) {
    return new ApiError(
      serverMessage || 'Selected coordinates are too far from the chosen city (max 50 km).',
      {
        status,
        code,
        kind: 'location_too_far',
        fieldErrors: { location: serverMessage },
      }
    );
  }

  if (status === 400) {
    return new ApiError(serverMessage || 'Please review the highlighted fields and try again.', {
      status,
      code,
      kind: 'validation',
      fieldErrors,
    });
  }

  return new ApiError(serverMessage || `Request failed (HTTP ${status}).`, {
    status,
    code,
    kind: 'server',
    fieldErrors,
  });
}

async function requestJson(
  path,
  {
    method = 'GET',
    body,
    token,
    context = 'generic',
    onSlow,
    onUnauthorized,
    timeoutMs = REQUEST_TIMEOUT_MS,
    slowDelayMs = SLOW_SERVER_DELAY_MS,
  } = {}
) {
  const controller = new AbortController();
  let timedOut = false;

  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const slowId = onSlow
    ? setTimeout(() => {
        onSlow(true);
      }, slowDelayMs)
    : null;

  const headers = { Accept: 'application/json' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  try {
    const res = await fetch(`${API_URL}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    const text = await res.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      const apiErr = normalizeApiError(res.status, parsed, context);
      if (res.status === 401 && context !== 'login' && onUnauthorized) {
        onUnauthorized();
      }
      throw apiErr;
    }

    return parsed;
  } catch (err) {
    if (err instanceof ApiError) {
      throw err;
    }

    if (timedOut || err?.name === 'AbortError') {
      if (context === 'signup') {
        throw new ApiError(
          'Signup timed out and we cannot confirm whether your account was created. Please try logging in first.',
          { status: 0, kind: 'signup_unknown' }
        );
      }
      throw new ApiError('The request timed out after 120 seconds. Please try again.', {
        status: 0,
        kind: 'timeout',
      });
    }

    if (context === 'signup') {
      throw new ApiError(
        'Network error during signup. We cannot confirm whether your account was created — please try logging in first.',
        { status: 0, kind: 'signup_unknown' }
      );
    }
    throw new ApiError('Unable to reach the server. Check your internet connection and try again.', {
      status: 0,
      kind: 'network',
    });
  } finally {
    clearTimeout(timeoutId);
    if (slowId) clearTimeout(slowId);
    if (onSlow) onSlow(false);
  }
}

export function checkHealth(options = {}) {
  return requestJson('/health', { ...options, context: 'health' });
}

// Signup is NEVER retried automatically.
export function apiSignup(payload, options = {}) {
  return requestJson('/api/auth/signup', {
    ...options,
    method: 'POST',
    body: payload,
    context: 'signup',
  });
}

export function apiLogin(payload, options = {}) {
  return requestJson('/api/auth/login', {
    ...options,
    method: 'POST',
    body: payload,
    context: 'login',
  });
}

export function apiLogout(token, options = {}) {
  return requestJson('/api/auth/logout', {
    ...options,
    method: 'POST',
    token,
    context: 'logout',
  });
}

export function apiGetProfile(token, options = {}) {
  return requestJson('/api/profile', {
    ...options,
    method: 'GET',
    token,
    context: 'profile',
  });
}

export function apiUpdateProfile(token, payload, options = {}) {
  return requestJson('/api/profile', {
    ...options,
    method: 'PUT',
    body: payload,
    token,
    context: 'profile',
  });
}
