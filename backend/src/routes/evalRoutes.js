import { Router } from 'express';
import { createRateLimiter } from '../lib/rateLimit.js';
import { createEvalToken } from '../services/authService.js';

const EVAL_RATE_LIMIT_MAX = 300;
const EVAL_RATE_LIMIT_WINDOW_MS = 60 * 1000;

export function createEvalRouter({ db, pool, clock, evalTokenTtlDays, transactionRunner, retry }) {
  const router = Router();
  const limiter = createRateLimiter({
    max: EVAL_RATE_LIMIT_MAX,
    windowMs: EVAL_RATE_LIMIT_WINDOW_MS,
    now: clock,
  });

  router.post('/token', async (req, res, next) => {
    const rateResult = limiter.consume(req.ip || 'unknown');
    res.set('RateLimit-Remaining', String(rateResult.remaining));
    if (!rateResult.allowed) {
      res.status(429).json({ error: 'Rate limit exceeded (300 requests/minute)' });
      return;
    }

    try {
      const result = await createEvalToken(db, req.body, {
        now: clock,
        evalTokenTtlDays,
        pool,
        transactionRunner,
        retry,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
