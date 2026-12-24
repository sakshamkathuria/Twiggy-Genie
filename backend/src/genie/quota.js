import { and, eq, sql } from 'drizzle-orm';
import { geminiDailyUsage, userDailyMessages } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';

const PT_TIMEZONE = 'America/Los_Angeles';
const RPM_WINDOW_MS = 60_000;
const DEFAULT_MAX_WAIT_MS = 20_000;

const ptDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: PT_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const ptPartsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: PT_TIMEZONE,
  timeZoneName: 'shortOffset',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

/**
 * Returns the YYYY-MM-DD calendar date in Pacific Time (America/Los_Angeles),
 * matching Google AI Studio's midnight PT daily quota reset.
 */
export function getPacificQuotaDate(date = new Date()) {
  return ptDateFormatter.format(date);
}

/**
 * Computes the next midnight Pacific Time instant as a UTC Date, handling PST/PDT DST.
 */
export function getNextPacificMidnight(date = new Date()) {
  const parts = Object.fromEntries(
    ptPartsFormatter.formatToParts(date).map((p) => [p.type, p.value])
  );
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);

  // Start from next calendar day at 00:00 UTC, then subtract the PT offset for that day.
  const roughNextUtc = new Date(Date.UTC(year, month - 1, day + 1, 8, 0, 0));
  const roughParts = Object.fromEntries(
    ptPartsFormatter.formatToParts(roughNextUtc).map((p) => [p.type, p.value])
  );
  const tzName = roughParts.timeZoneName || 'GMT-8';
  const match = /GMT([+-]\d{1,2})(?::(\d{2}))?/.exec(tzName);
  const offsetHours = match ? Number(match[1]) : -8;
  const offsetMinutes = match && match[2] ? Number(match[2]) * Math.sign(offsetHours || 1) : 0;
  const totalOffsetMs = (offsetHours * 60 + offsetMinutes) * 60_000;

  // Midnight PT is 00:00 in PT => UTC = 00:00 - offset.
  return new Date(Date.UTC(year, month - 1, day + 1, 0, 0, 0) - totalOffsetMs);
}

export function formatQuotaResetMessage(date = new Date()) {
  const resetAt = getNextPacificMidnight(date);
  const ptDate = getPacificQuotaDate(date);
  const istStr = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(resetAt);
  return {
    quotaDate: ptDate,
    resetAtIso: resetAt.toISOString(),
    human: `midnight Pacific Time (${resetAt.toISOString()} / ${istStr} IST)`,
  };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Shared Gemini quota limiter enforcing:
 * 1. Sliding 60-second RPM window (`rpmLimit`, default 12; wait > 20s -> busy error).
 * 2. Persistent DB global daily request limit (`dailyLimit`, default 450, midnight PT reset).
 * 3. Persistent DB per-user daily message limit (`userDailyLimit`, default 30, midnight PT reset).
 * 4. Optional hard in-process `maxRunBudget` (used by live test scripts to cap total requests).
 */
export function createGeminiQuotaLimiter({
  db,
  rpmLimit = 12,
  dailyLimit = 450,
  userDailyLimit = 30,
  maxRunBudget = null,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  clock = () => new Date(),
  sleep = defaultSleep,
} = {}) {
  const rpmTimestamps = [];
  let runRequestCount = 0;

  function pruneWindow(nowMs) {
    while (rpmTimestamps.length > 0 && nowMs - rpmTimestamps[0] >= RPM_WINDOW_MS) {
      rpmTimestamps.shift();
    }
  }

  async function incrementGlobalDaily(quotaDate, now) {
    if (!db) return 1;
    const rows = await db
      .insert(geminiDailyUsage)
      .values({ quota_date: quotaDate, request_count: 1, updated_at: now })
      .onConflictDoUpdate({
        target: geminiDailyUsage.quota_date,
        set: {
          request_count: sql`${geminiDailyUsage.request_count} + 1`,
          updated_at: now,
        },
      })
      .returning({ request_count: geminiDailyUsage.request_count });
    return rows[0].request_count;
  }

  async function checkGlobalDaily(quotaDate) {
    if (!db) return 0;
    const rows = await db
      .select({ request_count: geminiDailyUsage.request_count })
      .from(geminiDailyUsage)
      .where(eq(geminiDailyUsage.quota_date, quotaDate));
    return rows[0]?.request_count ?? 0;
  }

  async function incrementUserDaily(userId, quotaDate, now) {
    if (!db || !userId) return 1;
    const rows = await db
      .insert(userDailyMessages)
      .values({ user_id: userId, quota_date: quotaDate, message_count: 1, updated_at: now })
      .onConflictDoUpdate({
        target: [userDailyMessages.user_id, userDailyMessages.quota_date],
        set: {
          message_count: sql`${userDailyMessages.message_count} + 1`,
          updated_at: now,
        },
      })
      .returning({ message_count: userDailyMessages.message_count });
    return rows[0].message_count;
  }

  async function checkUserDaily(userId, quotaDate) {
    if (!db || !userId) return 0;
    const rows = await db
      .select({ message_count: userDailyMessages.message_count })
      .from(userDailyMessages)
      .where(
        and(eq(userDailyMessages.user_id, userId), eq(userDailyMessages.quota_date, quotaDate))
      );
    return rows[0]?.message_count ?? 0;
  }

  return {
    getRunRequestCount() {
      return runRequestCount;
    },

    async reserveUserMessage(userId) {
      const now = clock();
      const reset = formatQuotaResetMessage(now);
      const currentGlobal = await checkGlobalDaily(reset.quotaDate);
      if (currentGlobal >= dailyLimit) {
        throw new HttpError(
          429,
          `Daily Gemini quota limit (${dailyLimit}) reached. Resets at ${reset.human}.`,
          { reset_at: reset.resetAtIso },
          'GEMINI_DAILY_LIMIT'
        );
      }
      const currentUser = await checkUserDaily(userId, reset.quotaDate);
      if (currentUser >= userDailyLimit) {
        throw new HttpError(
          429,
          `You have reached your daily limit of ${userDailyLimit} Genie messages. Resets at ${reset.human}.`,
          { reset_at: reset.resetAtIso },
          'USER_DAILY_LIMIT'
        );
      }
      await incrementUserDaily(userId, reset.quotaDate, now);
    },

    async acquireModelSlot({ onWait } = {}) {
      if (maxRunBudget !== null && runRequestCount >= maxRunBudget) {
        throw new HttpError(
          429,
          `Run request budget (${maxRunBudget}) reached. Stopping without making more model calls.`,
          undefined,
          'RUN_BUDGET_REACHED'
        );
      }

      const now0 = clock();
      const reset = formatQuotaResetMessage(now0);
      const currentGlobal = await checkGlobalDaily(reset.quotaDate);
      if (currentGlobal >= dailyLimit) {
        throw new HttpError(
          429,
          `Daily Gemini quota limit (${dailyLimit}) reached. Resets at ${reset.human}.`,
          { reset_at: reset.resetAtIso },
          'GEMINI_DAILY_LIMIT'
        );
      }

      // Sliding 60-second RPM window.
      let nowMs = clock().getTime();
      pruneWindow(nowMs);
      if (rpmTimestamps.length >= rpmLimit) {
        const oldest = rpmTimestamps[0];
        const waitMs = Math.max(0, oldest + RPM_WINDOW_MS - nowMs);
        if (waitMs > maxWaitMs) {
          throw new HttpError(
            429,
            'Genie is busy right now. Please try again in a moment.',
            { retry_after_ms: waitMs },
            'GEMINI_BUSY'
          );
        }
        if (waitMs > 0) {
          if (onWait) {
            onWait({
              wait_ms: waitMs,
              message: `Rate limit smoothing: waiting ${Math.ceil(waitMs / 1000)}s before calling the model.`,
            });
          }
          await sleep(waitMs);
          nowMs = clock().getTime();
          pruneWindow(nowMs);
        }
      }

      const commitTime = clock();
      const commitReset = formatQuotaResetMessage(commitTime);
      const updatedCount = await incrementGlobalDaily(commitReset.quotaDate, commitTime);
      if (updatedCount > dailyLimit) {
        throw new HttpError(
          429,
          `Daily Gemini quota limit (${dailyLimit}) reached. Resets at ${commitReset.human}.`,
          { reset_at: commitReset.resetAtIso },
          'GEMINI_DAILY_LIMIT'
        );
      }

      rpmTimestamps.push(commitTime.getTime());
      runRequestCount += 1;
    },

    async markDailyQuotaExhausted() {
      if (!db) return;
      const now = clock();
      const quotaDate = getPacificQuotaDate(now);
      await db
        .insert(geminiDailyUsage)
        .values({ quota_date: quotaDate, request_count: dailyLimit, updated_at: now })
        .onConflictDoUpdate({
          target: geminiDailyUsage.quota_date,
          set: {
            request_count: sql`GREATEST(${geminiDailyUsage.request_count}, ${dailyLimit})`,
            updated_at: now,
          },
        });
    },
  };
}
