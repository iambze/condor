"""Liquid (paper) tab: read-only, and never shows a live account as paper."""

import pytest
from starlette.testclient import TestClient

import condor.web.auth as web_auth
import condor.web.routes.liquid as liquid_route
from condor import liquid_read
from condor.web.app import create_app
from condor.web.auth import get_current_user
from condor.web.models import WebUser

PORTFOLIO = {
    "paper": True,
    "account": {
        "equity": "11083.22",
        "margin_used": "187.26",
        "available_balance": "10895.96",
    },
    "positions": [
        {
            "symbol": "VVV-PERP",
            "side": "long",
            "size": "16.1",
            "entryPx": "34.7931",
            "markPx": "34.878",
            "leverage": "3",
            "unrealizedPnl": "1.36",
            "liquidationPx": "27.83",
            "marginUsed": "187.26",
            "returnOnEquity": "0.0073",
            "tp": "35.913",
            "sl": "34.104",
        }
    ],
}
ORDERS = {
    "paper": True,
    "orders": [
        {
            "id": 300690,
            "symbol": "xyz:DRAM-PERP",
            "side": "sell",
            "kind": "limit",
            "size": "100.1",
            "limitPx": "38.72",
            "triggerPx": None,
            "reduceOnly": False,
            "placedAt": "2026-12-31T11:15:16.656Z",
        }
    ],
}
HISTORY = {
    "mode": "paper",
    "positions": [
        {
            "symbol": "XRP",
            "side": "short",
            "status": "closed",
            "entryComplete": True,
            "endComplete": True,
            "openedAt": "a",
            "closedAt": "b",
            "entrySize": "711",
            "averageEntryPrice": "0.77275",
            "averageExitPrice": "0.76485",
            "grossRealizedPnl": "5.6169",
            "feesByToken": {"USDC": "1.0386"},
        },
        {"symbol": "BTC", "side": "long", "status": "unknown"},
    ],
}


def test_only_read_tools_can_be_called():
    r = liquid_read.LiquidReader()
    for name in (
        "execute_order",
        "cancel_order",
        "close_position",
        "disable_paper_trading",
    ):
        with pytest.raises(PermissionError):
            r.call(name)
    assert liquid_read.READ_TOOLS == {
        "get_portfolio",
        "view_open_orders",
        "get_position_history",
    }


def test_normalize_paper_snapshot():
    s = liquid_read.normalize(PORTFOLIO, ORDERS, HISTORY)
    assert s["paper"] is True
    assert s["account"] == {
        "equity": 11083.22,
        "available": 10895.96,
        "margin_used": 187.26,
    }
    p = s["positions"][0]
    assert (
        p["base"],
        p["side"],
        p["entry_price"],
        p["take_profit"],
        p["stop_loss"],
    ) == ("VVV", "long", 34.7931, 35.913, 34.104)
    o = s["orders"][0]
    assert (o["id"], o["base"], o["limit_price"], o["trigger_price"]) == (
        "300690",
        "xyz:DRAM",
        38.72,
        None,
    )
    assert len(s["closed"]) == 1  # the unknown fragment is left out
    c = s["closed"][0]
    assert c["net_pnl"] == pytest.approx(5.6169 - 1.0386) and c["complete"]


@pytest.mark.parametrize("which", ["portfolio", "orders", "history"])
def test_any_live_payload_hides_every_figure(which):
    p, o, h = dict(PORTFOLIO), dict(ORDERS), dict(HISTORY)
    if which == "portfolio":
        p["paper"] = False
    elif which == "orders":
        o.pop("paper")
    else:
        h["mode"] = "live"
    s = liquid_read.normalize(p, o, h)
    assert s == {
        "paper": False,
        "account": None,
        "positions": [],
        "orders": [],
        "closed": [],
    }


def test_base_of():
    assert liquid_read.base_of("VVV-PERP") == "VVV"
    assert liquid_read.base_of("xyz:DRAM-PERP") == "xyz:DRAM"
    assert liquid_read.base_of("ETH") == "ETH"


ADMIN = WebUser(id=999, username="a", first_name="A", role="admin")
USER = WebUser(id=5, username="u", first_name="U", role="user")


class _Cfg:
    def is_admin(self, user_id):
        return user_id == ADMIN.id

    def get_user_role(self, user_id):
        return "user"


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(web_auth, "get_config_manager", lambda: _Cfg())
    monkeypatch.setattr(liquid_route, "_cache", None)
    app = create_app()

    def make(user):
        app.dependency_overrides[get_current_user] = lambda: user
        return TestClient(app)

    return make


def test_route_is_admin_only(client, monkeypatch):
    monkeypatch.setattr(liquid_read, "available", lambda: True)
    assert client(USER).get("/api/v1/liquid/paper").status_code == 403


def test_route_unavailable_without_token(client, monkeypatch):
    monkeypatch.setattr(liquid_read, "available", lambda: False)
    assert client(ADMIN).get("/api/v1/liquid/paper").json() == {"available": False}


def test_route_returns_snapshot_and_caches(client, monkeypatch):
    calls = []
    monkeypatch.setattr(liquid_read, "available", lambda: True)
    monkeypatch.setattr(
        liquid_read,
        "snapshot",
        lambda: calls.append(1) or liquid_read.normalize(PORTFOLIO, ORDERS, HISTORY),
    )
    c = client(ADMIN)
    body = c.get("/api/v1/liquid/paper").json()
    assert body["available"] and body["paper"] and body["error"] is None
    assert body["positions"][0]["base"] == "VVV"
    c.get("/api/v1/liquid/paper")
    assert len(calls) == 1


def test_route_reports_upstream_failure(client, monkeypatch):
    monkeypatch.setattr(liquid_read, "available", lambda: True)

    def boom():
        raise RuntimeError("token expired")

    monkeypatch.setattr(liquid_read, "snapshot", boom)
    body = client(ADMIN).get("/api/v1/liquid/paper").json()
    assert (
        body["available"] and body["paper"] is None and "token expired" in body["error"]
    )
    assert body["positions"] == []
