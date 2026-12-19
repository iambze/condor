/**
 * The portfolio header says when it has no answer (FP-10).
 *
 * Every tile in the strip read only its query's `data`, so a failed request
 * folded to `0`, `+$0.00` and "No history data available": an API outage
 * reading as an idle account with nothing in it. A tile whose query failed
 * now reads "—" and says what could not be loaded; the history chart says the
 * load failed and offers to ask again.
 *
 * Needs a DOM, so this file overrides vitest's default `node` environment.
 *
 * @vitest-environment jsdom
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ServerContext } from "@/hooks/useServer";

const calls = vi.hoisted(() => ({
  getPortfolio: vi.fn(),
  getBots: vi.fn(),
  getExecutors: vi.fn(),
  getExecutorsSummary: vi.fn(),
  getPortfolioHistory: vi.fn(),
  getConsolidatedPositions: vi.fn(),
  getAgents: vi.fn(),
  getActiveOrders: vi.fn(),
}));

vi.mock("@/lib/api", () => ({ api: calls }));

vi.mock("@/hooks/useWebSocket", () => ({ useCondorWebSocket: () => {} }));
vi.mock("@/hooks/useLpPositions", () => ({
  useLpPositions: () => ({ positions: [], label: "", isLoading: false }),
}));
vi.mock("@/hooks/useRates", () => ({
  useRates: () => ({
    convert: (value: number) => ({ value, converted: true }),
    formatValueDetailed: (v: number) => String(v),
    formatPnlValue: (v: number) => String(v),
    resolvedSymbol: "$",
  }),
}));
vi.mock("@/components/portfolio/PositionsTab", () => ({ PositionsTab: () => null }));

const { Portfolio } = await import("./Portfolio");

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

let container: HTMLDivElement;
let root: Root;

async function render(path = "/portfolio") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ServerContext.Provider value={{ server: "s1", setServer: () => {} }}>
          <MemoryRouter initialEntries={[path]}>
            <Portfolio />
          </MemoryRouter>
        </ServerContext.Provider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

/** A strip tile's whole text, found by its label. */
function tile(label: string): string {
  const el = [...container.querySelectorAll("span")].find((s) => s.textContent === label);
  if (!el?.parentElement) throw new Error(`no ${label} tile`);
  return el.parentElement.textContent ?? "";
}

const history = (...totals: number[]) => ({
  points: totals.map((total_usd, i) => ({ timestamp: 1_700_000_000 + i * 3600, total_usd })),
  top_tokens: [],
});

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  for (const fn of Object.values(calls)) fn.mockReset();
  calls.getPortfolio.mockResolvedValue({ total_usd: 120, connectors: [] });
  calls.getBots.mockResolvedValue({ bots: [{ bot_name: "b1" }], controllers: [] });
  calls.getExecutors.mockResolvedValue([]);
  calls.getExecutorsSummary.mockResolvedValue({ count: 3, pnl: 5, volume: 900, converted: true });
  calls.getPortfolioHistory.mockResolvedValue(history(100, 110));
  calls.getConsolidatedPositions.mockResolvedValue({ executor_positions: [], bot_positions: [] });
  calls.getAgents.mockResolvedValue([]);
  calls.getActiveOrders.mockResolvedValue({ orders: [] });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("Portfolio strip, when a tile's request fails", () => {
  it("reads normally when everything answers", async () => {
    await render();

    expect(tile("Bots")).toContain("1");
    expect(tile("Bots")).toContain("0 controllers");
    expect(tile("Executors")).toContain("0 active");
    expect(tile("Executors")).toContain("3 in 1W");
    expect(tile("Agents")).toContain("0 total");
  });

  it("does not report zero bots when the bots request failed", async () => {
    calls.getBots.mockRejectedValue(new Error("down"));
    await render();

    expect(tile("Bots")).toContain("—");
    expect(tile("Bots")).toContain("Could not load bots");
    expect(tile("Bots")).not.toContain("0 controllers");
  });

  // The bots route answers an unreachable trading server in band — a 200 with
  // `server_online: false` and empty lists — so the query resolves and only
  // the flag says the server never answered.
  it("does not report zero bots when the server answered offline", async () => {
    calls.getBots.mockResolvedValue({
      bots: [],
      controllers: [],
      total_pnl: 0,
      total_volume: 0,
      server_online: false,
      error_hint: "Connection error",
    });
    await render();

    expect(tile("Bots")).toContain("—");
    expect(tile("Bots")).toContain("Could not load bots");
    expect(tile("Bots")).not.toContain("0 controllers");
  });

  it("says the period summary failed instead of loading for ever", async () => {
    calls.getExecutorsSummary.mockRejectedValue(new Error("down"));
    await render();

    expect(tile("Executors")).toContain("Could not load 1W");
    expect(tile("Executors")).not.toContain("Loading");
  });

  it("does not report zero active executors or zero agents on a failure", async () => {
    calls.getExecutors.mockRejectedValue(new Error("down"));
    calls.getAgents.mockRejectedValue(new Error("down"));
    await render();

    expect(tile("Executors")).not.toContain("0 active");
    expect(tile("Agents")).toContain("Could not load agents");
  });
});

describe("Portfolio history chart", () => {
  it("says the load failed, with Retry, instead of 'No history data available'", async () => {
    calls.getPortfolioHistory.mockRejectedValue(new Error("down"));
    await render();

    const state = container.querySelector<HTMLElement>('[data-chart-state="error"]');
    expect(state?.textContent).toContain("Could not load portfolio history");
    expect(container.textContent).not.toContain("No history data available");

    calls.getPortfolioHistory.mockResolvedValue(history(100, 110));
    const before = calls.getPortfolioHistory.mock.calls.length;
    await act(async () => {
      state!.querySelector("button")!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(calls.getPortfolioHistory.mock.calls.length).toBeGreaterThan(before);
  });

  it("says the load failed when the server answered offline, not that there is no history", async () => {
    calls.getPortfolioHistory.mockResolvedValue({
      ...history(),
      server_online: false,
      error_hint: "Unable to reach server",
    });
    await render();

    const state = container.querySelector<HTMLElement>('[data-chart-state="error"]');
    expect(state?.textContent).toContain("Could not load portfolio history");
    expect(container.textContent).not.toContain("No history data available");

    calls.getPortfolioHistory.mockResolvedValue(history(100, 110));
    await act(async () => {
      state!.querySelector("button")!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    for (let i = 0; i < 4; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
    expect(container.querySelector('[data-chart-state="error"]')).toBeNull();
  });

  it("still says there is no history when the request answers with none", async () => {
    calls.getPortfolioHistory.mockResolvedValue(history());
    await render();

    expect(container.textContent).toContain("No history data available");
    expect(container.querySelector('[data-chart-state="error"]')).toBeNull();
  });
});

/**
 * The arrow beside the total is the period's last history point minus its
 * first -- both ends from the one series.
 *
 * FP-15 made it "live total − first point". The live total is deduped for
 * unified accounts and the history is not, so the two are different quantities:
 * an account double-counted in history showed a permanent false loss.
 */
describe("Portfolio period change", () => {
  it("measures the period between the history's own two ends, not against the live total", async () => {
    // Defaults: live total 120, history [100, 110].
    await render();

    expect(tile("Portfolio")).toContain("+$10.00");
    expect(tile("Portfolio")).not.toContain("+$20.00");
    expect(container.querySelector('[title^="Change in portfolio value over 1W"]')).not.toBeNull();
  });

  it("shows no false loss when history double-counts what the live total dedupes", async () => {
    // A unified account: history carries it twice (240), the live total once (120).
    calls.getPortfolioHistory.mockResolvedValue(history(240, 240));
    await render();

    expect(tile("Portfolio")).not.toContain("-$");
    expect(tile("Portfolio")).toContain("+$0.00");
  });

  it("shows no change at all when the period has no history to measure from", async () => {
    calls.getPortfolioHistory.mockResolvedValue(history());
    await render();

    expect(tile("Portfolio")).not.toContain("+$");
    expect(tile("Portfolio")).not.toContain("-$");
  });
});

const button = (text: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(text));

async function click(el: HTMLElement | undefined) {
  if (!el) throw new Error("no such button");
  await act(async () => el.click());
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

describe("Portfolio period selector", () => {
  it("offers 6H to 1Y, with the day labelled 24H", async () => {
    await render();
    const labels = [...container.querySelectorAll("button")].map((b) => b.textContent?.trim());
    for (const p of ["6H", "12H", "24H", "1W", "1M", "3M", "1Y"]) expect(labels).toContain(p);
    expect(labels).not.toContain("1H");
  });

  it("drives the executor totals and the history from the picked window", async () => {
    await render();
    await click(button("6H"));

    expect(calls.getExecutorsSummary).toHaveBeenCalledWith("s1", "6H");
    expect(calls.getPortfolioHistory.mock.calls.some((c) => c[0] === "s1" && c[1] === "6H")).toBe(true);
    expect(tile("Executors")).toContain("3 in 6H");
  });

  it("reads the window from the address, so a reload keeps it", async () => {
    await render("/portfolio?period=1Y");
    expect(calls.getExecutorsSummary).toHaveBeenCalledWith("s1", "1Y");
    expect(tile("Executors")).toContain("3 in 1Y");
  });

  it("falls back to 1W on an unknown window", async () => {
    await render("/portfolio?period=1H");
    expect(tile("Executors")).toContain("3 in 1W");
  });
});

describe("Portfolio Orders tab", () => {
  it("counts and lists open orders from every connector", async () => {
    calls.getActiveOrders.mockResolvedValue({
      orders: [
        {
          order_id: "o1",
          account_name: "master_account",
          connector_name: "hyperliquid_perpetual",
          trading_pair: "UNI-USD",
          trade_type: "BUY",
          order_type: "LIMIT",
          amount: 10,
          filled_amount: 0,
          price: 4.2,
          status: "OPEN",
          created_at: null,
        },
      ],
    });
    await render("/portfolio?tab=orders");

    expect(button("Orders")?.textContent).toContain("(1)");
    const link = [...container.querySelectorAll("a")].find((a) => a.textContent === "UNI-USD");
    expect(link?.getAttribute("href")).toBe("/trade?connector=hyperliquid_perpetual&pair=UNI-USD");
    // Read-only: no cancel control on the Portfolio.
    expect(button("Cancel")).toBeUndefined();
  });

  it("says when there are none", async () => {
    await render("/portfolio?tab=orders");
    expect(container.textContent).toContain("No open orders");
  });
});

describe("Portfolio history scrolling", () => {
  const ariaButton = (label: string) => {
    const el = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    if (!el) throw new Error(`no ${label} button`);
    return el;
  };
  const windowLabel = () => container.querySelector("[data-history-window]")?.textContent ?? null;

  it("starts on the live window, which cannot go forward", async () => {
    await render("/portfolio?period=6H");
    expect(ariaButton("Scroll forward in time").disabled).toBe(true);
    expect(button("Live")?.disabled).toBe(true);
    expect(windowLabel()).toBeNull();
    // Live sits between the two arrows.
    const order = [...container.querySelectorAll("[data-history-scroll] button")].map(
      (b) => b.getAttribute("aria-label") ?? b.textContent,
    );
    expect(order).toEqual(["Scroll back in time", "Live", "Scroll forward in time"]);
  });

  it("goes back half a window, says which window it shows, and Live returns to now", async () => {
    await render("/portfolio?period=12H");
    const before = Date.now() / 1000;
    await click(ariaButton("Scroll back in time"));

    const scrolled = calls.getPortfolioHistory.mock.calls.find((c) => c[1] === "12H" && c[3] != null);
    expect(scrolled).toBeDefined();
    const end = scrolled![3] as number;
    expect(Math.abs(end - (before - 21600))).toBeLessThanOrEqual(300);
    expect(windowLabel()).toContain("→");
    expect(ariaButton("Scroll forward in time").disabled).toBe(false);

    await click(button("Live"));
    expect(windowLabel()).toBeNull();
  });

  it("cannot go back past the start of the history", async () => {
    const now = Math.floor(Date.now() / 1000);
    // The only snapshots are from the last hour of a 1D window.
    calls.getPortfolioHistory.mockResolvedValue({
      points: [
        { timestamp: now - 3600, total_usd: 100 },
        { timestamp: now - 60, total_usd: 101 },
      ],
      top_tokens: [],
    });
    await render("/portfolio?period=1D");
    expect(ariaButton("Scroll back in time").disabled).toBe(true);
  });
});
