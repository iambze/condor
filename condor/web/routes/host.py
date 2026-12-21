"""The admin's Host page: health of the machine Condor runs on.

A view over :mod:`condor.host_status` — no psutil or docker call lives here.

Admin-only, re-checked in every handler: the page exposes process command
lines, container names and system state, and its Docker controls can stop
hummingbot-api or Gateway. Each Docker action is written to the audit log.

"Live" is the page polling ``GET /host`` every few seconds while it is open;
the engine keeps the previous counters, so each poll reports rates since the
last one and nothing runs when nobody is looking.
"""

from __future__ import annotations

import asyncio
import logging

from fastapi import APIRouter, Depends, HTTPException, Query

from condor import host_history, host_status
from condor.web.auth import get_current_user, require_admin
from condor.web.models import WebUser
from config_manager import get_config_manager

log = logging.getLogger(__name__)
router = APIRouter(prefix="/host", tags=["host"])


@router.get("")
async def get_snapshot(user: WebUser = Depends(get_current_user)):
    """Full snapshot: host, CPU, memory, disks, I/O, processes, system, Docker, alerts."""
    require_admin(user)
    return await host_status.snapshot()


@router.get("/summary")
async def get_summary(user: WebUser = Depends(get_current_user)):
    """The handful of numbers the top-bar indicator shows."""
    require_admin(user)
    return host_status.summary(await host_status.snapshot())


@router.get("/history")
async def get_history(
    period: str = Query("1D"),
    user: WebUser = Depends(get_current_user),
):
    """Recorded vitals over ``period`` (12H, 1D, 1W, 1M), bucketed for a chart."""
    require_admin(user)
    if period not in host_history.PERIODS:
        raise HTTPException(status_code=400, detail=f"Unknown period '{period}'")
    return await asyncio.to_thread(host_history.series, period)


@router.get("/docker/{name}/logs")
async def get_container_logs(
    name: str,
    tail: int = Query(200, ge=10, le=2000),
    user: WebUser = Depends(get_current_user),
):
    require_admin(user)
    try:
        return await host_status.docker_logs(name, tail)
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.post("/docker/{name}/{action}")
async def post_container_action(
    name: str,
    action: str,
    user: WebUser = Depends(get_current_user),
):
    require_admin(user)
    if action not in host_status.DOCKER_ACTIONS:
        raise HTTPException(status_code=400, detail=f"Unknown action '{action}'")
    try:
        result = await host_status.docker_action(name, action)
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except RuntimeError as e:
        get_config_manager().record_audit(
            f"docker_{action}_failed",
            "container",
            name,
            user.id,
            {"error": str(e)[:200]},
        )
        raise HTTPException(status_code=502, detail=str(e))
    get_config_manager().record_audit(f"docker_{action}", "container", name, user.id)
    log.info("Admin %s ran docker %s on %s", user.id, action, name)
    return result
