/** Scrolled window ends snap to this grid so nearby scrolls share a cache entry. */
export const SCROLL_SNAP_SECONDS = 300;

/**
 * Where a scroll of `deltaSeconds` (negative = back in time) from `end` lands.
 * `null` is the live window ending now; a window that would end in the future
 * snaps back to live rather than showing empty space ahead of now.
 */
export function shiftHistoryEnd(end: number | null, deltaSeconds: number, nowSeconds: number): number | null {
  const from = end ?? nowSeconds;
  const target = Math.round((from + deltaSeconds) / SCROLL_SNAP_SECONDS) * SCROLL_SNAP_SECONDS;
  return target >= nowSeconds - SCROLL_SNAP_SECONDS ? null : target;
}
