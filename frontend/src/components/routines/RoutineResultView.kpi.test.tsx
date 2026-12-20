/**
 * KPI tiles are sized for figures. A bar that carries a sentence is set at the
 * table's size — all of it, so its tiles still match.
 *
 * @vitest-environment jsdom
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { RoutineInstance } from "@/lib/api";
import { RoutineResultView } from "./RoutineResultView";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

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

function render(values: string[]) {
  const instance = {
    instance_id: "abc",
    routine_name: "perp_scanner",
    config: {},
    status: "done",
    source: "web",
    created_at: 0,
    last_run_at: 1,
    last_result: "ok",
    last_duration: 1,
    run_count: 1,
    has_result: true,
    has_chart: false,
    result_text: "ok",
    sections: values.map((value, i) => ({ type: "kpi", label: `K${i}`, value })),
  } satisfies RoutineInstance;
  act(() => root.render(<RoutineResultView instance={instance} />));
  return [...container.querySelectorAll("[data-kpi-value]")].map((e) => e.className);
}

it("keeps figures large", () => {
  for (const c of render(["$28.40", "40 / 150"])) expect(c).toContain("text-lg");
});

it("sets a bar with prose at table size, every tile", () => {
  const classes = render(["$28.40", "AAVE-USD SHORT score -72 entry 312.4"]);
  expect(classes).toHaveLength(2);
  for (const c of classes) expect(c).toContain("text-xs");
});
