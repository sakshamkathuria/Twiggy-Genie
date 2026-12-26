import { BaseLlm } from '@google/adk';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MIGRATIONS_DIR } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { loadDatasetFromDisk, seedDatabase } from '../src/db/seed.js';
import { createConversationStore } from '../src/genie/conversationStore.js';
import { detectUserLanguage } from '../src/genie/guards.js';
import { createGeminiQuotaLimiter } from '../src/genie/quota.js';

let capturedInstructions = [];

class CapturingMockLlm extends BaseLlm {
  constructor(steps) {
    super({ model: 'mock-lang' });
    this.steps = [...steps];
  }
  async *generateContentAsync(req) {
    capturedInstructions.push(req?.config?.systemInstruction ?? '');
    const next = this.steps.shift();
    if (next) yield next;
    else yield { content: { role: 'model', parts: [{ text: 'Ok.' }] } };
  }
  async connect() {}
}

function parseSse(raw) {
  const out = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const t = block.trim();
    if (!t || t.startsWith(':')) continue;
    let event = 'message';
    let data = '';
    for (const line of t.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (data) out.push({ event, data: JSON.parse(data) });
  }
  return out;
}

describe('Language detection bug reproduction & fix', () => {
  it('classifies the 5 required phrases and keeps English words like me/do/to/the from triggering Hinglish', () => {
    expect(detectUserLanguage('show me veg dishes under 500')).toBe('en');
    expect(detectUserLanguage('do you have paneer')).toBe('en');
    expect(detectUserLanguage('add the first one for me')).toBe('en');
    expect(detectUserLanguage('mujhe kuch meetha do')).toBe('hinglish');
    expect(detectUserLanguage('kuch spicy bhejo')).toBe('hinglish');
    // Short neutral replies return null (or keep previous language via fallback arg).
    expect(detectUserLanguage('yes', 'hinglish')).toBe('hinglish');
    expect(detectUserLanguage('ok', 'hinglish')).toBe('hinglish');
    expect(detectUserLanguage('2', 'hinglish')).toBe('hinglish');
    expect(detectUserLanguage('ok', 'en')).toBe('en');
  });

  describe('per-message instruction & code-written notices across turns', () => {
    let pgClient;
    let db;
    let server;
    let baseUrl;
    let steps = [];

    beforeAll(async () => {
      pgClient = new PGlite();
      db = drizzle(pgClient, { schema });
      await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
      await seedDatabase(db, loadDatasetFromDisk());

      const config = loadConfig({ SKIP_OPEN_HOURS_CHECK: 'true' });
      const store = createConversationStore();
      const limiter = createGeminiQuotaLimiter({ db, rpmLimit: 100, dailyLimit: 100, userDailyLimit: 100 });
      const app1 = createApp(config, {
        db,
        skipOpenHoursCheck: true,
        conversationStore: store,
        quotaLimiter: limiter,
        llmFactory: () => new CapturingMockLlm(steps),
      });
      await new Promise((r) => {
        server = app1.listen(0, '127.0.0.1', () => {
          baseUrl = `http://127.0.0.1:${server.address().port}`;
          r();
        });
      });
      const app2 = createApp(config, {
        db,
        skipOpenHoursCheck: true,
        mcpUrl: `${baseUrl}/mcp`,
        conversationStore: store,
        quotaLimiter: limiter,
        llmFactory: () => new CapturingMockLlm(steps),
      });
      server.removeAllListeners('request');
      server.on('request', app2);
    });

    afterAll(async () => {
      await new Promise((r) => server.close(r));
      await pgClient.close();
    });

    it('instructs Hinglish on Hinglish turn, switches cleanly to English on next message, and keeps Hinglish on short reply "ok"', async () => {
      capturedInstructions = [];
      const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diet: 'nonveg', allergens: [], city: 'Bengaluru' }),
      });
      const { token } = await tokRes.json();

      // Turn 1: Hinglish with new allergy (peanut) -> instruction must ask for Hinglish, code-written tip must be Hinglish!
      steps = [{ content: { role: 'model', parts: [{ text: 'Theek hai, main dekhta hoon.' }] } }];
      const r1 = parseSse(
        await (
          await fetch(`${baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ message: 'mujhe kuch spicy bhejo, peanuts mat dalna' }),
          })
        ).text()
      );
      const convId = r1.find((e) => e.event === 'conversation').data.conversation_id;
      const instr1 = String(capturedInstructions[capturedInstructions.length - 1]);
      expect(instr1).toMatch(/Reply ONLY in Hinglish/i);
      const reply1 = r1.filter((e) => e.event === 'text').map((e) => e.data.text).join('');
      expect(reply1).toMatch(/profile mein save kar sakte hain/i);

      // Turn 2: Short reply "ok" -> keeps Hinglish from previous turn!
      capturedInstructions = [];
      steps = [{ content: { role: 'model', parts: [{ text: 'Theek hai.' }] } }];
      const r2 = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ conversation_id: convId, message: 'ok' }),
      });
      await r2.text();
      expect(String(capturedInstructions[capturedInstructions.length - 1])).toMatch(/Reply ONLY in Hinglish/i);

      // Turn 3: English message -> MUST switch to English instruction (ignore prior Hinglish turns)!
      capturedInstructions = [];
      steps = [{ content: { role: 'model', parts: [{ text: 'Here are veg dishes under Rs 500.' }] } }];
      const r3 = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          conversation_id: convId,
          message: 'show me veg dishes under 500 from different restaurants',
        }),
      });
      await r3.text();
      expect(String(capturedInstructions[capturedInstructions.length - 1])).toMatch(/Reply ONLY in English/i);
    });
  });
});
