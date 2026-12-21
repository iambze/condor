import { afterEach, describe, expect, it } from "vitest";

import {
  chartTimeOptions,
  formatServerStamp,
  getDisplayTimeZone,
  parseServerStamp,
  setDisplayTimeZone,
  tz,
  zonedParts,
} from "./time";

// 2026-12-21 18:09:30 UTC — winter, so Paris is UTC+1.
const MS = Date.UTC(2026, 11, 21, 18, 9, 30);

afterEach(() => setDisplayTimeZone(null));

describe("display time zone", () => {
  it("re-tells the wall clock in the chosen zone", () => {
    setDisplayTimeZone("Europe/Paris");
    expect(zonedParts(MS)).toMatchObject({ year: 2026, month: 12, day: 21, hour: 19, minute: 9, second: 30 });
    setDisplayTimeZone("UTC");
    expect(zonedParts(MS).hour).toBe(18);
  });

  it("follows summer time", () => {
    setDisplayTimeZone("Europe/Paris");
    expect(zonedParts(Date.UTC(2026, 6, 1, 12, 0)).hour).toBe(14);
  });

  it("crosses midnight into the next day", () => {
    setDisplayTimeZone("Asia/Tokyo");
    expect(zonedParts(Date.UTC(2026, 11, 31, 20, 0))).toMatchObject({ year: 2027, month: 1, day: 1, hour: 5 });
  });

  it("ignores an unknown zone and falls back to the browser's", () => {
    setDisplayTimeZone("Europe/Pariss");
    expect(getDisplayTimeZone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it("hands the zone to toLocale*String", () => {
    setDisplayTimeZone("Europe/Paris");
    expect(new Date(MS).toLocaleTimeString("en-US", tz({ hour12: false, hour: "2-digit", minute: "2-digit" }))).toBe(
      "19:09",
    );
  });
});

describe("server stamps", () => {
  it("reads the journal's UTC text in every shape it comes in", () => {
    const want = Date.UTC(2026, 11, 21, 18, 9);
    expect(parseServerStamp("2026-12-21 18:09")).toBe(want);
    expect(parseServerStamp("2026-12-21 18:09 UTC")).toBe(want);
    expect(parseServerStamp("2026-12-21T18:09:00Z")).toBe(want);
    expect(parseServerStamp("about an hour ago")).toBeNull();
  });

  it("re-tells a stamp in the display zone, and leaves anything else alone", () => {
    setDisplayTimeZone("Europe/Paris");
    expect(formatServerStamp("2026-12-21 18:09")).toBe("2026-12-21 19:09");
    expect(formatServerStamp("18:09 UTC")).toBe("18:09 UTC");
    expect(formatServerStamp(undefined)).toBe("");
  });
});

describe("chart formatters", () => {
  it("label the crosshair and the axis in the display zone, not UTC", () => {
    setDisplayTimeZone("Europe/Paris");
    const { timeFormatter, tickMarkFormatter } = chartTimeOptions();
    expect(timeFormatter(MS / 1000)).toBe("2026-12-21 19:09");
    expect(tickMarkFormatter(MS / 1000, 3)).toBe("19:09");
    expect(tickMarkFormatter(Date.UTC(2026, 11, 21, 23, 30) / 1000, 2)).toBe("22");
  });
});
