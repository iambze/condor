/**
 * Watch-only (Ledger) accounts on the portfolio.
 *
 * They arrive as ordinary connectors flagged `watch_only`, so they sort, total
 * and expand like an exchange, and carry a "Ledger / watch-only" badge so nobody
 * mistakes them for something tradable. Adding and removing them lives in
 * Settings (see WatchOnlyAccounts.test.tsx); here there is only a link there.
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

const XPUB = "xpub6DSRVQSEg7Qj3xp4dwn1cLCYzmrWgfdGfnzGwoV3TaYbztRRU57hvGiaHuKcx3vZQ7Fof";

const PORTFOLIO = {
  server: "s1",
  total_usd: 4660,
  watch_only_usd: 4160,
  connectors: [
    {
      connector: "binance",
      total_usd: 500,
      balances: [{ token: "USDT", total: 500, available: 500, usd_value: 500 }],
    },
    {
      connector: "ledger · Main",
      total_usd: 4160,
      watch_only: true,
      network: "btc",
      account_id: "acc1",
      balances: [{ token: "BTC", total: 0.0416, available: 0.0416, usd_value: 4160 }],
    },
  ],
};

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function render() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ServerContext.Provider value={{ server: "s1", setServer: () => {} }}>
          <MemoryRouter initialEntries={["/portfolio"]}>
            <Portfolio />
          </MemoryRouter>
        </ServerContext.Provider>
      </QueryClientProvider>,
    );
  });
  await settle();
}

function button(label: string): HTMLButtonElement {
  const b = [...container.querySelectorAll("button")].find((x) => x.textContent?.trim() === label);
  if (!b) throw new Error(`no "${label}" button`);
  return b as HTMLButtonElement;
}

async function type(label: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
    await new Promise((r) => setTimeout(r, 0));
  });
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  for (const fn of Object.values(calls)) fn.mockReset();
  calls.getPortfolio.mockResolvedValue(PORTFOLIO);
  calls.getBots.mockResolvedValue({ bots: [], controllers: [] });
  calls.getExecutors.mockResolvedValue([]);
  calls.getExecutorsSummary.mockResolvedValue({ count: 0, pnl: 0, volume: 0, converted: true });
  calls.getPortfolioHistory.mockResolvedValue({ points: [], top_tokens: [] });
  calls.getConsolidatedPositions.mockResolvedValue({ executor_positions: [], bot_positions: [] });
  calls.getAgents.mockResolvedValue([]);
  calls.getActiveOrders.mockResolvedValue({ orders: [] });
  calls.getHyperliquidClosedTrades.mockResolvedValue({ address: "", trades: [] });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await act(async () => root.unmount());
  container.remove();
});

describe("watch-only connectors in the balance table", () => {
  it("shows the Ledger account like an exchange, with its own badge", async () => {
    await render();

    const text = container.textContent ?? "";
    expect(text).toContain("ledger · Main");
    expect(text).toContain("binance");
    expect(text.match(/Ledger \/ watch-only/g)).toHaveLength(1); // not on the exchange
  });

  it("says when an account's balance could not be read, without hiding the exchanges", async () => {
    calls.getPortfolio.mockResolvedValue({
      ...PORTFOLIO,
      connectors: [
        PORTFOLIO.connectors[0],
        {
          ...PORTFOLIO.connectors[1],
          total_usd: 0,
          balances: [],
          error: "Explorer unavailable, try again later",
        },
      ],
    });
    await render();

    const text = container.textContent ?? "";
    expect(text).toContain("unavailable");
    expect(text).toContain("Explorer unavailable, try again later");
    expect(text).toContain("binance");
  });
});

describe("managing accounts", () => {
  it("only displays them here and points to Settings for adding or removing", async () => {
    await render();

    expect([...container.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Add account")).toBe(false);
    expect(container.querySelector('button[aria-label="Remove ledger · Main"]')).toBeNull();
    const link = container.querySelector<HTMLAnchorElement>('a[href="/settings?tab=keys"]');
    expect(link?.textContent).toContain("Settings");
  });
});
