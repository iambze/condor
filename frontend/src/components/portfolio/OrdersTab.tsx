import { ListOrdered } from "lucide-react";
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
      <div className="flex flex-col items-center gap-2 py-16 text-[var(--color-text-muted)]">
        <ListOrdered className="h-10 w-10" />
        <p>
          {isLoading
            ? "Loading open orders…"
            : error
              ? "Could not read open orders from the API"
              : "No open orders"}
        </p>
      </div>
    );
  }

  const th =
    "px-4 py-3 text-xs font-medium uppercase tracking-wider text-[var(--color-text-muted)] whitespace-nowrap";
  return (
    <div className="overflow-x-auto rounded-lg border border-[var(--color-border)]">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-[var(--color-border)] bg-[var(--color-surface)]">
            <th className={`${th} text-left`}>Pair</th>
            <th className={`${th} text-left`}>Market</th>
            <th className={`${th} text-left`}>Side</th>
            <th className={`${th} text-left`}>Type</th>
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
              <tr key={o.order_id} className="border-b border-[var(--color-border)]/40 last:border-0">
                <td className="px-4 py-2.5 whitespace-nowrap">
                  <Link
                    to={tradeHref(o.connector_name, o.trading_pair, { kind: "order", id: o.order_id })}
                    className="font-medium text-[var(--color-primary)] hover:underline"
                  >
                    {o.trading_pair}
                  </Link>
                </td>
                <td className="px-4 py-2.5 text-[var(--color-text-muted)] whitespace-nowrap">
                  {o.connector_name || "—"}
                </td>
                <td
                  className={`px-4 py-2.5 font-medium ${isBuy ? "text-[var(--color-green)]" : "text-[var(--color-red)]"}`}
                >
                  {o.trade_type || "—"}
                </td>
                <td className="px-4 py-2.5 text-[var(--color-text-muted)]">{o.order_type || "—"}</td>
                <td className="px-4 py-2.5 text-right font-mono">{formatPriceSig(o.price)}</td>
                <td className="px-4 py-2.5 text-right font-mono whitespace-nowrap">
                  {o.filled_amount} / {o.amount}
                </td>
                <td className="px-4 py-2.5 text-right font-mono">{formatUsd(o.amount * o.price)}</td>
                <td className="px-4 py-2.5 text-right text-[var(--color-text-muted)] whitespace-nowrap">
                  {created ? formatAge(created) : "—"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
