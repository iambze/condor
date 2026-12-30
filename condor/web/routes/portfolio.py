from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query

from condor.fetchers.portfolio import (
    PORTFOLIO_HISTORY_RANGES,
    UNIFIED_ACCOUNT_NOTE,
    balance_value,
    dedupe_unified_accounts,
)
from condor.server_data_service import ServerDataType, get_server_data_service
from condor.watchonly.service import get_watch_only_service
from condor.web.auth import require_server_access
from condor.web.models import (
    BalanceItem,
    ConnectorBalance,
    PortfolioHistoryPoint,
    PortfolioHistoryResponse,
    PortfolioResponse,
    WebUser,
)
from condor.web.routes._errors import offline_hint, upstream_error
from config_manager import get_config_manager

logger = logging.getLogger(__name__)

router = APIRouter(tags=["portfolio"])


@router.get("/servers/{name}/portfolio", response_model=PortfolioResponse)
async def get_portfolio(
    name: str,
    refresh: bool = Query(False),
    user: WebUser = Depends(require_server_access),
):
    cm = get_config_manager()

    try:
        if refresh:
            # Bypass SDS cache — force exchange re-fetch via Hummingbot
            from condor.fetchers.portfolio import fetch_portfolio_refreshed

            client = await cm.get_client(name)
            state = await fetch_portfolio_refreshed(client)
            # Update SDS cache so subsequent non-refresh reads get fresh data
            get_server_data_service().put(name, ServerDataType.PORTFOLIO, state)
        else:
            state = await get_server_data_service().get_or_fetch(
                name, ServerDataType.PORTFOLIO
            )
    except Exception as e:
        logger.exception("Portfolio fetch failed for '%s'", name)
        raise upstream_error("Failed to get portfolio", e)

    if state is None:
        # Check if fetch is registered
        sds = get_server_data_service()
        registered = ServerDataType.PORTFOLIO in sds._fetch_registry
        logger.warning(
            "Portfolio returned None for %s (fetch registered: %s, health: %s)",
            name,
            registered,
            (
                sds.get_server_health(name).status.value
                if name in sds._health
                else "unknown"
            ),
        )
        raise HTTPException(
            status_code=502,
            detail=f"Failed to get portfolio: server '{name}' returned no data"
            + ("" if registered else " (fetch not registered — try restarting)"),
        )

    # Parse portfolio state into structured response
    # API returns: {account_name: {connector_name: [balance_dicts]}}
    state, unified = dedupe_unified_accounts(state)
    connectors: list[ConnectorBalance] = []
    total_usd = 0.0

    if isinstance(state, dict):
        for account_name, account_data in state.items():
            if not isinstance(account_data, dict):
                continue

            for connector_name, connector_balances in account_data.items():
                if not isinstance(connector_balances, list):
                    continue

                balances: list[BalanceItem] = []
                connector_total = 0.0

                for item in connector_balances:
                    if not isinstance(item, dict):
                        continue
                    token = item.get("token", item.get("asset", ""))
                    total_bal = float(item.get("units", item.get("total_balance", 0)))
                    available = float(
                        item.get(
                            "available_units", item.get("available_balance", total_bal)
                        )
                    )
                    usd_val = balance_value(item)

                    if not token:
                        continue

                    balances.append(
                        BalanceItem(
                            token=token,
                            total=total_bal,
                            available=available,
                            usd_value=usd_val,
                        )
                    )
                    connector_total += usd_val

                # Filter out zero-value tokens and sort by value descending
                balances = [b for b in balances if b.usd_value >= 0.01]
                balances.sort(key=lambda b: b.usd_value, reverse=True)

                connectors.append(
                    ConnectorBalance(
                        connector=connector_name,
                        balances=balances,
                        total_usd=connector_total,
                        note=(
                            UNIFIED_ACCOUNT_NOTE
                            if (account_name, connector_name) in unified
                            else None
                        ),
                    )
                )

    # Watch-only accounts (Ledger xpub / address). Known limitation: the history
    # chart below comes from the Hummingbot server's own snapshots and never
    # includes them.
    watch_only = await _watch_only_connectors(name)
    connectors.extend(watch_only)
    watch_only_usd = sum(c.total_usd for c in watch_only)

    total_usd = sum(c.total_usd for c in connectors)
    return PortfolioResponse(
        server=name,
        connectors=connectors,
        total_usd=total_usd,
        watch_only_usd=watch_only_usd,
    )


async def _watch_only_connectors(server: str) -> list[ConnectorBalance]:
    """One connector per watch-only account; ``[]`` on any failure.

    An explorer outage must never break the exchange portfolio, so everything
    here is guarded; a single failing account comes back as a connector with an
    ``error`` instead.
    """
    try:
        records = get_config_manager().list_watch_only(server)
        if not records:
            return []
        rows = await get_watch_only_service().balances(
            records, await _server_usd_prices(server, records)
        )
        out: list[ConnectorBalance] = []
        for r in rows:
            usd = r.usd_value
            out.append(
                ConnectorBalance(
                    connector=f"ledger · {r.name}",
                    balances=(
                        [
                            BalanceItem(
                                token=r.symbol,
                                total=r.balance,
                                # staked coins are owned but not spendable
                                available=max(r.balance - r.staked, 0.0),
                                usd_value=usd,
                            )
                        ]
                        if r.balance > 0
                        else []
                    ),
                    total_usd=usd,
                    note=_watch_only_note(r),
                    watch_only=True,
                    network=r.network,
                    account_id=r.id,
                    error=r.error,
                )
            )
        return out
    except Exception:
        logger.warning("Watch-only balances unavailable", exc_info=True)
        return []


def _watch_only_note(r) -> Optional[str]:
    """``"14.5 SOL staked"`` / ``"4 used addresses"``, or ``None``."""
    parts = []
    if r.staked > 0:
        parts.append(f"{r.staked:.4f}".rstrip("0").rstrip(".") + f" {r.symbol} staked")
    if r.used_addresses:
        parts.append(f"{r.used_addresses} used addresses")
    return " · ".join(parts) or None


async def _server_usd_prices(server: str, records: list[dict]) -> dict[str, float]:
    """``{symbol: usd}`` from the server's own ticker pool when it is warm."""
    from condor.watchonly.service import NETWORK_SYMBOL

    try:
        from condor.market_rates import get_price_pool
        from condor.rates import find_rate

        pool = await asyncio.wait_for(get_price_pool(server), 3.0)
        if not pool:
            return {}
        out = {}
        for sym in {NETWORK_SYMBOL.get(r.get("network", "btc")) for r in records}:
            price = find_rate(pool, f"{sym}-USD") if sym else None
            if price:
                out[sym] = price
        return out
    except Exception:
        return {}


@router.get(
    "/servers/{name}/portfolio/history", response_model=PortfolioHistoryResponse
)
async def get_portfolio_history(
    name: str,
    range: str = Query("1D", pattern="^(6H|12H|1D|1W|1M|3M|6M|1Y|ALL)$"),
    breakdown: bool = Query(False),
    end: Optional[int] = Query(
        None,
        ge=0,
        description="Unix seconds the window ends at (scrolling back in time). "
        "Omitted, or not in the past, means the live window ending now.",
    ),
    user: WebUser = Depends(require_server_access),
):

    # The raw snapshots are the same regardless of *breakdown* (parsing happens
    # below), so the cache key is the range (plus the window end when scrolled
    # back; the dashboard rounds it so neighbours share an entry). SDS coalesces concurrent
    # reads of the same expired key into one backend fetch.
    _, interval = PORTFOLIO_HISTORY_RANGES[range]
    fetch_params: dict = {"range_key": range}
    # isinstance: a direct call (tests) passes the Query() default object.
    if isinstance(end, int) and end < time.time():
        fetch_params["end_time"] = end

    # A failed read is not an empty history. SDS hands back the last good
    # value when a fetch fails, so ``None`` here means the server did not
    # answer and never has for this range — said in band, as the bots route
    # says it, rather than as an empty ``points`` the chart reads as "no
    # history" (FP-10).
    try:
        history = await get_server_data_service().get_or_fetch(
            name, ServerDataType.PORTFOLIO_HISTORY, **fetch_params
        )
    except Exception as e:
        logger.warning("Failed to get portfolio history: %s", e)
        return PortfolioHistoryResponse(
            server=name,
            points=[],
            interval=interval,
            server_online=False,
            error_hint=offline_hint(e),
        )
    if history is None:
        return PortfolioHistoryResponse(
            server=name,
            points=[],
            interval=interval,
            server_online=False,
            error_hint="Unable to reach server",
        )

    logger.debug("Portfolio history response shape: %s", type(history))
    if isinstance(history, dict):
        logger.debug("Portfolio history keys: %s", list(history.keys()))

    entries, keyed = _extract_snapshot_entries(history)
    max_gap = _forward_fill_max_gap(interval)

    # Forward-fill: track per-connector totals so a connector missing from one
    # snapshot (an exchange that did not answer) carries its last known value
    # instead of dropping to 0 — but only for ``max_gap``. A connector absent
    # for longer was removed, and carrying it forever kept deleted (testnet)
    # accounts in every later point.
    points: list[PortfolioHistoryPoint] = []
    last_seen: dict[str, tuple[float, float]] = {}
    for ts, snapshot in entries:
        state = _snapshot_state(snapshot, keyed)
        # The headline total drops the Hyperliquid unified-account duplicate;
        # the history must count the same thing or its change is inflated.
        state, unified = dedupe_unified_accounts(state)
        total = (
            0
            if keyed or unified
            else snapshot.get("total_value", snapshot.get("total_usd", 0))
        )
        if total == 0:
            # Sum token values from nested structure
            # API returns {timestamp, state: {account: {connector: [balances]}}}
            cur_totals = _extract_connector_totals(state)
            if cur_totals:
                _forward_fill(cur_totals, last_seen, ts, max_gap)
            total = sum(cur_totals.values())
        if keyed and total <= 0:
            # Dict-keyed payloads historically drop zero-total points
            continue
        points.append(PortfolioHistoryPoint(timestamp=ts, total_usd=float(total)))

    points.sort(key=lambda p: p.timestamp)

    top_tokens: list[str] = []
    if breakdown and points:
        top_tokens = _build_token_breakdown(entries, keyed, points, max_gap)

    return PortfolioHistoryResponse(
        server=name, points=points, interval=interval, top_tokens=top_tokens
    )


_INTERVAL_SECONDS = {"m": 60, "h": 3600, "d": 86400}

# How many sampling intervals a missing connector/token keeps its last value.
FORWARD_FILL_MAX_INTERVALS = 3


def _forward_fill_max_gap(interval: str) -> float:
    """Seconds a missing series is carried forward: 3 intervals, at least 1h."""
    try:
        seconds = int(interval[:-1]) * _INTERVAL_SECONDS[interval[-1]]
    except (KeyError, ValueError, IndexError):
        return 3600.0
    return max(3600.0, FORWARD_FILL_MAX_INTERVALS * seconds)


def _forward_fill(
    current: dict[str, float],
    last_seen: dict[str, tuple[float, float]],
    ts: float,
    max_gap: float,
) -> None:
    """Fill ``current`` with recently seen series it lacks; record what it has.

    ``last_seen`` maps a series to (timestamp it was last *reported*, value).
    Filled values are not recorded as seen, so a series that stops being
    reported ages out ``max_gap`` seconds after its last real report.
    """
    reported = set(current)
    for key, (seen_ts, value) in last_seen.items():
        if key not in reported and ts - seen_ts <= max_gap:
            current[key] = value
    for key in reported:
        last_seen[key] = (ts, current[key])


_SNAPSHOT_LIST_KEYS = ("data", "snapshots", "history", "points", "results")


def _snapshot_state(snapshot: Any, keyed: bool) -> Any:
    """Return the portfolio state within a snapshot entry."""
    return snapshot if keyed else snapshot.get("state", snapshot)


def _extract_snapshot_entries(history: Any) -> tuple[list[tuple[float, Any]], bool]:
    """Normalize a history response into sorted (timestamp, snapshot) entries.

    Handles three shapes: a bare list of snapshots, a dict with the snapshot
    list under a common key, or a dict mapping timestamps to portfolio states.
    Returns (entries, keyed); keyed=True means the dict-keyed-timestamp shape,
    where each entry holds a raw portfolio state instead of a snapshot dict.
    """
    snapshots = None
    if isinstance(history, list):
        snapshots = history
    elif isinstance(history, dict):
        # Try common keys
        for key in _SNAPSHOT_LIST_KEYS:
            if key in history and isinstance(history[key], list):
                snapshots = history[key]
                break
        if snapshots is None:
            # The dict itself maps timestamps → portfolio states
            keyed_entries: list[tuple[float, Any]] = [
                (_parse_timestamp(ts_key), snapshot_data)
                for ts_key, snapshot_data in history.items()
            ]
            keyed_entries.sort(key=lambda x: x[0])
            return keyed_entries, True

    entries: list[tuple[float, Any]] = []
    for snapshot in snapshots or []:
        if not isinstance(snapshot, dict):
            continue
        ts = snapshot.get("timestamp", snapshot.get("time", snapshot.get("t", 0)))
        if not ts:
            continue
        entries.append((_parse_timestamp(ts), snapshot))
    entries.sort(key=lambda x: x[0])
    return entries, False


def _build_token_breakdown(
    entries: list[tuple[float, Any]],
    keyed: bool,
    points: list[PortfolioHistoryPoint],
    max_gap: float,
) -> list[str]:
    """Populate each point's per-token values, collapsing beyond the top 8 into "Other".

    Mutates ``point.tokens`` in place and returns the top token names.
    """
    # Build token values per timestamp (with a bounded forward-fill for
    # missing exchanges, as for the totals)
    ts_token_map: dict[float, dict[str, float]] = {}
    last_seen: dict[str, tuple[float, float]] = {}
    for ts, snapshot in entries:
        state, _ = dedupe_unified_accounts(_snapshot_state(snapshot, keyed))
        token_vals = _extract_token_values(state)
        if not token_vals:
            continue
        _forward_fill(token_vals, last_seen, ts, max_gap)
        ts_token_map[ts] = token_vals

    if not ts_token_map:
        return []

    # Determine top 8 tokens by aggregate value
    agg: dict[str, float] = {}
    for tv in ts_token_map.values():
        for token, val in tv.items():
            agg[token] = agg.get(token, 0) + val
    top_tokens = sorted(agg, key=lambda t: agg[t], reverse=True)[:8]
    top_set = set(top_tokens)

    # Populate token breakdown on each point, collapsing rest into "Other"
    for point in points:
        tv = ts_token_map.get(point.timestamp, {})
        if not tv:
            continue
        tokens_out: dict[str, float] = {}
        other = 0.0
        for token, val in tv.items():
            if token in top_set:
                tokens_out[token] = val
            else:
                other += val
        if other > 0:
            tokens_out["Other"] = other
        point.tokens = tokens_out

    if "Other" in {t for p in points for t in p.tokens} and "Other" not in top_tokens:
        top_tokens.append("Other")
    return top_tokens


def _parse_timestamp(val: object) -> float:
    """Parse a timestamp that may be numeric or ISO 8601 string."""
    if isinstance(val, (int, float)):
        return float(val)
    if isinstance(val, str):
        try:
            return float(val)
        except ValueError:
            pass
        try:
            dt = datetime.fromisoformat(val)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.timestamp()
        except (ValueError, TypeError):
            pass
    return 0.0


def _extract_token_values(data: object) -> dict[str, float]:
    """Extract per-token USD values from a portfolio snapshot."""
    tokens: dict[str, float] = {}
    if not isinstance(data, dict):
        return tokens
    for val in data.values():
        if isinstance(val, dict):
            for inner in val.values():
                if isinstance(inner, list):
                    for item in inner:
                        if isinstance(item, dict):
                            token = item.get("token", item.get("asset", ""))
                            usd = balance_value(item)
                            if token and usd > 0:
                                tokens[token] = tokens.get(token, 0) + usd
    return tokens


def _extract_connector_totals(data: object) -> dict[str, float]:
    """Extract per-connector USD totals from a portfolio snapshot."""
    totals: dict[str, float] = {}
    if not isinstance(data, dict):
        return totals
    for account, val in data.items():
        if isinstance(val, dict):
            for connector, inner in val.items():
                key = f"{account}:{connector}"
                if isinstance(inner, list):
                    s = 0.0
                    for item in inner:
                        if isinstance(item, dict):
                            s += balance_value(item)
                    totals[key] = s
                elif isinstance(inner, (int, float)):
                    totals[key] = float(inner)
        elif isinstance(val, (int, float)):
            totals[account] = float(val)
    return totals
