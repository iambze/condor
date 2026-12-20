/**
 * "Collapse all" folds every open agent at once, is remembered like a single
 * fold, and is only offered while something is open.
 *
 * @vitest-environment jsdom
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, type AgentSummary, type ConversationMeta } from "@/lib/api";
import { RAIL_OPEN_GROUPS_KEY } from "@/lib/sessionState";
import { ConversationList, type AgentGroupHeader } from "./ConversationList";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const AGENTS = [
  { slug: "condor", name: "Condor" },
  { slug: "grid", name: "Grid Trader" },
] as AgentSummary[];

function conv(id: string, agent_slug: string): ConversationMeta {
  return {
    id,
    user_id: 1,
    surface: "web",
    title: id,
    agent_key: "",
    agent_slug,
    server_name: null,
    created_at: "2026-11-01T00:00:00Z",
    updated_at: "2026-11-01T00:00:00Z",
    turn_count: 2,
    last_snippet: "",
  } as ConversationMeta;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.spyOn(api, "listConversations").mockResolvedValue([
    conv("c1", ""),
    conv("g1", "grid"),
  ]);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <ConversationList
          agents={AGENTS}
          activeId={null}
          onOpen={() => {}}
          renderAgent={(h: AgentGroupHeader) => (
            <button data-group={h.slug} onClick={h.onToggle}>
              {h.name}
            </button>
          )}
        />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

const collapseAll = () =>
  container.querySelector<HTMLButtonElement>('[data-testid="rail-collapse-all"]');
const chats = () => [...container.querySelectorAll("[data-chat]")].map((e) => e.getAttribute("data-chat"));

describe("collapse all", () => {
  it("is hidden while every agent is folded", async () => {
    await render();
    expect(chats()).toEqual([]);
    expect(collapseAll()).toBeNull();
  });

  it("folds every open agent and remembers it", async () => {
    await render();
    for (const slug of ["condor", "grid"]) {
      const b = container.querySelector<HTMLButtonElement>(`[data-group="${slug}"]`)!;
      await act(async () => b.click());
    }
    expect(chats().sort()).toEqual(["c1", "g1"]);

    await act(async () => collapseAll()!.click());
    expect(chats()).toEqual([]);
    expect(collapseAll()).toBeNull();
    expect(localStorage.getItem(RAIL_OPEN_GROUPS_KEY)).toBe("{}");
  });
});
