import asyncio
import json

from condor import routine_autostart as ra


class FakeStore:
    def __init__(self, running=()):
        self.running = list(running)
        self.started = []
        self.scheduled = []

    def list_instances(self):
        return self.running

    async def start_continuous(self, routine, config, server, user_id, **kw):
        self.started.append((routine, config, server, user_id))
        return "iid1"

    async def schedule(self, routine, config, server, interval_sec, user_id=0):
        self.scheduled.append((routine, config, server, interval_sec, user_id))
        return "iid2"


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


def test_interval_entry_is_scheduled(tmp_path, monkeypatch):
    s = FakeStore()
    e = [{"routine": "a/r", "config": {"x": 1}, "interval_sec": 3600, "user_id": 5}]
    assert _run(tmp_path, e, s, monkeypatch) == 1
    assert s.scheduled == [("a/r", {"x": 1}, "local", 3600, 5)] and not s.started


def test_interval_entry_skipped_when_already_scheduled(tmp_path, monkeypatch):
    s = FakeStore([{"routine_name": "a/r", "status": "scheduled", "config": {"x": 1}}])
    e = [{"routine": "a/r", "config": {"x": 1}, "interval_sec": 3600}]
    assert _run(tmp_path, e, s, monkeypatch) == 0 and not s.scheduled
