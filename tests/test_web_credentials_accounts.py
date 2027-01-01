"""Credentials can target a Hummingbot account other than master_account.

An account holds one credential per connector, so keeping a second Hyperliquid
wallet apart from the one a bot trades (a reserve the bot must not size from or
margin against) needs its own account. The key routes take ``account`` and
default to master_account, so every existing caller is unchanged.
"""

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import condor.web.routes.settings as settings_routes
from condor.web.auth import get_current_user
from condor.web.models import WebUser
from config_manager import ServerPermission

SERVER = "alpha"
OWNER = WebUser(id=1, username="owner", first_name="O", role="user")
TRADER = WebUser(id=2, username="trader", first_name="T", role="user")


class FakeAccounts:
    def __init__(self):
        self.accounts = ["zeta", "master_account"]
        self.creds = {"master_account": ["hyperliquid"], "zeta": []}
        self.added = []
        self.deleted = []
        self.created = []

    async def list_accounts(self):
        return list(self.accounts)

    async def add_account(self, account_name):
        self.created.append(account_name)
        self.accounts.append(account_name)
        return {"ok": True}

    async def list_account_credentials(self, account_name):
        return self.creds.get(account_name, [])

    async def add_credential(self, account_name, connector_name, credentials):
        self.added.append((account_name, connector_name))
        return {}

    async def delete_credential(self, account_name, connector_name):
        self.deleted.append((account_name, connector_name))
        return {}


class FakeClient:
    def __init__(self):
        self.accounts = FakeAccounts()


class FakeCM:
    def __init__(self, client):
        self._client = client

    def get_server_permission(self, user_id, server_name):
        if server_name != SERVER:
            return None
        return {OWNER.id: ServerPermission.OWNER, TRADER.id: ServerPermission.TRADER}.get(user_id)

    def has_server_access(self, user_id, server_name, min_permission=None):
        return self.get_server_permission(user_id, server_name) is not None

    def is_admin(self, user_id):
        return False

    async def get_client(self, server_name):
        return self._client


class FakeSDS:
    def invalidate(self, server, *data_types):
        pass


@pytest.fixture
def env(monkeypatch):
    client = FakeClient()
    cm = FakeCM(client)
    monkeypatch.setattr(settings_routes, "get_config_manager", lambda: cm)
    monkeypatch.setattr("condor.web.auth.get_config_manager", lambda: cm)
    monkeypatch.setattr(settings_routes, "get_server_data_service", lambda: FakeSDS())
    app = FastAPI()
    app.include_router(settings_routes.router)
    return app, client


def as_user(app, user):
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app)


def test_list_accounts_puts_master_first(env):
    app, _ = env
    resp = as_user(app, TRADER).get("/settings/accounts", params={"server": SERVER})
    assert resp.status_code == 200
    assert resp.json()["accounts"] == ["master_account", "zeta"]


def test_owner_creates_an_account(env):
    app, client = env
    resp = as_user(app, OWNER).post(
        "/settings/accounts", params={"server": SERVER}, json={"account_name": " btc_reserve "}
    )
    assert resp.status_code == 200
    assert client.accounts.created == ["btc_reserve"]


def test_create_refuses_duplicates_bad_names_and_traders(env):
    app, client = env
    owner = as_user(app, OWNER)
    dup = owner.post("/settings/accounts", params={"server": SERVER}, json={"account_name": "zeta"})
    assert dup.status_code == 409
    bad = owner.post("/settings/accounts", params={"server": SERVER}, json={"account_name": "../x"})
    assert bad.status_code == 400
    trader = as_user(app, TRADER).post(
        "/settings/accounts", params={"server": SERVER}, json={"account_name": "mine"}
    )
    assert trader.status_code == 403
    assert client.accounts.created == []


def test_credentials_default_to_master_account(env):
    app, client = env
    http = as_user(app, OWNER)
    listed = http.get("/settings/credentials", params={"server": SERVER})
    assert [c["connector_name"] for c in listed.json()["credentials"]] == ["hyperliquid"]
    http.post(
        "/settings/credentials",
        params={"server": SERVER},
        json={"connector_name": "binance", "credentials": {"k": "v"}},
    )
    http.delete("/settings/credentials/binance", params={"server": SERVER})
    assert client.accounts.added == [("master_account", "binance")]
    assert client.accounts.deleted == [("master_account", "binance")]


def test_credentials_follow_the_account_parameter(env):
    app, client = env
    http = as_user(app, OWNER)
    params = {"server": SERVER, "account": "zeta"}
    assert http.get("/settings/credentials", params=params).json()["credentials"] == []
    http.post(
        "/settings/credentials",
        params=params,
        json={"connector_name": "hyperliquid", "credentials": {"k": "v"}},
    )
    http.delete("/settings/credentials/hyperliquid", params=params)
    assert client.accounts.added == [("zeta", "hyperliquid")]
    assert client.accounts.deleted == [("zeta", "hyperliquid")]


def test_credentials_reject_a_path_like_account(env):
    app, client = env
    resp = as_user(app, OWNER).post(
        "/settings/credentials",
        params={"server": SERVER, "account": "../master_account"},
        json={"connector_name": "binance", "credentials": {}},
    )
    assert resp.status_code == 400
    assert client.accounts.added == []
