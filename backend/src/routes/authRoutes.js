import { Router } from 'express';
import { createRateLimiter } from '../lib/rateLimit.js';
import { createRequireAuth } from '../middleware/auth.js';
import { login, logout, signup } from '../services/authService.js';

const LOGIN_MAX_FAILURES = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

export function createAuthRouter({ db, pool, clock, transactionRunner, retry }) {
  const router = Router();
  const requireAuth = createRequireAuth(db, clock);
  const failedLoginLimiter = createRateLimiter({
    max: LOGIN_MAX_FAILURES,
    windowMs: LOGIN_WINDOW_MS,
    now: clock,
  });

  router.post('/signup', async (req, res, next) => {
    try {
      const result = await signup(db, req.body, { now: clock, pool, transactionRunner, retry });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/login', async (req, res, next) => {
    const emailPart =
      typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const key = `${req.ip}:${emailPart}`;

    if (failedLoginLimiter.isBlocked(key)) {
      res.status(429).json({ error: 'Too many failed login attempts. Try again later.' });
      return;
    }

    try {
      const result = await login(db, req.body, { now: clock });
      failedLoginLimiter.reset(key);
      res.status(200).json(result);
    } catch (err) {
      if (err?.statusCode === 401) {
        failedLoginLimiter.recordFailure(key);
      }
      next(err);
    }
  });

  router.post('/logout', requireAuth, async (req, res, next) => {
    try {
      const result = await logout(db, req.authToken, { now: clock });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
