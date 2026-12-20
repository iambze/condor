"""An ACP tool call is dispatched on its wire name, not its display title.

claude-agent-acp sends an MCP call with two names: ``name`` is the wire name
(``mcp__mcp-hummingbot__create_position_executor``) and ``title`` is a label for
people (``mcp-hummingbot: create_position_executor``). Condor used to read only
the title, so the danger list, the risk gate and the action log all saw an
unknown tool. Live result: a delegation that opened a position left no deed, so
the dashboard showed its executor as "Owner Unknown".
"""

from __future__ import annotations

import json

import pytest

from condor import paths
from condor.acp.client import (
    ToolCallEvent,
    ToolCallUpdate,
    fold_tool_call_event,
    normalize_tool_call,
)
from condor.agents import deeds
from condor.agents.actions import actions_from_tool_calls, read_actions
from condor.agents.deed_index import build_deed_index, reset_deed_index_cache
from condor.agents.fleet_map import reset_fleet_map_cache
from condor.runtime import danger

USER = 4242
WIRE = "mcp__mcp-hummingbot__create_position_executor"
TITLE = "mcp-hummingbot: create_position_executor"
ARGS = {
    "connector_name": "hyperliquid_perpetual",
    "trading_pair": "WLD-USD",
    "side": 1,
    "amount": 134.4,
    "controller_id": "hyperliquid_scanner.delegation_task-1",
}


@pytest.fixture(autouse=True)
def _fresh(monkeypatch, tmp_path):
    monkeypatch.setenv("CONDOR_AGENTS_ROOT", str(tmp_path))
    monkeypatch.setattr(
        "condor.runtime.loops.get_supervisor",
        lambda: type("S", (), {"all": staticmethod(dict)})(),
    )
    reset_fleet_map_cache()
    reset_deed_index_cache()
    yield
    reset_fleet_map_cache()
    reset_deed_index_cache()


def _wire_payload() -> dict:
    """The shape claude-agent-acp 0.117 sends for an MCP tool call."""
    return {
        "toolCallId": "t1",
        "sessionUpdate": "tool_call",
        "name": WIRE,
        "rawInput": ARGS,
        "status": "pending",
        "title": TITLE,
        "kind": "other",
    }


# ── The gate ──


def test_normalize_prefers_the_wire_name_over_the_display_title():
    call = normalize_tool_call(_wire_payload())
    assert call["tool"] == WIRE
    assert call["title"] == TITLE, "the label people read is left alone"


def test_a_live_mcp_order_is_dangerous_to_the_gate():
    call = normalize_tool_call(_wire_payload())
    assert danger.tool_call_name(call) == "create_position_executor"
    assert danger.is_dangerous_tool_call(call)
    assert danger.is_mutating_tool_call(call)


@pytest.mark.parametrize(
    "title,expected",
    [
        (TITLE, "create_position_executor"),
        ("mcp-hummingbot: stop_executor", "stop_executor"),
        ("condor: run_code", "run_code"),
        ("Read", "Read"),
        ("`ls -la`", "`ls -la`"),
        ("Fetch: https://example.com", "Fetch: https://example.com"),
    ],
)
def test_a_title_only_record_still_resolves_the_mcp_tool(title, expected):
    """A record that kept only the title must not read as a harmless tool."""
    assert danger.tool_call_name({"tool": title}) == expected


def test_a_title_only_order_is_still_dangerous():
    assert danger.is_dangerous_tool_call({"tool": TITLE, "input": ARGS})


# ── The fold and the action log ──


def _folded() -> list[dict]:
    tc_map: dict[str, dict] = {}
    fold_tool_call_event(
        tc_map,
        ToolCallEvent(
            tool_call_id="t1", title=TITLE, status="pending", input={}, tool=WIRE
        ),
    )
    fold_tool_call_event(
        tc_map,
        ToolCallUpdate(tool_call_id="t1", status="completed", input=ARGS),
    )
    return list(tc_map.values())


def test_the_fold_keeps_the_title_for_display_and_the_wire_name_for_dispatch():
    (tc,) = _folded()
    assert tc["name"] == TITLE
    assert tc["tool"] == WIRE


def test_a_folded_order_is_recorded_in_the_action_log():
    (row,) = actions_from_tool_calls(_folded(), tick=0, at=0.0)
    assert row.tool == "create_position_executor"
    assert row.ok is True


def test_a_title_only_fold_is_still_recorded():
    """Records written before the fix carry only the title under ``name``."""
    calls = [{"name": TITLE, "status": "completed", "input": ARGS}]
    (row,) = actions_from_tool_calls(calls, tick=0, at=0.0)
    assert row.tool == "create_position_executor"


# ── The owner the dashboard shows ──


def test_a_delegation_that_opened_an_executor_owns_its_tag():
    owner = deeds.for_delegation(USER, "task-1", "hyperliquid_scanner")
    directory = paths.delegation_dir(USER, "task-1")
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "status.json").write_text(
        json.dumps({"task_id": "task-1", "agent_slug": "hyperliquid_scanner"})
    )

    deeds.record_deeds(owner, _folded())
    assert read_actions(directory), "the open is on record"
    reset_deed_index_cache()

    tags = build_deed_index().tags
    assert tags == {"hyperliquid_scanner.delegation": [deeds.attribution_tag(owner)]}
    assert deeds.attribution_tag(owner) == ARGS["controller_id"]


def test_a_delegation_without_a_status_record_falls_back_to_condor():
    deeds.record_direct(
        deeds.for_delegation(USER, "task-2", "x"),
        verb="create_position_executor",
        summary="Open",
    )
    reset_deed_index_cache()
    assert build_deed_index().tags == {
        "condor.delegation": ["condor.delegation_task-2"]
    }
