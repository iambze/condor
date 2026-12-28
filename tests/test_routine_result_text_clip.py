"""An instance read returns the whole report, and says so when it cannot.

``get_instance`` used to cut ``result_text`` to 2000 chars without a word. A
loop routine that ends its report with machine-readable lines (NOTIFY events,
a JSON handoff) lost exactly those, and the loop re-ran the routine to get
them back -- which swallowed its one-shot events.
"""

from condor.routine_store import RESULT_TEXT_MAX_CHARS, RoutineStore
from mcp_servers.condor.tools.routines import _result_payload
from routines.base import RoutineResult


def _store_with(text: str) -> tuple[RoutineStore, str]:
    store = RoutineStore()
    store._instances["inst-1"] = {"routine_name": "r", "status": "completed"}
    store._results["inst-1"] = RoutineResult(text=text)
    return store, "inst-1"


def test_a_report_longer_than_the_old_cap_comes_back_whole():
    tail = "BEST_FREE_JSON={}"
    text = "x" * 5000 + "\n" + tail
    store, iid = _store_with(text)

    entry = store.get_instance(iid)

    assert entry["result_text"] == text
    assert entry["result_text"].endswith(tail)
    assert entry["result_truncated"] is False
    assert entry["result_length"] == len(text)


def test_a_report_past_the_cap_is_flagged_not_silently_cut():
    text = "y" * (RESULT_TEXT_MAX_CHARS + 10)
    store, iid = _store_with(text)

    entry = store.get_instance(iid)

    assert len(entry["result_text"]) == RESULT_TEXT_MAX_CHARS
    assert entry["result_truncated"] is True
    assert entry["result_length"] == len(text)


def test_the_tool_payload_tells_the_caller_the_text_was_cut():
    inst = {
        "status": "completed",
        "result_text": "z" * 100,
        "result_truncated": True,
        "result_length": 25000,
    }
    payload = _result_payload("r", "inst-1", inst)

    assert payload["result"]["truncated"] is True
    assert "25000" in payload["note"]


def test_the_tool_payload_is_unchanged_when_nothing_was_cut():
    inst = {"status": "completed", "result_text": "ok", "result_truncated": False}
    payload = _result_payload("r", "inst-1", inst)

    assert "truncated" not in payload["result"]
    assert "note" not in payload
