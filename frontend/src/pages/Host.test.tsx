/** @vitest-environment jsdom */
/**
 * The Host page renders a snapshot, gates non-admins, and its Docker controls
 * always ask for confirmation before they call the API — a stop on
 * hummingbot-api or Gateway must never be one click.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { AdminApiError } from "@/lib/admin-api";
import type { HostSnapshot } from "@/lib/host-api";

const getSnapshot = vi.fn();
const dockerAction = vi.fn();
const getHistory = vi.fn();

vi.mock("@/lib/host-api", async (orig) => {
  const real = await orig<typeof import("@/lib/host-api")>();
  return {
    ...real,
    hostApi: {
      ...real.hostApi,
      getSnapshot: () => getSnapshot(),
      getHistory: (p: string) => getHistory(p),
      dockerAction: (n: string, a: string) => dockerAction(n, a),
      getLogs: vi.fn(async () => ({ name: "gateway", tail: 300, lines: [] })),
    },
  };
});

const { Host } = await import("./Host");

const SNAP: HostSnapshot = {
  ts: 1_700_000_000,
  status: "warning",
  alerts: [{ level: "warning", code: "reboot", message: "A reboot is required to finish installing updates" }],
  host: {
    hostname: "test-box",
    os: "Ubuntu 26.04 LTS",
    kernel: "7.0.0",
    arch: "x86_64",
    boot_time: 1_699_000_000,
    uptime_sec: 1_000_000,
    in_container: false,
    cpu_count: 4,
    cpu_count_physical: 4,
  },
  cpu: { percent: 25, per_cpu: [20, 30, 25, 25], load: [1, 1, 1], freq_mhz: 3100, iowait: 0.1, steal: 0, temperature_c: null },
  memory: {
    total: 8e9,
    used: 4e9,
    available: 4e9,
    cached: 1e9,
    percent: 50,
    swap_total: 4e9,
    swap_used: 2e9,
    swap_percent: 50,
  },
  disks: [
    { mount: "/", device: "/dev/sda1", fstype: "ext4", total: 7e10, used: 6.5e10, free: 5e9, percent: 92, inodes_percent: 7 },
  ],
  io: { net_rx_bps: 1000, net_tx_bps: 2000, disk_read_bps: 0, disk_write_bps: 0, net_rx_total: 1e9, net_tx_total: 1e9 },
  processes: { count: 200, top_cpu: [], top_mem: [], condor: null },
  reboot: { required: true, packages: ["libc6"] },
  updates: { pending: 0, security: 0, last_update: 1_700_000_000 },
  systemd: { failed_units: [] },
  docker: {
    available: true,
    error: null,
    containers: [
      {
        id: "abc",
        name: "gateway",
        image: "hummingbot/gateway",
        state: "running",
        status: "Up 2 hours",
        health: null,
        restart_count: 0,
        started_at: null,
        exit_code: 0,
        oom_killed: false,
        cpu_percent: 0.4,
        mem_used: 3e8,
        mem_limit: 8e9,
        restart_policy: "always",
      },
    ],
  },
};

let root: Root;
let host: HTMLDivElement;

function mount(url = "/host") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[url]}>
          <Host />
        </MemoryRouter>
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

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  getSnapshot.mockReset();
  dockerAction.mockReset();
  getHistory.mockReset();
  getHistory.mockResolvedValue({
    period: "1D", bucket_sec: 300, window_sec: 86400, start: 0, end: 0, first_ts: null, points: [],
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("renders the snapshot: hostname, alert, partition and container", async () => {
  getSnapshot.mockResolvedValue(SNAP);
  mount();
  await flush();
  const text = host.textContent ?? "";
  expect(text).toContain("test-box");
  expect(text).toContain("A reboot is required");
  expect(text).toContain("/dev/sda1");
  expect(text).toContain("gateway");
  expect(text).toContain("Attention");
});

it("tells a non-admin the page is admin-only", async () => {
  getSnapshot.mockRejectedValue(new AdminApiError(403, "Admin access required"));
  mount();
  await flush();
  expect(host.textContent).toContain("Admin access required");
});

it("asks for confirmation before stopping a container", async () => {
  getSnapshot.mockResolvedValue(SNAP);
  dockerAction.mockResolvedValue({ name: "gateway", action: "stop", ok: true });
  mount();
  await flush();

  const stop = host.querySelector<HTMLButtonElement>('button[aria-label="stop gateway"]');
  expect(stop).not.toBeNull();
  act(() => stop!.click());
  expect(dockerAction).not.toHaveBeenCalled();

  const confirm = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Confirm stop"));
  expect(confirm).toBeDefined();
  await act(async () => confirm!.click());
  await flush();
  expect(dockerAction).toHaveBeenCalledWith("gateway", "stop");
});

it("shows the maintenance timer's last decision and update history", async () => {
  getSnapshot.mockResolvedValue({
    ...SNAP,
    maintenance: {
      installed: true,
      policy: {
        reboot_window: "04:00 UTC",
        auto_sources: ["Ubuntu (security + updates)", "Tailscale"],
        manual_sources: ["Docker"],
        reboot_guard: "no running executor and no open position",
      },
      last_check: { ts: 1797825600, decision: "deferred", reason: "1 executor(s) running" },
      deferred_since: 1797825600,
      manual_updates: [{ package: "docker-ce", installed: "29.10.2", candidate: "29.11.0" }],
      recent_upgrades: [{ date: "2026-12-19 06:43", source: "auto", packages: ["curl", "perl"], count: 2 }],
    },
  });
  mount();
  await flush();
  const text = host.textContent ?? "";
  expect(text).toContain("Automatic updates");
  expect(text).toContain("reboot deferred");
  expect(text).toContain("1 executor(s) running");
  expect(text).toContain("docker-ce 29.10.2 → 29.11.0");
  expect(text).toContain("2 pkg · curl, perl");
});

it("says how to install the timer when it is absent", async () => {
  getSnapshot.mockResolvedValue({ ...SNAP, maintenance: { installed: false } });
  mount();
  await flush();
  expect(host.textContent).toContain("Maintenance timer not installed");
});

// ── Chart periods ──

const periodButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="Chart period"]');

it("charts the last 24h of recorded history by default, with Portfolio's period menu", async () => {
  getSnapshot.mockResolvedValue(SNAP);
  mount();
  await flush();
  expect(getHistory).toHaveBeenCalledWith("1D");
  expect(periodButton()?.textContent).toContain("24h");
  act(() => periodButton()!.click());
  const options = [...host.querySelectorAll('[role="option"]')].map((o) => o.textContent);
  expect(options).toEqual(["Live", "12h", "24h", "7D", "30D"]);
  expect(host.textContent).toContain("No history yet");
});

it("puts each multi-curve chart's legend in its card header", async () => {
  getSnapshot.mockResolvedValue(SNAP);
  mount();
  await flush();
  const legends = [...host.querySelectorAll('ul[aria-label="Legend"]')].map((l) => l.textContent);
  expect(legends).toHaveLength(3);
  expect(legends.slice(1)).toEqual(["InOut", "ReadWrite"]);
  expect(legends[0]).toContain("RAM");
  expect(legends[0]).toContain("Swap");
});

it("reads the period from the URL, and Live does not ask the server for history", async () => {
  getSnapshot.mockResolvedValue(SNAP);
  mount("/host?period=LIVE");
  await flush();
  expect(getHistory).not.toHaveBeenCalled();
  expect(host.textContent).toContain("live, last 10 minutes");
});

it("asks for the period picked in the menu", async () => {
  getSnapshot.mockResolvedValue(SNAP);
  mount();
  await flush();
  act(() => periodButton()!.click());
  const week = [...host.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((o) => o.textContent === "7D")!;
  act(() => week.click());
  await flush();
  expect(getHistory).toHaveBeenCalledWith("1W");
});

it("ignores an unknown period in the URL", async () => {
  getSnapshot.mockResolvedValue(SNAP);
  mount("/host?period=ALL");
  await flush();
  expect(getHistory).toHaveBeenCalledWith("1D");
});
