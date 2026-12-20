"""Closed perp trades, read straight from Hyperliquid's public info API.

The trading API records fills, but not which of them closed a position nor the
PnL Hyperliquid realised on them. Hyperliquid's ``userFillsByTime`` carries
both — a ``dir`` ("Close Long", "Short > Long", …) and a ``closedPnl`` — and it
covers every trade on the wallet, including the ones placed outside Condor.

It needs the *public* wallet address, which the trading API keeps encrypted
with the rest of the connector's credentials, so the address is stored here,
per server, as a plain setting. It is public on-chain data, not a secret.
"""

from __future__ import annotations

import json
import re
import time
from pathlib import Path
from typing import Any

import aiohttp

from condor import paths
from condor.fsutil import atomic_write_json

INFO_URL = "https://api.hyperliquid.xyz/info"
ADDRESS_RE = re.compile(r"^0x[0-9a-fA-F]{40}$")
PAGE_LIMIT = 2000  # the most fills one userFillsByTime response returns
MAX_PAGES = 5
DAY_MS = 86_400_000

_CLOSE_DIRS = {"Close Long": "LONG", "Close Short": "SHORT"}
_FLIP_DIRS = {"Long > Short": "LONG", "Short > Long": "SHORT"}


# ── The wallet setting ──


def _wallets_path() -> Path:
    return paths.data_dir() / "hyperliquid_wallets.json"


def _read_wallets() -> dict[str, str]:
    try:
        data = json.loads(_wallets_path().read_text())
    except (OSError, ValueError):
        return {}
    return {k: v for k, v in data.items() if isinstance(v, str)} if isinstance(data, dict) else {}


def get_wallet(server: str) -> str:
    """The Hyperliquid wallet address saved for a server, or ``""``."""
    return _read_wallets().get(server, "")


def set_wallet(server: str, address: str) -> str:
    """Save (or clear, with ``""``) a server's wallet address. Raises on a malformed one."""
    address = (address or "").strip()
    if address and not ADDRESS_RE.match(address):
        raise ValueError("Not a wallet address (expected 0x followed by 40 hex characters)")
    wallets = _read_wallets()
    if address:
        wallets[server] = address
    else:
        wallets.pop(server, None)
    path = _wallets_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_json(path, wallets)
    return address


# ── The fetch ──


async def fetch_fills(address: str, start_ms: int, session: aiohttp.ClientSession | None = None) -> list[dict]:
    """Every fill since ``start_ms``, oldest first, paging past the 2 000-row cap."""
    own = session is None
    session = session or aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=20))
    fills: list[dict] = []
    seen: set[tuple] = set()
    try:
        cursor = start_ms
        for _ in range(MAX_PAGES):
            payload = {
                "type": "userFillsByTime",
                "user": address,
                "startTime": cursor,
                "aggregateByTime": True,
            }
            async with session.post(INFO_URL, json=payload) as resp:
                resp.raise_for_status()
                page = await resp.json(content_type=None)
            if not isinstance(page, list) or not page:
                break
            page.sort(key=lambda f: f.get("time", 0))
            for f in page:
                key = (f.get("hash"), f.get("tid"), f.get("oid"), f.get("time"), f.get("sz"))
                if key not in seen:
                    seen.add(key)
                    fills.append(f)
            if len(page) < PAGE_LIMIT:
                break
            cursor = int(page[-1].get("time", cursor)) + 1
    finally:
        if own:
            await session.close()
    return fills


# ── The shaping ──


def _num(value: Any) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def closed_trades(fills: list[dict]) -> list[dict]:
    """One row per closing order, newest first.

    A fill closes when its ``dir`` says so, or when it flips the position
    (``Long > Short``), in which case only the part up to the old position size
    is a close. Spot fills (``@123`` / ``PURR/USDC`` coins) are skipped. The
    entry price is derived from Hyperliquid's own ``closedPnl``, so it is the
    average entry Hyperliquid booked, not a reconstruction.
    """
    groups: dict[tuple, dict] = {}
    for f in fills:
        coin = str(f.get("coin") or "")
        if not coin or coin.startswith("@") or "/" in coin:
            continue
        direction = str(f.get("dir") or "")
        sz = abs(_num(f.get("sz")))
        if direction in _CLOSE_DIRS:
            side = _CLOSE_DIRS[direction]
            closed = sz
        elif direction in _FLIP_DIRS:
            side = _FLIP_DIRS[direction]
            closed = min(sz, abs(_num(f.get("startPosition"))))
        else:
            continue
        if closed <= 0:
            continue
        key = (coin, f.get("oid"), side)
        g = groups.get(key)
        if g is None:
            g = groups[key] = {
                "coin": coin,
                "oid": f.get("oid"),
                "side": side,
                "size": 0.0,
                "notional": 0.0,
                "closed_pnl": 0.0,
                "fee": 0.0,
                "time": 0,
                "liquidation": False,
            }
        px = _num(f.get("px"))
        g["size"] += closed
        g["notional"] += closed * px
        g["closed_pnl"] += _num(f.get("closedPnl"))
        # A flip's fee pays for the close and the new open alike; charge the
        # close its share only.
        g["fee"] += _num(f.get("fee")) * (closed / sz if sz else 1.0)
        g["time"] = max(g["time"], int(_num(f.get("time"))))
        g["liquidation"] = g["liquidation"] or bool(f.get("liquidation"))

    rows = []
    for g in groups.values():
        size = g["size"]
        exit_px = g["notional"] / size if size else 0.0
        per_unit = g["closed_pnl"] / size if size else 0.0
        entry_px = exit_px - per_unit if g["side"] == "LONG" else exit_px + per_unit
        rows.append(
            {
                "time": g["time"],
                "coin": g["coin"],
                "trading_pair": f"{g['coin']}-USD",
                "side": g["side"],
                "size": size,
                "entry_price": entry_px,
                "exit_price": exit_px,
                "closed_pnl": g["closed_pnl"],
                "fee": g["fee"],
                "net_pnl": g["closed_pnl"] - g["fee"],
                "liquidation": g["liquidation"],
                "oid": g["oid"],
            }
        )
    rows.sort(key=lambda r: r["time"], reverse=True)
    return rows


async def fetch_closed_trades(address: str, days: int = 90) -> list[dict]:
    start = int(time.time() * 1000) - max(1, days) * DAY_MS
    return closed_trades(await fetch_fills(address, start))
