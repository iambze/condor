/**
 * The Trade page takes its market from `?connector=&pair=`. A link from the
 * page to itself (an Open orders row on another market) must move the market
 * too, even though the page is not remounted.
 *
 * @vitest-environment jsdom
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Link, MemoryRouter, useLocation, useSearchParams } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useMarketFromUrl } from "./useMarketFromUrl";

let container: HTMLDivElement;
let root: Root;
let market = { connector: "", pair: "" };
let search = "";

function Page() {
  const [searchParams, setSearchParams] = useSearchParams();
  search = useLocation().search;
  useMarketFromUrl(searchParams, setSearchParams, (a) => {
    market = a.type === "SET_CONNECTOR" ? { ...market, connector: a.value } : { ...market, pair: a.value };
  });
  return (
    <Link to="/trade?connector=hyperliquid_perpetual&pair=VVV-USD" data-testid="row">
      VVV-USD
    </Link>
  );
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  market = { connector: "", pair: "" };
  search = "";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("useMarketFromUrl", () => {
  it("applies the market named in the URL on first load, then strips it", async () => {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/trade?connector=hyperliquid&pair=HYPE-USDC&type=order"]}>
          <Page />
        </MemoryRouter>,
      );
    });
    expect(market).toEqual({ connector: "hyperliquid", pair: "HYPE-USDC" });
    expect(search).toBe("?type=order");
  });

  it("follows a link from the page to another market without a remount", async () => {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/trade"]}>
          <Page />
        </MemoryRouter>,
      );
    });
    expect(market).toEqual({ connector: "", pair: "" });

    await act(async () => {
      (container.querySelector("[data-testid=row]") as HTMLAnchorElement).click();
    });
    expect(market).toEqual({ connector: "hyperliquid_perpetual", pair: "VVV-USD" });
    expect(search).toBe("");
  });

  it("does nothing when the URL names no market", async () => {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/trade?type=grid"]}>
          <Page />
        </MemoryRouter>,
      );
    });
    expect(market).toEqual({ connector: "", pair: "" });
    expect(search).toBe("?type=grid");
  });
});
