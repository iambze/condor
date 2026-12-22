import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Loader2 } from "lucide-react";

import { closedTotals, closedTradesQuery } from "@/lib/closedTrades";
import { zonedParts } from "@/lib/time";
import { SortTh } from "@/components/ui/SortableTh";
import { sortRows, useSort, type SortValue } from "@/lib/tableSort";
import type { HyperliquidClosedTrade as ClosedTrade } from "@/lib/api";
import { HyperliquidWalletForm } from "./HyperliquidWalletForm";
import { formatPriceSig, pnlColor } from "@/lib/formatters";

const REFETCH_MS = 60_000;
const PERP_CONNECTOR = "hyperliquid_perpetual";
function fmtUsd(v: number): string {
  const sign = v < 0 ? "-" : v > 0 ? "+" : "";
  return `${sign}$${Math.abs(v).toFixed(Math.abs(v) < 1 ? 3 : 2)}`;
}

function fmtDate(ms: number): string {
  const d = zonedParts(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.day)}/${pad(d.month)} ${pad(d.hour)}:${pad(d.minute)}`;
}

function fmtSize(v: number): string {
  return v >= 1000 ? v.toLocaleString(undefined, { maximumFractionDigits: 0 }) : String(+v.toPrecision(6));
}

type SortKey = "closed" | "pair" | "side" | "size" | "entry" | "exit" | "pnl" | "fees" | "net";
const TEXT_KEYS: readonly SortKey[] = ["pair", "side"];
const GETTERS: Record<SortKey, (t: ClosedTrade) => SortValue> = {
  closed: (t) => t.time,
  pair: (t) => t.trading_pair,
  side: (t) => t.side,
  size: (t) => t.size,
  entry: (t) => t.entry_price,
  exit: (t) => t.exit_price,
  pnl: (t) => t.closed_pnl,
  fees: (t) => -t.fee, // as shown: a fee is a negative number
  net: (t) => t.net_pnl,
};

interface Props {
  server: string;
  pair: string;
  connector: string;
  active: boolean;
  /** How far back to read. The Portfolio reads a year, for its period tile. */
  days?: number;
  /** Keep only trades closed at or after this time (ms). The Portfolio passes its period's start. */
  sinceMs?: number;
  /** How the window reads in the header and the empty state ("7D"); defaults to "{days} days". */
  windowLabel?: string;
}

export function ClosedTradesTab({ server, pair, connector, active, days = 90, sinceMs, windowLabel }: Props) {
  const { sort, toggle } = useSort<SortKey>({ key: "closed", asc: false }, TEXT_KEYS);
  const { data, isLoading, error } = useQuery({
    ...closedTradesQuery(server, days),
    enabled: !!server && active,
    refetchInterval: active ? REFETCH_MS : false,
  });

  if (isLoading) {
    return (
      <p className="py-3 text-center text-[var(--color-text-muted)]">
        <Loader2 className="mr-1 inline h-3 w-3 animate-spin" /> Loading closed trades from Hyperliquid…
      </p>
    );
  }
  if (error) {
    return <p className="py-3 text-center text-[var(--color-red)]">Could not read closed trades from Hyperliquid</p>;
  }

  if (!data?.address) return <HyperliquidWalletForm server={server} purpose="Closed trades" />;

  const inWindow = sinceMs === undefined ? data.trades : data.trades.filter((t) => t.time >= sinceMs);
  const trades = sortRows(inWindow, sort, GETTERS);
  const windowText = windowLabel ?? `${days} days`;
  if (trades.length === 0) {
    return (
      <p className="py-3 text-center text-[var(--color-text-muted)]">
        No closed trades {windowLabel ? `in ${windowText}` : `in the last ${windowText}`}
      </p>
    );
  }
  const totals = closedTotals(inWindow);

  return (
    <div>
      <p
        data-testid="closed-totals"
        className="flex gap-4 border-b border-[var(--color-border)] px-3 py-1 text-[10px] text-[var(--color-text-muted)]"
      >
        <span>{totals.count} trades · {windowText}</span>
        <span>Win {Math.round(totals.winRate * 100)}%</span>
        <span>
          Net <span style={{ color: pnlColor(totals.net) }}>{fmtUsd(totals.net)}</span>
        </span>
        <span>Fees {fmtUsd(-totals.fees)}</span>
        <span className="ml-auto font-mono" title="Hyperliquid wallet">
          {data.address.slice(0, 6)}…{data.address.slice(-4)}
        </span>
      </p>
      <table className="w-full text-[11px]">
        <thead className="sticky top-0 z-[1] bg-[var(--color-surface)]">
          <tr className="border-b border-[var(--color-border)] text-left text-[10px] uppercase tracking-wider text-[var(--color-text-muted)]">
            <SortTh col="closed" current={sort.key} asc={sort.asc} onClick={toggle}>Closed</SortTh>
            <SortTh col="pair" current={sort.key} asc={sort.asc} onClick={toggle}>Pair</SortTh>
            <SortTh col="side" current={sort.key} asc={sort.asc} onClick={toggle}>Side</SortTh>
            <SortTh col="size" current={sort.key} asc={sort.asc} onClick={toggle} align="right">Size</SortTh>
            <SortTh col="entry" current={sort.key} asc={sort.asc} onClick={toggle} align="right">Entry</SortTh>
            <SortTh col="exit" current={sort.key} asc={sort.asc} onClick={toggle} align="right">Exit</SortTh>
            <SortTh col="pnl" current={sort.key} asc={sort.asc} onClick={toggle} align="right">PnL</SortTh>
            <SortTh col="fees" current={sort.key} asc={sort.asc} onClick={toggle} align="right">Fees</SortTh>
            <SortTh col="net" current={sort.key} asc={sort.asc} onClick={toggle} align="right">Net</SortTh>
          </tr>
        </thead>
        <tbody>
          {trades.map((t) => {
            const onScreen = t.trading_pair === pair && connector === PERP_CONNECTOR;
            return (
              <tr
                key={`${t.coin}-${t.oid}-${t.side}-${t.time}`}
                data-testid="closed-trade-row"
                className={`border-b border-[var(--color-border)]/40 ${onScreen ? "bg-[var(--color-primary-fill)]/5" : ""}`}
              >
                <td className="px-3 py-1.5 text-[var(--color-text-muted)]">{fmtDate(t.time)}</td>
                <td className="px-3 py-1.5">
                  {onScreen ? (
                    <span className="text-[var(--color-text)]">{t.trading_pair}</span>
                  ) : (
                    <Link
                      to={`/trade?connector=${PERP_CONNECTOR}&pair=${encodeURIComponent(t.trading_pair)}`}
                      className="text-[var(--color-primary)] hover:underline"
                    >
                      {t.trading_pair}
                    </Link>
                  )}
                </td>
                <td
                  className="px-3 py-1.5 text-[10px] font-semibold"
                  style={{ color: t.side === "LONG" ? "var(--color-green)" : "var(--color-red)" }}
                >
                  {t.side}
                  {t.liquidation && <span className="ml-1 text-[var(--color-red)]">LIQ</span>}
                </td>
                <td className="px-3 py-1.5 text-right font-mono">{fmtSize(t.size)}</td>
                <td className="px-3 py-1.5 text-right font-mono text-[var(--color-text-muted)]">
                  {formatPriceSig(t.entry_price)}
                </td>
                <td className="px-3 py-1.5 text-right font-mono text-[var(--color-text-muted)]">
                  {formatPriceSig(t.exit_price)}
                </td>
                <td className="px-3 py-1.5 text-right font-mono" style={{ color: pnlColor(t.closed_pnl) }}>
                  {fmtUsd(t.closed_pnl)}
                </td>
                <td className="px-3 py-1.5 text-right font-mono text-[var(--color-text-muted)]">{fmtUsd(-t.fee)}</td>
                <td className="px-3 py-1.5 text-right font-mono font-medium" style={{ color: pnlColor(t.net_pnl) }}>
                  {fmtUsd(t.net_pnl)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
