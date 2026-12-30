import json
import time

from condor import liquid_oauth
from mcp_servers.liquid import server as liquid


def test_money_movement_and_paper_off_are_never_exposed():
    for n in ("reset_paper_account", "disable_paper_trading", "show_deposit",
              "withdraw_earn", "deposit_earn", "create_onramp_session",
              "generate_deposit_address", "enable_automated_trading",
              "update_leverage", "execute_orders_batch", "enable_trading"):
        assert n in liquid.BLOCKED
    assert "execute_order" in liquid.GUARDED and "close_position" in liquid.GUARDED
    assert not (liquid.GUARDED & liquid.BLOCKED)


def test_fresh_token_is_not_refreshed(tmp_path, monkeypatch):
    f = tmp_path / "token.json"
    f.write_text(json.dumps({"access_token": "A", "refresh_token": "R", "client_id": "c",
                             "expires_at": time.time() + 3000}))
    monkeypatch.setenv("LIQUID_OAUTH_FILE", str(f))
    monkeypatch.setattr(liquid_oauth.urllib.request, "urlopen",
                        lambda *a, **k: (_ for _ in ()).throw(AssertionError("refreshed")))
    assert liquid_oauth.get_access_token() == "A"


def test_expired_token_refreshes_and_rotates(tmp_path, monkeypatch):
    f = tmp_path / "token.json"
    f.write_text(json.dumps({"access_token": "A", "refresh_token": "R", "client_id": "c",
                             "expires_at": time.time() - 10}))
    monkeypatch.setenv("LIQUID_OAUTH_FILE", str(f))

    class R:
        def __enter__(self): return self
        def __exit__(self, *a): pass
        def read(self): return json.dumps({"access_token": "A2", "refresh_token": "R2",
                                           "expires_in": 3600}).encode()

    monkeypatch.setattr(liquid_oauth.urllib.request, "urlopen", lambda *a, **k: R())
    assert liquid_oauth.get_access_token() == "A2"
    saved = json.loads(f.read_text())
    assert saved["refresh_token"] == "R2" and saved["client_id"] == "c"
    assert oct(f.stat().st_mode & 0o777) == "0o600"


def test_failed_refresh_alerts_once_and_still_raises(tmp_path, monkeypatch):
    import urllib.request

    import pytest

    f = tmp_path / "token.json"
    f.write_text(json.dumps({"access_token": "A", "refresh_token": "R", "client_id": "c",
                             "expires_at": 0}))
    monkeypatch.setenv("LIQUID_OAUTH_FILE", str(f))
    monkeypatch.setenv("TELEGRAM_TOKEN", "t")
    monkeypatch.setenv("ADMIN_USER_ID", "1")
    sent = []

    def fake_urlopen(req, timeout=0):
        if "telegram" in req.full_url:
            sent.append(req.full_url)

            class R:
                def close(self):
                    pass

            return R()
        raise OSError("refresh refused")

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    for _ in range(2):
        with pytest.raises(OSError):
            liquid_oauth.get_access_token()
    assert len(sent) == 1


def test_liquid_mounted_in_live_loop_but_not_in_dry_run(monkeypatch, tmp_path):
    from condor.runtime import toolsets

    f = tmp_path / "token.json"
    f.write_text("{}")
    monkeypatch.setenv("LIQUID_OAUTH_FILE", str(f))

    class _Agent:
        tools = ["liquid"]

    class _Store:
        def get(self, slug):
            return _Agent()

    monkeypatch.setattr("condor.agents.agent.AgentStore", _Store)
    assert [e["name"] for e in toolsets._liquid_entries("a", "loop")] == ["liquid"]
    assert [e["name"] for e in toolsets._liquid_entries("a", "")] == ["liquid"]
    assert toolsets._liquid_entries("a", "dry_run") == []
