import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  HardDriveDownload,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  RotateCcw,
  Save,
  XCircle,
} from "lucide-react";
import { useState } from "react";

import { ConfirmDialog } from "@/components/agent/ConfirmDialog";
import {
  BACKUP_LOG_KEY,
  BACKUP_STATUS_KEY,
  type BackupComponent,
  type BackupDestinationResult,
  type BackupRestoreResult,
  type BackupRunResult,
  type BackupStatus,
  backupApi,
} from "@/lib/backup-api";
import { formatRelativeTime } from "@/lib/formatters";
import { formatBytes } from "@/lib/host-api";
import { formatServerStamp } from "@/lib/time";

/**
 * Configuration backups, for the admin.
 *
 * A view over `condor/backup.py`, the engine the Telegram `/start` → Backup card
 * and the cron job also use. The admin picks the components, the destination
 * repository (private GitHub only, checked server-side) and holds the age key
 * that decrypts the secret components. A restore archives the current state
 * first, then copies over it.
 */

const card =
  "rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4";
const muted = "text-[var(--color-text-muted)]";
const btn =
  "inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm text-[var(--color-text)] transition-colors hover:bg-[var(--color-surface-hover)] disabled:opacity-40";
const input =
  "w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1.5 text-sm text-[var(--color-text)]";
const h3 = "text-sm font-semibold text-[var(--color-text)]";

const errText = (e: unknown) => (e as Error | null)?.message ?? "";

export function BackupSettings() {
  const qc = useQueryClient();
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
          {errText(status.error) || "Backup status unavailable"}
        </p>
      </div>
    );
  }
  const st = status.data;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-[var(--color-text)]">Backup</h2>
        <p className={`text-sm ${muted}`}>
          Condor and Hummingbot API configuration, pushed to a private GitHub
          repository and kept in a dated local archive. Anything holding secrets is
          encrypted with your backup key before it leaves this server.
        </p>
      </div>
      <StatusCard st={st} onChange={refresh} />
      <ComponentsCard st={st} onChange={refresh} />
      <DestinationCard st={st} onChange={refresh} />
      <KeyCard st={st} onChange={refresh} />
      <RestoreCard st={st} onChange={refresh} />
      <div className={card}>
        <h3 className={`mb-2 ${h3}`}>Log (last 100 lines)</h3>
        <pre className="max-h-80 overflow-auto rounded bg-[var(--color-bg)] p-2 text-xs text-[var(--color-text)]">
          {log.data?.lines.length ? log.data.lines.join("\n") : "(empty)"}
        </pre>
      </div>
    </div>
  );
}

interface CardProps {
  st: BackupStatus;
  onChange: () => void;
}

function StatusCard({ st, onChange }: CardProps) {
  const [lastRun, setLastRun] = useState<BackupRunResult | null>(null);
  const runMut = useMutation({
    mutationFn: backupApi.run,
    onSuccess: (r) => {
      setLastRun(r);
      onChange();
    },
  });
  const enabled = st.components.filter((c) => c.enabled);
  return (
    <div className={card}>
      <div className="mb-3 flex items-center justify-between">
        <h3 className={h3}>Status</h3>
        <div className="flex gap-2">
          <button className={btn} onClick={onChange} disabled={runMut.isPending}>
            <RefreshCw className="h-3.5 w-3.5" /> Refresh
          </button>
          <button
            className={btn}
            onClick={() => runMut.mutate()}
            disabled={st.running || runMut.isPending || enabled.length === 0}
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
                ? `${formatServerStamp(st.last_result.at)} (${formatRelativeTime(st.last_result.at)})`
                : st.last_result.line}
            </>
          ) : (
            <span className={muted}>No run logged yet</span>
          )}
        </dd>
        <dt className={muted}>Schedule</dt>
        <dd className="text-[var(--color-text)]">{st.schedule ?? "Not scheduled"}</dd>
        <dt className={muted}>Components</dt>
        <dd className="text-[var(--color-text)]">
          {enabled.length}/{st.components.length} selected
        </dd>
        <dt className={muted}>Repository</dt>
        <dd className="break-all text-[var(--color-text)]">
          {st.repo.remote ?? `${st.repo.path} (no remote)`}
          <span className={muted}> · {st.repo.branch}</span>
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
        <dt className={muted}>Local archives</dt>
        <dd className="break-all">
          <code className="text-[var(--color-text)]">{st.archives_dir}</code>
        </dd>
      </dl>
      {!st.tools.age && (
        <p className="mt-3 text-sm text-[var(--color-red)]">
          age is not installed on the server: encrypted components will fail.
        </p>
      )}
      {runMut.isError && (
        <p className="mt-3 text-sm text-[var(--color-red)]">{errText(runMut.error)}</p>
      )}
      {lastRun && (
        <div className="mt-3">
          <p
            className={`text-sm ${lastRun.ok ? "text-[var(--color-green)]" : "text-[var(--color-red)]"}`}
          >
            {lastRun.ok ? "Backup done" : "Backup failed"}
          </p>
          <pre className="mt-1 max-h-48 overflow-auto rounded bg-[var(--color-bg)] p-2 text-xs text-[var(--color-text)]">
            {lastRun.output.join("\n") || "(no output)"}
          </pre>
        </div>
      )}
    </div>
  );
}

function KindBadge({ kind }: { kind: BackupComponent["kind"] }) {
  const label =
    kind === "encrypted" ? "encrypted" : kind === "archive" ? "local archive only" : "git";
  const color =
    kind === "encrypted"
      ? "text-[var(--color-green)]"
      : kind === "archive"
        ? "text-[var(--color-yellow)]"
        : muted;
  return (
    <span className={`inline-flex items-center gap-1 text-xs ${color}`}>
      {kind === "encrypted" && <Lock className="h-3 w-3" />}
      {label}
    </span>
  );
}

function ComponentsCard({ st, onChange }: CardProps) {
  const saved = st.settings.components;
  // null = no unsaved edit: show what the server has.
  const [draft, setSel] = useState<Record<string, boolean> | null>(null);
  const sel = draft ?? saved;
  const dirty = st.components.some((c) => !!sel[c.key] !== !!saved[c.key]);
  const allOn = st.components.every((c) => sel[c.key]);
  const noneOn = st.components.every((c) => !sel[c.key]);
  const mut = useMutation({
    mutationFn: () => backupApi.setComponents(sel),
    onSuccess: () => {
      setSel(null);
      onChange();
    },
  });
  return (
    <div className={card}>
      <div className="mb-3 flex items-center justify-between">
        <h3 className={h3}>What to back up</h3>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-1.5 text-sm text-[var(--color-text)]">
            <input
              type="checkbox"
              aria-label="Select all components"
              checked={allOn}
              onChange={() =>
                setSel(Object.fromEntries(st.components.map((c) => [c.key, !allOn])))
              }
            />
            All
          </label>
          <button
            className={btn}
            onClick={() => mut.mutate()}
            disabled={!dirty || noneOn || mut.isPending}
          >
            {mut.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            Save
          </button>
        </div>
      </div>
      <ul className="divide-y divide-[var(--color-border)] text-sm">
        {st.components.map((c) => (
          <li key={c.key} className="flex items-start gap-3 py-2">
            <input
              type="checkbox"
              className="mt-1"
              aria-label={c.label}
              checked={!!sel[c.key]}
              onChange={(e) => setSel({ ...sel, [c.key]: e.target.checked })}
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-3 text-[var(--color-text)]">
                {c.label}
                <KindBadge kind={c.kind} />
                {c.size !== null && (
                  <span className={`text-xs ${muted}`}>{formatBytes(c.size)}</span>
                )}
                {c.last_backup && (
                  <span className={`text-xs ${muted}`}>
                    backed up {formatRelativeTime(c.last_backup)}
                  </span>
                )}
              </div>
              <div className={`text-xs ${muted}`}>{c.description}</div>
            </div>
          </li>
        ))}
      </ul>
      {noneOn && (
        <p className="mt-2 text-sm text-[var(--color-yellow)]">
          Select at least one component.
        </p>
      )}
      {mut.isError && (
        <p className="mt-2 text-sm text-[var(--color-red)]">{errText(mut.error)}</p>
      )}
    </div>
  );
}

function DestinationCard({ st, onChange }: CardProps) {
  const [remote, setRemote] = useState(st.settings.remote ?? st.repo.remote ?? "");
  const [branch, setBranch] = useState(st.settings.branch);
  const [checked, setChecked] = useState<BackupDestinationResult | null>(null);
  const check = useMutation({
    mutationFn: () => backupApi.checkDestination(remote, branch),
    onSuccess: setChecked,
    onError: () => setChecked(null),
  });
  const save = useMutation({
    mutationFn: () => backupApi.setDestination(remote, branch),
    onSuccess: (r) => {
      setChecked(r);
      onChange();
    },
  });
  const current = st.repo.remote ?? null;
  const unchanged = remote === current && branch === st.repo.branch;
  const err = check.error ?? save.error;
  return (
    <div className={card}>
      <h3 className={`mb-1 ${h3}`}>Destination</h3>
      <p className={`mb-3 text-sm ${muted}`}>
        A <strong>private</strong> GitHub repository that is not a fork. The server
        checks it with <code>gh</code> before using it. Create the repository first.
      </p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_10rem]">
        <input
          className={input}
          aria-label="Repository URL"
          placeholder="https://github.com/OWNER/NAME"
          value={remote}
          onChange={(e) => {
            setRemote(e.target.value);
            setChecked(null);
          }}
        />
        <input
          className={input}
          aria-label="Branch"
          placeholder="main"
          value={branch}
          onChange={(e) => {
            setBranch(e.target.value);
            setChecked(null);
          }}
        />
      </div>
      <div className="mt-3 flex gap-2">
        <button
          className={btn}
          onClick={() => check.mutate()}
          disabled={!remote || check.isPending || save.isPending}
        >
          {check.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          Test
        </button>
        <button
          className={btn}
          onClick={() => save.mutate()}
          disabled={!remote || unchanged || save.isPending || st.running}
        >
          {save.isPending ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          Save
        </button>
      </div>
      {checked && !err && (
        <p className="mt-2 text-sm text-[var(--color-green)]">
          {checked.slug} is private and reachable
          {checked.branch_exists
            ? ` (branch ${checked.branch} exists: the next push must fast-forward it)`
            : ` (branch ${checked.branch} will be created)`}
          .{save.isSuccess && " Saved."}
        </p>
      )}
      {err && <p className="mt-2 text-sm text-[var(--color-red)]">{errText(err)}</p>}
    </div>
  );
}

function KeyCard({ st, onChange }: CardProps) {
  const [shown, setShown] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [importText, setImportText] = useState("");
  const [replace, setReplace] = useState(false);
  const reveal = useMutation({ mutationFn: backupApi.getKey, onSuccess: (r) => setShown(r.key) });
  const imp = useMutation({
    mutationFn: () => backupApi.importKey(importText, replace),
    onSuccess: () => {
      setImportText("");
      setReplace(false);
      onChange();
    },
  });
  const needsReplace = errText(imp.error).includes("different key");
  return (
    <div className={card}>
      <h3 className={`mb-1 flex items-center gap-1.5 ${h3}`}>
        <KeyRound className="h-4 w-4" /> Encryption key
      </h3>
      <p className={`mb-3 flex items-start gap-1.5 text-sm ${muted}`}>
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-yellow)]" />
        Keep a copy of the private key outside this server (a password manager).
        Without it, the encrypted components cannot be restored, and if the server is
        lost, nothing else can decrypt them.
      </p>
      {st.key.exists ? (
        <dl className="grid grid-cols-[10rem_1fr] gap-x-4 gap-y-1.5 text-sm">
          <dt className={muted}>Public key</dt>
          <dd className="break-all text-[var(--color-text)]">
            <code>{st.key.recipient ?? "invalid key file"}</code>
          </dd>
          <dt className={muted}>Key file</dt>
          <dd className="break-all text-[var(--color-text)]">
            <code>{st.key.path}</code>
          </dd>
        </dl>
      ) : (
        <p className="text-sm text-[var(--color-text)]">
          No key yet: the first backup creates one. To restore on a new server, import
          your saved key below first.
        </p>
      )}
      {st.key.exists && (
        <div className="mt-3">
          <div className="flex gap-2">
            <button
              className={btn}
              onClick={() => (shown ? setShown(null) : reveal.mutate())}
              disabled={reveal.isPending}
            >
              {shown ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              {shown ? "Hide private key" : "Show private key"}
            </button>
            {shown && (
              <button
                className={btn}
                onClick={() => {
                  void navigator.clipboard?.writeText(shown);
                  setCopied(true);
                }}
              >
                <Copy className="h-3.5 w-3.5" /> {copied ? "Copied" : "Copy"}
              </button>
            )}
          </div>
          {shown && (
            <pre className="mt-2 overflow-auto rounded bg-[var(--color-bg)] p-2 text-xs text-[var(--color-text)]">
              {shown}
            </pre>
          )}
          {reveal.isError && (
            <p className="mt-2 text-sm text-[var(--color-red)]">{errText(reveal.error)}</p>
          )}
        </div>
      )}
      <details className="mt-3 text-sm">
        <summary className={`cursor-pointer ${muted}`}>Import a key</summary>
        <textarea
          className={`${input} mt-2 h-20 font-mono text-xs`}
          aria-label="Private key to import"
          placeholder="AGE-SECRET-KEY-1…"
          value={importText}
          onChange={(e) => setImportText(e.target.value)}
        />
        {needsReplace && (
          <label className="mt-2 flex items-center gap-1.5 text-[var(--color-yellow)]">
            <input
              type="checkbox"
              checked={replace}
              onChange={(e) => setReplace(e.target.checked)}
            />
            Replace the installed key (it is kept as a .bak file)
          </label>
        )}
        <button
          className={`${btn} mt-2`}
          onClick={() => imp.mutate()}
          disabled={!importText.trim() || imp.isPending}
        >
          Import
        </button>
        {imp.isSuccess && (
          <p className="mt-2 text-[var(--color-green)]">
            {imp.data.changed ? "Key imported." : "This key is already installed."}
          </p>
        )}
        {imp.isError && (
          <p className="mt-2 text-[var(--color-red)]">{errText(imp.error)}</p>
        )}
      </details>
    </div>
  );
}

function RestoreCard({ st, onChange }: CardProps) {
  const [source, setSource] = useState<string | null>(null);
  const restorable = st.components.filter((c) => c.restorable);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [last, setLast] = useState<BackupRestoreResult | null>(null);
  const mut = useMutation({
    mutationFn: () =>
      backupApi.restore(
        source as string,
        restorable.filter((c) => picked[c.key]).map((c) => c.key),
      ),
    onSuccess: (r) => {
      setLast(r);
      setSource(null);
      onChange();
    },
  });
  const open = (s: string) => {
    setPicked(Object.fromEntries(restorable.map((c) => [c.key, c.enabled])));
    mut.reset();
    setSource(s);
  };
  const daily = st.archives.filter((a) => a.kind === "daily");
  const safety = st.archives.filter((a) => a.kind === "safety");
  const label = (k: string) => st.components.find((c) => c.key === k)?.label ?? k;
  const anyPicked = restorable.some((c) => picked[c.key]);
  const notRestorable = st.components.filter((c) => !c.restorable);

  return (
    <div className={card}>
      <h3 className={`mb-1 ${h3}`}>Restore</h3>
      <p className={`mb-3 flex items-start gap-1.5 text-sm ${muted}`}>
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-yellow)]" />
        Overwrites the chosen components. What they hold now is archived first
        (pre-restore-…), so a restore can be undone from this list.
      </p>
      {last && (
        <div className="mb-3 text-sm">
          <p className={last.ok ? "text-[var(--color-green)]" : "text-[var(--color-yellow)]"}>
            Restored {last.restored.map(label).join(", ") || "nothing"} from {last.source}.
            Previous state saved to <code>{last.safety_archive}</code>.
          </p>
          {Object.entries(last.errors).map(([k, v]) => (
            <p key={k} className="text-[var(--color-red)]">
              {label(k)}: {v}
            </p>
          ))}
          {Object.entries(last.skipped).map(([k, v]) => (
            <p key={k} className={muted}>
              Skipped {label(k)}: {v}
            </p>
          ))}
          {last.notes.map((n) => (
            <p key={n} className="text-[var(--color-yellow)]">
              {n}
            </p>
          ))}
        </div>
      )}
      <ul className="divide-y divide-[var(--color-border)] text-sm">
        <RestoreRow
          label="Latest backup (repository)"
          detail={st.repo.last_commit ? formatRelativeTime(st.repo.last_commit.date) : ""}
          disabled={st.running || !st.repo.exists}
          onRestore={() => open("latest")}
        />
        {[...daily, ...safety].map((a) => (
          <RestoreRow
            key={a.name}
            label={a.name}
            detail={`${a.kind === "safety" ? "pre-restore · " : ""}${formatBytes(a.size)} · ${formatRelativeTime(a.mtime)}`}
            disabled={st.running}
            onRestore={() => open(a.name)}
          />
        ))}
      </ul>
      {notRestorable.map((c) => (
        <p key={c.key} className={`mt-2 text-xs ${muted}`}>
          {c.label}: {c.restore_note}
        </p>
      ))}

      <ConfirmDialog
        open={source !== null}
        title="Restore from backup?"
        confirmLabel="Restore"
        pendingLabel="Restoring..."
        isPending={mut.isPending}
        isError={mut.isError}
        errorText={errText(mut.error)}
        onConfirm={() => anyPicked && mut.mutate()}
        onClose={() => setSource(null)}
      >
        <p className="mb-2">
          Restore from{" "}
          <strong>{source === "latest" ? "the latest backup" : source}</strong>. The
          current state of the chosen components is archived first.
        </p>
        <ul className="space-y-1">
          {restorable.map((c) => (
            <li key={c.key}>
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-1"
                  aria-label={`Restore ${c.label}`}
                  checked={!!picked[c.key]}
                  onChange={(e) => setPicked({ ...picked, [c.key]: e.target.checked })}
                />
                <span>
                  {c.label} <KindBadge kind={c.kind} />
                  {c.restore_note && (
                    <span className={`block text-xs ${muted}`}>{c.restore_note}</span>
                  )}
                </span>
              </label>
            </li>
          ))}
        </ul>
        {!anyPicked && (
          <p className="mt-2 text-[var(--color-yellow)]">Choose at least one component.</p>
        )}
        <p className={`mt-2 text-xs ${muted}`}>
          Components this backup does not hold are skipped.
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
