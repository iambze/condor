import { describe, expect, it } from "vitest";
import type { ActiveOrder, ConsolidatedPosition } from "./api";
import { focusParam, parseFocus, resolveFocus, tradeHref, type FocusSpec } from "./chartFocus";
import type { ExecutorOverlay } from "./executor-overlays";

function overlay(id: string, partial: Partial<ExecutorOverlay> = {}): ExecutorOverlay {
  return {
    executorId: id,
    type: "position",
    side: "buy",
    status: "running",
    closeType: "",
    pnl: 0,
    pnlPct: 0,
    volume: 0,
    fees: 0,
    priceLines: [],
    markers: [],
    timeRange: { start: 1_000, end: 2_000 },
    ...partial,
  };
}

function order(partial: Partial<ActiveOrder> = {}): ActiveOrder {
  return {
    order_id: "o1",
    account_name: "master_account",
    connector_name: "hyperliquid_perpetual",
    trading_pair: "ONDO-USD",
    trade_type: "SELL",
    order_type: "LIMIT",
    amount: 10,
    filled_amount: 0,
    price: 1.2,
    status: "OPEN",
    created_at: "2026-12-21T10:00:00Z",
    ...partial,
  };
}

function position(partial: Partial<ConsolidatedPosition> = {}): ConsolidatedPosition {
  return {
    connector_name: "hyperliquid_perpetual",
    trading_pair: "ONDO-USD",
    position_side: "LONG",
    amount: 10,
    entry_price: 1.0,
    notional_value: 10,
    current_price: 1.1,
    unrealized_pnl: 1,
    realized_pnl: 0,
    cum_fees: 0,
    executor_count: 0,
    leverage: 1,
    controller_id: "",
    source: "exchange",
    source_name: "",
    ...partial,
  } as ConsolidatedPosition;
}

const empty = { overlays: [], orders: [], positions: [], nowSec: 5_000 };

describe("focus param", () => {
  it.each<FocusSpec>([
    { kind: "executor", id: "abc:1" },
    { kind: "order", id: "o-1" },
    { kind: "position", side: "SHORT" },
  ])("round-trips %o", (spec) => {
    expect(parseFocus(focusParam(spec))).toEqual(spec);
  });

  it("rejects garbage", () => {
    expect(parseFocus("nope")).toBeNull();
    expect(parseFocus("thing:1")).toBeNull();
    expect(parseFocus("order:")).toBeNull();
    expect(parseFocus(null)).toBeNull();
  });

  it("builds a /trade link carrying the focus", () => {
    const href = tradeHref("hyperliquid_perpetual", "ONDO-USD", { kind: "order", id: "o 1" });
    const q = new URLSearchParams(href.split("?")[1]);
    expect(q.get("pair")).toBe("ONDO-USD");
    expect(parseFocus(q.get("focus"))).toEqual({ kind: "order", id: "o 1" });
  });
});

describe("resolveFocus", () => {
  it("resolves a known executor, and waits for an unknown one", () => {
    const data = { ...empty, overlays: [overlay("e1")] };
    expect(resolveFocus({ kind: "executor", id: "e1" }, data)).toEqual({ executorId: "e1" });
    expect(resolveFocus({ kind: "executor", id: "e2" }, data)).toBeNull();
  });

  it("maps an order to the executor whose level it sits on (its TP)", () => {
    const tp = overlay("withTp", {
      priceLines: [{ price: 1.2, label: "TP", color: "", style: "dashed" }],
    });
    const data = { ...empty, overlays: [overlay("other"), tp], orders: [order()] };
    expect(resolveFocus({ kind: "order", id: "o1" }, data)).toEqual({ executorId: "withTp" });
  });

  it("maps an order to the only active executor of the market", () => {
    const data = { ...empty, overlays: [overlay("only"), overlay("done", { status: "terminated" })], orders: [order()] };
    expect(resolveFocus({ kind: "order", id: "o1" }, data)).toEqual({ executorId: "only" });
  });

  it("frames a bare order on its price from its creation", () => {
    const res = resolveFocus({ kind: "order", id: "o1" }, { ...empty, orders: [order()] });
    expect(res).toEqual({
      target: {
        key: "order:o1",
        timeRange: { start: Date.parse("2026-12-21T10:00:00Z") / 1000, end: 5_000 },
        levels: [1.2],
      },
    });
  });

  it("maps a position to its linked executor, else one on its side", () => {
    const linked = { ...empty, overlays: [overlay("a"), overlay("b")], positions: [position({ executor_ids: ["b"] })] };
    expect(resolveFocus({ kind: "position", side: "LONG" }, linked)).toEqual({ executorId: "b" });

    const bySide = {
      ...empty,
      overlays: [overlay("short", { side: "sell" }), overlay("long")],
      positions: [position()],
    };
    expect(resolveFocus({ kind: "position", side: "LONG" }, bySide)).toEqual({ executorId: "long" });
  });

  it("frames a bare position on entry and current price", () => {
    const res = resolveFocus({ kind: "position", side: "LONG" }, { ...empty, positions: [position()] });
    expect(res).toEqual({
      target: { key: "position:LONG", timeRange: { start: 5_000, end: 5_000 }, levels: [1.0, 1.1] },
    });
  });
});
