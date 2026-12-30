"""Run the fork's ``fork/sync-upstream.sh`` from the dashboard.

On a fork, Condor runs a local branch (``deploy/local``) rebuilt from an
ordered patch stack on top of upstream, so the engine's fast-forward has
nothing to move to. The update path there is the fork's own script; this
module starts it, keeps a durable record of the run, and reads its log back.

Only present when the script is: on a plain upstream checkout
:func:`available` is False and the surfaces show nothing.

The script runs in its own session so it outlives a Condor restart. Its exit
code goes to a file next to the log, which is how a process that was restarted
mid-run still learns how it ended. After a successful ``--apply`` the same
post-steps as an engine update run (deps, dashboard build) and the relaunch is
recorded, so the banner offers it exactly as it does after an update.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import time
import uuid
from pathlib import Path
from typing import Any

from condor import paths
from condor.fsutil import atomic_write_json
from utils import updater

log = logging.getLogger(__name__)

SCRIPT_REL = "fork/sync-upstream.sh"
MODES = ("check", "apply")
LOG_TAIL_LINES = 80

_task: asyncio.Task | None = None
_proc: asyncio.subprocess.Process | None = None
_lock = asyncio.Lock()


def repo_dir() -> str:
    return updater.CONDOR_DIR


def script_path() -> Path:
    return Path(repo_dir()) / SCRIPT_REL


def available() -> bool:
    return script_path().is_file()


def _state_path() -> Path:
    return paths.data_dir() / "fork_sync.json"


def _log_path() -> Path:
    return paths.data_dir() / "fork_sync.log"


def _rc_path() -> Path:
    return paths.data_dir() / "fork_sync.rc"


def _read_state() -> dict[str, Any] | None:
    try:
        return json.loads(_state_path().read_text())
    except (OSError, ValueError):
        return None


def _write_state(state: dict[str, Any]) -> None:
    _state_path().parent.mkdir(parents=True, exist_ok=True)
    atomic_write_json(_state_path(), state, indent=2)


def _pid_alive(pid: int | None) -> bool:
    if not pid:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _read_rc() -> int | None:
    try:
        return int(_rc_path().read_text().strip())
    except (OSError, ValueError):
        return None


def _log_tail(lines: int = LOG_TAIL_LINES) -> str:
    try:
        text = _log_path().read_text(errors="replace")
    except OSError:
        return ""
    return "\n".join(text.splitlines()[-lines:])


def _settle(state: dict[str, Any]) -> dict[str, Any]:
    """Judge a run no task in this process is watching (Condor restarted mid-run)."""
    if state.get("state") != "running" or _task is not None:
        return state
    if _pid_alive(state.get("pid")):
        return state
    rc = _read_rc()
    state["rc"] = rc
    state["ended"] = state.get("ended") or time.time()
    if rc is None:
        state["state"] = "failed"
        state["error"] = "The run was interrupted before it finished."
    elif rc == 0:
        state["state"] = "succeeded"
        if state.get("mode") == "apply":
            state["error"] = (
                "Condor restarted during the run, so dependencies and the "
                "dashboard were not rebuilt here. Run `uv sync` and rebuild "
                "the frontend, or relaunch with `make restart`."
            )
    else:
        state["state"] = "failed"
        state["error"] = f"sync-upstream.sh exited with code {rc}."
    _write_state(state)
    return state


def status() -> dict[str, Any]:
    """What the panel shows: whether the button exists, and the last run."""
    if not available():
        return {"available": False, "run": None}
    state = _read_state()
    if state is not None:
        state = _settle(state)
        state = {**state, "log_tail": _log_tail()}
    return {"available": True, "run": state}


async def _git(*args: str) -> tuple[int, str]:
    return await updater._run_git(*args, repo_dir=repo_dir())


async def _refusal(mode: str) -> str | None:
    """Why this run must not start, or ``None``."""
    from condor.updates import run as update_run

    current = update_run.current()
    if current is not None and current.state in ("running", "restarting"):
        return "An update is already running; wait for it to finish."
    if mode == "apply":
        rc, _ = await _git("diff", "--quiet")
        rc2, _ = await _git("diff", "--cached", "--quiet")
        if rc != 0 or rc2 != 0:
            return (
                "The Condor checkout has uncommitted changes. The sync would "
                "refuse to rebuild deploy/local at the very end, after the "
                "tests — commit or stash them first."
            )
    return None


async def start(mode: str, push: bool = False, actor_user_id: int | None = None):
    """Start a run, or return the one in flight. ``(state, error)``."""
    global _task, _proc
    if mode not in MODES:
        return None, f"Unknown mode {mode!r}."
    if not available():
        return None, f"{SCRIPT_REL} is not in this checkout."

    async with _lock:
        state = _read_state()
        if state is not None:
            state = _settle(state)
            if state.get("state") == "running":
                return state, None

        why = await _refusal(mode)
        if why:
            return None, why

        args = ["--apply"] + (["--push"] if push else []) if mode == "apply" else []
        before = await updater.get_local_commit_full(repo_dir())
        log_path, rc_path = _log_path(), _rc_path()
        log_path.parent.mkdir(parents=True, exist_ok=True)
        rc_path.unlink(missing_ok=True)

        # Node lives under nvm, not on the PATH Condor inherited -- same as the
        # dashboard build. The exit code goes to a file so a restarted Condor
        # can still read how the run ended.
        wrapper = (
            'export NVM_DIR="$HOME/.nvm"; '
            '[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1; '
            'bash "$1" "${@:4}" >"$2" 2>&1; echo $? >"$3"'
        )
        env = {k: v for k, v in os.environ.items() if k != "VIRTUAL_ENV"}
        env["GIT_TERMINAL_PROMPT"] = "0"
        proc = await asyncio.create_subprocess_exec(
            "bash",
            "-c",
            wrapper,
            "sync",
            str(script_path()),
            str(log_path),
            str(rc_path),
            *args,
            cwd=repo_dir(),
            env=env,
            stdin=asyncio.subprocess.DEVNULL,
            start_new_session=True,
        )
        state = {
            "id": uuid.uuid4().hex[:12],
            "mode": mode,
            "push": bool(push and mode == "apply"),
            "args": args,
            "state": "running",
            "started": time.time(),
            "ended": None,
            "pid": proc.pid,
            "rc": None,
            "error": None,
            "from_commit": before,
            "target_commit": None,
            "post": [],
            "actor_user_id": actor_user_id,
        }
        _write_state(state)
        _proc = proc
        _task = asyncio.create_task(_watch(proc, state))
        log.info("fork sync %s started (%s), pid %s", state["id"], mode, proc.pid)
        return state, None


async def _post_apply(state: dict[str, Any]) -> None:
    """What an engine update does after moving the code, minus the fast-forward."""
    before = state.get("from_commit") or ""
    after = await updater.get_local_commit_full(repo_dir())
    state["target_commit"] = after
    if not after or after == before:
        state["post"].append({"step": "code", "ok": True, "output": "No change."})
        return

    ok, output = await updater.install_dependencies()
    state["post"].append({"step": "deps", "ok": ok, "output": output[-2000:]})
    if not ok:
        state["state"] = "failed"
        state["error"] = "The stack was rebuilt but dependencies failed to sync."
        return

    if await updater.frontend_needs_build(before, after):
        ok, output = await updater.build_frontend(before, after)
        state["post"].append({"step": "frontend", "ok": ok, "output": output[-2000:]})
        if not ok:
            state["state"] = "failed"
            state["error"] = (
                "The stack was rebuilt but the dashboard build failed; the "
                "previous bundle is still served."
            )
            return

    from condor.updates import components
    from condor.updates import run as update_run

    branch = await updater.get_current_branch(repo_dir())
    update_run.note_relaunch(state["id"], before, after, branch)
    components.invalidate()


async def _watch(proc: asyncio.subprocess.Process, state: dict[str, Any]) -> None:
    global _task, _proc
    try:
        await proc.wait()
        disk = _read_state()
        if disk and disk.get("id") == state["id"] and disk.get("state") == "cancelled":
            state.update(state="cancelled", error=disk.get("error"))
        rc = _read_rc()
        if rc is None:
            rc = proc.returncode
        state["rc"] = rc
        if state.get("state") == "cancelled":
            pass
        elif rc == 0:
            state["state"] = "succeeded"
            if state["mode"] == "apply":
                await _post_apply(state)
        else:
            state["state"] = "failed"
            state["error"] = f"sync-upstream.sh exited with code {rc}."
    except Exception as e:  # pragma: no cover - defensive
        log.exception("fork sync watcher failed")
        state["state"] = "failed"
        state["error"] = str(e)
    finally:
        state["ended"] = time.time()
        _write_state(state)
        _task = None
        _proc = None
        try:
            from condor.updates import components

            components.invalidate()
        except Exception:
            pass


async def cancel() -> dict[str, Any] | None:
    """Stop the run in flight (its whole process group)."""
    state = _read_state()
    if state is None or state.get("state") != "running":
        return state
    pid = state.get("pid")
    state["state"] = "cancelled"
    state["error"] = "Cancelled from the dashboard."
    state["ended"] = time.time()
    _write_state(state)
    if pid and _pid_alive(pid):
        try:
            os.killpg(os.getpgid(pid), signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass
    return state
