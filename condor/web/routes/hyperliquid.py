"""Hyperliquid's own record of closed trades and orders, for the Trade and Portfolio tabs."""

from __future__ import annotations

import logging
import time

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from condor import hyperliquid_fills
from condor.web.auth import require_owner, require_server_access
from condor.web.models import WebUser
from condor.web.routes._errors import upstream_error
from config_manager import get_config_manager

logger = logging.getLogger(__name__)

router = APIRouter(tags=["hyperliquid"])

_CACHE_TTL = 30.0
_cache: dict[tuple[str, int | str], tuple[float, list[dict]]] = {}


class WalletBody(BaseModel):
    address: str = ""


@router.get("/servers/{name}/hyperliquid/wallet")
async def get_wallet(name: str, user: WebUser = Depends(require_server_access)):
    return {"address": hyperliquid_fills.get_wallet(name)}


@router.put("/servers/{name}/hyperliquid/wallet")
async def put_wallet(
    name: str, body: WalletBody, user: WebUser = Depends(require_server_access)
):
    require_owner(get_config_manager(), user.id, name)
    try:
        address = hyperliquid_fills.set_wallet(name, body.address)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    for key in [k for k in _cache if k[0] == name]:
        _cache.pop(key, None)
    return {"address": address}


@router.get("/servers/{name}/hyperliquid/closed-trades")
async def get_closed_trades(
    name: str,
    days: int = Query(90, ge=1, le=365),
    user: WebUser = Depends(require_server_access),
):
    address = hyperliquid_fills.get_wallet(name)
    if not address:
        return {"address": "", "trades": []}
    key = (name, days)
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < _CACHE_TTL:
        return {"address": address, "trades": hit[1]}
    try:
        trades = await hyperliquid_fills.fetch_closed_trades(address, days)
    except Exception as e:  # noqa: BLE001 - upstream is a public HTTP API
        logger.warning("Hyperliquid closed trades fetch failed for %s: %s", name, e)
        raise upstream_error("Failed to fetch closed trades from Hyperliquid", e)
    _cache[key] = (time.monotonic(), trades)
    return {"address": address, "trades": trades}


@router.get("/servers/{name}/hyperliquid/capital-flows")
async def get_capital_flows(
    name: str,
    days: int = Query(365, ge=1, le=365),
    user: WebUser = Depends(require_server_access),
):
    """Deposits and withdrawals, so the chart's PNL can leave them out."""
    address = hyperliquid_fills.get_wallet(name)
    if not address:
        return {"address": "", "flows": []}
    key = (name, f"flows{days}")
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < _CACHE_TTL:
        return {"address": address, "flows": hit[1]}
    try:
        flows = await hyperliquid_fills.fetch_capital_flows(address, days)
    except Exception as e:  # noqa: BLE001 - upstream is a public HTTP API
        logger.warning("Hyperliquid capital flows fetch failed for %s: %s", name, e)
        raise upstream_error("Failed to fetch capital flows from Hyperliquid", e)
    _cache[key] = (time.monotonic(), flows)
    return {"address": address, "flows": flows}


@router.get("/servers/{name}/hyperliquid/order-history")
async def get_order_history(name: str, user: WebUser = Depends(require_server_access)):
    address = hyperliquid_fills.get_wallet(name)
    if not address:
        return {"address": "", "orders": []}
    key = (name, "orders")
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < _CACHE_TTL:
        return {"address": address, "orders": hit[1]}
    try:
        orders = await hyperliquid_fills.fetch_order_history(address)
    except Exception as e:  # noqa: BLE001 - upstream is a public HTTP API
        logger.warning("Hyperliquid order history fetch failed for %s: %s", name, e)
        raise upstream_error("Failed to fetch order history from Hyperliquid", e)
    _cache[key] = (time.monotonic(), orders)
    return {"address": address, "orders": orders}
