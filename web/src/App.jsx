import { useCallback, useEffect, useState } from 'react';

const API_URL = (import.meta.env.VITE_API_URL || 'http://localhost:3001').replace(/\/+$/, '');

export default function App() {
  const [health, setHealth] = useState({ state: 'loading', status: null, error: null });

  const checkHealth = useCallback(async () => {
    setHealth({ state: 'loading', status: null, error: null });
    try {
      const res = await fetch(`${API_URL}/health`, {
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      if (data?.status === 'ok') {
        setHealth({ state: 'ok', status: data.status, error: null });
      } else {
        setHealth({
          state: 'error',
          status: data?.status ?? null,
          error: `Unexpected status: ${JSON.stringify(data)}`,
        });
      }
    } catch (err) {
      setHealth({
        state: 'error',
        status: null,
        error: err instanceof Error ? err.message : 'Unable to reach backend',
      });
    }
  }, []);

  useEffect(() => {
    checkHealth();
  }, [checkHealth]);

  const isOk = health.state === 'ok';
  const isLoading = health.state === 'loading';

  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <section className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900/80 p-8 shadow-2xl">
        <div className="mb-6">
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-amber-400">
            Phase 1 · Setup
          </p>
          <h1 className="mt-2 text-3xl font-bold tracking-tight text-white">
            Twiggy Genie
          </h1>
          <p className="mt-2 text-sm text-slate-400">
            Food ordering backend, MCP server, and AI web agent.
          </p>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-xs uppercase tracking-wider text-slate-400">
                Backend Health
              </p>
              <p className="mt-1 font-mono text-xs text-slate-500">
                {API_URL}/health
              </p>
            </div>
            <span
              className={[
                'inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-semibold',
                isLoading
                  ? 'bg-slate-800 text-slate-300'
                  : isOk
                    ? 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30'
                    : 'bg-rose-500/15 text-rose-300 ring-1 ring-rose-500/30',
              ].join(' ')}
            >
              <span
                className={[
                  'h-2 w-2 rounded-full',
                  isLoading
                    ? 'animate-pulse bg-slate-400'
                    : isOk
                      ? 'bg-emerald-400'
                      : 'bg-rose-400',
                ].join(' ')}
              />
              {isLoading ? 'Checking…' : isOk ? 'Healthy (ok)' : 'Unavailable'}
            </span>
          </div>

          {health.error && (
            <p className="mt-3 rounded-lg bg-rose-950/50 px-3 py-2 font-mono text-xs text-rose-300">
              {health.error}
            </p>
          )}
        </div>

        <button
          type="button"
          onClick={checkHealth}
          disabled={isLoading}
          className="mt-6 w-full cursor-pointer rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isLoading ? 'Checking backend…' : 'Recheck health'}
        </button>
      </section>
    </main>
  );
}
