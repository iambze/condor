import type { ReportSummary, RoutineInstance } from "./api";
import { toMs } from "./formatters";
import { formatInterval } from "./routineUtils";

/**
 * What the `/routines` home page reads off the runs and the reports.
 *
 * Runs live in the process's memory, so everything said about runs covers the
 * time since Condor last started; reports are on disk, so what is said about
 * them is the whole history.
 */

/** Still going: a continuous loop, or a schedule waiting for its next tick. */
export function isLiveRun(i: RoutineInstance): boolean {
  return i.status === "running" || i.status === "scheduled";
}

/** Ended in failure, or still going but its last tick failed. */
export function needsAttention(i: RoutineInstance): boolean {
  return i.status === "failed" || (isLiveRun(i) && !!i.error);
}

/** When the run last did something, in ms. */
export function lastActivityMs(i: RoutineInstance): number {
  return toMs(i.last_run_at ?? i.created_at);
}

/** "Every 5m", "Daily 08:00", "Continuous" — how a live run repeats. */
export function cadenceLabel(i: RoutineInstance): string {
  const s = i.schedule;
  if (s?.type === "interval" && typeof s.interval_sec === "number") {
    return `Every ${formatInterval(s.interval_sec)}`;
  }
  if (s?.type === "daily" && typeof s.daily_time === "string") {
    return `Daily ${s.daily_time}`;
  }
  return i.status === "scheduled" ? "Scheduled" : "Continuous";
}

/**
 * The next tick of an interval schedule, in ms — from its last run, or from
 * when it was scheduled if it has not run yet. Null for anything else: a daily
 * time is shown as its own label, and a continuous loop has no "next".
 */
export function nextRunMs(i: RoutineInstance): number | null {
  const s = i.schedule;
  if (i.status !== "scheduled" || s?.type !== "interval" || typeof s.interval_sec !== "number") {
    return null;
  }
  return toMs(i.last_run_at ?? i.created_at) + s.interval_sec * 1000;
}

export interface RoutinesSummary {
  /** The moment the summary was taken, for "in 3m" against the same clock. */
  now: number;
  running: number;
  scheduled: number;
  attention: number;
  reports24h: number;
  /** Live runs, the ones looping first, then the most recently active. */
  live: RoutineInstance[];
  /** Runs that failed or whose last tick failed, newest first. */
  failing: RoutineInstance[];
  /** Finished runs, newest first. */
  finished: RoutineInstance[];
  /** Reports, newest first. */
  reports: ReportSummary[];
}

export function summarizeRoutines(
  instances: RoutineInstance[],
  reports: ReportSummary[],
  now = Date.now(),
): RoutinesSummary {
  const byActivity = (a: RoutineInstance, b: RoutineInstance) => lastActivityMs(b) - lastActivityMs(a);
  const live = instances
    .filter(isLiveRun)
    .sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || byActivity(a, b));
  const failing = instances.filter(needsAttention).sort(byActivity);
  const finished = instances.filter((i) => !isLiveRun(i)).sort(byActivity);
  const sortedReports = [...reports].sort((a, b) => toMs(b.created_at) - toMs(a.created_at));
  const dayAgo = now - 86_400_000;
  return {
    now,
    running: live.filter((i) => i.status === "running").length,
    scheduled: live.filter((i) => i.status === "scheduled").length,
    attention: failing.length,
    reports24h: sortedReports.filter((r) => toMs(r.created_at) >= dayAgo).length,
    live,
    failing,
    finished,
    reports: sortedReports,
  };
}
