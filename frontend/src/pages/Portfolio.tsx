import { useQuery, useQueryClient, keepPreviousData } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Wallet,
  BarChart3,
  Layers,
  ArrowUpRight,
  ArrowDownRight,
  Trash2,
} from "lucide-react";
import { useState, useEffect, useMemo, useCallback } from "react";
import { useSearchParams } from "react-router-dom";

import { ChartState } from "@/components/charts/ChartState";
import { NoServerCard } from "@/components/NoServerCard";
import { PeriodMenu } from "@/components/ui/PeriodMenu";
import { OrdersTab } from "@/components/portfolio/OrdersTab";
import { PositionsTab } from "@/components/portfolio/PositionsTab";
import { WatchOnlyAddForm } from "@/components/portfolio/WatchOnlyAccounts";
import { useDeleteWatchOnly } from "@/hooks/useDeleteWatchOnly";
import { ClosedTradesTab } from "@/components/trade/ClosedTradesTab";
import { OrderHistoryTab } from "@/components/trade/OrderHistoryTab";
import { PaneTabBar, PaneToggleBar } from "@/components/trade/PaneChrome";
import { PORTFOLIO_PANE_KEY, PORTFOLIO_VIEW_KEY, TOP_HOLDINGS_KEY } from "@/lib/sessionState";
import { useLpPositions } from "@/hooks/useLpPositions";
import { useRates } from "@/hooks/useRates";
import { useServer } from "@/hooks/useServer";
import { useCondorWebSocket } from "@/hooks/useWebSocket";
import {
  api,
  type AgentSummary,
  type BalanceItem,
  type ConnectorBalance,
  type ExecutorPeriodSummary,
  type HyperliquidClosedTrade,
  type PortfolioHistoryPoint,
  type PortfolioHistoryResponse,
} from "@/lib/api";
import { pnlColor, formatCurrency, formatCurrencyPnl, formatCurrencyVolume, isExecutorActive } from "@/lib/formatters";
import { ACTIVE_ORDERS_REFETCH_MS } from "@/lib/activeOrders";
import { closedTotals, closedTradesQuery } from "@/lib/closedTrades";
import { agentsQuery, EXECUTORS_REFETCH_MS, executorsQuery } from "@/lib/queryClient";
import { getThemeColors } from "@/lib/theme-colors";
import { tz } from "@/lib/time";

// ── Formatters ──

function formatAmount(val: number) {
  if (val === 0) return "0";
  if (Math.abs(val) >= 1_000_000) return (val / 1_000_000).toFixed(2) + "M";
  if (Math.abs(val) >= 10_000) return (val / 1_000).toFixed(1) + "K";
  if (Math.abs(val) < 0.001) return val.toExponential(2);
  return val.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

function formatTokenPrice(val: number, symbol = "$") {
  if (val === 0) return "-";
  if (val >= 1000) return symbol + val.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (val >= 1) return symbol + val.toFixed(2);
  if (val >= 0.01) return symbol + val.toFixed(4);
  return symbol + val.toExponential(2);
}

// ── Chart Colors ──

function getChartColors() {
  const tc = getThemeColors();
  return [
    "#d4a845", // gold
    tc.green,   // green (theme-aware)
    "#6366f1", // indigo
    tc.red,     // red (theme-aware)
    "#06b6d4", // cyan
    "#8b5cf6", // violet
    "#ec4899", // pink
    "#14b8a6", // teal
    "#f97316", // orange
    "#a78bfa", // light violet
  ];
}

// ── KPI helpers ──

/** The API's range keys (URL `period` too); the labels are what the menu shows. */
const TIME_PERIODS = ["12H", "1D", "1W", "1M", "6M", "ALL"] as const;
type TimePeriod = (typeof TIME_PERIODS)[number];
const DEFAULT_PERIOD: TimePeriod = "1W";
const PERIOD_LABELS: Record<TimePeriod, string> = {
  "12H": "12h",
  "1D": "24h",
  "1W": "7D",
  "1M": "30D",
  "6M": "6M",
  ALL: "All",
};
function periodLabel(p: string): string {
  return PERIOD_LABELS[p as TimePeriod] ?? p;
}
/** The period as it reads inside a sentence ("3 in 7D", "3 in all time"). */
function periodPhrase(p: string): string {
  return p === "ALL" ? "all time" : periodLabel(p);
}
function isTimePeriod(p: string | null): p is TimePeriod {
  return !!p && (TIME_PERIODS as readonly string[]).includes(p);
}
type StoredView = { period?: TimePeriod; metric?: ChartMetric; stacked?: boolean };

/** What the chart was last set to on this device (period, metric, stacked). */
function readStoredView(): StoredView {
  try {
    const v = JSON.parse(localStorage.getItem(PORTFOLIO_VIEW_KEY) ?? "null");
    if (!v || typeof v !== "object") return {};
    return {
      period: isTimePeriod(v.period) ? v.period : undefined,
      metric: v.metric === "value" || v.metric === "pnl" || v.metric === "realized" ? v.metric : undefined,
      stacked: typeof v.stacked === "boolean" ? v.stacked : undefined,
    };
  } catch {
    return {};
  }
}

function writeStoredView(patch: StoredView) {
  try {
    localStorage.setItem(PORTFOLIO_VIEW_KEY, JSON.stringify({ ...readStoredView(), ...patch }));
  } catch { /* storage off */ }
}

/** Windows short enough that the chart's axis reads in hours. */
const INTRADAY_PERIODS: readonly string[] = ["12H", "1D"];

/** Window length of each period, in seconds (mirrors PORTFOLIO_HISTORY_RANGES). */
const PERIOD_SECONDS: Record<string, number> = {
  "12H": 43200,
  "1D": 86400,
  "1W": 604800,
  "1M": 2592000,
  "6M": 15552000,
  ALL: 315360000,
};

/** The Trades tile reads a year of closed trades and keeps the period's. */
const CLOSED_TRADES_DAYS = 365;

/** Start (ms) of the last `period`. */
function periodStartMs(period: string, nowMs = Date.now()) {
  return nowMs - (PERIOD_SECONDS[period] ?? 604800) * 1000;
}

/** Closed trades whose close falls on or after `sinceMs`. */
function tradesSince(trades: HyperliquidClosedTrade[], sinceMs: number) {
  return trades.filter((t) => t.time >= sinceMs);
}

/** Warmed on page load; the others are fetched when picked. */
const PREFETCH_PERIODS = ["1D", "1W", "1M"] as const;

// ── Unified Dashboard Strip ──

/**
 * Whether a tile's query has an answer *for this server*.
 *
 * A tile used to read only `data`, so a failed request folded to `0 bots,
 * +$0.00` — an outage reading as an idle account — and, under
 * `keepPreviousData`, a server switch showed the previous server's counts
 * until the new ones landed (FP-10). A tile with no answer reads "—".
 */
type TileState = "ok" | "loading" | "error";

function tileState(query: { data: unknown; isError: boolean; isPlaceholderData?: boolean }): TileState {
  if (query.isPlaceholderData) return query.isError ? "error" : "loading";
  if (query.data === undefined) return query.isError ? "error" : "loading";
  // A route that reports an unreachable trading server in band (the bots page
  // does) resolves with `server_online: false` and empty lists — a failure
  // that `isError` never sees, and that would read as "0 bots".
  if (isOffline(query.data)) return "error";
  return "ok";
}

/** The in-band "the trading server did not answer" of a 200 response. */
function isOffline(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { server_online?: unknown }).server_online === false
  );
}

/** The details line of a tile that has nothing to report. */
const tileGap = (state: TileState, what: string) =>
  state === "error" ? `Could not load ${what}` : `Loading ${what}…`;

function KpiCell({
  label,
  mainValue,
  pnl,
  pnlTitle,
  details,
  currencySymbol,
  className = "",
}: {
  label: string;
  mainValue: string | number;
  pnl?: number;
  /** What the figure beside the headline measures, where "PnL" would mislead. */
  pnlTitle?: string;
  details: string;
  currencySymbol?: string;
  className?: string;
}) {
  return (
    <div className={`flex-1 bg-[var(--color-surface)] px-4 py-3 min-w-0 sm:px-5 ${className}`}>
      <span className="text-[11px] uppercase tracking-wider font-medium text-[var(--color-text-muted)]">{label}</span>
      {/* Wraps instead of overflowing: in a narrow cell the PnL drops below the
          value rather than bleeding into the neighbouring KPI cell. */}
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 mt-1">
        <span className="text-2xl font-bold tabular-nums tracking-tight leading-none whitespace-nowrap">{mainValue}</span>
        {pnl !== undefined && pnl !== null && (
          <span className="inline-flex items-center gap-0.5 text-sm tabular-nums font-semibold whitespace-nowrap"
            title={pnlTitle}
            style={{ color: pnl >= 0 ? "var(--color-green)" : "var(--color-red)" }}>
            {pnl >= 0 ? <ArrowUpRight className="h-3.5 w-3.5" /> : <ArrowDownRight className="h-3.5 w-3.5" />}
            {formatCurrencyPnl(pnl, currencySymbol || "$")}
          </span>
        )}
      </div>
      <div className="text-xs text-[var(--color-text-muted)] mt-1 truncate" title={details}>{details}</div>
    </div>
  );
}

function DashboardStrip({
  totalUsd,
  totalTokens,
  connectorCount,
  portfolioPnl,
  botCount,
  controllerCount,
  botPnl,
  botVolume,
  botConverted,
  botsState,
  activeExecutorCount,
  executorsState,
  execStats,
  execStatsFailed,
  agents,
  agentsState,
  period,
  closedTrades,
  closedTradesAddress,
  closedTradesState,
  convertFromUsd,
  currencySymbol,
}: {
  totalUsd: number;
  totalTokens: number;
  connectorCount: number;
  portfolioPnl: number | null;
  botCount: number;
  controllerCount: number;
  botPnl: number;
  botVolume: number;
  /** False when a controller's quote had no rate: the two sums above then hold
   *  that controller's amounts in its own currency, and the tile says so. */
  botConverted: boolean;
  botsState: TileState;
  activeExecutorCount: number;
  executorsState: TileState;
  execStats: ExecutorPeriodSummary | undefined;
  /** The period summary errored: say so, rather than "Loading…" for ever. */
  execStatsFailed: boolean;
  agents: AgentSummary[];
  agentsState: TileState;
  period: string;
  /** Closed Hyperliquid trades already cut to the period. */
  closedTrades: HyperliquidClosedTrade[];
  /** Empty when no wallet is set: there is then nothing to read trades from. */
  closedTradesAddress: string;
  closedTradesState: TileState;
  convertFromUsd: (val: number) => number;
  currencySymbol: string;
}) {
  const trades = closedTotals(closedTrades);
  const tradesReady = closedTradesState === "ok" && !!closedTradesAddress;
  const activeAgents = agents.filter((a) => a.status === "running" || a.status === "active");
  const agentPnl = agents.reduce((s, a) => s + (a.latest_session_pnl ?? 0), 0);
  const agentSessions = agents.reduce((s, a) => s + (a.session_count ?? 0), 0);

  return (
    <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden">
      {/* Two by two on a phone, where four tiles in a row overprinted each
          other (UX review); one row from sm up. The 1px gap over the border
          colour draws the grid lines that divide-x draws in the row. */}
      <div className="grid grid-cols-2 gap-px bg-[var(--color-border)] sm:flex sm:items-stretch sm:gap-0 sm:divide-x sm:divide-[var(--color-border)]">
        <KpiCell
          label="Portfolio"
          mainValue={formatCurrency(convertFromUsd(totalUsd), currencySymbol)}
          pnl={portfolioPnl != null ? convertFromUsd(portfolioPnl) : undefined}
          // A change in *value*, not a PnL: a deposit moves it as much as a trade.
          pnlTitle={`Change in portfolio value over ${periodPhrase(period)}, deposits and withdrawals included`}
          details={`${totalTokens} assets · ${connectorCount} connector${connectorCount !== 1 ? "s" : ""}`}
          currencySymbol={currencySymbol}
        />

        <KpiCell
          label="Bots"
          mainValue={botsState === "ok" ? botCount : "—"}
          pnl={botsState === "ok" ? botPnl : undefined}
          details={
            botsState === "ok"
              ? `${controllerCount} controller${controllerCount !== 1 ? "s" : ""} · vol ${formatCurrencyVolume(botVolume, currencySymbol)}${botConverted ? "" : " ⚠"}`
              : tileGap(botsState, "bots")
          }
          currencySymbol={currencySymbol}
        />

        <KpiCell
          label="Executors"
          mainValue={executorsState === "ok" ? `${activeExecutorCount} active` : "—"}
          pnl={execStats ? convertFromUsd(execStats.pnl) : undefined}
          details={
            execStats
              ? `${execStats.count} in ${periodPhrase(period)} · vol ${formatCurrencyVolume(convertFromUsd(execStats.volume), currencySymbol)}${execStats.converted ? "" : " ⚠"}`
              : execStatsFailed
                ? `Could not load ${periodPhrase(period)}`
                : `Loading ${periodPhrase(period)}…`
          }
          currencySymbol={currencySymbol}
        />

        <KpiCell
          label="Agents"
          mainValue={agentsState === "ok" ? activeAgents.length : "—"}
          pnl={agentsState === "ok" ? convertFromUsd(agentPnl) : undefined}
          details={
            agentsState === "ok"
              ? `${agents.length} total · ${agentSessions} session${agentSessions !== 1 ? "s" : ""}`
              : tileGap(agentsState, "agents")
          }
          currencySymbol={currencySymbol}
        />

        {/* ── Trades ──
            Where the period selector stood: the chart's menu picks the period
            now, and the closed trades over it are what the strip lacked. */}
        <KpiCell
          // The fifth tile takes the whole last row of the phone's 2×2 grid.
          className="col-span-2 sm:col-span-1"
          label="Trades"
          mainValue={tradesReady ? trades.count : "—"}
          pnl={tradesReady && trades.count > 0 ? convertFromUsd(trades.net) : undefined}
          pnlTitle={`Net realized PnL of the trades closed over ${periodPhrase(period)}, fees included`}
          details={
            tradesReady
              ? trades.count > 0
                ? `${Math.round(trades.winRate * 100)}% win · fees ${formatCurrency(convertFromUsd(trades.fees), currencySymbol)} · ${periodPhrase(period)}`
                : `None closed in ${periodPhrase(period)}`
              : closedTradesState === "ok"
                ? "Set the wallet in Closed trades"
                : tileGap(closedTradesState, "trades")
          }
          currencySymbol={currencySymbol}
        />
      </div>
    </div>
  );
}

// ── Horizontal Bar Chart ──

function TokenBarChart({
  tokens,
  title,
  totalPortfolioValue,
  convertFromUsd,
  currencySymbol,
  onHide,
}: {
  tokens: { token: string; usd_value: number; connector: string }[];
  title: string;
  onHide: () => void;
  totalPortfolioValue: number;
  convertFromUsd: (val: number) => number;
  currencySymbol: string;
}) {
  if (tokens.length === 0) return null;
  const maxVal = tokens[0]?.usd_value ?? 0;
  const chartColors = getChartColors();

  return (
    <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 h-full flex flex-col">
      <button
        type="button"
        onClick={onHide}
        title="Hide Top Holdings"
        className="mb-3 flex items-center gap-1 text-left text-sm font-medium text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
      >
        <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden />
        {title}
      </button>
      <div className="flex flex-col gap-2.5 flex-1 justify-center">
        {tokens.map((t, i) => {
          const barPct = maxVal > 0 ? (t.usd_value / maxVal) * 100 : 0;
          const allocPct = totalPortfolioValue > 0 ? (t.usd_value / totalPortfolioValue) * 100 : 0;
          const color = chartColors[i % chartColors.length];
          return (
            <div key={`${t.connector}-${t.token}`} className="flex items-center gap-2">
              <div className="flex items-center gap-1.5 w-16 justify-end shrink-0">
                <div
                  className="h-2.5 w-2.5 rounded-sm shrink-0"
                  style={{ backgroundColor: color }}
                />
                <span className="text-xs font-medium truncate">{t.token}</span>
              </div>
              <div className="flex-1 h-5 rounded bg-[var(--color-bg)] overflow-hidden relative">
                <div
                  className="h-full rounded transition-all duration-500"
                  style={{
                    width: `${Math.max(barPct, 2)}%`,
                    backgroundColor: color,
                    opacity: 0.8,
                  }}
                />
              </div>
              <span
                title={`${allocPct.toFixed(1)}% of the portfolio`}
                className="text-xs tabular-nums text-[var(--color-text-muted)] shrink-0 text-right"
              >
                {formatCurrency(convertFromUsd(t.usd_value), currencySymbol)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ── Allocation Bar ──

function AllocationBar({ pct }: { pct: number }) {
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 w-16 overflow-hidden rounded-full bg-[var(--color-border)]">
        <div
          className="h-full rounded-full bg-[var(--color-accent)]"
          style={{ width: `${Math.min(pct, 100)}%` }}
        />
      </div>
      <span className="w-12 text-right tabular-nums text-[var(--color-text-muted)]">
        {pct < 0.1 ? "<0.1" : pct.toFixed(1)}%
      </span>
    </div>
  );
}

// ── Table Rows ──

type BalanceSortKey = "token" | "amount" | "price" | "value";
type BalanceSort = { key: BalanceSortKey; dir: "asc" | "desc" };
const DEFAULT_BALANCE_SORT: BalanceSort = { key: "value", dir: "desc" };

const balancePrice = (b: BalanceItem) => (b.total > 0 ? b.usd_value / b.total : 0);

/** A connector's tokens in the table's order. */
function sortBalances(balances: BalanceItem[], sort: BalanceSort): BalanceItem[] {
  const sign = sort.dir === "asc" ? 1 : -1;
  const by: Record<BalanceSortKey, (a: BalanceItem, b: BalanceItem) => number> = {
    token: (a, b) => a.token.localeCompare(b.token),
    amount: (a, b) => a.total - b.total,
    price: (a, b) => balancePrice(a) - balancePrice(b),
    value: (a, b) => a.usd_value - b.usd_value,
  };
  return [...balances].sort((a, b) => sign * by[sort.key](a, b));
}

/**
 * The connectors in the table's order. They have a value and a name but no
 * amount or price, so those two sorts keep the connectors by value and only
 * reorder the tokens inside each.
 */
function sortConnectors(connectors: ConnectorBalance[], sort: BalanceSort): ConnectorBalance[] {
  if (sort.key === "token") {
    const sign = sort.dir === "asc" ? 1 : -1;
    return [...connectors].sort((a, b) => sign * a.connector.localeCompare(b.connector));
  }
  const sign = sort.key === "value" && sort.dir === "asc" ? 1 : -1;
  return [...connectors].sort((a, b) => sign * (a.total_usd - b.total_usd));
}

function SortHeader({
  label,
  sortKey,
  sort,
  onSort,
  align = "right",
}: {
  label: string;
  sortKey: BalanceSortKey;
  sort: BalanceSort;
  onSort: (s: BalanceSort) => void;
  align?: "left" | "right";
}) {
  const active = sort.key === sortKey;
  const Arrow = sort.dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <th
      aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
      className={`px-3 py-1.5 ${align === "left" ? "text-left" : "text-right"} text-[10px] font-medium uppercase tracking-wider text-[var(--color-text-muted)]`}
    >
      <button
        type="button"
        data-sort={sortKey}
        // A new column starts on its natural order: names A→Z, numbers high→low.
        onClick={() =>
          onSort(
            active
              ? { key: sortKey, dir: sort.dir === "asc" ? "desc" : "asc" }
              : { key: sortKey, dir: sortKey === "token" ? "asc" : "desc" },
          )
        }
        className={`inline-flex items-center gap-1 uppercase tracking-wider hover:text-[var(--color-text)] ${
          active ? "text-[var(--color-text)]" : ""
        }`}
      >
        {label}
        {active && <Arrow className="h-3 w-3" />}
      </button>
    </th>
  );
}

function TokenRow({
  b,
  totalPortfolio,
  convertFromUsd,
  currencySymbol,
}: {
  b: BalanceItem;
  totalPortfolio: number;
  convertFromUsd: (val: number) => number;
  currencySymbol: string;
}) {
  const price = balancePrice(b);
  const pct = totalPortfolio > 0 ? (b.usd_value / totalPortfolio) * 100 : 0;

  return (
    <tr className="border-b border-[var(--color-border)]/30 hover:bg-[var(--color-surface-hover)]/50">
      <td className="py-1.5 pl-9 pr-3">
        <span className="font-medium">{b.token}</span>
      </td>
      <td className="px-3 py-1.5 text-right font-mono tabular-nums">{formatAmount(b.total)}</td>
      <td className="px-3 py-1.5 text-right font-mono tabular-nums text-[var(--color-text-muted)]">
        {formatTokenPrice(convertFromUsd(price), currencySymbol)}
      </td>
      <td className="px-3 py-1.5 text-right font-mono tabular-nums font-medium">
        {formatCurrency(convertFromUsd(b.usd_value), currencySymbol)}
      </td>
      <td className="px-3 py-1.5">
        <AllocationBar pct={pct} />
      </td>
    </tr>
  );
}

function ConnectorRow({
  connector,
  sort,
  totalPortfolio,
  convertFromUsd,
  currencySymbol,
  onDeleteWatchOnly,
}: {
  connector: ConnectorBalance;
  sort: BalanceSort;
  totalPortfolio: number;
  convertFromUsd: (val: number) => number;
  currencySymbol: string;
  /** Given on a watch-only row: removes the account. */
  onDeleteWatchOnly?: (id: string, name: string) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const Chevron = expanded ? ChevronDown : ChevronRight;
  const pct = totalPortfolio > 0 ? (connector.total_usd / totalPortfolio) * 100 : 0;

  return (
    <>
      <tr
        className="cursor-pointer border-b border-[var(--color-border)] bg-[var(--color-bg)]/40 hover:bg-[var(--color-surface-hover)]"
        onClick={() => setExpanded(!expanded)}
      >
        <td className="px-3 py-1.5">
          <div className="flex items-center gap-2">
            <Chevron className="h-3 w-3 text-[var(--color-text-muted)]" />
            <span className="font-semibold">{connector.connector}</span>
            <span className="text-[10px] text-[var(--color-text-muted)]">
              {connector.balances.length} token{connector.balances.length !== 1 ? "s" : ""}
            </span>
            {connector.watch_only ? (
              <span
                title="Read-only: balance read from the public blockchain, not held on an exchange"
                className="rounded bg-[var(--color-surface-hover)] px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-[var(--color-text-muted)]"
              >
                Ledger / watch-only
              </span>
            ) : (
              connector.note && (
                <span
                  title={connector.note}
                  className="rounded bg-[var(--color-surface-hover)] px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-[var(--color-text-muted)]"
                >
                  unified
                </span>
              )
            )}
            {connector.watch_only && connector.error && (
              <span title={connector.error} className="text-[10px] text-[var(--color-red)]">
                {connector.balances.length > 0 ? "stale" : "unavailable"}
              </span>
            )}
            {connector.watch_only && connector.account_id && onDeleteWatchOnly && (
              <button
                type="button"
                aria-label={`Remove ${connector.connector}`}
                title="Remove this account"
                onClick={(e) => {
                  e.stopPropagation();
                  onDeleteWatchOnly(connector.account_id!, connector.connector);
                }}
                className="ml-1 rounded p-0.5 text-[var(--color-text-muted)] hover:text-[var(--color-red)]"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            )}
          </div>
        </td>
        <td className="px-3 py-1.5" />
        <td className="px-3 py-1.5" />
        <td className="px-3 py-1.5 text-right font-mono font-semibold tabular-nums">
          {formatCurrency(convertFromUsd(connector.total_usd), currencySymbol)}
        </td>
        <td className="px-3 py-1.5">
          <span className="tabular-nums text-[var(--color-text-muted)]">
            {pct.toFixed(1)}%
          </span>
        </td>
      </tr>
      {expanded && connector.watch_only && connector.error && (
        <tr className="border-b border-[var(--color-border)]">
          <td colSpan={5} className="px-3 py-1.5 pl-9 text-[10px] italic text-[var(--color-red)]">
            {connector.error}
          </td>
        </tr>
      )}
      {expanded && connector.note && (
        <tr className="border-b border-[var(--color-border)]">
          <td colSpan={5} className="px-3 py-1.5 pl-9 text-[10px] italic text-[var(--color-text-muted)]">
            {connector.note}
          </td>
        </tr>
      )}
      {expanded &&
        sortBalances(connector.balances, sort).map((b) => (
          <TokenRow key={b.token} b={b} totalPortfolio={totalPortfolio} convertFromUsd={convertFromUsd} currencySymbol={currencySymbol} />
        ))}
    </>
  );
}

// ── Portfolio Evolution Chart ──

type ChartMetric = "value" | "pnl" | "realized";
const CHART_METRICS: { key: ChartMetric; label: string; title: string }[] = [
  { key: "value", label: "Account Value", title: "Total value of the account" },
  { key: "pnl", label: "PNL", title: "Change since the start of the period, deposits and withdrawals left out" },
  { key: "realized", label: "Realized PNL", title: "Running net PNL of the trades closed in the period, fees included" },
];

function formatAxisTime(ts: number, range: string) {
  const d = new Date(ts * 1000);
  if (INTRADAY_PERIODS.includes(range))
    return d.toLocaleTimeString("en-US", tz({ hour: "2-digit", minute: "2-digit", hour12: false }));
  if (range === "1W") return d.toLocaleDateString("en-US", tz({ weekday: "short" }));
  if (range === "6M" || range === "ALL") return d.toLocaleDateString("en-US", tz({ month: "short", year: "2-digit" }));
  return d.toLocaleDateString("en-US", tz({ month: "short", day: "numeric" }));
}

function formatTooltipDate(ts: number, range: string) {
  const d = new Date(ts * 1000);
  if (INTRADAY_PERIODS.includes(range) || range === "1W")
    return d.toLocaleString("en-US", tz({ month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }));
  return d.toLocaleDateString("en-US", tz({ month: "short", day: "numeric", year: "numeric" }));
}

/**
 * Hyperliquid-style step path: the value holds flat until the next snapshot,
 * then moves. A balance changes in steps (a fill, a deposit), so a sloped line
 * between two snapshots drew a drift that never happened.
 */
function stepPath(pts: { x: number; y: number }[]): string {
  if (pts.length === 0) return "";
  let d = `M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)}`;
  for (let i = 1; i < pts.length; i++) {
    d += ` H ${pts[i].x.toFixed(2)} V ${pts[i].y.toFixed(2)}`;
  }
  return d;
}

/** The same steps walked backwards, to close a stacked band along its lower edge. */
function stepPathBack(pts: { x: number; y: number }[]): string {
  if (pts.length === 0) return "";
  const last = pts.length - 1;
  let d = ` L ${pts[last].x.toFixed(2)} ${pts[last].y.toFixed(2)}`;
  for (let i = last - 1; i >= 0; i--) {
    d += ` V ${pts[i].y.toFixed(2)} H ${pts[i].x.toFixed(2)}`;
  }
  return d;
}

function PortfolioEvolution({
  server,
  range,
  onRangeChange,
  convertFromUsd,
  currencySymbol,
}: {
  server: string;
  range: string;
  onRangeChange: (p: string) => void;
  convertFromUsd: (val: number) => number;
  currencySymbol: string;
}) {
  // What the reader asked for. What is *drawn* stacked is `stacked`, below:
  // the breakdown is its own request, and until it lands the total is drawn.
  const [wantStacked, setStackedState] = useState(() => readStoredView().stacked ?? false);
  const setStacked = (next: boolean | ((p: boolean) => boolean)) => {
    setStackedState((prev) => {
      const v = typeof next === "function" ? next(prev) : next;
      writeStoredView({ stacked: v });
      return v;
    });
  };
  // What the line measures. Value is the account's worth; PNL is the change
  // since the window opened, deposits and withdrawals left out; Realized is
  // the running total of the trades closed inside the window.
  const [metric, setMetricState] = useState<ChartMetric>(() => readStoredView().metric ?? "value");
  const setMetric = (next: ChartMetric) => {
    setMetricState(next);
    writeStoredView({ metric: next });
  };
  const [hover, setHover] = useState<{ x: number; point: PortfolioHistoryPoint } | null>(null);
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!server) return;
    PREFETCH_PERIODS.forEach((r) => {
      queryClient.prefetchQuery({
        queryKey: ["portfolio-history", server, r],
        queryFn: () => api.getPortfolioHistory(server, r),
        staleTime: 60000,
      });
    });
  }, [server, queryClient]);

  // Always the window ending now, Hyperliquid-style: no scrolling back.
  const { data, isLoading, isError: historyFailed, refetch } = useQuery({
    queryKey: ["portfolio-history", server, range],
    queryFn: () => api.getPortfolioHistory(server, range),
    enabled: !!server,
    refetchInterval: 60000,
    placeholderData: (prev, prevQuery) =>
      prevQuery && prevQuery.queryKey[1] === server && prevQuery.queryKey[2] === range ? prev : undefined,
  });

  const {
    data: breakdownAnswer,
    isError: breakdownRejected,
    refetch: refetchBreakdown,
  } = useQuery({
    queryKey: ["portfolio-history-breakdown", server, range],
    queryFn: () => api.getPortfolioHistory(server, range, true),
    enabled: !!server && wantStacked && metric === "value",
    refetchInterval: 60000,
    placeholderData: (prev, prevQuery) =>
      prevQuery && prevQuery.queryKey[1] === server && prevQuery.queryKey[2] === range ? prev : undefined,
  });
  // The route reports an unreachable server in band (`server_online: false`
  // with no points), which resolves the query: a failure `isError` alone
  // never sees, and which would draw as an account with no history.
  const isError = historyFailed || isOffline(data);
  const breakdownFailed = breakdownRejected || isOffline(breakdownAnswer);
  const breakdownData = isOffline(breakdownAnswer) ? undefined : breakdownAnswer;
  // Stacked only once there is a breakdown to stack. Before that the stacked
  // branch had no token series and the line branch was switched off, so the
  // box was simply blank — while loading, and for good if the request failed.
  const stacked = wantStacked && metric === "value" && !!breakdownData;

  // The two PNL views are read off the same window as the line, so they follow
  // the period selector: same first point, same last point.
  const closedQ = useQuery({
    ...closedTradesQuery(server, CLOSED_TRADES_DAYS),
    enabled: !!server && metric === "realized",
    refetchInterval: 60_000,
  });
  const flowsQ = useQuery({
    queryKey: ["hl-capital-flows", server],
    queryFn: () => api.getHyperliquidCapitalFlows(server, 365),
    enabled: !!server && metric === "pnl",
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
  const metricQ = metric === "realized" ? closedQ : metric === "pnl" ? flowsQ : null;
  const metricPending = !!metricQ && metricQ.data === undefined && !metricQ.isError;
  const metricFailed = !!metricQ && metricQ.data === undefined && metricQ.isError;
  const walletMissing = !!metricQ && metricQ.data !== undefined && !metricQ.data.address;

  const activeData: PortfolioHistoryResponse | undefined = stacked && breakdownData ? breakdownData : data;
  const rawPoints = activeData?.points ?? [];
  const topTokens = activeData?.top_tokens ?? [];

  // Convert all values from USDT to display currency
  const points = useMemo(() => {
    const t0 = rawPoints.length > 0 ? rawPoints[0].timestamp : 0;
    const base = rawPoints.length > 0 ? rawPoints[0].total_usd : 0;
    // Money moved after the first point and up to each point's time, in seconds.
    const flows = (flowsQ.data?.flows ?? []).map((f) => ({ t: f.time / 1000, v: f.delta })).filter((f) => f.t > t0)
      .sort((a, b) => a.t - b.t);
    const trades = (closedQ.data?.trades ?? [])
      .map((t) => ({ t: t.time / 1000, v: t.net_pnl }))
      .filter((t) => t.t > t0)
      .sort((a, b) => a.t - b.t);
    const cumUpTo = (rows: { t: number; v: number }[], ts: number) => {
      let sum = 0;
      for (const r of rows) {
        if (r.t > ts) break;
        sum += r.v;
      }
      return sum;
    };
    return rawPoints.map((p) => {
      const usd =
        metric === "pnl"
          ? p.total_usd - base - cumUpTo(flows, p.timestamp)
          : metric === "realized"
            ? cumUpTo(trades, p.timestamp)
            : p.total_usd;
      return {
        ...p,
        total_usd: convertFromUsd(usd),
        tokens: p.tokens
          ? Object.fromEntries(Object.entries(p.tokens).map(([k, v]) => [k, convertFromUsd(v)]))
          : undefined,
      };
    });
  }, [rawPoints, convertFromUsd, metric, flowsQ.data, closedQ.data]);
  const signed = metric !== "value";

  const W = 800;
  const H = 250;
  const PAD = { top: 20, right: 16, bottom: 30, left: 64 };
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;

  // Memoize chart geometry so hover re-renders only rebuild the crosshair/tooltip,
  // not the scales and SVG path strings (theme-dependent colors stay outside).
  const { minTs, tsRange, toX, toY, stackedAreaPaths, linePath, areaPath, yTicks, xTicks } = useMemo(() => {
    // Compute scales
    const minTs = points.length > 0 ? points[0].timestamp : 0;
    const maxTs = points.length > 0 ? points[points.length - 1].timestamp : 1;
    const values = points.map((p) => p.total_usd);
    let minVal = stacked ? 0 : (values.length > 0 ? Math.min(...values) * 0.98 : 0);
    let maxVal = values.length > 0 ? Math.max(...values) * 1.02 : 1;
    if (signed) {
      // A PNL line is read against zero: keep it in frame, with a margin.
      const lo = Math.min(0, ...values);
      const hi = Math.max(0, ...values);
      const pad = (hi - lo) * 0.08 || 1;
      minVal = lo - pad;
      maxVal = hi + pad;
    }
    const valRange = maxVal - minVal || 1;
    const tsRange = maxTs - minTs || 1;

    const toX = (ts: number) => PAD.left + ((ts - minTs) / tsRange) * plotW;
    const toY = (val: number) => PAD.top + plotH - ((val - minVal) / valRange) * plotH;

    // Build stacked area paths
    const stackedAreaPaths: { token: string; path: string }[] = [];
    if (stacked && topTokens.length > 0 && points.length > 1) {
      // For each point, compute cumulative bounds per token
      const tokenOrder = topTokens;
      for (let ti = 0; ti < tokenOrder.length; ti++) {
        const token = tokenOrder[ti];

        // Upper line (cumulative up to and including this token)
        const upperPoints = points.map((p) => {
          let cumUpper = 0;
          for (let j = 0; j <= ti; j++) {
            cumUpper += p.tokens?.[tokenOrder[j]] ?? 0;
          }
          return { x: toX(p.timestamp), y: toY(cumUpper) };
        });

        // Lower line (cumulative up to but NOT including this token)
        const lowerPoints = points.map((p) => {
          let cumLower = 0;
          for (let j = 0; j < ti; j++) {
            cumLower += p.tokens?.[tokenOrder[j]] ?? 0;
          }
          return { x: toX(p.timestamp), y: toY(cumLower) };
        });

        const areaPath = `${stepPath(upperPoints)}${stepPathBack(lowerPoints)} Z`;

        stackedAreaPaths.push({ token, path: areaPath });
      }
    }

    // Build line path (normal mode)
    const linePath =
      !stacked && points.length > 1
        ? stepPath(points.map((p) => ({ x: toX(p.timestamp), y: toY(p.total_usd) })))
        : "";

    const areaPath =
      !stacked && points.length > 1
        ? linePath +
          ` L ${toX(points[points.length - 1].timestamp).toFixed(2)} ${(PAD.top + plotH).toFixed(2)}` +
          ` L ${toX(points[0].timestamp).toFixed(2)} ${(PAD.top + plotH).toFixed(2)} Z`
        : "";

    // Y-axis gridlines (5 lines)
    const yTicks = Array.from({ length: 5 }, (_, i) => minVal + (valRange * i) / 4);

    // X-axis labels (5 labels)
    const xTicks = Array.from({ length: 5 }, (_, i) => minTs + (tsRange * i) / 4);

    return { minTs, tsRange, toX, toY, stackedAreaPaths, linePath, areaPath, yTicks, xTicks };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [points, stacked, topTokens, signed]);
  const lastValue = points.length > 0 ? points[points.length - 1].total_usd : 0;
  const lineColor = signed ? (lastValue >= 0 ? "var(--color-green)" : "var(--color-red)") : "var(--color-accent)";
  const fmtVal = (v: number) => (signed ? formatCurrencyPnl(v, currencySymbol) : formatCurrency(v, currencySymbol));

  const chartColors = getChartColors();
  const stackedAreas = stackedAreaPaths.map((area, ti) => ({ ...area, color: chartColors[ti % chartColors.length] }));

  // Handle mouse move
  const svgX = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return ((e.clientX - rect.left) / rect.width) * W;
  };
  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (points.length === 0) return;
    const mouseX = svgX(e);
    const ts = minTs + ((mouseX - PAD.left) / plotW) * tsRange;

    // On a step line the value under the pointer is the last snapshot at or
    // before it: the crosshair follows the pointer, the dot sits on the step.
    let current = points[0];
    for (const p of points) {
      if (p.timestamp <= ts) current = p;
      else break;
    }
    const x = Math.min(Math.max(mouseX, PAD.left), PAD.left + plotW);
    setHover({ x, point: current });
  };

  // Tooltip dimensions for stacked mode
  const hoverTokens = hover?.point.tokens ?? {};
  const hoverTokenEntries = stacked && topTokens.length > 0
    ? topTokens.filter((t) => (hoverTokens[t] ?? 0) > 0).map((t) => ({ token: t, value: hoverTokens[t] ?? 0, color: chartColors[topTokens.indexOf(t) % chartColors.length] }))
    : [];
  const tooltipH = stacked && hoverTokenEntries.length > 0 ? 28 + hoverTokenEntries.length * 16 : 40;
  const tooltipW = stacked && hoverTokenEntries.length > 0 ? 150 : 108;

  return (
    <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 h-full">
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-3 min-w-0">
          <h3 className="text-sm font-medium text-[var(--color-text-muted)] hidden sm:block">Portfolio Evolution</h3>
          <div className="flex gap-0.5 rounded border border-[var(--color-border)] p-0.5" role="tablist">
            {CHART_METRICS.map((m) => (
              <button
                key={m.key}
                role="tab"
                aria-selected={metric === m.key}
                onClick={() => { setMetric(m.key); setHover(null); }}
                title={m.title}
                className={`px-2 py-0.5 rounded text-xs transition-colors whitespace-nowrap ${metric === m.key ? "bg-[var(--color-accent)] text-white" : "text-[var(--color-text-muted)] hover:text-[var(--color-text)]"}`}
              >
                {m.label}
              </button>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-2">
        <div className={`flex gap-0.5 rounded border border-[var(--color-border)] p-0.5 ${metric !== "value" ? "opacity-40" : ""}`}>
          <button
            onClick={() => setStacked(false)}
            className={`p-1 rounded transition-colors ${!wantStacked ? "bg-[var(--color-accent)] text-white" : "text-[var(--color-text-muted)] hover:text-[var(--color-text)]"}`}
            title="Line chart"
          >
            <BarChart3 className="h-3.5 w-3.5" />
          </button>
          <button
            onClick={() => { setMetric("value"); setStacked(true); }}
            className={`p-1 rounded transition-colors ${wantStacked ? "bg-[var(--color-accent)] text-white" : "text-[var(--color-text-muted)] hover:text-[var(--color-text)]"}`}
            title="Stacked area chart"
          >
            <Layers className="h-3.5 w-3.5" />
          </button>
        </div>
        <PeriodMenu
          period={range}
          periods={TIME_PERIODS as readonly string[]}
          label={periodLabel}
          onChange={(p) => { onRangeChange(p); setHover(null); }}
        />
        </div>
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center h-[250px] text-[var(--color-text-muted)] text-sm">
          Loading...
        </div>
      ) : metricPending ? (
        <div className="flex items-center justify-center h-[250px] text-[var(--color-text-muted)] text-sm">
          Loading...
        </div>
      ) : metricFailed ? (
        <ChartState
          kind="error"
          message={metric === "realized" ? "Could not load closed trades" : "Could not load deposits and withdrawals"}
          onRetry={() => void metricQ?.refetch()}
          height={250}
        />
      ) : isError && points.length === 0 ? (
        // A failed request is not an account with no history (FP-10).
        <ChartState
          kind="error"
          message="Could not load portfolio history"
          onRetry={() => void refetch()}
          height={250}
        />
      ) : points.length === 0 ? (
        <div className="flex items-center justify-center h-[250px] text-[var(--color-text-muted)] text-sm">
          No history data available
        </div>
      ) : (
        <>
          {walletMissing && (
            <p className="mb-1 text-[11px] text-[var(--color-text-muted)]">
              {metric === "pnl"
                ? "No Hyperliquid wallet set — deposits and withdrawals are counted as gains. Set it in Closed trades."
                : "No Hyperliquid wallet set — set it in Closed trades to see realized PNL."}
            </p>
          )}
          {wantStacked && metric === "value" && !stacked && (
            <p data-breakdown-pending className="mb-1 text-[11px] text-[var(--color-text-muted)]">
              {breakdownFailed ? (
                <>
                  Could not load the per-token breakdown — showing the total.{" "}
                  <button onClick={() => void refetchBreakdown()} className="underline underline-offset-2 hover:no-underline">
                    Retry
                  </button>
                </>
              ) : (
                "Loading the per-token breakdown…"
              )}
            </p>
          )}
          <svg
            viewBox={`0 0 ${W} ${H}`}
            width="100%"
            className="overflow-visible select-none cursor-crosshair"
            onMouseMove={handleMouseMove}
            onMouseLeave={() => setHover(null)}
          >
            <defs>
              <clipPath id="portfolioPlotClip">
                <rect x={PAD.left} y={0} width={plotW} height={PAD.top + plotH} />
              </clipPath>
              <linearGradient id="areaGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--color-accent)" stopOpacity="0.3" />
                <stop offset="100%" stopColor="var(--color-accent)" stopOpacity="0.02" />
              </linearGradient>
            </defs>

            {/* Y gridlines + labels */}
            {yTicks.map((val, i) => (
              <g key={i}>
                <line
                  x1={PAD.left}
                  x2={W - PAD.right}
                  y1={toY(val)}
                  y2={toY(val)}
                  stroke="var(--color-border)"
                  strokeDasharray="4 4"
                  strokeWidth="0.5"
                />
                <text
                  x={PAD.left - 8}
                  y={toY(val) + 4}
                  textAnchor="end"
                  fill="var(--color-text-muted)"
                  fontSize="10"
                >
                  {fmtVal(val)}
                </text>
              </g>
            ))}

            {/* X labels */}
            {xTicks.map((ts, i) => (
              <text
                key={i}
                x={toX(ts)}
                y={H - 4}
                textAnchor="middle"
                fill="var(--color-text-muted)"
                fontSize="10"
              >
                {formatAxisTime(ts, range)}
              </text>
            ))}

            <g clipPath="url(#portfolioPlotClip)">
            {stacked ? (
              <>
                {/* Stacked area fills (render bottom-to-top, so reverse for correct layering) */}
                {[...stackedAreas].reverse().map((area) => (
                  <path key={area.token} d={area.path} fill={area.color} opacity="0.7" />
                ))}
              </>
            ) : (
              <>
                {/* Area fill */}
                {!signed && <path d={areaPath} fill="url(#areaGrad)" />}
                {/* Zero line of a PNL view */}
                {signed && (
                  <line x1={PAD.left} x2={W - PAD.right} y1={toY(0)} y2={toY(0)} stroke="var(--color-text-muted)" strokeWidth="1" opacity="0.6" />
                )}
                {/* Line */}
                <path d={linePath} fill="none" stroke={lineColor} strokeWidth="2" />
              </>
            )}
            </g>

            {/* Hover elements */}
            {hover && (
              <>
                <line
                  x1={hover.x}
                  x2={hover.x}
                  y1={PAD.top}
                  y2={PAD.top + plotH}
                  stroke="var(--color-text-muted)"
                  strokeDasharray="4 4"
                  strokeWidth="1"
                />
                {!stacked && (
                  <circle
                    cx={hover.x}
                    cy={toY(hover.point.total_usd)}
                    r="4"
                    fill={lineColor}
                    stroke="var(--color-surface)"
                    strokeWidth="2"
                  />
                )}
                {/* Tooltip */}
                <g transform={`translate(${hover.x < W / 2 ? hover.x + 12 : hover.x - tooltipW - 12}, ${PAD.top + 8})`}>
                  <rect
                    width={tooltipW}
                    height={tooltipH}
                    rx="4"
                    fill="var(--color-surface)"
                    stroke="var(--color-border)"
                  />
                  <text x="8" y="16" fill="var(--color-text-muted)" fontSize="10">
                    {formatTooltipDate(hover.point.timestamp, range)}
                  </text>
                  {stacked && hoverTokenEntries.length > 0 ? (
                    <>
                      {hoverTokenEntries.map((entry, i) => (
                        <g key={entry.token} transform={`translate(0, ${24 + i * 16})`}>
                          <rect x="8" y="0" width="6" height="6" rx="1" fill={entry.color} />
                          <text x="18" y="7" fill="var(--color-text)" fontSize="9">
                            {entry.token}
                          </text>
                          <text x={tooltipW - 8} y="7" fill="var(--color-text-muted)" fontSize="9" textAnchor="end">
                            {formatCurrency(entry.value, currencySymbol)}
                          </text>
                        </g>
                      ))}
                    </>
                  ) : (
                    <text x="8" y="32" fill={signed ? pnlColor(hover.point.total_usd) : "var(--color-text)"} fontSize="12" fontWeight="bold">
                      {fmtVal(hover.point.total_usd)}
                    </text>
                  )}
                </g>
              </>
            )}

            {/* Invisible overlay for mouse events */}
            <rect
              x={PAD.left}
              y={PAD.top}
              width={plotW}
              height={plotH}
              fill="transparent"
            />
          </svg>

          {/* Legend for stacked mode */}
          {stacked && topTokens.length > 0 && (
            <div className="flex flex-wrap gap-3 mt-2 px-1">
              {topTokens.map((token, i) => (
                <div key={token} className="flex items-center gap-1.5">
                  <div
                    className="h-2.5 w-2.5 rounded-sm"
                    style={{ backgroundColor: chartColors[i % chartColors.length] }}
                  />
                  <span className="text-xs text-[var(--color-text-muted)]">{token}</span>
                </div>
              ))}
            </div>
          )}
        </>
      )}

    </div>
  );
}

// ── Main Portfolio Page ──

/** Assets is what you hold; Positions is what you are in; Orders is what is resting; Order history is every order sent; Closed trades is what is done. */
type PortfolioTab = "assets" | "positions" | "orders" | "history" | "closed";
const PORTFOLIO_TABS: readonly string[] = ["positions", "orders", "history", "closed"];

export function Portfolio() {
  const { server } = useServer();
  const queryClient = useQueryClient();
  const deleteWatchOnly = useDeleteWatchOnly(server ?? "");
  const removeWatchOnly = (id: string, name: string) => {
    if (window.confirm(`Remove ${name}? Only the watch-only entry is deleted; nothing happens to the funds.`)) {
      deleteWatchOnly.mutate(id);
    }
  };
  // Tab and period are real addresses here (Bots.tsx idiom): a default clears
  // its param rather than writing it, so `/portfolio` stays the canonical URL
  // for Assets over the default period, and a reload keeps what was picked.
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get("tab");
  const tab: PortfolioTab = rawTab && PORTFOLIO_TABS.includes(rawTab) ? (rawTab as PortfolioTab) : "assets";
  const rawPeriod = searchParams.get("period");
  // No address names a period: fall back to the one picked last on this device.
  const [storedPeriod, setStoredPeriod] = useState<TimePeriod | undefined>(() => readStoredView().period);
  const period: TimePeriod = isTimePeriod(rawPeriod) ? rawPeriod : (storedPeriod ?? DEFAULT_PERIOD);
  const setParam = (key: string, value: string | null) =>
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value === null) next.delete(key);
        else next.set(key, value);
        return next;
      },
      { replace: true },
    );
  // Folded or not is remembered across visits, like the Trade page's pane.
  const [paneOpen, setPaneOpen] = useState(() => {
    try { return localStorage.getItem(PORTFOLIO_PANE_KEY) !== "0"; } catch { return true; }
  });
  useEffect(() => {
    try { localStorage.setItem(PORTFOLIO_PANE_KEY, paneOpen ? "1" : "0"); } catch { /* ok */ }
  }, [paneOpen]);
  // The whole Top Holdings block can be hidden so the chart gets the width;
  // remembered across visits, like the tabbed pane below.
  const [holdingsOpen, setHoldingsOpen] = useState(() => {
    try { return localStorage.getItem(TOP_HOLDINGS_KEY) !== "0"; } catch { return true; }
  });
  useEffect(() => {
    try { localStorage.setItem(TOP_HOLDINGS_KEY, holdingsOpen ? "1" : "0"); } catch { /* ok */ }
  }, [holdingsOpen]);
  // Session-local: the table opens on the biggest holdings first.
  const [balanceSort, setBalanceSort] = useState<BalanceSort>(DEFAULT_BALANCE_SORT);
  const setTab = (next: PortfolioTab) => setParam("tab", next === "assets" ? null : next);
  const setPeriod = (next: string) => {
    if (!isTimePeriod(next)) return;
    // The default is no longer "no param": a stored non-default period would
    // otherwise win over the address, so the pick is always written to both.
    setStoredPeriod(next);
    writeStoredView({ period: next });
    setParam("period", next === DEFAULT_PERIOD ? null : next);
  };

  const { data, isLoading, error, isPlaceholderData } = useQuery({
    queryKey: ["portfolio", server],
    queryFn: () => api.getPortfolio(server!),
    enabled: !!server,
    refetchInterval: 15000,
    placeholderData: keepPreviousData,
  });

  // One-time background refresh on mount / server change
  useEffect(() => {
    if (!server) return;
    const timer = setTimeout(() => {
      api
        .getPortfolio(server, true)
        .then((fresh) => {
          queryClient.setQueryData(["portfolio", server], fresh);
        })
        .catch(() => {}); // silent fail, cached data still shown
    }, 500);
    return () => clearTimeout(timer);
  }, [server, queryClient]);

  const botsQuery = useQuery({
    queryKey: ["bots", server],
    queryFn: () => api.getBots(server!),
    enabled: !!server,
    refetchInterval: 30000,
    placeholderData: keepPreviousData,
  });
  const bots = botsQuery.data;

  // Subscribe to the executors WS channel so the KPI strip updates live;
  // the query below shares the canonical unfiltered executors cache key
  // (prefetched by usePrefetchData, pushed by useWebSocket) with a relaxed
  // poll as fallback.
  const executorChannels = useMemo(
    () => (server ? [`executors:${server}`] : []),
    [server],
  );
  useCondorWebSocket(executorChannels, server ?? null);

  const executorsListQuery = useQuery({
    queryKey: executorsQuery(server).queryKey,
    queryFn: () => api.getExecutors(server!),
    enabled: !!server,
    refetchInterval: EXECUTORS_REFETCH_MS,
    placeholderData: keepPreviousData,
  });
  const allExecutors = executorsListQuery.data;

  // Period totals are aggregated server-side over the whole executor history:
  // the cache above is bounded to one poll page, so summing it here reported a
  // fraction of the window on any busy server (CORR-129).
  const { data: execStats, isError: execStatsFailed } = useQuery({
    queryKey: ["executors-summary", server, period],
    queryFn: () => api.getExecutorsSummary(server!, period),
    enabled: !!server,
    refetchInterval: 60000,
    // No keepPreviousData: the tile labels its own window ("12 in 1M"), so
    // carrying the previous period's totals across a switch would caption the
    // old numbers with the new period.
  });

  const agentsListQuery = useQuery(agentsQuery());
  const agents = agentsListQuery.data;

  // A year of closed Hyperliquid trades, read once for the Trades tile and
  // the Closed trades tab alike (same query key), cut to the period here.
  const closedTradesQ = useQuery({
    ...closedTradesQuery(server ?? "", CLOSED_TRADES_DAYS),
    enabled: !!server,
    refetchInterval: 60_000,
  });
  const closedTradesAll = closedTradesQ.data?.trades;
  // One cut-off for the tile, the tab's count and the tab's rows, so all three agree.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- re-stamped on each refetch
  const closedSinceMs = useMemo(() => periodStartMs(period), [period, closedTradesAll]);
  const closedInPeriod = useMemo(
    () => tradesSince(closedTradesAll ?? [], closedSinceMs),
    [closedTradesAll, closedSinceMs],
  );

  const { data: periodHistory } = useQuery({
    queryKey: ["portfolio-history", server, period],
    queryFn: () => api.getPortfolioHistory(server!, period),
    enabled: !!server,
    refetchInterval: 60000,
  });

  // Holds — the same server-scoped cache entry the trade workspace and the pool
  // pages already invalidate after a mutation, so this observer inherits every
  // existing invalidation and adds no new cache surface. Polled slowly while
  // Assets is showing, since only the tab badge depends on it there.
  const { data: positionsData, isLoading: isLoadingHolds } = useQuery({
    queryKey: ["consolidated-positions", server],
    queryFn: () => api.getConsolidatedPositions(server!),
    enabled: !!server,
    refetchInterval: tab === "positions" ? 15_000 : 60_000,
    placeholderData: keepPreviousData,
  });
  const holds = useMemo(
    () => [
      ...(positionsData?.executor_positions ?? []),
      ...(positionsData?.bot_positions ?? []),
      ...(positionsData?.exchange_positions ?? []),
    ],
    [positionsData],
  );

  // Open orders across every connector — the same cache entry as the Trade
  // page's Orders tab. Polled at the Trade cadence while the tab is showing,
  // slowly otherwise since only the badge depends on it there.
  const { data: ordersData, isLoading: isLoadingOrders } = useQuery({
    queryKey: ["active-orders", server],
    queryFn: () => api.getActiveOrders(server!),
    enabled: !!server,
    refetchInterval: tab === "orders" ? ACTIVE_ORDERS_REFETCH_MS : 60_000,
    staleTime: ACTIVE_ORDERS_REFETCH_MS / 2,
  });
  const openOrders = ordersData?.orders ?? [];

  // Liquidity — shared with the /dex strip, and deliberately not derived from
  // the unfiltered executors cache below (see the hook).
  const { positions: lpPositions, label: lpLabel, isLoading: isLoadingLp } =
    useLpPositions(server ?? null);

  // Currency conversion for bots + executors (must be before early returns)
  const controllers = bots?.controllers ?? [];
  const executorsList = allExecutors ?? [];
  const quoteCurrencies = useMemo(() => {
    const quotes = new Set<string>(["USDT"]);
    for (const c of controllers) {
      quotes.add(c.trading_pair?.split("-")[1] || "USDT");
    }
    for (const e of executorsList) {
      quotes.add(e.trading_pair?.split("-")[1] || "USDT");
    }
    // Without these a hold on a non-USDT pair renders unconverted under the
    // display currency's symbol — the number and its label disagreeing.
    for (const pos of holds) {
      quotes.add(pos.trading_pair?.split("-")[1] || "USDT");
    }
    return Array.from(quotes);
  }, [controllers, executorsList, holds]);
  const {
    convert,
    formatValueDetailed,
    formatPnlValue,
    resolvedSymbol: currencySymbol,
  } = useRates(quoteCurrencies);

  // Convert a USDT-denominated value to the display currency
  const convertFromUsd = useCallback(
    (val: number) => convert(val, "USDT").value,
    [convert]
  );

  if (!server) {
    return <NoServerCard message="Select a server from the sidebar to view your portfolio." />;
  }

  if (isLoading && !data) {
    return (
      <div className="space-y-6">
        {/* Skeleton dashboard strip */}
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-5 py-4 flex gap-8">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="flex-1">
              <div className="h-3 w-16 rounded bg-[var(--color-border)] animate-pulse mb-2" />
              <div className="h-7 w-24 rounded bg-[var(--color-border)] animate-pulse mb-1.5" />
              <div className="h-3 w-32 rounded bg-[var(--color-border)] animate-pulse" />
            </div>
          ))}
        </div>
        {/* Skeleton chart */}
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
          <div className="h-[250px] rounded bg-[var(--color-border)]/30 animate-pulse" />
        </div>
        {/* Skeleton table */}
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 space-y-3">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="h-4 rounded bg-[var(--color-border)] animate-pulse" style={{ width: `${85 - i * 10}%` }} />
          ))}
        </div>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="flex items-center justify-center min-h-[60vh]">
        <div className="rounded-lg border border-red-500/30 bg-[var(--color-surface)] p-8 text-center max-w-sm">
          <AlertCircle className="h-10 w-10 mx-auto mb-3 text-[var(--color-red)]" />
          <h2 className="text-lg font-semibold mb-1">Failed to Load Portfolio</h2>
          <p className="text-sm text-[var(--color-text-muted)]">
            {error instanceof Error ? error.message : "An unexpected error occurred."}
          </p>
        </div>
      </div>
    );
  }

  const totalUsd = data?.total_usd ?? 0;
  const connectors = data?.connectors ?? [];

  // The period's change in value (follows the period selector), measured
  // between the history's own two ends. NOT the live total minus the first
  // point (FP-15 tried that): the live total is deduped for unified accounts
  // (`dedupe_unified_accounts`) and history points are not, so the two are not
  // the same quantity and a Hyperliquid unified account showed a permanent
  // false loss. Both ends from one series can lag the headline by a sampling
  // interval, but they cannot disagree about what is being counted.
  const historyPoints = periodHistory?.points ?? [];
  const portfolioPnl =
    historyPoints.length >= 2
      ? historyPoints[historyPoints.length - 1].total_usd - historyPoints[0].total_usd
      : null;

  // Compute aggregate stats
  const totalTokens = connectors.reduce((s, c) => s + c.balances.length, 0);
  const botsList = bots?.bots ?? [];
  const controllerCount = controllers.length;
  const activeExecutorCount = executorsList.filter((e) => isExecutorActive(e.status)).length;

  // Convert bot PnL and volume per-controller
  // `convert` hands a value back in quote units when it has no rate (while the
  // rates load, or for a quote the server has no path for). The sum still
  // takes it — dropping a controller would be a different wrong number — and
  // the tile carries the ⚠ the Executors tile already uses (FP-01).
  let botPnl = 0;
  let botVolume = 0;
  let botConverted = true;
  for (const ctrl of controllers) {
    const quote = ctrl.trading_pair?.split("-")[1] || "USDT";
    const pnl = convert(ctrl.global_pnl_quote, quote);
    const volume = convert(ctrl.volume_traded, quote);
    botPnl += pnl.value;
    botVolume += volume.value;
    if ((!pnl.converted && ctrl.global_pnl_quote !== 0) || (!volume.converted && ctrl.volume_traded !== 0)) {
      botConverted = false;
    }
  }

  // Flatten all tokens for top holdings
  const allTokens = connectors.flatMap((c) =>
    c.balances.map((b) => ({ token: b.token, usd_value: b.usd_value, connector: c.connector })),
  );
  allTokens.sort((a, b) => b.usd_value - a.usd_value);
  const topTokens = allTokens.slice(0, 8);
  const showHoldings = holdingsOpen && connectors.length > 0 && topTokens.length > 0;

  return (
    <div className={`space-y-6 transition-opacity duration-300 ${isPlaceholderData ? "opacity-60" : "opacity-100"}`}>
      {/* Dashboard Strip */}
      <DashboardStrip
        totalUsd={totalUsd}
        totalTokens={totalTokens}
        connectorCount={connectors.length}
        portfolioPnl={portfolioPnl}
        botCount={botsList.length}
        controllerCount={controllerCount}
        botPnl={botPnl}
        botVolume={botVolume}
        botConverted={botConverted}
        botsState={tileState(botsQuery)}
        activeExecutorCount={activeExecutorCount}
        executorsState={tileState(executorsListQuery)}
        execStats={execStats}
        execStatsFailed={execStatsFailed}
        agents={agents ?? []}
        agentsState={tileState(agentsListQuery)}
        period={period}
        closedTrades={closedInPeriod}
        closedTradesAddress={closedTradesQ.data?.address ?? ""}
        closedTradesState={tileState(closedTradesQ)}
        convertFromUsd={convertFromUsd}
        currencySymbol={currencySymbol}
      />

      {/* Portfolio Evolution + Top Holdings side by side: the chart gets 4/5,
          the holdings 1/5 — never narrower than 240px, where names and
          amounts would start to collide. */}
      <div className="flex flex-col lg:flex-row gap-4">
        <div className={showHoldings ? "lg:flex-[4] min-w-0" : "w-full"}>
          {connectors.length > 0 && topTokens.length > 0 && !holdingsOpen && (
            <div className="mb-1 flex justify-end">
              <button
                type="button"
                onClick={() => setHoldingsOpen(true)}
                className="flex items-center gap-1 text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
              >
                <ChevronRight className="h-3 w-3" aria-hidden />
                Show Top Holdings
              </button>
            </div>
          )}
          <PortfolioEvolution server={server!} range={period} onRangeChange={setPeriod} convertFromUsd={convertFromUsd} currencySymbol={currencySymbol} />
        </div>
        {showHoldings && (
          <div className="lg:flex-1 min-w-0 lg:min-w-[240px]">
            <TokenBarChart tokens={topTokens} title="Top Holdings" onHide={() => setHoldingsOpen(false)} totalPortfolioValue={totalUsd} convertFromUsd={convertFromUsd} currencySymbol={currencySymbol} />
          </div>
        )}
      </div>

      {/* Assets | Positions | Orders | … — the Trade page's bottom pane, same
          chrome and same dense rows, so a tab reads alike on both pages. The
          header above describes the whole portfolio, so it stays above. */}
      <div
        data-testid="portfolio-pane"
        className="flex flex-col overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)]"
      >
        <PaneToggleBar
          expanded={paneOpen}
          onToggle={() => setPaneOpen((o) => !o)}
          testId="portfolio-pane-toggle"
          left={
            <span>
              {holds.length + lpPositions.length} position{holds.length + lpPositions.length !== 1 ? "s" : ""}
              {" · "}
              {openOrders.length} open order{openOrders.length !== 1 ? "s" : ""}
            </span>
          }
          right={
            <div className="flex items-center gap-2">
              <Wallet className="h-3 w-3" />
              <span className="font-mono text-[var(--color-text)]">
                {formatCurrency(convertFromUsd(totalUsd), currencySymbol)}
              </span>
            </div>
          }
        />

        {paneOpen && (
          <>
            <PaneTabBar
              active={tab}
              onChange={setTab}
              tabs={[
                { key: "assets", label: "Assets" },
                {
                  key: "positions",
                  label: "Positions",
                  // Rather a beat of no count than a wrong one, so it waits for both queries.
                  count: isLoadingHolds || isLoadingLp ? null : holds.length + lpPositions.length,
                  loading: isLoadingHolds || isLoadingLp,
                },
                {
                  key: "orders",
                  label: "Open orders",
                  count: isLoadingOrders ? null : openOrders.length,
                  loading: isLoadingOrders,
                },
                { key: "history", label: "Order history" },
                {
                  key: "closed",
                  label: "Closed trades",
                  count: closedTradesQ.data?.address ? closedInPeriod.length : null,
                },
              ]}
            />

            {/* Every tab stays mounted and the inactive ones are hidden: this is
                a toggle, not a route change, and the balance table is expensive
                to rebuild. Deferring the mount buys nothing — the queries behind
                Positions run at page level anyway, for the tab badge. */}
            {/* About six rows tall, under the column headers and a tab's info
                strip: the rest scrolls inside the pane, its headers in view,
                rather than stretching the page. */}
            <div className="max-h-56 overflow-auto">
              <div style={{ display: tab === "assets" ? undefined : "none" }}>
                {connectors.length === 0 ? (
                  <p className="py-3 text-center text-[var(--color-text-muted)]">No balances found</p>
                ) : (
                  <table className="w-full text-[11px]">
                    <thead className="sticky top-0 z-[1] bg-[var(--color-surface)]">
                      <tr className="border-b border-[var(--color-border)]">
                        <SortHeader label="Token" sortKey="token" sort={balanceSort} onSort={setBalanceSort} align="left" />
                        <SortHeader label="Amount" sortKey="amount" sort={balanceSort} onSort={setBalanceSort} />
                        <SortHeader label="Price" sortKey="price" sort={balanceSort} onSort={setBalanceSort} />
                        <SortHeader label="Value" sortKey="value" sort={balanceSort} onSort={setBalanceSort} />
                        <th className="px-3 py-1.5 text-left text-[10px] font-medium uppercase tracking-wider text-[var(--color-text-muted)]">
                          Allocation
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {sortConnectors(connectors, balanceSort).map((c) => (
                        <ConnectorRow
                          key={c.account_id ?? c.connector}
                          connector={c}
                          sort={balanceSort}
                          totalPortfolio={totalUsd}
                          convertFromUsd={convertFromUsd}
                          currencySymbol={currencySymbol}
                          onDeleteWatchOnly={removeWatchOnly}
                        />
                      ))}
                    </tbody>
                  </table>
                )}
                {/* The history chart above comes from the Hummingbot server's
                    snapshots and never includes watch-only balances. */}
                {server && <WatchOnlyAddForm server={server} />}
                {deleteWatchOnly.isError && (
                  <p role="alert" className="px-3 pb-2 text-[11px] text-[var(--color-red)]">
                    {deleteWatchOnly.error instanceof Error ? deleteWatchOnly.error.message : "Could not remove the account"}
                  </p>
                )}
              </div>

              <div style={{ display: tab === "positions" ? undefined : "none" }}>
                <PositionsTab
                  holds={holds}
                  lpPositions={lpPositions}
                  lpLabel={lpLabel}
                  isLoading={isLoadingHolds || isLoadingLp}
                  convert={convert}
                  formatValue={formatValueDetailed}
                  formatPnlValue={formatPnlValue}
                />
              </div>

              <div style={{ display: tab === "orders" ? undefined : "none" }}>
                <OrdersTab orders={openOrders} isLoading={isLoadingOrders} error={ordersData?.error} />
              </div>

              <div style={{ display: tab === "history" ? undefined : "none" }}>
                <OrderHistoryTab
                  server={server!}
                  pair=""
                  connector=""
                  active={tab === "history"}
                  sinceMs={closedSinceMs}
                  windowLabel={periodPhrase(period)}
                />
              </div>

              <div style={{ display: tab === "closed" ? undefined : "none" }}>
                <ClosedTradesTab
                  key={period}
                  server={server!}
                  pair=""
                  connector=""
                  active={tab === "closed"}
                  days={CLOSED_TRADES_DAYS}
                  sinceMs={closedSinceMs}
                  windowLabel={periodPhrase(period)}
                />
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
