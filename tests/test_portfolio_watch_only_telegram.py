"""Telegram /portfolio shows the Ledger (watch-only) section, read-only."""

import pytest

from condor.watchonly import btc, service
from condor.watchonly.service import build_record
from handlers import portfolio as portfolio_handler
from utils.telegram_formatters import format_portfolio_overview

BALANCES = {"master": {"binance": [{"token": "BTC", "units": 0.01, "value": 500.0}]}}
LEDGER = [
    {
        "name": "Main",
        "symbol": "BTC",
        "balance": 0.0416,
        "usd": 4160.0,
        "error": None,
    }
]
XPUB = (
    "xpub6DSRVQSEg7Qj3xp4dwn1cLCYzmrWgfdGfnzGwoV3TaYbztRRU57hvGiaHuKcx3vZQ7Fof"
    "TnK9pbmW2Rnms6LsYGzPBLc2fd7ao2QwaBLsHq"
)


def test_overview_adds_ledger_to_the_total_and_lists_it_separately():
    text = format_portfolio_overview({"balances": BALANCES, "watch_only": LEDGER})

    assert "*Total:* `$4\\.66K`" in text
    assert "incl\\. Ledger `$4\\.16K`" in text
    assert "*Ledger* _\\(watch\\-only\\)_" in text
    assert "*Main* \\- `$4\\.16K` \\(0\\.04160000 BTC\\)" in text


def test_overview_without_watch_only_is_unchanged():
    base = format_portfolio_overview({"balances": BALANCES})
    assert format_portfolio_overview({"balances": BALANCES, "watch_only": []}) == base
    assert "Ledger" not in base


def test_unavailable_account_is_flagged_not_dropped():
    row = {**LEDGER[0], "balance": 0.0, "usd": 0.0, "error": "down"}
    text = format_portfolio_overview({"balances": BALANCES, "watch_only": [row]})
    assert "*Main* \\- _unavailable_" in text
    assert "*Total:* `$500\\.00`" in text


@pytest.mark.asyncio
async def test_loader_returns_rows_and_swallows_failures(monkeypatch, tmp_path):
    from config_manager import ConfigManager

    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr("utils.config.ADMIN_USER_ID", 111)
    cm = ConfigManager(str(tmp_path / "config.yml"))
    monkeypatch.setattr("config_manager.get_config_manager", lambda: cm)
    service.reset_watch_only_service()
    cm.add_watch_only(build_record("Main", "btc", XPUB, "prod"))

    async def scan(record, state, session):
        return btc.ScanResult(confirmed=4_160_000, used=4)

    async def price(session):
        return 100_000.0

    monkeypatch.setitem(service._SCANNERS, "btc", scan)
    monkeypatch.setattr(btc, "fetch_btc_usd", price)

    [row] = await portfolio_handler._load_watch_only("prod")
    assert row["name"] == "Main" and row["usd"] == pytest.approx(4160.0)
    assert await portfolio_handler._load_watch_only("other") == []

    def boom():
        raise RuntimeError("boom")

    monkeypatch.setattr("config_manager.get_config_manager", boom)
    assert await portfolio_handler._load_watch_only("prod") == []
    service.reset_watch_only_service()
