"""Settings → Appearance → Time zone: the display zone stored per user.

Display only: the route stores an IANA name (or None, "follow the browser")
and refuses a name zoneinfo does not know, so a typo cannot reach every
formatter in the dashboard.
"""

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import condor.web.routes.settings as settings_routes
from condor.web.auth import get_current_user
from condor.web.models import WebUser

USER = WebUser(id=7, username="u", first_name="U", role="user")


class FakeCM:
    def __init__(self):
        self.prefs: dict = {}

    def get_user_preferences(self, user_id):
        return dict(self.prefs.get(user_id, {}))

    def set_user_preference(self, user_id, key, value):
        self.prefs.setdefault(user_id, {})[key] = value


@pytest.fixture
def client(monkeypatch):
    cm = FakeCM()
    monkeypatch.setattr(settings_routes, "get_config_manager", lambda: cm)
    app = FastAPI()
    app.include_router(settings_routes.router, prefix="/api/v1")
    app.dependency_overrides[get_current_user] = lambda: USER
    return TestClient(app), cm


def test_defaults_to_the_browser(client):
    c, _ = client
    assert c.get("/api/v1/settings/display").json() == {"timezone": None}


def test_stores_a_zone_and_reads_it_back(client):
    c, cm = client
    assert c.put("/api/v1/settings/display", json={"timezone": "Europe/Paris"}).json() == {
        "timezone": "Europe/Paris"
    }
    assert cm.prefs[7]["display_timezone"] == "Europe/Paris"
    assert c.get("/api/v1/settings/display").json() == {"timezone": "Europe/Paris"}


def test_empty_goes_back_to_the_browser(client):
    c, cm = client
    c.put("/api/v1/settings/display", json={"timezone": "UTC"})
    assert c.put("/api/v1/settings/display", json={"timezone": ""}).json() == {"timezone": None}
    assert cm.prefs[7]["display_timezone"] is None


@pytest.mark.parametrize("bad", ["Europe/Pariss", "../etc/passwd", 42])
def test_refuses_an_unknown_zone(client, bad):
    c, cm = client
    r = c.put("/api/v1/settings/display", json={"timezone": bad})
    assert r.status_code == 400
    assert "display_timezone" not in cm.prefs.get(7, {})


def test_records_the_browser_zone_for_telegram(client):
    c, cm = client
    c.get("/api/v1/settings/display?browser=Europe/Paris")
    assert cm.prefs[7]["browser_timezone"] == "Europe/Paris"
    # an unknown name is ignored, the known one kept
    c.get("/api/v1/settings/display?browser=Mars/Base")
    assert cm.prefs[7]["browser_timezone"] == "Europe/Paris"
