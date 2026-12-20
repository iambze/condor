/**
 * The ambiance is its own choice: stored per device, put on <html> as
 * `data-ambiance`, and absent for the default Condor look (so the base theme
 * CSS applies untouched). An unknown stored value falls back to Condor.
 *
 * @vitest-environment jsdom
 */

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AMBIANCE_KEY } from "@/lib/sessionState";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.resetModules();
  localStorage.clear();
  document.documentElement.removeAttribute("data-ambiance");
  window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as never;
});

async function mount() {
  const mod = await import("@/hooks/useTheme");
  let api!: ReturnType<typeof mod.useTheme>;
  function Probe() {
    api = mod.useTheme();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Probe)));
  return () => api;
}

describe("ambiance", () => {
  it("defaults to Condor, with no attribute", async () => {
    const get = await mount();
    expect(get().ambiance).toBe("condor");
    expect(document.documentElement.hasAttribute("data-ambiance")).toBe(false);
  });

  it("applies, stores and clears a choice", async () => {
    const get = await mount();
    act(() => get().setAmbiance("disco"));
    expect(document.documentElement.getAttribute("data-ambiance")).toBe("disco");
    expect(localStorage.getItem(AMBIANCE_KEY)).toBe("disco");
    act(() => get().setAmbiance("condor"));
    expect(document.documentElement.hasAttribute("data-ambiance")).toBe(false);
    expect(localStorage.getItem(AMBIANCE_KEY)).toBeNull();
  });

  it("restores a stored ambiance and ignores an unknown one", async () => {
    localStorage.setItem(AMBIANCE_KEY, "funk");
    expect((await mount())().ambiance).toBe("funk");
    vi.resetModules();
    localStorage.setItem(AMBIANCE_KEY, "polka");
    expect((await mount())().ambiance).toBe("condor");
  });
});
