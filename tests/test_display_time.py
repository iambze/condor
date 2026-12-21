"""Telegram times in the user's zone (condor/display_time.py): the chosen zone,
else the dashboard's browser zone, else UTC."""

from datetime import datetime, timezone

import pytest

import condor.display_time as dt_mod
from condor.display_time import current_user_id, format_user_time


class FakeCM:
    def __init__(self, prefs):
        self.prefs = prefs

    def get_user_preferences(self, user_id):
        return dict(self.prefs.get(user_id, {}))


@pytest.fixture
def prefs(monkeypatch):
    data: dict = {}
    import config_manager

    monkeypatch.setattr(config_manager, "get_config_manager", lambda: FakeCM(data))
    return data


WINTER = datetime(2026, 12, 21, 17, 9, tzinfo=timezone.utc)
SUMMER = datetime(2026, 7, 1, 17, 9, tzinfo=timezone.utc)


def test_no_preference_is_utc(prefs):
    assert format_user_time(WINTER, 1, fmt="%H:%M", with_zone=True) == "17:09 UTC"


def test_chosen_zone_wins_and_follows_dst(prefs):
    prefs[1] = {"display_timezone": "Europe/Paris", "browser_timezone": "America/New_York"}
    assert format_user_time(WINTER, 1, fmt="%H:%M") == "18:09"
    assert format_user_time(SUMMER, 1, fmt="%H:%M") == "19:09"


def test_browser_choice_uses_recorded_browser_zone(prefs):
    prefs[1] = {"display_timezone": None, "browser_timezone": "Europe/Paris"}
    assert format_user_time(WINTER, 1, fmt="%H:%M", with_zone=True) == "18:09 CET"


def test_invalid_zone_falls_back(prefs):
    prefs[1] = {"display_timezone": "Mars/Base"}
    assert format_user_time(WINTER, 1, fmt="%H:%M") == "17:09"


def test_inputs_epoch_ms_iso_and_naive(prefs):
    prefs[1] = {"display_timezone": "Europe/Paris"}
    ts = WINTER.timestamp()
    assert format_user_time(ts, 1, fmt="%H:%M") == "18:09"
    assert format_user_time(ts * 1000, 1, fmt="%H:%M") == "18:09"
    assert format_user_time("2026-12-21T17:09:00Z", 1, fmt="%H:%M") == "18:09"
    assert format_user_time(datetime(2026, 12, 21, 17, 9), 1, fmt="%H:%M") == "18:09"
    assert format_user_time("garbage", 1) == ""
    assert format_user_time(None, 1) == ""


def test_current_user_from_context(prefs):
    prefs[5] = {"display_timezone": "Asia/Tokyo"}
    token = current_user_id.set(5)
    try:
        assert format_user_time(WINTER, fmt="%H:%M") == "02:09"
    finally:
        current_user_id.reset(token)
    assert dt_mod.user_zone() is timezone.utc
