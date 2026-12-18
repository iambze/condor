import { describe, expect, it } from "vitest";

import { formatDuration, readTripleBarrier } from "./tripleBarrier";

describe("readTripleBarrier", () => {
  it("reads barriers nested in triple_barrier_config (position executor from the API)", () => {
    const b = readTripleBarrier({
      triple_barrier_config: {
        stop_loss: 0.0177,
        take_profit: 0.0251,
        time_limit: 43200,
        trailing_stop: null,
      },
    });
    expect(b).toEqual({ stopLoss: 0.0177, takeProfit: 0.0251, timeLimit: 43200 });
  });

  it("parses a JSON-string triple_barrier_config", () => {
    const b = readTripleBarrier({
      triple_barrier_config: JSON.stringify({ stop_loss: "0.02", take_profit: "0.03" }),
    });
    expect(b).toEqual({ stopLoss: 0.02, takeProfit: 0.03, timeLimit: null });
  });

  it("falls back to top-level fields", () => {
    const b = readTripleBarrier({ stop_loss: 0.01, take_profit: 0.02 });
    expect(b).toEqual({ stopLoss: 0.01, takeProfit: 0.02, timeLimit: null });
  });

  it("treats -1, 0 and missing values as disabled", () => {
    const b = readTripleBarrier({
      stop_loss: -1,
      triple_barrier_config: { take_profit: 0, time_limit: null },
    });
    expect(b).toEqual({ stopLoss: null, takeProfit: null, timeLimit: null });
  });

  it("handles a missing config", () => {
    expect(readTripleBarrier(undefined)).toEqual({
      stopLoss: null,
      takeProfit: null,
      timeLimit: null,
    });
  });
});

describe("formatDuration", () => {
  it("formats hours, minutes and days", () => {
    expect(formatDuration(43200)).toBe("12h");
    expect(formatDuration(5400)).toBe("1h30m");
    expect(formatDuration(2700)).toBe("45m");
    expect(formatDuration(187200)).toBe("2d 4h");
  });
});
