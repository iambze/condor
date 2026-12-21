import { useMemo } from "react";
import { Link } from "react-router-dom";

import { type ActiveOrder } from "@/lib/api";
import { sortActiveOrders } from "@/lib/activeOrders";
import { formatAge, formatPriceSig, formatUsd } from "@/lib/formatters";
import { tradeHref } from "@/lib/chartFocus";

/**
 * Open orders across every connector, newest first — the Portfolio twin of the
 * Trade page's "Open orders" tab. Read-only on purpose: cancelling stays on the
 * Trade page, which each pair links to.
 */
export function OrdersTab({
  orders,
  isLoading,
  error,
}: {
  orders: ActiveOrder[];
  isLoading: boolean;
  /** Set when the Hummingbot API could not be read; `orders` is then empty. */
  error?: string;
}) {
  const sorted = useMemo(() => sortActiveOrders(orders, ""), [orders]);

  if (sorted.length === 0) {
    return (
      <p className="py-3 text-center text-[var(--color-text-muted)]">
        {isLoading
          ? "Loading open orders…"
          : error
            ? "Could not read open orders from the API"
            : "No open orders"}
      </p>
    );
  }

  // The Trade pane's dense rows: the Portfolio shows this tab in the same pane.
  const th = "px-3 py-1.5 font-medium whitespace-nowrap";
  const td = "px-3 py-1.5 whitespace-nowrap";
  return (
    <table className="w-full text-[11px]">
      <thead className="sticky top-0 z-[1] bg-[var(--color-surface)]">
        <tr className="border-b border-[var(--color-border)] text-left text-[10px] uppercase tracking-wider text-[var(--color-text-muted)]">
          <th className={th}>Pair</th>
          <th className={th}>Market</th>
          <th className={th}>Side</th>
          <th className={th}>Type</th>
          <th className={`${th} text-right`}>Price</th>
          <th className={`${th} text-right`}>Filled / Amount</th>
          <th className={`${th} text-right`}>Value</th>
          <th className={`${th} text-right`}>Age</th>
        </tr>
      </thead>
      <tbody>
        {sorted.map((o) => {
          const isBuy = o.trade_type === "BUY";
          const created = o.created_at ? Date.parse(o.created_at) / 1000 : 0;
          return (
            <tr key={o.order_id} className="border-b border-[var(--color-border)]/40">
              <td className={td}>
                <Link
                  to={tradeHref(o.connector_name, o.trading_pair, { kind: "order", id: o.order_id })}
                  className="text-[var(--color-primary)] hover:underline"
                >
                  {o.trading_pair}
                </Link>
              </td>
              <td className={`${td} text-[var(--color-text-muted)]`}>{o.connector_name || "—"}</td>
              <td className={`${td} font-medium ${isBuy ? "text-[var(--color-green)]" : "text-[var(--color-red)]"}`}>
                {o.trade_type || "—"}
              </td>
              <td className={`${td} text-[var(--color-text-muted)]`}>{o.order_type || "—"}</td>
              <td className={`${td} text-right font-mono`}>{formatPriceSig(o.price)}</td>
              <td className={`${td} text-right font-mono`}>
                {o.filled_amount} / {o.amount}
              </td>
              <td className={`${td} text-right font-mono`}>{formatUsd(o.amount * o.price)}</td>
              <td className={`${td} text-right text-[var(--color-text-muted)]`}>
                {created ? formatAge(created) : "—"}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
