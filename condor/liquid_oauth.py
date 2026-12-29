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
        with urllib.request.urlopen(urllib.request.Request(TOKEN_URL, data), timeout=20) as r:
            new = json.load(r)
        latest.update(new)
        latest["expires_at"] = time.time() + int(new.get("expires_in", 3600))
        _write(path, latest)
        return latest["access_token"]
