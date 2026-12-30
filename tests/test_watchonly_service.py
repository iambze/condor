"""Watch-only accounts: storage, cached balances, routes and portfolio injection.

The network is never touched: scanners are replaced and ``aiohttp`` sessions
are never opened for an explorer.
"""

import asyncio

import pytest
import yaml
from fastapi import HTTPException

from condor.watchonly import btc, service
from condor.watchonly.service import (
    WatchOnlyService,
    build_record,
    public_view,
)
from condor.web.models import AddWatchOnlyRequest, WebUser
from config_manager import ConfigManager

XPUB = (
    "xpub6DSRVQSEg7Qj3xp4dwn1cLCYzmrWgfdGfnzGwoV3TaYbztRRU57hvGiaHuKcx3vZQ7Fof"
    "TnK9pbmW2Rnms6LsYGzPBLc2fd7ao2QwaBLsHq"
)
ADDR = "bc1qzzautug2vt73wnjyjvkg7pen5efptgdds93are"
SERVER = "prod"
_USER = WebUser(id=111, role="admin")


@pytest.fixture
def cm(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr("utils.config.ADMIN_USER_ID", 111)
    return ConfigManager(str(tmp_path / "config.yml"))


@pytest.fixture(autouse=True)
def _fresh_service():
    service.reset_watch_only_service()
    yield
    service.reset_watch_only_service()


def _scanner(result=None, *, fail=False, calls=None):
    async def scan(record, state, session):
        if calls is not None:
            calls.append(record["id"])
        if fail:
            raise RuntimeError(f"explorer down for {record['value']}")
        return result or btc.ScanResult(confirmed=4_160_000, used=4)

    return scan


# --------------------------------------------------------------- records ---


def test_build_record_validates_and_normalises():
    rec = build_record("  Ledger   main ", "BTC", XPUB, SERVER)
    assert rec["name"] == "Ledger main"
    assert (rec["network"], rec["kind"], rec["value"]) == ("btc", "xpub", XPUB)
    assert build_record("a", "btc", ADDR.upper(), SERVER)["kind"] == "address"


@pytest.mark.parametrize(
    "name,network,value",
    [
        ("", "btc", XPUB),
        ("x" * 41, "btc", XPUB),
        ("n", "eth", XPUB),
        ("n", "btc", "not a key"),
    ],
)
def test_build_record_rejects_bad_input(name, network, value):
    with pytest.raises(btc.InvalidAccount):
        build_record(name, network, value, SERVER)


def test_public_view_never_carries_the_value():
    view = public_view(build_record("L", "btc", XPUB, SERVER))
    assert "value" not in view
    assert XPUB not in str(view)
    assert view["fingerprint"] == f"{XPUB[:8]}…{XPUB[-4:]}"


# --------------------------------------------------------------- storage ---


def test_accounts_survive_a_restart_and_are_scoped_to_a_server(cm, tmp_path):
    a = cm.add_watch_only(build_record("A", "btc", XPUB, SERVER))
    cm.add_watch_only(build_record("B", "btc", ADDR, "other"))

    fresh = ConfigManager(str(tmp_path / "config.yml"))
    assert [r["id"] for r in fresh.list_watch_only(SERVER)] == [a["id"]]
    assert len(fresh.list_watch_only()) == 2

    assert fresh.remove_watch_only(a["id"]) is True
    assert fresh.remove_watch_only(a["id"]) is False
    assert ConfigManager(str(tmp_path / "config.yml")).list_watch_only(SERVER) == []


def test_accounts_live_in_config_yml_so_the_secrets_backup_carries_them(cm, tmp_path):
    from condor import backup

    cm.add_watch_only(build_record("A", "btc", XPUB, SERVER))
    on_disk = yaml.safe_load((tmp_path / "config.yml").read_text())
    assert any(r["value"] == XPUB for r in on_disk["watch_only"].values())

    comp = backup.components()["condor_secrets"]
    assert comp.kind == "encrypted"  # an xpub reveals the whole wallet's history
    assert any(s.rel == "condor/config.yml" for s in comp.sources)


# -------------------------------------------------------------- balances ---


@pytest.mark.asyncio
async def test_balance_is_cached_within_the_ttl(monkeypatch):
    calls = []
    monkeypatch.setitem(service._SCANNERS, "btc", _scanner(calls=calls))
    svc = WatchOnlyService()
    rec = build_record("L", "btc", XPUB, SERVER)

    first = await svc.balances([rec], price_hint=100_000.0)
    second = await svc.balances([rec], price_hint=100_000.0)

    assert len(calls) == 1
    assert first[0].balance == pytest.approx(0.0416)
    assert first[0].usd_value == pytest.approx(4160.0)
    assert first[0].used_addresses == 4
    assert second[0].ok and second[0].error is None


@pytest.mark.asyncio
async def test_price_falls_back_to_mempool_and_missing_price_keeps_the_balance(
    monkeypatch,
):
    monkeypatch.setitem(service._SCANNERS, "btc", _scanner())

    async def price(session):
        return 50_000.0

    monkeypatch.setattr(btc, "fetch_btc_usd", price)
    rec = build_record("L", "btc", XPUB, SERVER)
    [row] = await WatchOnlyService().balances([rec])
    assert row.usd_value == pytest.approx(2080.0)

    async def no_price(session):
        return None

    monkeypatch.setattr(btc, "fetch_btc_usd", no_price)

    async def mids(session):
        return {"BTC": 40_000.0}

    monkeypatch.setattr(service, "fetch_hyperliquid_mids", mids)
    [row] = await WatchOnlyService().balances([rec])
    assert row.usd_value == pytest.approx(0.0416 * 40_000)  # Hyperliquid fallback

    async def no_mids(session):
        return {}

    monkeypatch.setattr(service, "fetch_hyperliquid_mids", no_mids)
    [row] = await WatchOnlyService().balances([rec])
    assert row.balance == pytest.approx(0.0416)
    assert row.usd_value == 0.0


@pytest.mark.asyncio
async def test_one_failing_account_does_not_hide_the_others(monkeypatch, caplog):
    good = build_record("good", "btc", ADDR, SERVER)
    bad = build_record("bad", "btc", XPUB, SERVER)

    async def scan(record, state, session):
        if record["id"] == bad["id"]:
            raise RuntimeError(f"down {record['value']}")
        return btc.ScanResult(confirmed=1_000_000, used=1)

    monkeypatch.setitem(service._SCANNERS, "btc", scan)
    rows = await WatchOnlyService().balances([good, bad], price_hint=1.0)

    by = {r.name: r for r in rows}
    assert by["good"].balance == pytest.approx(0.01) and by["good"].error is None
    assert by["bad"].error and by["bad"].balance == 0
    assert XPUB not in caplog.text
    assert XPUB not in (by["bad"].error or "")


@pytest.mark.asyncio
async def test_failure_after_a_good_read_serves_the_last_balance_as_stale(
    monkeypatch,
):
    svc = WatchOnlyService()
    rec = build_record("L", "btc", XPUB, SERVER)
    monkeypatch.setitem(service._SCANNERS, "btc", _scanner())
    await svc.balances([rec], price_hint=1.0)

    monkeypatch.setitem(service._SCANNERS, "btc", _scanner(fail=True))
    svc._cache[rec["id"]].ts -= service.CACHE_TTL + 1  # expire
    [first] = await svc.balances([rec], price_hint=1.0)
    # Stale-while-revalidate: the expired balance is served at once, the
    # failing refresh lands in the cache for the next request.
    assert first.balance == pytest.approx(0.0416)
    await asyncio.gather(*svc._tasks.values())
    [row] = await svc.balances([rec], price_hint=1.0)

    assert row.balance == pytest.approx(0.0416)
    assert row.stale and row.error


@pytest.mark.asyncio
async def test_an_expired_balance_is_served_without_waiting_for_the_refresh(
    monkeypatch,
):
    svc = WatchOnlyService()
    rec = build_record("L", "btc", XPUB, SERVER)
    monkeypatch.setitem(service._SCANNERS, "btc", _scanner())
    await svc.balances([rec], price_hint=1.0)

    release = asyncio.Event()

    async def slow(record, state, session):
        await release.wait()
        return btc.ScanResult(confirmed=5_000_000, used=5)

    monkeypatch.setitem(service._SCANNERS, "btc", slow)
    svc._cache[rec["id"]].ts -= service.CACHE_TTL + 1  # expire
    [row] = await asyncio.wait_for(svc.balances([rec], price_hint=1.0), 0.5)
    assert row.balance == pytest.approx(0.0416) and not row.stale

    release.set()
    await asyncio.gather(*svc._tasks.values())
    [row] = await svc.balances([rec], price_hint=1.0)
    assert row.balance == pytest.approx(0.05)


@pytest.mark.asyncio
async def test_a_slow_cold_scan_does_not_block_the_request(monkeypatch):
    release = asyncio.Event()

    async def slow(record, state, session):
        await release.wait()
        return btc.ScanResult(confirmed=100_000_000, used=1)

    monkeypatch.setitem(service._SCANNERS, "btc", slow)
    svc = WatchOnlyService()
    rec = build_record("L", "btc", XPUB, SERVER)

    [row] = await svc.balances([rec], price_hint=1.0, wait=0.05)
    assert row.error and "scanning" in row.error

    release.set()
    await asyncio.gather(*svc._tasks.values())
    [row] = await svc.balances([rec], price_hint=1.0, wait=0.05)
    assert row.balance == 1.0 and row.error is None


# ---------------------------------------------------------------- routes ---


@pytest.fixture
def routes(cm, monkeypatch):
    from condor.web.routes import watch_only as r

    monkeypatch.setattr(r, "get_config_manager", lambda: cm)
    monkeypatch.setattr(r, "require_owner", lambda *_a: None)
    return r


@pytest.mark.asyncio
async def test_add_list_delete_roundtrip_never_returns_the_xpub(routes, cm):
    added = await routes.add_watch_only(
        SERVER, AddWatchOnlyRequest(name="Ledger", value=XPUB), _USER
    )
    listed = await routes.list_watch_only(SERVER, _USER)

    assert XPUB not in str(added) + str(listed)
    assert listed[0]["fingerprint"] == f"{XPUB[:8]}…{XPUB[-4:]}"
    assert await routes.list_watch_only("other", _USER) == []

    assert await routes.delete_watch_only(SERVER, added["id"], _USER) == {"ok": True}
    assert cm.list_watch_only() == []
    with pytest.raises(HTTPException) as e:
        await routes.delete_watch_only(SERVER, added["id"], _USER)
    assert e.value.status_code == 404


@pytest.mark.asyncio
async def test_add_rejects_private_keys_duplicates_and_bad_networks(routes, cm):
    with pytest.raises(HTTPException) as e:
        await routes.add_watch_only(
            SERVER, AddWatchOnlyRequest(name="x", value="xprv" + "1" * 107), _USER
        )
    assert e.value.status_code == 422 and "private key" in e.value.detail
    assert cm.list_watch_only() == []

    with pytest.raises(HTTPException) as e:
        await routes.add_watch_only(
            SERVER, AddWatchOnlyRequest(name="x", network="eth", value=ADDR), _USER
        )
    assert e.value.status_code == 422

    await routes.add_watch_only(
        SERVER, AddWatchOnlyRequest(name="a", value=ADDR), _USER
    )
    with pytest.raises(HTTPException) as e:
        await routes.add_watch_only(
            SERVER, AddWatchOnlyRequest(name="b", value=ADDR), _USER
        )
    assert e.value.status_code == 409


@pytest.mark.asyncio
async def test_mutations_need_the_owner(routes, cm, monkeypatch):
    def deny(*_a):
        raise HTTPException(status_code=403, detail="Owner access required")

    monkeypatch.setattr(routes, "require_owner", deny)
    with pytest.raises(HTTPException) as e:
        await routes.add_watch_only(
            SERVER, AddWatchOnlyRequest(name="a", value=ADDR), _USER
        )
    assert e.value.status_code == 403
    assert cm.list_watch_only() == []


# ------------------------------------------------------------- portfolio ---


class _FakeSDS:
    _fetch_registry = {}
    _health = {}

    async def get_or_fetch(self, name, data_type, **kwargs):
        return {
            "master": {"binance": [{"token": "BTC", "units": 0.01, "value": 500.0}]}
        }


@pytest.fixture
def portfolio(cm, monkeypatch):
    from condor.web.routes import portfolio as p

    monkeypatch.setattr(p, "get_server_data_service", lambda: _FakeSDS())
    monkeypatch.setattr(p, "get_config_manager", lambda: cm)

    async def no_pool(server):
        return {}

    monkeypatch.setattr("condor.market_rates.get_price_pool", no_pool)

    async def call():
        return await p.get_portfolio(SERVER, refresh=False, user=_USER)

    return call


@pytest.mark.asyncio
async def test_watch_only_accounts_flow_into_the_portfolio_total(
    portfolio, cm, monkeypatch
):
    monkeypatch.setitem(service._SCANNERS, "btc", _scanner())

    async def price(session):
        return 100_000.0

    monkeypatch.setattr(btc, "fetch_btc_usd", price)
    cm.add_watch_only(build_record("Main", "btc", XPUB, SERVER))
    cm.add_watch_only(build_record("Elsewhere", "btc", ADDR, "other"))

    resp = await portfolio()

    ledger = [c for c in resp.connectors if c.watch_only]
    assert [c.connector for c in ledger] == ["ledger · Main"]
    assert ledger[0].network == "btc"
    assert ledger[0].balances[0].token == "BTC"
    assert ledger[0].balances[0].total == pytest.approx(0.0416)
    assert ledger[0].balances[0].available == pytest.approx(0.0416)
    assert ledger[0].total_usd == pytest.approx(4160.0)
    assert resp.watch_only_usd == pytest.approx(4160.0)
    assert resp.total_usd == pytest.approx(500.0 + 4160.0)
    exchange = next(c for c in resp.connectors if c.connector == "binance")
    assert exchange.watch_only is False


@pytest.mark.asyncio
async def test_failing_explorer_never_breaks_the_exchange_portfolio(
    portfolio, cm, monkeypatch
):
    monkeypatch.setitem(service._SCANNERS, "btc", _scanner(fail=True))

    async def price(session):
        return None

    monkeypatch.setattr(btc, "fetch_btc_usd", price)
    cm.add_watch_only(build_record("Main", "btc", XPUB, SERVER))

    resp = await portfolio()

    assert resp.total_usd == pytest.approx(500.0)
    [ledger] = [c for c in resp.connectors if c.watch_only]
    assert ledger.error and ledger.total_usd == 0 and ledger.balances == []


@pytest.mark.asyncio
async def test_unexpected_watch_only_crash_is_swallowed(portfolio, cm, monkeypatch):
    cm.add_watch_only(build_record("Main", "btc", XPUB, SERVER))

    class Boom:
        async def balances(self, *a, **k):
            raise RuntimeError("bug")

    monkeypatch.setattr(
        "condor.web.routes.portfolio.get_watch_only_service", lambda: Boom()
    )
    resp = await portfolio()
    assert resp.total_usd == pytest.approx(500.0)
    assert not [c for c in resp.connectors if c.watch_only]


@pytest.mark.asyncio
async def test_portfolio_without_accounts_is_unchanged(portfolio):
    resp = await portfolio()
    assert resp.watch_only_usd == 0
    assert [c.connector for c in resp.connectors] == ["binance"]
