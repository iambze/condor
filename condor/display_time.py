"""Times shown to a user outside the dashboard (Telegram), in their zone.

The dashboard's Settings → Appearance → Time zone stores ``display_timezone``
(an IANA name, or None for "follow the browser"). Telegram has no browser, so
the dashboard also records the browser's zone as ``browser_timezone`` each time
it loads; a "Browser" choice resolves to that. Neither set → UTC.

Display only: everything is stored and computed in UTC.
"""

from __future__ import annotations

from contextvars import ContextVar
from datetime import datetime, timezone, tzinfo
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

# The Telegram user the current update is handled for. Set by the auth
# decorators (utils/auth.py); each update runs in its own task, so it never
# leaks between users. Callers may still pass ``user_id`` explicitly.
current_user_id: ContextVar[int | None] = ContextVar("current_user_id", default=None)


def valid_zone(name) -> bool:
    if not isinstance(name, str) or not name:
        return False
    try:
        ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return False
    return True


def user_zone(user_id=None) -> tzinfo:
    """The zone to show ``user_id`` times in (default: the current update's
    user): chosen, else browser's, else UTC."""
    if user_id is None:
        user_id = current_user_id.get()
    if user_id is None:
        return timezone.utc
    try:
        from config_manager import get_config_manager

        prefs = get_config_manager().get_user_preferences(user_id)
    except Exception:
        return timezone.utc
    for key in ("display_timezone", "browser_timezone"):
        name = prefs.get(key)
        if valid_zone(name):
            return ZoneInfo(name)
    return timezone.utc


def to_user_time(value, user_id=None) -> datetime | None:
    """A datetime / epoch (s or ms) / ISO string, as an aware datetime in the
    user's zone. Naive values are taken as UTC. None if it can't be read."""
    dt: datetime | None
    if isinstance(value, datetime):
        dt = value
    elif isinstance(value, (int, float)):
        ts = float(value)
        if ts > 1e12:
            ts /= 1000
        dt = datetime.fromtimestamp(ts, tz=timezone.utc)
    elif isinstance(value, str) and value:
        try:
            dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
    else:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(user_zone(user_id))


def format_user_time(value, user_id=None, fmt: str = "%Y-%m-%d %H:%M", with_zone: bool = False) -> str:
    """``value`` formatted in the user's zone; '' if it can't be read."""
    dt = to_user_time(value, user_id)
    if dt is None:
        return ""
    text = dt.strftime(fmt)
    if with_zone:
        text += f" {dt.tzname()}"
    return text
