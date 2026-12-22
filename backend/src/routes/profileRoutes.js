import { Router } from 'express';
import { createRequireAuth } from '../middleware/auth.js';
import { getProfile, updateProfile } from '../services/profileService.js';

export function createProfileRouter({ db, clock }) {
  const router = Router();
  const requireAuth = createRequireAuth(db, clock);

  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const profile = await getProfile(db, req.userId);
      res.status(200).json(profile);
    } catch (err) {
      next(err);
    }
  });

  router.put('/', requireAuth, async (req, res, next) => {
    try {
      const profile = await updateProfile(db, req.userId, req.body, { now: clock });
      res.status(200).json(profile);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
