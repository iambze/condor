"""The dashboard's button for the fork's ``fork/sync-upstream.sh``.

The script itself is the fork's; what is held still here is the wrapper: it
only exists where the script does, it records how a run ended even across a
Condor restart, it refuses an apply that the script would refuse only after
ten minutes of tests, and a successful apply owes the same relaunch an engine
update does.
"""

from __future__ import annotations

import asyncio
import subprocess

import pytest

from condor.updates import fork_sync
from condor.updates import run as run_mod


def _git(*args, cwd):
    subprocess.run(
        ["git", *args],
        cwd=cwd,
        check=True,
        capture_output=True,
        env={
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@t",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@t",
            "PATH": "/usr/bin:/bin",
        },
    )


@pytest.fixture
def repo(tmp_path, monkeypatch):
    d = tmp_path / "condor"
    d.mkdir()
    _git("init", "-q", "-b", "deploy/local", cwd=d)
    (d / "fork").mkdir()
    (d / "README").write_text("x\n")
    _git("add", "-A", cwd=d)
    _git("commit", "-qm", "c0", cwd=d)
    monkeypatch.setattr(fork_sync, "repo_dir", lambda: str(d))
    monkeypatch.setattr(fork_sync, "_task", None)
    monkeypatch.setattr(run_mod, "_current", None)
    monkeypatch.setattr(run_mod, "_relaunch", None)
    return d


def _script(repo, body: str) -> None:
    p = repo / "fork" / "sync-upstream.sh"
    p.write_text("#!/usr/bin/env bash\n" + body + "\n")
    _git("add", "-A", cwd=repo)
    _git("commit", "-qm", "script", cwd=repo)


async def _finish():
    task = fork_sync._task
    if task is not None:
        await asyncio.wait_for(task, timeout=20)


def test_absent_without_the_script(repo):
    assert fork_sync.status() == {"available": False, "run": None}


@pytest.mark.asyncio
async def test_a_check_runs_the_script_and_keeps_its_output(repo):
    _script(repo, 'echo "args:[$*]"; echo "check passed"')

    state, error = await fork_sync.start("check")
    assert error is None and state["state"] == "running"
    await _finish()

    st = fork_sync.status()
    assert st["available"] is True
    run = st["run"]
    assert run["state"] == "succeeded" and run["rc"] == 0
    assert "args:[]" in run["log_tail"]
    assert "check passed" in run["log_tail"]
    # A check moves nothing, so nothing is owed.
    assert run_mod.relaunch_pending() is None


@pytest.mark.asyncio
async def test_a_failing_script_is_reported_with_its_code(repo):
    _script(repo, 'echo "CONFLICT stack/03-host"; exit 1')

    await fork_sync.start("check")
    await _finish()

    run = fork_sync.status()["run"]
    assert run["state"] == "failed" and run["rc"] == 1
    assert "code 1" in run["error"]
    assert "CONFLICT" in run["log_tail"]


@pytest.mark.asyncio
async def test_apply_passes_its_flags(repo):
    _script(repo, 'echo "args:[$*]"')

    await fork_sync.start("apply", push=True)
    await _finish()

    run = fork_sync.status()["run"]
    assert "args:[--apply --push]" in run["log_tail"]
    assert run["push"] is True


@pytest.mark.asyncio
async def test_a_successful_apply_that_moved_the_code_owes_a_relaunch(
    repo, monkeypatch
):
    # The "rebuild": a new commit on the running branch.
    _script(
        repo,
        "echo y > moved.txt; git add moved.txt; git -c user.name=t -c user.email=t@t commit -qm moved",
    )

    async def _deps():
        return True, "synced"

    async def _no_build(a, b):
        return False

    monkeypatch.setattr(fork_sync.updater, "install_dependencies", _deps)
    monkeypatch.setattr(fork_sync.updater, "frontend_needs_build", _no_build)

    state, _ = await fork_sync.start("apply")
    await _finish()

    run = fork_sync.status()["run"]
    assert run["state"] == "succeeded"
    assert run["target_commit"] and run["target_commit"] != run["from_commit"]
    assert [p["step"] for p in run["post"]] == ["deps"]
    pending = run_mod.relaunch_pending()
    assert pending and pending["run_id"] == state["id"]
    assert pending["branch"] == "deploy/local"


@pytest.mark.asyncio
async def test_apply_is_refused_on_a_dirty_checkout(repo):
    _script(repo, "echo never")
    (repo / "README").write_text("edited\n")

    state, error = await fork_sync.start("apply")
    assert state is None
    assert "uncommitted" in error
    # A check is still fine: it works in a scratch worktree.
    state, error = await fork_sync.start("check")
    assert error is None
    await _finish()


@pytest.mark.asyncio
async def test_a_second_start_returns_the_run_in_flight(repo):
    _script(repo, "sleep 2")

    first, _ = await fork_sync.start("check")
    second, error = await fork_sync.start("apply")
    assert error is None and second["id"] == first["id"]
    await fork_sync.cancel()
    await _finish()
    assert fork_sync.status()["run"]["state"] == "cancelled"


@pytest.mark.asyncio
async def test_unknown_mode_is_refused(repo):
    _script(repo, "true")
    state, error = await fork_sync.start("rebase-everything")
    assert state is None and "Unknown mode" in error


def test_a_run_outlives_a_restart_through_its_exit_code_file(repo):
    """Condor restarted mid-run: no task watches it, the rc file tells."""
    _script(repo, "true")
    fork_sync._write_state(
        {"id": "x", "mode": "check", "state": "running", "pid": 0, "post": []}
    )
    fork_sync._rc_path().write_text("0\n")

    assert fork_sync.status()["run"]["state"] == "succeeded"

    fork_sync._write_state(
        {"id": "y", "mode": "check", "state": "running", "pid": 0, "post": []}
    )
    fork_sync._rc_path().unlink()
    run = fork_sync.status()["run"]
    assert run["state"] == "failed" and "interrupted" in run["error"]
