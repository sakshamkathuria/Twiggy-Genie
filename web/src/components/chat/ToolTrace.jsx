import { useState } from 'react';

function sanitizeDisplay(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') {
    // Strip any accidental bearer token strings defensively.
    return value.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [hidden]');
  }
  return String(value);
}

function formatArgs(args) {
  if (!args || typeof args !== 'object') return '';
  const entries = Object.entries(args).filter(
    ([k, v]) =>
      v !== undefined &&
      v !== null &&
      !/token|password|secret|authorization/i.test(k)
  );
  if (entries.length === 0) return '';
  return entries
    .map(([k, v]) => {
      if (k === 'confirmation_id' || k === 'acknowledgement_id') {
        return `${k}: [stored]`;
      }
      if (Array.isArray(v)) return `${k}: ${v.join(', ')}`;
      return `${k}: ${sanitizeDisplay(v)}`;
    })
    .join(' · ');
}

function formatSummary(summary) {
  if (!summary || typeof summary !== 'object') return sanitizeDisplay(summary);
  if (typeof summary.message === 'string') return sanitizeDisplay(summary.message);
  if (typeof summary.summary === 'string') return sanitizeDisplay(summary.summary);
  if (summary.error) return 'Step could not be completed.';
  if (summary.status === 'needs_confirmation') {
    return `Preview needs confirmation (Rs ${summary.total})`;
  }
  if (summary.status === 'ready') {
    return `Preview ready (Rs ${summary.total})`;
  }
  if (typeof summary.total_dishes === 'number' && typeof summary.total_restaurants === 'number') {
    return `${summary.total_dishes} dishes in ${summary.total_restaurants} restaurants`;
  }
  if (typeof summary.total === 'number' && Array.isArray(summary.items)) {
    return `${summary.items.length} item(s) · Rs ${summary.total}`;
  }
  if (summary.order_id && summary.status) {
    return `Order ${summary.status}`;
  }
  return 'Completed';
}

export function ToolTrace({ steps }) {
  const [open, setOpen] = useState(false);

  if (!Array.isArray(steps) || steps.length === 0) return null;

  return (
    <div className="mt-2 min-w-0">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-900/70 px-2.5 py-1 text-xs font-medium text-slate-300 transition hover:border-slate-500 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
      >
        <span>{open ? 'Hide' : 'Show'} steps ({steps.length})</span>
      </button>

      {open && (
        <ol className="mt-2 space-y-1.5 rounded-xl border border-slate-800 bg-slate-950/80 p-3 text-xs text-slate-300">
          {steps.map((step, idx) => (
            <li key={`${step.name}-${idx}`} className="min-w-0 break-words">
              <span className="font-semibold text-amber-300">{step.name}</span>
              {step.args && formatArgs(step.args) && (
                <span className="text-slate-400"> ({formatArgs(step.args)})</span>
              )}
              {step.summary !== undefined && (
                <span className="text-slate-200"> — {formatSummary(step.summary)}</span>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
