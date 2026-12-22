import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('succeeds with empty env in Phase 1 (no database or Gemini key required)', () => {
    const config = loadConfig({});

    expect(config.PORT).toBe(3001);
    expect(config.WEB_ORIGIN).toBe('http://localhost:5173');
    expect(config.GEMINI_MODEL).toBe('gemini-3.5-flash-lite');
    expect(config.EVAL_TOKEN_TTL_DAYS).toBe(90);
    expect(config.SKIP_OPEN_HOURS_CHECK).toBe(false);
    expect(config.DATABASE_URL).toBeUndefined();
  });

  it('treats SKIP_OPEN_HOURS_CHECK as false unless value is exact "true"', () => {
    expect(loadConfig({}).SKIP_OPEN_HOURS_CHECK).toBe(false);
    expect(loadConfig({ SKIP_OPEN_HOURS_CHECK: undefined }).SKIP_OPEN_HOURS_CHECK).toBe(false);
    expect(loadConfig({ SKIP_OPEN_HOURS_CHECK: '' }).SKIP_OPEN_HOURS_CHECK).toBe(false);
    expect(loadConfig({ SKIP_OPEN_HOURS_CHECK: 'false' }).SKIP_OPEN_HOURS_CHECK).toBe(false);
    expect(loadConfig({ SKIP_OPEN_HOURS_CHECK: '1' }).SKIP_OPEN_HOURS_CHECK).toBe(false);
    expect(loadConfig({ SKIP_OPEN_HOURS_CHECK: 'TRUE' }).SKIP_OPEN_HOURS_CHECK).toBe(false);
    expect(loadConfig({ SKIP_OPEN_HOURS_CHECK: 'true' }).SKIP_OPEN_HOURS_CHECK).toBe(true);
  });

  it('parses PORT and EVAL_TOKEN_TTL_DAYS as integers', () => {
    const config = loadConfig({ PORT: '4000', EVAL_TOKEN_TTL_DAYS: '30' });
    expect(config.PORT).toBe(4000);
    expect(config.EVAL_TOKEN_TTL_DAYS).toBe(30);
  });

  it('rejects invalid PORT', () => {
    expect(() => loadConfig({ PORT: 'not-a-number' })).toThrow();
    expect(() => loadConfig({ PORT: '0' })).toThrow();
    expect(() => loadConfig({ PORT: '70000' })).toThrow();
  });
});
