"""The admin's Backup tab: run, inspect and restore agent-config backups.

A view over :mod:`condor.backup` — nothing about what a backup holds lives here.

Admin-only, re-checked in every handler: a restore overwrites every agent's
loops, routines and memory. Runs and restores are written to the audit log.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from condor import backup
from condor.web.auth import get_current_user, require_admin
from condor.web.models import WebUser
from config_manager import get_config_manager

log = logging.getLogger(__name__)
router = APIRouter(prefix="/backup", tags=["backup"])


class RestoreRequest(BaseModel):
    source: str


@router.get("")
async def get_status(user: WebUser = Depends(get_current_user)):
    require_admin(user)
    return await backup.status()


@router.get("/log")
async def get_log(
    tail: int = Query(100, ge=10, le=2000),
    user: WebUser = Depends(get_current_user),
):
    require_admin(user)
    return {"path": str(backup.LOG), "lines": backup.log_tail(tail)}


@router.post("/run")
async def post_run(user: WebUser = Depends(get_current_user)):
    require_admin(user)
    try:
        result = await backup.run_backup(f"web:{user.id}")
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=409, detail=str(e))
    get_config_manager().record_audit(
        "backup_run" if result["ok"] else "backup_run_failed",
        "backup",
        "condor-config",
        user.id,
        {"code": result["code"]},
    )
    return result


@router.post("/restore")
async def post_restore(body: RestoreRequest, user: WebUser = Depends(get_current_user)):
    require_admin(user)
    try:
        result = await backup.restore(body.source, f"web:{user.id}")
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except RuntimeError as e:
        get_config_manager().record_audit(
            "backup_restore_failed",
            "backup",
            body.source,
            user.id,
            {"error": str(e)[:200]},
        )
        status = 409 if "already running" in str(e) else 502
        raise HTTPException(status_code=status, detail=str(e))
    get_config_manager().record_audit(
        "backup_restore",
        "backup",
        body.source,
        user.id,
        {"safety_archive": result["safety_archive"]},
    )
    log.info("Admin %s restored agents from %s", user.id, body.source)
    return result
