import express from 'express';
import cors from 'cors';
import { HttpError } from './lib/errors.js';
import { logServerError } from './lib/logger.js';
import { isTransientDbError } from './lib/retry.js';
import { createAuthRouter } from './routes/authRoutes.js';
import { createCartRouter } from './routes/cartRoutes.js';
import { createCatalogRouter } from './routes/catalogRoutes.js';
import { createChatRouter } from './routes/chatRoutes.js';
import { createEvalRouter } from './routes/evalRoutes.js';
import { createMcpRouter } from './routes/mcpRoutes.js';
import { createOrderRouter } from './routes/orderRoutes.js';
import { createProfileRouter } from './routes/profileRoutes.js';
import { createConversationStore } from './genie/conversationStore.js';
import { createGeminiQuotaLimiter } from './genie/quota.js';

export function createApp(config, deps = {}) {
  const app = express();
  const clock = deps.clock ?? (() => new Date());
  const skipOpenHoursCheck = deps.skipOpenHoursCheck ?? config.SKIP_OPEN_HOURS_CHECK;
  const simulatorSpeed = deps.simulatorSpeed ?? config.SIMULATOR_SPEED ?? 1;

  // Render runs a single reverse proxy hop in front of Express.
  app.set('trust proxy', 1);

  app.use(
    cors({
      origin(origin, callback) {
        callback(null, Boolean(origin && origin === config.WEB_ORIGIN));
      },
    })
  );

  app.use(express.json({ limit: '100kb' }));

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  if (deps.db) {
    app.use(
      '/api/auth',
      createAuthRouter({
        db: deps.db,
        pool: deps.pool,
        clock,
        transactionRunner: deps.transactionRunner,
        retry: deps.retry,
      })
    );
    app.use(
      '/api/eval',
      createEvalRouter({
        db: deps.db,
        pool: deps.pool,
        clock,
        evalTokenTtlDays: config.EVAL_TOKEN_TTL_DAYS,
        transactionRunner: deps.transactionRunner,
        retry: deps.retry,
      })
    );
    const conversationStore =
      deps.conversationStore ?? createConversationStore({ clock });
    const quotaLimiter =
      deps.quotaLimiter ??
      createGeminiQuotaLimiter({
        db: deps.db,
        rpmLimit: config.GEMINI_RPM ?? 12,
        dailyLimit: config.GEMINI_DAILY_LIMIT ?? 450,
        userDailyLimit: config.GENIE_USER_DAILY_MESSAGES ?? 30,
        clock,
      });
    const mcpUrl = deps.mcpUrl ?? config.MCP_URL ?? `http://127.0.0.1:${config.PORT}/mcp`;
    const apiKey =
      deps.apiKey !== undefined
        ? deps.apiKey
        : config.GOOGLE_GENAI_API_KEY ||
          process.env.GOOGLE_API_KEY ||
          process.env.GEMINI_API_KEY;

    app.use('/api/profile', createProfileRouter({ db: deps.db, clock }));
    app.use(
      '/api/restaurants',
      createCatalogRouter({ db: deps.db, clock, skipOpenHoursCheck })
    );
    app.use(
      '/api/cart',
      createCartRouter({
        db: deps.db,
        pool: deps.pool,
        clock,
        skipOpenHoursCheck,
        retry: deps.retry,
        conversationStore,
      })
    );
    app.use(
      '/api/orders',
      createOrderRouter({
        db: deps.db,
        pool: deps.pool,
        clock,
        skipOpenHoursCheck,
        simulatorSpeed,
        mcpUrl,
        statusPollMs: deps.statusPollMs,
        retry: deps.retry,
      })
    );
    app.use(
      '/mcp',
      createMcpRouter({
        db: deps.db,
        pool: deps.pool,
        clock,
        webOrigin: config.WEB_ORIGIN,
        skipOpenHoursCheck,
        simulatorSpeed,
        retry: deps.retry,
      })
    );

    app.use(
      '/api/chat',
      createChatRouter({
        db: deps.db,
        clock,
        conversationStore,
        quotaLimiter,
        mcpUrl,
        modelName: config.GEMINI_MODEL,
        apiKey,
        llmFactory: deps.llmFactory,
        sleep: deps.sleep,
      })
    );
  }

  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) {
      const body = { error: err.message };
      if (err.code) {
        body.code = err.code;
      }
      if (err.extra) {
        Object.assign(body, err.extra);
      }
      if (err.details !== undefined) {
        body.details = err.details;
      }
      if (err.statusCode >= 500) {
        logServerError('http error', err);
      }
      res.status(err.statusCode).json(body);
      return;
    }

    if (err?.type === 'entity.too.large' || err?.status === 413) {
      res.status(413).json({ error: 'Request body too large', code: 'PAYLOAD_TOO_LARGE' });
      return;
    }

    if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400)) {
      res.status(400).json({ error: 'Invalid JSON body', code: 'INVALID_JSON' });
      return;
    }

    if (isTransientDbError(err)) {
      logServerError('transient database error', err);
      res.status(503).json({
        error: 'Database temporarily unavailable. Please try again.',
        code: 'SERVICE_UNAVAILABLE',
      });
      return;
    }

    logServerError('unhandled server error', err);
    res.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
  });

  return app;
}
