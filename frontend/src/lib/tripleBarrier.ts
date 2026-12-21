import { tz } from "@/lib/time";
/**
 * Reads an executor's exit barriers (stop loss, take profit, time limit).
 *
 * A position executor created through the API carries them nested in
 * `triple_barrier_config` (an object, or a JSON string once archived), while
 * older/other shapes put them at the top level of the config. Read the nested
 * block first and fall back to the top level, so every view shows the same
 * barriers whichever shape the executor arrived in.
 *
 * A value that is missing, non-positive or the `-1` "disabled" sentinel comes
 * back as null.
 */
export interface TripleBarrier {
  stopLoss: number | null;
  takeProfit: number | null;
  /** Seconds after the executor's start. */
  timeLimit: number | null;
}

export function parseTripleBarrierConfig(
  config: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const raw = config?.triple_barrier_config;
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

function positive(...values: unknown[]): number | null {
  for (const v of values) {
    if (v == null || v === "") continue;
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

export function readTripleBarrier(
  config: Record<string, unknown> | null | undefined,
): TripleBarrier {
  const nested = parseTripleBarrierConfig(config);
  const top = config || {};
  return {
    stopLoss: positive(nested.stop_loss, top.stop_loss),
    takeProfit: positive(nested.take_profit, top.take_profit),
    timeLimit: positive(nested.time_limit, top.time_limit),
  };
}

/** "12h", "1h30m", "45m", "2d 4h" */
export function formatDuration(seconds: number): string {
  const total = Math.round(seconds / 60);
  const d = Math.floor(total / 1440);
  const h = Math.floor((total % 1440) / 60);
  const m = total % 60;
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h${String(m).padStart(2, "0")}m` : `${h}h`;
  return `${m}m`;
}

/**
 * "12h (closes 21:38)" when the start time is known, else "12h".
 * `startTs` is in seconds (the executor config's `timestamp`).
 */
export function formatTimeLimit(timeLimit: number, startTs?: unknown): string {
  const dur = formatDuration(timeLimit);
  const start = Number(startTs);
  if (!Number.isFinite(start) || start <= 0) return dur;
  const end = new Date((start + timeLimit) * 1000);
  const hhmm = end.toLocaleTimeString([], tz({ hour: "2-digit", minute: "2-digit" }));
  return `${dur} (closes ${hhmm})`;
}
