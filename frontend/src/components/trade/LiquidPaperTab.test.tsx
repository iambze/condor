/**
 * The Liquid (paper) tab shows the paper account read-only, links other
 * markets to their Hyperliquid page, and shows nothing when not paper.
 *
 * @vitest-environment jsdom
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LiquidPaperResponse } from "@/lib/api";
import { LiquidPaperTab } from "./LiquidPaperTab";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const DATA: LiquidPaperResponse = {
  available: true,
  paper: true,
  error: null,
  account: { equity: 11083.22, available: 10895.96, margin_used: 187.26 },
  positions: [{
    symbol: "VVV-PERP", base: "VVV", side: "long", size: 16.1, entry_price: 34.79, mark_price: 34.8,
    leverage: 3, unrealized_pnl: 1.25, roe: 0.007, liquidation_price: 27.8, margin: 187,
    take_profit: 35.913, stop_loss: 34.104,
  }],
  orders: [{ id: "1", symbol: "xyz:DRAM-PERP", base: "xyz:DRAM", side: "sell", kind: "limit", size: 100,
    limit_price: 38.72, trigger_price: null, reduce_only: false, placed_at: "2026-12-31T11:15:16Z" }],
  closed: [{ symbol: "XRP", base: "XRP", side: "short", opened_at: null, closed_at: "2026-12-31T07:35:01Z",
    size: 711, entry_price: 0.77275, exit_price: 0.76485, gross_pnl: 5.62, fees: 1.04, net_pnl: 4.58, complete: true }],
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function mount(data: LiquidPaperResponse | undefined, pair = "VVV-USD") {
  act(() => {
    root.render(
      <MemoryRouter>
        <LiquidPaperTab data={data} isLoading={false} connector="hyperliquid_perpetual" pair={pair} />
      </MemoryRouter>,
    );
  });
}

describe("LiquidPaperTab", () => {
  it("lists positions, orders and closed trades under a PAPER badge", () => {
    mount(DATA);
    expect(container.textContent).toContain("PAPER");
    expect(container.textContent).toContain("$11,083.22");
    expect(container.querySelectorAll('[data-testid="liquid-position-row"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="liquid-order-row"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="liquid-closed-row"]')).toHaveLength(1);
    expect(container.textContent).toContain("+$4.58");
  });

  it("links a market other than the one on screen to its Hyperliquid page", () => {
    mount(DATA);
    const links = [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(links).toContain("/trade?connector=hyperliquid_perpetual&pair=xyz%3ADRAM-USD");
    // VVV is on screen: plain text, no link
    expect(links.some((h) => h?.includes("VVV"))).toBe(false);
  });

  it("shows no figure when the connection is not paper", () => {
    mount({ available: true, paper: false, account: null, positions: [], orders: [], closed: [] });
    expect(container.querySelector('[data-testid="liquid-not-paper"]')).not.toBeNull();
    expect(container.textContent).not.toContain("$");
  });

  it("shows the upstream error", () => {
    mount({ available: true, error: "RuntimeError: token expired", paper: null });
    expect(container.querySelector('[data-testid="liquid-error"]')?.textContent).toContain("token expired");
  });
});
