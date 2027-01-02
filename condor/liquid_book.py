"""What an agent holds on the shared Liquid paper account, read from its trade book.

The Liquid account is shared with other trading methods, so its positions are
not all the loop's own. The loop's trade book (``trade_book.json``, written by
the agent's ``trade_book`` routine) is the record of what it opened: entries
with ``status: "open"`` are live, the rest are closed trades with a net PnL.

This module joins that book with a read-only snapshot of the account
(:mod:`condor.liquid_read`) and produces the figures a loop's journal snapshot
line shows: open count, notional exposure at mark, and PnL (realized net from
the book + unrealized from the account). It never reaches the risk gate: the
engine writes it as a separate ``liquid=`` field the snapshot parser ignores.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

log = logging.getLogger(__name__)


def _norm(asset: str) -> str:
    from condor.liquid_read import base_of

    return base_of(asset or "").upper()


def own_figures(book: dict, snap: dict, strategy: str) -> dict[str, Any]:
    """Join the book with an account snapshot. Pure, for tests.

    An open book entry counts only when the account holds a position on that
    asset in the same direction; its share of the live position is capped at
    the size the book says was opened, so a larger position on the asset never
    inflates the figures. An open entry with no live position is reported in
    ``stale`` (stopped out between the fill and the agent closing the entry).
    """
    trades = [t for t in book.get("trades") or [] if t.get("strategy") == strategy]
    realized = sum(
        float(t.get("net") or 0.0)
        for t in trades
        if t.get("status", "closed") != "open"
    )
    live = {}
    for p in snap.get("positions") or []:
        live[
            (_norm(p.get("base") or p.get("symbol", "")), (p.get("side") or "").lower())
        ] = p

    n_open = 0
    exposure = unrealized = 0.0
    stale: list[str] = []
    for t in trades:
        if t.get("status") != "open":
            continue
        asset = _norm(t.get("asset", ""))
        side = "long" if (t.get("side") or "").upper() == "LONG" else "short"
        p = live.get((asset, side))
        size = abs(float(t.get("size") or 0.0))
        live_size = abs(float((p or {}).get("size") or 0.0))
        if not p or live_size <= 0 or size <= 0:
            stale.append(asset)
            continue
        share = min(size, live_size) / live_size
        mark = float(p.get("mark_price") or p.get("entry_price") or 0.0)
        n_open += 1
        exposure += min(size, live_size) * mark
        unrealized += float(p.get("unrealized_pnl") or 0.0) * share
    return {
        "open": n_open,
        "exposure": round(exposure, 2),
        "realized": round(realized, 2),
        "unrealized": round(unrealized, 2),
        "pnl": round(realized + unrealized, 2),
        "stale": stale,
    }


def format_field(fig: dict) -> str:
    """One snapshot-line field. No ``key=$`` part, so the parser skips it."""
    text = (
        f"liquid=open {fig['open']}, exposure {fig['exposure']:.2f} USD, "
        f"pnl {fig['pnl']:+.2f} USD (realized {fig['realized']:+.2f}, "
        f"unrealized {fig['unrealized']:+.2f})"
    )
    if fig.get("stale"):
        text += f", open in book but not on account: {','.join(fig['stale'])}"
    return text


def read_field(book_path: Path, strategy: str) -> str:
    """Blocking: the ``liquid=`` field for a loop, or ``""`` if unreadable."""
    from condor import liquid_read

    try:
        if not book_path.exists() or not liquid_read.available():
            return ""
        book = json.loads(book_path.read_text())
        snap = liquid_read.snapshot()
        if not snap.get("paper"):
            return "liquid=account not in paper mode, not read"
        return format_field(own_figures(book, snap, strategy))
    except Exception:  # noqa: BLE001 - a display figure may never fail a tick
        log.warning("liquid book read failed for %s", book_path, exc_info=True)
        return "liquid=read failed"
