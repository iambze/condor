/**
 * The admin-only Host surface (`/api/v1/host/*`).
 *
 * Reuses `adminFetch` from `lib/admin-api.ts`: every route here answers 403 to
 * a non-admin, and that status is how the header learns to hide the
 * indicator. `routes/host.py` re-reads the role on every request.
 *
 * The types mirror `condor/host_status.py` — the engine is the model.
 */

import { adminFetch } from "./admin-api";

export type HostStatus = "ok" | "warning" | "critical";

export interface HostAlert {
  level: "warning" | "critical";
  code: string;
  message: string;
}

export interface HostDisk {
  mount: string;
  device: string;
  fstype: string;
  total: number;
  used: number;
  free: number;
  percent: number;
  inodes_percent: number | null;
}

export interface HostProcess {
  pid: number;
  name: string;
  user: string;
  cpu_percent: number;
  rss: number;
  mem_percent: number;
  cmd: string;
  is_condor: boolean;
}

export interface HostContainer {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  health: string | null;
  restart_count: number;
  started_at: string | null;
  exit_code: number | null;
  oom_killed: boolean;
  cpu_percent: number | null;
  mem_used: number | null;
  mem_limit: number | null;
  restart_policy: string | null;
}

export interface HostSnapshot {
  ts: number;
  status: HostStatus;
  alerts: HostAlert[];
  host: {
    hostname: string;
    os: string;
    kernel: string;
    arch: string;
    boot_time: number;
    uptime_sec: number;
    in_container: boolean;
    cpu_count: number;
    cpu_count_physical: number | null;
  };
  cpu: {
    percent: number;
    per_cpu: number[];
    load: [number, number, number];
    freq_mhz: number | null;
    iowait: number;
    steal: number;
    temperature_c: number | null;
  };
  memory: {
    total: number;
    used: number;
    available: number;
    cached: number;
    percent: number;
    swap_total: number;
    swap_used: number;
    swap_percent: number;
  };
  disks: HostDisk[];
  io: {
    net_rx_bps: number;
    net_tx_bps: number;
    disk_read_bps: number;
    disk_write_bps: number;
    net_rx_total: number;
    net_tx_total: number;
  };
  processes: {
    count: number;
    top_cpu: HostProcess[];
    top_mem: HostProcess[];
    condor: HostProcess | null;
  };
  reboot: { required: boolean; packages: string[] };
  updates: { pending: number | null; security: number | null; last_update: number | null };
  systemd: { failed_units: string[] | null };
  /** Optional: older engines don't send it. */
  maintenance?: HostMaintenance;
  docker: { available: boolean; error: string | null; containers: HostContainer[] };
}

export type MaintenanceDecision = "not_needed" | "deferred" | "rebooted" | "would_reboot";

export interface MaintenanceCheck {
  ts: number;
  decision: MaintenanceDecision;
  reason: string;
  packages?: string[];
  active_executors?: number;
  open_positions?: string[];
}

/** Written by deploy/host-maintenance (04:00 UTC timer); `installed: false` when absent. */
export interface HostMaintenance {
  installed: boolean;
  updated_at?: number;
  policy?: {
    reboot_window: string;
    auto_sources: string[];
    manual_sources: string[];
    reboot_guard: string;
  };
  last_check?: MaintenanceCheck;
  history?: MaintenanceCheck[];
  deferred_since?: number | null;
  last_reboot?: { ts: number; packages: string[] };
  last_post_boot?: { ts: number; condor_up: boolean; loops_back: string[]; loops_missing: string[] };
  manual_updates?: { package: string; installed: string; candidate: string }[];
  recent_upgrades?: { date: string; source: "auto" | "manual"; packages: string[]; count: number }[];
}

export interface HostSummary {
  ts: number;
  status: HostStatus;
  cpu_percent: number;
  mem_percent: number;
  disk_percent: number | null;
  disk_mount: string | null;
  alerts: number;
}

export type DockerAction = "start" | "stop" | "restart";

export const HOST_KEY = ["host", "snapshot"] as const;
export const HOST_SUMMARY_KEY = ["host", "summary"] as const;

/** History periods, as `condor/host_history.py` PERIODS names them. */
export type HostHistoryPeriod = "12H" | "1D" | "1W" | "1M";

/** One bucket of recorded vitals; every value is null where Condor was down. */
export interface HostHistoryPoint {
  t: number;
  cpu: number | null;
  cpu_max: number | null;
  mem: number | null;
  swap: number | null;
  load1: number | null;
  rx: number | null;
  tx: number | null;
  read: number | null;
  write: number | null;
}

export interface HostHistory {
  period: HostHistoryPeriod;
  bucket_sec: number;
  window_sec: number;
  start: number;
  end: number;
  /** Oldest sample on record, all periods included (null: nothing yet). */
  first_ts: number | null;
  points: HostHistoryPoint[];
}

export const hostApi = {
  getHistory: (period: HostHistoryPeriod) =>
    adminFetch<HostHistory>(`/api/v1/host/history?period=${period}`),
  getSnapshot: () => adminFetch<HostSnapshot>("/api/v1/host"),
  getSummary: () => adminFetch<HostSummary>("/api/v1/host/summary"),
  getLogs: (name: string, tail = 200) =>
    adminFetch<{ name: string; tail: number; lines: string[] }>(
      `/api/v1/host/docker/${encodeURIComponent(name)}/logs?tail=${tail}`,
    ),
  dockerAction: (name: string, action: DockerAction) =>
    adminFetch<{ name: string; action: DockerAction; ok: boolean }>(
      `/api/v1/host/docker/${encodeURIComponent(name)}/${action}`,
      { method: "POST" },
    ),
};

/** 1536 -> "1.5 KB". Decimal-free under 10 of a unit is too coarse, so one decimal. */
export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** The tone a percentage earns against the engine's 80/90 thresholds. */
export function pctTone(pct: number | null | undefined): "ok" | "warning" | "critical" {
  if (pct === null || pct === undefined) return "ok";
  if (pct >= 90) return "critical";
  if (pct >= 80) return "warning";
  return "ok";
}

export const TONE_COLOR: Record<"ok" | "warning" | "critical", string> = {
  ok: "var(--color-green)",
  warning: "var(--color-yellow)",
  critical: "var(--color-red)",
};
