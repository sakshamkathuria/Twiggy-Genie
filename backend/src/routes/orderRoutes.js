import { Router } from 'express';
import { createRequireAuth } from '../middleware/auth.js';
import {
  cancelOrder,
  placeOrder,
  previewOrder,
  trackOrder,
} from '../services/orderService.js';

export function createOrderRouter({
  db,
  pool,
  clock,
  skipOpenHoursCheck,
  simulatorSpeed,
  retry,
}) {
  const router = Router();
  const requireAuth = createRequireAuth(db, clock);

  router.post('/preview', requireAuth, async (req, res, next) => {
    try {
      const result = await previewOrder(db, req.userId, req.body, {
        now: clock,
        skipOpenHoursCheck,
        pool,
        retry,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/', requireAuth, async (req, res, next) => {
    try {
      const result = await placeOrder(db, req.userId, req.body, {
        now: clock,
        skipOpenHoursCheck,
        simulatorSpeed,
        pool,
        retry,
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', requireAuth, async (req, res, next) => {
    try {
      const result = await trackOrder(db, req.userId, req.params.id, {
        now: clock,
        simulatorSpeed,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/cancel', requireAuth, async (req, res, next) => {
    try {
      const result = await cancelOrder(db, req.userId, req.params.id, {
        now: clock,
        simulatorSpeed,
        pool,
        retry,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
