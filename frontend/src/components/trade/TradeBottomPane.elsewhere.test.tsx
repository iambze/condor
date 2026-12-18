/**
 * The Trade pane lists the market on screen, but a trade an agent opened on
 * another market — or on the perp side while the page shows spot — must still
 * have a row: running executors and open positions elsewhere are listed under
 * the market's own rows, as links to their market.
 *
 * @vitest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { positionsElsewhere, runningElsewhere } from "@/hooks/useOpenElsewhere";
import { ServerContext } from "@/hooks/useServer";
import type { ConsolidatedPosition, ExecutorInfo } from "@/lib/api";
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

async function mount(props: { elsewhereExecutors?: ExecutorInfo[]; elsewherePositions?: ConsolidatedPosition[] }) {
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
  it("lists a running executor on another market as a link to it", async () => {
    await mount({ elsewhereExecutors: [executor({})] });

    expect(tab("Executors").textContent).toContain("(0 + 1)");
    const section = document.querySelector("[data-testid=executors-elsewhere]");
    const link = section?.querySelector("a");
    expect(link?.textContent).toBe("VVV-USD");
    expect(link?.getAttribute("href")).toBe("/trade?connector=hyperliquid_perpetual&pair=VVV-USD");
    expect(section?.textContent).toContain("hyperliquid_perpetual");
  });

  it("lists an open position on another market as a link to it", async () => {
    await mount({ elsewherePositions: [position({})] });
    expect(tab("Positions").textContent).toContain("(0 + 1)");
    await act(async () => tab("Positions").click());

    const section = document.querySelector("[data-testid=positions-elsewhere]");
    expect(section?.querySelector("a")?.getAttribute("href")).toBe(
      "/trade?connector=hyperliquid_perpetual&pair=VVV-USD",
    );
    expect(section?.textContent).toContain("LONG");
    expect(section?.textContent).toContain("0.93");
  });

  it("adds nothing when every trade is on the market on screen", async () => {
    await mount({});
    expect(tab("Executors").textContent).toBe("Executors (0)");
    expect(document.querySelector("[data-testid=executors-elsewhere]")).toBeNull();
  });
});
