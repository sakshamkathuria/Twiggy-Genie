import { BaseLlm } from '@google/adk';
import { HttpError } from '../lib/errors.js';
import { formatQuotaResetMessage } from './quota.js';

const MAX_RETRY_DELAY_MS = 20_000;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function isRateLimitError(err) {
  if (!err) return false;
  if (err.status === 429 || err.code === 429) return true;
  const msg = String(err.message ?? '');
  return /\b429\b|RESOURCE_EXHAUSTED|quota|rate limit/i.test(msg);
}

export function isDailyQuotaError(err) {
  const msg = String(err?.message ?? '') + ' ' + JSON.stringify(err?.errorDetails ?? err?.details ?? '');
  return /PerDay|GenerateRequestsPerDay|daily\s+quota|requests\s+per\s+day/i.test(msg);
}

export function parseRetryDelayMs(err) {
  const msg = String(err?.message ?? '') + ' ' + JSON.stringify(err?.errorDetails ?? err?.details ?? '');
  const m1 = /retry(?:Delay)?["'\s:=]+(\d+(?:\.\d+)?)s/i.exec(msg);
  if (m1) return Math.ceil(Number(m1[1]) * 1000);
  const m2 = /retry\s+in\s+(\d+(?:\.\d+)?)\s*(ms|s)/i.exec(msg);
  if (m2) {
    const val = Number(m2[1]);
    return m2[2].toLowerCase() === 'ms' ? Math.ceil(val) : Math.ceil(val * 1000);
  }
  return null;
}

/**
 * Wraps any ADK BaseLlm (real Gemini or mock) so EVERY model call passes through:
 * - per-turn maxLlmCalls guard
 * - shared quotaLimiter (RPM + persistent daily quota + optional run budget)
 * - safe 429 handling (no retry on daily quota; at most 1 retry if delay < 20s)
 * - token usage accounting
 */
const SHORT_TOOL_DESCRIPTIONS = {
  search_restaurants: 'Search open city restaurants with safe matching dishes. Use restaurant_name for exact/partial lookup.',
  get_menu: 'Get restaurant menu by id with allowed status and eta.',
  view_cart: 'View current cart items and total.',
  add_to_cart: 'Add dish_id (qty 1-50) to cart.',
  update_cart_item: 'Set dish_id quantity (1-50) in cart.',
  remove_from_cart: 'Remove dish_id from cart.',
  preview_order: 'Validate cart and create preview summary for user confirmation.',
  track_order: 'Get order status by order_id.',
  cancel_order: 'Cancel order while PLACED or ACCEPTED.',
};

/**
 * Strips verbose `response` JSON Schemas and trims descriptions on a cloned
 * request before sending to Gemini. MCP tools/list keeps full schemas untouched.
 */
export function compactLlmRequestTools(llmRequest) {
  const tools = llmRequest?.config?.tools;
  if (!Array.isArray(tools)) return llmRequest;

  const compactedTools = tools.map((tool) => {
    if (!tool || !Array.isArray(tool.functionDeclarations)) return tool;
    return {
      ...tool,
      functionDeclarations: tool.functionDeclarations.map((decl) => {
        const { response: _r, responseJsonSchema: _rs, ...rest } = decl;
        const shortDesc = SHORT_TOOL_DESCRIPTIONS[decl.name];
        return shortDesc ? { ...rest, description: shortDesc } : rest;
      }),
    };
  });

  return {
    ...llmRequest,
    config: {
      ...llmRequest.config,
      tools: compactedTools,
    },
  };
}

export class GuardedLlm extends BaseLlm {
  constructor({
    inner,
    model,
    quotaLimiter,
    maxLlmCalls = 6,
    onWait,
    clock = () => new Date(),
    sleep = defaultSleep,
    onRequest,
  }) {
    super({ model: model ?? inner.model });
    this.inner = inner;
    this.quotaLimiter = quotaLimiter;
    this.maxLlmCalls = maxLlmCalls;
    this.onWait = onWait;
    this.clock = clock;
    this.sleep = sleep;
    this.onRequest = onRequest;
    this.stats = {
      llmCalls: 0,
      promptTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      retries: 0,
    };
  }

  async *generateContentAsync(llmRequest, stream = false, abortSignal) {
    if (this.stats.llmCalls >= this.maxLlmCalls) {
      throw new HttpError(
        429,
        `Reached the maximum of ${this.maxLlmCalls} model calls for this turn. Please rephrase or continue in a new message.`,
        undefined,
        'MAX_LLM_CALLS_REACHED'
      );
    }

    const requestToSend = compactLlmRequestTools(llmRequest);
    let retried = false;
    while (true) {
      if (this.quotaLimiter) {
        await this.quotaLimiter.acquireModelSlot({ onWait: this.onWait });
      }
      this.stats.llmCalls += 1;
      if (this.onRequest) {
        this.onRequest(requestToSend);
      }

      let yieldedAny = false;
      try {
        for await (const response of this.inner.generateContentAsync(requestToSend, stream, abortSignal)) {
          yieldedAny = true;
          const usage = response?.usageMetadata;
          if (usage && !response?.partial) {
            this.stats.promptTokens += usage.promptTokenCount ?? 0;
            this.stats.outputTokens += usage.candidatesTokenCount ?? 0;
            this.stats.totalTokens += usage.totalTokenCount ?? 0;
          }
          yield response;
        }
        return;
      } catch (err) {
        if (err instanceof HttpError) {
          throw err;
        }
        if (isRateLimitError(err)) {
          if (isDailyQuotaError(err)) {
            if (this.quotaLimiter) {
              await this.quotaLimiter.markDailyQuotaExhausted();
            }
            const reset = formatQuotaResetMessage(this.clock());
            throw new HttpError(
              429,
              `Daily Gemini quota exhausted. Resets at ${reset.human}.`,
              { reset_at: reset.resetAtIso },
              'GEMINI_DAILY_LIMIT'
            );
          }

          const delayMs = parseRetryDelayMs(err);
          if (!retried && !yieldedAny && delayMs !== null && delayMs < MAX_RETRY_DELAY_MS) {
            retried = true;
            this.stats.retries += 1;
            if (this.onWait) {
              this.onWait({
                wait_ms: delayMs,
                message: `Model rate-limited (429). Waiting ${Math.ceil(delayMs / 1000)}s before one retry.`,
              });
            }
            await this.sleep(delayMs);
            continue;
          }

          throw new HttpError(
            429,
            'Genie is temporarily rate-limited by the model provider (429). Please try again shortly.',
            delayMs !== null ? { retry_after_ms: delayMs } : undefined,
            'GEMINI_RATE_LIMITED'
          );
        }
        throw err;
      }
    }
  }

  async connect(llmRequest) {
    return this.inner.connect(llmRequest);
  }
}
