/**
 * The Keys page can act on a Hummingbot account other than master_account.
 *
 * One account holds one key per connector, so a second Hyperliquid wallet kept
 * apart from the one a bot trades needs an account of its own. The page used to
 * read and write master_account only; now a selector picks the account and every
 * list/add/delete carries it, and a new account can be created in place.
 *
 * @vitest-environment jsdom
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ServerContext } from "@/hooks/useServer";
import { ApiKeysSettings } from "./ApiKeysSettings";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

let container: HTMLDivElement;
let root: Root;
let accounts: string[] = [];
const creds: Record<string, string[]> = {};
const calls: { path: string; method: string; body?: string }[] = [];

function respond(path: string, method: string, body?: string): unknown {
  const url = new URL(path, "http://x");
  if (url.pathname.endsWith("/settings/accounts")) {
    if (method === "POST") {
      const name = JSON.parse(body ?? "{}").account_name;
      accounts.push(name);
      creds[name] = [];
      return { created: true, account_name: name };
    }
    return { accounts };
  }
  if (url.pathname.includes("/settings/credentials")) {
    const account = url.searchParams.get("account") ?? "master_account";
    if (method === "GET") {
      return {
        credentials: (creds[account] ?? []).map((c) => ({ connector_name: c, connector_type: "spot" })),
      };
    }
    return { added: true, restart_required: false };
  }
  if (path.endsWith("/api/v1/servers")) {
    return [{ name: "prod", host: "h", port: 8000, online: true, permission: "owner" }];
  }
  if (path.includes("/config-map")) {
    return { config_map: { api_key: { type: "str", required: true } } };
  }
  if (path.includes("/settings/connectors")) return { connectors: [{ name: "binance", type: "spot" }] };
  if (path.includes("/gateway/wallets")) return { wallets: [] };
  if (path.includes("/gateway/status")) return { running: false };
  return {};
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  accounts = ["master_account", "btc_reserve"];
  creds.master_account = ["hyperliquid"];
  creds.btc_reserve = [];
  calls.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body as string | undefined;
      calls.push({ path, method, body });
      return new Response(JSON.stringify(respond(path, method, body)), {
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function button(label: string): HTMLButtonElement {
  const all = [...container.querySelectorAll("button")];
  const found =
    all.find((b) => b.textContent?.trim() === label) ??
    all.find((b) => b.textContent?.trim().startsWith(label));
  if (!found) throw new Error(`no button "${label}"`);
  return found as HTMLButtonElement;
}

async function flush() {
  for (let i = 0; i < 25; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ServerContext.Provider value={{ server: "prod", setServer: () => {} }}>
          <ApiKeysSettings />
        </ServerContext.Provider>
      </QueryClientProvider>,
    );
  });
  await flush();
}

function select(): HTMLSelectElement {
  return container.querySelector("#keys-account") as HTMLSelectElement;
}

async function choose(account: string) {
  await act(async () => {
    const s = select();
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    setter.call(s, account);
    s.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
}

function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Keys page accounts", () => {
  it("lists master_account keys by default, without an account parameter", async () => {
    await mount();
    expect(select().value).toBe("master_account");
    expect(container.textContent).toContain("hyperliquid");
    const credGets = calls.filter((c) => c.path.includes("/settings/credentials"));
    expect(credGets.every((c) => !c.path.includes("account="))).toBe(true);
  });

  it("switches the list and the writes to the selected account", async () => {
    await mount();
    await choose("btc_reserve");
    expect(container.textContent).toContain("No API keys configured");

    await act(async () => button("Add API Key").click());
    await act(async () => button("spot").click());
    await flush();
    await act(async () => button("binance").click());
    await flush();
    expect(container.textContent).toContain("in btc_reserve");
    await act(async () => button("Add Credential").click());
    await flush();

    const post = calls.find((c) => c.method === "POST" && c.path.includes("/settings/credentials"));
    expect(post?.path).toContain("account=btc_reserve");
  });

  it("creates a new account and selects it", async () => {
    await mount();
    await act(async () => button("New account").click());
    const input = container.querySelector('input[aria-label="New account name"]') as HTMLInputElement;
    await act(async () => setInput(input, "cold_dca"));
    await act(async () => button("Create").click());
    await flush();

    const post = calls.find((c) => c.method === "POST" && c.path.includes("/settings/accounts"));
    expect(JSON.parse(post!.body!)).toEqual({ account_name: "cold_dca" });
    expect(select().value).toBe("cold_dca");
  });
});
