"""Sliding web sessions: JWT lifetime, absolute cap and POST /auth/refresh."""

import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from jose import jwt

import condor.web.auth as auth
from condor.web.routes.auth import router
from config_manager import UserRole

SECRET = "test-secret-for-session-refresh"
USER_ID = 4242


def _claims(token: str) -> dict:
    return jwt.decode(token, SECRET, algorithms=["HS256"])


def _sign(payload: dict) -> str:
    return jwt.encode(payload, SECRET, algorithm="HS256")


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.setenv("WEB_JWT_SECRET", SECRET)
    monkeypatch.delenv("WEB_SESSION_IDLE_HOURS", raising=False)
    monkeypatch.delenv("WEB_SESSION_MAX_DAYS", raising=False)


@pytest.fixture
def roles(monkeypatch):
    """Mutable user -> role map behind both config-manager lookups."""
    table = {USER_ID: UserRole.ADMIN}

    class _CM:
        def get_user_role(self, user_id):
            return table.get(user_id)

    monkeypatch.setattr("condor.web.auth.get_config_manager", lambda: _CM())
    monkeypatch.setattr("condor.web.routes.auth.get_config_manager", lambda: _CM())
    return table


@pytest.fixture
def client(roles):
    app = FastAPI()
    app.include_router(router, prefix="/api/v1")
    return TestClient(app)


def _refresh(client, token):
    return client.post(
        "/api/v1/auth/refresh", headers={"Authorization": f"Bearer {token}"}
    )


# ── token lifetime ──


def test_default_token_lives_seven_days():
    now = int(time.time())
    c = _claims(auth.create_jwt(USER_ID))
    assert c["auth_time"] == c["iat"]
    assert abs(c["exp"] - (now + 7 * 86400)) <= 2


def test_lifetimes_come_from_env(monkeypatch):
    monkeypatch.setenv("WEB_SESSION_IDLE_HOURS", "2")
    now = int(time.time())
    assert abs(_claims(auth.create_jwt(USER_ID))["exp"] - (now + 7200)) <= 2


def test_bad_env_value_falls_back_to_default(monkeypatch):
    monkeypatch.setenv("WEB_SESSION_IDLE_HOURS", "soon")
    now = int(time.time())
    assert abs(_claims(auth.create_jwt(USER_ID))["exp"] - (now + 7 * 86400)) <= 2


def test_no_token_outlives_the_absolute_cap():
    """A refresh near the end of the cap gets a shorter token, not 7 more days."""
    login = int(time.time()) - 29 * 86400  # logged in 29 days ago, cap is 30
    c = _claims(auth.create_jwt(USER_ID, auth_time=login))
    assert c["exp"] == login + 30 * 86400
    assert c["auth_time"] == login


def test_pre_refresh_tokens_recover_their_login_time():
    """Tokens from before this change (24h, no auth_time/iat) keep their origin."""
    exp = int(time.time()) + 3600
    assert auth.session_auth_time({"exp": exp}) == exp - 86400


# ── POST /auth/refresh ──


def test_refresh_issues_a_later_token_with_the_same_login_time(client):
    login = int(time.time()) - 3 * 86400
    old = _sign(
        {
            "sub": str(USER_ID),
            "username": "u",
            "first_name": "f",
            "role": "admin",
            "iat": login,
            "auth_time": login,
            "exp": login + 7 * 86400,
        }
    )
    res = _refresh(client, old)
    assert res.status_code == 200
    assert res.headers["Cache-Control"] == "no-store"
    body = res.json()
    new = _claims(body["token"])
    assert new["auth_time"] == login
    assert new["exp"] > _claims(old)["exp"]
    assert body["user"]["id"] == USER_ID


def test_refresh_rereads_the_role(client, roles):
    old = auth.create_jwt(USER_ID, role="admin")
    roles[USER_ID] = UserRole.USER
    assert _claims(_refresh(client, old).json()["token"])["role"] == "user"


def test_refresh_refuses_a_blocked_user(client, roles):
    old = auth.create_jwt(USER_ID)
    roles[USER_ID] = UserRole.BLOCKED
    assert _refresh(client, old).status_code == 403


def test_refresh_refuses_an_expired_token(client):
    past = int(time.time()) - 10
    old = _sign({"sub": str(USER_ID), "iat": past - 100, "exp": past})
    assert _refresh(client, old).status_code == 401


def test_refresh_refuses_a_token_signed_elsewhere(client):
    forged = jwt.encode(
        {"sub": str(USER_ID), "exp": int(time.time()) + 3600}, "other", "HS256"
    )
    assert _refresh(client, forged).status_code == 401


def test_refresh_without_a_token_is_refused(client):
    assert client.post("/api/v1/auth/refresh").status_code in (401, 403)


def test_a_legacy_token_rolls_over_but_keeps_its_cap(client):
    exp = int(time.time()) + 3600  # a 24h token issued 23h ago
    old = _sign({"sub": str(USER_ID), "role": "admin", "exp": exp})
    new = _claims(_refresh(client, old).json()["token"])
    assert new["auth_time"] == exp - 86400
    assert new["exp"] <= new["auth_time"] + 30 * 86400
