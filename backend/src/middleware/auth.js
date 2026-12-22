import { resolveUserByToken } from '../services/authService.js';

export function extractBearerToken(authHeader) {
  if (typeof authHeader !== 'string') {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  return match ? match[1] : null;
}

export function createRequireAuth(db, clock = () => new Date()) {
  return async function requireAuth(req, res, next) {
    try {
      const token = extractBearerToken(req.get('authorization'));
      if (!token) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const session = await resolveUserByToken(db, token, { now: clock });
      if (!session) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      req.userId = session.userId;
      req.tokenKind = session.kind;
      req.authToken = token;
      next();
    } catch (err) {
      next(err);
    }
  };
}
