import { describe, expect, it } from "vitest";

import type { ChartPriceMapping } from "@/components/executor/types";
import { draftChartProps } from "./draftChartProps";

const DRAFT: ChartPriceMapping = {
  startPrice: 0.24,
  endPrice: 0.27,
  limitPrice: 0.25,
  side: 1,
  minSpread: 0.001,
  activePickField: "limit",
  extraLines: [{ price: 0.23, label: "SL", color: "red" } as never],
  lineLabels: { limit: "Entry" },
};

describe("draftChartProps", () => {
  it("passes the draft through while the panel is open", () => {
    expect(draftChartProps(DRAFT, false)).toBe(DRAFT);
  });

  it("draws no draft line once the panel is folded", () => {
    const out = draftChartProps(DRAFT, true);
    expect(out.startPrice).toBe(0);
    expect(out.endPrice).toBe(0);
    expect(out.limitPrice).toBe(0);
    expect(out.extraLines).toEqual([]);
    expect(out.activePickField).toBeNull();
    expect(out.side).toBe(1);
  });
});
