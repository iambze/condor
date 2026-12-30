"""Stdio MCP proxy in front of Liquid Co-Invest Computer.

Why a proxy: the Claude MCP client cannot refresh an OAuth token on its own, and
Liquid's paper/live mode is scoped to the *connection*, so a fresh connection can
silently be live. This proxy therefore

* injects an always-valid bearer token (``condor.liquid_oauth``);
* refuses every order-placing tool unless ``paper_trading_status`` says ENABLED,
  checked on every call, never cached;
* never exposes money movement (deposit / earn / on-ramp / address generation)
  nor the tools that turn paper off or reset it.

Everything else is forwarded verbatim.
"""

from __future__ import annotations

import asyncio
import json
import urllib.error
import urllib.request

import mcp.types as types
from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server

from condor.liquid_oauth import MCP_URL, get_access_token

# Tools that open, change or close exposure: only allowed while paper is ON.
GUARDED = {
    "execute_order", "close_position", "close_positions_batch",
    "execute_tpsl", "modify_position", "set_trailing_stop", "remove_trailing_stop",
    "cancel_order", "execute_prediction_order",
    "close_prediction_position", "cancel_prediction_order",
}
# Never exposed: money movement, and switching paper off / wiping it.
BLOCKED = {
    "disable_paper_trading", "reset_paper_account", "show_deposit",
    "generate_deposit_address", "create_onramp_session", "deposit_earn",
    "withdraw_earn", "enable_automated_trading", "disable_automated_trading",
    # The account is shared with another strategy: leverage is account- and
    # pair-wide (re-prices positions we did not open), a batch bypasses the
    # one-order-at-a-time ownership checks, and enable_trading may switch the
    # connection towards live.
    "update_leverage", "execute_orders_batch", "enable_trading",
}
INTERNAL_PREFIX = "_"

_sid: str | None = None
_lock = asyncio.Lock()


def _post(body: dict, retry: bool = True) -> dict | None:
    global _sid
    headers = {
        "content-type": "application/json",
        "accept": "application/json, text/event-stream",
        "authorization": f"Bearer {get_access_token()}",
    }
    if _sid:
        headers["mcp-session-id"] = _sid
    req = urllib.request.Request(MCP_URL, json.dumps(body).encode(), headers)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            _sid = r.headers.get("mcp-session-id") or _sid
            raw = r.read().decode()
    except urllib.error.HTTPError as e:
        if e.code in (400, 401, 404) and retry:
            get_access_token(force=e.code == 401)
            _sid = None
            _init()
            return _post(body, retry=False)
        raise
    for line in raw.splitlines():
        if line.startswith("data:"):
            raw = line[5:]
    return json.loads(raw) if raw.strip() else None


def _init() -> None:
    global _sid
    _sid = None
    _post(
        {"jsonrpc": "2.0", "id": 1, "method": "initialize",
         "params": {"protocolVersion": "2025-03-26", "capabilities": {},
                    "clientInfo": {"name": "condor-liquid-proxy", "version": "1"}}},
        retry=False,
    )
    _post({"jsonrpc": "2.0", "method": "notifications/initialized"}, retry=False)


def _remote(method: str, params: dict | None = None) -> dict:
    if _sid is None:
        _init()
    resp = _post({"jsonrpc": "2.0", "id": 2, "method": method, "params": params or {}})
    if resp is None or "error" in resp:
        raise RuntimeError(json.dumps((resp or {}).get("error", "empty response")))
    return resp["result"]


def _call_text(name: str, args: dict) -> str:
    res = _remote("tools/call", {"name": name, "arguments": args})
    return "\n".join(c.get("text", "") for c in res.get("content", []))


async def on_list_tools(ctx, params) -> types.ListToolsResult:
    async with _lock:
        res = await asyncio.to_thread(_remote, "tools/list")
    out = []
    for t in res["tools"]:
        n = t["name"]
        if n in BLOCKED or n.startswith(INTERNAL_PREFIX):
            continue
        out.append(types.Tool(name=n, description=t.get("description", ""),
                              input_schema=t.get("inputSchema", {"type": "object"})))
    return types.ListToolsResult(tools=out)


async def on_call_tool(ctx, params) -> types.CallToolResult:
    name, arguments = params.name, params.arguments or {}

    def run() -> str:
        if name in BLOCKED or name.startswith(INTERNAL_PREFIX):
            return f"REFUSED: {name} is not available through Condor."
        if name in GUARDED:
            status = _call_text("paper_trading_status", {})
            if "ENABLED" not in status.split(".")[0].upper():
                return ("REFUSED: paper trading is not enabled on this Liquid connection, "
                        "so this order would be LIVE. Call enable_paper_trading first.")
        return _call_text(name, arguments)

    try:
        async with _lock:
            text = await asyncio.to_thread(run)
    except Exception as e:  # network / auth: report, never crash the session
        return types.CallToolResult(content=[types.TextContent(type="text", text=f"ERROR: {e}")], is_error=True)
    return types.CallToolResult(content=[types.TextContent(type="text", text=text)])


server = Server("liquid", on_list_tools=on_list_tools, on_call_tool=on_call_tool)


def main() -> None:
    async def _run() -> None:
        async with stdio_server() as (r, w):
            await server.run(r, w, server.create_initialization_options())

    asyncio.run(_run())
