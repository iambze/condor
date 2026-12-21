import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Loader2 } from "lucide-react";

import type { HyperliquidHistoricalOrder } from "@/lib/api";
import { formatPriceSig } from "@/lib/formatters";
import { orderHistoryQuery } from "@/lib/orderHistory";
import { HyperliquidWalletForm } from "./HyperliquidWalletForm";

const REFETCH_MS = 60_000;
const PERP_CONNECTOR = "hyperliquid_perpetual";
/** Rows shown at first and added by each "Show more". Display only: the data read is unchanged. */
export const ORDER_HISTORY_PAGE = 50;

function fmtDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fmtSize(v: number): string {
  return v >= 1000 ? v.toLocaleString(undefined, { maximumFractionDigits: 0 }) : String(+v.toPrecision(6));
}

function fmtValue(v: number): string {
  return `$${v.toFixed(v < 1 ? 3 : 2)}`;
}

function directionColor(direction: string): string {
  const d = direction.toLowerCase();
  // Closing a short buys; closing a long sells.
  if (d === "long" || d === "buy" || d === "close short") return "var(--color-green)";
  return "var(--color-red)";
}

function statusColor(status: string): string {
  if (status === "filled" || status === "triggered") return "var(--color-green)";
  if (status === "open") return "var(--color-primary)";
  if (status.toLowerCase().includes("rejected")) return "var(--color-red)";
  return "var(--color-text-muted)";
}

/** Hyperliquid prices a market order at its slippage bound; it reads "Market" there. */
function priceText(o: HyperliquidHistoricalOrder): string {
  return o.type.includes("Market") ? "Market" : formatPriceSig(o.price);
}

interface Props {
  server: string;
  pair: string;
  connector: string;
  active: boolean;
}

/** Hyperliquid's own Order History: one row per order, its latest status, every pair on the wallet. */
export function OrderHistoryTab({ server, pair, connector, active }: Props) {
  const [shown, setShown] = useState(ORDER_HISTORY_PAGE);
  const { data, isLoading, error } = useQuery({
    ...orderHistoryQuery(server),
    enabled: !!server && active,
    refetchInterval: active ? REFETCH_MS : false,
  });

  if (isLoading) {
    return (
      <p className="py-3 text-center text-[var(--color-text-muted)]">
        <Loader2 className="mr-1 inline h-3 w-3 animate-spin" /> Loading order history from Hyperliquid…
      </p>
    );
  }
  if (error) {
    return <p className="py-3 text-center text-[var(--color-red)]">Could not read order history from Hyperliquid</p>;
  }
  if (!data?.address) return <HyperliquidWalletForm server={server} purpose="Orders" />;

  const orders = data.orders;
  if (orders.length === 0) {
    return <p className="py-3 text-center text-[var(--color-text-muted)]">No orders on this wallet</p>;
  }

  const TH = "px-3 py-1.5 font-medium whitespace-nowrap";
  const TD = "px-3 py-1.5 whitespace-nowrap";
  return (
    <div className="overflow-x-auto">
      <p
        data-testid="order-history-summary"
        className="flex gap-4 border-b border-[var(--color-border)] px-3 py-1 text-[10px] text-[var(--color-text-muted)]"
      >
        <span>{orders.length} orders · latest first</span>
        <span className="ml-auto font-mono" title="Hyperliquid wallet">
          {data.address.slice(0, 6)}…{data.address.slice(-4)}
        </span>
      </p>
      <table className="w-full text-[11px]">
        <thead className="sticky top-0 z-[1] bg-[var(--color-surface)]">
          <tr className="border-b border-[var(--color-border)] text-left text-[10px] uppercase tracking-wider text-[var(--color-text-muted)]">
            <th className={TH}>Time</th>
            <th className={TH}>Type</th>
            <th className={TH}>Coin</th>
            <th className={TH}>Direction</th>
            <th className={`${TH} text-right`}>Size</th>
            <th className={`${TH} text-right`}>Filled Size</th>
            <th className={`${TH} text-right`}>Order Value</th>
            <th className={`${TH} text-right`}>Price</th>
            <th className={TH}>Reduce Only</th>
            <th className={TH}>Trigger Conditions</th>
            <th className={TH}>TP/SL</th>
            <th className={TH}>Status</th>
            <th className={`${TH} text-right`}>Order ID</th>
          </tr>
        </thead>
        <tbody>
          {orders.slice(0, shown).map((o) => {
            const onScreen = !!o.trading_pair && o.trading_pair === pair && connector === PERP_CONNECTOR;
            return (
              <tr
                key={String(o.oid)}
                data-testid="order-history-row"
                className={`border-b border-[var(--color-border)]/40 ${onScreen ? "bg-[var(--color-primary-fill)]/5" : ""}`}
              >
                <td className={`${TD} text-[var(--color-text-muted)]`}>{fmtDate(o.time)}</td>
                <td className={TD}>
                  {o.type}
                  {o.tif && o.tif !== "Gtc" && (
                    <span className="ml-1 text-[10px] text-[var(--color-text-muted)]">{o.tif.toUpperCase()}</span>
                  )}
                </td>
                <td className={TD}>
                  {!o.trading_pair || onScreen ? (
                    <span className="text-[var(--color-text)]">{o.coin}</span>
                  ) : (
                    <Link
                      to={`/trade?connector=${PERP_CONNECTOR}&pair=${encodeURIComponent(o.trading_pair)}`}
                      className="text-[var(--color-primary)] hover:underline"
                    >
                      {o.coin}
                    </Link>
                  )}
                </td>
                <td className={TD} style={{ color: directionColor(o.direction) }}>{o.direction}</td>
                <td className={`${TD} text-right font-mono`}>{fmtSize(o.size)}</td>
                <td className={`${TD} text-right font-mono text-[var(--color-text-muted)]`}>{fmtSize(o.filled_size)}</td>
                <td className={`${TD} text-right font-mono`}>{fmtValue(o.value)}</td>
                <td className={`${TD} text-right font-mono text-[var(--color-text-muted)]`}>{priceText(o)}</td>
                <td className={`${TD} text-[var(--color-text-muted)]`}>{o.reduce_only ? "Yes" : "No"}</td>
                <td className={`${TD} text-[var(--color-text-muted)]`}>{o.trigger || "N/A"}</td>
                <td className={`${TD} text-[var(--color-text-muted)]`}>
                  {o.tpsl.length ? o.tpsl.map((c) => `${c.type}: ${c.trigger}`).join(" · ") : "--"}
                </td>
                <td className={TD} style={{ color: statusColor(o.status) }}>{o.status_label}</td>
                <td className={`${TD} text-right font-mono text-[10px] text-[var(--color-text-muted)]`}>{o.oid}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {orders.length > shown && (
        <button
          type="button"
          data-testid="order-history-show-more"
          onClick={() => setShown((n) => n + ORDER_HISTORY_PAGE)}
          className="w-full py-2 text-[11px] font-medium text-[var(--color-primary)] hover:bg-[var(--color-primary-fill)]/5"
        >
          Show more ({Math.min(ORDER_HISTORY_PAGE, orders.length - shown)} of {orders.length - shown} left)
        </button>
      )}
    </div>
  );
}
