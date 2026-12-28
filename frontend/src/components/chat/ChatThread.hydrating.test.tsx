/**
 * A chat whose transcript is still loading must not flash the welcome screen.
 *
 * `messages` is empty both for a session nobody wrote in and for one whose
 * history has not arrived yet; the thread tells them apart with
 * `slot.hydrating`.
 *
 * @vitest-environment jsdom
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChatSlot } from "@/hooks/useChatSocket";

vi.mock("./ChatInput", () => ({ ChatInput: () => null }));

const { ChatThread } = await import("./ChatThread");

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

let container: HTMLDivElement;
let root: Root;

function render(extra: Partial<ChatSlot>) {
  const slot: ChatSlot = {
    info: { slot_id: "s1", conversation_id: "s1", agent_key: "claude-code" },
    messages: [],
    ...extra,
  };
  act(() => {
    root.render(
      <ChatThread
        slot={slot}
        agents={[]}
        isStreaming={false}
        permissionRequest={null}
        onResolvePermission={() => {}}
        onSend={() => {}}
        onAbort={() => {}}
        emptyState={null}
      />,
    );
  });
}

const loading = () => container.querySelector('[aria-label="Loading conversation"]');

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

describe("empty vs still loading", () => {
  it("shows a spinner, not the welcome, while the transcript loads", () => {
    render({ hydrating: true });
    expect(loading()).not.toBeNull();
    expect(container.textContent).not.toContain("Ask about your portfolio");
  });

  it("shows the welcome for a session that is really empty", () => {
    render({ hydrating: false });
    expect(loading()).toBeNull();
    expect(container.textContent).toContain("Ask about your portfolio");
  });
});
