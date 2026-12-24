import { Router } from 'express';
import { callMcpToolDirect } from '../genie/genieService.js';
import { HttpError } from '../lib/errors.js';
import { createRequireAuth } from '../middleware/auth.js';
import {
  cancelOrder,
  listRecentOrders,
  placeOrder,
  previewOrder,
  trackOrder,
} from '../services/orderService.js';

function isTerminalStatus(status) {
  return status === 'DELIVERED' || status === 'CANCELLED';
}

function writeSse(res, event, data) {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function createOrderRouter({
  db,
  pool,
  clock,
  skipOpenHoursCheck,
  simulatorSpeed,
  mcpUrl,
  statusPollMs,
  retry,
}) {
  const router = Router();
  const requireAuth = createRequireAuth(db, clock);

  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const results = await listRecentOrders(db, req.userId, {
        limit: req.query.limit,
        now: clock,
        simulatorSpeed,
      });
      res.status(200).json({ orders: results });
    } catch (err) {
      next(err);
    }
  });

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

  router.get('/:id/stream', requireAuth, async (req, res, next) => {
    let initial;
    try {
      initial = await trackOrder(db, req.userId, req.params.id, {
        now: clock,
        simulatorSpeed,
      });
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

    let lastStatus = initial.status;
    writeSse(res, 'order', initial);

    if (isTerminalStatus(lastStatus)) {
      res.end();
      return;
    }

    const pollMs =
      statusPollMs ?? Math.max(1000, Math.min(10_000, Math.round(10_000 / Math.max(1, simulatorSpeed))));

    const timer = setInterval(async () => {
      if (res.writableEnded) {
        clearInterval(timer);
        return;
      }
      try {
        const latest = await trackOrder(db, req.userId, req.params.id, {
          now: clock,
          simulatorSpeed,
        });
        if (latest.status !== lastStatus) {
          lastStatus = latest.status;
          writeSse(res, 'order', latest);
        } else {
          res.write(': heartbeat\n\n');
        }
        if (isTerminalStatus(latest.status)) {
          clearInterval(timer);
          res.end();
        }
      } catch {
        clearInterval(timer);
        if (!res.writableEnded) res.end();
      }
    }, pollMs);

    req.on('close', () => {
      clearInterval(timer);
    });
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

  // Cancels the user's order via MCP cancel_order (zero model calls).
  router.post('/:id/cancel-mcp', requireAuth, async (req, res, next) => {
    try {
      if (!mcpUrl) {
        throw new HttpError(500, 'MCP endpoint URL is not configured.', undefined, 'MCP_NOT_CONFIGURED');
      }
      const { isError, data } = await callMcpToolDirect(mcpUrl, req.authToken, 'cancel_order', {
        order_id: req.params.id,
      });
      if (isError) {
        const code = data?.code ?? 'CANCEL_FAILED';
        const statusCode =
          code === 'ORDER_NOT_FOUND' ? 404 : code === 'CANNOT_CANCEL' || code === 'ALREADY_CANCELLED' ? 409 : 400;
        next(new HttpError(statusCode, data?.message ?? 'Unable to cancel order.', undefined, code));
        return;
      }
      res.status(200).json(data);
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
