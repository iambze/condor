/**
 * The rail opened over the chat on a phone must have a way back out.
 *
 * Below `md` the rail is an overlay that covers the bar holding the toggle
 * that opened it, and the desktop "Hide" is hidden there — so before this the
 * only exit was picking a conversation. Three doors now: a Close button in the
 * rail's own header, a tap on the dimmed rest of the screen, and Escape.
 *
 * @vitest-environment jsdom
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, type AgentSummary } from "@/lib/api";
import { ChatRail } from "./ChatRail";
import { WorkspacePaneProvider } from "./WorkspacePane";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const AGENTS: AgentSummary[] = [
  { slug: "condor", name: "Condor", description: "General" } as AgentSummary,
];

let container: HTMLDivElement;
let root: Root;

async function render(open: boolean, onClose: () => void) {
  await act(async () => {
    root.render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <WorkspacePaneProvider>
            <div className="relative flex">
              <ChatRail
                agents={AGENTS}
                runningTasks={0}
                activeSlug=""
                hasSession={false}
                liveIds={new Set()}
                activeId=""
                open={open}
                onClose={onClose}
                onTalk={() => {}}
                onNew={() => {}}
                onOpenConversation={() => {}}
              />
            </div>
          </WorkspacePaneProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  });
}

const q = (id: string) =>
  container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function click(el: HTMLElement) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  window.matchMedia = ((media: string) => ({
    matches: false,
    media,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  vi.spyOn(api, "listConversations").mockResolvedValue([]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("ChatRail on a phone", () => {
  it("has a Close button in its header, phone-only", async () => {
    const onClose = vi.fn();
    await render(true, onClose);
    const btn = q("chat-rail-close");
    expect(btn).not.toBeNull();
    expect(btn!.className).toContain("md:hidden");
    await click(btn!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on a tap on the dimmed backdrop", async () => {
    const onClose = vi.fn();
    await render(true, onClose);
    const backdrop = q("chat-rail-backdrop");
    expect(backdrop).not.toBeNull();
    expect(backdrop!.className).toContain("md:hidden");
    await click(backdrop!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape", async () => {
    const onClose = vi.fn();
    await render(true, onClose);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("draws no backdrop and ignores Escape while closed", async () => {
    const onClose = vi.fn();
    await render(false, onClose);
    expect(q("chat-rail-backdrop")).toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onClose).not.toHaveBeenCalled();
  });
});
