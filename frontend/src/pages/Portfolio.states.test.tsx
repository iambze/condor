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
  getHyperliquidClosedTrades: vi.fn(),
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
  localStorage.clear(); // a remembered period or fold must not leak between tests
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
  calls.getHyperliquidClosedTrades.mockResolvedValue({ address: "", trades: [] });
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
    expect(tile("Executors")).toContain("3 in 7D");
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

    expect(tile("Executors")).toContain("Could not load 7D");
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
    expect(container.querySelector('[title^="Change in portfolio value over 7D"]')).not.toBeNull();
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

describe("Portfolio period menu", () => {
  const menu = () => container.querySelector<HTMLButtonElement>('button[aria-label="Chart period"]');
  const options = () =>
    [...container.querySelectorAll('[role="option"]')].map((o) => o.textContent?.trim());

  it("sits on the chart and offers 12h to All", async () => {
    await render();
    expect(menu()?.textContent).toContain("7D");
    await click(menu()!);
    expect(options()).toEqual(["12h", "24h", "7D", "30D", "6M", "All"]);
  });

  it("drives the executor totals and the history from the picked window", async () => {
    await render();
    await click(menu()!);
    await click([...container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((o) => o.textContent === "6M"));

    expect(calls.getExecutorsSummary).toHaveBeenCalledWith("s1", "6M");
    expect(calls.getPortfolioHistory.mock.calls.some((c) => c[0] === "s1" && c[1] === "6M")).toBe(true);
    expect(tile("Executors")).toContain("3 in 6M");
    expect(options()).toEqual([]);
  });

  it("reads the window from the address, so a reload keeps it", async () => {
    await render("/portfolio?period=ALL");
    expect(calls.getExecutorsSummary).toHaveBeenCalledWith("s1", "ALL");
    expect(tile("Executors")).toContain("3 in all time");
  });

  it("falls back to 7D on a window it no longer offers", async () => {
    await render("/portfolio?period=3M");
    expect(tile("Executors")).toContain("3 in 7D");
  });

  it("always shows the window ending now: no scrolling back, no Live button", async () => {
    await render("/portfolio?period=12H");
    expect(container.querySelector('button[aria-label="Scroll back in time"]')).toBeNull();
    expect(button("Live")).toBeUndefined();
    expect(calls.getPortfolioHistory.mock.calls.every((c) => c[3] == null)).toBe(true);
  });
});

describe("Portfolio Trades tile", () => {
  const now = Date.now();
  const trade = (hoursAgo: number, net: number) => ({
    coin: "ETH",
    trading_pair: "ETH-USD",
    side: "LONG",
    time: now - hoursAgo * 3600_000,
    size: 1,
    entry_price: 1,
    exit_price: 1,
    closed_pnl: net + 0.1,
    fee: 0.1,
    net_pnl: net,
    liquidation: false,
    oid: hoursAgo,
  });

  it("counts the trades closed over the period, with win rate and net PnL", async () => {
    calls.getHyperliquidClosedTrades.mockResolvedValue({
      address: "0x" + "a".repeat(40),
      // Two inside 7D (one win), one a month old.
      trades: [trade(2, 1.5), trade(30, -0.5), trade(24 * 40, 9)],
    });
    await render();

    expect(calls.getHyperliquidClosedTrades).toHaveBeenCalledWith("s1", 365);
    expect(tile("Trades")).toContain("2");
    expect(tile("Trades")).toContain("50% win");
    expect(tile("Trades")).toContain("7D");
    expect(container.querySelector('[title^="Net realized PnL of the trades closed over 7D"]')?.textContent).toContain("1.00");
  });

  it("says where to set the wallet when none is set", async () => {
    await render();
    expect(tile("Trades")).toContain("Set the wallet in Closed trades");
  });

  it("does not read as zero trades when Hyperliquid could not be read", async () => {
    calls.getHyperliquidClosedTrades.mockRejectedValue(new Error("down"));
    await render();
    expect(tile("Trades")).toContain("Could not load trades");
  });
});

describe("Portfolio Closed trades tab", () => {
  const trade = (hoursAgo: number) => ({
    coin: "UNI",
    trading_pair: "UNI-USD",
    side: "SHORT",
    time: Date.now() - hoursAgo * 3600_000,
    size: 10,
    entry_price: 4.2,
    exit_price: 4.0,
    closed_pnl: 2,
    fee: 0.1,
    net_pnl: 1.9,
    liquidation: false,
    oid: hoursAgo,
  });
  beforeEach(() => {
    calls.getHyperliquidClosedTrades.mockResolvedValue({
      address: "0x" + "a".repeat(40),
      // Two inside 7D, one 40 days old.
      trades: [trade(1), trade(30), trade(24 * 40)],
    });
  });

  it("lists and counts only the trades closed in the period (7D)", async () => {
    await render("/portfolio?tab=closed");
    expect(calls.getHyperliquidClosedTrades).toHaveBeenCalledWith("s1", 365);
    expect(button("Closed trades")?.textContent).toContain("(2)");
    expect(container.querySelectorAll('[data-testid="closed-trade-row"]').length).toBe(2);
    expect(container.textContent).toContain("2 trades · 7D");
  });

  it("follows a longer period (6M)", async () => {
    await render("/portfolio?tab=closed&period=6M");
    expect(button("Closed trades")?.textContent).toContain("(3)");
    expect(container.querySelectorAll('[data-testid="closed-trade-row"]').length).toBe(3);
    expect(container.textContent).toContain("3 trades · 6M");
  });
});

describe("Portfolio token table", () => {
  const rowTokens = () =>
    [...container.querySelectorAll("tbody tr td:first-child")].map((td) => td.textContent?.trim());

  beforeEach(() => {
    calls.getPortfolio.mockResolvedValue({
      total_usd: 120,
      connectors: [
        {
          connector: "small",
          total_usd: 20,
          balances: [{ token: "AAA", total: 20, usd_value: 20 }],
        },
        {
          connector: "big",
          total_usd: 100,
          balances: [
            { token: "LOW", total: 1000, usd_value: 10 },
            { token: "HIGH", total: 1, usd_value: 90 },
          ],
        },
      ],
    });
  });

  it("opens on the biggest connector and the biggest holding first", async () => {
    await render();
    expect(rowTokens()).toEqual(["big2 tokens", "HIGH", "LOW", "small1 token", "AAA"]);
  });

  it("sorts by a column, and a second click flips it", async () => {
    await render();
    const header = (k: string) => container.querySelector<HTMLButtonElement>(`button[data-sort="${k}"]`)!;

    await click(header("amount"));
    expect(rowTokens()).toEqual(["big2 tokens", "LOW", "HIGH", "small1 token", "AAA"]);

    await click(header("token"));
    expect(rowTokens()).toEqual(["big2 tokens", "HIGH", "LOW", "small1 token", "AAA"]);
    await click(header("token"));
    expect(rowTokens()).toEqual(["small1 token", "AAA", "big2 tokens", "LOW", "HIGH"]);
  });
});

describe("Portfolio pane", () => {
  const toggle = () => container.querySelector<HTMLButtonElement>('[data-testid="portfolio-pane-toggle"]')!;

  it("opens unfolded, folds on its bar, and remembers it", async () => {
    localStorage.removeItem("condor_portfolio_pane");
    await render("/portfolio");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(button("Assets")).toBeDefined();

    await click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(button("Assets")).toBeUndefined();
    expect(localStorage.getItem("condor_portfolio_pane")).toBe("0");
    localStorage.removeItem("condor_portfolio_pane");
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

    expect(button("Open orders")?.textContent).toContain("(1)");
    const link = [...container.querySelectorAll("a")].find((a) => a.textContent === "UNI-USD");
    expect(link?.getAttribute("href")).toBe("/trade?connector=hyperliquid_perpetual&pair=UNI-USD&focus=order%3Ao1");
    // Read-only: no cancel control on the Portfolio.
    expect(button("Cancel")).toBeUndefined();
  });

  it("says when there are none", async () => {
    await render("/portfolio?tab=orders");
    expect(container.textContent).toContain("No open orders");
  });
});

describe("Portfolio remembered view", () => {
  it("falls back to the stored period when the address names none, and the address wins", async () => {
    localStorage.setItem("condor_portfolio_view", JSON.stringify({ period: "1M" }));
    await render("/portfolio");
    expect(calls.getPortfolioHistory).toHaveBeenCalledWith("s1", "1M");
    await render("/portfolio?period=1D");
    expect(calls.getPortfolioHistory).toHaveBeenCalledWith("s1", "1D");
  });
});
