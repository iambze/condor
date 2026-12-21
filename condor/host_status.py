"""Health of the machine Condor runs on: CPU, memory, disks, Docker, system.

The engine behind the dashboard's Host page (``condor/web/routes/host.py``).
It holds no web concern — every public function returns plain dicts — so a
routine or a Telegram view can read the same answer the page shows.

Everything here is a *read* of the host, except :func:`docker_action`, which
starts, stops or restarts one container. Commands are always spawned with an
argument list, never a shell, and a container name is only accepted when it
matches a container ``docker ps -a`` reports, so no caller-supplied string
ever reaches a command line unchecked.

Rates (CPU %, network and disk throughput, per-process CPU) need two samples.
The module keeps the previous counters between calls, so the first snapshot
after a start reports zero rates and every later one reports the rate since
the previous call. The page polls every few seconds, which is what makes the
numbers "live".

Slow sources are cached: Docker (``docker stats`` takes ~2 s) for a few
seconds, apt and systemd for minutes. A snapshot never waits on a cold cache
for longer than its own timeouts.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import platform
import shutil
import socket
import time
from pathlib import Path
from typing import Any

import psutil

log = logging.getLogger(__name__)

# Thresholds shared by the alerts and the page's colouring.
WARN_PCT = 80.0
CRIT_PCT = 90.0

# Filesystems that are not storage the user can run out of.
_PSEUDO_FS = {
    "tmpfs",
    "devtmpfs",
    "overlay",
    "squashfs",
    "proc",
    "sysfs",
    "cgroup",
    "cgroup2",
    "efivarfs",
    "autofs",
    "nsfs",
    "fuse.snapfuse",
}

_DOCKER_TTL = 10.0
_APT_TTL = 600.0
_SYSTEMD_TTL = 60.0
_CMD_TIMEOUT = 10.0
# Written by deploy/host-maintenance (root, 04:00 UTC timer); read-only here.
MAINTENANCE_STATE = Path("/var/lib/condor-host/maintenance.json")
MAINTENANCE_DEFER_WARN_DAYS = 3

DOCKER_ACTIONS = ("start", "stop", "restart")

_cache: dict[str, tuple[float, Any]] = {}
_prev: dict[str, Any] = {}
_procs: dict[int, psutil.Process] = {}


def _cached(key: str, ttl: float) -> Any | None:
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < ttl:
        return hit[1]
    return None


def _store(key: str, value: Any) -> Any:
    _cache[key] = (time.monotonic(), value)
    return value


async def _run(*args: str, timeout: float = _CMD_TIMEOUT) -> tuple[int, str, str]:
    """Run a command (argument list, no shell). Returns (code, stdout, stderr)."""
    try:
        proc = await asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except (FileNotFoundError, PermissionError) as e:
        return 127, "", str(e)
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return 124, "", f"timed out after {timeout:.0f}s"
    return (
        proc.returncode or 0,
        out.decode(errors="replace"),
        err.decode(errors="replace"),
    )


# ---------------------------------------------------------------------------
# Host, CPU, memory
# ---------------------------------------------------------------------------


def _os_name() -> str:
    try:
        for line in Path("/etc/os-release").read_text().splitlines():
            if line.startswith("PRETTY_NAME="):
                return line.split("=", 1)[1].strip().strip('"')
    except OSError:
        pass
    return platform.system()


def _in_container() -> bool:
    if Path("/.dockerenv").exists():
        return True
    try:
        return "docker" in Path("/proc/1/cgroup").read_text()
    except OSError:
        return False


def _host_info() -> dict:
    boot = psutil.boot_time()
    return {
        "hostname": socket.gethostname(),
        "os": _os_name(),
        "kernel": platform.release(),
        "arch": platform.machine(),
        "boot_time": boot,
        "uptime_sec": max(0.0, time.time() - boot),
        "in_container": _in_container(),
        "cpu_count": psutil.cpu_count(logical=True) or 1,
        "cpu_count_physical": psutil.cpu_count(logical=False),
    }


def _temperature() -> float | None:
    fn = getattr(psutil, "sensors_temperatures", None)
    if not fn:
        return None
    try:
        temps = fn() or {}
    except Exception:  # noqa: BLE001 — optional sensor, never fatal
        return None
    for key in ("coretemp", "k10temp", "cpu_thermal", "zenpower", "acpitz"):
        entries = temps.get(key)
        if entries:
            return max(e.current for e in entries)
    return None


def _cpu() -> dict:
    per_cpu = psutil.cpu_percent(interval=None, percpu=True)
    total = sum(per_cpu) / len(per_cpu) if per_cpu else 0.0
    try:
        load = os.getloadavg()
    except OSError:
        load = (0.0, 0.0, 0.0)
    freq = None
    try:
        f = psutil.cpu_freq()
        freq = f.current if f else None
    except Exception:  # noqa: BLE001
        pass
    times = psutil.cpu_times_percent(interval=None)
    return {
        "percent": round(total, 1),
        "per_cpu": [round(p, 1) for p in per_cpu],
        "load": [round(x, 2) for x in load],
        "freq_mhz": round(freq) if freq else None,
        "iowait": round(getattr(times, "iowait", 0.0), 1),
        "steal": round(getattr(times, "steal", 0.0), 1),
        "temperature_c": _temperature(),
    }


def _memory() -> dict:
    vm = psutil.virtual_memory()
    sw = psutil.swap_memory()
    return {
        "total": vm.total,
        "used": vm.total - vm.available,
        "available": vm.available,
        "cached": getattr(vm, "cached", 0) + getattr(vm, "buffers", 0),
        "percent": round(vm.percent, 1),
        "swap_total": sw.total,
        "swap_used": sw.used,
        "swap_percent": round(sw.percent, 1),
    }


# ---------------------------------------------------------------------------
# Disks, network, I/O rates
# ---------------------------------------------------------------------------


def _disks() -> list[dict]:
    seen: set[str] = set()
    out: list[dict] = []
    for part in psutil.disk_partitions(all=False):
        if part.fstype in _PSEUDO_FS or part.device.startswith("/dev/loop"):
            continue
        if part.mountpoint.startswith(("/snap", "/var/lib/docker", "/boot/efi")):
            continue
        if part.device in seen:  # bind mounts of the same device
            continue
        seen.add(part.device)
        try:
            usage = psutil.disk_usage(part.mountpoint)
            st = os.statvfs(part.mountpoint)
        except OSError:
            continue
        inodes_pct = (
            round(100.0 * (st.f_files - st.f_ffree) / st.f_files, 1)
            if st.f_files
            else None
        )
        out.append(
            {
                "mount": part.mountpoint,
                "device": part.device,
                "fstype": part.fstype,
                "total": usage.total,
                "used": usage.used,
                "free": usage.free,
                "percent": round(usage.percent, 1),
                "inodes_percent": inodes_pct,
            }
        )
    out.sort(key=lambda d: d["mount"])
    return out


def _rates() -> dict:
    """Network and disk throughput since the previous call, bytes per second."""
    now = time.monotonic()
    net = psutil.net_io_counters()
    dio = psutil.disk_io_counters()
    cur = {
        "t": now,
        "rx": net.bytes_recv if net else 0,
        "tx": net.bytes_sent if net else 0,
        "rd": dio.read_bytes if dio else 0,
        "wr": dio.write_bytes if dio else 0,
    }
    prev = _prev.get("rates")
    _prev["rates"] = cur
    rates = {
        "net_rx_bps": 0.0,
        "net_tx_bps": 0.0,
        "disk_read_bps": 0.0,
        "disk_write_bps": 0.0,
    }
    if prev:
        dt = cur["t"] - prev["t"]
        if dt > 0:
            # max(0): counters reset when an interface goes away.
            rates = {
                "net_rx_bps": max(0.0, (cur["rx"] - prev["rx"]) / dt),
                "net_tx_bps": max(0.0, (cur["tx"] - prev["tx"]) / dt),
                "disk_read_bps": max(0.0, (cur["rd"] - prev["rd"]) / dt),
                "disk_write_bps": max(0.0, (cur["wr"] - prev["wr"]) / dt),
            }
    rates["net_rx_total"] = cur["rx"]
    rates["net_tx_total"] = cur["tx"]
    return rates


# ---------------------------------------------------------------------------
# Processes
# ---------------------------------------------------------------------------


def _processes(limit: int = 10) -> dict:
    """Top processes by CPU and by memory.

    Per-process CPU % is a rate too, so ``Process`` objects are kept between
    calls; a process seen for the first time reports 0 until the next poll.
    """
    alive: set[int] = set()
    rows: list[dict] = []
    me = os.getpid()
    for p in psutil.process_iter(["pid", "name", "username", "memory_info", "cmdline"]):
        pid = p.info["pid"]
        alive.add(pid)
        proc = _procs.get(pid)
        if proc is None:
            proc = p
            _procs[pid] = proc
        try:
            cpu = proc.cpu_percent(interval=None)
        except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
            continue
        mem = p.info.get("memory_info")
        cmd = " ".join(p.info.get("cmdline") or [])[:160]
        rows.append(
            {
                "pid": pid,
                "name": p.info.get("name") or "?",
                "user": p.info.get("username") or "",
                "cpu_percent": round(cpu, 1),
                "rss": mem.rss if mem else 0,
                "cmd": cmd,
                "is_condor": pid == me,
            }
        )
    for pid in list(_procs):
        if pid not in alive:
            _procs.pop(pid, None)
    total_mem = psutil.virtual_memory().total or 1
    for r in rows:
        r["mem_percent"] = round(100.0 * r["rss"] / total_mem, 1)
    by_cpu = sorted(rows, key=lambda r: r["cpu_percent"], reverse=True)[:limit]
    by_mem = sorted(rows, key=lambda r: r["rss"], reverse=True)[:limit]
    condor = next((r for r in rows if r["is_condor"]), None)
    return {"count": len(rows), "top_cpu": by_cpu, "top_mem": by_mem, "condor": condor}


# ---------------------------------------------------------------------------
# System: updates, reboot, systemd
# ---------------------------------------------------------------------------


async def _updates() -> dict:
    hit = _cached("apt", _APT_TTL)
    if hit is not None:
        return hit
    result: dict[str, Any] = {"pending": None, "security": None, "last_update": None}
    checker = "/usr/lib/update-notifier/apt-check"
    if Path(checker).exists():
        # apt-check prints "pending;security" on stderr.
        code, out, err = await _run(checker, timeout=30)
        text = (err or out).strip()
        if ";" in text:
            a, b = text.split(";", 1)
            if a.isdigit() and b.isdigit():
                result["pending"], result["security"] = int(a), int(b)
    elif shutil.which("apt"):
        code, out, _ = await _run("apt", "list", "--upgradable", timeout=30)
        if code == 0:
            lines = [ln for ln in out.splitlines() if "/" in ln]
            result["pending"] = len(lines)
            result["security"] = sum(1 for ln in lines if "-security" in ln)
    for stamp in ("/var/lib/apt/periodic/update-success-stamp", "/var/lib/apt/lists"):
        try:
            result["last_update"] = Path(stamp).stat().st_mtime
            break
        except OSError:
            continue
    return _store("apt", result)


async def _systemd() -> dict:
    hit = _cached("systemd", _SYSTEMD_TTL)
    if hit is not None:
        return hit
    failed: list[str] | None = None
    if shutil.which("systemctl"):
        code, out, _ = await _run(
            "systemctl", "--failed", "--plain", "--no-legend", "--no-pager"
        )
        if code == 0:
            failed = [ln.split()[0] for ln in out.splitlines() if ln.strip()]
    return _store("systemd", {"failed_units": failed})


def _reboot_required() -> dict:
    flag = Path("/var/run/reboot-required")
    pkgs: list[str] = []
    try:
        pkgs = Path("/var/run/reboot-required.pkgs").read_text().split()
    except OSError:
        pass
    return {"required": flag.exists(), "packages": sorted(set(pkgs))}


def _maintenance() -> dict:
    """What the guarded maintenance timer last decided, if it is installed."""
    try:
        data = json.loads(MAINTENANCE_STATE.read_text())
    except (OSError, ValueError):
        return {"installed": False}
    if not isinstance(data, dict):
        return {"installed": False}
    data["installed"] = True
    return data


# ---------------------------------------------------------------------------
# Docker
# ---------------------------------------------------------------------------


def _parse_size(text: str) -> float:
    """'1.2GiB' / '512MB' / '0B' -> bytes."""
    text = text.strip()
    units = {
        "B": 1,
        "KB": 1e3,
        "MB": 1e6,
        "GB": 1e9,
        "TB": 1e12,
        "KIB": 1024,
        "MIB": 1024**2,
        "GIB": 1024**3,
        "TIB": 1024**4,
    }
    num = ""
    for ch in text:
        if ch.isdigit() or ch == ".":
            num += ch
        else:
            break
    unit = text[len(num) :].strip().upper()
    try:
        return float(num) * units.get(unit, 1)
    except ValueError:
        return 0.0


async def _docker() -> dict:
    hit = _cached("docker", _DOCKER_TTL)
    if hit is not None:
        return hit
    if not shutil.which("docker"):
        return _store(
            "docker",
            {"available": False, "error": "docker CLI not found", "containers": []},
        )

    code, out, err = await _run(
        "docker", "ps", "-a", "--no-trunc", "--format", "{{json .}}"
    )
    if code != 0:
        return _store(
            "docker",
            {"available": False, "error": (err or out).strip()[:300], "containers": []},
        )
    rows = [json.loads(ln) for ln in out.splitlines() if ln.strip()]
    ids = [r["ID"] for r in rows]

    inspect_task = (
        _run("docker", "inspect", *ids)
        if ids
        else asyncio.sleep(0, result=(0, "[]", ""))
    )
    stats_task = _run(
        "docker",
        "stats",
        "--no-stream",
        "--no-trunc",
        "--format",
        "{{json .}}",
        timeout=15,
    )
    (icode, iout, _), (scode, sout, _) = await asyncio.gather(inspect_task, stats_task)

    inspect: dict[str, dict] = {}
    if icode == 0:
        try:
            for item in json.loads(iout or "[]"):
                inspect[item["Id"]] = item
        except (ValueError, KeyError):
            pass
    stats: dict[str, dict] = {}
    if scode == 0:
        for ln in sout.splitlines():
            try:
                s = json.loads(ln)
            except ValueError:
                continue
            stats[s.get("ID", "")] = s

    containers = []
    for r in rows:
        ins = inspect.get(r["ID"], {})
        state = ins.get("State", {}) or {}
        health = (state.get("Health") or {}).get("Status")
        st = stats.get(r["ID"]) or {}
        mem_used = mem_limit = None
        if st.get("MemUsage") and "/" in st["MemUsage"]:
            a, b = st["MemUsage"].split("/", 1)
            mem_used, mem_limit = _parse_size(a), _parse_size(b)
        cpu = None
        if st.get("CPUPerc"):
            try:
                cpu = float(st["CPUPerc"].rstrip("%"))
            except ValueError:
                pass
        containers.append(
            {
                "id": r["ID"][:12],
                "name": r.get("Names", "").split(",")[0],
                "image": r.get("Image", ""),
                "state": state.get("Status") or r.get("State", ""),
                "status": r.get("Status", ""),
                "health": health,
                "restart_count": ins.get("RestartCount", 0),
                "started_at": state.get("StartedAt"),
                "exit_code": state.get("ExitCode"),
                "oom_killed": bool(state.get("OOMKilled")),
                "cpu_percent": cpu,
                "mem_used": mem_used,
                "mem_limit": mem_limit,
                "restart_policy": (
                    (ins.get("HostConfig") or {}).get("RestartPolicy") or {}
                ).get("Name"),
            }
        )
    containers.sort(key=lambda c: (c["state"] != "running", c["name"]))
    return _store(
        "docker", {"available": True, "error": None, "containers": containers}
    )


async def container_names() -> set[str]:
    data = await _docker()
    return {c["name"] for c in data.get("containers", [])}


async def docker_action(name: str, action: str) -> dict:
    """Start, stop or restart one container that ``docker ps -a`` knows."""
    if action not in DOCKER_ACTIONS:
        raise ValueError(f"Unknown action '{action}'")
    _cache.pop("docker", None)  # the name list must be current, not 10 s old
    if name not in await container_names():
        raise LookupError(f"No container named '{name}'")
    code, out, err = await _run("docker", action, name, timeout=60)
    _cache.pop("docker", None)
    if code != 0:
        raise RuntimeError((err or out).strip()[:500] or f"docker {action} failed")
    return {"name": name, "action": action, "ok": True}


async def docker_logs(name: str, tail: int = 200) -> dict:
    tail = max(10, min(int(tail), 2000))
    if name not in await container_names():
        raise LookupError(f"No container named '{name}'")
    code, out, err = await _run(
        "docker", "logs", "--tail", str(tail), "--timestamps", name, timeout=15
    )
    if code != 0 and not (out or err):
        raise RuntimeError(f"docker logs failed (exit {code})")
    # docker logs writes the container's stderr to ours: interleave both.
    lines = (out + err).splitlines()
    lines.sort()  # --timestamps makes every line start with an RFC3339 stamp
    return {"name": name, "tail": tail, "lines": lines[-tail:]}


# ---------------------------------------------------------------------------
# Alerts + snapshot
# ---------------------------------------------------------------------------


def _alerts(snap: dict) -> list[dict]:
    alerts: list[dict] = []

    def add(level: str, code: str, message: str) -> None:
        alerts.append({"level": level, "code": code, "message": message})

    for d in snap["disks"]:
        if d["percent"] >= CRIT_PCT:
            add("critical", "disk", f"Disk {d['mount']} is {d['percent']:.0f}% full")
        elif d["percent"] >= WARN_PCT:
            add("warning", "disk", f"Disk {d['mount']} is {d['percent']:.0f}% full")
        if d["inodes_percent"] and d["inodes_percent"] >= CRIT_PCT:
            add(
                "critical",
                "inodes",
                f"Inodes on {d['mount']} {d['inodes_percent']:.0f}% used",
            )
    mem = snap["memory"]
    if mem["percent"] >= CRIT_PCT:
        add("critical", "memory", f"Memory {mem['percent']:.0f}% used")
    elif mem["percent"] >= WARN_PCT:
        add("warning", "memory", f"Memory {mem['percent']:.0f}% used")
    if mem["swap_total"] and mem["swap_percent"] >= WARN_PCT:
        add("warning", "swap", f"Swap {mem['swap_percent']:.0f}% used")
    cores = snap["host"]["cpu_count"]
    if snap["cpu"]["load"][1] > cores:
        add(
            "warning",
            "load",
            f"5-min load {snap['cpu']['load'][1]:.1f} above {cores} cores",
        )
    if snap["reboot"]["required"]:
        add("warning", "reboot", "A reboot is required to finish installing updates")
    sec = snap["updates"].get("security")
    if sec:
        add("warning", "security_updates", f"{sec} security update(s) pending")
    maint = snap.get("maintenance") or {}
    since = maint.get("deferred_since")
    if since and snap["reboot"]["required"]:
        days = (snap["ts"] - since) / 86400
        if days >= MAINTENANCE_DEFER_WARN_DAYS:
            add(
                "warning",
                "reboot_deferred",
                f"Maintenance reboot deferred for {days:.0f} days (trading never idle at 04:00 UTC)",
            )
    missing = (maint.get("last_post_boot") or {}).get("loops_missing") or []
    if missing and (maint.get("last_post_boot") or {}).get("ts", 0) > snap["host"].get(
        "boot_time", 0
    ):
        add(
            "warning",
            "loops_missing",
            f"Loops not back after reboot: {', '.join(missing)}",
        )
    failed = snap["systemd"].get("failed_units") or []
    if failed:
        add(
            "warning",
            "systemd",
            f"{len(failed)} failed systemd unit(s): {', '.join(failed[:3])}",
        )
    for c in snap["docker"].get("containers", []):
        if c["state"] == "restarting":
            add("critical", "container", f"Container {c['name']} keeps restarting")
        elif c["state"] != "running":
            level = (
                "critical"
                if c["state"] in ("exited", "dead") and c["exit_code"]
                else "warning"
            )
            add(level, "container", f"Container {c['name']} is {c['state']}")
        elif c["health"] == "unhealthy":
            add("critical", "container", f"Container {c['name']} is unhealthy")
        if c["oom_killed"]:
            add("critical", "oom", f"Container {c['name']} was OOM-killed")
    return alerts


async def snapshot() -> dict:
    """Everything the Host page shows, in one dict."""
    sync = await asyncio.to_thread(
        lambda: {
            "host": _host_info(),
            "cpu": _cpu(),
            "memory": _memory(),
            "disks": _disks(),
            "io": _rates(),
            "processes": _processes(),
            "reboot": _reboot_required(),
            "maintenance": _maintenance(),
        }
    )
    updates, systemd, docker = await asyncio.gather(_updates(), _systemd(), _docker())
    snap = {
        "ts": time.time(),
        **sync,
        "updates": updates,
        "systemd": systemd,
        "docker": docker,
    }
    alerts = _alerts(snap)
    snap["alerts"] = alerts
    levels = {a["level"] for a in alerts}
    snap["status"] = (
        "critical" if "critical" in levels else "warning" if levels else "ok"
    )
    return snap


def summary(snap: dict) -> dict:
    """The few numbers the top-bar indicator needs."""
    worst = max(snap["disks"], key=lambda d: d["percent"], default=None)
    return {
        "ts": snap["ts"],
        "status": snap["status"],
        "cpu_percent": snap["cpu"]["percent"],
        "mem_percent": snap["memory"]["percent"],
        "disk_percent": worst["percent"] if worst else None,
        "disk_mount": worst["mount"] if worst else None,
        "alerts": len(snap["alerts"]),
    }


# Prime the rate counters so the first real snapshot has a baseline.
psutil.cpu_percent(interval=None, percpu=True)
psutil.cpu_times_percent(interval=None)
