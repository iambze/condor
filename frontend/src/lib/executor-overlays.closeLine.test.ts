/**
 * @vitest-environment jsdom
 *
 * The "Close" price line is drawn for a closed executor only. On a running one
 * its price is the executor's last seen mark — a lagging copy of the live price
 * line beside it, which read as a level of its own.
 */

import { describe, expect, it } from "vitest";

import type { ExecutorInfo } from "./api";
import { computeExecutorOverlay } from "./executor-overlays";

function executor(patch: Partial<ExecutorInfo> = {}): ExecutorInfo {
  return {
    id: "e1",
    type: "position",
    connector: "hyperliquid_perpetual",
    trading_pair: "HYPE-USD",
    side: "BUY",
    status: "RUNNING",
    close_type: "",
    pnl: 0.03,
    volume: 55,
    timestamp: 1_797_600_000,
    controller_id: "c1",
    cum_fees_quote: 0.01,
    net_pnl_pct: 0.001,
    entry_price: 4.4526,
    current_price: 4.4556,
    close_timestamp: 0,
    custom_info: {},
    config: { entry_price: 4.4526 },
    ...patch,
  };
}

const closeLines = (ex: ExecutorInfo) =>
  computeExecutorOverlay(ex).priceLines.filter((l) => l.label === "Close");

describe("Close price line", () => {
  it.each(["position", "custom"])("is not drawn on a running %s executor", (type) => {
    expect(closeLines(executor({ type }))).toEqual([]);
  });

  it.each(["position", "custom"])("is drawn at the exit of a closed %s executor", (type) => {
    const lines = closeLines(
      executor({ type, status: "TERMINATED", close_type: "TAKE_PROFIT", close_timestamp: 1_797_610_000 }),
    );
    expect(lines.map((l) => l.price)).toEqual([4.4556]);
  });
});
