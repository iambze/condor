import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Loader2 } from "lucide-react";

import { api, type HyperliquidClosedTrade } from "@/lib/api";
import { formatPriceSig, pnlColor } from "@/lib/formatters";

/** Every closed perp trade on the Hyperliquid wallet, all pairs, newest first. */
export const CLOSED_TRADES_QUERY = "hl-closed-trades";
const REFETCH_MS = 60_000;
const PERP_CONNECTOR = "hyperliquid_perpetual";

function fmtUsd(v: number): string {
  const sign = v < 0 ? "-" : v > 0 ? "+" : "";
  return `${sign}$${Math.abs(v).toFixed(Math.abs(v) < 1 ? 3 : 2)}`;
}

function fmtDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtSize(v: number): string {
  return v >= 1000 ? v.toLocaleString(undefined, { maximumFractionDigits: 0 }) : String(+v.toPrecision(6));
}

export function closedTotals(trades: HyperliquidClosedTrade[]) {
  const net = trades.reduce((s, t) => s + t.net_pnl, 0);
  const fees = trades.reduce((s, t) => s + t.fee, 0);
  const wins = trades.filter((t) => t.net_pnl > 0).length;
  return { count: trades.length, net, fees, winRate: trades.length ? wins / trades.length : 0 };
}

interface Props {
  server: string;
  pair: string;
  connector: string;
  active: boolean;
}

export function ClosedTradesTab({ server, pair, connector, active }: Props) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState("");
  const { data, isLoading, error } = useQuery({
    queryKey: [CLOSED_TRADES_QUERY, server],
    queryFn: () => api.getHyperliquidClosedTrades(server),
    enabled: !!server && active,
    refetchInterval: active ? REFETCH_MS : false,
    staleTime: REFETCH_MS / 2,
  });
  const save = useMutation({
    mutationFn: (address: string) => api.setHyperliquidWallet(server, address),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [CLOSED_TRADES_QUERY, server] }),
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

  if (!data?.address) {
    return (
      <form
        data-testid="hl-wallet-form"
        className="mx-auto flex max-w-lg flex-col gap-2 p-3 text-[11px]"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(draft.trim());
        }}
      >
        <p className="text-[var(--color-text-muted)]">
          Closed trades are read from Hyperliquid with your <b>public</b> wallet address (the main account,
          not the API wallet). It is stored on this server, not a secret.
        </p>
        <div className="flex gap-2">
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="0x…"
            className="flex-1 rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 font-mono"
          />
          <button
            type="submit"
            disabled={save.isPending || !/^0x[0-9a-fA-F]{40}$/.test(draft.trim())}
            className="rounded bg-[var(--color-primary-fill)] px-3 py-1 font-medium text-white disabled:opacity-40"
          >
            Save
          </button>
        </div>
        {save.error && <p className="text-[var(--color-red)]">{(save.error as Error).message}</p>}
      </form>
    );
  }

  const trades = data.trades;
  if (trades.length === 0) {
    return <p className="py-3 text-center text-[var(--color-text-muted)]">No closed trades in the last 90 days</p>;
  }
  const totals = closedTotals(trades);

  return (
    <div>
      <p
        data-testid="closed-totals"
        className="flex gap-4 border-b border-[var(--color-border)] px-3 py-1 text-[10px] text-[var(--color-text-muted)]"
      >
        <span>{totals.count} trades · 90 days</span>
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
            <th className="px-3 py-1.5 font-medium">Closed</th>
            <th className="px-3 py-1.5 font-medium">Pair</th>
            <th className="px-3 py-1.5 font-medium">Side</th>
            <th className="px-3 py-1.5 font-medium text-right">Size</th>
            <th className="px-3 py-1.5 font-medium text-right">Entry</th>
            <th className="px-3 py-1.5 font-medium text-right">Exit</th>
            <th className="px-3 py-1.5 font-medium text-right">PnL</th>
            <th className="px-3 py-1.5 font-medium text-right">Fees</th>
            <th className="px-3 py-1.5 font-medium text-right">Net</th>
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
