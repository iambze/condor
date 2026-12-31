import { api, type LiquidPaperResponse } from "@/lib/api";
import type { ExtraLine } from "@/components/executor/types";

export const LIQUID_PAPER_QUERY = "liquid-paper";
export const LIQUID_PAPER_REFETCH_MS = 30_000;

/** One query for the tab, its count and the chart lines: one fetch serves all three. */
export function liquidPaperQuery() {
  return {
    queryKey: [LIQUID_PAPER_QUERY] as const,
    queryFn: () => api.getLiquidPaper(),
    staleTime: LIQUID_PAPER_REFETCH_MS / 2,
    refetchInterval: LIQUID_PAPER_REFETCH_MS,
    // A 403 (not an admin) or no Liquid login just hides the tab: no retry storm.
    retry: false,
  };
}

/** Whether a Liquid symbol base (`VVV`, `xyz:DRAM`) is the market this Trade page shows. */
export function isSameMarket(base: string, connector: string, pair: string): boolean {
  if (!connector.startsWith("hyperliquid")) return false;
  const cut = pair.lastIndexOf("-");
  const pairBase = cut > 0 ? pair.slice(0, cut) : pair;
  return pairBase.toUpperCase() === base.toUpperCase();
}

// Liquid's lines are violet so they never read as a Hummingbot position's.
const LIQUID = "#a78bfa";
const TP = "#22c55e";
const SL = "#ef4444";

/**
 * Entry, TP and SL of the Liquid paper positions on this market, and its resting
 * limit orders. Decorative: no `slot`, so the chart never lets one be dragged.
 */
export function liquidChartLines(
  data: LiquidPaperResponse | undefined,
  connector: string,
  pair: string,
): ExtraLine[] {
  if (!data?.available || data.paper !== true) return [];
  const lines: ExtraLine[] = [];
  for (const p of data.positions ?? []) {
    if (!isSameMarket(p.base, connector, pair)) continue;
    const side = p.side.toUpperCase();
    if (p.entry_price) {
      lines.push({ price: p.entry_price, label: `Liquid ${side} entry`, color: LIQUID, lineStyle: "solid", lineWidth: 2 });
    }
    if (p.take_profit) {
      lines.push({ price: p.take_profit, label: "Liquid TP", color: TP, lineStyle: "dashed" });
    }
    if (p.stop_loss) {
      lines.push({ price: p.stop_loss, label: "Liquid SL", color: SL, lineStyle: "dashed" });
    }
  }
  for (const o of data.orders ?? []) {
    // TP/SL triggers are already drawn from the position above.
    if (o.kind !== "limit" || o.reduce_only || !o.limit_price) continue;
    if (!isSameMarket(o.base, connector, pair)) continue;
    lines.push({ price: o.limit_price, label: `Liquid ${o.side.toUpperCase()} limit`, color: LIQUID, lineStyle: "dotted" });
  }
  return lines;
}

/** The tab's count: open positions and resting orders, as the other tabs count live rows. */
export function liquidCount(data: LiquidPaperResponse | undefined): number | null {
  if (!data?.available || data.paper !== true) return null;
  return (data.positions?.length ?? 0) + (data.orders?.length ?? 0);
}
