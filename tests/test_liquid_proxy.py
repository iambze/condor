import json
import time

from condor import liquid_oauth
from mcp_servers.liquid import server as liquid


def test_money_movement_and_paper_off_are_never_exposed():
    for n in ("reset_paper_account", "disable_paper_trading", "show_deposit",
              "withdraw_earn", "deposit_earn", "create_onramp_session",
              "generate_deposit_address", "enable_automated_trading"):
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
