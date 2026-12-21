/**
 * The trade pane's Open orders tab: a limit entry resting on the exchange has
 * no row anywhere else until it fills, so the tab lists every open order on every
 * connector — the market on screen first, other markets as links to theirs.
 *
 * @vitest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ServerContext } from "@/hooks/useServer";
import type { ActiveOrder } from "@/lib/api";
import { sortActiveOrders } from "@/lib/activeOrders";
import { TradeBottomPane } from "./TradeBottomPane";

const getActiveOrders = vi.fn();

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getActiveOrders: (...args: unknown[]) => getActiveOrders(...args),
      getPortfolio: vi.fn(async () => ({ server: "prod", connectors: [], total_usd: 0 })),
      getRates: vi.fn(async () => ({ rates: {} })),
    },
  };
});

function order(over: Partial<ActiveOrder>): ActiveOrder {
  return {
    order_id: "o1",
    account_name: "master_account",
    connector_name: "hyperliquid_perpetual",
    trading_pair: "PUMP-USD",
    trade_type: "BUY",
    order_type: "LIMIT",
    amount: 8437,
    filled_amount: 0,
    price: 0.002608,
    status: "OPEN",
    created_at: "2026-12-18T15:58:53+00:00",
    ...over,
  };
}

let container: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}

/** Flush until `check` holds: under a loaded run the query can need more than one pass. */
async function waitFor(check: () => boolean) {
  for (let i = 0; i < 50 && !check(); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

async function mount(pair: string, connector = "hyperliquid_perpetual") {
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
              connector={connector}
              pair={pair}
              isSpot={connector === "hyperliquid"}
            />
          </ServerContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  });
  await flush();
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
  getActiveOrders.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("sortActiveOrders", () => {
  it("puts the market on screen first, then newest first", () => {
    const rows = sortActiveOrders(
      [
        order({ order_id: "old-other", trading_pair: "PUMP-USD", created_at: "2026-12-18T10:00:00Z" }),
        order({ order_id: "here", trading_pair: "BTC-USD", created_at: "2026-12-18T09:00:00Z" }),
        order({ order_id: "new-other", trading_pair: "VVV-USD", created_at: "2026-12-18T12:00:00Z" }),
      ],
      "BTC-USD",
    );
    expect(rows.map((o) => o.order_id)).toEqual(["here", "new-other", "old-other"]);
  });

  it("ranks the connector on screen ahead of other connectors", () => {
    const rows = sortActiveOrders(
      [
        order({ order_id: "spot-new", connector_name: "hyperliquid", trading_pair: "HYPE-USDC", created_at: "2026-12-18T12:00:00Z" }),
        order({ order_id: "perp-other", trading_pair: "VVV-USD", created_at: "2026-12-18T10:00:00Z" }),
        order({ order_id: "perp-here", trading_pair: "BTC-USD", created_at: "2026-12-18T09:00:00Z" }),
        order({ order_id: "spot-same-pair", connector_name: "hyperliquid", trading_pair: "BTC-USD", created_at: "2026-12-18T11:00:00Z" }),
      ],
      "BTC-USD",
      "hyperliquid_perpetual",
    );
    expect(rows.map((o) => o.order_id)).toEqual(["perp-here", "perp-other", "spot-new", "spot-same-pair"]);
  });
});

describe("TradeBottomPane open orders tab", () => {
  it("asks for every connector's orders and counts them on the tab", async () => {
    getActiveOrders.mockResolvedValue({ orders: [order({})] });
    await mount("BTC-USD");
    await waitFor(() => !!tab("Open orders").textContent?.includes("(1)"));

    expect(getActiveOrders).toHaveBeenCalledWith("prod");
    expect(tab("Open orders").textContent).toContain("(1)");
  });

  it("lists another market's order as a link to that market", async () => {
    getActiveOrders.mockResolvedValue({ orders: [order({})] });
    await mount("BTC-USD");
    await waitFor(() => !!tab("Open orders").textContent?.includes("(1)"));
    await act(async () => tab("Open orders").click());
    await flush();

    const link = [...document.querySelectorAll("a")].find((a) => a.textContent === "PUMP-USD");
    expect(link?.getAttribute("href")).toBe("/trade?connector=hyperliquid_perpetual&pair=PUMP-USD&focus=order%3Ao1");
    expect(document.body.textContent).toContain("BUY");
    expect(document.body.textContent).toContain("LIMIT");
  });

  it("shows a perp order while the page is on the spot connector", async () => {
    getActiveOrders.mockResolvedValue({ orders: [order({ trading_pair: "BTC-USD" })] });
    await mount("BTC-USD", "hyperliquid");
    await waitFor(() => !!tab("Open orders").textContent?.includes("(1)"));
    await act(async () => tab("Open orders").click());
    await flush();

    const link = [...document.querySelectorAll("a")].find((a) => a.textContent === "BTC-USD");
    expect(link?.getAttribute("href")).toBe("/trade?connector=hyperliquid_perpetual&pair=BTC-USD&focus=order%3Ao1");
    expect(document.body.textContent).toContain("hyperliquid_perpetual");
  });

  it("says so when there is nothing resting", async () => {
    getActiveOrders.mockResolvedValue({ orders: [] });
    await mount("BTC-USD");
    await act(async () => tab("Open orders").click());
    await flush();

    expect(document.body.textContent).toContain("No open orders");
  });

  it("tells an API failure apart from an empty book", async () => {
    getActiveOrders.mockResolvedValue({ orders: [], error: "unavailable" });
    await mount("BTC-USD");
    await waitFor(() => getActiveOrders.mock.calls.length > 0);
    await act(async () => tab("Open orders").click());
    await flush();

    expect(document.body.textContent).toContain("Could not read open orders");
  });
});
