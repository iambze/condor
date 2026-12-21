"""Tests for the admin Host page (`/api/v1/host/*`).

The gate matters most: the page shows process command lines and can stop
hummingbot-api or Gateway, so every route answers 403 to a non-admin. The
Docker controls must refuse a name `docker ps -a` does not report — that check
is what keeps a caller-supplied string off the docker command line — and must
land in the audit log.
"""

import pytest
from starlette.testclient import TestClient

from condor import host_status
from condor.web.app import create_app
from condor.web.auth import get_current_user
from condor.web.models import WebUser

ROUTES = [
    ("get", "/api/v1/host"),
    ("get", "/api/v1/host/summary"),
    ("get", "/api/v1/host/docker/gateway/logs"),
    ("post", "/api/v1/host/docker/gateway/restart"),
]


class _CM:
    def __init__(self, admin_id):
        self.admin_id = admin_id
        self.audited = []

    def is_admin(self, user_id):
        return user_id == self.admin_id

    def get_user_role(self, user_id):
        return "user"

    def record_audit(self, action, target_type, target_id, actor_id, details=None):
        self.audited.append((action, target_id, actor_id))


@pytest.fixture()
def cm(monkeypatch):
    fake = _CM(7)
    monkeypatch.setattr("condor.web.auth.get_config_manager", lambda: fake)
    monkeypatch.setattr("condor.web.routes.host.get_config_manager", lambda: fake)
    return fake


@pytest.fixture()
def as_user():
    app = create_app()

    def _login(user_id: int):
        app.dependency_overrides[get_current_user] = lambda: WebUser(
            id=user_id, username="u", first_name="f", role="user"
        )
        return TestClient(app)

    yield _login
    app.dependency_overrides.clear()


@pytest.fixture()
def fake_docker(monkeypatch):
    """Containers `docker ps -a` reports, and a record of every docker call."""
    calls = []

    async def _docker():
        return {
            "available": True,
            "error": None,
            "containers": [{"name": "gateway"}, {"name": "hummingbot-api"}],
        }

    async def _run(*args, timeout=10.0):
        calls.append(args)
        if args[:2] == ("docker", "logs"):
            return 0, "2026-01-01T00:00:01Z b\n", "2026-01-01T00:00:00Z a\n"
        return 0, "", ""

    monkeypatch.setattr(host_status, "_docker", _docker)
    monkeypatch.setattr(host_status, "_run", _run)
    return calls


@pytest.mark.parametrize("method,path", ROUTES)
def test_every_route_refuses_a_non_admin(as_user, cm, fake_docker, method, path):
    res = getattr(as_user(999), method)(path)
    assert res.status_code == 403
    assert not fake_docker, "a docker command ran for a non-admin"


def test_snapshot_shape(as_user, cm):
    res = as_user(7).get("/api/v1/host")
    assert res.status_code == 200
    body = res.json()
    for key in (
        "host",
        "cpu",
        "memory",
        "disks",
        "io",
        "processes",
        "docker",
        "alerts",
        "status",
    ):
        assert key in body
    assert body["status"] in ("ok", "warning", "critical")


def test_summary_is_small(as_user, cm):
    body = as_user(7).get("/api/v1/host/summary").json()
    assert set(body) == {
        "ts",
        "status",
        "cpu_percent",
        "mem_percent",
        "disk_percent",
        "disk_mount",
        "alerts",
    }


def test_action_on_unknown_container_is_refused(as_user, cm, fake_docker):
    res = as_user(7).post("/api/v1/host/docker/not-a-container/stop")
    assert res.status_code == 404
    assert not [c for c in fake_docker if c[1] == "stop"]


def test_unknown_action_is_refused(as_user, cm, fake_docker):
    res = as_user(7).post("/api/v1/host/docker/gateway/rm")
    assert res.status_code == 400
    assert not fake_docker


def test_restart_runs_docker_and_is_audited(as_user, cm, fake_docker):
    res = as_user(7).post("/api/v1/host/docker/gateway/restart")
    assert res.status_code == 200
    assert ("docker", "restart", "gateway") in fake_docker
    assert cm.audited == [("docker_restart", "gateway", 7)]


def test_logs_merge_stdout_and_stderr_in_time_order(as_user, cm, fake_docker):
    body = as_user(7).get("/api/v1/host/docker/gateway/logs?tail=50").json()
    assert body["lines"] == ["2026-01-01T00:00:00Z a", "2026-01-01T00:00:01Z b"]


def test_alerts_flag_full_disk_and_stopped_container():
    snap = {
        "disks": [{"mount": "/", "percent": 95.0, "inodes_percent": 3.0}],
        "memory": {"percent": 40.0, "swap_total": 0, "swap_percent": 0.0},
        "host": {"cpu_count": 4},
        "cpu": {"load": [0.5, 0.5, 0.5]},
        "reboot": {"required": False},
        "updates": {"security": 0},
        "systemd": {"failed_units": []},
        "docker": {
            "containers": [
                {
                    "name": "gateway",
                    "state": "exited",
                    "exit_code": 1,
                    "health": None,
                    "oom_killed": False,
                }
            ]
        },
    }
    codes = {(a["level"], a["code"]) for a in host_status._alerts(snap)}
    assert ("critical", "disk") in codes
    assert ("critical", "container") in codes


def test_parse_size():
    assert host_status._parse_size("1.5GiB") == 1.5 * 1024**3
    assert host_status._parse_size("512MB") == 512e6
    assert host_status._parse_size("0B") == 0


def _quiet_snap(**over):
    snap = {
        "ts": 1_000_000.0,
        "disks": [],
        "memory": {"percent": 10.0, "swap_total": 0, "swap_percent": 0.0},
        "host": {"cpu_count": 4, "boot_time": 900_000.0},
        "cpu": {"load": [0.1, 0.1, 0.1]},
        "reboot": {"required": True, "packages": []},
        "updates": {"security": 0},
        "systemd": {"failed_units": []},
        "docker": {"containers": []},
    }
    snap.update(over)
    return snap


def test_maintenance_state_is_read_when_installed(tmp_path, monkeypatch):
    path = tmp_path / "maintenance.json"
    monkeypatch.setattr(host_status, "MAINTENANCE_STATE", path)
    assert host_status._maintenance() == {"installed": False}
    path.write_text('{"last_check": {"decision": "deferred"}}')
    assert host_status._maintenance()["installed"] is True


def test_long_deferred_reboot_and_missing_loops_raise_warnings():
    day = 86400
    snap = _quiet_snap(
        maintenance={
            "deferred_since": 1_000_000.0 - 4 * day,
            "last_post_boot": {
                "ts": 950_000.0,
                "loops_missing": ["hyperliquid_scanner/scan_and_trade"],
            },
        }
    )
    codes = {a["code"] for a in host_status._alerts(snap)}
    assert {"reboot_deferred", "loops_missing"} <= codes

    snap["maintenance"]["deferred_since"] = 1_000_000.0 - day
    snap["maintenance"]["last_post_boot"]["ts"] = 800_000.0  # a previous boot
    codes = {a["code"] for a in host_status._alerts(snap)}
    assert not {"reboot_deferred", "loops_missing"} & codes
