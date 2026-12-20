import { describe, expect, it } from "vitest";

import { rangeLabel } from "./closedTrades";

describe("rangeLabel", () => {
  it.each([
    [3600, "1H"],
    [6 * 3600, "6H"],
    [86400, "1D"],
    [30 * 86400, "30D"],
    [3 * 86400 + 3600, "3D"],
  ])("reads %i seconds as %s", (seconds, label) => {
    expect(rangeLabel(seconds)).toBe(label);
  });
});
