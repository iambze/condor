/**
 * The Order history tab reads Hyperliquid's own order history: one row per
 * order, every pair, 50 at a time; and asks for the wallet when none is saved.
 *
 * @vitest-environment jsdom
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HyperliquidHistoricalOrder } from "@/lib/api";

import { ORDER_HISTORY_PAGE, OrderHistoryTab } from "./OrderHistoryTab";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const getHistory = vi.fn();
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getHyperliquidOrderHistory: (...a: unknown[]) => getHistory(...a),
      setHyperliquidWallet: vi.fn(async (_s: string, address: string) => ({ address })),
    },
  };
});

const ADDRESS = "0x0000000000000000000000000000000000000001";

function order(over: Partial<HyperliquidHistoricalOrder>): HyperliquidHistoricalOrder {
  return {
    oid: 1,
    time: 1_797_700_000_000,
    status_time: 1_797_700_000_000,
    coin: "ONDO",
    trading_pair: "ONDO-USD",
    type: "Limit",
    tif: "Gtc",
    direction: "Short",
    size: 120,
    filled_size: 120,
    price: 0.16025,
    value: 19.23,
    reduce_only: false,
    trigger: "",
    tpsl: [],
    status: "filled",
    status_label: "Filled",
    ...over,
  };
}

let container: HTMLDivElement;
let root: Root;

async function mount(pair = "ONDO-USD") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <OrderHistoryTab server="local" pair={pair} connector="hyperliquid_perpetual" active />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  // Let the query settle: wait until the loading line is gone.
  for (let i = 0; i < 50 && (container.textContent ?? "").includes("Loading order history"); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
  }
}

const rows = () => container.querySelectorAll("[data-testid=order-history-row]");

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  getHistory.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("OrderHistoryTab", () => {
  it("shows the first 50 orders, then 50 more on demand", async () => {
    const orders = Array.from({ length: ORDER_HISTORY_PAGE + 7 }, (_, i) => order({ oid: i + 1 }));
    getHistory.mockResolvedValue({ address: ADDRESS, orders });
    await mount();
    expect(rows()).toHaveLength(ORDER_HISTORY_PAGE);
    const more = container.querySelector("[data-testid=order-history-show-more]") as HTMLButtonElement;
    expect(more.textContent).toBe("Show more (7 of 7 left)");
    await act(async () => more.click());
    expect(rows()).toHaveLength(ORDER_HISTORY_PAGE + 7);
    expect(container.querySelector("[data-testid=order-history-show-more]")).toBeNull();
  });

  it("reads like Hyperliquid's row, and links an order on another market", async () => {
    getHistory.mockResolvedValue({
      address: ADDRESS,
      orders: [
        order({ oid: 11, status: "perpMarginRejected", status_label: "Rejected (margin)", filled_size: 0 }),
        order({ oid: 12, coin: "VVV", trading_pair: "VVV-USD", type: "Stop Market", trigger: "Price above 30" }),
      ],
    });
    await mount();
    const [here, other] = [...rows()];
    expect(here.textContent).toContain("Rejected (margin)");
    expect(here.querySelector("a")).toBeNull();
    expect(other.textContent).toContain("Price above 30");
    expect(other.textContent).toContain("Market");
    expect(other.querySelector("a")?.getAttribute("href")).toBe(
      "/trade?connector=hyperliquid_perpetual&pair=VVV-USD",
    );
  });

  it("asks for the wallet when none is saved", async () => {
    getHistory.mockResolvedValue({ address: "", orders: [] });
    await mount();
    expect(container.querySelector("[data-testid=hl-wallet-form]")).not.toBeNull();
  });
});
