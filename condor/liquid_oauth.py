"""OAuth token store for Liquid Co-Invest Computer (https://coinvest-computer.liquid.trade).

The server rotates the refresh token on every refresh, so two processes
refreshing at once would invalidate each other. Every refresh therefore happens
under an exclusive file lock, and the token is re-read after taking it: if
another process already refreshed, its token is used instead of burning a second
refresh token.
"""

from __future__ import annotations

import fcntl
import json
import os
import time
import urllib.parse
import urllib.request
from pathlib import Path

BASE = "https://coinvest-computer.liquid.trade"
MCP_URL = f"{BASE}/mcp"
TOKEN_URL = f"{BASE}/oauth/token"
# Refresh this long before the access token expires.
SKEW = 120


def token_path() -> Path:
    return Path(os.environ.get("LIQUID_OAUTH_FILE") or Path.home() / ".liquid_oauth" / "token.json")


def _read(path: Path) -> dict:
    return json.loads(path.read_text())


def _write(path: Path, tok: dict) -> None:
    tmp = path.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(tok, f)
    os.replace(tmp, path)


def _fresh(tok: dict) -> bool:
    return time.time() < float(tok.get("expires_at", 0)) - SKEW


ALERT_EVERY = 6 * 3600


def _env(name: str) -> str:
    """Env var, falling back to the repo's .env (the proxy may run without it)."""
    if os.environ.get(name):
        return os.environ[name]
    try:
        for line in (Path(__file__).resolve().parent.parent / ".env").read_text().splitlines():
            k, _, v = line.partition("=")
            if k.strip() == name:
                return v.strip().strip("'\"")
    except OSError:
        pass
    return ""


def _alert(path: Path, reason: str) -> None:
    """Tell the admin on Telegram that the token cannot be refreshed (at most every 6h).

    Best effort: an alert that fails must never mask the refresh error itself.
    """
    try:
        stamp = path.with_suffix(".alerted")
        if stamp.exists() and time.time() - stamp.stat().st_mtime < ALERT_EVERY:
            return
        token, chat = _env("TELEGRAM_TOKEN"), _env("ADMIN_USER_ID")
        if not (token and chat):
            return
        text = (
            "Liquid: renouvellement du token OAuth impossible, le proxy Liquid est "
            f"hors service ({reason[:200]}). Il faut se reconnecter à Liquid."
        )
        body = urllib.parse.urlencode({"chat_id": chat, "text": text}).encode()
        urllib.request.urlopen(
            urllib.request.Request(f"https://api.telegram.org/bot{token}/sendMessage", body),
            timeout=10,
        ).close()
        stamp.touch()
    except Exception:
        pass


def get_access_token(force: bool = False) -> str:
    """A valid access token, refreshing under a cross-process lock if needed."""
    path = token_path()
    tok = _read(path)
    if not force and _fresh(tok):
        return tok["access_token"]
    lock = path.with_suffix(".lock")
    with open(lock, "a") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX)
        latest = _read(path)
        if latest.get("access_token") != tok.get("access_token") and _fresh(latest):
            return latest["access_token"]  # someone else refreshed while we waited
        data = urllib.parse.urlencode(
            {
                "grant_type": "refresh_token",
                "refresh_token": latest["refresh_token"],
                "client_id": latest["client_id"],
            }
        ).encode()
        try:
            with urllib.request.urlopen(urllib.request.Request(TOKEN_URL, data), timeout=20) as r:
                new = json.load(r)
        except Exception as e:
            _alert(path, f"{type(e).__name__}: {e}")
            raise
        latest.update(new)
        latest["expires_at"] = time.time() + int(new.get("expires_in", 3600))
        _write(path, latest)
        return latest["access_token"]


if __name__ == "__main__":
    # Keep-alive for cron: force a refresh so an expired/revoked refresh token is
    # noticed (and alerted) within hours instead of at the next agent call.
    get_access_token(force=True)
