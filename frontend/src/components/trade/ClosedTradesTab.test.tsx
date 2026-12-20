/**
 * The Closed trades tab reads Hyperliquid's own history: every pair, newest
 * first, with Hyperliquid's realised PnL; and asks for the public wallet
 * address when none is saved yet.
 *
 * @vitest-environment jsdom
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HyperliquidClosedTrade } from "@/lib/api";
import { closedTotals } from "@/lib/closedTrades";

import { ClosedTradesTab } from "./ClosedTradesTab";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const getClosed = vi.fn();
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getHyperliquidClosedTrades: (...a: unknown[]) => getClosed(...a),
      setHyperliquidWallet: vi.fn(async (_s: string, address: string) => ({ address })),
    },
  };
});

function trade(over: Partial<HyperliquidClosedTrade>): HyperliquidClosedTrade {
  return {
    time: 1_797_700_000_000,
    coin: "WLD",
    trading_pair: "WLD-USD",
    side: "LONG",
    size: 100,
    entry_price: 0.25,
    exit_price: 0.26,
    closed_pnl: 1,
    fee: 0.01,
    net_pnl: 0.99,
    liquidation: false,
    oid: 1,
    ...over,
  };
}

let container: HTMLDivElement;
let root: Root;

async function mount(extra: { sinceMs?: number; windowLabel?: string } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <ClosedTradesTab server="local" pair="WLD-USD" connector="hyperliquid_perpetual" active {...extra} />
        </QueryClientProvider>
      </MemoryRouter>,
    );
  });
  // Let the query settle: wait until the loading line is gone.
  for (let i = 0; i < 50 && (document.body.textContent ?? "").includes("Loading closed trades"); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
  }
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  getClosed.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("ClosedTradesTab", () => {
  it("lists closed trades on every pair, linking the ones off screen", async () => {
    getClosed.mockResolvedValue({
      address: "0x" + "ab".repeat(20),
      trades: [trade({}), trade({ coin: "PUMP", trading_pair: "PUMP-USD", side: "SHORT", net_pnl: -0.5, oid: 2 })],
    });
    await mount();
    const rows = [...document.querySelectorAll('[data-testid="closed-trade-row"]')];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("WLD-USD");
    expect(rows[0].querySelector("a")).toBeNull();
    const link = rows[1].querySelector("a");
    expect(link?.textContent).toBe("PUMP-USD");
    expect(link?.getAttribute("href")).toBe("/trade?connector=hyperliquid_perpetual&pair=PUMP-USD");
    expect(document.querySelector('[data-testid="closed-totals"]')?.textContent).toContain("Win 50%");
  });

  it("asks for the wallet address when none is saved", async () => {
    getClosed.mockResolvedValue({ address: "", trades: [] });
    await mount();
    expect(document.querySelector('[data-testid="hl-wallet-form"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="closed-trade-row"]')).toBeNull();
  });
});

describe("ClosedTradesTab display limit", () => {
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) => trade({ oid: i + 1, time: 1_797_700_000_000 - i * 60_000 }));
  const rows = () => document.querySelectorAll('[data-testid="closed-trade-row"]').length;
  const more = () => document.querySelector<HTMLButtonElement>('[data-testid="closed-show-more"]');

  it("shows 50 rows, adds 50 per Show more, and totals every trade read", async () => {
    getClosed.mockResolvedValue({ address: "0x" + "ab".repeat(20), trades: many(120) });
    await mount();
    expect(rows()).toBe(50);
    expect(document.querySelector('[data-testid="closed-totals"]')?.textContent).toContain("120 trades");
    await act(async () => more()!.click());
    expect(rows()).toBe(100);
    await act(async () => more()!.click());
    expect(rows()).toBe(120);
    expect(more()).toBeNull();
  });

  it("keeps only the trades closed since sinceMs, under the window label", async () => {
    getClosed.mockResolvedValue({ address: "0x" + "ab".repeat(20), trades: many(10) });
    // The newest three: offsets 0, 1 and 2 minutes.
    await mount({ sinceMs: 1_797_700_000_000 - 2 * 60_000, windowLabel: "7D" });
    expect(rows()).toBe(3);
    expect(document.querySelector('[data-testid="closed-totals"]')?.textContent).toContain("3 trades · 7D");
    expect(more()).toBeNull();
  });
});

describe("closedTotals", () => {
  it("sums net PnL and fees and counts wins", () => {
    const t = closedTotals([trade({ net_pnl: 1, fee: 0.1 }), trade({ net_pnl: -0.4, fee: 0.2 })]);
    expect(t.count).toBe(2);
    expect(t.net).toBeCloseTo(0.6);
    expect(t.fees).toBeCloseTo(0.3);
    expect(t.winRate).toBe(0.5);
  });
});
