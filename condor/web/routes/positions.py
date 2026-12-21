from __future__ import annotations

import asyncio
import logging

from fastapi import APIRouter, Depends

from condor.fetchers.market_data import fetch_current_price
from condor.fetchers.positions import fetch_positions
from condor.server_data_service import ServerDataType, get_server_data_service
from condor.web.auth import require_server_access
from condor.web.models import WebUser
from config_manager import get_config_manager

logger = logging.getLogger(__name__)

router = APIRouter(tags=["positions"])


def _normalize_position(pos: dict, source: str, source_name: str) -> dict:
    """Normalize a position dict to a common shape with source info."""
    amount = pos.get("net_amount_base") or pos.get("amount") or 0
    entry_price = pos.get("buy_breakeven_price") or pos.get("entry_price") or 0
    try:
        notional_value = abs(float(amount)) * float(entry_price)
    except (ValueError, TypeError):
        notional_value = 0
    # Which executors this row aggregates. The only attribution the API gives a
    # held position: a position has no pool of its own, but an LP executor
    # records the pool it opened in, so the pool workspace can tell a hold that
    # belongs to the pool on screen from one held in another pool of the same
    # pair on the same chain.
    executor_ids = pos.get("executor_ids") or []
    if not isinstance(executor_ids, list):
        executor_ids = []
    return {
        "connector_name": pos.get("connector_name") or pos.get("connector") or "",
        "trading_pair": pos.get("trading_pair") or "",
        "position_side": pos.get("position_side") or pos.get("side") or "",
        "amount": amount,
        "entry_price": entry_price,
        "notional_value": notional_value,
        "current_price": pos.get("current_price") or 0,
        "unrealized_pnl": pos.get("unrealized_pnl_quote")
        or pos.get("unrealized_pnl")
        or 0,
        "leverage": pos.get("leverage") or 1,
        "controller_id": pos.get("controller_id") or "",
        "realized_pnl": pos.get("realized_pnl_quote") or 0,
        "cum_fees": pos.get("cum_fees_quote") or 0,
        "executor_count": pos.get("executor_count") or 0,
        "executor_ids": [str(i) for i in executor_ids],
        "source": source,
        "source_name": source_name,
    }


def _side(pos: dict) -> str:
    """LONG / SHORT for a raw or normalized row; the sign of the size decides
    when the row does not say."""
    side = str(pos.get("position_side") or pos.get("side") or "").upper()
    if side in ("LONG", "SHORT"):
        return side
    amount = pos.get("net_amount_base") or pos.get("amount") or 0
    try:
        amount = float(amount)
    except (TypeError, ValueError):
        return ""
    return "LONG" if amount > 0 else "SHORT" if amount < 0 else ""


def _is_live_perp(connector: str) -> bool:
    return "perpetual" in connector and "paper_trade" not in connector


def _drop_phantom_holds(held: list[dict], exchange: list[dict]) -> list[dict]:
    """Drop held perp rows the exchange contradicts.

    The held summary is bookkeeping: a market close that ends POSITION_HOLD
    against a fill the API never booked (an executor killed SYSTEM_CLEANUP,
    then flattened and reopened) leaves a held row on the wrong side, or one
    that outlives the trade. On a live perp the exchange's own book is the
    truth, so a held row with no open position on the exchange, or on the
    other side, is a phantom -- and if it is kept it also hides the real
    position, since the exchange row is deduped against it.
    """
    live = {
        (p.get("connector_name") or "", p.get("trading_pair") or ""): _side(p)
        for p in exchange
        if isinstance(p, dict)
    }
    kept = []
    for row in held:
        market = (row["connector_name"], row["trading_pair"])
        if _is_live_perp(row["connector_name"]) and live.get(market) != _side(row):
            logger.warning(
                "Ignoring phantom held position %s %s %s (exchange: %s)",
                *market,
                _side(row) or "?",
                live.get(market) or "flat",
            )
            continue
        kept.append(row)
    return kept


@router.get("/servers/{name}/positions")
async def get_consolidated_positions(
    name: str,
    user: WebUser = Depends(require_server_access),
):
    cm = get_config_manager()

    # Fetch executor positions and bot data in parallel
    async def fetch_executor_positions():
        try:
            client = await cm.get_client(name)
            result = await client.executors.get_positions_summary()
            if isinstance(result, dict):
                positions = result.get("positions", [])
                if not isinstance(positions, list):
                    positions = [positions] if positions else []
            elif isinstance(result, list):
                positions = result
            else:
                positions = []
            return positions
        except Exception as e:
            logger.warning("Failed to fetch executor positions from '%s': %s", name, e)
            return []

    async def fetch_bot_positions():
        try:
            result = await get_server_data_service().get_or_fetch(
                name, ServerDataType.BOTS_STATUS
            )
            if result is None:
                return []

            positions = []
            bots_list = []
            if isinstance(result, dict):
                data = result.get("data", {})
                if isinstance(data, dict):
                    bots_list = [
                        {"bot_name": k, **v}
                        for k, v in data.items()
                        if isinstance(v, dict)
                    ]
                elif isinstance(data, list):
                    bots_list = [b for b in data if isinstance(b, dict)]
            elif isinstance(result, list):
                bots_list = [b for b in result if isinstance(b, dict)]

            for bot_data in bots_list:
                bot_name = bot_data.get("bot_name", "")
                performance = bot_data.get("performance", {})
                if not isinstance(performance, dict):
                    continue
                for ctrl_name, ctrl_info in performance.items():
                    if not isinstance(ctrl_info, dict):
                        continue
                    ctrl_perf = ctrl_info.get("performance", {})
                    if not isinstance(ctrl_perf, dict):
                        continue
                    pos_summary = ctrl_perf.get("positions_summary", [])
                    if not isinstance(pos_summary, list):
                        continue
                    for pos in pos_summary:
                        if isinstance(pos, dict):
                            positions.append((pos, f"{bot_name}/{ctrl_name}"))
            return positions
        except Exception as e:
            logger.warning("Failed to fetch bot positions from '%s': %s", name, e)
            return []

    async def fetch_exchange_positions():
        # Open perp positions as the exchange reports them. Neither source above
        # carries a position while its position executor is still RUNNING (the
        # summary only holds what an executor left behind), so without this a
        # live perp trade had no row on the Positions views at all.
        try:
            client = await cm.get_client(name)
            return await fetch_positions(client, strict=True)
        except Exception as e:
            logger.warning("Failed to fetch exchange positions from '%s': %s", name, e)
            return None

    exec_raw, bot_raw, exch_raw = await asyncio.gather(
        fetch_executor_positions(),
        fetch_bot_positions(),
        fetch_exchange_positions(),
    )

    exchange_ok = exch_raw is not None
    exch_raw = exch_raw or []

    executor_positions = [
        _normalize_position(pos, "executor", "Executor")
        for pos in exec_raw
        if isinstance(pos, dict)
    ]
    if exchange_ok:
        executor_positions = _drop_phantom_holds(executor_positions, exch_raw)

    bot_positions = [
        _normalize_position(pos, "bot", source_name) for pos, source_name in bot_raw
    ]

    # An exchange row for a market another source already reports is the same
    # position seen twice -- keep the attributed one.
    attributed = {
        (p["connector_name"], p["trading_pair"])
        for p in executor_positions + bot_positions
    }
    exchange_positions = []
    for pos in exch_raw:
        if not isinstance(pos, dict):
            continue
        row = _normalize_position(
            pos, "exchange", pos.get("account_name") or "Exchange"
        )
        if (row["connector_name"], row["trading_pair"]) in attributed:
            continue
        # The exchange signs a short's size; the side already says SHORT.
        try:
            row["amount"] = abs(float(row["amount"]))
        except (TypeError, ValueError):
            pass
        exchange_positions.append(row)

    # Enrich positions missing current_price (the positions_summary endpoint doesn't provide it)
    all_positions = executor_positions + bot_positions + exchange_positions
    pairs_needing_price = {}
    for pos in all_positions:
        if pos["current_price"] == 0 and pos["connector_name"] and pos["trading_pair"]:
            key = (pos["connector_name"], pos["trading_pair"])
            pairs_needing_price[key] = None

    if pairs_needing_price:
        try:
            client = await cm.get_client(name)
            price_tasks = [
                fetch_current_price(client, conn, pair)
                for conn, pair in pairs_needing_price
            ]
            results = await asyncio.gather(*price_tasks, return_exceptions=True)
            for (conn, pair), price in zip(pairs_needing_price, results):
                if isinstance(price, (int, float)) and price:
                    pairs_needing_price[(conn, pair)] = float(price)

            for pos in all_positions:
                if pos["current_price"] == 0:
                    key = (pos["connector_name"], pos["trading_pair"])
                    price = pairs_needing_price.get(key)
                    if price:
                        pos["current_price"] = price
        except Exception as e:
            logger.warning("Failed to enrich positions with current prices: %s", e)

    return {
        "executor_positions": executor_positions,
        "bot_positions": bot_positions,
        "exchange_positions": exchange_positions,
    }


def _normalize_order(order: dict) -> dict:
    """One open order in the shape the dashboard reads."""

    def _num(value) -> float:
        try:
            return float(value)
        except (TypeError, ValueError):
            return 0.0

    return {
        "order_id": str(order.get("order_id") or ""),
        "exchange_order_id": order.get("exchange_order_id"),
        "account_name": order.get("account_name") or "",
        "connector_name": order.get("connector_name") or "",
        "trading_pair": order.get("trading_pair") or "",
        "trade_type": str(order.get("trade_type") or "").upper(),
        "order_type": str(order.get("order_type") or "").upper(),
        "amount": _num(order.get("amount")),
        "filled_amount": _num(order.get("filled_amount")),
        "price": _num(order.get("price")),
        "status": order.get("status") or "",
        "created_at": order.get("created_at"),
    }


@router.get("/servers/{name}/orders/active")
async def get_active_orders(
    name: str,
    connector: str | None = None,
    user: WebUser = Depends(require_server_access),
):
    """Orders resting on the exchange right now, across every account.

    An executor's limit entry is an order before it is a position, and nothing
    else on the dashboard shows it while it waits to fill.
    """
    try:
        client = await get_config_manager().get_client(name)
        result = await client.trading.get_active_orders(
            connector_names=[connector] if connector else None,
            limit=200,
        )
    except Exception as e:
        logger.warning("Failed to fetch active orders from '%s': %s", name, e)
        return {"orders": [], "error": "unavailable"}

    rows = result.get("data", []) if isinstance(result, dict) else result
    if not isinstance(rows, list):
        rows = []
    return {"orders": [_normalize_order(o) for o in rows if isinstance(o, dict)]}
