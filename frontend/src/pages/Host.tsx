import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Box,
  Cpu,
  FileText,
  HardDrive,
  History,
  Loader2,
  MemoryStick,
  Play,
  RefreshCw,
  RotateCw,
  Server,
  Square,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import { Badge, type BadgeTone } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardHeader } from "@/components/ui/Card";
import { PageHeader } from "@/components/ui/PageHeader";
import { PeriodMenu } from "@/components/ui/PeriodMenu";
import { Stat } from "@/components/ui/Stat";
import { isForbidden } from "@/lib/admin-api";
import { formatDuration } from "@/lib/formatters";
import {
  type DockerAction,
  HOST_KEY,
  type HostContainer,
  type HostHistory,
  type HostHistoryPeriod,
  type HostSnapshot,
  type MaintenanceDecision,
  TONE_COLOR,
  formatBytes,
  hostApi,
  pctTone,
} from "@/lib/host-api";
import { formatServerStamp, tz } from "@/lib/time";

/** How often the page polls while open. The engine computes rates between polls. */
const POLL_MS = 3_000;
/** Live window kept in the browser: 10 minutes at the poll rate. */
const LIVE_POINTS = 200;

interface LivePoint {
  t: number;
  label: string;
  cpu: number | null;
  /** Peak CPU in the bucket: recorded history only, the live series has none. */
  cpu_max?: number | null;
  mem: number | null;
  swap: number | null;
  load1: number | null;
  rx: number | null;
  tx: number | null;
  read: number | null;
  write: number | null;
}

/**
 * The charts' periods. `LIVE` is the browser-side series from the page's own
 * poll; the others read what `condor/host_history.py` recorded. Keys match
 * Portfolio's, so `?period=1W` means the same on both pages.
 */
const CHART_PERIODS = ["LIVE", "12H", "1D", "1W", "1M"] as const;
type ChartPeriod = (typeof CHART_PERIODS)[number];
const DEFAULT_CHART_PERIOD: ChartPeriod = "1D";
const CHART_PERIOD_LABELS: Record<ChartPeriod, string> = {
  LIVE: "Live",
  "12H": "12h",
  "1D": "24h",
  "1W": "7D",
  "1M": "30D",
};
const chartPeriodLabel = (p: ChartPeriod) => CHART_PERIOD_LABELS[p];
function isChartPeriod(p: string | null): p is ChartPeriod {
  return !!p && (CHART_PERIODS as readonly string[]).includes(p);
}
/** Recorded history only gains a row a minute: no point polling faster. */
const HISTORY_POLL_MS = 60_000;

function bucketPhrase(sec: number): string {
  return sec < 3600 ? `${sec / 60} min` : `${sec / 3600} h`;
}

/** Recorded buckets as chart points; the x labels follow the window's length. */
function historyPoints(h: HostHistory): LivePoint[] {
  const multiDay = h.window_sec > 86400;
  return h.points.map((p) => {
    const d = new Date(p.t * 1000);
    const time = d.toLocaleTimeString([], tz({ hour: "2-digit", minute: "2-digit" }));
    return {
      ...p,
      label: multiDay ? `${d.toLocaleDateString([], tz({ day: "2-digit", month: "2-digit" }))} ${time}` : time,
    };
  });
}

const STATUS_TONE: Record<HostSnapshot["status"], BadgeTone> = {
  ok: "success",
  warning: "warning",
  critical: "danger",
};

const STATUS_LABEL: Record<HostSnapshot["status"], string> = {
  ok: "Healthy",
  warning: "Attention",
  critical: "Critical",
};

function toPoint(s: HostSnapshot): LivePoint {
  return {
    t: s.ts,
    label: new Date(s.ts * 1000).toLocaleTimeString([], tz({
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })),
    cpu: s.cpu.percent,
    mem: s.memory.percent,
    swap: s.memory.swap_percent,
    load1: s.cpu.load[0],
    rx: s.io.net_rx_bps,
    tx: s.io.net_tx_bps,
    read: s.io.disk_read_bps,
    write: s.io.disk_write_bps,
  };
}

/**
 * Accumulates one point per fresh snapshot, keyed by its timestamp.
 *
 * Adjusts state during render (React's "storing information from previous
 * renders" pattern) rather than in an effect, so a new poll costs one render.
 */
function useLiveSeries(snap: HostSnapshot | undefined): LivePoint[] {
  const [points, setPoints] = useState<LivePoint[]>([]);
  const [lastTs, setLastTs] = useState(0);
  if (snap && snap.ts !== lastTs) {
    setLastTs(snap.ts);
    setPoints([...points, toPoint(snap)].slice(-LIVE_POINTS));
  }
  return points;
}

// ── Charts ──

const AXIS = { fontSize: 10, fill: "var(--color-text-muted)" };

function ChartTip({
  active,
  payload,
  label,
  fmt,
}: {
  active?: boolean;
  payload?: { name: string; value: number | null; color: string }[];
  label?: string;
  fmt: (v: number) => string;
}) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg)]/95 px-2.5 py-2 text-[11px] shadow-lg">
      <div className="mb-1 text-[10px] text-[var(--color-text-muted)]">{label}</div>
      {payload.map((p) => (
        <div key={p.name} className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-[var(--color-text-muted)]">
            <span className="h-2 w-2 rounded-full" style={{ background: p.color }} />
            {p.name}
          </span>
          <span className="font-medium tabular-nums text-[var(--color-text)]">{p.value === null ? "—" : fmt(p.value)}</span>
        </div>
      ))}
    </div>
  );
}

interface ChartSeries {
  key: keyof LivePoint;
  name: string;
  color: string;
  /** Drawn as a thin dashed line (the CPU peak over the plain average). */
  dashed?: boolean;
}

/** The chart's key, shown in the card header so it never sits on the curves. */
function SeriesLegend({ series }: { series: ChartSeries[] }) {
  return (
    <ul className="flex flex-wrap justify-end gap-x-3 gap-y-1 text-xs text-[var(--color-text-muted)]" aria-label="Legend">
      {series.map((s) => (
        <li key={s.key} className="flex items-center gap-1.5">
          <svg width="12" height="4" aria-hidden="true">
            <line
              x1="0"
              y1="2"
              x2="12"
              y2="2"
              stroke={s.color}
              strokeWidth={s.dashed ? 1 : 2}
              strokeDasharray={s.dashed ? "3 2" : undefined}
            />
          </svg>
          {s.name}
        </li>
      ))}
    </ul>
  );
}

function LiveChart({
  data,
  series,
  fmt,
  domain,
  area = false,
  pending = "Collecting samples…",
}: {
  data: LivePoint[];
  series: ChartSeries[];
  fmt: (v: number) => string;
  domain?: [number, number];
  area?: boolean;
  /** What to say while there are fewer than two points to draw. */
  pending?: string;
}) {
  if (data.length < 2) {
    return (
      <div className="flex h-44 items-center justify-center px-4 text-center text-xs text-[var(--color-text-muted)]">
        <Loader2 className="mr-2 h-3.5 w-3.5 shrink-0 animate-spin" /> {pending}
      </div>
    );
  }
  const common = (
    <>
      <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
      <XAxis dataKey="label" tick={AXIS} minTickGap={40} tickLine={false} axisLine={false} />
      <YAxis
        tick={AXIS}
        width={52}
        tickLine={false}
        axisLine={false}
        domain={domain ?? [0, "auto"]}
        tickFormatter={fmt}
      />
      <Tooltip content={<ChartTip fmt={fmt} />} />
    </>
  );
  return (
    <div className="h-44">
      <ResponsiveContainer width="100%" height="100%">
        {area ? (
          <AreaChart data={data} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
            {common}
            {series.map((s) => (
              <Area
                key={s.key}
                dataKey={s.key}
                name={s.name}
                stroke={s.color}
                fill={s.color}
                fillOpacity={s.dashed ? 0 : 0.15}
                strokeWidth={s.dashed ? 1 : 1.5}
                strokeDasharray={s.dashed ? "3 3" : undefined}
                isAnimationActive={false}
                dot={false}
              />
            ))}
          </AreaChart>
        ) : (
          <LineChart data={data} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
            {common}
            {series.map((s) => (
              <Line
                key={s.key}
                dataKey={s.key}
                name={s.name}
                stroke={s.color}
                strokeWidth={s.dashed ? 1 : 1.5}
                strokeDasharray={s.dashed ? "3 3" : undefined}
                isAnimationActive={false}
                dot={false}
              />
            ))}
          </LineChart>
        )}
      </ResponsiveContainer>
    </div>
  );
}

const pct = (v: number) => `${v.toFixed(0)}%`;
const rate = (v: number) => `${formatBytes(v)}/s`;

// ── Pieces ──

function Meter({ value, label }: { value: number; label?: string }) {
  const color = TONE_COLOR[pctTone(value)];
  return (
    <div className="flex items-center gap-2">
      <div className="h-2 flex-1 overflow-hidden rounded-full bg-[var(--color-surface-hover)]">
        <div
          className="h-full rounded-full transition-[width]"
          style={{ width: `${Math.min(100, value)}%`, background: color }}
        />
      </div>
      <span className="w-12 text-right text-xs tabular-nums text-[var(--color-text)]">
        {label ?? `${value.toFixed(0)}%`}
      </span>
    </div>
  );
}

function containerTone(c: HostContainer): BadgeTone {
  if (c.state === "running") return c.health === "unhealthy" ? "danger" : "success";
  if (c.state === "restarting") return "danger";
  if (c.state === "exited" && c.exit_code) return "danger";
  return "warning";
}

function LogsPanel({ name, onClose }: { name: string; onClose: () => void }) {
  const { data, isFetching, error, refetch } = useQuery({
    queryKey: ["host", "logs", name],
    queryFn: () => hostApi.getLogs(name, 300),
    retry: false,
  });
  const bottom = useRef<HTMLDivElement>(null);
  useEffect(() => bottom.current?.scrollIntoView({ block: "end" }), [data]);
  return (
    <div className="mt-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]">
      <div className="flex items-center justify-between border-b border-[var(--color-border)] px-3 py-2">
        <span className="text-xs font-medium">
          Logs — {name} <span className="text-[var(--color-text-muted)]">(last 300 lines)</span>
        </span>
        <div className="flex items-center gap-1">
          <Button size="sm" variant="ghost" onClick={() => refetch()} disabled={isFetching}>
            <RefreshCw className={isFetching ? "animate-spin" : ""} /> Refresh
          </Button>
          <Button size="sm" variant="ghost" onClick={onClose} aria-label="Close logs">
            <X />
          </Button>
        </div>
      </div>
      <pre className="max-h-96 overflow-auto px-3 py-2 font-mono text-[11px] leading-relaxed text-[var(--color-text)]">
        {error ? (
          <span className="text-[var(--color-red)]">{(error as Error).message}</span>
        ) : data ? (
          data.lines.join("\n") || "(no output)"
        ) : (
          "Loading…"
        )}
        <div ref={bottom} />
      </pre>
    </div>
  );
}

const ACTION_ICON: Record<DockerAction, typeof Play> = { start: Play, stop: Square, restart: RotateCw };

const DECISION: Record<MaintenanceDecision, { label: string; tone: BadgeTone }> = {
  not_needed: { label: "no reboot needed", tone: "success" },
  deferred: { label: "reboot deferred", tone: "warning" },
  rebooted: { label: "rebooted", tone: "primary" },
  would_reboot: { label: "would reboot (dry run)", tone: "neutral" },
};

function when(ts: number | null | undefined): string {
  return ts ? new Date(ts * 1000).toLocaleString(undefined, tz()) : "never";
}

function MaintenanceCard({ snap }: { snap: HostSnapshot }) {
  const m = snap.maintenance;
  if (!m?.installed) {
    return (
      <Card>
        <CardHeader icon={<History />} title="Automatic updates" description="Maintenance timer not installed" />
        <p className="text-sm text-[var(--color-text-muted)]">
          Run <code>sudo deploy/host-maintenance/install.sh</code> to enable the guarded 04:00 UTC reboot window.
        </p>
      </Card>
    );
  }
  const last = m.last_check;
  const decision = last ? DECISION[last.decision] : undefined;
  const rows: [string, ReactNode][] = [
    ["Auto-updated", m.policy?.auto_sources.join(", ") ?? "—"],
    ["Manual only", m.policy?.manual_sources.join(", ") ?? "—"],
    ["Reboot window", `${m.policy?.reboot_window ?? "—"} · only if ${m.policy?.reboot_guard ?? "idle"}`],
    ["Last check", when(last?.ts)],
    ["Last maintenance reboot", when(m.last_reboot?.ts)],
  ];
  if (m.deferred_since) rows.push(["Deferred since", when(m.deferred_since)]);
  if (m.last_post_boot) {
    const pb = m.last_post_boot;
    rows.push([
      "After last reboot",
      `${pb.condor_up ? "Condor up" : "Condor DOWN"}` +
        (pb.loops_back.length ? ` · back: ${pb.loops_back.join(", ")}` : "") +
        (pb.loops_missing.length ? ` · missing: ${pb.loops_missing.join(", ")}` : ""),
    ]);
  }
  return (
    <Card>
      <CardHeader
        icon={<History />}
        title="Automatic updates"
        description={last ? last.reason : "waiting for the first check"}
        actions={decision && <Badge tone={decision.tone} dot>{decision.label}</Badge>}
      />
      <div className="grid gap-6 md:grid-cols-2">
        <dl className="space-y-2 text-sm">
          {rows.map(([k, v]) => (
            <div key={k} className="flex justify-between gap-3">
              <dt className="text-[var(--color-text-muted)]">{k}</dt>
              <dd className="text-right">{v}</dd>
            </div>
          ))}
          {m.manual_updates && m.manual_updates.length > 0 && (
            <div className="rounded-md bg-[var(--color-yellow)]/10 px-3 py-2 text-xs">
              Docker update available (install by hand when nothing is open):{" "}
              {m.manual_updates.map((d) => `${d.package} ${d.installed} → ${d.candidate}`).join(", ")}
            </div>
          )}
        </dl>
        <div>
          <div className="mb-2 text-xs font-medium text-[var(--color-text-muted)]">Recent package updates</div>
          {m.recent_upgrades && m.recent_upgrades.length > 0 ? (
            <ul className="space-y-1.5 text-xs">
              {m.recent_upgrades.map((r) => (
                <li key={`${r.date}-${r.source}`} className="flex gap-2">
                  <span className="shrink-0 tabular-nums text-[var(--color-text-muted)]">{formatServerStamp(r.date)}</span>
                  <Badge tone={r.source === "auto" ? "success" : "neutral"}>{r.source}</Badge>
                  <span className="truncate" title={r.packages.join(", ")}>
                    {r.count} pkg · {r.packages.slice(0, 6).join(", ")}
                    {r.count > 6 ? "…" : ""}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-[var(--color-text-muted)]">No package updates recorded.</p>
          )}
        </div>
      </div>
    </Card>
  );
}

function DockerCard({ snap }: { snap: HostSnapshot }) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState<string | null>(null);
  const [logsFor, setLogsFor] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const action = useMutation({
    mutationFn: ({ name, act }: { name: string; act: DockerAction }) => hostApi.dockerAction(name, act),
    onSuccess: (r) => {
      setMessage({ ok: true, text: `${r.action} ${r.name}: done` });
      qc.invalidateQueries({ queryKey: HOST_KEY });
    },
    onError: (e: Error, v) => setMessage({ ok: false, text: `${v.act} ${v.name}: ${e.message}` }),
    onSettled: () => setConfirm(null),
  });

  const { docker } = snap;
  return (
    <Card>
      <CardHeader
        icon={<Box />}
        title="Docker containers"
        description={
          docker.available
            ? `${docker.containers.filter((c) => c.state === "running").length}/${docker.containers.length} running`
            : docker.error ?? "Docker unavailable"
        }
      />
      {message && (
        <div
          className={`mb-3 rounded-md px-3 py-2 text-xs ${
            message.ok
              ? "bg-[var(--color-green)]/10 text-[var(--color-green)]"
              : "bg-[var(--color-red)]/10 text-[var(--color-red)]"
          }`}
        >
          {message.text}
        </div>
      )}
      {docker.available && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-[var(--color-text-muted)]">
                <th className="pb-2 pr-3 font-medium">Container</th>
                <th className="pb-2 pr-3 font-medium">State</th>
                <th className="pb-2 pr-3 text-right font-medium">CPU</th>
                <th className="pb-2 pr-3 text-right font-medium">Memory</th>
                <th className="pb-2 pr-3 text-right font-medium">Restarts</th>
                <th className="pb-2 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {docker.containers.map((c) => {
                const running = c.state === "running";
                const acts: DockerAction[] = running ? ["restart", "stop"] : ["start"];
                return (
                  <tr key={c.id} className="border-t border-[var(--color-border)] align-middle">
                    <td className="py-2 pr-3">
                      <div className="font-medium">{c.name}</div>
                      <div className="max-w-[260px] truncate text-xs text-[var(--color-text-muted)]" title={c.image}>
                        {c.image}
                      </div>
                    </td>
                    <td className="py-2 pr-3">
                      <Badge tone={containerTone(c)} dot>
                        {c.health ? `${c.state} · ${c.health}` : c.state}
                      </Badge>
                      <div className="mt-0.5 text-xs text-[var(--color-text-muted)]">
                        {c.status}
                        {c.oom_killed && <span className="ml-1 text-[var(--color-red)]">OOM-killed</span>}
                      </div>
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums">
                      {c.cpu_percent !== null ? `${c.cpu_percent.toFixed(1)}%` : "—"}
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums">{formatBytes(c.mem_used)}</td>
                    <td
                      className={`py-2 pr-3 text-right tabular-nums ${
                        c.restart_count > 0 ? "text-[var(--color-yellow)]" : ""
                      }`}
                    >
                      {c.restart_count}
                    </td>
                    <td className="py-2 text-right">
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          title="Show logs"
                          aria-label={`Show logs of ${c.name}`}
                          onClick={() => setLogsFor(logsFor === c.name ? null : c.name)}
                        >
                          <FileText />
                        </Button>
                        {acts.map((act) => {
                          const key = `${c.name}:${act}`;
                          const Icon = ACTION_ICON[act];
                          const busy = action.isPending && action.variables?.name === c.name;
                          if (confirm === key) {
                            return (
                              <span key={act} className="inline-flex items-center gap-1">
                                <Button
                                  size="sm"
                                  variant={act === "start" ? "primary" : "danger"}
                                  disabled={busy}
                                  onClick={() => action.mutate({ name: c.name, act })}
                                >
                                  {busy ? <Loader2 className="animate-spin" /> : <Icon />}
                                  Confirm {act}
                                </Button>
                                <Button size="sm" variant="ghost" onClick={() => setConfirm(null)} disabled={busy}>
                                  Cancel
                                </Button>
                              </span>
                            );
                          }
                          return (
                            <Button
                              key={act}
                              size="sm"
                              variant="ghost"
                              title={`${act} ${c.name}`}
                              aria-label={`${act} ${c.name}`}
                              disabled={action.isPending}
                              onClick={() => {
                                setMessage(null);
                                setConfirm(key);
                              }}
                            >
                              <Icon />
                            </Button>
                          );
                        })}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {logsFor && <LogsPanel name={logsFor} onClose={() => setLogsFor(null)} />}
    </Card>
  );
}

function ProcessTable({ title, rows }: { title: string; rows: HostSnapshot["processes"]["top_cpu"] }) {
  return (
    <div>
      <p className="eyebrow mb-2">{title}</p>
      <table className="w-full text-xs">
        <thead>
          <tr className="text-left text-[var(--color-text-muted)]">
            <th className="pb-1 pr-2 font-medium">Process</th>
            <th className="pb-1 pr-2 text-right font-medium">CPU</th>
            <th className="pb-1 text-right font-medium">RAM</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.pid} className="border-t border-[var(--color-border)]">
              <td className="max-w-[220px] truncate py-1 pr-2" title={p.cmd || p.name}>
                {p.name}
                {p.is_condor && <span className="ml-1 text-[var(--color-primary)]">(Condor)</span>}
                <span className="ml-1 text-[var(--color-text-muted)]">{p.pid}</span>
              </td>
              <td className="py-1 pr-2 text-right tabular-nums">{p.cpu_percent.toFixed(1)}%</td>
              <td className="py-1 text-right tabular-nums">{formatBytes(p.rss)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ── Page ──

export function Host() {
  const { data: snap, error, isLoading, dataUpdatedAt } = useQuery({
    queryKey: HOST_KEY,
    queryFn: hostApi.getSnapshot,
    refetchInterval: POLL_MS,
    refetchIntervalInBackground: false,
    retry: false,
  });
  const live = useLiveSeries(snap);

  // The charts' period is a real address, as on Portfolio: the default clears
  // the param, and a reload keeps what was picked.
  const [searchParams, setSearchParams] = useSearchParams();
  const rawPeriod = searchParams.get("period");
  const period: ChartPeriod = isChartPeriod(rawPeriod) ? rawPeriod : DEFAULT_CHART_PERIOD;
  const setPeriod = (next: ChartPeriod) =>
    setSearchParams(
      (prev) => {
        const q = new URLSearchParams(prev);
        if (next === DEFAULT_CHART_PERIOD) q.delete("period");
        else q.set("period", next);
        return q;
      },
      { replace: true },
    );
  const recorded = period !== "LIVE";
  const { data: history, error: historyError } = useQuery({
    queryKey: ["host", "history", period],
    queryFn: () => hostApi.getHistory(period as HostHistoryPeriod),
    enabled: recorded,
    refetchInterval: HISTORY_POLL_MS,
    refetchIntervalInBackground: false,
    retry: false,
  });

  if (isForbidden(error)) {
    return (
      <Card>
        <CardHeader icon={<Server />} title="Host" description="Admin access required." />
      </Card>
    );
  }
  if (isLoading || !snap) {
    return (
      <div className="flex items-center gap-2 text-sm text-[var(--color-text-muted)]">
        {error ? (
          <span className="text-[var(--color-red)]">{(error as Error).message}</span>
        ) : (
          <>
            <Loader2 className="h-4 w-4 animate-spin" /> Reading host…
          </>
        )}
      </div>
    );
  }

  const { host, cpu, memory, disks, updates, reboot, systemd, docker, processes } = snap;
  const worstDisk = disks.reduce<(typeof disks)[number] | null>(
    (w, d) => (!w || d.percent > w.percent ? d : w),
    null,
  );
  const down = docker.containers.filter((c) => c.state !== "running").length;

  const chartData = recorded ? (history ? historyPoints(history) : []) : live;
  const pending = !recorded
    ? "Collecting samples…"
    : historyError
      ? `Could not load history: ${(historyError as Error).message}`
      : !history
        ? "Loading history…"
        : history.first_ts === null
          ? "No history yet: Condor records a point a minute from its start."
          : `Recording since ${new Date(history.first_ts * 1000).toLocaleString(undefined, tz())}: not enough points yet.`;
  const span = recorded
    ? `${chartPeriodLabel(period)}${history ? `, ${bucketPhrase(history.bucket_sec)} buckets` : ""}`
    : "live, last 10 minutes";
  const cpuSeries: ChartSeries[] = [
    { key: "cpu", name: recorded ? "CPU (avg)" : "CPU", color: "var(--chart-series-1)" },
    ...(recorded
      ? [{ key: "cpu_max" as const, name: "CPU (peak)", color: "var(--chart-series-1)", dashed: true }]
      : []),
    { key: "mem", name: "RAM", color: "var(--chart-series-2)" },
    { key: "swap", name: "Swap", color: "var(--chart-series-3)" },
  ];
  const netSeries: ChartSeries[] = [
    { key: "rx", name: "In", color: "var(--chart-series-1)" },
    { key: "tx", name: "Out", color: "var(--chart-series-2)" },
  ];
  const diskSeries: ChartSeries[] = [
    { key: "read", name: "Read", color: "var(--chart-series-1)" },
    { key: "write", name: "Write", color: "var(--chart-series-2)" },
  ];

  return (
    <div className="mx-auto max-w-7xl space-y-6">
      <PageHeader
        eyebrow="System"
        title={host.hostname}
        description={`${host.os} · kernel ${host.kernel} · ${host.arch}${
          host.in_container ? " · inside a container (figures are the container's)" : ""
        }`}
        actions={
          <div className="flex items-center gap-2">
            <Badge tone={STATUS_TONE[snap.status]} dot>
              {STATUS_LABEL[snap.status]}
            </Badge>
            <span className="hidden text-xs text-[var(--color-text-muted)] sm:inline">
              Live · {new Date(dataUpdatedAt).toLocaleTimeString(undefined, tz())}
            </span>
          </div>
        }
      />

      {snap.alerts.length > 0 && (
        <Card className="border-[var(--color-yellow)]/40">
          <CardHeader icon={<AlertTriangle />} title={`${snap.alerts.length} alert(s)`} className="mb-2" />
          <ul className="space-y-1 text-sm">
            {snap.alerts.map((a, i) => (
              <li key={i} className="flex items-center gap-2">
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ background: a.level === "critical" ? "var(--color-red)" : "var(--color-yellow)" }}
                />
                {a.message}
                {a.code === "reboot" && reboot.packages.length > 0 && (
                  <span className="text-xs text-[var(--color-text-muted)]">({reboot.packages.join(", ")})</span>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {/* Tiles */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
        <Card>
          <Stat
            label="CPU"
            icon={<Cpu />}
            value={pct(cpu.percent)}
            sub={`load ${cpu.load.map((l) => l.toFixed(2)).join(" / ")} · ${host.cpu_count} cores`}
          />
        </Card>
        <Card>
          <Stat
            label="Memory"
            icon={<MemoryStick />}
            value={pct(memory.percent)}
            sub={`${formatBytes(memory.used)} / ${formatBytes(memory.total)}`}
          />
        </Card>
        <Card>
          <Stat
            label="Swap"
            value={memory.swap_total ? pct(memory.swap_percent) : "off"}
            sub={memory.swap_total ? `${formatBytes(memory.swap_used)} / ${formatBytes(memory.swap_total)}` : undefined}
          />
        </Card>
        <Card>
          <Stat
            label="Disk"
            icon={<HardDrive />}
            value={worstDisk ? pct(worstDisk.percent) : "—"}
            sub={worstDisk ? `${worstDisk.mount} · ${formatBytes(worstDisk.free)} free` : undefined}
          />
        </Card>
        <Card>
          <Stat
            label="Updates"
            value={updates.pending ?? "—"}
            sub={
              reboot.required
                ? "reboot required"
                : updates.security
                  ? `${updates.security} security`
                  : "system up to date"
            }
          />
        </Card>
        <Card>
          <Stat
            label="Containers"
            icon={<Box />}
            value={`${docker.containers.length - down}/${docker.containers.length}`}
            sub={down ? `${down} not running` : `up ${formatDuration(host.uptime_sec)}`}
          />
        </Card>
      </div>

      {/* Charts */}
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-medium text-[var(--color-text)]">
          Charts <span className="font-normal text-[var(--color-text-muted)]">· {span}</span>
        </h2>
        <PeriodMenu period={period} periods={CHART_PERIODS} label={chartPeriodLabel} onChange={setPeriod} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader
            title="CPU & memory"
            description={recorded ? "CPU average and peak per bucket" : "Live"}
            actions={<SeriesLegend series={cpuSeries} />}
          />
          <LiveChart data={chartData} pending={pending} fmt={pct} domain={[0, 100]} series={cpuSeries} />
        </Card>
        <Card>
          <CardHeader title="Load average (1 min)" description={`${host.cpu_count} cores`} />
          <LiveChart
            data={chartData}
            pending={pending}
            fmt={(v) => v.toFixed(2)}
            series={[{ key: "load1", name: "Load 1m", color: "var(--chart-series-1)" }]}
            area
          />
        </Card>
        <Card>
          <CardHeader title="Network" description="Throughput, all interfaces" actions={<SeriesLegend series={netSeries} />} />
          <LiveChart
            data={chartData}
            pending={pending}
            fmt={rate}
            area
            series={netSeries}
          />
        </Card>
        <Card>
          <CardHeader title="Disk I/O" description="All block devices" actions={<SeriesLegend series={diskSeries} />} />
          <LiveChart
            data={chartData}
            pending={pending}
            fmt={rate}
            area
            series={diskSeries}
          />
        </Card>
      </div>

      {/* Per-core + partitions */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader
            icon={<Cpu />}
            title="Cores"
            description={[
              cpu.freq_mhz ? `${cpu.freq_mhz} MHz` : null,
              `iowait ${cpu.iowait.toFixed(1)}%`,
              cpu.steal ? `steal ${cpu.steal.toFixed(1)}%` : null,
              cpu.temperature_c !== null ? `${cpu.temperature_c.toFixed(0)}°C` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          />
          <div className="space-y-2">
            {cpu.per_cpu.map((p, i) => (
              <div key={i} className="flex items-center gap-3">
                <span className="w-12 text-xs text-[var(--color-text-muted)]">core {i}</span>
                <div className="flex-1">
                  <Meter value={p} />
                </div>
              </div>
            ))}
          </div>
        </Card>
        <Card>
          <CardHeader icon={<HardDrive />} title="Partitions" description="Warning at 80%, critical at 90%" />
          <div className="space-y-4">
            {disks.map((d) => (
              <div key={d.mount}>
                <div className="mb-1 flex items-baseline justify-between text-sm">
                  <span className="font-medium">
                    {d.mount} <span className="text-xs text-[var(--color-text-muted)]">{d.device} · {d.fstype}</span>
                  </span>
                  <span className="text-xs text-[var(--color-text-muted)]">
                    {formatBytes(d.free)} free of {formatBytes(d.total)}
                  </span>
                </div>
                <Meter value={d.percent} />
                {d.inodes_percent !== null && (
                  <p className="mt-0.5 text-[11px] text-[var(--color-text-muted)]">
                    inodes {d.inodes_percent.toFixed(0)}%
                  </p>
                )}
              </div>
            ))}
          </div>
        </Card>
      </div>

      <DockerCard snap={snap} />

      <MaintenanceCard snap={snap} />

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader
            title="Processes"
            description={`${processes.count} running${
              processes.condor ? ` · Condor ${formatBytes(processes.condor.rss)}` : ""
            }`}
          />
          <div className="grid gap-6 md:grid-cols-2">
            <ProcessTable title="Top CPU" rows={processes.top_cpu} />
            <ProcessTable title="Top memory" rows={processes.top_mem} />
          </div>
        </Card>
        <Card>
          <CardHeader icon={<Server />} title="System" />
          <dl className="space-y-2 text-sm">
            {[
              ["Uptime", formatDuration(host.uptime_sec)],
              ["Booted", new Date(host.boot_time * 1000).toLocaleString(undefined, tz())],
              ["Updates pending", updates.pending ?? "unknown"],
              ["Security updates", updates.security ?? "unknown"],
              [
                "Last apt update",
                updates.last_update ? new Date(updates.last_update * 1000).toLocaleString(undefined, tz()) : "unknown",
              ],
              ["Reboot required", reboot.required ? "yes" : "no"],
              [
                "Failed units",
                systemd.failed_units === null
                  ? "unknown"
                  : systemd.failed_units.length
                    ? systemd.failed_units.join(", ")
                    : "none",
              ],
              ["Network total", `↓ ${formatBytes(snap.io.net_rx_total)} · ↑ ${formatBytes(snap.io.net_tx_total)}`],
            ].map(([k, v]) => (
              <div key={String(k)} className="flex justify-between gap-3">
                <dt className="text-[var(--color-text-muted)]">{k}</dt>
                <dd className="text-right tabular-nums">{v}</dd>
              </div>
            ))}
          </dl>
        </Card>
      </div>
    </div>
  );
}
