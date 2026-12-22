/**
 * Mouse wheel over a chart's price axis zooms the price range, not the time.
 *
 * lightweight-charts sends every wheel event to the time scale, wherever the
 * pointer is. Traders expect the wheel on the price axis (the right-hand strip)
 * to stretch the prices around the pointer, as on TradingView. The library has
 * no option for it, so this listens in the capture phase on the chart's
 * container, keeps the event away from the library when the pointer is over the
 * axis, and sets the visible price range itself. Zooming switches the price
 * autoscale off; whatever re-frames the chart (autoScale: true) turns it back on.
 */
import type { IChartApi, ISeriesApi, SeriesType } from "lightweight-charts";

/** Zoom factor of one wheel event: the range grows when scrolling down. */
export function wheelZoomFactor(deltaY: number): number {
  const f = Math.exp(Math.max(-300, Math.min(300, deltaY)) * 0.0015);
  return Math.max(0.5, Math.min(2, f));
}

/** The range after zooming by `factor` around `anchor`, which keeps its screen position. */
export function zoomRange(
  range: { from: number; to: number },
  anchor: number,
  factor: number,
): { from: number; to: number } {
  return {
    from: anchor - (anchor - range.from) * factor,
    to: anchor + (range.to - anchor) * factor,
  };
}

export function attachPriceAxisWheel(
  container: HTMLElement,
  chart: IChartApi,
  series: ISeriesApi<SeriesType>,
): () => void {
  const onWheel = (e: WheelEvent) => {
    const scale = chart.priceScale("right");
    const rect = container.getBoundingClientRect();
    const axisWidth = scale.width();
    if (axisWidth <= 0 || e.clientX < rect.right - axisWidth) return; // not on the axis
    const range = scale.getVisibleRange();
    if (!range) return;
    e.preventDefault();
    e.stopPropagation();
    const anchor = series.coordinateToPrice(e.clientY - rect.top);
    const next = zoomRange(range, anchor ?? (range.from + range.to) / 2, wheelZoomFactor(e.deltaY));
    if (!(next.to > next.from)) return;
    scale.setVisibleRange(next);
  };
  container.addEventListener("wheel", onWheel, { capture: true, passive: false });
  return () => container.removeEventListener("wheel", onWheel, { capture: true });
}
