"""The admin's Backup tab: run, configure, inspect and restore backups.

A view over :mod:`condor.backup` — nothing about what a backup holds lives here.

Admin-only, re-checked in every handler: a restore overwrites configuration
and secrets, and the key endpoint hands out the private key that decrypts
every backup. Runs, restores, settings changes and key reads are audited.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from condor import backup
from condor.web.auth import get_current_user, require_admin
from condor.web.models import WebUser
from config_manager import get_config_manager

log = logging.getLogger(__name__)
router = APIRouter(prefix="/backup", tags=["backup"])


class RestoreRequest(BaseModel):
    source: str
    components: list[str] | None = None


class DestinationRequest(BaseModel):
    remote: str = Field(max_length=300)
    branch: str = Field("main", max_length=100)


class ComponentsRequest(BaseModel):
    components: dict[str, bool]


class KeyImportRequest(BaseModel):
    key: str = Field(max_length=4000)
    replace: bool = False


def _audit(
    action: str, target: str, user: WebUser, details: dict | None = None
) -> None:
    get_config_manager().record_audit(action, "backup", target, user.id, details or {})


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
    except RuntimeError as e:
        raise HTTPException(status_code=409, detail=str(e))
    _audit(
        "backup_run" if result["ok"] else "backup_run_failed",
        "condor-config",
        user,
        {"code": result["code"]},
    )
    return result


@router.put("/components")
async def put_components(
    body: ComponentsRequest, user: WebUser = Depends(get_current_user)
):
    require_admin(user)
    try:
        settings = backup.set_components(body.components)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    _audit(
        "backup_components", "settings", user, {"components": settings["components"]}
    )
    return settings


@router.post("/destination/check")
async def post_destination_check(
    body: DestinationRequest, user: WebUser = Depends(get_current_user)
):
    require_admin(user)
    try:
        return await backup.check_destination(body.remote, body.branch)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.put("/destination")
async def put_destination(
    body: DestinationRequest, user: WebUser = Depends(get_current_user)
):
    require_admin(user)
    try:
        result = await backup.set_destination(body.remote, body.branch)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=409, detail=str(e))
    _audit("backup_destination", result["slug"], user, {"branch": result["branch"]})
    log.info("Admin %s set backup destination to %s", user.id, result["slug"])
    return result


@router.get("/key")
async def get_key(user: WebUser = Depends(get_current_user)):
    """The private key, so the admin can store it off this host."""
    require_admin(user)
    try:
        text = backup.read_private_key()
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    _audit("backup_key_read", "age-key", user)
    return {"key": text, "path": str(backup.KEY_FILE)}


@router.post("/key")
async def post_key(body: KeyImportRequest, user: WebUser = Depends(get_current_user)):
    require_admin(user)
    try:
        result = await backup.import_key(body.key, replace=body.replace)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if result["changed"]:
        _audit("backup_key_import", "age-key", user, {"recipient": result["recipient"]})
    return result


@router.post("/restore")
async def post_restore(body: RestoreRequest, user: WebUser = Depends(get_current_user)):
    require_admin(user)
    try:
        result = await backup.restore(body.source, f"web:{user.id}", body.components)
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except RuntimeError as e:
        _audit("backup_restore_failed", body.source, user, {"error": str(e)[:200]})
        status = 409 if "already running" in str(e) else 502
        raise HTTPException(status_code=status, detail=str(e))
    _audit(
        "backup_restore",
        body.source,
        user,
        {
            "safety_archive": result["safety_archive"],
            "restored": result["restored"],
            "errors": list(result["errors"]),
        },
    )
    log.info("Admin %s restored %s from %s", user.id, result["restored"], body.source)
    return result
