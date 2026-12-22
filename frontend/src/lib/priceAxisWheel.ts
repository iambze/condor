/**
 * Wheel zoom of the price axis and of the plot, with an autoscale escape hatch.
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

/** Zoom the time axis by `factor` around the bar under `x` (pixels from the plot's left edge). */
function zoomTime(chart: IChartApi, x: number, factor: number): void {
  const ts = chart.timeScale();
  const range = ts.getVisibleLogicalRange();
  const anchor = ts.coordinateToLogical(x);
  if (!range || anchor == null) return;
  const next = zoomRange({ from: range.from, to: range.to }, anchor, factor);
  if (next.to > next.from) ts.setVisibleLogicalRange(next);
}

/**
 * Wheel behaviour of a chart:
 *  - over the price axis: zoom prices around the pointer, time untouched;
 *  - over the plot: zoom prices around the pointer AND time (the library already
 *    anchors the time zoom on the pointer);
 *  - Shift + wheel over the plot: time only;
 *  - double click on the plot: back to price autoscale.
 * Any price zoom turns autoscale off; `onManual(true)` tells the UI so it can
 * offer an "Auto" button, `onManual(false)` fires when autoscale is restored here.
 */
export function attachPriceAxisWheel(
  container: HTMLElement,
  chart: IChartApi,
  series: ISeriesApi<SeriesType>,
  onManual?: (manual: boolean) => void,
): () => void {
  const zoomPrices = (e: WheelEvent, top: number): boolean => {
    const scale = chart.priceScale("right");
    const range = scale.getVisibleRange();
    if (!range) return false;
    const anchor = series.coordinateToPrice(e.clientY - top);
    const next = zoomRange(range, anchor ?? (range.from + range.to) / 2, wheelZoomFactor(e.deltaY));
    if (!(next.to > next.from)) return false;
    scale.setVisibleRange(next);
    onManual?.(true);
    return true;
  };
  const onWheel = (e: WheelEvent) => {
    const rect = container.getBoundingClientRect();
    const axisWidth = chart.priceScale("right").width();
    const onAxis = axisWidth > 0 && e.clientX >= rect.right - axisWidth;
    if (onAxis) {
      if (!chart.priceScale("right").getVisibleRange()) return;
      e.preventDefault();
      e.stopPropagation();
      zoomPrices(e, rect.top);
      return;
    }
    // Chrome turns Shift+wheel into a horizontal scroll; take it over as a time zoom.
    if (e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      const dy = e.deltaY || e.deltaX;
      zoomTime(chart, e.clientX - rect.left, wheelZoomFactor(dy));
      return;
    }
    if (e.deltaY !== 0) zoomPrices(e, rect.top); // the library zooms the time
  };
  const onDblClick = (e: MouseEvent) => {
    const rect = container.getBoundingClientRect();
    if (e.clientX >= rect.right - chart.priceScale("right").width()) return; // the library handles the axis
    chart.priceScale("right").applyOptions({ autoScale: true });
    onManual?.(false);
  };
  container.addEventListener("wheel", onWheel, { capture: true, passive: false });
  container.addEventListener("dblclick", onDblClick);
  return () => {
    container.removeEventListener("wheel", onWheel, { capture: true });
    container.removeEventListener("dblclick", onDblClick);
  };
}
