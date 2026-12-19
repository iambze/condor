"""Tests for agent-config backups: the engine (`condor/backup.py`) and the admin
routes (`/api/v1/backup/*`).

What matters: every route is admin-only; a restore source is either "latest" or
an archive the engine lists itself (never a free path); a restore archives the
current state first and copies without deleting files the backup excludes;
runs and restores are audited.
"""

import tarfile
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from condor import backup
from condor.web.app import create_app
from condor.web.auth import get_current_user
from condor.web.models import WebUser


@pytest.fixture()
def env(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    archives = tmp_path / "archives"
    agents = tmp_path / "live" / "agents"
    (repo / "condor" / "agents" / "scanner").mkdir(parents=True)
    (repo / "condor" / "agents" / "scanner" / "loop.md").write_text("rules v3")
    (agents / "scanner" / "sessions").mkdir(parents=True)
    (agents / "scanner" / "loop.md").write_text("rules broken")
    (agents / "scanner" / "sessions" / "journal.md").write_text("keep me")
    archives.mkdir()
    script = tmp_path / "backup.sh"
    script.write_text("#!/bin/sh\necho 'condor-backup: ok 2026-12-19T03:15:00Z'\n")
    script.chmod(0o755)
    monkeypatch.setattr(backup, "REPO", repo)
    monkeypatch.setattr(backup, "ARCHIVES", archives)
    monkeypatch.setattr(backup, "AGENTS", agents)
    monkeypatch.setattr(backup, "LOG", archives / "backup.log")
    monkeypatch.setattr(backup, "SCRIPT", script)
    return {"repo": repo, "archives": archives, "agents": agents}


def _daily(archives: Path, date: str, content: str) -> str:
    src = archives.parent / f"src-{date}" / "condor" / "agents" / "scanner"
    src.mkdir(parents=True)
    (src / "loop.md").write_text(content)
    name = f"condor-config-{date}.tar.gz"
    with tarfile.open(archives / name, "w:gz") as tar:
        tar.add(src.parent.parent, arcname="condor")
    return name


# ---------------------------------------------------------------------------
# Engine
# ---------------------------------------------------------------------------


def test_last_result_reads_ok_and_failure():
    assert backup._last_result(["x", "condor-backup: ok 2026-12-19T03:15:00Z"])["ok"]
    failed = backup._last_result(
        ["condor-backup: possible secret found, nothing committed:"]
    )
    assert failed and not failed["ok"]
    # a push warning is not the run's result
    ok = backup._last_result(
        ["condor-backup: push failed (local commit kept)", "condor-backup: ok t"]
    )
    assert ok["ok"]
    assert backup._last_result([]) is None


def test_describe_schedule():
    line = "15 3 * * * /home/u/bin/condor-backup.sh >> log 2>&1"
    assert backup.describe_schedule(line) == "daily at 03:15 (server time)"
    assert backup.describe_schedule(None) is None


def test_list_archives_ignores_foreign_files(env):
    _daily(env["archives"], "20261219", "a")
    (env["archives"] / "notes.txt").write_text("x")
    (env["archives"] / "backup.log").write_text("x")
    assert [a["name"] for a in backup.list_archives()] == [
        "condor-config-20261219.tar.gz"
    ]


@pytest.mark.asyncio
async def test_run_backup_logs_output(env):
    result = await backup.run_backup("test")
    assert result["ok"]
    assert "manual run (test)" in "\n".join(backup.log_tail())
    assert backup._last_result(backup.log_tail())["ok"]


@pytest.mark.asyncio
async def test_restore_latest_keeps_excluded_files_and_takes_safety_copy(env):
    result = await backup.restore("latest", "test")
    agents = env["agents"]
    assert (agents / "scanner" / "loop.md").read_text() == "rules v3"
    assert (agents / "scanner" / "sessions" / "journal.md").read_text() == "keep me"
    safety = env["archives"] / result["safety_archive"]
    with tarfile.open(safety) as tar:
        assert tar.extractfile("agents/scanner/loop.md").read() == b"rules broken"
    # the safety archive is itself restorable
    assert result["safety_archive"] in {a["name"] for a in backup.list_archives()}


@pytest.mark.asyncio
async def test_restore_from_archive(env):
    name = _daily(env["archives"], "20261218", "rules v2")
    await backup.restore(name, "test")
    assert (env["agents"] / "scanner" / "loop.md").read_text() == "rules v2"


@pytest.mark.parametrize(
    "source", ["../etc/passwd", "/tmp/x.tar.gz", "condor-config-2026.tar.gz"]
)
@pytest.mark.asyncio
async def test_restore_refuses_unlisted_source(env, source):
    with pytest.raises(LookupError):
        await backup.restore(source, "test")
    assert (env["agents"] / "scanner" / "loop.md").read_text() == "rules broken"


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

ROUTES = [
    ("get", "/api/v1/backup", None),
    ("get", "/api/v1/backup/log", None),
    ("post", "/api/v1/backup/run", None),
    ("post", "/api/v1/backup/restore", {"source": "latest"}),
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
    monkeypatch.setattr("condor.web.routes.backup.get_config_manager", lambda: fake)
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


@pytest.mark.parametrize("method,path,body", ROUTES)
def test_routes_are_admin_only(env, cm, as_user, method, path, body):
    client = as_user(99)
    res = (
        getattr(client, method)(path, json=body)
        if body
        else getattr(client, method)(path)
    )
    assert res.status_code == 403
    assert cm.audited == []
    assert (env["agents"] / "scanner" / "loop.md").read_text() == "rules broken"


def test_admin_status_run_and_restore_are_audited(env, cm, as_user):
    client = as_user(7)
    st = client.get("/api/v1/backup").json()
    assert st["script"]["exists"] and st["repo"]["path"] == str(env["repo"])

    assert client.post("/api/v1/backup/run").json()["ok"]
    res = client.post("/api/v1/backup/restore", json={"source": "latest"})
    assert res.status_code == 200 and res.json()["safety_archive"].startswith(
        "pre-restore-"
    )
    assert [a[0] for a in cm.audited] == ["backup_run", "backup_restore"]

    assert (
        client.post("/api/v1/backup/restore", json={"source": "../x"}).status_code
        == 404
    )
    lines = client.get("/api/v1/backup/log?tail=50").json()["lines"]
    assert any("restore from latest" in line for line in lines)


# ---------------------------------------------------------------------------
# Telegram card
# ---------------------------------------------------------------------------


def test_telegram_status_card_escapes_markdown():
    from handlers.config.backup import format_status

    text = format_status(
        {
            "script": {"path": "/h/bin/condor-backup.sh", "exists": True},
            "repo": {
                "exists": True,
                "remote": "https://github.com/u/condor-config.git",
                "last_commit": {
                    "hash": "16d96b3",
                    "date": "2026-12-19T16:37:14Z",
                    "subject": "s",
                },
                "unpushed": 0,
            },
            "archives": [
                {
                    "name": "condor-config-20261219.tar.gz",
                    "kind": "daily",
                    "size": 225855,
                    "mtime": 0,
                }
            ],
            "last_result": {
                "ok": True,
                "line": "condor-backup: ok 2026-12-19T16:38:11Z",
                "at": "2026-12-19T16:38:11Z",
            },
            "schedule": "daily at 03:15 (server time)",
            "running": False,
        }
    )
    assert "condor\\-config\\-20261219\\.tar\\.gz" in text
    assert "github\\.com" in text and "\\(server time\\)" in text
    assert "✅" in text
