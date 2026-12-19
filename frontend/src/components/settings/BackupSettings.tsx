import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  HardDriveDownload,
  Loader2,
  RefreshCw,
  RotateCcw,
  XCircle,
} from "lucide-react";
import { useState } from "react";

import { ConfirmDialog } from "@/components/agent/ConfirmDialog";
import {
  BACKUP_LOG_KEY,
  BACKUP_STATUS_KEY,
  type BackupRestoreResult,
  type BackupRunResult,
  backupApi,
} from "@/lib/backup-api";
import { formatRelativeTime } from "@/lib/formatters";
import { formatBytes } from "@/lib/host-api";

/**
 * Agent-configuration backups, for the admin.
 *
 * A view over `condor/backup.py`, the engine the Telegram `/start` → Backup card
 * also uses. What a backup contains is decided by the host's backup script, not
 * here. A restore archives the current state first, then copies over it.
 */

const card =
  "rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4";
const muted = "text-[var(--color-text-muted)]";
const btn =
  "inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm text-[var(--color-text)] transition-colors hover:bg-[var(--color-surface-hover)] disabled:opacity-40";

export function BackupSettings() {
  const qc = useQueryClient();
  const [restoreSource, setRestoreSource] = useState<string | null>(null);
  const [lastRun, setLastRun] = useState<BackupRunResult | null>(null);
  const [lastRestore, setLastRestore] = useState<BackupRestoreResult | null>(null);

  const status = useQuery({
    queryKey: BACKUP_STATUS_KEY,
    queryFn: backupApi.getStatus,
    retry: false,
  });
  const log = useQuery({
    queryKey: BACKUP_LOG_KEY,
    queryFn: () => backupApi.getLog(100),
    retry: false,
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: BACKUP_STATUS_KEY });
    qc.invalidateQueries({ queryKey: BACKUP_LOG_KEY });
  };

  const runMut = useMutation({
    mutationFn: backupApi.run,
    onSuccess: (r) => {
      setLastRun(r);
      refresh();
    },
  });
  const restoreMut = useMutation({
    mutationFn: (source: string) => backupApi.restore(source),
    onSuccess: (r) => {
      setLastRestore(r);
      setRestoreSource(null);
      refresh();
    },
  });

  if (status.isLoading) {
    return (
      <div className={`flex items-center justify-center py-12 ${muted}`}>
        <Loader2 className="h-5 w-5 animate-spin" />
      </div>
    );
  }
  if (status.isError || !status.data) {
    return (
      <div className={card}>
        <p className="text-sm text-[var(--color-red)]">
          {(status.error as Error | null)?.message ?? "Backup status unavailable"}
        </p>
      </div>
    );
  }

  const st = status.data;
  const busy = st.running || runMut.isPending || restoreMut.isPending;
  const daily = st.archives.filter((a) => a.kind === "daily");
  const safety = st.archives.filter((a) => a.kind === "safety");

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-[var(--color-text)]">Backup</h2>
        <p className={`text-sm ${muted}`}>
          Agents, loops, routines, skills and memory from{" "}
          <code>{st.agents_dir}</code>. Conversations, session journals, logs and
          credentials are not included.
        </p>
      </div>

      {/* Status */}
      <div className={card}>
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-[var(--color-text)]">Status</h3>
          <div className="flex gap-2">
            <button className={btn} onClick={refresh} disabled={busy}>
              <RefreshCw className="h-3.5 w-3.5" /> Refresh
            </button>
            <button
              className={btn}
              onClick={() => runMut.mutate()}
              disabled={busy || !st.script.exists}
            >
              {runMut.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <HardDriveDownload className="h-3.5 w-3.5" />
              )}
              Backup now
            </button>
          </div>
        </div>
        <dl className="grid grid-cols-[10rem_1fr] gap-x-4 gap-y-1.5 text-sm">
          <dt className={muted}>Last run</dt>
          <dd className="flex items-center gap-1.5 text-[var(--color-text)]">
            {st.last_result ? (
              <>
                {st.last_result.ok ? (
                  <CheckCircle2 className="h-4 w-4 text-[var(--color-green)]" />
                ) : (
                  <XCircle className="h-4 w-4 text-[var(--color-red)]" />
                )}
                {st.last_result.at
                  ? `${st.last_result.at} (${formatRelativeTime(st.last_result.at)})`
                  : st.last_result.line}
              </>
            ) : (
              <span className={muted}>No run logged yet</span>
            )}
          </dd>
          <dt className={muted}>Schedule</dt>
          <dd className="text-[var(--color-text)]">{st.schedule ?? "Not scheduled"}</dd>
          <dt className={muted}>Repository</dt>
          <dd className="break-all text-[var(--color-text)]">
            {st.repo.remote ?? st.repo.path}
            {st.repo.last_commit && (
              <span className={muted}>
                {" "}
                · last commit <code>{st.repo.last_commit.hash}</code>{" "}
                {formatRelativeTime(st.repo.last_commit.date)}
              </span>
            )}
            {!!st.repo.unpushed && (
              <span className="text-[var(--color-yellow)]">
                {" "}
                · {st.repo.unpushed} commit(s) not pushed
              </span>
            )}
          </dd>
          <dt className={muted}>Script</dt>
          <dd className="break-all text-[var(--color-text)]">
            <code>{st.script.path}</code>
            {!st.script.exists && (
              <span className="text-[var(--color-red)]"> · missing</span>
            )}
          </dd>
          <dt className={muted}>Log</dt>
          <dd className="break-all">
            <code className="text-[var(--color-text)]">{st.log_path}</code>
          </dd>
        </dl>
        {runMut.isError && (
          <p className="mt-3 text-sm text-[var(--color-red)]">
            {(runMut.error as Error).message}
          </p>
        )}
        {lastRun && (
          <div className="mt-3">
            <p
              className={`text-sm ${lastRun.ok ? "text-[var(--color-green)]" : "text-[var(--color-red)]"}`}
            >
              {lastRun.ok ? "Backup done" : `Backup failed (code ${lastRun.code})`}
            </p>
            <pre className="mt-1 max-h-40 overflow-auto rounded bg-[var(--color-bg)] p-2 text-xs text-[var(--color-text)]">
              {lastRun.output.join("\n") || "(no output)"}
            </pre>
          </div>
        )}
      </div>

      {/* Restore */}
      <div className={card}>
        <h3 className="mb-1 text-sm font-semibold text-[var(--color-text)]">Restore</h3>
        <p className={`mb-3 flex items-start gap-1.5 text-sm ${muted}`}>
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-yellow)]" />
          Overwrites the current agent configuration. The current state is archived
          first (pre-restore-…). Stop running loops before restoring: they re-read
          their rules every tick.
        </p>
        {lastRestore && (
          <p className="mb-3 text-sm text-[var(--color-green)]">
            Restored from {lastRestore.source}. Previous state saved to{" "}
            <code>{lastRestore.safety_archive}</code>.
          </p>
        )}
        <ul className="divide-y divide-[var(--color-border)] text-sm">
          <RestoreRow
            label="Latest backup (repository)"
            detail={st.repo.last_commit ? formatRelativeTime(st.repo.last_commit.date) : ""}
            disabled={busy || !st.repo.exists}
            onRestore={() => setRestoreSource("latest")}
          />
          {[...daily, ...safety].map((a) => (
            <RestoreRow
              key={a.name}
              label={a.name}
              detail={`${a.kind === "safety" ? "pre-restore · " : ""}${formatBytes(a.size)} · ${formatRelativeTime(a.mtime)}`}
              disabled={busy}
              onRestore={() => setRestoreSource(a.name)}
            />
          ))}
        </ul>
      </div>

      {/* Log */}
      <div className={card}>
        <h3 className="mb-2 text-sm font-semibold text-[var(--color-text)]">
          Log (last 100 lines)
        </h3>
        <pre className="max-h-80 overflow-auto rounded bg-[var(--color-bg)] p-2 text-xs text-[var(--color-text)]">
          {log.data?.lines.length ? log.data.lines.join("\n") : "(empty)"}
        </pre>
      </div>

      <ConfirmDialog
        open={restoreSource !== null}
        title="Restore agent configuration?"
        confirmLabel="Restore"
        pendingLabel="Restoring..."
        isPending={restoreMut.isPending}
        isError={restoreMut.isError}
        errorText={(restoreMut.error as Error | null)?.message}
        onConfirm={() => restoreSource && restoreMut.mutate(restoreSource)}
        onClose={() => setRestoreSource(null)}
      >
        <p>
          Every agent's loops, routines, skills and memory will be overwritten with{" "}
          <strong>{restoreSource === "latest" ? "the latest backup" : restoreSource}</strong>.
          The current state is archived first, so this can be undone from the list.
        </p>
      </ConfirmDialog>
    </div>
  );
}

function RestoreRow({
  label,
  detail,
  disabled,
  onRestore,
}: {
  label: string;
  detail: string;
  disabled: boolean;
  onRestore: () => void;
}) {
  return (
    <li className="flex items-center justify-between gap-3 py-2">
      <div className="min-w-0">
        <div className="truncate text-[var(--color-text)]">{label}</div>
        {detail && <div className={`text-xs ${muted}`}>{detail}</div>}
      </div>
      <button className={btn} onClick={onRestore} disabled={disabled}>
        <RotateCcw className="h-3.5 w-3.5" /> Restore
      </button>
    </li>
  );
}
