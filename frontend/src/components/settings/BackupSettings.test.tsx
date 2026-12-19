/** @vitest-environment jsdom */
/**
 * The Backup tab shows the engine's status, saves the component selection and
 * the destination, reveals the key only on demand, and never restores without
 * a confirmation listing the components.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { BackupComponent, BackupStatus } from "@/lib/backup-api";

const getStatus = vi.fn();
const run = vi.fn();
const restore = vi.fn();
const setComponents = vi.fn();
const setDestination = vi.fn();
const getKey = vi.fn();

vi.mock("@/lib/backup-api", async (orig) => {
  const real = await orig<typeof import("@/lib/backup-api")>();
  return {
    ...real,
    backupApi: {
      getStatus: () => getStatus(),
      getLog: vi.fn(async () => ({
        path: "/b/backup.log",
        lines: ["condor-backup: ok 2026-12-19T03:15:00Z"],
      })),
      run: () => run(),
      restore: (s: string, c?: string[]) => restore(s, c),
      setComponents: (c: Record<string, boolean>) => setComponents(c),
      checkDestination: vi.fn(),
      setDestination: (r: string, b: string) => setDestination(r, b),
      getKey: () => getKey(),
      importKey: vi.fn(),
    },
  };
});

const { BackupSettings } = await import("./BackupSettings");

const comp = (
  key: string,
  label: string,
  kind: BackupComponent["kind"],
  enabled: boolean,
  restorable = true,
): BackupComponent => ({
  key,
  label,
  description: `${label} description`,
  kind,
  default: enabled,
  enabled,
  restorable,
  restore_note: restorable ? null : "Restored by hand",
  size: 1024,
  last_backup: null,
});

const STATUS: BackupStatus = {
  repo: {
    path: "/h/condor-config",
    exists: true,
    branch: "main",
    remote: "https://github.com/u/condor-config.git",
    last_commit: { hash: "16d96b3", date: "2026-12-19T16:37:14Z", subject: "backup" },
    unpushed: 0,
  },
  settings: {
    remote: "https://github.com/u/condor-config.git",
    branch: "main",
    components: { agents: true, condor_secrets: true, hummingbot_db: true, conversations: false },
  },
  components: [
    comp("agents", "Agents", "plain", true),
    comp("condor_secrets", "Condor config & secrets", "encrypted", true),
    comp("hummingbot_db", "Hummingbot database", "encrypted", true, false),
    comp("conversations", "Conversations", "encrypted", false),
  ],
  key: { path: "/h/.config/condor/backup-age.key", exists: true, recipient: "age1pub" },
  tools: { age: true, gh: true },
  archives_dir: "/h/backups/condor",
  archives: [
    { name: "condor-config-20261219.tar.gz", kind: "daily", size: 225855, mtime: 1_797_000_000 },
  ],
  log_path: "/h/backups/condor/backup.log",
  last_result: {
    ok: true,
    line: "condor-backup: ok 2026-12-19T03:15:00Z",
    at: "2026-12-19T03:15:00Z",
  },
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

const buttons = (label: string) =>
  [...host.querySelectorAll("button")].filter((b) => b.textContent?.includes(label));
const checkbox = (label: string) =>
  host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  getStatus.mockReset().mockResolvedValue(STATUS);
  run.mockReset();
  restore.mockReset();
  setComponents.mockReset().mockResolvedValue(STATUS.settings);
  setDestination.mockReset();
  getKey.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("renders status, components, key and log", async () => {
  mount();
  await flush();
  const text = host.textContent ?? "";
  expect(text).toContain("daily at 03:15 (server time)");
  expect(text).toContain("16d96b3");
  expect(text).toContain("3/4 selected");
  expect(text).toContain("Condor config & secrets");
  expect(text).toContain("age1pub");
  expect(text).toContain("condor-config-20261219.tar.gz");
  expect(text).toContain("condor-backup: ok");
  expect(text).not.toContain("AGE-SECRET-KEY");
});

it("runs a backup and shows its output", async () => {
  run.mockResolvedValue({ ok: true, code: 0, output: ["agents: copied"] });
  mount();
  await flush();
  await act(async () => buttons("Backup now")[0].click());
  await flush();
  expect(run).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("Backup done");
  expect(host.textContent).toContain("agents: copied");
});

it("saves the component selection", async () => {
  mount();
  await flush();
  const save = buttons("Save")[0];
  expect(save.disabled).toBe(true);
  act(() => checkbox("Conversations").click());
  expect(save.disabled).toBe(false);
  await act(async () => save.click());
  await flush();
  expect(setComponents).toHaveBeenCalledWith({
    agents: true,
    condor_secrets: true,
    hummingbot_db: true,
    conversations: true,
  });
});

it("reveals the private key only on demand", async () => {
  getKey.mockResolvedValue({ key: "AGE-SECRET-KEY-1ABC", path: "/k" });
  mount();
  await flush();
  expect(getKey).not.toHaveBeenCalled();
  await act(async () => buttons("Show private key")[0].click());
  await flush();
  expect(host.textContent).toContain("AGE-SECRET-KEY-1ABC");
});

it("asks for confirmation and sends the chosen components when restoring", async () => {
  restore.mockResolvedValue({
    ok: true,
    source: "condor-config-20261219.tar.gz",
    safety_archive: "pre-restore-20261219-170000.tar.gz",
    restored: ["agents"],
    skipped: {},
    errors: {},
    notes: ["Restart Condor afterwards so it re-reads them."],
  });
  mount();
  await flush();
  // second Restore button = the dated archive (first is "latest")
  act(() => buttons("Restore")[1].click());
  expect(restore).not.toHaveBeenCalled();
  // the database is not restorable from here, so it is not offered
  expect(host.querySelector('input[aria-label="Restore Hummingbot database"]')).toBeNull();
  act(() => checkbox("Restore Condor config & secrets").click());
  const confirm = [...host.querySelectorAll("button")].find(
    (b) => b.textContent === "Restore" && b.className.includes("color-red"),
  );
  expect(confirm).toBeDefined();
  await act(async () => confirm!.click());
  await flush();
  expect(restore).toHaveBeenCalledWith("condor-config-20261219.tar.gz", ["agents"]);
  expect(host.textContent).toContain("pre-restore-20261219-170000.tar.gz");
  expect(host.textContent).toContain("Restart Condor");
});
