import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Loader2 } from "lucide-react";

import type { HyperliquidHistoricalOrder } from "@/lib/api";
import { formatPriceSig } from "@/lib/formatters";
import { orderHistoryQuery } from "@/lib/orderHistory";
import { zonedParts } from "@/lib/time";
import { SortTh } from "@/components/ui/SortableTh";
import { sortRows, useSort, type SortValue } from "@/lib/tableSort";
import { HyperliquidWalletForm } from "./HyperliquidWalletForm";

const REFETCH_MS = 60_000;
const PERP_CONNECTOR = "hyperliquid_perpetual";
function fmtDate(ms: number): string {
  const d = zonedParts(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.day)}/${pad(d.month)} ${pad(d.hour)}:${pad(d.minute)}:${pad(d.second)}`;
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

type SortKey = "time" | "type" | "coin" | "direction" | "size" | "filled" | "value" | "price" | "status";
const TEXT_KEYS: readonly SortKey[] = ["type", "coin", "direction", "status"];
const GETTERS: Record<SortKey, (o: HyperliquidHistoricalOrder) => SortValue> = {
  time: (o) => o.time,
  type: (o) => o.type,
  coin: (o) => o.coin,
  direction: (o) => o.direction,
  size: (o) => o.size,
  filled: (o) => o.filled_size,
  value: (o) => o.value,
  // A market order has no price of its own (it reads "Market"): it sinks.
  price: (o) => (o.type.includes("Market") ? null : o.price),
  status: (o) => o.status_label,
};

interface Props {
  server: string;
  pair: string;
  connector: string;
  active: boolean;
  /** Only the orders placed since then (epoch ms) — the period the chart shows. */
  sinceMs?: number;
  /** What `sinceMs` reads as ("7D", "all time"), shown with the count. */
  windowLabel?: string;
}

/**
 * Hyperliquid's own Order History: one row per order, its latest status, every
 * pair on the wallet. Hyperliquid returns the latest 2000 orders at most.
 */
export function OrderHistoryTab({ server, pair, connector, active, sinceMs, windowLabel }: Props) {
  const { sort, toggle } = useSort<SortKey>({ key: "time", asc: false }, TEXT_KEYS);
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

  const inWindow = sinceMs === undefined ? data.orders : data.orders.filter((o) => o.time >= sinceMs);
  const orders = sortRows(inWindow, sort, GETTERS);
  if (orders.length === 0) {
    return (
      <p className="py-3 text-center text-[var(--color-text-muted)]">
        {sinceMs === undefined ? "No orders on this wallet" : `No orders in ${windowLabel ?? "this period"}`}
      </p>
    );
  }

  const TH = "px-3 py-1.5 font-medium whitespace-nowrap";
  const TD = "px-3 py-1.5 whitespace-nowrap";
  return (
    <div>
      <p
        data-testid="order-history-summary"
        className="flex gap-4 border-b border-[var(--color-border)] px-3 py-1 text-[10px] text-[var(--color-text-muted)]"
      >
        <span>
          {orders.length} orders{windowLabel ? ` · ${windowLabel}` : ""}
        </span>
        <span className="ml-auto font-mono" title="Hyperliquid wallet">
          {data.address.slice(0, 6)}…{data.address.slice(-4)}
        </span>
      </p>
      <table className="w-full text-[11px]">
        <thead className="sticky top-0 z-[1] bg-[var(--color-surface)]">
          <tr className="border-b border-[var(--color-border)] text-left text-[10px] uppercase tracking-wider text-[var(--color-text-muted)]">
            <SortTh col="time" current={sort.key} asc={sort.asc} onClick={toggle} className={TH}>Time</SortTh>
            <SortTh col="type" current={sort.key} asc={sort.asc} onClick={toggle} className={TH}>Type</SortTh>
            <SortTh col="coin" current={sort.key} asc={sort.asc} onClick={toggle} className={TH}>Coin</SortTh>
            <SortTh col="direction" current={sort.key} asc={sort.asc} onClick={toggle} className={TH}>Direction</SortTh>
            <SortTh col="size" current={sort.key} asc={sort.asc} onClick={toggle} className={TH} align="right">Size</SortTh>
            <SortTh col="filled" current={sort.key} asc={sort.asc} onClick={toggle} className={TH} align="right">Filled Size</SortTh>
            <SortTh col="value" current={sort.key} asc={sort.asc} onClick={toggle} className={TH} align="right">Order Value</SortTh>
            <SortTh col="price" current={sort.key} asc={sort.asc} onClick={toggle} className={TH} align="right">Price</SortTh>
            <th className={TH}>Reduce Only</th>
            <th className={TH}>Trigger Conditions</th>
            <th className={TH}>TP/SL</th>
            <SortTh col="status" current={sort.key} asc={sort.asc} onClick={toggle} className={TH}>Status</SortTh>
            <th className={`${TH} text-right`}>Order ID</th>
          </tr>
        </thead>
        <tbody>
          {orders.map((o) => {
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
    </div>
  );
}
