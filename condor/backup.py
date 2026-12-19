"""Backups of this install's configuration, for the admin.

A backup is made of **components** (see :func:`components`). The admin picks
which ones run; each has one of three kinds:

- ``plain``: copied as-is into the backup git repository (agents, memory,
  Hummingbot controller configs…). A secret scan runs over these before any
  commit and refuses to commit when it finds something.
- ``encrypted``: anything holding secrets (``config.yml``, ``.env``, exchange
  credentials, Gateway wallets, the Hummingbot database, conversations). It is
  packed and encrypted with ``age`` against the install's public key before it
  reaches the repository. Only the private key (``KEY_FILE``, which the admin
  also keeps off this host) can decrypt it. A blob is rewritten only when its
  content changed, so an unchanged secret does not add a commit every day.
- ``archive``: too big for git (backtests, bot run data). These only go into
  the dated local archive.

The repository is pushed to the configured remote, which must be a **private**
GitHub repository and not a fork (checked with ``gh`` whenever it is set). The
local archive is a tarball of the repository tree (encrypted blobs included,
so it holds no secret in clear), plus the ``archive`` components.

Shared by the web Settings tab (``routes/backup.py``), the Telegram ``/start``
card (``handlers/config/backup.py``) and the cron job (``python -m
condor.backup run``), so all three do the same thing.

Every command is an argument list (no shell). A restore source is ``"latest"``
(the repository's working tree) or the file name of an archive this module
lists itself, and component keys are matched against :func:`components`: a
caller-supplied string never reaches a path or a command line otherwise. A
restore first takes a safety archive of what it is about to overwrite (same
layout, so it can itself be restored), then copies over the live files without
deleting anything.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import fcntl
import fnmatch
import gzip
import hashlib
import json
import os
import re
import shutil
import sys
import tarfile
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator

_HOME = Path.home()
CONDOR_ROOT = Path(
    os.environ.get("CONDOR_BACKUP_CONDOR_ROOT", Path(__file__).resolve().parent.parent)
)
HB_ROOT = Path(
    os.environ.get(
        "CONDOR_BACKUP_HUMMINGBOT_ROOT", CONDOR_ROOT.parent / "hummingbot-api"
    )
)
CLAUDE_MEMORY = Path(
    os.environ.get(
        "CONDOR_BACKUP_CLAUDE_MEMORY",
        _HOME / ".claude" / "projects" / "-home-ubuntu-trading-condor" / "memory",
    )
)
REPO = Path(os.environ.get("CONDOR_BACKUP_REPO", _HOME / "condor-config"))
ARCHIVES = Path(os.environ.get("CONDOR_BACKUP_ARCHIVES", _HOME / "backups" / "condor"))
KEY_FILE = Path(
    os.environ.get("CONDOR_BACKUP_KEY", _HOME / ".config" / "condor" / "backup-age.key")
)
SETTINGS_FILE = Path(
    os.environ.get(
        "CONDOR_BACKUP_SETTINGS", CONDOR_ROOT / "data" / "backup_settings.json"
    )
)
PG_CONTAINER = os.environ.get("CONDOR_BACKUP_PG_CONTAINER", "hummingbot-postgres")
PG_USER = os.environ.get("CONDOR_BACKUP_PG_USER", "hbot")
PG_DB = os.environ.get("CONDOR_BACKUP_PG_DB", "hummingbot_api")
# Matched against the crontab to report the schedule.
CRON_MARKER = os.environ.get("CONDOR_BACKUP_CRON_MARKER", "condor-backup")

LOG = ARCHIVES / "backup.log"
MANIFEST = "MANIFEST.json"
ENCRYPTED_DIR = "encrypted"
ARCHIVE_ONLY_DIR = "archive-only"
KEEP_DAILY_DAYS = 30
KEEP_SAFETY = 10

ARCHIVE_RE = re.compile(r"^condor-config-\d{8}\.tar\.gz$")
SAFETY_RE = re.compile(r"^pre-restore-\d{8}-\d{6}\.tar\.gz$")
_RESULT_RE = re.compile(r"condor-backup: (ok|.+)")
_BRANCH_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$")
_GITHUB_RE = re.compile(
    r"^(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)"
    r"([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\.git)?/?$"
)
# Never a backup destination, whatever gh says about them.
BLOCKED_OWNERS = {"hummingbot"}
BLOCKED_REPOS = {"iambze/condor"}

SECRET_RE = re.compile(
    r"-----BEGIN [A-Z ]*PRIVATE KEY-----"
    r"|(api|secret)_?key[\"' ]*[:=] *[\"']?[A-Za-z0-9/+_-]{24,}"
    r"|0x[0-9a-fA-F]{64}",
    re.IGNORECASE,
)

RUN_TIMEOUT = 600.0
_CMD_TIMEOUT = 20.0

_COMMON_EXCLUDES = ("__pycache__", "*.pyc", "*.lock")


@dataclass(frozen=True)
class Source:
    """A live file or directory, and where it sits in the backup (``rel``)."""

    path: Path
    rel: str


@dataclass(frozen=True)
class Component:
    key: str
    label: str
    description: str
    kind: str  # plain | encrypted | archive
    default: bool
    sources: tuple[Source, ...] = ()
    excludes: tuple[str, ...] = _COMMON_EXCLUDES
    restorable: bool = True
    restore_note: str | None = None
    special: str | None = None  # "pg_dump"

    @property
    def blob_name(self) -> str:
        ext = ".sql.gz.age" if self.special == "pg_dump" else ".tar.gz.age"
        return f"{self.key}{ext}"


def components() -> dict[str, Component]:
    """Every backup component, in display order (paths read at call time)."""
    c, hb = CONDOR_ROOT, HB_ROOT
    restart_condor = "Restart Condor afterwards so it re-reads them."
    restart_api = "Restart the Hummingbot API containers afterwards."
    comps = (
        Component(
            "agents",
            "Agents",
            "Agents, loops, routines, skills and agent memory (.condor/agents), "
            "without session journals, dry runs and logs.",
            "plain",
            True,
            (Source(c / ".condor" / "agents", "condor/agents"),),
            _COMMON_EXCLUDES
            + (
                "sessions",
                "dry_runs",
                "*.log",
                "*cred*",
                "*.env",
                "*secret*",
                "*.pem",
                "*.key",
            ),
            restore_note="Stop running loops first: they re-read their rules every tick.",
        ),
        Component(
            "claude_memory",
            "Claude Code memory",
            "The coding assistant's memory for this project.",
            "plain",
            True,
            (Source(CLAUDE_MEMORY, "claude-code-memory"),),
        ),
        Component(
            "condor_state",
            "Condor state",
            "Audit log, Telegram preferences, routine run history, notifications "
            "and these backup settings.",
            "plain",
            True,
            (
                Source(c / "audit_log.yml", "condor/state/audit_log.yml"),
                Source(
                    c / "data" / "condor_bot_data.pickle",
                    "condor/state/condor_bot_data.pickle",
                ),
                Source(
                    c / "data" / "notifications.json", "condor/state/notifications.json"
                ),
                Source(c / "data" / "run_history", "condor/state/run_history"),
                Source(SETTINGS_FILE, "condor/state/backup_settings.json"),
            ),
            restore_note=restart_condor,
        ),
        Component(
            "condor_secrets",
            "Condor config & secrets",
            "config.yml (servers, users, permissions, preferences, LLM providers) "
            "and .env (Telegram token, admin id, API keys).",
            "encrypted",
            True,
            (
                Source(c / "config.yml", "condor/config.yml"),
                Source(c / ".env", "condor/.env"),
            ),
            restore_note=restart_condor,
        ),
        Component(
            "hummingbot_strategies",
            "Hummingbot strategies",
            "Controller and script configs, and controller source code "
            "(hummingbot-api/bots/conf, controllers, scripts).",
            "plain",
            True,
            (
                Source(hb / "bots" / "conf", "hummingbot/bots/conf"),
                Source(hb / "bots" / "controllers", "hummingbot/bots/controllers"),
                Source(hb / "bots" / "scripts", "hummingbot/bots/scripts"),
            ),
            restore_note=restart_api,
        ),
        Component(
            "hummingbot_secrets",
            "Hummingbot credentials",
            "Hummingbot API .env, exchange credentials, Gateway config, wallets "
            "and certificates.",
            "encrypted",
            True,
            (
                Source(hb / ".env", "hummingbot/.env"),
                Source(hb / "bots" / "credentials", "hummingbot/bots/credentials"),
                Source(
                    hb / "bots" / "gateway-files" / "conf",
                    "hummingbot/bots/gateway-files/conf",
                ),
                Source(
                    hb / "bots" / "gateway-files" / "certs",
                    "hummingbot/bots/gateway-files/certs",
                ),
            ),
            restore_note=restart_api,
        ),
        Component(
            "hummingbot_db",
            "Hummingbot database",
            f"SQL dump of the Hummingbot API database ({PG_DB}): orders, trades, "
            "executors, history.",
            "encrypted",
            True,
            special="pg_dump",
            restorable=False,
            restore_note=(
                "Restored by hand while the API is stopped: "
                f"age -d -i {KEY_FILE} {ENCRYPTED_DIR}/hummingbot_db.sql.gz.age | gunzip | "
                f"docker exec -i {PG_CONTAINER} psql -U {PG_USER} {PG_DB}"
            ),
        ),
        Component(
            "conversations",
            "Conversations",
            "Chat conversations, delegations and Telegram/UI state (.condor/users).",
            "encrypted",
            False,
            (Source(c / ".condor" / "users", "condor/users"),),
            restore_note=restart_condor,
        ),
        Component(
            "backtests",
            "Backtests",
            "Backtest results (data/backtests). Local archive only: too big for git.",
            "archive",
            False,
            (Source(c / "data" / "backtests", "condor/data/backtests"),),
        ),
        Component(
            "hummingbot_bot_data",
            "Hummingbot bot data",
            "Bot instances, archived bots and their databases "
            "(hummingbot-api/bots/instances, archived, data). Local archive only.",
            "archive",
            False,
            (
                Source(hb / "bots" / "instances", "hummingbot/bots/instances"),
                Source(hb / "bots" / "archived", "hummingbot/bots/archived"),
                Source(hb / "bots" / "data", "hummingbot/bots/data"),
            ),
            restore_note=restart_api,
        ),
    )
    return {comp.key: comp for comp in comps}


_lock = asyncio.Lock()


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------


async def _run(
    *args: str,
    cwd: Path | None = None,
    timeout: float = _CMD_TIMEOUT,
    binary: bool = False,
) -> tuple[int, Any, str]:
    """Run a command (argument list, no shell). Returns (code, stdout, stderr)."""
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
    empty: Any = b"" if binary else ""
    try:
        proc = await asyncio.create_subprocess_exec(
            *args,
            cwd=str(cwd) if cwd else None,
            env=env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except (FileNotFoundError, PermissionError, NotADirectoryError) as e:
        return 127, empty, str(e)
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return 124, empty, f"timed out after {timeout:.0f}s"
    return (
        proc.returncode or 0,
        out if binary else out.decode(errors="replace"),
        err.decode(errors="replace"),
    )


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _excluded(parts: tuple[str, ...], patterns: tuple[str, ...]) -> bool:
    return any(fnmatch.fnmatch(part, pat) for part in parts for pat in patterns)


def _iter_files(src: Path, excludes: tuple[str, ...]) -> Iterator[tuple[str, Path]]:
    """(relative path, absolute path) of every kept file under ``src``, sorted."""
    if src.is_file():
        yield "", src
        return
    if not src.is_dir():
        return
    for root, dirs, files in os.walk(src):
        rel_root = Path(root).relative_to(src)
        dirs[:] = sorted(d for d in dirs if not _excluded((d,), excludes))
        for name in sorted(files):
            if not _excluded((name,), excludes):
                yield str(rel_root / name), Path(root) / name


def _tar_filter(base: str, excludes: tuple[str, ...]):
    """Drop excluded entries; only the part below ``base`` (the arcname) is matched."""

    def _f(info: tarfile.TarInfo) -> tarfile.TarInfo | None:
        below = Path(info.name).relative_to(base).parts if info.name != base else ()
        return None if _excluded(below, excludes) else info

    return _f


def _content_hash(comp: Component) -> str:
    h = hashlib.sha256()
    for s in comp.sources:
        h.update(f"\0src:{s.rel}\0".encode())
        for rel, p in _iter_files(s.path, comp.excludes):
            h.update(f"\0{rel}\0{p.stat().st_mode & 0o777}\0".encode())
            with p.open("rb") as f:
                for chunk in iter(lambda: f.read(1 << 20), b""):
                    h.update(chunk)
    return h.hexdigest()


_size_cache: dict[str, tuple[float, int]] = {}


def _component_size(comp: Component) -> int | None:
    if comp.special:
        return None
    hit = _size_cache.get(comp.key)
    if hit and time.time() - hit[0] < 300:
        return hit[1]
    size = 0
    for s in comp.sources:
        for _, f in _iter_files(s.path, comp.excludes):
            with contextlib.suppress(OSError):
                size += f.stat().st_size
    _size_cache[comp.key] = (time.time(), size)
    return size


@contextlib.contextmanager
def _exclusive() -> Iterator[None]:
    """One backup or restore at a time, across processes (web, Telegram, cron)."""
    ARCHIVES.mkdir(parents=True, exist_ok=True)
    fd = os.open(ARCHIVES / ".backup.lock", os.O_CREAT | os.O_RDWR, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("A backup or restore is already running") from None
        yield
    finally:
        os.close(fd)


def _is_running() -> bool:
    if _lock.locked():
        return True
    try:
        with _exclusive():
            return False
    except RuntimeError:
        return True


# ---------------------------------------------------------------------------
# Settings
# ---------------------------------------------------------------------------


def load_settings() -> dict[str, Any]:
    """Saved settings merged over defaults."""
    try:
        saved = json.loads(SETTINGS_FILE.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        saved = {}
    comps = components()
    enabled = {k: c.default for k, c in comps.items()}
    for k, v in (saved.get("components") or {}).items():
        if k in comps:
            enabled[k] = bool(v)
    return {
        "remote": saved.get("remote"),
        "branch": saved.get("branch") or "main",
        "components": enabled,
    }


def _save_settings(settings: dict[str, Any]) -> None:
    SETTINGS_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = SETTINGS_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(settings, indent=2, sort_keys=True))
    tmp.replace(SETTINGS_FILE)


def set_components(selection: dict[str, bool]) -> dict[str, Any]:
    comps = components()
    unknown = [k for k in selection if k not in comps]
    if unknown:
        raise ValueError(f"Unknown component(s): {', '.join(unknown)}")
    settings = load_settings()
    settings["components"].update({k: bool(v) for k, v in selection.items()})
    if not any(settings["components"].values()):
        raise ValueError("Select at least one component")
    _save_settings(settings)
    return settings


def parse_remote(remote: str) -> tuple[str, str]:
    """GitHub URL -> (owner/name slug, canonical https URL)."""
    m = _GITHUB_RE.match((remote or "").strip())
    if not m:
        raise ValueError(
            "Only GitHub repositories are supported: https://github.com/OWNER/NAME "
            "or git@github.com:OWNER/NAME.git"
        )
    owner, name = m.group(1), m.group(2)
    return f"{owner}/{name}", f"https://github.com/{owner}/{name}.git"


def validate_branch(branch: str) -> str:
    branch = (branch or "").strip()
    if (
        not _BRANCH_RE.match(branch)
        or ".." in branch
        or branch.endswith((".lock", "/"))
    ):
        raise ValueError(f"Invalid branch name: {branch!r}")
    return branch


async def check_destination(remote: str, branch: str) -> dict[str, Any]:
    """Check that ``remote`` is a private, non-fork GitHub repo we can reach.

    Raises ``ValueError`` with the reason when it is not. Saves nothing.
    """
    slug, url = parse_remote(remote)
    branch = validate_branch(branch)
    if slug.split("/")[0].lower() in BLOCKED_OWNERS or slug.lower() in BLOCKED_REPOS:
        raise ValueError(f"{slug} can never be a backup destination")
    code, out, err = await _run(
        "gh", "repo", "view", slug, "--json", "visibility,isFork,nameWithOwner"
    )
    if code != 0:
        raise ValueError(f"Cannot read {slug} with gh: {(err or out).strip()[:200]}")
    try:
        info = json.loads(out)
    except json.JSONDecodeError:
        raise ValueError(f"Unexpected answer from gh for {slug}") from None
    visibility = str(info.get("visibility") or "unknown").upper()
    if visibility != "PRIVATE":
        raise ValueError(
            f"{slug} is {visibility.lower()}: backups only go to a private repository"
        )
    if info.get("isFork"):
        raise ValueError(f"{slug} is a fork: use a dedicated private repository")
    code, out, err = await _run("git", "ls-remote", "--heads", url, branch, timeout=60)
    if code != 0:
        raise ValueError(f"Cannot reach {slug}: {(err or out).strip()[:200]}")
    return {
        "ok": True,
        "slug": info.get("nameWithOwner") or slug,
        "url": url,
        "branch": branch,
        "branch_exists": bool(out.strip()),
    }


async def set_destination(remote: str, branch: str) -> dict[str, Any]:
    """Validate, then point the backup repository at ``remote``/``branch``."""
    checked = await check_destination(remote, branch)
    if _lock.locked():
        raise RuntimeError("A backup or restore is already running")
    async with _lock:
        with _exclusive():
            await _ensure_repo(checked["url"], checked["branch"])
            settings = load_settings()
            settings["remote"] = checked["url"]
            settings["branch"] = checked["branch"]
            _save_settings(settings)
    return checked


# ---------------------------------------------------------------------------
# Encryption key
# ---------------------------------------------------------------------------


async def _recipient_of(identity_text: str) -> str:
    with tempfile.TemporaryDirectory(prefix="condor-key-") as d:
        p = Path(d) / "k"
        p.write_text(identity_text)
        p.chmod(0o600)
        code, out, _ = await _run("age-keygen", "-y", str(p))
    if code != 0 or not out.strip().startswith("age1"):
        raise ValueError("Not a valid age private key")
    return out.strip()


async def key_info() -> dict[str, Any]:
    info: dict[str, Any] = {"path": str(KEY_FILE), "exists": KEY_FILE.is_file()}
    if info["exists"]:
        try:
            info["recipient"] = await _recipient_of(KEY_FILE.read_text())
        except ValueError:
            info["recipient"] = None
            info["invalid"] = True
    return info


async def ensure_key() -> str:
    """The public key (recipient); generates the key pair on first use."""
    if not KEY_FILE.is_file():
        KEY_FILE.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(KEY_FILE.parent, 0o700)
        code, out, err = await _run("age-keygen", "-o", str(KEY_FILE))
        if code != 0:
            raise RuntimeError(f"age-keygen failed: {(err or out).strip()[:200]}")
        KEY_FILE.chmod(0o600)
    return await _recipient_of(KEY_FILE.read_text())


def read_private_key() -> str:
    if not KEY_FILE.is_file():
        raise FileNotFoundError("No backup key yet: it is created by the first backup")
    return KEY_FILE.read_text()


async def import_key(text: str, replace: bool = False) -> dict[str, Any]:
    """Install a private key (to restore on a new host). Keeps the old one as .bak."""
    lines = [ln.strip() for ln in (text or "").splitlines()]
    secret = next((ln for ln in lines if ln.startswith("AGE-SECRET-KEY-")), None)
    if not secret:
        raise ValueError("No AGE-SECRET-KEY-… line found")
    recipient = await _recipient_of(secret + "\n")
    if KEY_FILE.is_file():
        current = await key_info()
        if current.get("recipient") == recipient:
            return {"recipient": recipient, "changed": False}
        if not replace:
            raise ValueError(
                "A different key is installed. Replacing it makes the backups "
                "encrypted with it unreadable unless you kept it: confirm the replacement."
            )
        shutil.copy2(
            KEY_FILE, KEY_FILE.with_name(f"{KEY_FILE.name}.{int(time.time())}.bak")
        )
    KEY_FILE.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(KEY_FILE.parent, 0o700)
    tmp = KEY_FILE.with_suffix(".tmp")
    tmp.write_text(f"# imported: {_now()}\n# public key: {recipient}\n{secret}\n")
    tmp.chmod(0o600)
    tmp.replace(KEY_FILE)
    return {"recipient": recipient, "changed": True}


async def _encrypt(src: Path, dest: Path, recipient: str) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".tmp")
    code, out, err = await _run(
        "age", "-r", recipient, "-o", str(tmp), str(src), timeout=RUN_TIMEOUT
    )
    if code != 0:
        tmp.unlink(missing_ok=True)
        raise RuntimeError(f"age encryption failed: {(err or out).strip()[:200]}")
    tmp.replace(dest)


async def _decrypt(src: Path, dest: Path) -> None:
    if not KEY_FILE.is_file():
        raise RuntimeError(
            f"No private key at {KEY_FILE}: import it (Settings → Backup) to restore "
            "encrypted components"
        )
    code, out, err = await _run(
        "age", "-d", "-i", str(KEY_FILE), "-o", str(dest), str(src), timeout=RUN_TIMEOUT
    )
    if code != 0:
        raise RuntimeError(
            f"Cannot decrypt {src.name} (wrong key?): {(err or out).strip()[:200]}"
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
    code, out, err = await _run("git", *args, cwd=REPO, timeout=120)
    return code, (out or err).strip()


async def _schedule() -> str | None:
    code, out, _ = await _run("crontab", "-l")
    if code != 0:
        return None
    for line in out.splitlines():
        if CRON_MARKER in line and not line.lstrip().startswith("#"):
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


def _read_manifest(root: Path) -> dict[str, Any]:
    try:
        return json.loads((root / MANIFEST).read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


async def status() -> dict[str, Any]:
    """Everything the tab and the Telegram card show."""
    settings = load_settings()
    repo: dict[str, Any] = {"path": str(REPO), "exists": (REPO / ".git").is_dir()}
    if repo["exists"]:
        code, remote = await _git("remote", "get-url", "origin")
        code_l, last = await _git("log", "-1", "--format=%h%x1f%cI%x1f%s")
        repo["remote"] = remote if code == 0 and remote else None
        if code_l == 0 and last:
            h, iso, subject = (last.split("\x1f") + ["", ""])[:3]
            repo["last_commit"] = {"hash": h, "date": iso, "subject": subject}
        code, ahead = await _git(
            "rev-list", "--count", f"origin/{settings['branch']}..HEAD"
        )
        repo["unpushed"] = int(ahead) if code == 0 and ahead.isdigit() else None
    repo["branch"] = settings["branch"]
    comps = components()
    entries = _read_manifest(REPO).get("components", {})
    sizes = await asyncio.to_thread(
        lambda: {k: _component_size(c) for k, c in comps.items()}
    )
    lines = log_tail(400)
    return {
        "repo": repo,
        "settings": settings,
        "components": [
            {
                "key": c.key,
                "label": c.label,
                "description": c.description,
                "kind": c.kind,
                "default": c.default,
                "enabled": settings["components"][c.key],
                "restorable": c.restorable,
                "restore_note": c.restore_note,
                "size": sizes[c.key],
                "last_backup": (entries.get(c.key) or {}).get("updated"),
            }
            for c in comps.values()
        ],
        "key": await key_info(),
        "tools": {
            "age": shutil.which("age") is not None,
            "gh": shutil.which("gh") is not None,
        },
        "archives_dir": str(ARCHIVES),
        "archives": list_archives(),
        "log_path": str(LOG),
        "last_result": _last_result(lines),
        "schedule": describe_schedule(await _schedule()),
        "running": _is_running(),
    }


# ---------------------------------------------------------------------------
# Backup
# ---------------------------------------------------------------------------


def _append_log(text: str) -> None:
    ARCHIVES.mkdir(parents=True, exist_ok=True)
    with LOG.open("a") as f:
        f.write(text if text.endswith("\n") else text + "\n")


async def _ensure_repo(url: str | None, branch: str) -> None:
    """Create the repository if missing; point ``origin`` at ``url`` when given."""
    if not (REPO / ".git").is_dir():
        REPO.mkdir(parents=True, exist_ok=True)
        code, out = await _git("init", "-q", "-b", branch)
        if code != 0:
            raise RuntimeError(f"git init failed: {out[:200]}")
    if url:
        code, current = await _git("remote", "get-url", "origin")
        if code != 0:
            await _git("remote", "add", "origin", url)
        elif current != url:
            await _git("remote", "set-url", "origin", url)


async def _sync_plain(src: Path, dest: Path, excludes: tuple[str, ...]) -> None:
    if src.is_dir():
        dest.mkdir(parents=True, exist_ok=True)
        args = ["rsync", "-a", "--checksum", "--delete", "--delete-excluded"]
        for pat in excludes:
            args += ["--exclude", pat]
        code, out, err = await _run(*args, f"{src}/", f"{dest}/", timeout=RUN_TIMEOUT)
        if code != 0:
            raise RuntimeError(f"rsync {src} failed: {(err or out).strip()[:200]}")
    elif src.is_file():
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dest)


async def _pg_dump(dest: Path) -> bytes:
    code, out, err = await _run(
        "docker", "exec", PG_CONTAINER, "pg_dump", "-U", PG_USER,
        "--no-owner", "--clean", "--if-exists", PG_DB,
        timeout=RUN_TIMEOUT, binary=True,
    )  # fmt: skip
    if code != 0 or not out:
        raise RuntimeError(f"pg_dump failed: {err.strip()[:200]}")
    with gzip.GzipFile(dest, "wb", mtime=0) as f:
        f.write(out)
    return out


async def _export_component(
    comp: Component, root: Path, recipient: str, prev: dict[str, Any], tmp: Path
) -> tuple[str, dict[str, Any]]:
    """Write ``comp`` into the repo-layout tree at ``root``.

    Returns a one-line summary and the component's manifest entry.
    """
    if comp.kind == "plain":
        for s in comp.sources:
            await _sync_plain(s.path, root / s.rel, comp.excludes)
        return "copied", {"updated": _now()}
    blob = root / ENCRYPTED_DIR / comp.blob_name
    if comp.special == "pg_dump":
        plain = tmp / f"{comp.key}.sql.gz"
        dump = await _pg_dump(plain)
        digest = hashlib.sha256(dump).hexdigest()
        summary = f"dumped {len(dump) / 1e6:.1f} MB"
    else:
        digest = await asyncio.to_thread(_content_hash, comp)
        plain = tmp / f"{comp.key}.tar.gz"
        summary = "packed"
    if (
        blob.is_file()
        and prev.get("hash") == digest
        and prev.get("recipient") == recipient
    ):
        plain.unlink(missing_ok=True)
        return "unchanged", prev
    if not comp.special:

        def _pack() -> None:
            with tarfile.open(plain, "w:gz") as tar:
                for s in comp.sources:
                    if s.path.exists():
                        tar.add(
                            s.path,
                            arcname=s.rel,
                            filter=_tar_filter(s.rel, comp.excludes),
                        )

        await asyncio.to_thread(_pack)
    await _encrypt(plain, blob, recipient)
    plain.unlink(missing_ok=True)
    return f"{summary}, encrypted", {
        "updated": _now(),
        "hash": digest,
        "recipient": recipient,
    }


def _secret_hits(root: Path, comps: list[Component]) -> list[str]:
    hits = []
    for comp in comps:
        if comp.kind != "plain":
            continue
        for s in comp.sources:
            for rel, p in _iter_files(root / s.rel, ()):
                try:
                    data = p.read_bytes()
                except OSError:
                    continue
                if b"\0" in data[:8192]:
                    continue  # binary
                if SECRET_RE.search(data.decode(errors="replace")):
                    hits.append(str(Path(s.rel) / rel) if rel else s.rel)
    return hits


def _write_archive(path: Path, tree: Path, archive_comps: list[Component]) -> None:
    """Tar ``tree`` (minus .git) plus the archive-only components' live files."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with tarfile.open(tmp, "w:gz") as tar:
        for child in sorted(tree.iterdir()):
            if child.name != ".git":
                tar.add(child, arcname=child.name)
        for comp in archive_comps:
            for s in comp.sources:
                if s.path.exists():
                    arc = f"{ARCHIVE_ONLY_DIR}/{s.rel}"
                    tar.add(s.path, arcname=arc, filter=_tar_filter(arc, comp.excludes))
    tmp.chmod(0o600)
    tmp.replace(path)


def _prune_archives() -> None:
    cutoff = time.time() - KEEP_DAILY_DAYS * 86400
    for a in list_archives():
        if a["kind"] == "daily" and a["mtime"] < cutoff:
            (ARCHIVES / a["name"]).unlink(missing_ok=True)
    for a in [a for a in list_archives() if a["kind"] == "safety"][KEEP_SAFETY:]:
        (ARCHIVES / a["name"]).unlink(missing_ok=True)


async def _do_backup(out: list[str]) -> bool:
    settings = load_settings()
    comps = components()
    selected = [comps[k] for k, on in settings["components"].items() if on]
    if not selected:
        raise RuntimeError("No component selected")
    for tool in ("age", "age-keygen", "rsync", "git"):
        if not shutil.which(tool):
            raise RuntimeError(f"'{tool}' is not installed")
    recipient = await ensure_key()
    await _ensure_repo(settings["remote"], settings["branch"])
    entries = _read_manifest(REPO).get("components", {})
    failed = False
    with tempfile.TemporaryDirectory(prefix="condor-backup-") as tmpd:
        os.chmod(tmpd, 0o700)
        for comp in selected:
            if comp.kind == "archive":
                continue
            try:
                summary, entry = await _export_component(
                    comp, REPO, recipient, entries.get(comp.key, {}), Path(tmpd)
                )
            except Exception as e:  # one component failing must not stop the others
                failed = True
                out.append(f"{comp.key}: FAILED {str(e)[:300]}")
            else:
                entries[comp.key] = entry
                out.append(f"{comp.key}: {summary}")
    manifest = {"version": 2, "recipient": recipient, "components": entries}
    (REPO / MANIFEST).write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")

    hits = _secret_hits(REPO, selected)
    if hits:
        out.append(
            "possible secret in plain files, nothing committed: " + ", ".join(hits[:10])
        )
        return False

    await _git(
        "add", "-A", "--force", "."
    )  # a .gitignore inside a source must not hide files
    code, _ = await _git("diff", "--cached", "--quiet")
    if code != 0:
        # A fresh repository on a host with no git identity still has to commit.
        has_id, _ = await _git("config", "user.email")
        ident = (
            ()
            if has_id == 0
            else (
                "-c",
                "user.name=Condor backup",
                "-c",
                "user.email=condor-backup@localhost",
            )
        )
        code, msg = await _git(*ident, "commit", "-q", "-m", f"backup {_now()}")
        if code != 0:
            out.append(f"commit failed: {msg[:200]}")
            return False
        out.append("committed")
    else:
        out.append("nothing changed in the repository")
    code, remote = await _git("remote", "get-url", "origin")
    if code == 0:
        code, msg = await _git(
            "push", "-q", "origin", f"HEAD:refs/heads/{settings['branch']}"
        )
        if code != 0:
            out.append(f"condor-backup: push failed (local commit kept): {msg[:300]}")
            failed = True
        else:
            out.append(f"pushed to {remote} ({settings['branch']})")
    else:
        out.append("no remote configured: local commit only")

    archive_comps = [c for c in selected if c.kind == "archive"]
    name = f"condor-config-{time.strftime('%Y%m%d')}.tar.gz"
    await asyncio.to_thread(_write_archive, ARCHIVES / name, REPO, archive_comps)
    await asyncio.to_thread(_prune_archives)
    out.append(f"archive {name} written")
    return not failed


async def run_backup(trigger: str) -> dict[str, Any]:
    """Back up the selected components now. ``trigger`` (e.g. ``web:7``) is logged."""
    if _lock.locked():
        raise RuntimeError("A backup or restore is already running")
    async with _lock:
        with _exclusive():
            started = _now()
            out: list[str] = []
            try:
                ok = await _do_backup(out)
            except Exception as e:
                ok = False
                out.append(f"error: {str(e)[:300]}")
            out.append(f"condor-backup: {'ok' if ok else 'failed'} {_now()}")
            _append_log(f"--- backup ({trigger}) {started}\n" + "\n".join(out))
            return {"ok": ok, "code": 0 if ok else 1, "output": out[-60:]}


# ---------------------------------------------------------------------------
# Restore
# ---------------------------------------------------------------------------


def _source_root(source: str, tmp: Path) -> Path:
    """Repo-layout tree to restore from."""
    if source == "latest":
        if not REPO.is_dir():
            raise LookupError(f"No backup found in {REPO}")
        return REPO
    if source not in {a["name"] for a in list_archives()}:
        raise LookupError(f"Unknown archive '{source}'")
    root = tmp / "src"
    root.mkdir()
    with tarfile.open(ARCHIVES / source, "r:gz") as tar:
        tar.extractall(root, filter="data")
    # Safety archives from before components existed hold agents/ at the top.
    if (root / "agents").is_dir() and not (root / "condor" / "agents").exists():
        (root / "condor").mkdir(exist_ok=True)
        (root / "agents").rename(root / "condor" / "agents")
    return root


def _available(comp: Component, root: Path) -> bool:
    if comp.kind == "encrypted":
        return (root / ENCRYPTED_DIR / comp.blob_name).is_file()
    base = root / ARCHIVE_ONLY_DIR if comp.kind == "archive" else root
    return any((base / s.rel).exists() for s in comp.sources)


async def _copy_back(src: Path, live: Path) -> None:
    """Copy a backed-up file/dir over the live one, without deleting anything."""
    if src.is_dir():
        live.mkdir(parents=True, exist_ok=True)
        code, out, err = await _run(
            "rsync", "-a", "--checksum", f"{src}/", f"{live}/", timeout=RUN_TIMEOUT
        )
        if code != 0:
            raise RuntimeError(f"rsync failed: {(err or out).strip()[:300]}")
    elif src.is_file():
        live.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, live)


async def _restore_component(comp: Component, root: Path, tmp: Path) -> None:
    if comp.kind in ("plain", "archive"):
        base = root / ARCHIVE_ONLY_DIR if comp.kind == "archive" else root
        for s in comp.sources:
            await _copy_back(base / s.rel, s.path)
        return
    plain = tmp / f"{comp.key}.tar.gz"
    await _decrypt(root / ENCRYPTED_DIR / comp.blob_name, plain)
    out = tmp / f"{comp.key}-x"
    out.mkdir()

    def _extract() -> None:
        with tarfile.open(plain, "r:gz") as tar:
            tar.extractall(out, filter="data")

    try:
        await asyncio.to_thread(_extract)
        plain.unlink(missing_ok=True)
        for s in comp.sources:
            await _copy_back(out / s.rel, s.path)
    finally:
        shutil.rmtree(out, ignore_errors=True)


async def _safety_archive(comps: list[Component], tmp: Path) -> Path:
    """Archive what a restore is about to overwrite, in the backup layout."""
    recipient = await ensure_key()
    root = tmp / "safety"
    root.mkdir()
    entries = {}
    for comp in comps:
        if comp.kind in ("plain", "encrypted"):
            _, entries[comp.key] = await _export_component(
                comp, root, recipient, {}, tmp
            )
    (root / MANIFEST).write_text(
        json.dumps(
            {"version": 2, "recipient": recipient, "components": entries}, indent=2
        )
    )
    path = ARCHIVES / f"pre-restore-{time.strftime('%Y%m%d-%H%M%S')}.tar.gz"
    await asyncio.to_thread(
        _write_archive, path, root, [c for c in comps if c.kind == "archive"]
    )
    return path


async def restore(
    source: str, trigger: str, keys: list[str] | None = None
) -> dict[str, Any]:
    """Restore ``keys`` (default: every restorable component the source holds)."""
    comps = components()
    if keys is not None:
        unknown = [k for k in keys if k not in comps]
        if unknown:
            raise LookupError(f"Unknown component(s): {', '.join(unknown)}")
        if not keys:
            raise LookupError("No component selected")
    if _lock.locked():
        raise RuntimeError("A backup or restore is already running")
    async with _lock:
        with (
            _exclusive(),
            tempfile.TemporaryDirectory(prefix="condor-restore-") as tmpd,
        ):
            tmp = Path(tmpd)
            os.chmod(tmp, 0o700)
            root = await asyncio.to_thread(_source_root, source, tmp)
            wanted = (
                [comps[k] for k in keys] if keys is not None else list(comps.values())
            )
            skipped: dict[str, str] = {}
            todo = []
            for comp in wanted:
                if not comp.restorable:
                    skipped[comp.key] = comp.restore_note or "not restorable from here"
                elif not _available(comp, root):
                    skipped[comp.key] = "not in this backup"
                else:
                    todo.append(comp)
            if not todo:
                raise LookupError(
                    "Nothing to restore: "
                    + "; ".join(f"{k}: {v}" for k, v in skipped.items())
                )
            if any(c.kind == "encrypted" for c in todo) and not KEY_FILE.is_file():
                raise RuntimeError(
                    f"No private key at {KEY_FILE}: import it before restoring "
                    "encrypted components"
                )
            safety = await _safety_archive(todo, tmp)
            restored, errors = [], {}
            for comp in todo:
                try:
                    await _restore_component(comp, root, tmp)
                    restored.append(comp.key)
                except Exception as e:
                    errors[comp.key] = str(e)[:300]
        notes = sorted(
            {c.restore_note for c in todo if c.restore_note and c.key in restored}
        )
        _append_log(
            f"--- restore from {source} ({trigger}) {_now()}: "
            f"restored {', '.join(restored) or 'nothing'}"
            + (f"; FAILED {errors}" if errors else "")
            + f"; previous state saved to {safety.name}"
        )
        if errors and not restored:
            raise RuntimeError("; ".join(f"{k}: {v}" for k, v in errors.items()))
        return {
            "ok": not errors,
            "source": source,
            "safety_archive": safety.name,
            "restored": restored,
            "skipped": skipped,
            "errors": errors,
            "notes": notes,
        }


# ---------------------------------------------------------------------------
# CLI (cron)
# ---------------------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m condor.backup")
    sub = parser.add_subparsers(dest="cmd", required=True)
    run = sub.add_parser("run", help="back up the selected components")
    run.add_argument("--trigger", default="cron")
    sub.add_parser("status", help="print the status as JSON")
    args = parser.parse_args(argv)
    if args.cmd == "status":
        print(json.dumps(asyncio.run(status()), indent=2, default=str))
        return 0
    try:
        result = asyncio.run(run_backup(args.trigger))
    except RuntimeError as e:
        print(f"condor-backup: {e}", file=sys.stderr)
        return 1
    if not result["ok"]:
        print("\n".join(result["output"]), file=sys.stderr)
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
