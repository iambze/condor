"""Tests for backups: the engine (`condor/backup.py`) and the admin routes
(`/api/v1/backup/*`).

What matters:
- secrets never reach the repository or the archive in clear: they are
  age-encrypted, and a plain file that looks like a secret blocks the commit;
- only the selected components are backed up, and an unchanged encrypted
  component is not rewritten;
- the destination must be a private, non-fork GitHub repository;
- a restore source is "latest" or an archive the engine lists itself, a
  component is one the engine knows, a restore archives the current state
  first and copies without deleting excluded files;
- every route is admin-only; runs, restores and key reads are audited.
"""

import gzip
import json
import shutil
import subprocess
import tarfile
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from condor import backup
from condor.web.app import create_app
from condor.web.auth import get_current_user
from condor.web.models import WebUser

pytestmark = pytest.mark.skipif(
    not (shutil.which("age") and shutil.which("rsync")), reason="needs age and rsync"
)

TOKEN = "123456:SUPER-SECRET-TELEGRAM-TOKEN"
WALLET = "0x" + "ab" * 32


@pytest.fixture()
def env(tmp_path, monkeypatch):
    condor = tmp_path / "condor"
    hb = tmp_path / "hummingbot-api"
    mem = tmp_path / "memory"
    agents = condor / ".condor" / "agents"
    (agents / "scanner" / "sessions").mkdir(parents=True)
    (agents / "scanner" / "loop.md").write_text("rules v3")
    (agents / "scanner" / "sessions" / "journal.md").write_text("keep me")
    (condor / ".condor" / "users" / "1").mkdir(parents=True)
    (condor / ".condor" / "users" / "1" / "chat.json").write_text("{}")
    (condor / "data" / "backtests").mkdir(parents=True)
    (condor / "data" / "backtests" / "bt.json").write_text("{}")
    (condor / "config.yml").write_text("servers: {local: {password: hunter2}}\n")
    (condor / ".env").write_text(f"TELEGRAM_TOKEN={TOKEN}\n")
    (condor / ".env").chmod(0o600)
    (condor / "audit_log.yml").write_text("[]\n")
    (hb / "bots" / "conf" / "controllers").mkdir(parents=True)
    (hb / "bots" / "conf" / "controllers" / "c.yml").write_text("id: c\n")
    (hb / "bots" / "credentials" / "master_account").mkdir(parents=True)
    (hb / "bots" / "credentials" / "master_account" / "hl.yml").write_text(
        f"private_key: {WALLET}\n"
    )
    (hb / ".env").write_text("CONFIG_PASSWORD=pw\n")
    mem.mkdir()
    (mem / "MEMORY.md").write_text("- note\n")
    archives = tmp_path / "archives"

    monkeypatch.setattr(backup, "CONDOR_ROOT", condor)
    monkeypatch.setattr(backup, "HB_ROOT", hb)
    monkeypatch.setattr(backup, "CLAUDE_MEMORY", mem)
    monkeypatch.setattr(backup, "REPO", tmp_path / "repo")
    monkeypatch.setattr(backup, "ARCHIVES", archives)
    monkeypatch.setattr(backup, "LOG", archives / "backup.log")
    monkeypatch.setattr(backup, "KEY_FILE", tmp_path / "key" / "backup-age.key")
    monkeypatch.setattr(
        backup, "SETTINGS_FILE", condor / "data" / "backup_settings.json"
    )

    async def fake_dump(dest: Path) -> bytes:
        data = b"CREATE TABLE orders();\n"
        with gzip.GzipFile(dest, "wb", mtime=0) as f:
            f.write(data)
        return data

    monkeypatch.setattr(backup, "_pg_dump", fake_dump)
    return {
        "condor": condor,
        "hb": hb,
        "agents": agents,
        "repo": tmp_path / "repo",
        "archives": archives,
    }


def _all_bytes(root: Path) -> bytes:
    return b"".join(p.read_bytes() for p in root.rglob("*") if p.is_file())


def _archive_bytes(path: Path) -> bytes:
    out = b""
    with tarfile.open(path, "r:gz") as tar:
        for m in tar.getmembers():
            if m.isfile():
                out += tar.extractfile(m).read()
    return out


# ---------------------------------------------------------------------------
# Backup
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_backup_encrypts_secrets_and_skips_unselected(env):
    result = await backup.run_backup("test")
    assert result["ok"], result["output"]
    repo = env["repo"]
    assert (
        repo / "condor" / "agents" / "scanner" / "loop.md"
    ).read_text() == "rules v3"
    assert not (repo / "condor" / "agents" / "scanner" / "sessions").exists()
    assert (repo / "hummingbot" / "bots" / "conf" / "controllers" / "c.yml").exists()
    assert (repo / "claude-code-memory" / "MEMORY.md").exists()
    for blob in (
        "condor_secrets.tar.gz.age",
        "hummingbot_secrets.tar.gz.age",
        "hummingbot_db.sql.gz.age",
    ):
        assert (repo / "encrypted" / blob).is_file()
    # Unselected by default
    assert not (repo / "encrypted" / "conversations.tar.gz.age").exists()

    # No secret in clear anywhere: repository (git objects included) or archive.
    archive = env["archives"] / backup.list_archives()[0]["name"]
    for blob in (_all_bytes(repo), _archive_bytes(archive)):
        assert TOKEN.encode() not in blob
        assert WALLET.encode() not in blob
        assert b"hunter2" not in blob
        assert b"CREATE TABLE" not in blob
    assert oct(archive.stat().st_mode & 0o777) == "0o600"

    # The private key decrypts them.
    enc = repo / "encrypted" / "condor_secrets.tar.gz.age"
    plain = subprocess.run(
        ["age", "-d", "-i", str(backup.KEY_FILE), str(enc)],
        capture_output=True,
        check=True,
    ).stdout
    assert TOKEN.encode() in gzip.decompress(plain)


@pytest.mark.asyncio
async def test_unchanged_encrypted_component_is_not_rewritten(env):
    await backup.run_backup("one")
    blob = env["repo"] / "encrypted" / "condor_secrets.tar.gz.age"
    before = blob.read_bytes()
    result = await backup.run_backup("two")
    assert "condor_secrets: unchanged" in result["output"]
    assert blob.read_bytes() == before
    (env["condor"] / "config.yml").write_text("servers: {}\n")
    result = await backup.run_backup("three")
    assert "condor_secrets: packed, encrypted" in result["output"]


@pytest.mark.asyncio
async def test_selection_and_archive_only_components(env):
    backup.set_components(
        {"conversations": True, "backtests": True, "hummingbot_db": False}
    )
    result = await backup.run_backup("test")
    assert result["ok"]
    assert (env["repo"] / "encrypted" / "conversations.tar.gz.age").exists()
    assert not (env["repo"] / "encrypted" / "hummingbot_db.sql.gz.age").exists()
    assert not (env["repo"] / "condor" / "data").exists()  # backtests not in git
    archive = env["archives"] / backup.list_archives()[0]["name"]
    with tarfile.open(archive) as tar:
        assert "archive-only/condor/data/backtests/bt.json" in tar.getnames()
    with pytest.raises(ValueError):
        backup.set_components({"nope": True})
    with pytest.raises(ValueError):
        backup.set_components({k: False for k in backup.components()})


@pytest.mark.asyncio
async def test_plain_secret_blocks_commit(env):
    (env["agents"] / "scanner" / "notes.md").write_text(f"wallet {WALLET}")
    result = await backup.run_backup("test")
    assert not result["ok"]
    assert any("possible secret" in line for line in result["output"])
    log = subprocess.run(
        ["git", "log", "--oneline"], cwd=env["repo"], capture_output=True, text=True
    )
    assert log.stdout.strip() == ""


@pytest.mark.asyncio
async def test_concurrent_run_is_refused(env):
    with backup._exclusive():
        with pytest.raises(RuntimeError, match="already running"):
            await backup.run_backup("test")


# ---------------------------------------------------------------------------
# Restore
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_restore_roundtrip_with_safety_archive(env):
    await backup.run_backup("test")
    (env["agents"] / "scanner" / "loop.md").write_text("rules broken")
    (env["condor"] / ".env").write_text("TELEGRAM_TOKEN=wrong\n")

    result = await backup.restore(
        "latest", "test", ["agents", "condor_secrets", "hummingbot_db"]
    )
    assert result["restored"] == ["agents", "condor_secrets"]
    assert "hummingbot_db" in result["skipped"]
    assert (env["agents"] / "scanner" / "loop.md").read_text() == "rules v3"
    assert (
        env["agents"] / "scanner" / "sessions" / "journal.md"
    ).read_text() == "keep me"
    assert TOKEN in (env["condor"] / ".env").read_text()
    assert oct((env["condor"] / ".env").stat().st_mode & 0o777) == "0o600"
    assert any("Restart Condor" in n for n in result["notes"])

    # The safety archive holds the broken state, encrypted, and restores it.
    safety = result["safety_archive"]
    assert b"wrong" not in _archive_bytes(env["archives"] / safety)
    await backup.restore(safety, "test", ["agents", "condor_secrets"])
    assert (env["agents"] / "scanner" / "loop.md").read_text() == "rules broken"
    assert "wrong" in (env["condor"] / ".env").read_text()


@pytest.mark.asyncio
async def test_restore_from_legacy_archive(env):
    src = env["archives"].parent / "legacy" / "condor" / "agents" / "scanner"
    src.mkdir(parents=True)
    (src / "loop.md").write_text("rules v1")
    env["archives"].mkdir(exist_ok=True)
    name = "condor-config-20261201.tar.gz"
    with tarfile.open(env["archives"] / name, "w:gz") as tar:
        tar.add(src.parent.parent, arcname="condor")
    result = await backup.restore(name, "test")
    assert result["restored"] == ["agents"]
    assert (env["agents"] / "scanner" / "loop.md").read_text() == "rules v1"


@pytest.mark.parametrize("source", ["../etc", "/etc/passwd", "x.tar.gz", ""])
@pytest.mark.asyncio
async def test_restore_refuses_unlisted_source(env, source):
    await backup.run_backup("test")
    with pytest.raises(LookupError):
        await backup.restore(source, "test")


@pytest.mark.asyncio
async def test_restore_refuses_unknown_component_and_missing_key(env):
    await backup.run_backup("test")
    with pytest.raises(LookupError):
        await backup.restore("latest", "test", ["../../etc"])
    backup.KEY_FILE.unlink()
    with pytest.raises(RuntimeError, match="private key"):
        await backup.restore("latest", "test", ["condor_secrets"])


# ---------------------------------------------------------------------------
# Key
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_import_key(env):
    with pytest.raises(ValueError):
        await backup.import_key("not a key")
    first = await backup.ensure_key()
    same = backup.read_private_key()
    assert (await backup.import_key(same))["changed"] is False
    other = subprocess.run(["age-keygen"], capture_output=True, text=True).stdout
    with pytest.raises(ValueError, match="different key"):
        await backup.import_key(other)
    result = await backup.import_key(other, replace=True)
    assert result["changed"] and result["recipient"] != first
    assert list(backup.KEY_FILE.parent.glob("*.bak"))
    assert oct(backup.KEY_FILE.stat().st_mode & 0o777) == "0o600"


# ---------------------------------------------------------------------------
# Destination
# ---------------------------------------------------------------------------


def test_parse_remote():
    assert backup.parse_remote("git@github.com:me/cfg.git") == (
        "me/cfg",
        "https://github.com/me/cfg.git",
    )
    assert backup.parse_remote("https://github.com/me/cfg")[0] == "me/cfg"
    for bad in (
        "https://gitlab.com/me/cfg",
        "file:///tmp/x",
        "me/cfg",
        "--upload-pack=x",
    ):
        with pytest.raises(ValueError):
            backup.parse_remote(bad)


def _fake_gh(monkeypatch, info: dict, ls_code: int = 0):
    async def fake_run(*args, **kw):
        if args[0] == "gh":
            return 0, json.dumps(info), ""
        if args[:2] == ("git", "ls-remote"):
            return ls_code, "", "denied" if ls_code else ""
        raise AssertionError(args)

    monkeypatch.setattr(backup, "_run", fake_run)


@pytest.mark.parametrize(
    "remote,info,match",
    [
        ("https://github.com/iambze/condor", {"visibility": "PRIVATE"}, "never"),
        ("https://github.com/hummingbot/x", {"visibility": "PRIVATE"}, "never"),
        ("https://github.com/me/cfg", {"visibility": "PUBLIC"}, "public"),
        (
            "https://github.com/me/cfg",
            {"visibility": "PRIVATE", "isFork": True},
            "fork",
        ),
    ],
)
@pytest.mark.asyncio
async def test_check_destination_refuses(monkeypatch, remote, info, match):
    _fake_gh(monkeypatch, info)
    with pytest.raises(ValueError, match=match):
        await backup.check_destination(remote, "main")


@pytest.mark.asyncio
async def test_check_destination_accepts_private(monkeypatch):
    _fake_gh(
        monkeypatch,
        {"visibility": "PRIVATE", "isFork": False, "nameWithOwner": "me/cfg"},
    )
    res = await backup.check_destination("git@github.com:me/cfg.git", "main")
    assert res["url"] == "https://github.com/me/cfg.git" and res["slug"] == "me/cfg"
    with pytest.raises(ValueError):
        await backup.check_destination("git@github.com:me/cfg.git", "-x")
    _fake_gh(monkeypatch, {"visibility": "PRIVATE"}, ls_code=128)
    with pytest.raises(ValueError, match="Cannot reach"):
        await backup.check_destination("git@github.com:me/cfg.git", "main")


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

ROUTES = [
    ("get", "/api/v1/backup", None),
    ("get", "/api/v1/backup/log", None),
    ("get", "/api/v1/backup/key", None),
    ("post", "/api/v1/backup/run", None),
    ("post", "/api/v1/backup/restore", {"source": "latest"}),
    ("put", "/api/v1/backup/components", {"components": {"agents": False}}),
    ("put", "/api/v1/backup/destination", {"remote": "https://github.com/a/b"}),
    ("post", "/api/v1/backup/destination/check", {"remote": "https://github.com/a/b"}),
    ("post", "/api/v1/backup/key", {"key": "AGE-SECRET-KEY-1X"}),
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
    call = getattr(client, method)
    res = call(path, json=body) if body else call(path)
    assert res.status_code == 403
    assert cm.audited == []
    assert not env["repo"].exists()


def test_admin_flow_is_audited(env, cm, as_user):
    client = as_user(7)
    st = client.get("/api/v1/backup").json()
    assert st["repo"]["path"] == str(env["repo"])
    assert {c["key"] for c in st["components"]} == set(backup.components())
    assert not st["key"]["exists"]

    assert client.post("/api/v1/backup/run").json()["ok"]
    assert "AGE-SECRET-KEY-" in client.get("/api/v1/backup/key").json()["key"]

    res = client.put(
        "/api/v1/backup/components", json={"components": {"conversations": True}}
    )
    assert res.status_code == 200 and res.json()["components"]["conversations"]
    bad = client.put("/api/v1/backup/components", json={"components": {"x": True}})
    assert bad.status_code == 400

    res = client.post(
        "/api/v1/backup/restore", json={"source": "latest", "components": ["agents"]}
    )
    assert res.status_code == 200
    assert res.json()["safety_archive"].startswith("pre-restore-")
    bad = client.post("/api/v1/backup/restore", json={"source": "../x"})
    assert bad.status_code == 404
    assert [a[0] for a in cm.audited] == [
        "backup_run",
        "backup_key_read",
        "backup_components",
        "backup_restore",
    ]
    lines = client.get("/api/v1/backup/log?tail=50").json()["lines"]
    assert any("restore from latest" in line for line in lines)


# ---------------------------------------------------------------------------
# Telegram card
# ---------------------------------------------------------------------------


def test_telegram_status_card_escapes_markdown():
    from handlers.config.backup import format_status

    text = format_status(
        {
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
            "components": [
                {"key": "agents", "label": "Agents", "kind": "plain", "enabled": True},
                {
                    "key": "condor_secrets",
                    "label": "Condor config & secrets",
                    "kind": "encrypted",
                    "enabled": True,
                },
                {
                    "key": "backtests",
                    "label": "Backtests",
                    "kind": "archive",
                    "enabled": False,
                },
            ],
            "key": {"exists": False},
            "tools": {"age": True},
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
    assert "\\(2/3\\)" in text and "🔒Condor config & secrets" in text
    assert "No encryption key" in text
