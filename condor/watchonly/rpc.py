"""Polite JSON-RPC client for the watch-only scanners (Solana, Ethereum).

Public endpoints only, tried in order. Each endpoint gets ``RETRIES`` attempts
with backoff on 429/5xx/network errors; a JSON-RPC error or another 4xx moves
straight to the next endpoint. Error messages carry the host and status only,
never the request (it holds the account address).
"""

from __future__ import annotations

import asyncio
import os
from dataclasses import dataclass
from typing import Any, Sequence

import aiohttp

RETRIES = 2
BACKOFF = 1.5  # seconds, times the attempt number
REQUEST_TIMEOUT = 20.0


class RpcError(RuntimeError):
    """Every endpoint failed. ``str(e)`` lists hosts and statuses only."""


@dataclass
class RpcResult:
    value: Any
    host: str


def endpoints(env_var: str, defaults: Sequence[str]) -> list[str]:
    """``defaults``, preceded by a comma-separated override from ``env_var``."""
    extra = [u.strip() for u in os.environ.get(env_var, "").split(",") if u.strip()]
    return extra + [u for u in defaults if u not in extra]


def _host(url: str) -> str:
    return url.split("//", 1)[-1].split("/", 1)[0].split("?", 1)[0]


async def call(
    session: aiohttp.ClientSession,
    urls: Sequence[str],
    method: str,
    params: list,
) -> RpcResult:
    errors: list[str] = []
    body = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
    for url in urls:
        host = _host(url)
        for attempt in range(RETRIES):
            try:
                async with session.post(
                    url,
                    json=body,
                    timeout=aiohttp.ClientTimeout(total=REQUEST_TIMEOUT),
                ) as resp:
                    if resp.status == 200:
                        data = await resp.json(content_type=None)
                        if isinstance(data, dict) and "result" in data:
                            return RpcResult(data["result"], host)
                        code = (
                            (data.get("error") or {}).get("code")
                            if isinstance(data, dict)
                            else None
                        )
                        errors.append(f"{host}: rpc error {code}")
                        break
                    errors.append(f"{host}: HTTP {resp.status}")
                    if resp.status != 429 and resp.status < 500:
                        break
            except asyncio.CancelledError:
                raise
            except Exception as e:  # network, timeout, bad JSON
                errors.append(f"{host}: {type(e).__name__}")
            await asyncio.sleep(BACKOFF * (attempt + 1))
    raise RpcError("; ".join(errors[-4:]) or "no endpoint answered")
