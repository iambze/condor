"""Watch-only Solana and Ethereum accounts: validation, RPC scan, pricing, portfolio.

No network: RPC calls and price fetches are replaced.
"""

import pytest

from condor.watchonly import btc, eth, rpc, service, sol
from condor.watchonly.service import WatchOnlyService, build_record

SOL_ADDR = "2gf38c4vMYFfoFw83wTnvcahb3MTH1pDMhsEXnRkbTqS"
ETH_ADDR = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"  # EIP-55 spec vector


@pytest.fixture(autouse=True)
def _fresh_service():
    service.reset_watch_only_service()
    yield
    service.reset_watch_only_service()


def _b58encode(raw: bytes) -> str:
    n = int.from_bytes(raw, "big")
    out = ""
    while n:
        n, r = divmod(n, 58)
        out = btc._B58[r] + out
    return "1" * (len(raw) - len(raw.lstrip(b"\0"))) + out


# ---------------------------------------------------------------- keccak ---


def test_keccak256_known_vectors():
    assert eth.keccak256(b"").hex() == (
        "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
    )
    assert eth.keccak256(b"abc").hex() == (
        "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45"
    )
    # longer than one 136-byte block
    assert eth.keccak256(b"a" * 200).hex() != eth.keccak256(b"a" * 199).hex()


# ------------------------------------------------------------ validation ---


@pytest.mark.parametrize(
    "value", [ETH_ADDR, ETH_ADDR.lower(), "0x" + ETH_ADDR[2:].upper()]
)
def test_eth_address_is_stored_checksummed(value):
    assert eth.parse_account(value) == ("address", ETH_ADDR)


@pytest.mark.parametrize(
    "value,msg",
    [
        (ETH_ADDR[:-1] + "D", "checksum"),  # one letter's case flipped
        ("0x" + "ab" * 32, "private key"),
        ("ab" * 32, "private key"),
        ("0x1234", "40 hex"),
        ("word " * 12, "private key"),
        ("", "Enter"),
    ],
)
def test_eth_rejects_bad_input_without_echoing_it(value, msg):
    with pytest.raises(btc.InvalidAccount) as e:
        eth.parse_account(value)
    assert msg in str(e.value)
    if value.strip():
        assert value.strip() not in str(e.value)


def test_sol_address_is_accepted():
    assert sol.parse_account(f"  {SOL_ADDR} ") == ("address", SOL_ADDR)


@pytest.mark.parametrize(
    "value,msg",
    [
        (_b58encode(bytes(range(1, 65))), "private key"),  # base58 keypair
        ("[12,34,56]", "private key"),  # JSON keypair file
        ("abandon " * 12, "private key"),
        (_b58encode(bytes(range(1, 21))), "32-byte"),
        ("0OIl" * 10, "base58"),
        ("", "Enter"),
    ],
)
def test_sol_rejects_bad_input(value, msg):
    with pytest.raises(btc.InvalidAccount) as e:
        sol.parse_account(value)
    assert msg in str(e.value)


def test_build_record_for_new_networks():
    rec = build_record("Ledger SOL", "SOL", SOL_ADDR, "prod")
    assert (rec["network"], rec["kind"], rec["value"]) == ("sol", "address", SOL_ADDR)
    rec = build_record("Ledger ETH", "eth", ETH_ADDR.lower(), "prod")
    assert rec["value"] == ETH_ADDR


# ------------------------------------------------------------------ scan ---


@pytest.mark.asyncio
async def test_sol_holding_adds_stake_accounts_by_withdrawer(monkeypatch):
    calls = []

    async def fake_call(session, urls, method, params):
        calls.append((method, params))
        if method == "getBalance":
            return rpc.RpcResult({"value": 298_136_228}, "a")
        return rpc.RpcResult(
            [{"account": {"lamports": 14_502_924_873}}, {"account": {"lamports": 5}}],
            "a",
        )

    monkeypatch.setattr(rpc, "call", fake_call)
    h = await sol.fetch_holding(None, SOL_ADDR)
    assert h.stake_accounts == 2
    assert h.amount == pytest.approx(14.801061106)
    assert h.staked == pytest.approx(14.502924878)
    method, params = calls[1]
    assert method == "getProgramAccounts" and params[0] == sol.STAKE_PROGRAM
    [flt] = params[1]["filters"]
    assert flt["memcmp"] == {"offset": 44, "bytes": SOL_ADDR}


@pytest.mark.asyncio
async def test_eth_holding_reads_wei(monkeypatch):
    async def fake_call(session, urls, method, params):
        assert (method, params) == ("eth_getBalance", [ETH_ADDR, "latest"])
        return rpc.RpcResult(hex(8_844_798_617_515_672), "b")

    monkeypatch.setattr(rpc, "call", fake_call)
    h = await eth.fetch_holding(None, ETH_ADDR)
    assert h.amount == pytest.approx(0.0088447986)
    assert h.staked == 0


def test_rpc_override_goes_first(monkeypatch):
    monkeypatch.setenv("X_RPC", "https://mine.example/rpc , https://b")
    assert rpc.endpoints("X_RPC", ("https://a", "https://b")) == [
        "https://mine.example/rpc",
        "https://b",
        "https://a",
    ]


class _Resp:
    def __init__(self, status, data):
        self.status, self._data = status, data

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    async def json(self, content_type=None):
        return self._data


class _Session:
    def __init__(self, answers):
        self.answers, self.hosts = answers, []

    def post(self, url, json=None, timeout=None):
        self.hosts.append(url)
        return _Resp(*self.answers[url])


@pytest.mark.asyncio
async def test_rpc_falls_back_on_rpc_error_and_never_leaks_the_address(monkeypatch):
    monkeypatch.setattr(rpc, "BACKOFF", 0)
    s = _Session(
        {
            "https://a/x": (200, {"error": {"code": -32602, "message": SOL_ADDR}}),
            "https://b": (200, {"result": 7}),
        }
    )
    res = await rpc.call(s, ["https://a/x", "https://b"], "m", [SOL_ADDR])
    assert (res.value, res.host) == (7, "b")
    assert s.hosts == ["https://a/x", "https://b"]

    s = _Session({"https://a/x": (429, None), "https://b": (500, None)})
    with pytest.raises(rpc.RpcError) as e:
        await rpc.call(s, ["https://a/x", "https://b"], "m", [SOL_ADDR])
    assert SOL_ADDR not in str(e.value) and "HTTP 429" in str(e.value)
    assert len(s.hosts) == 2 * rpc.RETRIES


# --------------------------------------------------------------- service ---


def _holding(amount, staked):
    class H:
        pass

    h = H()
    h.amount, h.staked, h.used = amount, staked, 0
    return h


@pytest.mark.asyncio
async def test_service_prices_each_coin_and_keeps_staked(monkeypatch):
    async def scan(record, state, session):
        return {"sol": _holding(14.8, 14.5), "eth": _holding(0.5, 0.0)}[
            record["network"]
        ]

    monkeypatch.setitem(service._SCANNERS, "sol", scan)
    monkeypatch.setitem(service._SCANNERS, "eth", scan)
    mids_calls = []

    async def mids(session):
        mids_calls.append(1)
        return {"SOL": 60.0, "ETH": 1500.0}

    monkeypatch.setattr(service, "fetch_hyperliquid_mids", mids)
    recs = [
        build_record("S", "sol", SOL_ADDR, "p"),
        build_record("E", "eth", ETH_ADDR, "p"),
    ]
    svc = WatchOnlyService()
    s, e = await svc.balances(recs, {"ETH": 2000.0})  # server knows ETH only
    assert (s.symbol, s.balance, s.staked, s.price) == ("SOL", 14.8, 14.5, 60.0)
    assert s.usd_value == pytest.approx(888.0)
    assert (e.symbol, e.price, e.usd_value) == ("ETH", 2000.0, 1000.0)

    await svc.balances(recs)  # mids cached
    assert len(mids_calls) == 1


@pytest.mark.asyncio
async def test_missing_coin_price_keeps_the_balance(monkeypatch):
    async def scan(record, state, session):
        return _holding(2.0, 1.0)

    async def no_mids(session):
        return {}

    monkeypatch.setitem(service._SCANNERS, "sol", scan)
    monkeypatch.setattr(service, "fetch_hyperliquid_mids", no_mids)
    [row] = await WatchOnlyService().balances([build_record("S", "sol", SOL_ADDR, "p")])
    assert row.balance == 2.0 and row.staked == 1.0
    assert row.price is None and row.usd_value == 0


def test_portfolio_note_and_available_exclude_staked():
    from condor.web.routes.portfolio import _watch_only_note

    row = service.AccountBalance(
        id="x", name="S", network="sol", symbol="SOL", balance=14.8, staked=14.5
    )
    assert _watch_only_note(row) == "14.5 SOL staked"
    row = service.AccountBalance(
        id="x", name="B", network="btc", symbol="BTC", used_addresses=4
    )
    assert _watch_only_note(row) == "4 used addresses"
