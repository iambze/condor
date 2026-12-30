"""Watch-only accounts (Ledger xpub / address): list, add, delete.

Scoped to a server (``/servers/{name}/watch-only``): the account shows in that
server's portfolio only. Reading needs the same access as the portfolio itself;
adding or deleting needs the server's owner, as other configuration changes do.

The full xpub is accepted on ``POST`` and then never returned: responses carry
a short fingerprint only, and nothing here logs the value.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException

from condor.watchonly import btc
from condor.watchonly.service import (
    MAX_ACCOUNTS,
    build_record,
    get_watch_only_service,
    public_view,
)
from condor.web.auth import require_owner, require_server_access
from condor.web.models import AddWatchOnlyRequest, WatchOnlyAccount, WebUser
from config_manager import get_config_manager

logger = logging.getLogger(__name__)

router = APIRouter(tags=["watch-only"])


@router.get("/servers/{name}/watch-only", response_model=list[WatchOnlyAccount])
async def list_watch_only(name: str, user: WebUser = Depends(require_server_access)):
    cm = get_config_manager()
    return [public_view(r) for r in cm.list_watch_only(name)]


@router.post("/servers/{name}/watch-only", response_model=WatchOnlyAccount)
async def add_watch_only(
    name: str,
    body: AddWatchOnlyRequest,
    user: WebUser = Depends(require_server_access),
):
    cm = get_config_manager()
    require_owner(cm, user.id, name)
    if len(cm.list_watch_only()) >= MAX_ACCOUNTS:
        raise HTTPException(status_code=400, detail="Too many watch-only accounts")
    try:
        record = build_record(body.name, body.network, body.value, name)
    except btc.InvalidAccount as e:
        raise HTTPException(status_code=422, detail=str(e))
    if any(
        r.get("value") == record["value"] and r.get("server") == name
        for r in cm.list_watch_only(name)
    ):
        raise HTTPException(status_code=409, detail="That account is already added")
    cm.add_watch_only(record)
    cm.record_audit(
        "watch_only_added",
        "watch_only",
        record["id"],
        user.id,
        {"network": record["network"], "account": btc.fingerprint(record["value"])},
    )
    return public_view(record)


@router.delete("/servers/{name}/watch-only/{account_id}")
async def delete_watch_only(
    name: str,
    account_id: str,
    user: WebUser = Depends(require_server_access),
):
    cm = get_config_manager()
    require_owner(cm, user.id, name)
    existing = [r for r in cm.list_watch_only(name) if r.get("id") == account_id]
    if not existing:
        raise HTTPException(status_code=404, detail="No such account")
    cm.remove_watch_only(account_id)
    cm.record_audit("watch_only_removed", "watch_only", account_id, user.id)
    get_watch_only_service().forget(account_id)
    return {"ok": True}
