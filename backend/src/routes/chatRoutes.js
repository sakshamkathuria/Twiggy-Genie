import { Router } from 'express';
import { z } from 'zod';
import { runGenieTurn } from '../genie/genieService.js';
import { parseUsualRequest } from '../genie/usual.js';
import { HttpError } from '../lib/errors.js';
import { createRequireAuth } from '../middleware/auth.js';
import { listOrdersForUser } from '../services/orderService.js';
import { getProfile } from '../services/profileService.js';

const chatInputSchema = z.object({
  message: z.string().trim().min(1),
  conversation_id: z.string().trim().min(1).optional(),
  approval_id: z.string().trim().min(1).optional(),
});

function writeSse(res, event, data) {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function createChatRouter({
  db,
  clock,
  conversationStore,
  quotaLimiter,
  mcpUrl,
  modelName,
  apiKey,
  llmFactory,
  sleep,
}) {
  const router = Router();
  const requireAuth = createRequireAuth(db, clock);

  router.post('/', requireAuth, async (req, res, next) => {
    const parsed = chatInputSchema.safeParse(req.body);
    if (!parsed.success) {
      next(new HttpError(400, 'Invalid chat request.', parsed.error.issues, 'INVALID_INPUT'));
      return;
    }

    const { message, conversation_id: conversationId, approval_id: approvalId } = parsed.data;

    // Pre-check ownership, busy status, and profile before opening the SSE stream.
    let userProfile = null;
    try {
      const { conversation } = conversationStore.getOrCreate(req.userId, conversationId);
      if (conversation.inFlight) {
        next(
          new HttpError(
            409,
            'A turn is already running in this conversation.',
            undefined,
            'CONVERSATION_BUSY'
          )
        );
        return;
      }

      const isUsualTurn = Boolean(parseUsualRequest(message));
      if (!conversation.pendingApproval && !approvalId && !isUsualTurn && !llmFactory && !apiKey) {
        next(
          new HttpError(
            503,
            'Genie is not configured (missing GOOGLE_GENAI_API_KEY).',
            undefined,
            'GEMINI_NOT_CONFIGURED'
          )
        );
        return;
      }

      userProfile = await getProfile(db, req.userId);
    } catch (err) {
      next(err);
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': heartbeat\n\n');
      }
    }, 15_000);

    try {
      await runGenieTurn({
        userId: req.userId,
        userProfile,
        bearerToken: req.authToken,
        message,
        conversationId,
        approvalId,
        conversationStore,
        quotaLimiter,
        mcpUrl,
        modelName,
        apiKey,
        llmFactory,
        clock,
        sleep,
        loadPastOrders: (uid) => listOrdersForUser(db, uid, { limit: 100, now: clock }),
        emit: (event, data) => writeSse(res, event, data),
      });
    } finally {
      clearInterval(heartbeat);
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return router;
}
