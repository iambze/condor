"""Watch-only accounts: records, validation, and cached balance fetching.

A record is ``{id, name, network, kind, value, server, created}``. ``network``
selects the validator in :data:`NETWORKS` and the scanner in ``_SCANNERS``. ``value`` is the public xpub/address and is
never logged or returned by the API: use :func:`public_view`, which exposes a
short fingerprint instead.

Networks: ``btc`` (BIP84 xpub or bc1q address, :mod:`.btc`), ``sol`` (address,
liquid plus native stake, :mod:`.sol`) and ``eth`` (address, native ETH,
:mod:`.eth`). Every scanner returns an object with ``amount`` (total in the
network's coin), ``staked`` (the part of it that is staked, not spendable) and
``used`` (used addresses, xpub only).

``server`` is the Hummingbot server whose portfolio shows the account, so an
account added on one server is neither summed into another server's total nor
shown to people who only have access to the other one.

Known limitation: the portfolio *history* chart comes from the Hummingbot
server's own snapshots, so it never includes watch-only balances. Only the live
portfolio overview (and the Telegram ``/portfolio`` summary) add them.
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from dataclasses import dataclass
from typing import Awaitable, Callable, Optional

import aiohttp

from condor.watchonly import btc, eth, sol, tor

logger = logging.getLogger(__name__)

CACHE_TTL = 1800.0  # seconds a good balance is served without asking an explorer
ERROR_TTL = 300.0  # seconds a failure is remembered (do not hammer explorers)
PRICE_TTL = 120.0
FIRST_SCAN_WAIT = 2.0  # a request waits this long for a cold scan, then moves on
STALE_AFTER = (
    3 * CACHE_TTL
)  # a served-while-refreshing balance older than this is flagged stale
MAX_ACCOUNTS = 20
NAME_MAX = 40
USER_AGENT = "condor-watch-only"

# network -> (parser: value -> (kind, normalized))
NETWORKS: dict[str, Callable[[str], tuple[str, str]]] = {
    "btc": btc.parse_account,
    "sol": sol.parse_account,
    "eth": eth.parse_account,
}

NETWORK_SYMBOL = {"btc": "BTC", "sol": "SOL", "eth": "ETH"}
HYPERLIQUID_INFO = "https://api.hyperliquid.xyz/info"


def build_record(name: str, network: str, value: str, server: str) -> dict:
    """Validate user input and return a new record. Raises ``btc.InvalidAccount``."""
    parser = NETWORKS.get((network or "").lower())
    if parser is None:
        raise btc.InvalidAccount(
            f"Unsupported network (supported: {', '.join(NETWORKS)})"
        )
    name = " ".join((name or "").split())
    if not name:
        raise btc.InvalidAccount("Give the account a name")
    if len(name) > NAME_MAX:
        raise btc.InvalidAccount(f"Name is too long (max {NAME_MAX} characters)")
    kind, normalized = parser(value)
    return {
        "id": uuid.uuid4().hex[:12],
        "name": name,
        "network": network.lower(),
        "kind": kind,
        "value": normalized,
        "server": server,
        "created": time.time(),
    }


def public_view(record: dict) -> dict:
    """The record as the API exposes it: no ``value``, only a fingerprint."""
    return {
        "id": record.get("id", ""),
        "name": record.get("name", ""),
        "network": record.get("network", "btc"),
        "kind": record.get("kind", ""),
        "fingerprint": btc.fingerprint(str(record.get("value", ""))),
        "server": record.get("server"),
    }


@dataclass
class AccountBalance:
    """One account's balance. ``balance`` is the total in the network's coin
    (BTC, SOL, ETH); ``staked`` is the part of it that is staked."""

    id: str
    name: str
    network: str
    symbol: str
    balance: float = 0.0
    staked: float = 0.0
    usd_value: float = 0.0
    price: Optional[float] = None
    used_addresses: int = 0
    error: Optional[str] = None
    stale: bool = False  # error, but an earlier good balance is shown
    ok: bool = False


@dataclass
class _Entry:
    ts: float
    ok: bool
    balance: float = 0.0
    used: int = 0
    error: Optional[str] = None
    staked: float = 0.0


# xpub -> deriver, so derived addresses (pure-Python EC, ~10 ms each) are
# computed once per process rather than on every scan. Public data only.
_DERIVERS: dict[str, btc.XpubDeriver] = {}


async def _scan_btc(record: dict, state: btc.ScanState, session) -> btc.ScanResult:
    async def fetch(address: str):
        return await btc.fetch_address_stats(session, address)

    async def fetch_many(addresses: list[str]):
        return await btc.fetch_multiaddr(session, addresses)

    if record["kind"] == "address":
        return await btc.scan_address(fetch, record["value"])
    deriver = _DERIVERS.get(record["value"])
    if deriver is None:
        deriver = _DERIVERS[record["value"]] = btc.XpubDeriver(record["value"])
    # Under Tor no batch: blockchain.info refuses Tor exits, and one request
    # per address keeps any single explorer from receiving the whole set.
    return await btc.scan_xpub(
        deriver, fetch, state, None if tor.enabled() else fetch_many
    )


async def _scan_sol(record: dict, state, session) -> sol.SolHolding:
    return await sol.fetch_holding(session, record["value"])


async def _scan_eth(record: dict, state, session) -> eth.EthHolding:
    return await eth.fetch_holding(session, record["value"])


# network -> scanner(record, state, session) -> result with amount/staked/used
_SCANNERS: dict[str, Callable[..., Awaitable]] = {
    "btc": _scan_btc,
    "sol": _scan_sol,
    "eth": _scan_eth,
}


async def fetch_hyperliquid_mids(session: aiohttp.ClientSession) -> dict[str, float]:
    """Coin -> USD mid from Hyperliquid's public ``allMids`` (``{}`` on failure)."""
    try:
        async with session.post(
            HYPERLIQUID_INFO,
            json={"type": "allMids"},
            timeout=aiohttp.ClientTimeout(total=10),
        ) as resp:
            data = await resp.json(content_type=None)
        out = {}
        for coin, mid in (data or {}).items():
            try:
                if float(mid) > 0:
                    out[str(coin).upper()] = float(mid)
            except (TypeError, ValueError):
                continue
        return out
    except asyncio.CancelledError:
        raise
    except Exception as e:
        logger.info("hyperliquid mids failed: %s", type(e).__name__)
        return {}


class WatchOnlyService:
    """Cached, failure-isolated balances for watch-only accounts."""

    def __init__(self) -> None:
        self._cache: dict[str, _Entry] = {}
        self._states: dict[str, btc.ScanState] = {}
        self._tasks: dict[str, asyncio.Task] = {}
        self._price: tuple[float, Optional[float]] = (0.0, None)  # BTC
        self._mids: tuple[float, dict[str, float]] = (0.0, {})

    def forget(self, account_id: str) -> None:
        self._cache.pop(account_id, None)
        self._states.pop(account_id, None)
        task = self._tasks.pop(account_id, None)
        if task and not task.done():
            task.cancel()

    # -- scanning ----------------------------------------------------------
    async def _run_scan(self, record: dict) -> None:
        aid = record["id"]
        try:
            scanner = _SCANNERS[record["network"]]
            state = self._states.setdefault(aid, btc.ScanState())
            # Carries account addresses: through Tor when configured.
            async with tor.session({"User-Agent": USER_AGENT}) as session:
                res = await scanner(record, state, session)
            self._cache[aid] = _Entry(
                time.monotonic(), True, res.amount, res.used, None, res.staked
            )
        except asyncio.CancelledError:
            raise
        except Exception as e:
            # Never include the account value; the exception text may.
            logger.warning(
                "watch-only scan failed for %s (%s): %s",
                btc.fingerprint(record.get("value", "")),
                record.get("network"),
                type(e).__name__,
            )
            prev = self._cache.get(aid)
            self._cache[aid] = _Entry(
                time.monotonic(),
                False,
                prev.balance if prev else 0.0,
                prev.used if prev else 0,
                "Explorer unavailable, try again later",
                prev.staked if prev else 0.0,
            )
        finally:
            self._tasks.pop(aid, None)

    async def _entry(self, record: dict, wait: float) -> tuple[Optional[_Entry], bool]:
        """``(entry, fresh)``: a cache entry (or None) and whether it is current."""
        aid = record["id"]
        entry = self._cache.get(aid)
        if entry is not None:
            age = time.monotonic() - entry.ts
            if age < (CACHE_TTL if entry.ok else ERROR_TTL):
                return entry, True
        task = self._tasks.get(aid)
        if task is None:
            task = asyncio.ensure_future(self._run_scan(record))
            self._tasks[aid] = task
        if entry is not None:
            # Stale-while-revalidate: never make a request wait for a refresh
            # when there is a previous balance to show. The scan keeps running
            # and fills the cache for the next request.
            return entry, (time.monotonic() - entry.ts) < STALE_AFTER
        try:
            # shield: a slow cold scan keeps running (and fills the cache for
            # the next request) after this request has stopped waiting.
            await asyncio.wait_for(asyncio.shield(task), wait)
        except asyncio.TimeoutError:
            return entry, False
        return self._cache.get(aid), True

    # -- price -------------------------------------------------------------
    async def btc_usd(self, hint: Optional[float] = None) -> Optional[float]:
        """BTC/USD: the caller's price (e.g. the server's own) or mempool.space."""
        if hint and hint > 0:
            return float(hint)
        ts, price = self._price
        if price and time.monotonic() - ts < PRICE_TTL:
            return price
        try:
            async with aiohttp.ClientSession(
                headers={"User-Agent": USER_AGENT}
            ) as session:
                fresh = await btc.fetch_btc_usd(session)
        except Exception:
            fresh = None
        if fresh:
            self._price = (time.monotonic(), fresh)
            return fresh
        return price  # last known, possibly None

    async def coin_usd(
        self, symbol: str, hint: Optional[float] = None
    ) -> Optional[float]:
        """USD price of ``symbol``: the caller's, or Hyperliquid's public mid."""
        if hint and hint > 0:
            return float(hint)
        if symbol == "BTC":
            price = await self.btc_usd()
            if price:
                return price
            # mempool.space unreachable: Hyperliquid's BTC mid below.
        ts, mids = self._mids
        if symbol not in mids or time.monotonic() - ts >= PRICE_TTL:
            try:
                async with aiohttp.ClientSession(
                    headers={"User-Agent": USER_AGENT}
                ) as session:
                    fresh = await fetch_hyperliquid_mids(session)
            except Exception:
                fresh = {}
            if fresh:
                self._mids = (time.monotonic(), fresh)
                mids = fresh
        return mids.get(symbol)  # possibly a last known price, possibly None

    # -- public ------------------------------------------------------------
    async def balances(
        self,
        records: list[dict],
        price_hint: "Optional[float] | dict[str, float]" = None,
        wait: float = FIRST_SCAN_WAIT,
    ) -> list[AccountBalance]:
        """Balance per record. One failing account never affects the others.

        ``price_hint`` is the BTC/USD price, or a ``{symbol: usd}`` mapping
        (e.g. the server's own tickers); missing prices are fetched.
        """
        if not records:
            return []
        hints = (
            dict(price_hint)
            if isinstance(price_hint, dict)
            else {"BTC": price_hint} if price_hint else {}
        )
        results = await asyncio.gather(
            *(self._entry(r, wait) for r in records), return_exceptions=True
        )
        symbols = sorted(
            {NETWORK_SYMBOL.get(r.get("network", "btc"), "") for r in records} - {""}
        )

        async def one_price(sym: str) -> Optional[float]:
            try:
                return await asyncio.wait_for(self.coin_usd(sym, hints.get(sym)), 3.0)
            except asyncio.TimeoutError:
                # last known, possibly None
                return self._price[1] if sym == "BTC" else self._mids[1].get(sym)

        prices = dict(
            zip(symbols, await asyncio.gather(*(one_price(s) for s in symbols)))
        )
        out: list[AccountBalance] = []
        for rec, res in zip(records, results):
            network = rec.get("network", "btc")
            ab = AccountBalance(
                id=rec["id"],
                name=rec.get("name", ""),
                network=network,
                symbol=NETWORK_SYMBOL.get(network, network.upper()),
            )
            if isinstance(res, BaseException):
                ab.error = "Could not read this account"
                out.append(ab)
                continue
            entry, fresh = res
            if entry is None:
                ab.error = "Still scanning, balance will appear shortly"
            else:
                ab.balance = entry.balance
                ab.staked = entry.staked
                ab.used_addresses = entry.used
                ab.ok = entry.ok
                if entry.error:
                    ab.error = entry.error
                    ab.stale = entry.balance > 0 or entry.used > 0
                elif not fresh:
                    ab.stale = True
            price = prices.get(ab.symbol)
            if price:
                ab.price = price
                ab.usd_value = ab.balance * price
            out.append(ab)
        return out


_service: Optional[WatchOnlyService] = None


def get_watch_only_service() -> WatchOnlyService:
    global _service
    if _service is None:
        _service = WatchOnlyService()
    return _service


def reset_watch_only_service() -> None:
    """For tests."""
    global _service
    _service = None
