"""Watch-only over Tor: routing, explorer order, no batch, 429 throttling.

No network: sessions are recorded or replaced, never opened.
"""

import pytest

from condor.watchonly import btc, service, tor
from tests.test_watchonly_btc import _OK, XPUB_0_4, _Resp, _Session

PROXY = "socks5://127.0.0.1:9050"


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    monkeypatch.delenv(tor.ENV, raising=False)
    monkeypatch.setattr(btc, "REQUEST_DELAY", 0)
    monkeypatch.setattr(btc, "BACKOFF", 0)
    monkeypatch.setattr(btc, "_down_until", {})
    monkeypatch.setattr(btc, "_throttled_until", {})


def test_off_by_default_uses_clear_net_explorers():
    assert not tor.enabled()
    assert btc.explorers() == btc.EXPLORERS


def test_on_uses_tor_explorers_with_the_mempool_onion(monkeypatch):
    monkeypatch.setenv(tor.ENV, PROXY)
    assert tor.enabled()
    assert btc.explorers() == btc.TOR_EXPLORERS
    assert any(".onion/" in e for e in btc.TOR_EXPLORERS)
    assert btc._timeout().connect == btc.TOR_CONNECT_TIMEOUT


@pytest.mark.asyncio
async def test_session_goes_through_socks_with_remote_dns_and_its_own_circuit(
    monkeypatch,
):
    monkeypatch.setenv(tor.ENV, PROXY)
    seen = []

    import aiohttp_socks

    class _Conn:
        def __init__(self, **kw):
            seen.append(kw)

    monkeypatch.setattr(aiohttp_socks, "ProxyConnector", _Conn)
    monkeypatch.setattr(
        tor.aiohttp, "ClientSession", lambda headers, connector: connector
    )
    tor.session({})
    tor.session({})
    assert [(k["host"], k["port"], k["rdns"]) for k in seen] == [
        ("127.0.0.1", 9050, True)
    ] * 2
    assert seen[0]["username"] != seen[1]["username"]  # IsolateSOCKSAuth


@pytest.mark.asyncio
async def test_no_batched_lookup_under_tor(monkeypatch):
    got = {}

    async def fake_scan(deriver, fetch, state, fetch_many=None):
        got["fetch_many"] = fetch_many
        return btc.ScanResult()

    monkeypatch.setattr(btc, "scan_xpub", fake_scan)
    monkeypatch.setattr(service, "_DERIVERS", {"x": object()})
    rec = {"kind": "xpub", "value": "x"}
    await service._scan_btc(rec, btc.ScanState(), None)
    assert got["fetch_many"] is not None
    monkeypatch.setenv(tor.ENV, PROXY)
    await service._scan_btc(rec, btc.ScanState(), None)
    assert got["fetch_many"] is None


@pytest.mark.asyncio
async def test_scans_open_their_session_through_tor(monkeypatch):
    calls = []

    class _S:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

    def fake_session(headers):
        calls.append(headers)
        return _S()

    async def scanner(record, state, session):
        return btc.ScanResult(confirmed=btc.SATS)

    monkeypatch.setattr(tor, "session", fake_session)
    monkeypatch.setitem(service._SCANNERS, "btc", scanner)
    svc = service.WatchOnlyService()
    await svc._run_scan({"id": "a", "network": "btc", "value": "v"})
    assert calls and svc._cache["a"].ok and svc._cache["a"].balance == 1.0


@pytest.mark.asyncio
async def test_a_rate_limiting_explorer_goes_last_for_the_next_addresses():
    first, second = btc.EXPLORERS[0], btc.EXPLORERS[1]
    s = _Session({first: [_Resp(429)], second: [_Resp(200, _OK)]})
    assert (await btc.fetch_address_stats(s, XPUB_0_4))[3] == btc._host(second)
    assert len(s.urls) == btc.RETRIES + 1
    s.urls.clear()
    assert (await btc.fetch_address_stats(s, XPUB_0_4))[3] == btc._host(second)
    assert s.urls == [f"{second}/address/{XPUB_0_4}"]


@pytest.mark.asyncio
async def test_a_throttled_explorer_is_still_tried_once_as_a_last_resort():
    first, second = btc.EXPLORERS[0], btc.EXPLORERS[1]
    for b in btc.EXPLORERS:
        btc._throttled_until[btc._host(b)] = float("inf")
    s = _Session({first: [_Resp(200, _OK)], second: [_Resp(200, _OK)]})
    assert (await btc.fetch_address_stats(s, XPUB_0_4))[3] == btc._host(first)
    assert len(s.urls) == 1
