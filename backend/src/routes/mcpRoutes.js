import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Router } from 'express';
import { extractBearerToken } from '../middleware/auth.js';
import { logServerError } from '../lib/logger.js';
import { isTransientDbError } from '../lib/retry.js';
import { createMcpServer } from '../mcp/mcpServer.js';
import { resolveUserByToken } from '../services/authService.js';

function normalizeOrigin(value) {
  return String(value).trim().replace(/\/+$/, '');
}

export function createMcpRouter({
  db,
  pool,
  clock,
  webOrigin,
  skipOpenHoursCheck,
  simulatorSpeed,
  retry,
}) {
  const router = Router();
  const allowedOrigin = normalizeOrigin(webOrigin);

  // Origin check: absent Origin is allowed (CLI/remote MCP clients); disallowed Origin is rejected.
  router.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin && normalizeOrigin(origin) !== allowedOrigin) {
      res.status(403).json({
        error: 'Origin not allowed.',
        code: 'ORIGIN_NOT_ALLOWED',
      });
      return;
    }
    next();
  });

  // Authenticate via the shared resolveUserByToken before any MCP handling.
  router.use(async (req, res, next) => {
    try {
      const token = extractBearerToken(req.get('authorization'));
      if (!token) {
        res.set('WWW-Authenticate', 'Bearer');
        res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
        return;
      }

      const session = await resolveUserByToken(db, token, { now: clock, retry });
      if (!session) {
        res.set('WWW-Authenticate', 'Bearer');
        res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
        return;
      }

      req.userId = session.userId;
      req.tokenKind = session.kind;
      next();
    } catch (err) {
      next(err);
    }
  });

  // Stateless Streamable HTTP: no SSE standalone streams or session deletion.
  router.get('/', (_req, res) => {
    res.set('Allow', 'POST');
    res.status(405).json({
      error: 'Method Not Allowed. Stateless MCP endpoint supports POST only.',
      code: 'METHOD_NOT_ALLOWED',
    });
  });

  router.delete('/', (_req, res) => {
    res.set('Allow', 'POST');
    res.status(405).json({
      error: 'Method Not Allowed. Stateless MCP endpoint supports POST only.',
      code: 'METHOD_NOT_ALLOWED',
    });
  });

  router.post('/', async (req, res) => {
    const server = createMcpServer({
      db,
      pool,
      userId: req.userId,
      clock,
      skipOpenHoursCheck,
      simulatorSpeed,
      retry,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on('close', () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      logServerError('mcp transport error', err);
      if (!res.headersSent) {
        if (isTransientDbError(err) || err?.code === 'SERVICE_UNAVAILABLE') {
          res.status(503).json({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'SERVICE_UNAVAILABLE: Database temporarily unavailable.' },
            id: null,
          });
          return;
        }
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  });

  return router;
}
