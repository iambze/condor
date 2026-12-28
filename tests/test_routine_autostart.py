import asyncio
import json

from condor import routine_autostart as ra


class FakeStore:
    def __init__(self, running=()):
        self.running = list(running)
        self.started = []

    def list_instances(self):
        return self.running

    async def start_continuous(self, routine, config, server, user_id, **kw):
        self.started.append((routine, config, server, user_id))
        return "iid1"


def _run(tmp_path, entries, store, monkeypatch):
    f = tmp_path / "a.json"
    f.write_text(json.dumps(entries))
    monkeypatch.setattr("condor.routine_store.get_routine_store", lambda: store)
    return asyncio.run(ra.start_autostart_routines(f))


def test_starts_enabled_entry(tmp_path, monkeypatch):
    s = FakeStore()
    e = [{"routine": "a/r", "server_name": "local", "user_id": 5}]
    assert _run(tmp_path, e, s, monkeypatch) == 1
    assert s.started == [("a/r", {}, "local", 5)]


def test_skips_disabled_and_running(tmp_path, monkeypatch):
    s = FakeStore([{"routine_name": "a/r", "status": "running", "config": {}}])
    e = [{"routine": "a/r"}, {"routine": "b/r", "enabled": False}]
    assert _run(tmp_path, e, s, monkeypatch) == 0 and not s.started


def test_missing_file(tmp_path):
    assert asyncio.run(ra.start_autostart_routines(tmp_path / "none.json")) == 0
