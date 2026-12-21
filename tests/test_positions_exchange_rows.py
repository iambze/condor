"""The consolidated positions route reports live perp positions from the exchange.

A position executor that is still RUNNING leaves no row in the executor
positions summary, so the exchange's own book is the only place a live perp
trade shows up. It is reported once: a market another source already covers
is not repeated.
"""

import asyncio
from types import SimpleNamespace

import pytest

from condor.web.routes import positions as route


class _Client:
    def __init__(self, summary):
        self.executors = SimpleNamespace(get_positions_summary=self._summary)
        self._rows = summary

    async def _summary(self):
        return {"positions": self._rows}


def _run(monkeypatch, *, summary, exchange):
    client = _Client(summary)

    async def get_client(_name):
        return client

    async def fetch_positions(_client, **_kw):
        return exchange

    async def get_or_fetch(*_a, **_kw):
        return None

    async def price(*_a, **_kw):
        return 100.0

    monkeypatch.setattr(
        route, "get_config_manager", lambda: SimpleNamespace(get_client=get_client)
    )
    monkeypatch.setattr(
        route,
        "get_server_data_service",
        lambda: SimpleNamespace(get_or_fetch=get_or_fetch),
    )
    monkeypatch.setattr(route, "fetch_positions", fetch_positions)
    monkeypatch.setattr(route, "fetch_current_price", price)
    return asyncio.run(route.get_consolidated_positions("local", user=None))


SHORT_BTC = {
    "account_name": "master_account",
    "connector_name": "hyperliquid_perpetual",
    "trading_pair": "BTC-USD",
    "side": "SHORT",
    "amount": -0.00063,
    "entry_price": 44666.0,
    "unrealized_pnl": 0.27,
    "leverage": 20.0,
}


def test_a_live_perp_position_is_reported_from_the_exchange(monkeypatch):
    out = _run(monkeypatch, summary=[], exchange=[SHORT_BTC])

    assert out["executor_positions"] == []
    [row] = out["exchange_positions"]
    assert row["source"] == "exchange"
    assert row["connector_name"] == "hyperliquid_perpetual"
    assert row["trading_pair"] == "BTC-USD"
    assert row["position_side"] == "SHORT"
    assert row["amount"] == pytest.approx(0.00063)
    assert row["entry_price"] == 44666.0
    assert row["unrealized_pnl"] == 0.27
    assert row["leverage"] == 20.0
    assert row["notional_value"] == pytest.approx(0.00063 * 44666.0)


def test_a_market_already_reported_by_an_executor_is_not_repeated(monkeypatch):
    held = {
        "connector_name": "hyperliquid_perpetual",
        "trading_pair": "BTC-USD",
        "net_amount_base": -0.00063,
        "buy_breakeven_price": 44666.0,
    }
    out = _run(monkeypatch, summary=[held], exchange=[SHORT_BTC])

    assert len(out["executor_positions"]) == 1
    assert out["exchange_positions"] == []


def test_an_unreachable_exchange_leaves_the_other_sources_alone(monkeypatch):
    async def boom(*_a, **_kw):
        raise RuntimeError("venue down")

    held = {"connector_name": "binance", "trading_pair": "SOL-USDT", "amount": 1}
    client = _Client([held])

    async def get_client(_name):
        return client

    async def none(*_a, **_kw):
        return None

    async def price(*_a, **_kw):
        return 100.0

    monkeypatch.setattr(
        route, "get_config_manager", lambda: SimpleNamespace(get_client=get_client)
    )
    monkeypatch.setattr(
        route, "get_server_data_service", lambda: SimpleNamespace(get_or_fetch=none)
    )
    monkeypatch.setattr(route, "fetch_positions", boom)
    monkeypatch.setattr(route, "fetch_current_price", price)
    out = asyncio.run(route.get_consolidated_positions("local", user=None))

    assert len(out["executor_positions"]) == 1
    assert out["exchange_positions"] == []


LONG_XMR_HELD_SHORT = {
    "connector_name": "hyperliquid_perpetual",
    "trading_pair": "XMR-USD",
    "net_amount_base": -0.111,
    "controller_id": "hyperliquid_scanner.scan_and_trade_34",
}


def test_a_held_row_on_a_flat_perp_market_is_a_phantom(monkeypatch):
    # The trade closed on the exchange; the held summary still carries the
    # POSITION_HOLD left by a re-protection's market close.
    out = _run(monkeypatch, summary=[LONG_XMR_HELD_SHORT], exchange=[])

    assert out["executor_positions"] == []
    assert out["exchange_positions"] == []


def test_a_held_row_on_the_wrong_side_yields_to_the_exchange(monkeypatch):
    live_long = {
        "account_name": "master_account",
        "connector_name": "hyperliquid_perpetual",
        "trading_pair": "XMR-USD",
        "side": "LONG",
        "amount": 0.111,
        "entry_price": 381.4,
    }
    out = _run(monkeypatch, summary=[LONG_XMR_HELD_SHORT], exchange=[live_long])

    assert out["executor_positions"] == []
    [row] = out["exchange_positions"]
    assert row["position_side"] == "LONG"
    assert row["amount"] == pytest.approx(0.111)


def test_held_rows_are_kept_when_the_exchange_cannot_be_read(monkeypatch):
    async def boom(*_a, **_kw):
        raise RuntimeError("venue down")

    client = _Client([LONG_XMR_HELD_SHORT])

    async def get_client(_name):
        return client

    async def none(*_a, **_kw):
        return None

    async def price(*_a, **_kw):
        return 100.0

    monkeypatch.setattr(
        route, "get_config_manager", lambda: SimpleNamespace(get_client=get_client)
    )
    monkeypatch.setattr(
        route, "get_server_data_service", lambda: SimpleNamespace(get_or_fetch=none)
    )
    monkeypatch.setattr(route, "fetch_positions", boom)
    monkeypatch.setattr(route, "fetch_current_price", price)
    out = asyncio.run(route.get_consolidated_positions("local", user=None))

    assert len(out["executor_positions"]) == 1


def test_spot_and_paper_holds_are_not_checked_against_the_exchange(monkeypatch):
    spot = {"connector_name": "binance", "trading_pair": "SOL-USDT", "amount": 1}
    paper = {
        "connector_name": "binance_perpetual_paper_trade",
        "trading_pair": "BTC-USDT",
        "net_amount_base": 0.01,
    }
    out = _run(monkeypatch, summary=[spot, paper], exchange=[])

    assert len(out["executor_positions"]) == 2
