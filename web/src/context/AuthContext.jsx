import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { apiLogout, checkHealth } from '../lib/api.js';
import { clearStoredToken, getStoredToken, setStoredToken } from '../lib/storage.js';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [token, setToken] = useState(() => getStoredToken());
  const [waking, setWaking] = useState(false);
  const navigate = useNavigate();

  // Wake the backend on initial app load (Render free tier cold start).
  useEffect(() => {
    let active = true;
    checkHealth({
      onSlow: (isSlow) => {
        if (active) setWaking(isSlow);
      },
    }).catch(() => {
      // Ignore wake errors on initial mount; real user actions will report them.
    });
    return () => {
      active = false;
    };
  }, []);

  const signInWithToken = useCallback((newToken) => {
    setStoredToken(newToken);
    setToken(newToken);
  }, []);

  const handleUnauthorized = useCallback(() => {
    clearStoredToken();
    setToken(null);
    navigate('/login', { replace: true });
  }, [navigate]);

  const logout = useCallback(async () => {
    const current = getStoredToken();
    try {
      if (current) {
        await apiLogout(current, { onSlow: setWaking });
      }
    } catch {
      // Always clear local session even if the logout request fails.
    } finally {
      clearStoredToken();
      setToken(null);
      navigate('/login', { replace: true });
    }
  }, [navigate]);

  return (
    <AuthContext.Provider
      value={{
        token,
        isAuthenticated: Boolean(token),
        waking,
        setWaking,
        signInWithToken,
        handleUnauthorized,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
