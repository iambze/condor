"""The Liquid paper account, read-only, for the Trade page's "Liquid (paper)" tab.

Liquid is connected per host (one OAuth token, see ``condor.liquid_oauth``),
not per Hummingbot server, so the route is admin-only and unscoped. It only
reads: orders still go through the agents' paper-guarded proxy.
"""

from __future__ import annotations

import asyncio
import logging
import time

from fastapi import APIRouter, Depends

from condor import liquid_read
from condor.web.auth import get_current_user, require_admin
from condor.web.models import WebUser

logger = logging.getLogger(__name__)

router = APIRouter(tags=["liquid"])

_CACHE_TTL = 15.0
_cache: tuple[float, dict] | None = None
_lock = asyncio.Lock()


@router.get("/liquid/paper")
async def get_paper(user: WebUser = Depends(get_current_user)):
    require_admin(user)
    global _cache
    if not liquid_read.available():
        return {"available": False}
    async with _lock:  # one upstream read at a time, however many tabs poll
        if _cache and time.monotonic() - _cache[0] < _CACHE_TTL:
            return _cache[1]
        try:
            snap = await asyncio.to_thread(liquid_read.snapshot)
            body = {"available": True, "error": None, **snap}
        except Exception as e:  # noqa: BLE001 - network / OAuth: show it, never 500
            logger.warning("Liquid paper read failed: %s", e)
            # The message is Liquid's or the token store's, never a host address.
            body = {
                "available": True,
                "error": f"{type(e).__name__}: {str(e)[:200]}",
                "paper": None,
                "account": None,
                "positions": [],
                "orders": [],
                "closed": [],
            }
        _cache = (time.monotonic(), body)
        return body
