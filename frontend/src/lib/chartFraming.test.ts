import { describe, expect, it } from "vitest";
import {
  FRAME_BARS_AFTER,
  FRAME_BARS_BEFORE,
  frameAutoscale,
  overlayPriceLevels,
  selectionLogicalRange,
} from "./chartFraming";
import type { ExecutorOverlay } from "./executor-overlays";

function overlay(partial: Partial<ExecutorOverlay>): ExecutorOverlay {
  return {
    executorId: "e",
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
    timeRange: { start: 0, end: 0 },
    ...partial,
  };
}

describe("overlayPriceLevels", () => {
  it("collects entry, SL/TP lines, markers, segment and grid bounds", () => {
    const levels = overlayPriceLevels(
      overlay({
        entryPrice: 100,
        priceLines: [
          { price: 95, label: "SL", color: "", style: "dashed" },
          { price: 110, label: "TP", color: "", style: "dashed" },
        ],
        markers: [{ time: 1, price: 101, position: "belowBar", shape: "arrowUp", color: "", text: "" }],
        segment: { entryTime: 1, entryPrice: 100, exitTime: 2, exitPrice: 104, color: "" },
        gridBox: { startTime: 1, endTime: 2, startPrice: 90, endPrice: 120, limitPrice: 85, color: "" },
      }),
    );
    expect(Math.min(...levels)).toBe(85);
    expect(Math.max(...levels)).toBe(120);
    expect(levels).toEqual(expect.arrayContaining([95, 110, 101, 104]));
  });

  it("drops missing, zero and non-finite prices", () => {
    expect(overlayPriceLevels(overlay({ entryPrice: 0, exitPrice: NaN }))).toEqual([]);
  });
});

describe("selectionLogicalRange", () => {
  const T0 = 1_766_000_000; // a real epoch, so ms detection (> 1e12) applies
  const bars = Array.from({ length: 200 }, (_, i) => T0 + i * 60); // 1m bars

  it("pads a short executor by a fixed number of bars", () => {
    const r = selectionLogicalRange(bars, { start: T0 + 100 * 60, end: T0 + 102 * 60 });
    expect(r).toEqual({ from: 100 - FRAME_BARS_BEFORE, to: 102 + FRAME_BARS_AFTER });
  });

  it("pads a long executor by a share of its span", () => {
    const r = selectionLogicalRange(bars, { start: T0 + 50 * 60, end: T0 + 150 * 60 });
    expect(r).toEqual({ from: 20, to: 180 });
  });

  it("leaves room right of an open position ending on the last bar", () => {
    const r = selectionLogicalRange(bars, { start: T0 + 190 * 60, end: T0 + 10_000 * 60 })!;
    expect(r.to).toBeGreaterThan(199);
  });

  it("accepts millisecond timestamps", () => {
    const r = selectionLogicalRange(bars, { start: (T0 + 100 * 60) * 1000, end: (T0 + 102 * 60) * 1000 });
    expect(r).toEqual({ from: 100 - FRAME_BARS_BEFORE, to: 102 + FRAME_BARS_AFTER });
  });

  it("shows at least a quarter of the picked range", () => {
    // 6h range on 1m bars: >= 90 bars, extra split two thirds before.
    const r = selectionLogicalRange(bars, { start: T0 + 150 * 60, end: T0 + 152 * 60 }, 6 * 3600)!;
    expect(r.to - r.from).toBeGreaterThanOrEqual(90);
    expect(150 - r.from).toBeGreaterThan(r.to - 152);
  });

  it("leaves a frame already wider than the range share alone", () => {
    const r = selectionLogicalRange(bars, { start: T0 + 50 * 60, end: T0 + 150 * 60 }, 3600);
    expect(r).toEqual({ from: 20, to: 180 });
  });

  it("is null without bars", () => {
    expect(selectionLogicalRange([], { start: 1, end: 2 })).toBeNull();
  });
});

describe("frameAutoscale", () => {
  it("widens the candle range to every level, with margin", () => {
    const out = frameAutoscale({ priceRange: { minValue: 98, maxValue: 102 } }, [90, 115]);
    expect(out!.priceRange!.minValue).toBeLessThan(90);
    expect(out!.priceRange!.maxValue).toBeGreaterThan(115);
  });

  it("returns the candles' range untouched without levels", () => {
    const original = { priceRange: { minValue: 98, maxValue: 102 } };
    expect(frameAutoscale(original, [])).toBe(original);
  });

  it("works before any candle is drawn", () => {
    const none = null as { priceRange: { minValue: number; maxValue: number } | null } | null;
    const out = frameAutoscale(none, [100]);
    expect(out!.priceRange!.minValue).toBeLessThan(100);
    expect(out!.priceRange!.maxValue).toBeGreaterThan(100);
  });
});
