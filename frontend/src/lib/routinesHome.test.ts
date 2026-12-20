import { describe, expect, it } from "vitest";

import type { RoutineInstance } from "./api";
import { cadenceLabel, needsAttention, nextRunMs, summarizeRoutines } from "./routinesHome";

function run(patch: Partial<RoutineInstance>): RoutineInstance {
  return {
    instance_id: "i",
    routine_name: "r",
    config: {},
    status: "completed",
    source: "routine",
    created_at: 1000,
    last_run_at: 2000,
    last_result: null,
    last_duration: null,
    run_count: 1,
    ...patch,
  } as RoutineInstance;
}

describe("routines home", () => {
  it("reads a run's cadence", () => {
    expect(cadenceLabel(run({ status: "scheduled", schedule: { type: "interval", interval_sec: 300 } }))).toBe("Every 5m");
    expect(cadenceLabel(run({ status: "scheduled", schedule: { type: "daily", daily_time: "08:00" } }))).toBe("Daily 08:00");
    expect(cadenceLabel(run({ status: "running" }))).toBe("Continuous");
  });

  it("puts an interval's next tick one interval after its last run", () => {
    const sched = run({ status: "scheduled", schedule: { type: "interval", interval_sec: 60 }, last_run_at: 2000 });
    expect(nextRunMs(sched)).toBe(2_060_000);
    expect(nextRunMs(run({ status: "running" }))).toBeNull();
    expect(nextRunMs(run({ status: "scheduled", schedule: { type: "daily", daily_time: "08:00" } }))).toBeNull();
  });

  it("flags failed runs and live runs whose last tick failed", () => {
    expect(needsAttention(run({ status: "failed" }))).toBe(true);
    expect(needsAttention(run({ status: "scheduled", error: "x" }))).toBe(true);
    expect(needsAttention(run({ status: "completed", error: "old" }))).toBe(false);
    expect(needsAttention(run({ status: "running" }))).toBe(false);
  });

  it("lists loops before schedules, and counts reports of the last 24h", () => {
    const now = Date.parse("2026-12-20T12:00:00Z");
    const s = summarizeRoutines(
      [
        run({ instance_id: "s", status: "scheduled", last_run_at: 5000 }),
        run({ instance_id: "l", status: "running", last_run_at: 100 }),
        run({ instance_id: "d", status: "completed" }),
      ],
      [
        { id: "a", created_at: "2026-12-20T11:00:00Z" },
        { id: "b", created_at: "2026-12-19T11:00:00Z" },
      ] as never,
      now,
    );
    expect(s.live.map((i) => i.instance_id)).toEqual(["l", "s"]);
    expect(s.finished.map((i) => i.instance_id)).toEqual(["d"]);
    expect([s.running, s.scheduled, s.reports24h]).toEqual([1, 1, 1]);
    expect(s.reports.map((r) => r.id)).toEqual(["a", "b"]);
  });
});
