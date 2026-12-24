export function ServerWakeBanner({ visible }) {
  if (!visible) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="mb-4 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200"
    >
      The server is waking up and can take about a minute. Please stay on this page.
    </div>
  );
}
