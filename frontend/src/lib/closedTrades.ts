import { api, type HyperliquidClosedTrade } from "@/lib/api";

/** Every closed perp trade on the Hyperliquid wallet, all pairs, newest first. */
export const CLOSED_TRADES_QUERY = "hl-closed-trades";
const STALE_MS = 30_000;

/** The query the Closed trades tab and the Portfolio's Trades tile share, so one fetch serves both. */
export function closedTradesQuery(server: string, days = 90) {
  return {
    queryKey: [CLOSED_TRADES_QUERY, server, days] as const,
    queryFn: () => api.getHyperliquidClosedTrades(server, days),
    staleTime: STALE_MS,
  };
}

export function closedTotals(trades: HyperliquidClosedTrade[]) {
  const net = trades.reduce((s, t) => s + t.net_pnl, 0);
  const fees = trades.reduce((s, t) => s + t.fee, 0);
  const wins = trades.filter((t) => t.net_pnl > 0).length;
  return { count: trades.length, net, fees, winRate: trades.length ? wins / trades.length : 0 };
}

/** "1D", "6H", "30D" — the chart range as the closed-trade header reads it. */
export function rangeLabel(seconds: number): string {
  if (seconds < 86400) return `${Math.max(1, Math.round(seconds / 3600))}H`;
  return `${Math.round(seconds / 86400)}D`;
}