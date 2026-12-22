import { Router } from 'express';
import { createRequireAuth } from '../middleware/auth.js';
import { getRestaurantMenu, searchRestaurants } from '../services/catalogService.js';

export function createCatalogRouter({ db, clock, skipOpenHoursCheck }) {
  const router = Router();
  const requireAuth = createRequireAuth(db, clock);

  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const result = await searchRestaurants(db, req.userId, req.query, {
        now: clock,
        skipOpenHoursCheck,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/menu', requireAuth, async (req, res, next) => {
    try {
      const result = await getRestaurantMenu(db, req.userId, req.params.id, {
        now: clock,
        skipOpenHoursCheck,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
