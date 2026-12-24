import { Router } from 'express';
import { createRequireAuth } from '../middleware/auth.js';
import {
  addToCart,
  removeFromCart,
  updateCartItem,
  viewCart,
} from '../services/cartService.js';

export function createCartRouter({ db, pool, clock, skipOpenHoursCheck, retry, conversationStore }) {
  const router = Router();
  const requireAuth = createRequireAuth(db, clock);

  function invalidateApprovals(userId) {
    if (conversationStore?.clearPendingApprovalsForUser) {
      conversationStore.clearPendingApprovalsForUser(userId);
    }
  }

  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const result = await viewCart(db, req.userId, { now: clock, skipOpenHoursCheck });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/items', requireAuth, async (req, res, next) => {
    try {
      const result = await addToCart(db, req.userId, req.body, {
        now: clock,
        skipOpenHoursCheck,
        pool,
        retry,
      });
      invalidateApprovals(req.userId);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.put('/items/:dishId', requireAuth, async (req, res, next) => {
    try {
      const result = await updateCartItem(db, req.userId, req.params.dishId, req.body, {
        now: clock,
        skipOpenHoursCheck,
        pool,
        retry,
      });
      invalidateApprovals(req.userId);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/items/:dishId', requireAuth, async (req, res, next) => {
    try {
      const result = await removeFromCart(db, req.userId, req.params.dishId, {
        now: clock,
        skipOpenHoursCheck,
        pool,
        retry,
      });
      invalidateApprovals(req.userId);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
