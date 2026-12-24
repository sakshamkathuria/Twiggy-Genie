const TOKEN_KEY = 'twiggy_genie_session_token';
let memoryFallback = null;

export function getStoredToken() {
  try {
    return window.localStorage.getItem(TOKEN_KEY) || memoryFallback;
  } catch {
    return memoryFallback;
  }
}

export function setStoredToken(token) {
  memoryFallback = token || null;
  try {
    if (token) {
      window.localStorage.setItem(TOKEN_KEY, token);
    } else {
      window.localStorage.removeItem(TOKEN_KEY);
    }
  } catch {
    // Ignore storage errors (e.g. private browsing restrictions or quota exceeded).
  }
}

export function clearStoredToken() {
  memoryFallback = null;
  try {
    window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Ignore storage errors.
  }
}
