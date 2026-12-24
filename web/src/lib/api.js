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
    if (code === 'GEMINI_DAILY_LIMIT') {
      return new ApiError(
        serverMessage || 'Daily Gemini quota limit reached. Please try again after the daily reset.',
        { status, code, kind: 'daily_quota' }
      );
    }
    if (code === 'USER_DAILY_LIMIT') {
      return new ApiError(
        serverMessage || 'You have reached your daily limit of Genie messages.',
        { status, code, kind: 'user_limit' }
      );
    }
    if (code === 'GEMINI_BUSY' || code === 'GEMINI_RATE_LIMITED') {
      return new ApiError(
        serverMessage || 'Genie is busy right now. Please wait a moment and try again.',
        { status, code, kind: 'busy' }
      );
    }
    return new ApiError('Too many attempts. Please wait a bit before trying again.', {
      status,
      code,
      kind: 'rate_limited',
    });
  }

  if (status === 409 && code === 'CONVERSATION_BUSY') {
    return new ApiError(
      serverMessage || 'A response is already in progress. Please wait for it to finish.',
      { status, code, kind: 'conversation_busy' }
    );
  }

  if (status === 409 && (code === 'CANNOT_CANCEL' || code === 'ALREADY_CANCELLED')) {
    return new ApiError(
      serverMessage || 'This order can no longer be cancelled.',
      { status, code, kind: 'cannot_cancel' }
    );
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

export function apiGetCart(token, options = {}) {
  return requestJson('/api/cart', {
    ...options,
    method: 'GET',
    token,
    context: 'cart',
  });
}

export function apiUpdateCartItem(token, dishId, quantity, options = {}) {
  return requestJson(`/api/cart/items/${encodeURIComponent(dishId)}`, {
    ...options,
    method: 'PUT',
    body: { quantity },
    token,
    context: 'cart',
  });
}

export function apiRemoveCartItem(token, dishId, options = {}) {
  return requestJson(`/api/cart/items/${encodeURIComponent(dishId)}`, {
    ...options,
    method: 'DELETE',
    token,
    context: 'cart',
  });
}

export function apiListOrders(token, options = {}) {
  return requestJson('/api/orders', {
    ...options,
    method: 'GET',
    token,
    context: 'orders',
  });
}

export function apiCancelOrderViaMcp(token, orderId, options = {}) {
  return requestJson(`/api/orders/${encodeURIComponent(orderId)}/cancel-mcp`, {
    ...options,
    method: 'POST',
    token,
    context: 'orders',
  });
}

export function parseSseFrame(rawBlock) {
  if (!rawBlock) return null;
  let event = 'message';
  const dataLines = [];
  for (const line of rawBlock.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      event = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  const rawData = dataLines.join('\n');
  try {
    return { event, data: JSON.parse(rawData) };
  } catch {
    return { event, data: rawData };
  }
}

async function consumeSseStream(response, onEvent) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    for (const block of text.split(/\r?\n\r?\n/)) {
      const parsed = parseSseFrame(block);
      if (parsed && onEvent) onEvent(parsed);
    }
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sepMatch = /\r?\n\r?\n/.exec(buffer);
      while (sepMatch) {
        const block = buffer.slice(0, sepMatch.index);
        buffer = buffer.slice(sepMatch.index + sepMatch[0].length);
        const parsed = parseSseFrame(block);
        if (parsed && onEvent) onEvent(parsed);
        sepMatch = /\r?\n\r?\n/.exec(buffer);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      const parsed = parseSseFrame(buffer);
      if (parsed && onEvent) onEvent(parsed);
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Sends one chat turn over POST /api/chat and streams SSE events.
 * Uses fetch so the bearer token stays in the Authorization header (never in URLs).
 * Never retries automatically.
 */
export async function streamChat(
  token,
  { message, conversation_id, approval_id },
  {
    onEvent,
    onSlow,
    onUnauthorized,
    signal,
    timeoutMs = REQUEST_TIMEOUT_MS,
    slowDelayMs = SLOW_SERVER_DELAY_MS,
  } = {}
) {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let slowCleared = false;
  const clearSlow = () => {
    if (slowCleared) return;
    slowCleared = true;
    if (slowId) clearTimeout(slowId);
    if (onSlow) onSlow(false);
  };

  const slowId = onSlow
    ? setTimeout(() => {
        onSlow(true);
      }, slowDelayMs)
    : null;

  const body = { message };
  if (conversation_id) body.conversation_id = conversation_id;
  if (approval_id) body.approval_id = approval_id;

  try {
    const res = await fetch(`${API_URL}/api/chat`, {
      method: 'POST',
      headers: {
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    clearSlow();

    if (!res.ok) {
      const text = await res.text();
      let parsed = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }
      const apiErr = normalizeApiError(res.status, parsed, 'chat');
      if (res.status === 401 && onUnauthorized) onUnauthorized();
      throw apiErr;
    }

    await consumeSseStream(res, onEvent);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (signal?.aborted) {
      throw new ApiError('Stream cancelled.', { status: 0, kind: 'aborted' });
    }
    if (timedOut || err?.name === 'AbortError') {
      throw new ApiError('The response timed out. Refreshing your cart and orders.', {
        status: 0,
        kind: 'timeout',
      });
    }
    throw new ApiError('Connection lost while talking to Genie. Refreshing your cart and orders.', {
      status: 0,
      kind: 'network',
    });
  } finally {
    clearTimeout(timeoutId);
    clearSlow();
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Streams live order status updates from GET /api/orders/:id/stream using fetch
 * so the bearer token stays in Authorization headers.
 */
export async function streamOrderStatus(
  token,
  orderId,
  { onOrder, onUnauthorized, signal } = {}
) {
  const res = await fetch(`${API_URL}/api/orders/${encodeURIComponent(orderId)}/stream`, {
    method: 'GET',
    headers: {
      Accept: 'text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    signal,
  });

  if (!res.ok) {
    const text = await res.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    const apiErr = normalizeApiError(res.status, parsed, 'orders');
    if (res.status === 401 && onUnauthorized) onUnauthorized();
    throw apiErr;
  }

  let terminalReached = false;
  await consumeSseStream(res, (frame) => {
    if (frame.event === 'order' && frame.data && typeof frame.data === 'object') {
      if (onOrder) onOrder(frame.data);
      if (frame.data.status === 'DELIVERED' || frame.data.status === 'CANCELLED') {
        terminalReached = true;
      }
    }
  });
  return { terminalReached };
}
