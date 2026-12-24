const STATUS_ORDER = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
];

const STATUS_LABELS = {
  PLACED: 'Placed',
  ACCEPTED: 'Accepted',
  PREPARING: 'Preparing',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

function canCancelStatus(status) {
  return status === 'PLACED' || status === 'ACCEPTED';
}

function formatAddress(address) {
  if (!address) return '';
  return [address.street, address.area, address.city, address.pincode]
    .filter(Boolean)
    .join(', ');
}

export function OrderCard({ order, cancelling, cancelError, onCancelOrder }) {
  if (!order) return null;

  const isCancelled = order.status === 'CANCELLED';
  const currentIdx = STATUS_ORDER.indexOf(order.status);
  const addressText = formatAddress(order.address);

  return (
    <section
      aria-label={`Order ${order.order_id} status`}
      className="rounded-2xl border border-slate-700 bg-slate-900/90 p-4 shadow-lg"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-bold text-white">Order {order.order_id}</h3>
          <p className="text-xs text-slate-400">Restaurant {order.restaurant_id}</p>
        </div>
        <span
          className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
            isCancelled
              ? 'bg-rose-500/20 text-rose-200'
              : order.status === 'DELIVERED'
              ? 'bg-emerald-500/20 text-emerald-200'
              : 'bg-sky-500/20 text-sky-200'
          }`}
        >
          {STATUS_LABELS[order.status] || order.status}
        </span>
      </div>

      {!isCancelled && (
        <ol className="mt-3 flex flex-wrap gap-1.5 text-[11px]" aria-label="Order progress">
          {STATUS_ORDER.map((step, idx) => {
            const done = idx <= currentIdx;
            return (
              <li
                key={step}
                className={`rounded-full px-2 py-0.5 ${
                  done
                    ? 'bg-amber-500/20 text-amber-200'
                    : 'bg-slate-800 text-slate-500'
                }`}
              >
                {STATUS_LABELS[step]}
              </li>
            );
          })}
        </ol>
      )}

      <ul className="mt-3 space-y-1 text-xs text-slate-200">
        {(order.items || []).map((item) => (
          <li key={item.dish_id} className="flex justify-between gap-2">
            <span className="min-w-0 break-words">
              {item.quantity}x {item.name}
            </span>
            <span className="shrink-0 text-slate-400">Rs {item.line_total}</span>
          </li>
        ))}
      </ul>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-2 text-xs text-slate-300">
        <span className="font-semibold text-white">Total: Rs {order.total}</span>
        {!isCancelled && order.status !== 'DELIVERED' && (
          <span>ETA: {order.eta_minutes} min</span>
        )}
      </div>

      {addressText && (
        <p className="mt-1 break-words text-xs text-slate-400">{addressText}</p>
      )}

      {cancelError && (
        <div
          role="alert"
          className="mt-3 rounded-xl border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200"
        >
          {cancelError}
        </div>
      )}

      {canCancelStatus(order.status) && (
        <button
          type="button"
          disabled={cancelling}
          onClick={() => onCancelOrder(order.order_id)}
          className="mt-3 min-h-11 w-full rounded-xl border border-rose-500/50 bg-rose-950/40 px-4 py-2 text-sm font-semibold text-rose-200 transition hover:bg-rose-900/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {cancelling ? 'Cancelling…' : 'Cancel order'}
        </button>
      )}
    </section>
  );
}
