"""BTC watch-only: BIP84 derivation, input validation, gap-limit scan (no network)."""

import pytest

from condor.watchonly import btc

# A real Ledger account xpub (BIP84, m/84'/0'/N'); 0/4 is a known address.
XPUB = (
    "xpub6DSRVQSEg7Qj3xp4dwn1cLCYzmrWgfdGfnzGwoV3TaYbztRRU57hvGiaHuKcx3vZQ7Fof"
    "TnK9pbmW2Rnms6LsYGzPBLc2fd7ao2QwaBLsHq"
)
XPUB_0_4 = "bc1qzzautug2vt73wnjyjvkg7pen5efptgdds93are"

# BIP84 official test vector (mnemonic "abandon … about"), account 0.
BIP84_ZPUB = (
    "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToU"
    "G868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs"
)
BIP84_XPUB = (
    "xpub6CatWdiZiodmUeTDp8LT5or8nmbKNcuyvz7WyksVFkKB4RHwCD3XyuvPEbvqAQY3rAPshWcM"
    "LoP2fMFMKHPJ4ZeZXYVUhLv1VMrjPC7PW6V"
)
BIP84_VECTOR = {
    (0, 0): "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu",
    (0, 1): "bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g",
    (1, 0): "bc1q8c6fshw2dlwun7ekn9qwf37cu2rn755upcp6el",
}

# BIP32 test vector 1 master private key: must be refused.
XPRV = (
    "xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWU"
    "tg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi"
)


@pytest.fixture(autouse=True)
def _no_waiting(monkeypatch):
    monkeypatch.setattr(btc, "REQUEST_DELAY", 0)
    monkeypatch.setattr(btc, "BACKOFF", 0)
    monkeypatch.setattr(btc, "_down_until", {})
    monkeypatch.setattr(btc, "_throttled_until", {})
    monkeypatch.delenv("WATCH_ONLY_TOR_PROXY", raising=False)


# ------------------------------------------------------------ derivation ---


def test_ledger_xpub_derives_the_known_address():
    assert btc.XpubDeriver(XPUB).address(0, 4) == XPUB_0_4


@pytest.mark.parametrize("key", [BIP84_ZPUB, BIP84_XPUB])
def test_bip84_official_vector(key):
    deriver = btc.XpubDeriver(key)
    for (chain, index), expected in BIP84_VECTOR.items():
        assert deriver.address(chain, index) == expected


def test_only_the_two_public_chains_exist():
    with pytest.raises(ValueError):
        btc.XpubDeriver(XPUB).address(2, 0)


def test_hardened_child_is_impossible_from_an_xpub():
    point, chain_code = btc._parse_xpub(XPUB)
    with pytest.raises(ValueError):
        btc._ckd_pub(point, chain_code, 0x80000000)


# ------------------------------------------------------------ validation ---


def test_xpub_and_address_are_accepted_and_normalised():
    assert btc.parse_account(f"  {XPUB}\n") == ("xpub", XPUB)
    assert btc.parse_account(BIP84_ZPUB) == ("xpub", BIP84_ZPUB)
    assert btc.parse_account(XPUB_0_4.upper()) == ("address", XPUB_0_4)


@pytest.mark.parametrize(
    "secret",
    [
        XPRV,
        "zprvAWgYBBk7JR8Gjrh4UJQ2uJdG1r3WNRRfURiABBE3RvMXYSrRJL62XuezvGdPvG6GFBZduosCc1YP5wixPox7zhZLfiUm8aunE96BBa4Kei5",
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "e8f32e723decf4051aefac8e2c93c9c5b214313817cdb01a1494b917c8436b35",
        "0x" + "ab" * 32,
        "5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ",  # WIF
        "KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn",  # WIF compressed
    ],
)
def test_private_material_is_refused_without_echoing_it(secret):
    with pytest.raises(btc.InvalidAccount) as e:
        btc.parse_account(secret)
    assert "private key or seed" in str(e.value)
    assert secret[:12] not in str(e.value)


@pytest.mark.parametrize(
    "bad",
    [
        "",
        "   ",
        "hello",
        XPUB[:-1] + "1",  # checksum broken
        "bc1qzzautug2vt73wnjyjvkg7pen5efptgdds93arf",  # checksum broken
        "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr",  # taproot
        "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2",  # legacy
        "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",  # testnet
        "ypub6QqdH2c5z7967BioGSfAWFHM3EGfTG7sJc5L9wmiPKWmjSpZpYM1xxGbs9aW1HNaN2rzh3cp1ayqnNQxuQqxfdkgJ4a1QZtr2cBQKUsxVH1",
    ],
)
def test_garbage_and_unsupported_kinds_are_rejected(bad):
    with pytest.raises(btc.InvalidAccount):
        btc.parse_account(bad)


def test_fingerprint_never_contains_the_middle_of_the_key():
    fp = btc.fingerprint(XPUB)
    assert fp == f"{XPUB[:8]}…{XPUB[-4:]}"
    assert XPUB[20:40] not in fp


# ------------------------------------------------------------------ scan ---


def _fake_chain(deriver, used):
    """fetch() over a fake chain. ``used``: {(chain, index): (conf, unconf, txs)}."""
    by_addr = {deriver.address(c, i): v for (c, i), v in used.items()}
    calls = []

    async def fetch(address):
        calls.append(address)
        c, u, t = by_addr.get(address, (0, 0, 0))
        return c, u, t, "fake.test"

    return fetch, calls


@pytest.mark.asyncio
async def test_scan_sums_both_chains_and_stops_at_the_gap_limit():
    deriver = btc.XpubDeriver(XPUB)
    fetch, calls = _fake_chain(
        deriver,
        {
            (0, 0): (1_000_000, 0, 2),
            (0, 3): (3_160_000, 0, 1),
            (1, 1): (0, 5_000, 1),  # unconfirmed change
            (0, 30): (999_999_999, 0, 1),  # beyond the gap after (0, 3): never seen
        },
    )

    res = await btc.scan_xpub(deriver, fetch)

    assert res.confirmed == 4_160_000
    assert res.unconfirmed == 5_000
    assert res.total_btc == pytest.approx(0.04165)
    assert res.used == 3
    assert res.sources == ["fake.test"]
    # Chain 0 scans 0..23 (last used 3 + gap 20), chain 1 scans 0..21.
    assert len(calls) == 24 + 22
    assert deriver.address(0, 30) not in calls


@pytest.mark.asyncio
async def test_a_gap_shorter_than_the_limit_is_walked_across():
    deriver = btc.XpubDeriver(XPUB)
    fetch, _ = _fake_chain(deriver, {(0, 15): (700, 0, 1), (0, 34): (300, 0, 1)})

    res = await btc.scan_xpub(deriver, fetch)

    assert res.confirmed == 1000  # index 34 is within 20 of 15


@pytest.mark.asyncio
async def test_rescan_only_requeries_used_addresses_and_the_next_window():
    deriver = btc.XpubDeriver(XPUB)
    fetch, calls = _fake_chain(deriver, {(0, 10): (500, 0, 1)})
    state = btc.ScanState()

    await btc.scan_xpub(deriver, fetch, state)
    first = len(calls)
    calls.clear()
    res = await btc.scan_xpub(deriver, fetch, state)

    assert res.confirmed == 500
    assert deriver.address(0, 10) in calls
    assert deriver.address(0, 25) in calls  # the window after the last used one
    assert len(calls) < first  # the unused holes below index 10 are not asked again
    assert deriver.address(0, 5) not in calls


@pytest.mark.asyncio
async def test_failed_scan_leaves_the_cached_state_untouched():
    deriver = btc.XpubDeriver(XPUB)
    fetch, _ = _fake_chain(deriver, {(0, 0): (500, 0, 1)})
    state = btc.ScanState()
    await btc.scan_xpub(deriver, fetch, state)
    before = dict(state.chains)

    async def broken(address):
        raise RuntimeError("down")

    with pytest.raises(RuntimeError):
        await btc.scan_xpub(deriver, broken, state)
    assert state.chains == before


@pytest.mark.asyncio
async def test_scan_respects_the_concurrency_limit():
    deriver = btc.XpubDeriver(XPUB)
    running = peak = 0

    async def fetch(address):
        nonlocal running, peak
        running += 1
        peak = max(peak, running)
        import asyncio

        await asyncio.sleep(0)
        running -= 1
        return 0, 0, 0, "fake.test"

    await btc.scan_xpub(deriver, fetch)
    assert peak <= btc.CONCURRENCY


@pytest.mark.asyncio
async def test_single_address_account():
    async def fetch(address):
        return 2_000, 100, 3, "fake.test"

    res = await btc.scan_address(fetch, XPUB_0_4)
    assert (res.confirmed, res.unconfirmed, res.used, res.txs) == (2000, 100, 1, 3)


# --------------------------------------------------------------- explorers ---


class _Resp:
    def __init__(self, status, payload=None):
        self.status = status
        self._payload = payload

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    async def json(self, content_type=None):
        return self._payload


class _Session:
    """aiohttp.ClientSession stand-in answering by URL from a script."""

    def __init__(self, script):
        self.script = {k: list(v) for k, v in script.items()}
        self.urls = []

    def get(self, url, timeout=None):
        self.urls.append(url)
        for prefix, answers in self.script.items():
            if url.startswith(prefix):
                a = answers.pop(0) if len(answers) > 1 else answers[0]
                if isinstance(a, Exception):
                    raise a
                return a
        raise AssertionError(f"unexpected url {url}")


_OK = {
    "chain_stats": {"funded_txo_sum": 5000, "spent_txo_sum": 1000, "tx_count": 2},
    "mempool_stats": {"funded_txo_sum": 300, "spent_txo_sum": 0, "tx_count": 1},
}


@pytest.mark.asyncio
async def test_balance_is_confirmed_plus_mempool_from_the_first_explorer():
    s = _Session({btc.EXPLORERS[0]: [_Resp(200, _OK)]})
    assert await btc.fetch_address_stats(s, XPUB_0_4) == (
        4000,
        300,
        3,
        "mempool.space",
    )
    assert len(s.urls) == 1


@pytest.mark.asyncio
async def test_rate_limit_is_retried_then_succeeds():
    s = _Session({btc.EXPLORERS[0]: [_Resp(429), _Resp(429), _Resp(200, _OK)]})
    res = await btc.fetch_address_stats(s, XPUB_0_4)
    assert res[3] == "mempool.space"
    assert len(s.urls) == 3


@pytest.mark.asyncio
async def test_falls_back_to_blockstream_when_mempool_keeps_failing():
    s = _Session(
        {
            btc.EXPLORERS[0]: [OSError("boom")],
            btc.EXPLORERS[1]: [_Resp(200, _OK)],
        }
    )
    res = await btc.fetch_address_stats(s, XPUB_0_4)
    assert res[3] == "blockstream.info"
    # Unreachable is not retried: one try, then the explorer is skipped.
    assert sum("mempool.space" in u for u in s.urls) == 1

    s.urls.clear()
    await btc.fetch_address_stats(s, XPUB_0_4)
    assert not any("mempool.space" in u for u in s.urls)


@pytest.mark.asyncio
async def test_a_down_explorer_comes_back_after_down_for(monkeypatch):
    btc._mark_down("mempool.space")
    s = _Session(
        {btc.EXPLORERS[0]: [_Resp(200, _OK)], btc.EXPLORERS[1]: [_Resp(200, _OK)]}
    )
    assert (await btc.fetch_address_stats(s, XPUB_0_4))[3] == "blockstream.info"
    btc._down_until["mempool.space"] = 0.0
    assert (await btc.fetch_address_stats(s, XPUB_0_4))[3] == "mempool.space"


@pytest.mark.asyncio
async def test_rate_limited_explorer_is_not_marked_down():
    s = _Session({btc.EXPLORERS[0]: [_Resp(429)], btc.EXPLORERS[1]: [_Resp(200, _OK)]})
    await btc.fetch_address_stats(s, XPUB_0_4)
    assert not btc._is_down("mempool.space")


@pytest.mark.asyncio
async def test_all_explorers_down_raises_without_leaking_the_address():
    s = _Session({btc.EXPLORERS[0]: [_Resp(503)], btc.EXPLORERS[1]: [_Resp(500)]})
    with pytest.raises(RuntimeError) as e:
        await btc.fetch_address_stats(s, XPUB_0_4)
    assert XPUB_0_4 not in str(e.value)


@pytest.mark.asyncio
async def test_client_error_skips_retries_and_tries_the_next_explorer():
    s = _Session({btc.EXPLORERS[0]: [_Resp(400)], btc.EXPLORERS[1]: [_Resp(200, _OK)]})
    await btc.fetch_address_stats(s, XPUB_0_4)
    assert len(s.urls) == 2


@pytest.mark.asyncio
async def test_price_from_mempool_and_none_on_failure():
    ok = _Session({btc.EXPLORERS[0]: [_Resp(200, {"USD": 95000})]})
    assert await btc.fetch_btc_usd(ok) == 95000.0
    bad = _Session({btc.EXPLORERS[0]: [OSError("x")]})
    assert await btc.fetch_btc_usd(bad) is None
    # mempool.space is now marked down: the next price call does not wait on it
    assert await btc.fetch_btc_usd(ok) is None


# ---------------------------------------------------------- batched lookup ---


class _MultiSession:
    """Answers blockchain.info multiaddr from {address: (sats, n_tx)}."""

    def __init__(self, chain, fail=None, drop=None):
        self.chain, self.fail, self.drop = chain, fail, drop
        self.calls = []

    def get(self, url, params=None, timeout=None):
        assert url == btc.MULTIADDR_URL
        addrs = params["active"].split("|")
        self.calls.append(addrs)
        if self.fail is not None:
            if isinstance(self.fail, Exception):
                raise self.fail
            return _Resp(self.fail)
        rows = [
            {
                "address": a,
                "final_balance": self.chain.get(a, (0, 0))[0],
                "n_tx": self.chain.get(a, (0, 0))[1],
            }
            for a in addrs
            if a != self.drop
        ]
        return _Resp(200, {"addresses": rows})


@pytest.mark.asyncio
async def test_xpub_scan_uses_one_batch_per_window():
    deriver = btc.XpubDeriver(XPUB)
    s = _MultiSession(
        {deriver.address(0, 3): (3_000, 1), deriver.address(1, 0): (500, 2)}
    )

    async def fetch(address):
        raise AssertionError("per-address lookup must not run")

    res = await btc.scan_xpub(deriver, fetch, None, lambda a: btc.fetch_multiaddr(s, a))
    assert (res.confirmed, res.unconfirmed, res.used) == (3_500, 0, 2)
    assert res.sources == ["blockchain.info"]
    assert len(s.calls) <= 4  # a couple of windows per chain, not ~46 requests
    assert XPUB not in str(s.calls)  # addresses only, never the xpub


@pytest.mark.asyncio
async def test_batch_failure_falls_back_to_per_address():
    deriver = btc.XpubDeriver(XPUB)
    fetch, calls = _fake_chain(deriver, {(0, 0): (700, 0, 1)})
    s = _MultiSession({}, fail=_Resp(503).status)

    res = await btc.scan_xpub(deriver, fetch, None, lambda a: btc.fetch_multiaddr(s, a))
    assert res.confirmed == 700
    assert len(s.calls) == btc.RETRIES  # gave up on batching once, then per address
    assert calls


@pytest.mark.asyncio
async def test_multiaddr_incomplete_answer_raises():
    deriver = btc.XpubDeriver(XPUB)
    a, b = deriver.address(0, 0), deriver.address(0, 1)
    s = _MultiSession({}, drop=b)
    with pytest.raises(RuntimeError):
        await btc.fetch_multiaddr(s, [a, b])


@pytest.mark.asyncio
async def test_multiaddr_unreachable_marks_it_down():
    s = _MultiSession({}, fail=OSError("x"))
    with pytest.raises(RuntimeError):
        await btc.fetch_multiaddr(s, [XPUB_0_4])
    assert btc._is_down("blockchain.info")
    with pytest.raises(RuntimeError):
        await btc.fetch_multiaddr(s, [XPUB_0_4])
    assert len(s.calls) == 1


@pytest.mark.asyncio
async def test_multiaddr_chunks_long_lists(monkeypatch):
    monkeypatch.setattr(btc, "MULTIADDR_CHUNK", 3)
    deriver = btc.XpubDeriver(XPUB)
    addrs = [deriver.address(0, i) for i in range(7)]
    s = _MultiSession({})
    got, _ = await btc.fetch_multiaddr(s, addrs)
    assert set(got) == set(addrs)
    assert [len(c) for c in s.calls] == [3, 3, 1]
