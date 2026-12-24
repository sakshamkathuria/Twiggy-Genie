import { ServerWakeBanner } from './ServerWakeBanner.jsx';

export function Layout({ title, subtitle, headerRight, waking, children }) {
  return (
    <div className="min-h-screen overflow-x-hidden bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800/80 bg-slate-950/90">
        <div className="mx-auto flex w-full max-w-2xl items-center justify-between gap-3 px-4 py-4 sm:px-6">
          <div className="min-w-0">
            <p className="text-xs font-semibold uppercase tracking-[0.2em] text-amber-400">
              Twiggy Genie
            </p>
          </div>
          {headerRight && <div className="shrink-0">{headerRight}</div>}
        </div>
      </header>

      <main className="mx-auto w-full max-w-2xl px-4 py-6 sm:px-6 sm:py-10">
        <ServerWakeBanner visible={waking} />
        <section className="w-full min-w-0 rounded-2xl border border-slate-800 bg-slate-900/80 p-5 shadow-2xl sm:p-8">
          <div className="mb-6">
            <h1 className="text-2xl font-bold tracking-tight text-white sm:text-3xl">
              {title}
            </h1>
            {subtitle && (
              <p className="mt-2 text-sm text-slate-400">{subtitle}</p>
            )}
          </div>
          {children}
        </section>
      </main>
    </div>
  );
}
