"""Recorded history of the host's vitals, for the Host page's period charts.

:mod:`condor.host_status` only measures while somebody polls it, and the page
used to keep what it saw in the browser — ten minutes, gone on reload. This
module records the same vitals in the background so the page can draw the last
12 hours up to the last 30 days.

How it samples:

* every :data:`SAMPLE_SEC` seconds it reads CPU, memory, load and the network
  and disk counters (cheap ``/proc`` reads);
* on each minute boundary it writes **one row** for the minute that just ended:
  the mean of its samples, plus the CPU **peak** — a 20-second spike survives
  even on the 30-day view, where a bucket is an hour;
* rows older than :data:`RETENTION_DAYS` are pruned once an hour.

It keeps its own counters. ``psutil.cpu_percent(interval=None)`` and the
``_prev`` rates in ``host_status`` measure "since the previous call", so sharing
them would make the sampler and the page's live poll steal each other's
intervals.

Nothing is written while Condor is down: :func:`series` returns those buckets
as ``None`` and the chart shows the gap — a restart or a reboot is visible.

Storage is a small SQLite file in :func:`condor.paths.data_dir` (~1.5 MB for
35 days of minutes).
"""

from __future__ import annotations

import asyncio
import logging
import os
import sqlite3
import time
from pathlib import Path

import psutil

from condor import paths

log = logging.getLogger(__name__)

SAMPLE_SEC = 10
RETENTION_DAYS = 35
_PRUNE_EVERY_SEC = 3600

#: Period key → (window seconds, bucket seconds). Keys match the Portfolio
#: page's period keys so the URL ``?period=`` reads the same on both pages.
PERIODS: dict[str, tuple[int, int]] = {
    "12H": (12 * 3600, 60),
    "1D": (24 * 3600, 300),
    "1W": (7 * 86400, 1800),
    "1M": (30 * 86400, 3600),
}

#: Columns averaged per bucket. ``cpu_max`` is the one taken as a max.
_MEAN_COLS = ("cpu", "mem", "swap", "load1", "rx", "tx", "read", "write")
_COLS = ("cpu", "cpu_max", "mem", "swap", "load1", "rx", "tx", "read", "write")

_SCHEMA = f"""
CREATE TABLE IF NOT EXISTS samples (
    ts INTEGER PRIMARY KEY,
    {", ".join(f'"{c}" REAL' for c in _COLS)}
)
"""


def db_path() -> Path:
    return paths.data_dir() / "host_history.sqlite3"


def _connect(path: Path | None = None) -> sqlite3.Connection:
    path = path or db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    # The sampler opens once and then writes through asyncio.to_thread, which
    # may land on any pool thread. Calls are awaited one at a time, so sharing
    # the connection across threads is safe.
    conn = sqlite3.connect(path, timeout=5, check_same_thread=False)
    conn.execute(_SCHEMA)
    return conn


# ---------------------------------------------------------------------------
# Sampling
# ---------------------------------------------------------------------------


def _cpu_busy_total() -> tuple[float, float]:
    """(busy, total) CPU seconds, the way psutil's own percent counts them."""
    t = psutil.cpu_times()
    total = sum(t)
    # guest time is already counted inside user/nice on Linux.
    total -= getattr(t, "guest", 0.0) + getattr(t, "guest_nice", 0.0)
    idle = t.idle + getattr(t, "iowait", 0.0)
    return total - idle, total


class Sampler:
    """Turns raw counters into per-sample rates, and samples into minute rows."""

    def __init__(self) -> None:
        self._prev: dict | None = None
        self._minute: list[dict] = []

    def _counters(self) -> dict:
        busy, total = _cpu_busy_total()
        net = psutil.net_io_counters()
        dio = psutil.disk_io_counters()
        return {
            "t": time.monotonic(),
            "busy": busy,
            "total": total,
            "rx": net.bytes_recv if net else 0,
            "tx": net.bytes_sent if net else 0,
            "rd": dio.read_bytes if dio else 0,
            "wr": dio.write_bytes if dio else 0,
        }

    def sample(self) -> dict | None:
        """One reading. ``None`` the first time: rates need a baseline."""
        cur = self._counters()
        prev, self._prev = self._prev, cur
        if prev is None:
            return None
        dt = cur["t"] - prev["t"]
        dtotal = cur["total"] - prev["total"]
        if dt <= 0:
            return None
        cpu = 100.0 * (cur["busy"] - prev["busy"]) / dtotal if dtotal > 0 else 0.0
        vm = psutil.virtual_memory()
        sw = psutil.swap_memory()
        try:
            load1 = os.getloadavg()[0]
        except OSError:
            load1 = 0.0

        def rate(key: str) -> float:
            # max(0): counters reset when an interface or device goes away.
            return max(0.0, (cur[key] - prev[key]) / dt)

        point = {
            "cpu": min(100.0, max(0.0, cpu)),
            "mem": vm.percent,
            "swap": sw.percent,
            "load1": load1,
            "rx": rate("rx"),
            "tx": rate("tx"),
            "read": rate("rd"),
            "write": rate("wr"),
        }
        self._minute.append(point)
        return point

    def flush(self) -> dict | None:
        """The minute's row (means + CPU peak), and start a new minute."""
        pts, self._minute = self._minute, []
        if not pts:
            return None
        row = {c: sum(p[c] for p in pts) / len(pts) for c in _MEAN_COLS}
        row["cpu_max"] = max(p["cpu"] for p in pts)
        return row


def write_row(conn: sqlite3.Connection, ts: int, row: dict) -> None:
    cols = ", ".join(f'"{c}"' for c in ("ts", *_COLS))
    marks = ", ".join("?" for _ in range(len(_COLS) + 1))
    conn.execute(
        f"INSERT OR REPLACE INTO samples ({cols}) VALUES ({marks})",
        (ts, *(round(row[c], 3) for c in _COLS)),
    )
    conn.commit()


def prune(conn: sqlite3.Connection, now: float, days: int = RETENTION_DAYS) -> int:
    cur = conn.execute("DELETE FROM samples WHERE ts < ?", (int(now - days * 86400),))
    conn.commit()
    return cur.rowcount


async def run_sampler(path: Path | None = None) -> None:
    """Sample forever; one row per wall-clock minute. Started from ``main.startup``."""
    sampler = Sampler()
    conn = await asyncio.to_thread(_connect, path)
    await asyncio.to_thread(prune, conn, time.time())
    last_prune = time.monotonic()
    sampler.sample()  # baseline
    minute = int(time.time() // 60)
    log.info("Host history sampler started (%s)", path or db_path())
    try:
        while True:
            # Sleep to the next sample tick, never past the minute boundary.
            now = time.time()
            next_tick = (now // SAMPLE_SEC + 1) * SAMPLE_SEC
            await asyncio.sleep(max(0.5, next_tick - now))
            try:
                sampler.sample()
                now_min = int(time.time() // 60)
                if now_min != minute:
                    row = sampler.flush()
                    if row is not None:
                        await asyncio.to_thread(write_row, conn, minute * 60, row)
                    minute = now_min
                if time.monotonic() - last_prune > _PRUNE_EVERY_SEC:
                    await asyncio.to_thread(prune, conn, time.time())
                    last_prune = time.monotonic()
            except Exception:  # noqa: BLE001 — one bad read must not stop history
                log.exception("Host history sample failed")
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------------


def series(period: str, now: float | None = None, path: Path | None = None) -> dict:
    """Bucketed history for ``period`` — one entry per bucket, gaps as ``None``.

    Buckets start at the first recorded sample inside the window (not at the
    window's start), so a fresh install draws what it has instead of a long
    empty stretch; a hole *after* that is a real gap and stays ``None``.
    """
    if period not in PERIODS:
        raise ValueError(f"Unknown period '{period}'")
    window, bucket = PERIODS[period]
    now = time.time() if now is None else now
    start = int(now - window)
    path = path or db_path()
    out = {
        "period": period,
        "bucket_sec": bucket,
        "window_sec": window,
        "start": start,
        "end": int(now),
        "first_ts": None,
        "points": [],
    }
    if not path.exists():
        return out
    conn = _connect(path)
    try:
        first = conn.execute("SELECT MIN(ts) FROM samples").fetchone()[0]
        out["first_ts"] = first
        aggs = ", ".join(
            f'MAX("{c}")' if c == "cpu_max" else f'AVG("{c}")' for c in _COLS
        )
        rows = conn.execute(
            f"SELECT (ts / ?) * ? AS b, {aggs} FROM samples "
            "WHERE ts >= ? GROUP BY b ORDER BY b",
            (bucket, bucket, start),
        ).fetchall()
    finally:
        conn.close()
    if not rows:
        return out
    by_bucket = {r[0]: r[1:] for r in rows}
    b = rows[0][0]
    last = int(now // bucket) * bucket
    points = []
    while b <= last:
        vals = by_bucket.get(b)
        point = {"t": b}
        for i, c in enumerate(_COLS):
            point[c] = round(vals[i], 3) if vals and vals[i] is not None else None
        points.append(point)
        b += bucket
    # The current, still-open bucket is empty until its first minute lands:
    # drop a trailing gap of one bucket rather than draw a false hole.
    if points and points[-1]["cpu"] is None:
        points.pop()
    out["points"] = points
    return out
