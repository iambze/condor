import { Link } from "react-router-dom";
import { Loader2 } from "lucide-react";

import type { LiquidPaperResponse } from "@/lib/api";
import { tradeHref } from "@/lib/chartFocus";
import { formatPriceSig, pnlColor } from "@/lib/formatters";
import { isSameMarket } from "@/lib/liquidPaper";
import { zonedParts } from "@/lib/time";

/**
 * The Liquid paper account, read-only: positions with their TP/SL, resting
 * orders, recent closed trades. Liquid runs on Hyperliquid, so a row links to
 * the matching hyperliquid_perpetual market, where the chart draws it.
 */

const PERP = "hyperliquid_perpetual";

function fmtUsd(v: number | null | undefined, signed = false): string {
  if (v == null) return "—";
  const sign = signed ? (v < 0 ? "-" : v > 0 ? "+" : "") : v < 0 ? "-" : "";
  return `${sign}$${Math.abs(v).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: Math.abs(v) < 1 ? 3 : 2,
  })}`;
}

function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "—";
  const d = zonedParts(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.day)}/${pad(d.month)} ${pad(d.hour)}:${pad(d.minute)}`;
}

function fmtSize(v: number | null): string {
  if (v == null) return "—";
  return v >= 1000 ? v.toLocaleString(undefined, { maximumFractionDigits: 0 }) : String(+v.toPrecision(6));
}

function sideClass(side: string): string {
  const s = side.toLowerCase();
  return s === "long" || s === "buy" ? "text-[var(--color-green)]" : "text-[var(--color-red)]";
}

const TH = "px-3 py-1.5 font-medium";
const THR = `${TH} text-right`;
const TD = "px-3 py-1.5";
const TDR = `${TD} text-right font-mono`;

function Market({ base, symbol, connector, pair }: { base: string; symbol: string; connector: string; pair: string }) {
  if (isSameMarket(base, connector, pair)) return <span className="text-[var(--color-text)]">{symbol}</span>;
  return (
    <Link to={tradeHref(PERP, `${base}-USD`)} className="text-[var(--color-primary)] hover:underline">
      {symbol}
    </Link>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border-b border-[var(--color-border)]/60">
      <p className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
        {title}
      </p>
      {children}
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <p className="px-3 pb-2 text-[var(--color-text-muted)]">{text}</p>;
}

interface Props {
  data: LiquidPaperResponse | undefined;
  isLoading: boolean;
  connector: string;
  pair: string;
}

export function LiquidPaperTab({ data, isLoading, connector, pair }: Props) {
  if (isLoading && !data) {
    return (
      <p className="py-3 text-center text-[var(--color-text-muted)]">
        <Loader2 className="mr-1 inline h-3 w-3 animate-spin" /> Reading the Liquid paper account…
      </p>
    );
  }
  if (!data?.available) {
    return <p className="py-3 text-center text-[var(--color-text-muted)]">Liquid is not connected on this host</p>;
  }
  if (data.error) {
    return (
      <p className="py-3 text-center text-[var(--color-red)]" data-testid="liquid-error">
        Could not read Liquid: {data.error}
      </p>
    );
  }
  if (data.paper !== true) {
    // Paper is per connection on Liquid: a connection that is not paper may be
    // the live account, and its figures must not appear under this label.
    return (
      <p className="py-3 text-center text-[var(--color-red)]" data-testid="liquid-not-paper">
        The Liquid connection is not in paper mode — nothing is shown. Re-enable paper trading on Liquid.
      </p>
    );
  }

  const positions = data.positions ?? [];
  const orders = data.orders ?? [];
  const closed = data.closed ?? [];
  const acct = data.account;
  const closedNet = closed.reduce((s, t) => s + (t.net_pnl ?? 0), 0);

  return (
    <div className="text-[11px]" data-testid="liquid-paper-tab">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-[var(--color-border)] px-3 py-1.5 text-[var(--color-text-muted)]">
        <span className="rounded bg-[var(--color-yellow,#eab308)]/20 px-1.5 py-0.5 text-[9px] font-bold text-[var(--color-yellow,#eab308)]">
          PAPER
        </span>
        <span>
          Equity <span className="font-mono text-[var(--color-text)]">{fmtUsd(acct?.equity)}</span>
        </span>
        <span>
          Available <span className="font-mono text-[var(--color-text)]">{fmtUsd(acct?.available)}</span>
        </span>
        <span>
          Margin <span className="font-mono text-[var(--color-text)]">{fmtUsd(acct?.margin_used)}</span>
        </span>
        <span className="ml-auto">Read-only · orders go through the chat</span>
      </div>

      <Section title={`Positions (${positions.length})`}>
        {positions.length === 0 ? (
          <Empty text="No open positions" />
        ) : (
          <table className="w-full">
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-wider text-[var(--color-text-muted)]">
                <th className={TH}>Market</th>
                <th className={TH}>Side</th>
                <th className={THR}>Size</th>
                <th className={THR}>Entry</th>
                <th className={THR}>Mark</th>
                <th className={THR}>TP / SL</th>
                <th className={THR}>Liq.</th>
                <th className={THR}>PnL</th>
              </tr>
            </thead>
            <tbody>
              {positions.map((p) => (
                <tr key={`${p.symbol}:${p.side}`} data-testid="liquid-position-row" className="border-t border-[var(--color-border)]/40">
                  <td className={TD}>
                    <Market base={p.base} symbol={p.symbol} connector={connector} pair={pair} />
                  </td>
                  <td className={`${TD} font-medium ${sideClass(p.side)}`}>
                    {p.side.toUpperCase()} {p.leverage ? `${p.leverage}x` : ""}
                  </td>
                  <td className={TDR}>{fmtSize(p.size)}</td>
                  <td className={TDR}>{formatPriceSig(p.entry_price)}</td>
                  <td className={TDR}>{formatPriceSig(p.mark_price)}</td>
                  <td className={TDR}>
                    <span className="text-[var(--color-green)]">{p.take_profit ? formatPriceSig(p.take_profit) : "—"}</span>
                    {" / "}
                    <span className="text-[var(--color-red)]">{p.stop_loss ? formatPriceSig(p.stop_loss) : "—"}</span>
                  </td>
                  <td className={`${TDR} text-[var(--color-text-muted)]`}>{formatPriceSig(p.liquidation_price)}</td>
                  <td className={`${TDR} ${pnlColor(p.unrealized_pnl ?? 0)}`}>
                    {fmtUsd(p.unrealized_pnl, true)}
                    {p.roe != null && <span className="ml-1 text-[10px]">({(p.roe * 100).toFixed(1)}%)</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>

      <Section title={`Open orders (${orders.length})`}>
        {orders.length === 0 ? (
          <Empty text="No open orders" />
        ) : (
          <table className="w-full">
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-wider text-[var(--color-text-muted)]">
                <th className={TH}>Market</th>
                <th className={TH}>Side</th>
                <th className={TH}>Type</th>
                <th className={THR}>Size</th>
                <th className={THR}>Price</th>
                <th className={THR}>Placed</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.id} data-testid="liquid-order-row" className="border-t border-[var(--color-border)]/40">
                  <td className={TD}>
                    <Market base={o.base} symbol={o.symbol} connector={connector} pair={pair} />
                  </td>
                  <td className={`${TD} font-medium ${sideClass(o.side)}`}>{o.side.toUpperCase()}</td>
                  <td className={`${TD} text-[var(--color-text-muted)]`}>
                    {o.kind.toUpperCase()}
                    {o.reduce_only ? " · reduce-only" : ""}
                  </td>
                  <td className={TDR}>{fmtSize(o.size)}</td>
                  <td className={TDR}>{formatPriceSig(o.trigger_price ?? o.limit_price)}</td>
                  <td className={`${TDR} text-[var(--color-text-muted)]`}>{fmtDate(o.placed_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>

      <Section title={`Closed trades (${closed.length}) · net ${fmtUsd(closedNet, true)}`}>
        {closed.length === 0 ? (
          <Empty text="No closed trades" />
        ) : (
          <table className="w-full">
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-wider text-[var(--color-text-muted)]">
                <th className={TH}>Closed</th>
                <th className={TH}>Market</th>
                <th className={TH}>Side</th>
                <th className={THR}>Size</th>
                <th className={THR}>Entry</th>
                <th className={THR}>Exit</th>
                <th className={THR}>Fees</th>
                <th className={THR}>Net PnL</th>
              </tr>
            </thead>
            <tbody>
              {closed.map((t, i) => (
                <tr key={`${t.symbol}:${t.closed_at}:${i}`} data-testid="liquid-closed-row" className="border-t border-[var(--color-border)]/40">
                  <td className={`${TD} text-[var(--color-text-muted)]`}>{fmtDate(t.closed_at)}</td>
                  <td className={TD}>
                    <Market base={t.base} symbol={t.symbol} connector={connector} pair={pair} />
                  </td>
                  <td className={`${TD} font-medium ${sideClass(t.side)}`}>{t.side.toUpperCase()}</td>
                  <td className={TDR}>{fmtSize(t.size)}</td>
                  <td className={TDR}>{formatPriceSig(t.entry_price)}</td>
                  <td className={TDR}>{formatPriceSig(t.exit_price)}</td>
                  <td className={`${TDR} text-[var(--color-text-muted)]`}>{fmtUsd(-t.fees, true)}</td>
                  <td className={`${TDR} ${pnlColor(t.net_pnl ?? 0)}`} title={t.complete ? undefined : "Liquid saw only part of this trade"}>
                    {fmtUsd(t.net_pnl, true)}
                    {!t.complete && " *"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {data.history_note && (
          <p className="px-3 pb-2 text-[10px] text-[var(--color-text-muted)]">{data.history_note}</p>
        )}
      </Section>
    </div>
  );
}
