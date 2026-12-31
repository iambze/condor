"""Routines that must come back after every Condor restart.

A continuous routine started through MCP/web lives only in the RoutineStore's
memory, so a restart ends it for good (only Telegram-started ones are restored
from the pickle). This reads ``data/routine_autostart.json`` at boot and starts
each enabled entry again:

    [{"routine": "solana_dex_lp_expert/lp_paper_ab", "config": {},
      "server_name": "local", "user_id": 123, "enabled": true}]

An entry with ``interval_sec`` is a scheduled one-shot instead: it is
scheduled again at that interval (web schedules are not restored either):

    [{"routine": "directional_trader/tsmom_rebalancer", "config": {...},
      "interval_sec": 3600, "server_name": "local", "user_id": 123}]

Remove the entry (or set ``enabled`` false) to stop it coming back.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path

logger = logging.getLogger(__name__)

AUTOSTART_FILE = (
    Path(__file__).resolve().parent.parent / "data" / "routine_autostart.json"
)


def _already_running(
    store, routine: str, config: dict, status: str = "running"
) -> bool:
    return any(
        i.get("routine_name") == routine
        and i.get("status") == status
        and (i.get("config") or {}) == config
        for i in store.list_instances()
    )


async def start_autostart_routines(path: Path = AUTOSTART_FILE) -> int:
    """Start every enabled entry that is not already running. Returns the count."""
    if not path.exists():
        return 0
    try:
        entries = json.loads(path.read_text())
    except Exception as e:
        logger.error(f"routine autostart: cannot read {path}: {e}")
        return 0

    from condor.routine_store import get_routine_store

    store = get_routine_store()
    started = 0
    for entry in entries if isinstance(entries, list) else []:
        if not isinstance(entry, dict) or not entry.get("enabled", True):
            continue
        routine = entry.get("routine")
        config = entry.get("config") or {}
        interval = entry.get("interval_sec")
        status = "scheduled" if interval else "running"
        if not routine or _already_running(store, routine, config, status):
            continue
        server = entry.get("server_name", "local")
        user_id = int(entry.get("user_id", 0))
        try:
            if interval:
                iid = await store.schedule(
                    routine, config, server, int(interval), user_id
                )
            else:
                iid = await store.start_continuous(routine, config, server, user_id)
            started += 1
            logger.info(f"routine autostart: {routine} -> {iid}")
        except Exception as e:
            logger.error(f"routine autostart: {routine} failed: {e}")
    return started
