"""Backups of this install's agent configuration, for the admin.

A view over the host's backup script (``~/bin/condor-backup.sh`` by default),
which copies ``.condor/agents`` (minus sessions, logs and credentials) into a
private git repository and a dated local archive. This module does not decide
what a backup contains: the script does. It reports on what the script left
behind, runs it on demand, and restores from what it produced.

Shared by the web Settings tab (``routes/backup.py``) and the Telegram
``/config`` menu (``handlers/config/backup.py``) so both say the same thing.

Every command is an argument list (no shell). A restore source is either
``"latest"`` (the backup repository's working tree) or the file name of an
archive this module itself lists — a caller-supplied string never reaches a
path or a command line otherwise. A restore first archives the current state,
then copies over it without ``--delete``: files the backup excludes on purpose
(session journals, dry runs) stay where they are.
"""

from __future__ import annotations

import asyncio
import os
import re
import tarfile
import tempfile
import time
from pathlib import Path
from typing import Any

_HOME = Path.home()
SCRIPT = Path(
    os.environ.get("CONDOR_BACKUP_SCRIPT", _HOME / "bin" / "condor-backup.sh")
)
REPO = Path(os.environ.get("CONDOR_BACKUP_REPO", _HOME / "condor-config"))
ARCHIVES = Path(os.environ.get("CONDOR_BACKUP_ARCHIVES", _HOME / "backups" / "condor"))
AGENTS = Path(
    os.environ.get(
        "CONDOR_BACKUP_AGENTS_DIR",
        Path(__file__).resolve().parent.parent / ".condor" / "agents",
    )
)
LOG = ARCHIVES / "backup.log"

ARCHIVE_RE = re.compile(r"^condor-config-\d{8}\.tar\.gz$")
SAFETY_RE = re.compile(r"^pre-restore-\d{8}-\d{6}\.tar\.gz$")
_RESULT_RE = re.compile(r"condor-backup: (ok|.+)")

RUN_TIMEOUT = 300.0
_CMD_TIMEOUT = 15.0

_lock = asyncio.Lock()


async def _run(
    *args: str, cwd: Path | None = None, timeout: float = _CMD_TIMEOUT
) -> tuple[int, str, str]:
    """Run a command (argument list, no shell). Returns (code, stdout, stderr)."""
    try:
        proc = await asyncio.create_subprocess_exec(
            *args,
            cwd=str(cwd) if cwd else None,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except (FileNotFoundError, PermissionError, NotADirectoryError) as e:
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
# Status
# ---------------------------------------------------------------------------


def list_archives(include_safety: bool = True) -> list[dict[str, Any]]:
    """Archives in ``ARCHIVES``, newest first."""
    if not ARCHIVES.is_dir():
        return []
    out = []
    for p in ARCHIVES.iterdir():
        kind = (
            "daily"
            if ARCHIVE_RE.match(p.name)
            else "safety" if SAFETY_RE.match(p.name) else None
        )
        if not kind or (kind == "safety" and not include_safety) or not p.is_file():
            continue
        st = p.stat()
        out.append(
            {"name": p.name, "kind": kind, "size": st.st_size, "mtime": st.st_mtime}
        )
    out.sort(key=lambda a: a["mtime"], reverse=True)
    return out


def log_tail(n: int = 100) -> list[str]:
    """Last ``n`` lines of the backup log (empty when there is none yet)."""
    try:
        with LOG.open("r", errors="replace") as f:
            lines = f.read().splitlines()
    except FileNotFoundError:
        return []
    return lines[-n:]


def _last_result(lines: list[str]) -> dict[str, Any] | None:
    """The most recent ``condor-backup: ...`` line, read as success or failure."""
    for line in reversed(lines):
        m = _RESULT_RE.search(line)
        if not m:
            continue
        text = m.group(1)
        if text.startswith("ok"):
            return {"ok": True, "line": line.strip(), "at": text[2:].strip() or None}
        if text.startswith("push failed"):
            continue  # a warning; the run's own ok/failed line follows it
        return {"ok": False, "line": line.strip(), "at": None}
    return None


async def _git(*args: str) -> tuple[int, str]:
    code, out, err = await _run("git", *args, cwd=REPO)
    return code, (out or err).strip()


async def _schedule() -> str | None:
    """The crontab line that runs the script, if any."""
    code, out, _ = await _run("crontab", "-l")
    if code != 0:
        return None
    for line in out.splitlines():
        if str(SCRIPT) in line and not line.lstrip().startswith("#"):
            return line.strip()
    return None


def describe_schedule(line: str | None) -> str | None:
    """ "15 3 * * * ..." -> "daily at 03:15 (server time)"; other crontabs verbatim."""
    if not line:
        return None
    parts = line.split()
    if (
        len(parts) >= 5
        and parts[2:5] == ["*", "*", "*"]
        and parts[0].isdigit()
        and parts[1].isdigit()
    ):
        return f"daily at {int(parts[1]):02d}:{int(parts[0]):02d} (server time)"
    return " ".join(parts[:5])


async def status() -> dict[str, Any]:
    """Everything the tab and the Telegram card show."""
    repo: dict[str, Any] = {"path": str(REPO), "exists": (REPO / ".git").is_dir()}
    if repo["exists"]:
        _, remote = await _git("remote", "get-url", "origin")
        code, last = await _git("log", "-1", "--format=%h%x1f%cI%x1f%s")
        repo["remote"] = remote if remote and "fatal" not in remote else None
        if code == 0 and last:
            h, iso, subject = (last.split("\x1f") + ["", ""])[:3]
            repo["last_commit"] = {"hash": h, "date": iso, "subject": subject}
        code, ahead = await _git("rev-list", "--count", "@{u}..HEAD")
        repo["unpushed"] = int(ahead) if code == 0 and ahead.isdigit() else None
    lines = log_tail(400)
    return {
        "script": {"path": str(SCRIPT), "exists": SCRIPT.is_file()},
        "repo": repo,
        "archives_dir": str(ARCHIVES),
        "archives": list_archives(),
        "agents_dir": str(AGENTS),
        "log_path": str(LOG),
        "last_result": _last_result(lines),
        "schedule": describe_schedule(await _schedule()),
        "running": _lock.locked(),
    }


# ---------------------------------------------------------------------------
# Actions
# ---------------------------------------------------------------------------


def _append_log(text: str) -> None:
    ARCHIVES.mkdir(parents=True, exist_ok=True)
    with LOG.open("a") as f:
        f.write(text if text.endswith("\n") else text + "\n")


async def run_backup(trigger: str) -> dict[str, Any]:
    """Run the backup script now. ``trigger`` (e.g. ``web:7``) is logged."""
    if not SCRIPT.is_file():
        raise FileNotFoundError(f"Backup script not found: {SCRIPT}")
    if _lock.locked():
        raise RuntimeError("A backup or restore is already running")
    async with _lock:
        started = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        code, out, err = await _run(str(SCRIPT), timeout=RUN_TIMEOUT)
        output = (out + err).strip()
        _append_log(f"--- manual run ({trigger}) {started}\n{output}")
        return {"ok": code == 0, "code": code, "output": output.splitlines()[-40:]}


def _safety_archive() -> Path:
    """Tar the live agents dir before a restore overwrites it."""
    ARCHIVES.mkdir(parents=True, exist_ok=True)
    path = ARCHIVES / f"pre-restore-{time.strftime('%Y%m%d-%H%M%S')}.tar.gz"
    with tarfile.open(path, "w:gz") as tar:
        tar.add(AGENTS, arcname="agents")
    return path


def _restore_source_dir(source: str, tmp: Path) -> Path:
    """Directory holding the ``agents`` tree to restore from."""
    if source == "latest":
        src = REPO / "condor" / "agents"
        if not src.is_dir():
            raise LookupError(f"No backup found in {REPO}")
        return src
    names = {a["name"] for a in list_archives()}
    if source not in names:
        raise LookupError(f"Unknown archive '{source}'")
    archive = ARCHIVES / source
    with tarfile.open(archive, "r:gz") as tar:
        tar.extractall(tmp, filter="data")
    # Daily archives hold condor/agents; safety archives hold agents.
    for cand in (tmp / "condor" / "agents", tmp / "agents"):
        if cand.is_dir():
            return cand
    raise LookupError(f"Archive '{source}' holds no agents directory")


async def restore(source: str, trigger: str) -> dict[str, Any]:
    """Restore ``.condor/agents`` from ``source`` ("latest" or a listed archive)."""
    if _lock.locked():
        raise RuntimeError("A backup or restore is already running")
    async with _lock:
        with tempfile.TemporaryDirectory(prefix="condor-restore-") as tmpd:
            src = await asyncio.to_thread(_restore_source_dir, source, Path(tmpd))
            safety = await asyncio.to_thread(_safety_archive)
            code, out, err = await _run(
                "rsync", "-a", f"{src}/", f"{AGENTS}/", timeout=RUN_TIMEOUT
            )
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        result = "ok" if code == 0 else f"failed ({(err or out).strip()[:200]})"
        _append_log(
            f"--- restore from {source} ({trigger}) {stamp}: {result}; "
            f"previous state saved to {safety.name}"
        )
        if code != 0:
            raise RuntimeError(f"rsync failed: {(err or out).strip()[:300]}")
        return {"ok": True, "source": source, "safety_archive": safety.name}
