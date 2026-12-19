/** @vitest-environment jsdom */
/**
 * The Backup tab shows the engine's status, runs a backup on one click, and
 * never restores without a confirmation.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { BackupStatus } from "@/lib/backup-api";

const getStatus = vi.fn();
const run = vi.fn();
const restore = vi.fn();

vi.mock("@/lib/backup-api", async (orig) => {
  const real = await orig<typeof import("@/lib/backup-api")>();
  return {
    ...real,
    backupApi: {
      getStatus: () => getStatus(),
      getLog: vi.fn(async () => ({ path: "/b/backup.log", lines: ["condor-backup: ok 2026-12-19T03:15:00Z"] })),
      run: () => run(),
      restore: (s: string) => restore(s),
    },
  };
});

const { BackupSettings } = await import("./BackupSettings");

const STATUS: BackupStatus = {
  script: { path: "/h/bin/condor-backup.sh", exists: true },
  repo: {
    path: "/h/condor-config",
    exists: true,
    remote: "https://github.com/u/condor-config.git",
    last_commit: { hash: "16d96b3", date: "2026-12-19T16:37:14Z", subject: "backup" },
    unpushed: 0,
  },
  archives_dir: "/h/backups/condor",
  archives: [{ name: "condor-config-20261219.tar.gz", kind: "daily", size: 225855, mtime: 1_797_000_000 }],
  agents_dir: "/h/condor/.condor/agents",
  log_path: "/h/backups/condor/backup.log",
  last_result: { ok: true, line: "condor-backup: ok 2026-12-19T03:15:00Z", at: "2026-12-19T03:15:00Z" },
  schedule: "daily at 03:15 (server time)",
  running: false,
};

let root: Root;
let host: HTMLDivElement;

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => {
    root.render(
      <QueryClientProvider client={qc}>
        <BackupSettings />
      </QueryClientProvider>,
    );
  });
}

async function flush() {
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
  }
}

const button = (label: string, nth = 0) =>
  [...host.querySelectorAll("button")].filter((b) => b.textContent?.includes(label))[nth];

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  getStatus.mockReset().mockResolvedValue(STATUS);
  run.mockReset();
  restore.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("renders status, schedule, archive and log", async () => {
  mount();
  await flush();
  const text = host.textContent ?? "";
  expect(text).toContain("daily at 03:15 (server time)");
  expect(text).toContain("16d96b3");
  expect(text).toContain("condor-config-20261219.tar.gz");
  expect(text).toContain("condor-backup: ok");
});

it("runs a backup and shows its output", async () => {
  run.mockResolvedValue({ ok: true, code: 0, output: ["condor-backup: ok now"] });
  mount();
  await flush();
  await act(async () => button("Backup now")!.click());
  await flush();
  expect(run).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("Backup done");
});

it("asks for confirmation before restoring", async () => {
  restore.mockResolvedValue({ ok: true, source: "condor-config-20261219.tar.gz", safety_archive: "pre-restore-20261219-170000.tar.gz" });
  mount();
  await flush();
  // second Restore button = the dated archive (first is "latest")
  act(() => button("Restore", 1)!.click());
  expect(restore).not.toHaveBeenCalled();
  const confirm = [...host.querySelectorAll("button")].find((b) => b.textContent === "Restore" && b.className.includes("color-red"));
  expect(confirm).toBeDefined();
  await act(async () => confirm!.click());
  await flush();
  expect(restore).toHaveBeenCalledWith("condor-config-20261219.tar.gz");
  expect(host.textContent).toContain("pre-restore-20261219-170000.tar.gz");
});
