export function CartPanel({
  cart,
  busyDishId,
  cartError,
  onUpdateQuantity,
  onRemoveItem,
  onCloseMobile,
  isMobileDrawer = false,
}) {
  const items = cart?.items || [];
  const total = cart?.total ?? 0;

  return (
    <div className="flex h-full min-w-0 flex-col bg-slate-900/95">
      <div className="flex items-center justify-between gap-2 border-b border-slate-800 px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-white">Your cart</h2>
          {cart?.restaurant_id && (
            <p className="truncate text-xs text-slate-400">Restaurant {cart.restaurant_id}</p>
          )}
        </div>
        {isMobileDrawer && (
          <button
            type="button"
            onClick={onCloseMobile}
            className="min-h-10 rounded-lg border border-slate-700 px-3 text-xs font-medium text-slate-200 hover:border-slate-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
          >
            Close
          </button>
        )}
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto p-4">
        {cartError && (
          <div
            role="alert"
            className="rounded-xl border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200"
          >
            {cartError}
          </div>
        )}

        {items.length === 0 ? (
          <p className="text-sm text-slate-400">
            Your cart is empty. Ask Genie for something to eat.
          </p>
        ) : (
          <ul className="space-y-3">
            {items.map((item) => {
              const isBusy = busyDishId === item.dish_id;
              const blocked = Array.isArray(item.blocked_reasons) && item.blocked_reasons.length > 0;
              return (
                <li
                  key={item.dish_id}
                  className="rounded-xl border border-slate-800 bg-slate-950/70 p-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="break-words text-sm font-medium text-slate-100">{item.name}</p>
                      <p className="text-xs text-slate-400">
                        Rs {item.price} each · {item.dish_id}
                      </p>
                    </div>
                    <p className="shrink-0 text-sm font-semibold text-amber-300">
                      Rs {item.line_total}
                    </p>
                  </div>

                  {blocked && (
                    <p className="mt-2 rounded-lg border border-rose-500/40 bg-rose-950/50 px-2 py-1 text-xs text-rose-200">
                      Blocked: {item.blocked_reasons.join(', ')}
                    </p>
                  )}

                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={isBusy || item.quantity <= 1}
                        aria-label={`Decrease quantity for ${item.name}`}
                        onClick={() => onUpdateQuantity(item.dish_id, item.quantity - 1)}
                        className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-700 bg-slate-900 text-base font-semibold text-slate-100 transition hover:border-slate-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        -
                      </button>
                      <span
                        aria-label={`Quantity of ${item.name}`}
                        className="min-w-8 text-center text-sm font-medium text-white"
                      >
                        {item.quantity}
                      </span>
                      <button
                        type="button"
                        disabled={isBusy || item.quantity >= 50}
                        aria-label={`Increase quantity for ${item.name}`}
                        onClick={() => onUpdateQuantity(item.dish_id, item.quantity + 1)}
                        className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-700 bg-slate-900 text-base font-semibold text-slate-100 transition hover:border-slate-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        +
                      </button>
                    </div>

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => onRemoveItem(item.dish_id)}
                      aria-label={`Remove ${item.name}`}
                      className="min-h-10 rounded-lg border border-slate-700 px-3 text-xs font-medium text-rose-300 transition hover:border-rose-500/60 hover:bg-rose-950/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Remove
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="border-t border-slate-800 px-4 py-3">
        <div className="flex items-center justify-between text-sm">
          <span className="text-slate-400">Total</span>
          <span className="text-base font-bold text-white">Rs {total}</span>
        </div>
        {items.length > 0 && (
          <p className="mt-1 text-xs text-slate-500">
            Ask Genie to preview when you are ready to order.
          </p>
        )}
      </div>
    </div>
  );
}
