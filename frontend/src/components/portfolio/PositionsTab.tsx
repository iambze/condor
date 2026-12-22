import { ArrowRight, Loader2 } from "lucide-react";
import { useMemo, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";

import { SortTh } from "@/components/ui/SortableTh";
import { sortRows, useSort, type SortValue } from "@/lib/tableSort";
import { feeAmount, lpStateStyle, rangeFraction, type LpPosition } from "@/components/dex/lp-position";
import { type ConsolidatedPosition } from "@/lib/api";
import { formatPnl, formatPriceSig, formatUsd, pnlColor } from "@/lib/formatters";
import { tradeHref } from "@/lib/chartFocus";

/** The quote a hold's numbers are denominated in — its pair's, as elsewhere. */
function quoteOf(pair: string): string {
  return pair.split("-")[1] || "USDT";
}

/**
 * A size, in base units.
 *
 * Never converted: a position of 40 SOL is 40 SOL whatever currency the header
 * above it is reading in, and running it through a rate would make it a value.
 */
function formatSize(val: number): string {
  const abs = Math.abs(val);
  if (abs === 0) return "0";
  if (abs < 0.0001) return val.toExponential(2);
  return val.toLocaleString("en-US", { maximumFractionDigits: abs >= 1 ? 4 : 6 });
}

/**
 * LONG is green, SHORT is red, and an empty side is not guessed at.
 *
 * A bot row's side arrives as `TradeType.SELL` — a Python enum stringified on
 * its way through `positions_summary` — so the token after the dot is what is
 * actually being reported. It is shown as the API named it rather than
 * translated into LONG/SHORT: a spot hold is not a perp.
 */
function sideStyle(side: string): { label: string; color: string; bg: string } | null {
  const upper = (side ?? "").split(".").pop()!.toUpperCase();
  if (upper === "LONG" || upper === "BUY") {
    return { label: upper, color: "var(--color-green)", bg: "rgba(34,197,94,0.14)" };
  }
  if (upper === "SHORT" || upper === "SELL") {
    return { label: upper, color: "var(--color-red)", bg: "rgba(239,68,68,0.14)" };
  }
  return null;
}

/** Which executors or which bot put this hold on — the only attribution the API gives. */
function sourceLabel(pos: ConsolidatedPosition): string {
  if (pos.source === "bot") return pos.source_name || pos.controller_id || "bot";
  if (pos.source === "exchange") return "Exchange";
  const n = pos.executor_count ?? 0;
  return `${n} executor${n === 1 ? "" : "s"}`;
}

const TH = "px-4 py-2.5 text-left text-[11px] font-medium uppercase tracking-wider text-[var(--color-text-muted)]";
const THR = `${TH} text-right`;
const TD = "px-4 py-2.5";
// The Trade pane's dense cells.
const CTH = "px-3 py-1.5 text-left text-[10px] font-medium uppercase tracking-wider text-[var(--color-text-muted)] whitespace-nowrap";
const CTHR = `${CTH} text-right`;
const CTD = "px-3 py-1.5 whitespace-nowrap";
const CTDR = `${CTD} text-right font-mono tabular-nums`;

/** A section's title row inside the pane, in the style of its info strips. */
function SectionStrip({ title, note }: { title: string; note: string }) {
  return (
    <div className="flex gap-4 border-b border-[var(--color-border)] px-3 py-1 text-[10px] text-[var(--color-text-muted)]">
      <span className="font-semibold uppercase tracking-wider text-[var(--color-text)]">{title}</span>
      <span className="ml-auto">{note}</span>
    </div>
  );
}

/** Where a hold's row leads: its market on `/trade`, framed on the position. */
function holdHref(pos: ConsolidatedPosition): string {
  return tradeHref(
    pos.connector_name,
    pos.trading_pair,
    pos.position_side ? { kind: "position", side: pos.position_side } : undefined,
  );
}

interface HoldsTableProps {
  holds: ConsolidatedPosition[];
  formatValue: (val: number, quote: string) => string;
  formatPnlValue: (val: number, quote: string) => string;
  /** The Trade pane's dense rows instead of the Portfolio page's. */
  compact?: boolean;
  /** Replaces the default click (open the hold on `/trade`). */
  onRowClick?: (pos: ConsolidatedPosition) => void;
  /** Rows whose pair is a link to its market — the Trade pane's other markets. */
  linkPair?: (pos: ConsolidatedPosition) => boolean;
  isSelected?: (pos: ConsolidatedPosition) => boolean;
  /** The last cell; the Portfolio page shows an arrow there. */
  renderActions?: (pos: ConsolidatedPosition) => ReactNode;
  rowTestId?: (pos: ConsolidatedPosition) => string;
}

type HoldSortKey = "default" | "pair" | "side" | "size" | "entry" | "mark" | "pnl" | "realized" | "fees" | "lev" | "source";
const HOLD_TEXT_KEYS: readonly HoldSortKey[] = ["pair", "side", "source"];
const HOLD_GETTERS: Partial<Record<HoldSortKey, (p: ConsolidatedPosition) => SortValue>> = {
  // A market is its pair, then where it trades.
  pair: (p) => `${p.trading_pair} ${p.connector_name}`,
  side: (p) => p.position_side,
  size: (p) => p.amount ?? 0,
  entry: (p) => p.entry_price ?? 0,
  mark: (p) => p.current_price ?? 0,
  pnl: (p) => p.unrealized_pnl ?? 0,
  realized: (p) => p.realized_pnl ?? 0,
  fees: (p) => Math.abs(p.cum_fees ?? 0),
  lev: (p) => p.leverage ?? 0,
  source: (p) => sourceLabel(p),
};

/**
 * The holds table, shared by the Portfolio's Positions tab and the Trade
 * page's bottom pane so a position reads the same in both. Each page keeps
 * its own row behaviour: Portfolio opens the market, Trade frames the
 * position on the chart and can clear it.
 */
export function HoldsTable({
  holds,
  formatValue,
  formatPnlValue,
  compact = false,
  onRowClick,
  linkPair,
  isSelected,
  renderActions,
  rowTestId,
}: HoldsTableProps) {
  const navigate = useNavigate();
  // "default" has no getter: the rows keep the order the page gave them until a header is clicked.
  const { sort, toggle } = useSort<HoldSortKey>({ key: "default", asc: false }, HOLD_TEXT_KEYS);
  const rows = useMemo(() => sortRows(holds, sort, HOLD_GETTERS), [holds, sort]);
  const th = compact ? CTH : TH;
  const thr = compact ? `${th} text-right` : THR;
  const td = compact ? CTD : TD;
  const tdr = `${td} text-right font-mono tabular-nums`;
  return (
    <table className={`w-full ${compact ? "text-[11px]" : "text-sm"}`}>
      <thead className={compact ? "sticky top-0 z-[1] bg-[var(--color-surface)]" : undefined}>
        <tr className="border-b border-[var(--color-border)] bg-[var(--color-surface)]">
          <SortTh col="pair" current={sort.key} asc={sort.asc} onClick={toggle} className={th}>Pair</SortTh>
          <SortTh col="side" current={sort.key} asc={sort.asc} onClick={toggle} className={th}>Side</SortTh>
          <SortTh col="size" current={sort.key} asc={sort.asc} onClick={toggle} className={thr} align="right">Size</SortTh>
          <SortTh col="entry" current={sort.key} asc={sort.asc} onClick={toggle} className={thr} align="right">Entry</SortTh>
          <SortTh col="mark" current={sort.key} asc={sort.asc} onClick={toggle} className={thr} align="right">Mark</SortTh>
          <SortTh col="pnl" current={sort.key} asc={sort.asc} onClick={toggle} className={thr} align="right">Unrl PnL</SortTh>
          <SortTh col="realized" current={sort.key} asc={sort.asc} onClick={toggle} className={thr} align="right">Realized</SortTh>
          <SortTh col="fees" current={sort.key} asc={sort.asc} onClick={toggle} className={thr} align="right">Fees</SortTh>
          <SortTh col="lev" current={sort.key} asc={sort.asc} onClick={toggle} className={thr} align="right">Lev</SortTh>
          <SortTh col="source" current={sort.key} asc={sort.asc} onClick={toggle} className={th}>Source</SortTh>
          <th className="w-8" />
        </tr>
      </thead>
      <tbody>
        {rows.map((pos, i) => {
          const quote = quoteOf(pos.trading_pair);
          const side = sideStyle(pos.position_side);
          const pnl = pos.unrealized_pnl ?? 0;
          const realized = pos.realized_pnl ?? 0;
          const selected = isSelected?.(pos) ?? false;
          const asLink = linkPair?.(pos) ?? false;
          return (
            <tr
              key={`${pos.source}-${pos.connector_name}-${pos.trading_pair}-${pos.position_side}-${pos.controller_id}-${i}`}
              data-hold-row
              data-testid={rowTestId?.(pos)}
              onClick={() => (onRowClick ? onRowClick(pos) : navigate(holdHref(pos)))}
              className={`group cursor-pointer border-b border-[var(--color-border)]/40 transition-colors last:border-0 hover:bg-[var(--color-surface-hover)] ${
                selected ? "bg-[var(--color-primary-fill)]/10" : ""
              }`}
            >
              <td className={td}>
                <div className="flex items-center gap-1.5">
                  {asLink ? (
                    <Link
                      to={holdHref(pos)}
                      onClick={(e) => e.stopPropagation()}
                      className="font-medium text-[var(--color-primary)] hover:underline"
                    >
                      {pos.trading_pair}
                    </Link>
                  ) : (
                    <span className="font-medium">{pos.trading_pair}</span>
                  )}
                  {pos.pool_scoped === false && (
                    <span
                      className="rounded border border-[var(--color-border)] px-1 py-0.5 text-[9px] text-[var(--color-text-muted)]"
                      title="Held from a swap, which the aggregator routed itself — this is a position in the pair, not in this pool."
                    >
                      any pool
                    </span>
                  )}
                </div>
                <div className={`${compact ? "text-[10px]" : "text-xs"} text-[var(--color-text-muted)]`}>
                  {pos.connector_name}
                </div>
              </td>
              <td className={td}>
                {side ? (
                  <span
                    className="rounded px-1.5 py-0.5 text-[10px] font-bold"
                    style={{ color: side.color, backgroundColor: side.bg }}
                  >
                    {side.label}
                  </span>
                ) : (
                  <span className="text-[var(--color-text-muted)]">—</span>
                )}
              </td>
              <td className={tdr}>{formatSize(pos.amount ?? 0)}</td>
              <td className={`${tdr} text-[var(--color-text-muted)]`}>
                {formatValue(pos.entry_price ?? 0, quote)}
              </td>
              <td className={tdr}>{formatValue(pos.current_price ?? 0, quote)}</td>
              <td className={tdr} style={{ color: pnlColor(pnl) }}>
                {formatPnlValue(pnl, quote)}
              </td>
              <td className={tdr} style={{ color: pnlColor(realized) }}>
                {formatPnlValue(realized, quote)}
              </td>
              <td className={`${tdr} text-[var(--color-text-muted)]`}>
                {formatValue(Math.abs(pos.cum_fees ?? 0), quote)}
              </td>
              <td className={`${tdr} text-[var(--color-text-muted)]`}>
                {/* `1x` on a spot hold reads like a claim about margin. */}
                {(pos.leverage ?? 0) > 1 ? `${pos.leverage}x` : "—"}
              </td>
              <td
                className={`${td} ${compact ? "text-[10px]" : "text-xs"} text-[var(--color-text-muted)]`}
                title={pos.executor_ids?.join(", ") || undefined}
              >
                {sourceLabel(pos)}
              </td>
              <td className="px-2 text-right">
                {renderActions ? (
                  renderActions(pos)
                ) : (
                  <ArrowRight className="h-3.5 w-3.5 text-[var(--color-text-muted)] opacity-0 transition-opacity group-hover:opacity-100" />
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

interface Props {
  holds: ConsolidatedPosition[];
  lpPositions: LpPosition[];
  lpLabel: (pos: LpPosition) => string;
  isLoading: boolean;
  /** Page-level rate conversion, so a row reads in the header's currency. */
  convert: (value: number, quote: string) => { value: number; converted: boolean };
  formatValue: (val: number, quote: string) => string;
  formatPnlValue: (val: number, quote: string) => string;
}

/**
 * What you are *in*, as opposed to what you hold — the other half of `/portfolio`.
 *
 * The Assets tab beside this one answers "what is it worth"; this answers "what
 * did I pay for it, who opened it, and is it still earning". Holds (perp and
 * spot, from executors and from bot controllers) sit above liquidity ranges,
 * because a hold moves against you and a range merely stops paying.
 *
 * Every row is read-only and deep-links to the surface that owns its actions —
 * `/trade` for a hold, the pool's workspace for a range. Nothing here closes,
 * clears or stops anything, which is what makes the tab safe to leave open.
 */
export function PositionsTab({
  holds,
  lpPositions,
  lpLabel,
  isLoading,
  convert,
  formatValue,
  formatPnlValue,
}: Props) {
  const navigate = useNavigate();

  // Biggest first: the row worth looking at is the one with the most in it, and
  // it is only comparable across pairs once every notional is in one currency.
  const sortedHolds = useMemo(() => {
    return [...holds].sort(
      (a, b) =>
        Math.abs(convert(b.notional_value ?? 0, quoteOf(b.trading_pair)).value) -
        Math.abs(convert(a.notional_value ?? 0, quoteOf(a.trading_pair)).value),
    );
  }, [holds, convert]);

  if (isLoading && !holds.length && !lpPositions.length) {
    return (
      <p className="py-3 text-center text-[var(--color-text-muted)]">
        <Loader2 className="mr-1 inline h-3 w-3 animate-spin" /> Loading positions…
      </p>
    );
  }

  // An empty tab the user deliberately clicked has to say it is empty. The /dex
  // strip renders `null` because nobody asked for it; this one was asked for.
  if (!sortedHolds.length && !lpPositions.length) {
    return (
      <p className="py-3 text-center text-[var(--color-text-muted)]">
        No open positions. A position appears here when an executor or bot opens one.{" "}
        <button onClick={() => navigate("/trade")} className="text-[var(--color-primary)] hover:underline">
          Open the trade workspace
        </button>
      </p>
    );
  }

  // The Trade pane's dense rows: the Portfolio shows this tab in the same pane.
  return (
    <div>
      {/* ── Holds ── */}
      {sortedHolds.length > 0 && (
        <div>
          <SectionStrip
            title="Holds"
            /* Load-bearing, not decoration: this is the honest scope of the data. */
            note="Opened by Condor's executors and bots"
          />
          <HoldsTable compact holds={sortedHolds} formatValue={formatValue} formatPnlValue={formatPnlValue} />
        </div>
      )}

      {/* ── Liquidity ── */}
      {lpPositions.length > 0 && (
        <div>
          <SectionStrip
            title="Liquidity"
            note={`${lpPositions.length} open range${lpPositions.length === 1 ? "" : "s"}`}
          />

          <div>
            <table className="w-full text-[11px]">
              <thead>
                <tr className="border-b border-[var(--color-border)]">
                  <th className={CTH}>Pool</th>
                  <th className={CTH}>State</th>
                  <th className={CTH}>Range</th>
                  <th className={CTHR}>Value</th>
                  <th className={CTHR}>Fees</th>
                  <th className={CTHR}>PnL</th>
                  <th className="w-8" />
                </tr>
              </thead>
              <tbody>
                {lpPositions.map((pos) => {
                  const state = lpStateStyle(pos.state);
                  const fraction = rangeFraction(pos, pos.currentPrice);
                  return (
                    <tr
                      key={pos.id}
                      data-lp-row
                      onClick={() => navigate(`/dex/${pos.network}/${pos.poolAddress}`)}
                      className="group cursor-pointer border-b border-[var(--color-border)]/40 transition-colors last:border-0 hover:bg-[var(--color-surface-hover)]"
                    >
                      <td className={CTD}>
                        <div className="font-medium">{lpLabel(pos)}</div>
                        <div className="text-[10px] text-[var(--color-text-muted)]">
                          {pos.provider || pos.network}
                        </div>
                      </td>
                      <td className={CTD}>
                        <span
                          className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                          style={{ color: state.color, backgroundColor: state.bg }}
                        >
                          {state.label}
                        </span>
                      </td>
                      <td className={CTD}>
                        {/* The same marker the pool workspace draws: a range you are
                            95% through is one swap from earning nothing. */}
                        <span className="relative block h-1 w-24 overflow-hidden rounded-full bg-[var(--color-border)]">
                          {fraction !== null && (
                            <span
                              className="absolute top-1/2 h-2 w-0.5 -translate-y-1/2 rounded-full"
                              style={{
                                left: `calc(${fraction * 100}% - 1px)`,
                                backgroundColor: state.color,
                              }}
                            />
                          )}
                        </span>
                        {/* A range bound is a pool price, not a portfolio value, so
                            it stays in the pair's own quote. */}
                        <span className="mt-1 block font-mono text-[10px] tabular-nums text-[var(--color-text-muted)]">
                          {formatPriceSig(pos.lowerPrice)}–{formatPriceSig(pos.upperPrice)}
                        </span>
                      </td>
                      <td className={CTDR}>
                        {pos.valueQuote === null ? "—" : formatUsd(pos.valueQuote)}
                      </td>
                      <td className={`${CTDR} text-[var(--color-text-muted)]`}>
                        {pos.feesQuote === null ? "—" : feeAmount(pos.feesQuote)}
                      </td>
                      <td className={CTDR} style={{ color: pnlColor(pos.pnl) }}>
                        {formatPnl(pos.pnl)}
                      </td>
                      <td className="px-2 text-right">
                        <ArrowRight className="h-3.5 w-3.5 text-[var(--color-text-muted)] opacity-0 transition-opacity group-hover:opacity-100" />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
