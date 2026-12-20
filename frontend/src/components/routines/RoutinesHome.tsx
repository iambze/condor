import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Brain, Clock, FileText, Loader2, Square, Zap } from "lucide-react";
import { useMemo, useState } from "react";

import { api, type RoutineInfo, type RoutineInstance } from "@/lib/api";
import { formatDuration, formatRelativeTime } from "@/lib/formatters";
import { formatRoutineName, resolveRoutine, routineAgent } from "@/lib/routineUtils";
import {
  cadenceLabel,
  lastActivityMs,
  nextRunMs,
  summarizeRoutines,
} from "@/lib/routinesHome";

/** How many reports are read for the page: the 24h count and the latest list. */
const REPORTS_READ = 500;
const LATEST_REPORTS = 10;
const RUNS_SHOWN = 8;

/**
 * The `/routines` landing: the state of every routine at a glance.
 *
 * What is going (loops and schedules, with their Stop), what has gone wrong,
 * what ran lately and what it reported — the questions the library could only
 * answer one routine at a time. Each row opens its routine in the browser.
 *
 * Runs are held in memory, so the run figures cover the time since Condor last
 * started; reports are on disk and cover everything.
 */
export function RoutinesHome({
  routines,
  instances,
  onOpenRoutine,
  onOpenRun,
  onOpenReport,
  onStop,
  stopping,
}: {
  routines: RoutineInfo[];
  instances: RoutineInstance[];
  onOpenRoutine: (name: string) => void;
  /** Open a routine on its last run's output rather than its reports. */
  onOpenRun: (name: string) => void;
  onOpenReport: (routine: string, reportId: string) => void;
  onStop: (instanceId: string) => void;
  stopping: boolean;
}) {
  const { data: reportsData, isLoading: loadingReports } = useQuery({
    queryKey: ["reports", "home", REPORTS_READ],
    queryFn: () => api.getReports({ limit: REPORTS_READ }),
    refetchInterval: 30_000,
  });
  const summary = useMemo(
    () => summarizeRoutines(instances, reportsData?.reports ?? []),
    [instances, reportsData],
  );
  const [confirmStop, setConfirmStop] = useState<string | null>(null);
  const [allRuns, setAllRuns] = useState(false);
  const runs = allRuns ? summary.finished : summary.finished.slice(0, RUNS_SHOWN);

  /** Who owns a run's routine: an agent's slug, or null for Condor's library. */
  const ownerOf = (name: string) => {
    const r = resolveRoutine(routines, name);
    return r ? routineAgent(r) : name.includes("/") ? name.split("/")[0] : null;
  };

  return (
    <div className="flex-1 overflow-y-auto" data-testid="routines-home">
      <div className="mx-auto flex max-w-5xl flex-col gap-5 p-4 md:p-6">
        <div>
          <h1 className="text-base font-semibold text-[var(--color-text)]">Routines</h1>
          <p className="text-xs text-[var(--color-text-muted)]">
            {routines.length} routine{routines.length !== 1 ? "s" : ""} in the library · runs since Condor last
            started, reports since the beginning
          </p>
        </div>

        {/* Key figures */}
        <div className="grid grid-cols-2 gap-2 md:grid-cols-4" data-testid="routines-kpis">
          <Kpi label="Running" value={summary.running} hint="Continuous loops going now" tone={summary.running ? "green" : undefined} />
          <Kpi label="Scheduled" value={summary.scheduled} hint="Waiting for their next tick" tone={summary.scheduled ? "amber" : undefined} />
          <Kpi label="Errors" value={summary.attention} hint="Failed runs, or a schedule whose last tick failed" tone={summary.attention ? "red" : undefined} />
          <Kpi label="Reports · 24h" value={loadingReports ? null : summary.reports24h} hint="Reports written in the last 24 hours" />
        </div>

        {/* Going now */}
        <Section title="Active" count={summary.live.length}>
          {summary.live.length === 0 ? (
            <Empty>Nothing running or scheduled.</Empty>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-wider text-[var(--color-text-muted)]">
                  <Th>Routine</Th>
                  <Th>Cadence</Th>
                  <Th className="hidden md:table-cell">Since</Th>
                  <Th>Last run</Th>
                  <Th className="hidden md:table-cell">Next</Th>
                  <Th className="hidden text-right md:table-cell">Runs</Th>
                  <th className="w-24" />
                </tr>
              </thead>
              <tbody>
                {summary.live.map((i) => {
                  const next = nextRunMs(i);
                  return (
                    <tr key={i.instance_id} className="border-t border-[var(--color-border)]/50" data-testid="home-live-row">
                      <Td>
                        <RoutineLink name={i.routine_name} owner={ownerOf(i.routine_name)} onOpen={onOpenRoutine} />
                        {i.error && (
                          <span className="ml-1.5 inline-flex" title={i.error}>
                            <AlertTriangle className="h-3 w-3 text-[var(--color-red)]" />
                          </span>
                        )}
                      </Td>
                      <Td>
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              i.status === "running" ? "animate-pulse bg-emerald-400" : "bg-amber-400"
                            }`}
                          />
                          {cadenceLabel(i)}
                        </span>
                      </Td>
                      <Td className="hidden text-[var(--color-text-muted)] md:table-cell">
                        {formatRelativeTime(i.created_at)}
                      </Td>
                      <Td className="text-[var(--color-text-muted)]">{formatRelativeTime(i.last_run_at, "—")}</Td>
                      <Td className="hidden text-[var(--color-text-muted)] md:table-cell">
                        {next === null ? "—" : next <= summary.now ? "due" : `in ${formatDuration((next - summary.now) / 1000)}`}
                      </Td>
                      <Td className="hidden text-right tabular-nums text-[var(--color-text-muted)] md:table-cell">
                        {i.run_count}
                      </Td>
                      <td className="py-1.5 pl-2 text-right">
                        {confirmStop === i.instance_id ? (
                          <span className="inline-flex gap-1">
                            <button
                              onClick={() => {
                                onStop(i.instance_id);
                                setConfirmStop(null);
                              }}
                              disabled={stopping}
                              className="rounded bg-[var(--color-red)]/15 px-2 py-0.5 text-[11px] font-medium text-[var(--color-red)] hover:bg-[var(--color-red)]/25 disabled:opacity-50"
                            >
                              Stop
                            </button>
                            <button
                              onClick={() => setConfirmStop(null)}
                              className="rounded px-1.5 py-0.5 text-[11px] text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                            >
                              Cancel
                            </button>
                          </span>
                        ) : (
                          <button
                            onClick={() => setConfirmStop(i.instance_id)}
                            disabled={stopping}
                            title="Stop this run"
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--color-text-muted)] hover:bg-[var(--color-red)]/10 hover:text-[var(--color-red)] disabled:opacity-50"
                          >
                            {stopping ? <Loader2 className="h-3 w-3 animate-spin" /> : <Square className="h-3 w-3" />}
                            Stop
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Section>

        {/* Gone wrong — only said when something has */}
        {summary.failing.length > 0 && (
          <Section title="Needs attention" count={summary.failing.length} tone="red">
            <ul className="divide-y divide-[var(--color-border)]/50">
              {summary.failing.map((i) => (
                <li key={i.instance_id} data-testid="home-attention-row">
                  <button
                    onClick={() => onOpenRun(i.routine_name)}
                    className="flex w-full items-start gap-2 py-2 text-left hover:bg-[var(--color-surface-hover)]/50"
                  >
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--color-red)]" />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2 text-xs">
                        <span className="font-medium text-[var(--color-text)]">{formatRoutineName(i.routine_name)}</span>
                        <span className="text-[var(--color-text-muted)]">
                          {i.status === "failed" ? "failed" : `${i.status}, last tick failed`} ·{" "}
                          {formatRelativeTime(lastActivityMs(i))}
                        </span>
                      </span>
                      <span className="mt-0.5 block truncate font-mono text-[11px] text-[var(--color-red)]/90" title={i.error ?? ""}>
                        {i.error || i.last_result || "No error message"}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </Section>
        )}

        <div className="grid gap-5 lg:grid-cols-2">
          {/* What ran — the strip that used to sit under the library */}
          <Section title="Recent runs" count={summary.finished.length}>
            {runs.length === 0 ? (
              <Empty>No finished run since Condor started.</Empty>
            ) : (
              <ul className="divide-y divide-[var(--color-border)]/50">
                {runs.map((i) => (
                  <li key={i.instance_id} data-testid="home-run-row">
                    <button
                      onClick={() => onOpenRun(i.routine_name)}
                      className="flex w-full items-center gap-2 py-1.5 text-left text-xs hover:bg-[var(--color-surface-hover)]/50"
                    >
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          i.status === "failed" ? "bg-[var(--color-red)]" : i.status === "stopped" ? "bg-[var(--color-text-muted)]" : "bg-sky-400"
                        }`}
                      />
                      <span className="min-w-0 flex-1 truncate font-medium text-[var(--color-text)]">
                        {formatRoutineName(i.routine_name)}
                      </span>
                      <span className="shrink-0 capitalize text-[var(--color-text-muted)]">{i.status}</span>
                      {i.last_duration != null && (
                        <span className="hidden shrink-0 items-center gap-0.5 text-[var(--color-text-muted)] sm:flex">
                          <Clock className="h-2.5 w-2.5" />
                          {formatDuration(i.last_duration, { ms: true })}
                        </span>
                      )}
                      <span className="w-14 shrink-0 text-right text-[var(--color-text-muted)]">
                        {formatRelativeTime(lastActivityMs(i))}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {summary.finished.length > RUNS_SHOWN && (
              <button
                onClick={() => setAllRuns((v) => !v)}
                className="mt-1 text-[11px] font-medium text-[var(--color-primary)] hover:underline"
              >
                {allRuns ? "Show less" : `Show all ${summary.finished.length}`}
              </button>
            )}
          </Section>

          {/* What was reported */}
          <Section title="Latest reports">
            {loadingReports ? (
              <Empty>
                <Loader2 className="mr-1 inline h-3 w-3 animate-spin" /> Loading reports…
              </Empty>
            ) : summary.reports.length === 0 ? (
              <Empty>No reports yet.</Empty>
            ) : (
              <ul className="divide-y divide-[var(--color-border)]/50">
                {summary.reports.slice(0, LATEST_REPORTS).map((r) => (
                  <li key={r.id} data-testid="home-report-row">
                    <button
                      onClick={() => onOpenReport(r.source_name, r.id)}
                      className="flex w-full items-center gap-2 py-1.5 text-left text-xs hover:bg-[var(--color-surface-hover)]/50"
                    >
                      <FileText className="h-3 w-3 shrink-0 text-[var(--color-text-muted)]" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-[var(--color-text)]">{r.title}</span>
                        <span className="block truncate text-[10px] text-[var(--color-text-muted)]">
                          {formatRoutineName(r.source_name)}
                        </span>
                      </span>
                      <span className="w-14 shrink-0 text-right text-[var(--color-text-muted)]">
                        {formatRelativeTime(r.created_at)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>
      </div>
    </div>
  );
}

function Kpi({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: number | null;
  hint: string;
  tone?: "green" | "amber" | "red";
}) {
  const color =
    tone === "green"
      ? "text-emerald-400"
      : tone === "amber"
        ? "text-amber-400"
        : tone === "red"
          ? "text-[var(--color-red)]"
          : "text-[var(--color-text)]";
  return (
    <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2.5" title={hint}>
      <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--color-text-muted)]">{label}</div>
      <div className={`mt-0.5 text-xl font-semibold tabular-nums ${color}`}>
        {value === null ? <Loader2 className="h-4 w-4 animate-spin text-[var(--color-text-muted)]" /> : value}
      </div>
    </div>
  );
}

function Section({
  title,
  count,
  tone,
  children,
}: {
  title: string;
  count?: number;
  tone?: "red";
  children: React.ReactNode;
}) {
  return (
    <section
      className={`rounded-lg border bg-[var(--color-surface)] px-3 py-2.5 ${
        tone === "red" ? "border-[var(--color-red)]/40" : "border-[var(--color-border)]"
      }`}
    >
      <h2 className="mb-1.5 flex items-center gap-2 text-xs font-semibold text-[var(--color-text)]">
        {title}
        {count !== undefined && (
          <span className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-1.5 py-px text-[10px] font-medium tabular-nums text-[var(--color-text-muted)]">
            {count}
          </span>
        )}
      </h2>
      {children}
    </section>
  );
}

function RoutineLink({
  name,
  owner,
  onOpen,
}: {
  name: string;
  owner: string | null;
  onOpen: (name: string) => void;
}) {
  return (
    <button onClick={() => onOpen(name)} className="inline-flex items-center gap-1.5 text-left hover:underline">
      {owner ? <Brain className="h-3 w-3 shrink-0 text-purple-400" /> : <Zap className="h-3 w-3 shrink-0 text-[var(--color-primary)]" />}
      <span className="font-medium text-[var(--color-text)]">{formatRoutineName(name)}</span>
      {owner && <span className="text-[10px] text-purple-400">{owner}</span>}
    </button>
  );
}

function Th({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <th className={`py-1 pr-2 font-medium ${className}`}>{children}</th>;
}

function Td({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <td className={`py-1.5 pr-2 ${className}`}>{children}</td>;
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="py-2 text-xs text-[var(--color-text-muted)]">{children}</p>;
}
