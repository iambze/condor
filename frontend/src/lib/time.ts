import { useSyncExternalStore } from "react";

import { DISPLAY_TZ_KEY } from "@/lib/sessionState";

/**
 * The display time zone (Settings → Appearance → Time zone).
 *
 * Display only: every timestamp is stored, sent and computed in UTC; the zone
 * is applied at the last step, when a time becomes text. `null` follows the
 * browser. The choice lives on the server, per user; the copy kept here lets
 * the first paint use it before that answer arrives.
 */

function readStored(): string | null {
  try {
    const v = localStorage.getItem(DISPLAY_TZ_KEY);
    return v && isValidTimeZone(v) ? v : null;
  } catch {
    return null;
  }
}

let chosen: string | null = readStored();
const listeners = new Set<() => void>();

export function isValidTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** The zone every time on screen is shown in. */
export function getDisplayTimeZone(): string {
  return chosen ?? browserTimeZone();
}

/** What the user picked; `null` = follow the browser. */
export function getChosenTimeZone(): string | null {
  return chosen;
}

export function setDisplayTimeZone(tz: string | null): void {
  const next = tz && isValidTimeZone(tz) ? tz : null;
  if (next === chosen) return;
  chosen = next;
  partsCache.clear();
  try {
    if (next) localStorage.setItem(DISPLAY_TZ_KEY, next);
    else localStorage.removeItem(DISPLAY_TZ_KEY);
  } catch {
    /* ok */
  }
  listeners.forEach((l) => l());
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** The resolved display zone, re-rendering when it changes. */
export function useDisplayTimeZone(): string {
  useSyncExternalStore(subscribe, getChosenTimeZone);
  return getDisplayTimeZone();
}

/** `opts` with the display zone: for any `toLocale*String` / `Intl.DateTimeFormat`. */
export function tz<T extends Intl.DateTimeFormatOptions>(opts?: T): T & { timeZone: string } {
  return { ...(opts ?? ({} as T)), timeZone: getDisplayTimeZone() };
}

export interface ZonedParts {
  year: number;
  /** 1–12 */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const partsCache = new Map<string, Intl.DateTimeFormat>();

/** The wall-clock fields of `ms` in the display zone — the zoned `getHours()` & co. */
export function zonedParts(ms: number): ZonedParts {
  const zone = getDisplayTimeZone();
  let fmt = partsCache.get(zone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    partsCache.set(zone, fmt);
  }
  const out: Record<string, number> = {};
  for (const p of fmt.formatToParts(ms)) {
    if (p.type !== "literal") out[p.type] = Number(p.value);
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    hour: out.hour === 24 ? 0 : out.hour,
    minute: out.minute,
    second: out.second,
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** `YYYY-MM-DD HH:MM` in the display zone. */
export function formatStamp(ms: number): string {
  const p = zonedParts(ms);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

const SERVER_STAMP = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(?:UTC|Z|\+00:00)?$/;

/**
 * Epoch ms of a stamp the server wrote as UTC text — `2026-12-21 18:09`, with
 * or without seconds, a `UTC` / `Z` suffix or a `T`. `null` when it is not one.
 */
export function parseServerStamp(s: string): number | null {
  const m = SERVER_STAMP.exec(s.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, sec] = m;
  return Date.UTC(+y, +mo - 1, +d, +h, +mi, sec ? +sec : 0);
}

/**
 * A server UTC stamp, re-told in the display zone as `YYYY-MM-DD HH:MM`.
 * Anything that is not such a stamp comes back untouched.
 */
export function formatServerStamp(s: string | null | undefined): string {
  if (!s) return s ?? "";
  const ms = parseServerStamp(s);
  return ms === null ? s : formatStamp(ms);
}

/**
 * lightweight-charts draws time in UTC unless told otherwise: these two
 * formatters (crosshair label, axis ticks) re-tell its UTC seconds in the
 * display zone. Spread `chartTimeOptions()` into `createChart` options.
 */
export function chartTimeOptions() {
  const crosshair = (t: unknown) => {
    const ms = typeof t === "number" ? t * 1000 : NaN;
    if (!Number.isFinite(ms)) return String(t);
    const p = zonedParts(ms);
    return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
  };
  // TickMarkType: 0 Year, 1 Month, 2 DayOfMonth, 3 Time, 4 TimeWithSeconds.
  const tick = (t: unknown, type: number) => {
    const ms = typeof t === "number" ? t * 1000 : NaN;
    if (!Number.isFinite(ms)) return String(t);
    const p = zonedParts(ms);
    switch (type) {
      case 0:
        return String(p.year);
      case 1:
        return new Date(ms).toLocaleDateString("en-US", tz({ month: "short" }));
      case 2:
        return String(p.day);
      case 4:
        return `${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
      default:
        return `${pad(p.hour)}:${pad(p.minute)}`;
    }
  };
  return { timeFormatter: crosshair, tickMarkFormatter: tick };
}
