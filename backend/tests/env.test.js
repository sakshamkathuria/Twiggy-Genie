import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { PROJECT_ROOT, ROOT_ENV_PATH, loadRootEnv } from '../src/env.js';
import { requireDatabaseUrl } from '../src/config.js';

describe('root .env loading', () => {
  it('resolves the same root .env path when invoked from project root or backend/', () => {
    const script =
      "import('./src/env.js').then(m => console.log(m.ROOT_ENV_PATH))";
    const fromBackend = execFileSync(process.execPath, ['-e', script], {
      cwd: resolve(PROJECT_ROOT, 'backend'),
      encoding: 'utf8',
    }).trim();

    const scriptFromRoot =
      "import('./backend/src/env.js').then(m => console.log(m.ROOT_ENV_PATH))";
    const fromRoot = execFileSync(process.execPath, ['-e', scriptFromRoot], {
      cwd: PROJECT_ROOT,
      encoding: 'utf8',
    }).trim();

    expect(fromBackend).toBe(ROOT_ENV_PATH);
    expect(fromRoot).toBe(ROOT_ENV_PATH);
    expect(fromBackend).toBe(resolve(PROJECT_ROOT, '.env'));
  });

  it('loads variables from a temporary fixture without overriding existing env vars', () => {
    const dir = mkdtempSync(join(tmpdir(), 'twiggy-env-test-'));
    try {
      const fixturePath = join(dir, '.env');
      writeFileSync(
        fixturePath,
        'FIXTURE_PORT=4567\nFIXTURE_OVERRIDE=from-file\n',
        'utf8'
      );

      const targetEnv = { FIXTURE_OVERRIDE: 'from-process' };
      loadRootEnv({ path: fixturePath, processEnv: targetEnv });

      expect(targetEnv.FIXTURE_PORT).toBe('4567');
      expect(targetEnv.FIXTURE_OVERRIDE).toBe('from-process');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requireDatabaseUrl throws a clear error when missing or empty', () => {
    expect(() => requireDatabaseUrl({})).toThrow(/DATABASE_URL is required/);
    expect(() => requireDatabaseUrl({ DATABASE_URL: '   ' })).toThrow(/DATABASE_URL is required/);
    expect(requireDatabaseUrl({ DATABASE_URL: 'postgresql://placeholder@localhost/test' })).toBe(
      'postgresql://placeholder@localhost/test'
    );
  });
});
