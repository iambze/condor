/**
 * The Trade pane lists the market on screen, but a trade an agent opened on
 * another market — or on the perp side while the page shows spot — must still
 * have a row: running executors and open positions elsewhere are listed under
 * the market's own rows, as links to their market.
 *
 * @vitest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { positionsElsewhere, runningElsewhere } from "@/hooks/useOpenElsewhere";
import { ServerContext } from "@/hooks/useServer";
import { api, type ConsolidatedPosition, type ExecutorInfo } from "@/lib/api";
import { TradeBottomPane } from "./TradeBottomPane";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getActiveOrders: vi.fn(async () => ({ orders: [] })),
      getPortfolio: vi.fn(async () => ({ server: "prod", connectors: [], total_usd: 0 })),
      getRates: vi.fn(async () => ({ rates: {} })),
      getHyperliquidClosedTrades: vi.fn(async () => ({ address: "", trades: [] })),
    },
  };
});

function executor(over: Partial<ExecutorInfo>): ExecutorInfo {
  return {
    id: "ex-vvv",
    type: "position",
    connector: "hyperliquid_perpetual",
    trading_pair: "VVV-USD",
    side: "BUY",
    status: "RUNNING",
    close_type: "",
    pnl: 0.07,
    volume: 25.37,
    timestamp: 1797618271,
    controller_id: "hyperliquid_scanner.scan_and_trade_11",
    cum_fees_quote: 0.006,
    net_pnl_pct: 0.28,
    entry_price: 27.276,
    current_price: 27.36,
    close_timestamp: 0,
    custom_info: {},
    config: { entry_price: 27.276 },
    ...over,
  };
}

function position(over: Partial<ConsolidatedPosition>): ConsolidatedPosition {
  return {
    connector_name: "hyperliquid_perpetual",
    trading_pair: "VVV-USD",
    position_side: "LONG",
    amount: 0.93,
    entry_price: 27.276,
    notional_value: 25.4,
    current_price: 27.378,
    unrealized_pnl: 0.09,
    realized_pnl: 0,
    cum_fees: 0.006,
    executor_count: 1,
    leverage: 2,
    controller_id: "hyperliquid_scanner.scan_and_trade_11",
    source: "executor",
    source_name: "hyperliquid_scanner",
    ...over,
  };
}

describe("runningElsewhere", () => {
  it("keeps running executors on other markets only", () => {
    const rows = runningElsewhere(
      [
        executor({ id: "vvv-perp" }),
        executor({ id: "btc-here", trading_pair: "BTC-USD" }),
        executor({ id: "vvv-done", status: "TERMINATED", close_type: "STOP_LOSS" }),
      ],
      "hyperliquid_perpetual",
      "BTC-USD",
    );
    expect(rows.map((e) => e.id)).toEqual(["vvv-perp"]);
  });

  it("treats the same pair on another connector as elsewhere", () => {
    const rows = runningElsewhere([executor({})], "hyperliquid", "VVV-USD");
    expect(rows.map((e) => e.id)).toEqual(["ex-vvv"]);
  });
});

describe("positionsElsewhere", () => {
  it("drops the market on screen and empty rows, from every source", () => {
    const rows = positionsElsewhere(
      {
        executor_positions: [position({}), position({ trading_pair: "BTC-USD" })],
        bot_positions: [],
        exchange_positions: [position({ trading_pair: "HYPE-USD", source: "exchange" }), position({ trading_pair: "SOL-USD", amount: 0 })],
      } as never,
      "hyperliquid_perpetual",
      "BTC-USD",
    );
    expect(rows.map((p) => p.trading_pair)).toEqual(["VVV-USD", "HYPE-USD"]);
  });
});

let container: HTMLDivElement;
let root: Root;

function closedTrade(time: number) {
  return {
    coin: "VVV", trading_pair: "VVV-USD", side: "LONG", size: 1, entry_price: 27, exit_price: 28,
    closed_pnl: 1, fee: 0.01, net_pnl: 0.99, time, oid: time, liquidation: false,
  };
}

async function mount(props: Partial<ComponentProps<typeof TradeBottomPane>>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <ServerContext.Provider value={{ server: "prod", setServer: () => {} }}>
            <TradeBottomPane
              executors={[]}
              positions={[]}
              isLoadingPositions={false}
              connector="hyperliquid"
              pair="BTC-USDC"
              isSpot
              {...props}
            />
          </ServerContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  });
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}

function tab(prefix: string): HTMLButtonElement {
  const hit = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.trim().startsWith(prefix),
  );
  if (!hit) throw new Error(`no tab "${prefix}"`);
  return hit as HTMLButtonElement;
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("TradeBottomPane other markets", () => {
  it("lists a running executor on another market in the same table, linked to it", async () => {
    await mount({
      executors: [executor({ id: "btc-here", connector: "hyperliquid", trading_pair: "BTC-USDC", status: "running" })],
      elsewhereExecutors: [executor({})],
    });

    expect(tab("Executors").textContent).toBe("Executors (2)");
    const rows = [...document.querySelectorAll("[data-testid^=executor-row]")];
    expect(rows.map((r) => r.getAttribute("data-testid"))).toEqual(["executor-row", "executor-row-elsewhere"]);
    const link = rows[1].querySelector("a");
    expect(link?.textContent).toBe("VVV-USD");
    expect(link?.getAttribute("href")).toBe("/trade?connector=hyperliquid_perpetual&pair=VVV-USD&focus=executor%3Aex-vvv");
    expect(rows[1].textContent).toContain("hyperliquid_perpetual");
  });

  it("does not select a row from another market on the chart", async () => {
    const onExecutorSelect = vi.fn();
    await mount({ elsewhereExecutors: [executor({})], onExecutorSelect });
    await act(async () => (document.querySelector("[data-testid=executor-row-elsewhere]") as HTMLElement).click());
    expect(onExecutorSelect).not.toHaveBeenCalled();
  });

  it("lists an open position on another market in the same list, linked to it", async () => {
    await mount({
      positions: [position({ connector_name: "hyperliquid", trading_pair: "BTC-USDC" })],
      elsewherePositions: [position({})],
    });
    expect(tab("Positions").textContent).toBe("Positions (2)");
    await act(async () => tab("Positions").click());

    const here = document.querySelector("[data-testid=position-row]");
    const other = document.querySelector("[data-testid=position-row-elsewhere]");
    expect(here?.querySelector("a")).toBeNull();
    expect(here?.querySelector("[title='Clear position']")).not.toBeNull();
    expect(other?.querySelector("a")?.getAttribute("href")).toBe(
      "/trade?connector=hyperliquid_perpetual&pair=VVV-USD&focus=position%3ALONG",
    );
    expect(other?.textContent).toContain("LONG");
    expect(other?.querySelector("[title='Clear position']")).toBeNull();
  });

  it("counts one total when every trade is on the market on screen", async () => {
    await mount({});
    expect(tab("Executors").textContent).toBe("Executors (0)");
    expect(document.querySelector("[data-testid=executor-row-elsewhere]")).toBeNull();
  });
});

describe("TradeBottomPane folded by its page", () => {
  it("shows only the handle while folded, and asks the page to open", async () => {
    const onExpandedChange = vi.fn();
    await mount({ expanded: false, onExpandedChange, elsewhereExecutors: [executor({})] });
    expect(document.querySelector("[data-testid=trade-pane-toggle]")?.textContent).toContain("1 running executor");
    expect([...document.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Executors"))).toBe(false);
    await act(async () => (document.querySelector("[data-testid=trade-pane-toggle]") as HTMLElement).click());
    expect(onExpandedChange).toHaveBeenCalledWith(true);
  });
});

describe("TradeBottomPane closed trades count", () => {
  it("counts the trades closed within the chart's range, as the tab lists them", async () => {
    const now = Date.now();
    vi.mocked(api.getHyperliquidClosedTrades).mockResolvedValue({
      address: "0x0000000000000000000000000000000000000001",
      trades: [
        closedTrade(now - 3600_000),
        closedTrade(now - 20 * 3600_000),
        closedTrade(now - 2 * 86400_000),
      ],
    } as never);
    await mount({ connector: "hyperliquid_perpetual", rangeSeconds: 86400 });
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(tab("Closed trades").textContent).toBe("Closed trades (2)");

    await act(async () => tab("Closed trades").click());
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(document.querySelectorAll("[data-testid=closed-trade-row]")).toHaveLength(2);
    expect(document.querySelector("[data-testid=closed-totals]")?.textContent).toContain("2 trades · 1D");
  });

  it("shows no count until a wallet is set", async () => {
    vi.mocked(api.getHyperliquidClosedTrades).mockResolvedValue({ address: "", trades: [] } as never);
    await mount({ connector: "hyperliquid_perpetual", rangeSeconds: 86400 });
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(tab("Closed trades").textContent).toBe("Closed trades");
  });
});
