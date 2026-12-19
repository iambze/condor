import { describe, expect, it } from "vitest";

import { SCROLL_SNAP_SECONDS, shiftHistoryEnd } from "./historyScroll";

const NOW = 1_800_000_123;

describe("shiftHistoryEnd", () => {
  it("moves the live window back, snapped to the cache grid", () => {
    const end = shiftHistoryEnd(null, -21600, NOW)!;
    expect(end % SCROLL_SNAP_SECONDS).toBe(0);
    expect(Math.abs(end - (NOW - 21600))).toBeLessThanOrEqual(SCROLL_SNAP_SECONDS / 2);
  });

  it("moves a scrolled window forward from where it is", () => {
    expect(shiftHistoryEnd(1_799_000_100, 3000, NOW)).toBe(1_799_003_100);
  });

  it("returns to live instead of opening a window in the future", () => {
    expect(shiftHistoryEnd(NOW - 3600, 7200, NOW)).toBeNull();
    expect(shiftHistoryEnd(null, 60, NOW)).toBeNull();
  });
});
