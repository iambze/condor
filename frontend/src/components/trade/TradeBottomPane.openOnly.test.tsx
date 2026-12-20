/**
 * The trade pane lists only executors that are still running.
 *
 * A terminated position executor (a WLD trade closed by its time limit a day
 * earlier) kept a "Position" row on the Executors tab, which read as a
 * position still open. Closed executors belong to Activity; here the pane
 * counts and lists running ones only, and points to Activity for the rest.
 *
 * @vitest-environment jsdom
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ServerContext } from "@/hooks/useServer";
import type { ExecutorInfo } from "@/lib/api";
import { TradeBottomPane } from "./TradeBottomPane";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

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
    id: "x",
    type: "position",
    connector: "hyperliquid_perpetual",
    trading_pair: "WLD-USD",
    side: "BUY",
    status: "running",
    close_type: "",
    pnl: 0,
    volume: 0,
    timestamp: 1_797_000_000,
    controller_id: "main",
    cum_fees_quote: 0,
    net_pnl_pct: 0,
    entry_price: 0,
    current_price: 0,
    close_timestamp: 0,
    custom_info: {},
    config: {},
    ...over,
  } as ExecutorInfo;
}

const RUNNING = executor({ id: "G1zhCam1KozDiM55", pnl: 0.5, volume: 30 });
const CLOSED = executor({
  id: "3tXy8JVLYJ71JkrF",
  status: "terminated",
  close_type: "TIME_LIMIT",
  pnl: 0.17,
  volume: 22.23,
});

let container: HTMLDivElement;
let root: Root;

async function mount(executors: ExecutorInfo[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <ServerContext.Provider value={{ server: "prod", setServer: () => {} }}>
            <TradeBottomPane
              executors={executors}
              positions={[]}
              isLoadingPositions={false}
              connector="hyperliquid_perpetual"
              pair="WLD-USD"
              isSpot={false}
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

function tabLabel(): string {
  const hit = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.trim().startsWith("Executors ("),
  );
  return hit?.textContent?.trim() ?? "";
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

describe("TradeBottomPane lists running executors only", () => {
  it("hides a terminated executor and leaves the running one", async () => {
    await mount([CLOSED, RUNNING]);
    const text = document.body.textContent ?? "";
    const cells = [...document.querySelectorAll('[data-testid="executor-pair"]')];
    expect(cells.map((c) => c.getAttribute("title"))).toEqual(["G1zhCam1KozDiM55"]);
    expect(document.querySelector('[title="3tXy8JVLYJ71JkrF"]')).toBeNull();
    expect(tabLabel()).toBe("Executors (1)");
    expect(text).toContain("1 running executor");
  });

  it("leaves closed executors out of the PnL and volume totals", async () => {
    await mount([CLOSED, RUNNING]);
    const text = document.body.textContent ?? "";
    expect(text).toContain("30");
    expect(text).not.toContain("52.23");
  });

  it("points to Activity when only closed executors exist", async () => {
    await mount([CLOSED]);
    expect(document.querySelector('[data-testid="executor-pair"]')).toBeNull();
    expect(tabLabel()).toBe("Executors (0)");
    const note = document.querySelector('[data-testid="closed-executors-note"]');
    expect(note?.textContent).toContain("1 closed");
    expect(note?.querySelector("a")?.getAttribute("href")).toBe("/bots");
  });
});

describe("TradeBottomPane names executors by pair", () => {
  it("shows the trading pair, not the executor id, with the id on hover", async () => {
    await mount([RUNNING]);
    const cell = document.querySelector('[data-testid="executor-pair"]');
    expect(cell?.textContent).toBe("WLD-USD");
    expect(cell?.getAttribute("title")).toBe("G1zhCam1KozDiM55");
    const headers = [...document.querySelectorAll("th")].map((th) => th.textContent?.trim());
    expect(headers).toContain("Pair");
    expect(headers).not.toContain("ID");
  });
});

describe("TradeBottomPane on Hyperliquid", () => {
  it("offers a Closed trades tab", async () => {
    await mount([RUNNING]);
    const labels = [...document.querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(labels).toContain("Closed trades");
  });
});
