import {
  Brain,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  ChevronUp,
  Clock,
  LayoutDashboard,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Square,
  X,
  Zap,
} from "lucide-react";
import { useMemo, useState } from "react";

import { ROUTINE_OPEN_GROUPS_KEY } from "@/lib/sessionState";

import type { RoutineInfo, RoutineInstance } from "@/lib/api";
import { formatRelativeTime, toMs } from "@/lib/formatters";
import { formatInterval, formatSlug, routineAgent } from "@/lib/routineUtils";

/** What the latest report of a routine says about it, for the card's footer. */
export interface RoutineReportInfo {
  title: string;
  created_at: string;
  count: number;
  tags: string[];
}

/**
 * The library's left column: whose routines, which one, and what has been run.
 *
 * This is the `/routines` launcher page, folded into the browser it used to
 * open (FEAT-091). The page was a grid of cards over a strip of runs, and
 * clicking a card threw both away for a full-screen browser whose own sidebar
 * was a flat list — two renderings of one list, one of them reachable only by
 * leaving the other. The cards, the agent bubbles, the search box and the runs
 * strip live here now, beside the report they pick, so the page *is* the
 * browser and there is nothing to open.
 *
 * Collapsed it is the 48px rail the workspace pane opens on, which is the one
 * thing that fits beside a conversation.
 */
export function RoutineLibrarySidebar({
  routines,
  listed,
  instances,
  activeSource,
  onSelect,
  scope,
  onScopeChange,
  search,
  onSearchChange,
  compact,
  onToggleCompact,
  onStopInstance,
  stopping = false,
  listRef,
  reportInfo,
  phone,
  onHome,
  homeActive = false,
  showRuns = true,
}: {
  /** Every routine, for the bubbles' counts — not just the ones in scope. */
  routines: RoutineInfo[];
  /** What the list renders: the picked scope, narrowed by the search box. */
  listed: RoutineInfo[];
  instances: RoutineInstance[];
  activeSource: string;
  onSelect: (name: string) => void;
  scope: string;
  onScopeChange: (next: string) => void;
  search: string;
  onSearchChange: (next: string) => void;
  compact: boolean;
  onToggleCompact: () => void;
  onStopInstance: (instanceId: string) => void;
  stopping?: boolean;
  /** The browser scrolls the active card into view through this. */
  listRef: React.RefObject<HTMLDivElement | null>;
  reportInfo: Map<string, RoutineReportInfo>;
  /** The /routines page on a phone shows the list and the report one at a
   *  time: `"full"` is the list filling the screen, `"hidden"` the report's
   *  turn. Neither applies from md up, where the two sit side by side. */
  phone?: "full" | "hidden";
  /**
   * The `/routines` page's home. Given, the column leads with a "Home" row,
   * folds away behind a labelled "Routines" band instead of the 48px rail, and
   * leaves the runs to the home page.
   */
  onHome?: () => void;
  homeActive?: boolean;
  /** The runs strip at the column's foot — the home page lists them instead. */
  showRuns?: boolean;
}) {
  const condorCount = routines.filter((r) => !routineAgent(r)).length;
  const agentCount = routines.length - condorCount;

  const live = (status: string) => status === "running" || status === "scheduled";

  // Every run this process still holds, newest first — not just the ones still
  // going. A one-shot that takes 30s was only ever visible for those 30s, and a
  // run that rendered no report (a failed one, most of all) would then exist
  // nowhere in the UI at all.
  const runs = useMemo(
    () =>
      [...instances].sort(
        (a, b) => toMs(b.last_run_at ?? b.created_at) - toMs(a.last_run_at ?? a.created_at),
      ),
    [instances],
  );
  const [showAllRuns, setShowAllRuns] = useState(false);
  // Anything still live is exempt from the cap: those are the only rows with a
  // Stop button, so hiding one would hide the action.
  const shownRuns = useMemo(() => {
    if (showAllRuns || runs.length <= RUNS_COLLAPSED_LIMIT) return runs;
    const keep = new Set(runs.filter((i) => live(i.status)).map((i) => i.instance_id));
    for (const i of runs) {
      if (keep.size >= RUNS_COLLAPSED_LIMIT) break;
      keep.add(i.instance_id);
    }
    return runs.filter((i) => keep.has(i.instance_id));
  }, [runs, showAllRuns]);
  const hiddenRuns = runs.length - shownRuns.length;

  // The owners whose folder is open. Closed is the default, as on the chat
  // rail, and what the reader opens is remembered across reloads.
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>(readOpenGroups);
  const writeOpenGroups = (next: Record<string, boolean>) => {
    try {
      localStorage.setItem(ROUTINE_OPEN_GROUPS_KEY, JSON.stringify(next));
    } catch {
      /* private mode: it lasts the session */
    }
  };
  const setGroupOpen = (owner: string, open: boolean) =>
    setOpenGroups((prev) => {
      const next = { ...prev };
      if (open) next[owner] = true;
      else delete next[owner];
      writeOpenGroups(next);
      return next;
    });
  const collapseAll = () => {
    setOpenGroups({});
    writeOpenGroups({});
  };
  // Condor's library first, then each agent's, in the order the list has them.
  const groups = useMemo(() => {
    const byOwner = new Map<string, RoutineInfo[]>();
    for (const r of listed) {
      const owner = routineAgent(r) ?? CONDOR_GROUP;
      if (!byOwner.has(owner)) byOwner.set(owner, []);
      byOwner.get(owner)!.push(r);
    }
    return [...byOwner.entries()]
      .sort(([a], [b]) => (a === CONDOR_GROUP ? -1 : b === CONDOR_GROUP ? 1 : a.localeCompare(b)))
      .map(([owner, items]) => ({ owner, items }));
  }, [listed]);
  // A search opens every folder holding a match: a hit behind a closed folder
  // would read as no hit at all.
  const searching = search.trim() !== "";
  const isOpen = (owner: string) => searching || !!openGroups[owner];
  const anyOpen = !searching && groups.some((g) => openGroups[g.owner]);
  const liveRoutines = useMemo(
    () => new Set(instances.filter((i) => live(i.status)).map((i) => i.routine_name)),
    [instances],
  );
  const isLive = (r: RoutineInfo) =>
    liveRoutines.has(r.name) || [...liveRoutines].some((n) => n.split("/").pop() === r.name.split("/").pop());

  /** One scope bubble. `"routine"` is the older spelling of `"condor"`. */
  const bubble = (
    value: string,
    label: string,
    count: number,
    Icon?: typeof Brain,
  ) => {
    // Three bubbles only — the folders name each agent. A scope narrowed to one
    // agent (an agent page's link) lights "Agents", the family it belongs to.
    const narrowedToAgent = !["all", "condor", "routine", "agent"].includes(scope);
    const on =
      scope === value ||
      (value === "condor" && scope === "routine") ||
      (value === "agent" && narrowedToAgent);
    const agentish = value !== "all" && value !== "condor";
    return (
      <button
        key={value}
        onClick={() => onScopeChange(value)}
        aria-pressed={on}
        data-scope={value}
        title={`Show ${label.toLowerCase()}`}
        className={`flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium transition-all ${
          on
            ? agentish
              ? "bg-purple-500 text-white"
              : "bg-[var(--color-primary-fill)] text-[var(--on-primary)]"
            : agentish
              ? "bg-purple-500/10 text-purple-400 hover:bg-purple-500/20"
              : "bg-[var(--color-surface-hover)] text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
        }`}
      >
        {Icon && <Icon className="h-2.5 w-2.5" />}
        {label}
        {count > 0 && <span className="opacity-70">{count}</span>}
      </button>
    );
  };

  // Folded on the page: a labelled band, the twin of the chat rail's "Chats".
  if (compact && onHome) {
    const liveCount = instances.filter((i) => live(i.status)).length;
    return (
      <aside
        className={`w-10 shrink-0 flex-col items-center gap-3 border-r border-[var(--color-border)] bg-[var(--color-bg)] pb-2 ${
          "hidden md:flex"
        }`}
      >
        <button
          data-testid="routine-rail-open"
          onClick={onToggleCompact}
          className="flex w-full flex-col items-center gap-1.5 border-b border-[var(--color-border)] bg-[var(--color-surface)] py-3 text-[11px] font-medium text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text)]"
          title="Show the routine library"
        >
          <PanelLeftOpen className="h-4 w-4" />
          <span className="rotate-180 [writing-mode:vertical-rl]">Routines</span>
        </button>
        <button
          onClick={onHome}
          title="Home"
          className={`rounded p-1 transition-colors hover:bg-[var(--color-surface-hover)] ${
            homeActive ? "text-[var(--color-primary)]" : "text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
          }`}
        >
          <LayoutDashboard className="h-4 w-4" />
        </button>
        {liveCount > 0 && (
          <button
            onClick={onHome}
            className="flex flex-col items-center gap-0.5 rounded p-1 text-emerald-400 transition-colors hover:bg-[var(--color-surface-hover)]"
            title={`${liveCount} run${liveCount !== 1 ? "s" : ""} going`}
          >
            <Zap className="h-4 w-4" />
            <span className="text-[9px] font-bold">{liveCount}</span>
          </button>
        )}
      </aside>
    );
  }

  return (
    <div
      className={`flex-col border-r border-[var(--color-border)] bg-[var(--color-surface)] transition-all ${
        phone === "hidden" ? "hidden md:flex" : "flex"
      } ${
        phone === "full"
          ? compact
            ? "w-full md:w-12"
            : "w-full md:w-64"
          : compact
            ? "w-12"
            : "w-64"
      }`}
    >
      {/* Header */}
      {onHome ? (
        <div className="flex h-10 shrink-0 items-center justify-between border-b border-[var(--color-border)] pl-3">
          <span className="text-xs font-bold uppercase tracking-wider text-[var(--color-text-muted)]">Routines</span>
          <button
            data-testid="routine-rail-collapse"
            onClick={onToggleCompact}
            className="hidden items-center gap-1.5 self-stretch border-l border-[var(--color-border)] px-2.5 text-[11px] font-medium text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text)] md:flex"
            title="Hide the routine library"
          >
            <PanelLeftClose className="h-4 w-4" />
            Hide
          </button>
        </div>
      ) : (
      <div className="flex items-center justify-between border-b border-[var(--color-border)] px-3 py-2.5">
        {!compact && (
          <span className="text-xs font-bold uppercase tracking-wider text-[var(--color-text-muted)]">
            Routines
          </span>
        )}
        <button
          onClick={onToggleCompact}
          className={`${phone ? "hidden md:inline-flex" : ""} rounded p-1 text-[var(--color-text-muted)] hover:bg-[var(--color-surface-hover)]`}
          title={compact ? "Expand the library" : "Collapse to the rail"}
        >
          {compact ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronLeft className="h-3.5 w-3.5" />}
        </button>
      </div>
      )}

      {onHome && (
        <div className="border-b border-[var(--color-border)] px-2 py-1.5">
          <button
            data-testid="routines-home-link"
            onClick={onHome}
            aria-current={homeActive ? "page" : undefined}
            className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium transition-colors ${
              homeActive
                ? "bg-[var(--color-primary-fill)]/10 text-[var(--color-primary)]"
                : "text-[var(--color-text)] hover:bg-[var(--color-surface-hover)]"
            }`}
          >
            <LayoutDashboard className="h-3.5 w-3.5" />
            Home
          </button>
        </div>
      )}

      {!compact && (
        <>
          {/* Search */}
          <div className="relative border-b border-[var(--color-border)] px-2 py-2">
            <Search className="absolute left-4 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--color-text-muted)]" />
            <input
              type="text"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Search routines…"
              className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] py-1 pl-7 pr-6 text-[11px] text-[var(--color-text)] placeholder:text-[var(--color-text-muted)]/70 focus:border-[var(--color-primary)] focus:outline-none"
            />
            {search && (
              <button
                onClick={() => onSearchChange("")}
                className="absolute right-3 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                title="Clear search"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          {/* Whose routines this list shows. The bubbles sit on the list they
              filter; the header's select is what the collapsed rail falls back
              to, where there is no list to put them beside. */}
          <div className="flex flex-wrap gap-1 border-b border-[var(--color-border)] px-2 py-2">
            {bubble("all", "All", routines.length)}
            {condorCount > 0 && bubble("condor", "Condor", condorCount, Zap)}
            {agentCount > 0 && bubble("agent", "Agents", agentCount, Brain)}
          </div>
        </>
      )}

      {/* The routines themselves */}
      <div
        ref={listRef}
        className={`flex-1 overflow-y-auto scrollbar-thin ${compact ? "" : "space-y-0.5 p-2"}`}
      >
        {listed.length === 0 && !compact && (
          <p className="px-1 py-6 text-center text-[11px] text-[var(--color-text-muted)]">
            {routines.length === 0 ? "No routines available" : "No matches"}
          </p>
        )}
        {compact &&
          listed.map((r) => {
            const isActive = r.name === activeSource;
            const hasActiveInstance = isLive(r);
            const owner = routineAgent(r);
            const displayName = r.name.replace(/_/g, " ");
            return (
              <button
                key={r.name}
                onClick={() => onSelect(r.name)}
                {...(isActive ? { "data-active-source": true } : {})}
                className={`flex w-full items-center justify-center py-3 transition-colors ${
                  isActive
                    ? "bg-[var(--color-primary-fill)]/10 text-[var(--color-primary)]"
                    : "text-[var(--color-text-muted)] hover:bg-[var(--color-surface-hover)]"
                }`}
                title={displayName}
              >
                {owner ? (
                  <Brain className="h-4 w-4 text-purple-400" />
                ) : hasActiveInstance ? (
                  <span className="h-2.5 w-2.5 rounded-full bg-emerald-400 shadow-[0_0_6px_theme(colors.emerald.400)]" />
                ) : (
                  <span className="text-[10px] font-bold uppercase leading-none">
                    {displayName.slice(0, 2)}
                  </span>
                )}
              </button>
            );
          })}

        {!compact && groups.length > 0 && (
          <div className="flex items-center gap-2 px-1 pb-0.5 text-[10px] font-medium uppercase tracking-wider text-[var(--color-text-muted)]">
            <span className="min-w-0 flex-1 truncate">Library</span>
            {anyOpen && (
              <button
                data-testid="routine-collapse-all"
                onClick={collapseAll}
                title="Fold every folder"
                className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 normal-case tracking-normal transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text)]"
              >
                <ChevronsDownUp className="h-3 w-3" />
                Collapse all
              </button>
            )}
          </div>
        )}
        {!compact &&
          groups.map(({ owner, items }) => {
            const open = isOpen(owner);
            const isCondor = owner === CONDOR_GROUP;
            const liveCount = items.filter(isLive).length;
            const holdsActive = items.some((r) => r.name === activeSource);
            return (
              <div key={owner} data-testid="routine-group" data-owner={owner}>
                <button
                  onClick={() => setGroupOpen(owner, !openGroups[owner])}
                  aria-expanded={open}
                  title={isCondor ? "Condor's own routines" : `Routines of the ${formatSlug(owner)} agent`}
                  className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-[var(--color-surface-hover)] ${
                    holdsActive && !open ? "font-semibold text-[var(--color-primary)]" : "font-medium text-[var(--color-text)]"
                  }`}
                >
                  {isCondor ? (
                    <Zap className="h-3.5 w-3.5 shrink-0 text-[var(--color-primary)]" />
                  ) : (
                    <Brain className="h-3.5 w-3.5 shrink-0 text-purple-400" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{isCondor ? "Condor" : formatSlug(owner)}</span>
                  {liveCount > 0 && (
                    <span
                      className="shrink-0 rounded-md border border-[var(--color-green)]/30 bg-[var(--color-green)]/10 px-1.5 py-px text-[10px] font-medium text-[var(--color-green)]"
                      title={`${liveCount} running or scheduled`}
                    >
                      Live
                    </span>
                  )}
                  <span className="shrink-0 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-1.5 py-px text-[10px] font-medium tabular-nums text-[var(--color-text-muted)]">
                    {items.length}
                  </span>
                  <ChevronDown
                    className={`h-3.5 w-3.5 shrink-0 text-[var(--color-text-muted)] transition-transform ${open ? "" : "-rotate-90"}`}
                  />
                </button>
                {open && (
                  <div className="pb-1">
                    {items.map((r) => {
                      const isActive = r.name === activeSource;
                      const info = reportInfo.get(r.name);
                      const running = isLive(r);
                      return (
                        <button
                          key={r.name}
                          data-testid="routine-row"
                          onClick={() => onSelect(r.name)}
                          {...(isActive ? { "data-active-source": true } : {})}
                          title={info ? `${r.description}\nLatest: ${info.title}` : r.description}
                          className={`flex w-full items-center gap-2 rounded-lg py-1 pl-7 pr-2 text-left text-xs transition-colors ${
                            isActive
                              ? "bg-[var(--color-primary-fill)]/10 font-semibold text-[var(--color-text)]"
                              : "text-[var(--color-text)]/90 hover:bg-[var(--color-surface-hover)]"
                          }`}
                        >
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                              running ? "bg-emerald-400 shadow-[0_0_4px_theme(colors.emerald.400)]" : "bg-transparent"
                            }`}
                          />
                          <span className="min-w-0 flex-1 truncate">{r.name.split("/").pop()!.replace(/_/g, " ")}</span>
                          <span className="shrink-0 text-[10px] font-normal text-[var(--color-text-muted)]/70">
                            {info ? formatRelativeTime(info.created_at) : "—"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
      </div>

      {/* What has been run, live or finished — the launcher page's strip, which
          was the only place a run that wrote no report could be found. */}
      {!compact && showRuns && runs.length > 0 && (
        <div className="max-h-52 shrink-0 overflow-y-auto border-t border-[var(--color-border)] scrollbar-thin">
          <h3 className="sticky top-0 bg-[var(--color-surface)] px-3 pb-1 pt-2 text-[10px] font-bold uppercase tracking-wider text-[var(--color-text-muted)]">
            Runs <span className="font-medium opacity-60">{runs.length}</span>
          </h3>
          <div className="px-2 pb-2">
            {shownRuns.map((inst) => (
              <div key={inst.instance_id} className="group flex items-center gap-1.5 rounded px-1 py-1 hover:bg-[var(--color-surface-hover)]">
                <button
                  onClick={() => onSelect(inst.routine_name)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  title={`Open ${inst.routine_name.replace(/_/g, " ")}`}
                >
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      inst.error || inst.status === "failed"
                        ? "bg-[var(--color-red)]"
                        : inst.status === "running"
                          ? "animate-pulse bg-emerald-400"
                          : inst.status === "scheduled"
                            ? "bg-amber-400"
                            : "bg-sky-400"
                    }`}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[10px] font-medium text-[var(--color-text)]">
                      {inst.routine_name.replace(/_/g, " ")}
                    </span>
                    <span className="flex items-center gap-1.5 text-[9px] text-[var(--color-text-muted)]">
                      <span className="capitalize">{inst.status}</span>
                      {!live(inst.status) && inst.last_run_at && (
                        <span>{formatRelativeTime(inst.last_run_at, "")}</span>
                      )}
                      {inst.schedule?.type === "interval" && (
                        <span className="flex items-center gap-0.5">
                          <Clock className="h-2 w-2" />
                          {formatInterval(inst.schedule.interval_sec as number)}
                        </span>
                      )}
                    </span>
                  </span>
                </button>
                {/* Only something still going can be stopped. A finished run
                    keeps its row — that is the point — but not the button. */}
                {live(inst.status) && (
                  <button
                    onClick={() => onStopInstance(inst.instance_id)}
                    disabled={stopping}
                    className="rounded p-1 text-[var(--color-text-muted)] opacity-0 transition-all hover:bg-[var(--color-red)]/10 hover:text-[var(--color-red)] group-hover:opacity-100"
                    title="Stop"
                  >
                    <Square className="h-2.5 w-2.5" />
                  </button>
                )}
              </div>
            ))}
            {hiddenRuns > 0 && (
              <button
                onClick={() => setShowAllRuns(true)}
                className="mt-1 w-full rounded border border-dashed border-[var(--color-border)] py-1 text-[10px] font-medium text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
              >
                +{hiddenRuns} more
              </button>
            )}
            {showAllRuns && runs.length > RUNS_COLLAPSED_LIMIT && (
              <button
                onClick={() => setShowAllRuns(false)}
                className="mt-1 w-full rounded border border-dashed border-[var(--color-border)] py-1 text-[10px] font-medium text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
              >
                Show less
              </button>
            )}
          </div>
        </div>
      )}

      {/* Navigation hint */}
      {!compact && (
        <div className="shrink-0 border-t border-[var(--color-border)] px-3 py-2 text-[10px] text-[var(--color-text-muted)]/60">
          <span className="flex items-center gap-1.5">
            <span className="flex items-center gap-0.5">
              <Kbd><ChevronUp className="h-2.5 w-2.5" /></Kbd>
              <Kbd><ChevronDown className="h-2.5 w-2.5" /></Kbd>
              <span className="ml-0.5">source</span>
            </span>
            <span className="flex items-center gap-0.5">
              <Kbd><ChevronLeft className="h-2.5 w-2.5" /></Kbd>
              <Kbd><ChevronRight className="h-2.5 w-2.5" /></Kbd>
              <span className="ml-0.5">report</span>
            </span>
            <Kbd>esc</Kbd>
          </span>
        </div>
      )}
    </div>
  );
}

/**
 * How many run rows the strip shows before it folds — the launcher page's cap,
 * kept because a busy day is dozens of runs pushing the routines off screen.
 */
const RUNS_COLLAPSED_LIMIT = 6;

/** The folder of Condor's own routines, beside one per agent. */
const CONDOR_GROUP = "condor";

/** The folders left open last time, or none (or anything unreadable). */
function readOpenGroups(): Record<string, boolean> {
  try {
    const raw = JSON.parse(localStorage.getItem(ROUTINE_OPEN_GROUPS_KEY) || "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="inline-flex h-4 min-w-[16px] items-center justify-center rounded border border-[var(--color-border)] bg-[var(--color-surface-hover)] px-0.5 text-[8px] font-medium">
      {children}
    </kbd>
  );
}
