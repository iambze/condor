/**
 * Auto-framing of the trade chart on a selected executor.
 *
 * Selecting a position or an order should show it whole: from its entry to
 * now (or its close) on the time axis, and every level it carries -- entry,
 * SL, TP, limit, close, grid bounds -- on the price axis. The time window is
 * counted in bars of the interval on screen, so it reads the same at 1m and 4h.
 */
import type { ExecutorOverlay } from "./executor-overlays";

/** Bars of context kept before the entry and after the end, at minimum. */
export const FRAME_BARS_BEFORE = 20;
export const FRAME_BARS_AFTER = 10;
/** Share of the executor's own span added on each side, when that is larger. */
export const FRAME_SPAN_PAD = 0.3;
/** Share of the framed price span added above and below the outermost level. */
export const FRAME_PRICE_PAD = 0.05;

/** Something the chart can frame: a span of time and the prices that matter in it. */
export interface FrameTarget {
  /** Stable identity: framing runs once per key. */
  key: string;
  timeRange: { start: number; end: number };
  levels: number[];
}

const toSec = (ts: number) => (ts > 1e12 ? Math.floor(ts / 1000) : ts);

/** Every finite, positive price the overlay draws. */
export function overlayPriceLevels(overlay: ExecutorOverlay): number[] {
  const raw: (number | undefined)[] = [
    overlay.entryPrice,
    overlay.exitPrice,
    ...overlay.priceLines.map((l) => l.price),
    ...overlay.markers.map((m) => m.price),
  ];
  if (overlay.segment) raw.push(overlay.segment.entryPrice, overlay.segment.exitPrice);
  if (overlay.gridBox) {
    raw.push(overlay.gridBox.startPrice, overlay.gridBox.endPrice, overlay.gridBox.limitPrice);
  }
  return raw.filter((p): p is number => typeof p === "number" && Number.isFinite(p) && p > 0);
}

export function overlayFrameTarget(overlay: ExecutorOverlay): FrameTarget {
  return { key: overlay.executorId, timeRange: overlay.timeRange, levels: overlayPriceLevels(overlay) };
}

/** Index of the bar at or just before `t` (seconds); -1 before the first bar. */
function barIndexAtOrBefore(barTimes: readonly number[], t: number): number {
  let lo = 0;
  let hi = barTimes.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (barTimes[mid] <= t) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/** Smallest share of the chart's range a selection frame shows. */
export const FRAME_MIN_RANGE_SHARE = 0.25;

/**
 * The logical (bar-index) range that shows the executor's lifetime with
 * context on both sides. Logical indices may run past the last bar, which is
 * what leaves room to the right of a still-open position.
 *
 * `barTimes` are the series' bar timestamps in seconds, ascending. With
 * `rangeSeconds` (the range picked on the chart), the frame is never narrower
 * than `FRAME_MIN_RANGE_SHARE` of it, so a young position on 1m bars is not
 * blown up to a few dozen candles: the extra goes two thirds before, one after.
 */
export function selectionLogicalRange(
  barTimes: readonly number[],
  timeRange: { start: number; end: number },
  rangeSeconds?: number,
): { from: number; to: number } | null {
  if (!barTimes.length) return null;
  const last = barTimes.length - 1;
  const start = toSec(timeRange.start);
  const end = Math.max(toSec(timeRange.end), start);

  const startIdx = Math.max(0, barIndexAtOrBefore(barTimes, start));
  const endIdx = Math.min(last, Math.max(startIdx, barIndexAtOrBefore(barTimes, end)));
  const spanBars = endIdx - startIdx;

  let before = Math.max(FRAME_BARS_BEFORE, Math.ceil(spanBars * FRAME_SPAN_PAD));
  let after = Math.max(FRAME_BARS_AFTER, Math.ceil(spanBars * FRAME_SPAN_PAD));

  const barSec = last > 0 ? (barTimes[last] - barTimes[0]) / last : 0;
  if (rangeSeconds && rangeSeconds > 0 && barSec > 0) {
    const minBars = Math.ceil((rangeSeconds * FRAME_MIN_RANGE_SHARE) / barSec);
    const missing = minBars - (spanBars + before + after);
    if (missing > 0) {
      before += Math.ceil((missing * 2) / 3);
      after += Math.floor(missing / 3);
    }
  }
  return { from: startIdx - before, to: endIdx + after };
}

interface PriceRange {
  minValue: number;
  maxValue: number;
}

/**
 * Widen the candles' own autoscale range so every selected level fits, with a
 * small margin. With no levels the candles' range is returned untouched.
 */
export function frameAutoscale<T extends { priceRange: PriceRange | null } | null>(
  original: T,
  levels: readonly number[],
): T {
  if (!levels.length) return original;
  let lo = Math.min(...levels);
  let hi = Math.max(...levels);
  if (original?.priceRange) {
    lo = Math.min(lo, original.priceRange.minValue);
    hi = Math.max(hi, original.priceRange.maxValue);
  }
  const pad = (hi - lo) * FRAME_PRICE_PAD || hi * 0.01;
  const priceRange = { minValue: lo - pad, maxValue: hi + pad };
  return (original ? { ...original, priceRange } : { priceRange }) as T;
}
