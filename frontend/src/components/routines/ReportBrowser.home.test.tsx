/**
 * The /routines page lands on a home page — the state of every routine — and
 * its library lists the routines in one folder per owner, behind a column the
 * reader can hide, as the chat rail on the Agents page does.
 *
 * @vitest-environment jsdom
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ServerContext } from "@/hooks/useServer";
import type { ReportSummary, RoutineInfo, RoutineInstance } from "@/lib/api";
import { ROUTINE_OPEN_GROUPS_KEY, ROUTINE_RAIL_OPEN_KEY } from "@/lib/sessionState";

const stopRoutineInstance = vi.fn<(id: string) => Promise<{ stopped: boolean }>>(() => Promise.resolve({ stopped: true }));
let reports: ReportSummary[] = [];

vi.mock("@/lib/api", () => ({
  api: {
    getRoutines: () =>
      Promise.resolve([
        routine("alpha_check"),
        routine("beta_check"),
        routine("scanner/scan_and_trade", "agent:scanner"),
      ]),
    getRoutineReports: () => Promise.resolve({ reports }),
    getReports: () => Promise.resolve({ reports, total: reports.length }),
    getReportsGrouped: () => Promise.resolve([]),
    getRoutineInstance: () => Promise.resolve(null),
    getRoutineSource: () => Promise.resolve({ filename: "x.py", source: "" }),
    stopRoutineInstance: (id: string) => stopRoutineInstance(id),
    getRoutineHooks: () => Promise.resolve({}),
  },
}));

vi.mock("./ReportFrame", () => ({
  ReportFrame: ({ reportId }: { reportId: string }) => <div data-testid="frame">{reportId}</div>,
}));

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
Element.prototype.scrollIntoView = () => {};

const { ReportBrowser } = await import("./ReportBrowser");

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

function routine(name: string, source = "routine"): RoutineInfo {
  return {
    name,
    description: name,
    is_continuous: false,
    category: "general",
    source,
    fields: {},
    last_modified: null,
    report_count: 0,
  } as RoutineInfo;
}

const now = Math.floor(Date.now() / 1000);

function run(id: string, name: string, patch: Partial<RoutineInstance> = {}): RoutineInstance {
  return {
    instance_id: id,
    routine_name: name,
    config: {},
    status: "completed",
    source: "routine",
    created_at: now - 600,
    last_run_at: now - 60,
    last_result: "done",
    last_duration: 1,
    run_count: 1,
    ...patch,
  } as RoutineInstance;
}

function report(id: string, source: string, hoursAgo: number): ReportSummary {
  return {
    id,
    title: `Report ${id}`,
    filename: `${id}.html`,
    created_at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
    source_type: "routine",
    source_name: source,
    tags: [],
  };
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

async function show(instances: RoutineInstance[] = [], initialSource?: string) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ServerContext.Provider value={{ server: "s", setServer: () => {} }}>
          <ReportBrowser page instances={instances} initialSource={initialSource} />
        </ServerContext.Provider>
      </QueryClientProvider>,
    );
  });
  await settle();
}

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

const $ = (sel: string) => container.querySelector(sel) as HTMLElement | null;
const $$ = (sel: string) => [...container.querySelectorAll(sel)] as HTMLElement[];
const click = async (el: HTMLElement | null) => {
  await act(async () => el!.click());
  await settle();
};
const kpi = (label: string) =>
  $$("[data-testid=routines-kpis] > div").find((d) => d.textContent?.startsWith(label))?.textContent;
const folder = (owner: string) => $(`[data-testid=routine-group][data-owner="${owner}"]`)!;
const heading = () => container.querySelector("h2")?.textContent?.toLowerCase() ?? "";

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  reports = [];
  stopRoutineInstance.mockClear();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("the /routines home page", () => {
  it("is where the page lands, with no routine opened", async () => {
    await show();
    expect($("[data-testid=routines-home]")).not.toBeNull();
    expect($("[data-testid=routines-home-link]")?.getAttribute("aria-current")).toBe("page");
  });

  it("counts what is running, scheduled, failing, and reported in 24h", async () => {
    reports = [report("r1", "alpha_check", 1), report("r2", "beta_check", 5), report("r3", "alpha_check", 30)];
    await show([
      run("loop", "alpha_check", { status: "running" }),
      run("sched", "beta_check", { status: "scheduled", schedule: { type: "interval", interval_sec: 300 }, error: "boom" }),
      run("bad", "alpha_check", { status: "failed", error: "Traceback: nope" }),
      run("ok", "beta_check"),
    ]);
    expect(kpi("Running")).toBe("Running1");
    expect(kpi("Scheduled")).toBe("Scheduled1");
    expect(kpi("Errors")).toBe("Errors2");
    expect(kpi("Reports · 24h")).toBe("Reports · 24h2");
    expect($$("[data-testid=home-live-row]")).toHaveLength(2);
    expect($$("[data-testid=home-attention-row]").map((r) => r.textContent)).toEqual([
      expect.stringContaining("boom"),
      expect.stringContaining("Traceback: nope"),
    ]);
    expect($$("[data-testid=home-run-row]")).toHaveLength(2);
    expect($$("[data-testid=home-report-row]")).toHaveLength(3);
  });

  it("stops a live run only once the Stop is confirmed", async () => {
    await show([run("loop", "alpha_check", { status: "running" })]);
    const row = $("[data-testid=home-live-row]")!;
    await click([...row.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Stop")!);
    expect(stopRoutineInstance).not.toHaveBeenCalled();
    await click([...row.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Stop")!);
    expect(stopRoutineInstance).toHaveBeenCalledWith("loop");
  });

  it("opens a report on the report that was clicked, and Home goes back", async () => {
    reports = [report("new", "alpha_check", 1), report("old", "alpha_check", 2)];
    await show();
    await click($$("[data-testid=home-report-row] button").find((b) => b.textContent?.includes("Report old"))!);
    expect($("[data-testid=routines-home]")).toBeNull();
    expect(heading()).toContain("alpha");
    expect($("[data-testid=frame]")?.textContent).toBe("old");

    await click($("[data-testid=routines-home-link]"));
    expect($("[data-testid=routines-home]")).not.toBeNull();
  });

  it("opens straight on a routine a link names", async () => {
    await show([], "beta_check");
    expect($("[data-testid=routines-home]")).toBeNull();
    expect(heading()).toContain("beta");
  });
});

describe("the library's folders", () => {
  it("files Condor's routines and each agent's in their own closed folder", async () => {
    await show();
    expect($$("[data-testid=routine-group]").map((g) => g.dataset.owner)).toEqual(["condor", "scanner"]);
    expect(folder("condor").textContent).toContain("2");
    expect($$("[data-testid=routine-row]")).toHaveLength(0);
  });

  it("opens a folder, remembers it, and folds everything with Collapse all", async () => {
    await show();
    expect($("[data-testid=routine-collapse-all]")).toBeNull();
    await click(folder("condor").querySelector("button"));
    expect(folder("condor").querySelectorAll("[data-testid=routine-row]")).toHaveLength(2);
    expect(JSON.parse(localStorage.getItem(ROUTINE_OPEN_GROUPS_KEY)!)).toEqual({ condor: true });

    await click($("[data-testid=routine-collapse-all]"));
    expect($$("[data-testid=routine-row]")).toHaveLength(0);
    expect(localStorage.getItem(ROUTINE_OPEN_GROUPS_KEY)).toBe("{}");
  });

  it("opens every folder holding a match while searching", async () => {
    await show();
    const input = $("input[placeholder='Search routines…']") as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "scan");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    expect($$("[data-testid=routine-group]").map((g) => g.dataset.owner)).toEqual(["scanner"]);
    expect($$("[data-testid=routine-row]").map((r) => r.textContent)).toEqual([expect.stringContaining("scan and trade")]);
  });

  it("keeps the scope to three bubbles: no bubble per agent", async () => {
    await show();
    expect($$("[data-scope]").map((b) => b.dataset.scope)).toEqual(["all", "condor", "agent"]);
  });

  it("marks a folder Live when one of its routines is going", async () => {
    await show([run("loop", "scanner/scan_and_trade", { status: "running" })]);
    expect(folder("scanner").textContent).toContain("Live");
    expect(folder("condor").textContent).not.toContain("Live");
  });
});

describe("hiding the library", () => {
  it("folds to a Routines band and back, and remembers it", async () => {
    await show();
    await click($("[data-testid=routine-rail-collapse]"));
    expect($("[data-testid=routine-rail-open]")?.textContent).toContain("Routines");
    expect($$("[data-testid=routine-group]")).toHaveLength(0);
    expect(localStorage.getItem(ROUTINE_RAIL_OPEN_KEY)).toBe("false");

    await click($("[data-testid=routine-rail-open]"));
    expect($("[data-testid=routine-rail-open]")).toBeNull();
    expect($$("[data-testid=routine-group]")).toHaveLength(2);
    expect(localStorage.getItem(ROUTINE_RAIL_OPEN_KEY)).toBe("true");
  });

  it("starts hidden when it was hidden last time", async () => {
    localStorage.setItem(ROUTINE_RAIL_OPEN_KEY, "false");
    await show();
    expect($("[data-testid=routine-rail-open]")).not.toBeNull();
  });
});
