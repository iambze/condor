"""deploy/host-maintenance: the guarded reboot must never fire while trading."""

import importlib.util
import json
from pathlib import Path

import pytest

SCRIPT = (
    Path(__file__).resolve().parents[1]
    / "deploy/host-maintenance/condor-host-maintenance.py"
)


@pytest.fixture
def m(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location("condor_host_maintenance", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    monkeypatch.setattr(mod, "STATE_DIR", tmp_path)
    monkeypatch.setattr(mod, "STATE", tmp_path / "maintenance.json")
    monkeypatch.setattr(mod, "REBOOT_MARKER", tmp_path / "reboot-pending")
    monkeypatch.setattr(mod, "REBOOT_FLAG", tmp_path / "reboot-required")
    monkeypatch.setattr(mod, "REBOOT_PKGS", tmp_path / "reboot-required.pkgs")
    monkeypatch.setattr(mod, "APT_HISTORY", tmp_path / "history.log")
    monkeypatch.setattr(mod, "manual_updates", lambda: [])
    monkeypatch.setattr(mod, "running_restartable_loops", lambda: ["a/loop"])
    mod.sent, mod.reboots = [], []
    monkeypatch.setattr(mod, "notify", lambda text: mod.sent.append(text) or True)
    monkeypatch.setattr(
        mod.subprocess, "run", lambda args, **kw: mod.reboots.append(args)
    )
    return mod


def _state(m):
    return json.loads(m.STATE.read_text())


def test_no_reboot_needed(m):
    m.check()
    assert _state(m)["last_check"]["decision"] == "not_needed"
    assert not m.reboots and not m.sent


def test_busy_defers_and_notifies_once(m, monkeypatch):
    m.REBOOT_FLAG.touch()
    monkeypatch.setattr(
        m,
        "trading_activity",
        lambda: {"active_executors": 1, "open_positions": ["VVV-USD LONG"]},
    )
    m.check()
    m.check()
    assert _state(m)["last_check"]["decision"] == "deferred"
    assert not m.reboots
    assert len(m.sent) == 1  # second deferral the same day stays quiet


def test_api_down_never_reboots(m, monkeypatch):
    m.REBOOT_FLAG.touch()

    def boom():
        raise ConnectionError

    monkeypatch.setattr(m, "trading_activity", boom)
    m.check()
    assert _state(m)["last_check"]["decision"] == "deferred"
    assert not m.reboots


def test_idle_reboots_and_remembers_loops(m, monkeypatch):
    m.REBOOT_FLAG.touch()
    monkeypatch.setattr(
        m, "trading_activity", lambda: {"active_executors": 0, "open_positions": []}
    )
    m.check()
    assert m.reboots == [["systemctl", "reboot"]]
    assert json.loads(m.REBOOT_MARKER.read_text())["loops"] == ["a/loop"]
    assert _state(m)["last_check"]["decision"] == "rebooted"


def test_dry_run_does_not_reboot(m, monkeypatch):
    m.REBOOT_FLAG.touch()
    monkeypatch.setattr(
        m, "trading_activity", lambda: {"active_executors": 0, "open_positions": []}
    )
    m.check(dry_run=True)
    assert not m.reboots and not m.REBOOT_MARKER.exists()


def test_apt_history_merges_one_unattended_run(m):
    m.APT_HISTORY.write_text(
        "Start-Date: 2026-12-19  06:43:13\nCommandline: /usr/bin/unattended-upgrade\n"
        "Upgrade: curl:amd64 (8.1, 8.2), libcurl4t64:amd64 (8.1, 8.2)\nEnd-Date: x\n\n"
        "Start-Date: 2026-12-19  06:43:18\nCommandline: /usr/bin/unattended-upgrade\n"
        "Upgrade: perl:amd64 (5.40.1, 5.40.2)\nEnd-Date: x\n\n"
        "Start-Date: 2026-12-19  17:24:42\nCommandline: apt-get install -y -q age\n"
        "Requested-By: ubuntu (1000)\nInstall: age:amd64 (1.2)\nEnd-Date: x\n"
    )
    runs = m.recent_upgrades()
    assert runs[0] == {
        "date": "2026-12-19 17:24",
        "source": "manual",
        "packages": ["age"],
        "count": 1,
    }
    assert runs[1]["source"] == "auto"
    assert runs[1]["packages"] == ["curl", "libcurl4t64", "perl"]
