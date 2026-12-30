/**
 * Settings → Keys and Wallets → Watch-only accounts: list, add, remove.
 *
 * The add form sends the xpub once and shows the server's refusal (private key,
 * bad checksum) in place; removing asks for a second click first; a trader sees
 * the list but is not offered actions the API would refuse.
 *
 * @vitest-environment jsdom
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  listWatchOnlyAccounts: vi.fn(),
  addWatchOnlyAccount: vi.fn(),
  deleteWatchOnlyAccount: vi.fn(),
}));
const perm = vi.hoisted(() => ({ isOwner: true }));

vi.mock("@/lib/api", () => ({ api: calls }));
vi.mock("@/hooks/useServerPermission", () => ({
  OWNER_ONLY_HINT: "Owner only",
  useServerPermission: () => perm,
}));

const { WatchOnlySettings } = await import("./WatchOnlyAccounts");

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const XPUB = "xpub6DSRVQSEg7Qj3xp4dwn1cLCYzmrWgfdGfnzGwoV3TaYbztRRU57hvGiaHuKcx3vZQ7Fof";
const ACCOUNT = { id: "acc1", name: "Ledger main", network: "btc", kind: "xpub", fingerprint: "xpub6DSR…7Fof" };

let container: HTMLDivElement;
let root: Root;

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
        <WatchOnlySettings server="s1" />
      </QueryClientProvider>,
    );
  });
  await settle();
}

function button(label: string): HTMLButtonElement {
  const b = [...container.querySelectorAll("button")].find(
    (x) => x.textContent?.trim() === label || x.getAttribute("aria-label") === label,
  );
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
  perm.isOwner = true;
  calls.listWatchOnlyAccounts.mockResolvedValue([ACCOUNT]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await act(async () => root.unmount());
  container.remove();
});

describe("the list", () => {
  it("shows each account by name and fingerprint, never the full xpub", async () => {
    await render();
    const text = container.textContent ?? "";
    expect(text).toContain("Ledger main");
    expect(text).toContain("xpub6DSR…7Fof");
    expect(text).not.toContain(XPUB);
  });

  it("says when there is none", async () => {
    calls.listWatchOnlyAccounts.mockResolvedValue([]);
    await render();
    expect(container.textContent).toContain("No watch-only account yet");
  });
});

describe("adding an account", () => {
  it("sends name, BTC and the pasted value, then reloads the list", async () => {
    calls.addWatchOnlyAccount.mockResolvedValue({ ...ACCOUNT, id: "n", name: "Cold" });
    await render();
    await click(button("Add account"));
    await type("Account name", "Cold");
    await type("xpub or address", `  ${XPUB}  `);
    const before = calls.listWatchOnlyAccounts.mock.calls.length;

    await click(button("Add"));
    await settle();

    expect(calls.addWatchOnlyAccount).toHaveBeenCalledWith("s1", { name: "Cold", network: "btc", value: XPUB });
    expect(calls.listWatchOnlyAccounts.mock.calls.length).toBeGreaterThan(before);
    expect(container.querySelector('input[aria-label="xpub or address"]')).toBeNull();
  });

  it("sends the chosen network with a Solana or Ethereum address", async () => {
    calls.addWatchOnlyAccount.mockResolvedValue({ ...ACCOUNT, id: "n", network: "sol", kind: "address" });
    await render();
    await click(button("Add account"));
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Network"]')!;
    expect([...select.options].map((o) => o.value)).toEqual(["btc", "sol", "eth"]);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "sol");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.textContent).toContain("native stake");
    await type("Account name", "Ledger SOL");
    await type("Solana address", "2gf38c4vMYFfoFw83wTnvcahb3MTH1pDMhsEXnRkbTqS");
    await click(button("Add"));
    await settle();

    expect(calls.addWatchOnlyAccount).toHaveBeenCalledWith("s1", {
      name: "Ledger SOL",
      network: "sol",
      value: "2gf38c4vMYFfoFw83wTnvcahb3MTH1pDMhsEXnRkbTqS",
    });
  });

  it("will not submit without a name and a value", async () => {
    await render();
    await click(button("Add account"));
    expect(button("Add").disabled).toBe(true);
    await type("Account name", "Cold");
    expect(button("Add").disabled).toBe(true);
  });

  it("shows the server's refusal and keeps the form open", async () => {
    calls.addWatchOnlyAccount.mockRejectedValue(new Error("That looks like a private key or seed."));
    await render();
    await click(button("Add account"));
    await type("Account name", "Cold");
    await type("xpub or address", "xprv-nope");
    await click(button("Add"));
    await settle();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("private key or seed");
    expect(container.querySelector('input[aria-label="xpub or address"]')).not.toBeNull();
  });

  it("warns never to enter a private key or seed phrase", async () => {
    await render();
    await click(button("Add account"));
    expect(container.textContent).toContain("never enter a private key or seed phrase");
  });
});

describe("removing an account", () => {
  it("deletes after the second click", async () => {
    calls.deleteWatchOnlyAccount.mockResolvedValue({ ok: true });
    await render();
    await click(button("Remove Ledger main"));
    expect(calls.deleteWatchOnlyAccount).not.toHaveBeenCalled();
    await click(button("Confirm remove"));
    await settle();

    expect(calls.deleteWatchOnlyAccount).toHaveBeenCalledWith("s1", "acc1");
  });

  it("does nothing when cancelled", async () => {
    await render();
    await click(button("Remove Ledger main"));
    await click(button("Cancel"));
    expect(calls.deleteWatchOnlyAccount).not.toHaveBeenCalled();
  });
});

describe("a trader", () => {
  it("sees the list but cannot add or remove", async () => {
    perm.isOwner = false;
    await render();
    expect(container.textContent).toContain("Ledger main");
    expect(button("Remove Ledger main").disabled).toBe(true);
    expect([...container.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Add account")).toBe(false);
  });
});
