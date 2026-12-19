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
  /** "daily" = written by the backup script; "safety" = taken before a restore. */
  kind: "daily" | "safety";
  size: number;
  /** Unix seconds. */
  mtime: number;
}

export interface BackupStatus {
  script: { path: string; exists: boolean };
  repo: {
    path: string;
    exists: boolean;
    remote?: string | null;
    last_commit?: { hash: string; date: string; subject: string };
    unpushed?: number | null;
  };
  archives_dir: string;
  archives: BackupArchive[];
  agents_dir: string;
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
}

export const BACKUP_STATUS_KEY = ["backup", "status"] as const;
export const BACKUP_LOG_KEY = ["backup", "log"] as const;

export const backupApi = {
  getStatus: () => adminFetch<BackupStatus>("/api/v1/backup"),
  getLog: (tail = 100) =>
    adminFetch<{ path: string; lines: string[] }>(`/api/v1/backup/log?tail=${tail}`),
  run: () => adminFetch<BackupRunResult>("/api/v1/backup/run", { method: "POST" }),
  restore: (source: string) =>
    adminFetch<BackupRestoreResult>("/api/v1/backup/restore", {
      method: "POST",
      body: JSON.stringify({ source }),
    }),
};
