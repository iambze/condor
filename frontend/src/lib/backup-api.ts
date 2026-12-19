/**
 * The admin-only Backup surface (`/api/v1/backup/*`).
 *
 * Mirrors `lib/host-api.ts` and reuses the admin fetch wrapper: these routes
 * answer 403 to every non-admin seat. `routes/backup.py` re-reads the role on
 * every request. The types mirror `condor/backup.py` — the engine is the model.
 */

import { adminFetch } from "./admin-api";

export interface BackupArchive {
  name: string;
  /** "daily" = written by a backup; "safety" = taken before a restore. */
  kind: "daily" | "safety";
  size: number;
  /** Unix seconds. */
  mtime: number;
}

/** plain = copied to git as-is; encrypted = age-encrypted before git; archive = local archive only. */
export type BackupKind = "plain" | "encrypted" | "archive";

export interface BackupComponent {
  key: string;
  label: string;
  description: string;
  kind: BackupKind;
  default: boolean;
  enabled: boolean;
  restorable: boolean;
  restore_note: string | null;
  /** Bytes on disk now; null when unknown (database dump). */
  size: number | null;
  /** ISO time of the last backup that wrote it to the repository. */
  last_backup: string | null;
}

export interface BackupSettings {
  remote: string | null;
  branch: string;
  components: Record<string, boolean>;
}

export interface BackupStatus {
  repo: {
    path: string;
    exists: boolean;
    branch: string;
    remote?: string | null;
    last_commit?: { hash: string; date: string; subject: string };
    unpushed?: number | null;
  };
  settings: BackupSettings;
  components: BackupComponent[];
  key: { path: string; exists: boolean; recipient?: string | null; invalid?: boolean };
  tools: { age: boolean; gh: boolean };
  archives_dir: string;
  archives: BackupArchive[];
  log_path: string;
  last_result: { ok: boolean; line: string; at: string | null } | null;
  schedule: string | null;
  running: boolean;
}

export interface BackupRunResult {
  ok: boolean;
  code: number;
  output: string[];
}

export interface BackupRestoreResult {
  ok: boolean;
  source: string;
  safety_archive: string;
  restored: string[];
  skipped: Record<string, string>;
  errors: Record<string, string>;
  notes: string[];
}

export interface BackupDestinationResult {
  ok: boolean;
  slug: string;
  url: string;
  branch: string;
  branch_exists: boolean;
}

export const BACKUP_STATUS_KEY = ["backup", "status"] as const;
export const BACKUP_LOG_KEY = ["backup", "log"] as const;

const json = (method: string, body: unknown) => ({
  method,
  body: JSON.stringify(body),
});

export const backupApi = {
  getStatus: () => adminFetch<BackupStatus>("/api/v1/backup"),
  getLog: (tail = 100) =>
    adminFetch<{ path: string; lines: string[] }>(`/api/v1/backup/log?tail=${tail}`),
  run: () => adminFetch<BackupRunResult>("/api/v1/backup/run", { method: "POST" }),
  restore: (source: string, components?: string[]) =>
    adminFetch<BackupRestoreResult>(
      "/api/v1/backup/restore",
      json("POST", { source, components }),
    ),
  setComponents: (components: Record<string, boolean>) =>
    adminFetch<BackupSettings>("/api/v1/backup/components", json("PUT", { components })),
  checkDestination: (remote: string, branch: string) =>
    adminFetch<BackupDestinationResult>(
      "/api/v1/backup/destination/check",
      json("POST", { remote, branch }),
    ),
  setDestination: (remote: string, branch: string) =>
    adminFetch<BackupDestinationResult>(
      "/api/v1/backup/destination",
      json("PUT", { remote, branch }),
    ),
  getKey: () => adminFetch<{ key: string; path: string }>("/api/v1/backup/key"),
  importKey: (key: string, replace = false) =>
    adminFetch<{ recipient: string; changed: boolean }>(
      "/api/v1/backup/key",
      json("POST", { key, replace }),
    ),
};
