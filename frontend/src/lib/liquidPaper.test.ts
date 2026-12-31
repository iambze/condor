import { describe, expect, it } from "vitest";

import type { LiquidPaperResponse } from "@/lib/api";
import { isSameMarket, liquidChartLines, liquidCount } from "./liquidPaper";

const DATA: LiquidPaperResponse = {
  available: true,
  paper: true,
  account: { equity: 11000, available: 10800, margin_used: 200 },
  positions: [{
    symbol: "VVV-PERP", base: "VVV", side: "long", size: 16.1, entry_price: 34.79, mark_price: 34.8,
    leverage: 3, unrealized_pnl: 0.1, roe: 0.001, liquidation_price: 27.8, margin: 187,
    take_profit: 35.913, stop_loss: 34.104,
  }],
  orders: [
    { id: "1", symbol: "xyz:DRAM-PERP", base: "xyz:DRAM", side: "sell", kind: "limit", size: 100,
      limit_price: 38.72, trigger_price: null, reduce_only: false, placed_at: null },
    { id: "2", symbol: "VVV-PERP", base: "VVV", side: "sell", kind: "tp", size: 16.1,
      limit_price: 35.913, trigger_price: 35.913, reduce_only: true, placed_at: null },
  ],
  closed: [],
};

describe("isSameMarket", () => {
  it("matches the base on a Hyperliquid connector only", () => {
    expect(isSameMarket("VVV", "hyperliquid_perpetual", "VVV-USD")).toBe(true);
    expect(isSameMarket("xyz:DRAM", "hyperliquid_perpetual", "XYZ:DRAM-USD")).toBe(true);
    expect(isSameMarket("VVV", "binance_perpetual", "VVV-USDT")).toBe(false);
    expect(isSameMarket("VVV", "hyperliquid_perpetual", "BTC-USD")).toBe(false);
  });
});

describe("liquidChartLines", () => {
  it("draws entry, TP and SL of the position on this market, not its trigger orders twice", () => {
    const lines = liquidChartLines(DATA, "hyperliquid_perpetual", "VVV-USD");
    expect(lines.map((l) => [l.label, l.price])).toEqual([
      ["Liquid LONG entry", 34.79],
      ["Liquid TP", 35.913],
      ["Liquid SL", 34.104],
    ]);
    expect(lines.every((l) => l.slot === undefined)).toBe(true);
  });

  it("draws a resting limit order on its market", () => {
    const lines = liquidChartLines(DATA, "hyperliquid_perpetual", "xyz:DRAM-USD");
    expect(lines).toEqual([expect.objectContaining({ label: "Liquid SELL limit", price: 38.72, lineStyle: "dotted" })]);
  });

  it("draws nothing unless the snapshot is paper", () => {
    expect(liquidChartLines({ ...DATA, paper: false }, "hyperliquid_perpetual", "VVV-USD")).toEqual([]);
    expect(liquidChartLines({ ...DATA, paper: null }, "hyperliquid_perpetual", "VVV-USD")).toEqual([]);
    expect(liquidChartLines(undefined, "hyperliquid_perpetual", "VVV-USD")).toEqual([]);
  });
});

describe("liquidCount", () => {
  it("counts positions and resting orders, none when not paper", () => {
    expect(liquidCount(DATA)).toBe(3);
    expect(liquidCount({ available: true, paper: false })).toBeNull();
    expect(liquidCount({ available: false })).toBeNull();
  });
});
