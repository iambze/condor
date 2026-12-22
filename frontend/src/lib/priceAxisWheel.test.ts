// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { attachPriceAxisWheel, wheelZoomFactor, zoomRange } from "./priceAxisWheel";

describe("zoomRange", () => {
  it("keeps the anchor price where it is", () => {
    const r = zoomRange({ from: 100, to: 200 }, 125, 2);
    expect(r).toEqual({ from: 75, to: 275 });
    expect((125 - r.from) / (r.to - r.from)).toBeCloseTo(0.25, 5);
  });
  it("shrinks the range for a factor under 1", () => {
    expect(zoomRange({ from: 0, to: 100 }, 50, 0.5)).toEqual({ from: 25, to: 75 });
  });
});

describe("wheelZoomFactor", () => {
  it("grows on scroll down, shrinks on scroll up, and is bounded", () => {
    expect(wheelZoomFactor(100)).toBeGreaterThan(1);
    expect(wheelZoomFactor(-100)).toBeLessThan(1);
    expect(wheelZoomFactor(1e6)).toBeLessThanOrEqual(2);
    expect(wheelZoomFactor(-1e6)).toBeGreaterThanOrEqual(0.5);
  });
});

describe("attachPriceAxisWheel", () => {
  function setup() {
    const container = document.createElement("div");
    container.getBoundingClientRect = () => ({ left: 0, top: 0, right: 500, bottom: 300, width: 500, height: 300, x: 0, y: 0, toJSON() {} });
    const setVisibleRange = vi.fn();
    const applyOptions = vi.fn();
    const setLogical = vi.fn();
    const onManual = vi.fn();
    const chart = {
      priceScale: () => ({ width: () => 60, getVisibleRange: () => ({ from: 100, to: 200 }), setVisibleRange, applyOptions }),
      timeScale: () => ({ getVisibleLogicalRange: () => ({ from: 0, to: 100 }), coordinateToLogical: () => 50, setVisibleLogicalRange: setLogical }),
    };
    const series = { coordinateToPrice: () => 150 };
    const detach = attachPriceAxisWheel(container, chart as never, series as never, onManual);
    return { container, setVisibleRange, detach, applyOptions, setLogical, onManual };
  }
  const wheel = (x: number) => new WheelEvent("wheel", { clientX: x, clientY: 50, deltaY: 100, cancelable: true, bubbles: true });

  it("zooms prices and blocks the time zoom over the axis", () => {
    const { container, setVisibleRange } = setup();
    const inner = vi.fn();
    container.addEventListener("wheel", inner);
    const ev = wheel(480);
    container.dispatchEvent(ev);
    expect(setVisibleRange).toHaveBeenCalledOnce();
    expect(ev.defaultPrevented).toBe(true);
    expect(inner).not.toHaveBeenCalled();
  });

  it("zooms prices over the plot but leaves the time zoom to the library", () => {
    const { container, setVisibleRange, onManual } = setup();
    const inner = vi.fn();
    container.addEventListener("wheel", inner);
    const ev = wheel(200);
    container.dispatchEvent(ev);
    expect(setVisibleRange).toHaveBeenCalledOnce();
    expect(onManual).toHaveBeenCalledWith(true);
    expect(ev.defaultPrevented).toBe(false);
    expect(inner).toHaveBeenCalledOnce();
  });

  it("Shift + wheel zooms time only", () => {
    const { container, setVisibleRange, setLogical } = setup();
    const inner = vi.fn();
    container.addEventListener("wheel", inner);
    container.dispatchEvent(new WheelEvent("wheel", { clientX: 200, clientY: 50, deltaY: 100, shiftKey: true, cancelable: true, bubbles: true }));
    expect(setLogical).toHaveBeenCalledOnce();
    expect(setVisibleRange).not.toHaveBeenCalled();
    expect(inner).not.toHaveBeenCalled();
  });

  it("double click on the plot restores autoscale", () => {
    const { container, applyOptions, onManual } = setup();
    container.dispatchEvent(new MouseEvent("dblclick", { clientX: 200, bubbles: true }));
    expect(applyOptions).toHaveBeenCalledWith({ autoScale: true });
    expect(onManual).toHaveBeenCalledWith(false);
  });

  it("detaches", () => {
    const { container, setVisibleRange, detach } = setup();
    detach();
    container.dispatchEvent(wheel(480));
    expect(setVisibleRange).not.toHaveBeenCalled();
  });
});
