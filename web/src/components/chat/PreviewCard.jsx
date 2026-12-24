function formatReason(reason) {
  if (reason === 'above_2000') return 'Order total is above Rs 2000';
  if (reason === 'over_budget') return 'Order total is over your profile budget';
  return reason;
}

function formatAddress(address) {
  if (!address) return null;
  return [address.street, address.area, address.city, address.pincode]
    .filter(Boolean)
    .join(', ');
}

export function PreviewCard({ preview, disabled, onConfirm, onCancel }) {
  if (!preview) return null;

  const isAcknowledgementStep = preview.status === 'needs_confirmation';
  const approvalId = isAcknowledgementStep
    ? preview.acknowledgement_id
    : preview.confirmation_id;
  const reasons = Array.isArray(preview.reasons) ? preview.reasons : [];
  const addressText = formatAddress(preview.address);

  return (
    <section
      aria-label={isAcknowledgementStep ? 'High value order acknowledgement' : 'Final order confirmation'}
      className={`rounded-2xl border p-4 shadow-lg ${
        isAcknowledgementStep
          ? 'border-amber-500/50 bg-amber-950/25'
          : 'border-emerald-500/50 bg-emerald-950/20'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-bold text-white">
          {isAcknowledgementStep
            ? 'Step 1 of 2: Acknowledge extra check'
            : 'Ready to place order'}
        </h3>
        <span
          className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
            isAcknowledgementStep
              ? 'bg-amber-500/20 text-amber-200'
              : 'bg-emerald-500/20 text-emerald-200'
          }`}
        >
          {isAcknowledgementStep ? 'Confirmation needed' : 'Final confirmation'}
        </span>
      </div>

      {reasons.length > 0 && (
        <ul className="mt-3 space-y-1 rounded-xl border border-amber-500/30 bg-amber-950/40 px-3 py-2 text-xs text-amber-100">
          {reasons.map((r) => (
            <li key={r}>• {formatReason(r)}</li>
          ))}
        </ul>
      )}

      <ul className="mt-3 space-y-1.5 text-sm text-slate-200">
        {(preview.items || []).map((item) => (
          <li key={item.dish_id} className="flex items-start justify-between gap-2">
            <span className="min-w-0 break-words">
              {item.quantity}x {item.name}
            </span>
            <span className="shrink-0 text-slate-300">Rs {item.line_total}</span>
          </li>
        ))}
      </ul>

      <div className="mt-3 border-t border-slate-800/80 pt-3 text-sm">
        <div className="flex items-center justify-between font-bold text-white">
          <span>Total</span>
          <span>Rs {preview.total}</span>
        </div>
        {typeof preview.eta_minutes === 'number' && (
          <p className="mt-1 text-xs text-slate-400">
            Estimated delivery: {preview.eta_minutes} min
          </p>
        )}
        {addressText && (
          <p className="mt-1 break-words text-xs text-slate-300">
            Deliver to: {addressText}
          </p>
        )}
      </div>

      <p className="mt-3 text-xs text-slate-300">
        {isAcknowledgementStep
          ? 'Confirm to acknowledge this warning and proceed to the final confirmation card.'
          : 'Press Confirm to place this order now.'}
      </p>

      <div className="mt-4 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={disabled || !approvalId}
          onClick={() => onConfirm(approvalId)}
          className="min-h-11 flex-1 rounded-xl bg-amber-500 px-4 py-2 text-sm font-semibold text-slate-950 transition hover:bg-amber-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isAcknowledgementStep ? 'Confirm and continue' : 'Confirm order'}
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={onCancel}
          className="min-h-11 rounded-xl border border-slate-700 bg-slate-900 px-4 py-2 text-sm font-medium text-slate-200 transition hover:border-slate-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
        >
          Cancel
        </button>
      </div>
    </section>
  );
}
