"""Boot reconciliation waits for the web server.

A loop restarted by ``reconcile_boot`` ticks at once, and its first tick calls
the Condor MCP tools, which reach Condor through the web port. ``startup()``
used to reconcile inline, before uvicorn was even created, so tick #1 of every
restarted loop failed with "connection refused".
"""

import asyncio
import types

import pytest

import main


class _Report:
    total = 0
    orphaned_executors: list = []
    restarted: list = []


@pytest.fixture
def calls(monkeypatch):
    """Fresh ready-event per test and a recording stand-in for the supervisor."""
    from condor.runtime import loops

    ran: list[str] = []

    async def reconcile_boot():
        ran.append("reconcile")
        return _Report()

    monkeypatch.setattr(main, "_WEB_READY", asyncio.Event())
    monkeypatch.setattr(
        loops,
        "get_supervisor",
        lambda: types.SimpleNamespace(reconcile_boot=reconcile_boot),
    )
    return ran


def test_reconciliation_does_not_start_before_the_web_server_is_up(calls):
    async def scenario():
        task = asyncio.create_task(main._reconcile_boot_when_web_ready(None))
        await asyncio.sleep(0.05)
        assert calls == []  # still waiting on the web port

        main._WEB_READY.set()
        await asyncio.wait_for(task, 1)
        assert calls == ["reconcile"]

    asyncio.run(scenario())


def test_reconciliation_still_runs_if_the_web_server_never_reports_ready(
    calls, monkeypatch
):
    monkeypatch.setattr(main, "WEB_READY_TIMEOUT_SEC", 0.05)
    asyncio.run(main._reconcile_boot_when_web_ready(None))
    assert calls == ["reconcile"]


def test_ready_is_signalled_once_uvicorn_has_started(monkeypatch):
    monkeypatch.setattr(main, "_WEB_READY", asyncio.Event())
    server = types.SimpleNamespace(started=False)

    async def scenario():
        web_task = asyncio.create_task(asyncio.sleep(10))
        marker = asyncio.create_task(main._mark_web_ready(server, web_task))
        await asyncio.sleep(0.25)
        assert not main._WEB_READY.is_set()

        server.started = True
        await asyncio.wait_for(marker, 1)
        assert main._WEB_READY.is_set()
        web_task.cancel()

    asyncio.run(scenario())


def test_ready_is_signalled_if_the_web_server_dies_before_starting(monkeypatch):
    monkeypatch.setattr(main, "_WEB_READY", asyncio.Event())
    server = types.SimpleNamespace(started=False)

    async def scenario():
        web_task = asyncio.create_task(asyncio.sleep(0))
        await web_task
        await asyncio.wait_for(main._mark_web_ready(server, web_task), 1)
        assert main._WEB_READY.is_set()

    asyncio.run(scenario())
