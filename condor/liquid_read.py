"""Read-only view of the Liquid paper account, for the Trade page.

Talks to Liquid Co-Invest Computer on its own MCP session (the agents' proxy in
``mcp_servers.liquid`` keeps its own), and can only call the read tools listed
in ``READ_TOOLS``: nothing here can place, change or cancel an order.

Paper/live is scoped to the Liquid *connection*, so a fresh session could be
live. Every payload carries its mode, and a snapshot is only returned when all
three of them say paper; otherwise the caller gets ``paper=False`` and no
figures, so a live account is never shown under a "paper" label.
"""

from __future__ import annotations

import json
import threading
import urllib.error
import urllib.request
from typing import Any

from condor.liquid_oauth import MCP_URL, get_access_token, token_path

READ_TOOLS = frozenset({"get_portfolio", "view_open_orders", "get_position_history"})
HISTORY_LIMIT = 50


class LiquidReader:
    """One MCP session, serialised by a lock (the session id is shared state)."""

    def __init__(self) -> None:
        self._sid: str | None = None
        self._lock = threading.Lock()

    def _post(self, body: dict, retry: bool = True) -> dict | None:
        headers = {
            "content-type": "application/json",
            "accept": "application/json, text/event-stream",
            "authorization": f"Bearer {get_access_token()}",
        }
        if self._sid:
            headers["mcp-session-id"] = self._sid
        req = urllib.request.Request(MCP_URL, json.dumps(body).encode(), headers)
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                self._sid = r.headers.get("mcp-session-id") or self._sid
                raw = r.read().decode()
        except urllib.error.HTTPError as e:
            if e.code in (400, 401, 404) and retry:
                get_access_token(force=e.code == 401)
                self._init()
                return self._post(body, retry=False)
            raise
        for line in raw.splitlines():
            if line.startswith("data:"):
                raw = line[5:]
        return json.loads(raw) if raw.strip() else None

    def _init(self) -> None:
        self._sid = None
        self._post(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": {},
                    "clientInfo": {"name": "condor-liquid-reader", "version": "1"},
                },
            },
            retry=False,
        )
        self._post(
            {"jsonrpc": "2.0", "method": "notifications/initialized"}, retry=False
        )

    def call(self, name: str, args: dict | None = None) -> dict:
        """The structured result of a read tool."""
        if name not in READ_TOOLS:
            raise PermissionError(f"{name} is not a read tool")
        with self._lock:
            if self._sid is None:
                self._init()
            resp = self._post(
                {
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {"name": name, "arguments": args or {}},
                }
            )
        if resp is None or "error" in resp:
            raise RuntimeError(json.dumps((resp or {}).get("error", "empty response")))
        result = resp["result"]
        if result.get("isError"):
            text = " ".join(c.get("text", "") for c in result.get("content", []))
            raise RuntimeError(text[:300] or f"{name} failed")
        return result.get("structuredContent") or {}


def _f(v: Any) -> float | None:
    try:
        return None if v is None or v == "" else float(v)
    except (TypeError, ValueError):
        return None


def base_of(symbol: str) -> str:
    """``VVV-PERP`` -> ``VVV``, ``xyz:DRAM-PERP`` -> ``xyz:DRAM``, ``XRP`` -> ``XRP``."""
    s = symbol or ""
    return s[: -len("-PERP")] if s.upper().endswith("-PERP") else s


def normalize(portfolio: dict, orders: dict, history: dict) -> dict:
    """The three tool payloads -> one snapshot; figures only if all are paper."""
    paper = (
        portfolio.get("paper") is True
        and orders.get("paper") is True
        and history.get("mode") == "paper"
    )
    if not paper:
        return {
            "paper": False,
            "account": None,
            "positions": [],
            "orders": [],
            "closed": [],
        }

    acct = portfolio.get("account") or {}
    positions = [
        {
            "symbol": p.get("symbol", ""),
            "base": base_of(p.get("symbol", "")),
            "side": (p.get("side") or "").lower(),
            "size": _f(p.get("size")),
            "entry_price": _f(p.get("entryPx")),
            "mark_price": _f(p.get("markPx")),
            "leverage": _f(p.get("leverage")),
            "unrealized_pnl": _f(p.get("unrealizedPnl")),
            "roe": _f(p.get("returnOnEquity")),
            "liquidation_price": _f(p.get("liquidationPx")),
            "margin": _f(p.get("marginUsed")),
            "take_profit": _f(p.get("tp")),
            "stop_loss": _f(p.get("sl")),
        }
        for p in portfolio.get("positions") or []
    ]
    open_orders = [
        {
            "id": str(o.get("id", "")),
            "symbol": o.get("symbol", ""),
            "base": base_of(o.get("symbol", "")),
            "side": (o.get("side") or "").lower(),
            "kind": o.get("kind") or "",
            "size": _f(o.get("size")),
            "limit_price": _f(o.get("limitPx")),
            "trigger_price": _f(o.get("triggerPx")),
            "reduce_only": bool(o.get("reduceOnly")),
            "placed_at": o.get("placedAt"),
        }
        for o in orders.get("orders") or []
    ]
    closed = []
    for h in history.get("positions") or []:
        if h.get("status") != "closed":
            continue
        fees = sum(_f(v) or 0.0 for v in (h.get("feesByToken") or {}).values())
        gross = _f(h.get("grossRealizedPnl"))
        closed.append(
            {
                "symbol": h.get("symbol", ""),
                "base": base_of(h.get("symbol", "")),
                "side": (h.get("side") or "").lower(),
                "opened_at": h.get("openedAt"),
                "closed_at": h.get("closedAt"),
                "size": _f(h.get("entrySize")),
                "entry_price": _f(h.get("averageEntryPrice")),
                "exit_price": _f(h.get("averageExitPrice")),
                "gross_pnl": gross,
                "fees": fees,
                "net_pnl": None if gross is None else gross - fees,
                "complete": bool(h.get("entryComplete") and h.get("endComplete")),
            }
        )
    return {
        "paper": True,
        "account": {
            "equity": _f(acct.get("equity")),
            "available": _f(acct.get("available_balance")),
            "margin_used": _f(acct.get("margin_used")),
        },
        "positions": positions,
        "orders": open_orders,
        "closed": closed,
        "history_note": history.get("coverageNote") or "",
    }


_reader: LiquidReader | None = None


def available() -> bool:
    """Whether this host is connected to Liquid at all."""
    return token_path().exists()


def snapshot() -> dict:
    """Blocking: read the paper account. Run it in a thread."""
    global _reader
    if _reader is None:
        _reader = LiquidReader()
    return normalize(
        _reader.call("get_portfolio"),
        _reader.call("view_open_orders"),
        _reader.call(
            "get_position_history", {"status": "closed", "limit": HISTORY_LIMIT}
        ),
    )
