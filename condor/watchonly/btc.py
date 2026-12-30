"""Bitcoin watch-only balances: BIP84 derivation from an xpub, and an explorer scan.

Public data only. An account is an extended *public* key (``xpub``, or the
SLIP-132 ``zpub`` spelling of the same native-segwit key) or one bare ``bc1q``
address. Child addresses come from public (non-hardened) child key derivation,
so no private key can ever be derived, stored or leaked from here, and any
extended *private* key, WIF key or seed phrase is refused up front
(:func:`parse_account`).

The scan follows the usual wallet rule: on both the external (``0``) and the
change (``1``) chain, query addresses until ``GAP_LIMIT`` consecutive unused
ones follow the last used one. A whole window of addresses goes out in one
batched request (:func:`fetch_multiaddr`, blockchain.info ``multiaddr``: the
addresses, never the xpub). If that fails the window falls back to one request
per address on the Esplora explorers, politely: ``CONCURRENCY`` requests at a
time, ``REQUEST_DELAY`` after each, ``RETRIES`` attempts with backoff on
429/5xx. An explorer that cannot be reached at all is skipped for ``DOWN_FOR``
seconds instead of costing a full timeout on every address.

The elliptic-curve code is a small pure-Python secp256k1 (point add/multiply
only). It is slow compared with libsecp256k1 but an account needs only a few
dozen derivations, and each deriver caches the addresses it has computed.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import logging
import re
import time
from dataclasses import dataclass, field
from typing import Awaitable, Callable, Optional

import aiohttp

from condor.watchonly import tor

logger = logging.getLogger(__name__)

SATS = 100_000_000
EXPLORERS = (
    "https://mempool.space/api",
    "https://blockstream.info/api",
    "https://mempool.emzy.de/api",
)
# Under Tor (measured 2026-12-30, 16 lookups): blockstream.info over HTTPS
# answers everything at concurrency 3; mempool.space's onion (end-to-end inside
# Tor) allows ~1 request/s and emzy fewer, so they are fallbacks.
# blockchain.info answers 403 to Tor, so the batched lookup is not used there.
TOR_EXPLORERS = (
    "https://blockstream.info/api",
    "http://mempoolhqx4isw62xs7abwphsq7ldayuidyx2v2oethdhhj6mlo2r6ad.onion/api",
    "https://mempool.emzy.de/api",
)
MULTIADDR_URL = "https://blockchain.info/multiaddr"
MULTIADDR_CHUNK = 80  # addresses per batched request (keeps the URL short)
GAP_LIMIT = 20
CONCURRENCY = 3
REQUEST_DELAY = 0.3  # seconds each worker waits after a request
RETRIES = 3
BACKOFF = 1.5  # seconds, times the attempt number
REQUEST_TIMEOUT = 20.0
CONNECT_TIMEOUT = 5.0
TOR_CONNECT_TIMEOUT = 20.0  # building a circuit / reaching an onion is slower
PRICE_TIMEOUT = 1.5
DOWN_FOR = 600.0  # seconds an unreachable explorer is skipped
THROTTLED_FOR = 60.0  # seconds a rate-limiting explorer is tried last

# host -> monotonic time until which it is skipped (unreachable: connect
# failure or timeout). Shared by every scan in the process.
_down_until: dict[str, float] = {}


def _host(url: str) -> str:
    return url.split("//")[1].split("/")[0]


def _is_down(host: str) -> bool:
    return _down_until.get(host, 0.0) > time.monotonic()


def _mark_down(host: str) -> None:
    _down_until[host] = time.monotonic() + DOWN_FOR


# host -> monotonic time until which it goes last (kept answering 429).
_throttled_until: dict[str, float] = {}


def _is_throttled(host: str) -> bool:
    return _throttled_until.get(host, 0.0) > time.monotonic()


def explorers() -> tuple[str, ...]:
    return TOR_EXPLORERS if tor.enabled() else EXPLORERS


def _timeout(total: float = REQUEST_TIMEOUT) -> aiohttp.ClientTimeout:
    if tor.enabled():
        return aiohttp.ClientTimeout(
            total=max(total, 30.0), connect=TOR_CONNECT_TIMEOUT
        )
    return aiohttp.ClientTimeout(total=total, connect=CONNECT_TIMEOUT)


# ---------------------------------------------------------------- secp256k1 --
_P = 2**256 - 2**32 - 977
_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
_G = (
    0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798,
    0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8,
)
_B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
_B32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"

# Mainnet extended *public* key versions that carry a native-segwit (BIP84)
# account: plain xpub (what Ledger Live exports) and SLIP-132 zpub.
_XPUB_VERSIONS = {bytes.fromhex("0488b21e"): "xpub", bytes.fromhex("04b24746"): "zpub"}


def _padd(a, b):
    if a is None:
        return b
    if b is None:
        return a
    if a[0] == b[0]:
        if (a[1] + b[1]) % _P == 0:
            return None
        lam = 3 * a[0] * a[0] * pow(2 * a[1], -1, _P) % _P
    else:
        lam = (b[1] - a[1]) * pow(b[0] - a[0], -1, _P) % _P
    x = (lam * lam - a[0] - b[0]) % _P
    return x, (lam * (a[0] - x) - a[1]) % _P


def _pmul(k, pt):
    r = None
    while k:
        if k & 1:
            r = _padd(r, pt)
        pt = _padd(pt, pt)
        k >>= 1
    return r


def _decompress(pub: bytes):
    if len(pub) != 33 or pub[0] not in (2, 3):
        raise ValueError("invalid compressed public key")
    x = int.from_bytes(pub[1:], "big")
    y = pow((x**3 + 7) % _P, (_P + 1) // 4, _P)
    if (y * y - x**3 - 7) % _P:
        raise ValueError("public key not on curve")
    if (y & 1) != (pub[0] & 1):
        y = _P - y
    return x, y


def _compress(pt) -> bytes:
    return bytes([2 + (pt[1] & 1)]) + pt[0].to_bytes(32, "big")


def _b58check_decode(s: str) -> bytes:
    n = 0
    for ch in s:
        i = _B58.find(ch)
        if i < 0:
            raise ValueError("not base58")
        n = n * 58 + i
    raw = n.to_bytes(max(1, (n.bit_length() + 7) // 8), "big")
    raw = b"\x00" * (len(s) - len(s.lstrip("1"))) + raw.lstrip(b"\x00")
    data, chk = raw[:-4], raw[-4:]
    if hashlib.sha256(hashlib.sha256(data).digest()).digest()[:4] != chk:
        raise ValueError("bad checksum")
    return data


def _parse_xpub(xpub: str):
    data = _b58check_decode(xpub.strip())
    if len(data) != 78:
        raise ValueError("extended key must decode to 78 bytes")
    if data[:4] not in _XPUB_VERSIONS:
        raise ValueError("expected a mainnet 'xpub' (or 'zpub') extended public key")
    return _decompress(data[45:78]), data[13:45]


def _ckd_pub(point, chain_code: bytes, index: int):
    """BIP32 public child key derivation (non-hardened only)."""
    if index >= 0x80000000:
        raise ValueError("hardened derivation is impossible from an xpub")
    i = hmac.new(
        chain_code, _compress(point) + index.to_bytes(4, "big"), hashlib.sha512
    ).digest()
    il = int.from_bytes(i[:32], "big")
    if il >= _N:
        raise ValueError("invalid child (IL >= n)")
    child = _padd(_pmul(il, _G), point)
    if child is None:
        raise ValueError("invalid child (infinity)")
    return child, i[32:]


def _hash160(b: bytes) -> bytes:
    return hashlib.new("ripemd160", hashlib.sha256(b).digest()).digest()


# ------------------------------------------------------------------ bech32 --
def _bech32_polymod(values) -> int:
    gen = [0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3]
    chk = 1
    for v in values:
        top = chk >> 25
        chk = (chk & 0x1FFFFFF) << 5 ^ v
        for i in range(5):
            chk ^= gen[i] if (top >> i) & 1 else 0
    return chk


def _hrp_expand(hrp: str) -> list[int]:
    return [ord(c) >> 5 for c in hrp] + [0] + [ord(c) & 31 for c in hrp]


def _segwit_address(hrp: str, witver: int, prog: bytes) -> str:
    acc, bits, data = 0, 0, []
    for byte in prog:
        acc = (acc << 8) | byte
        bits += 8
        while bits >= 5:
            bits -= 5
            data.append((acc >> bits) & 31)
    if bits:
        data.append((acc << (5 - bits)) & 31)
    data = [witver] + data
    const = 1 if witver == 0 else 0x2BC830A3
    pm = _bech32_polymod(_hrp_expand(hrp) + data + [0] * 6) ^ const
    chk = [(pm >> 5 * (5 - i)) & 31 for i in range(6)]
    return hrp + "1" + "".join(_B32[d] for d in data + chk)


def _is_valid_p2wpkh(address: str) -> bool:
    """True for a well-formed mainnet ``bc1q`` P2WPKH address (checksum checked)."""
    if len(address) != 42 or address != address.lower():
        return False
    if not address.startswith("bc1q"):
        return False
    try:
        data = [_B32.index(c) for c in address[3:]]
    except ValueError:
        return False
    return _bech32_polymod(_hrp_expand("bc") + data) == 1


# ---------------------------------------------------------------- deriving --
class XpubDeriver:
    """Native-segwit addresses for chain 0 (external) / 1 (change) of an account xpub."""

    def __init__(self, xpub: str):
        self.account = _parse_xpub(xpub)
        self._chains: dict = {}
        self._addrs: dict = {}

    def address(self, chain: int, index: int) -> str:
        if chain not in (0, 1):
            raise ValueError("chain must be 0 (external) or 1 (change)")
        key = (chain, index)
        if key not in self._addrs:
            if chain not in self._chains:
                self._chains[chain] = _ckd_pub(*self.account, chain)
            pt, _ = _ckd_pub(*self._chains[chain], index)
            self._addrs[key] = _segwit_address("bc", 0, _hash160(_compress(pt)))
        return self._addrs[key]


# -------------------------------------------------------------- validation --
class InvalidAccount(ValueError):
    """The value is not a usable watch-only account. ``str(e)`` is safe to show."""


_PRIVATE_PREFIXES = (
    "xprv", "yprv", "zprv", "tprv", "uprv", "vprv", "Yprv", "Zprv", "Uprv", "Vprv",
)  # fmt: skip
_UNSUPPORTED_PUBLIC = {
    "ypub": "ypub (BIP49 P2SH-segwit) is not supported: use the native segwit (BIP84) xpub",
    "Ypub": "multisig keys are not supported",
    "Zpub": "multisig keys are not supported",
    "tpub": "testnet keys are not supported",
    "upub": "testnet keys are not supported",
    "vpub": "testnet keys are not supported",
}
_PRIVATE_MSG = (
    "That looks like a private key or seed. Never enter one here: "
    "use the account's public key (xpub) or an address"
)


def parse_account(value: str) -> tuple[str, str]:
    """Validate a user-supplied account value. Returns ``(kind, normalized)``.

    ``kind`` is ``"xpub"`` or ``"address"``. Raises :class:`InvalidAccount`
    with a message that never echoes the input back (it may be a secret).
    """
    v = (value or "").strip()
    if not v:
        raise InvalidAccount("Enter an xpub or a bc1q address")
    if re.search(r"\s", v):
        # A recovery phrase is words separated by spaces.
        raise InvalidAccount(_PRIVATE_MSG)
    if v.startswith(_PRIVATE_PREFIXES):
        raise InvalidAccount(_PRIVATE_MSG)
    if re.fullmatch(r"(0x)?[0-9a-fA-F]{64}", v):
        raise InvalidAccount(_PRIVATE_MSG)  # raw hex private key
    if re.fullmatch(r"[5KL][1-9A-HJ-NP-Za-km-z]{50,51}", v):
        raise InvalidAccount(_PRIVATE_MSG)  # WIF private key
    if v.lower().startswith("bc1"):
        norm = v.lower()
        if not _is_valid_p2wpkh(norm):
            raise InvalidAccount(
                "Not a valid native segwit bitcoin address (bc1q…, 42 characters)"
            )
        return "address", norm
    prefix = v[:4]
    if prefix in _UNSUPPORTED_PUBLIC:
        raise InvalidAccount(_UNSUPPORTED_PUBLIC[prefix])
    if prefix in ("xpub", "zpub"):
        try:
            XpubDeriver(v)
        except Exception:
            raise InvalidAccount("Not a valid xpub (bad checksum or key)") from None
        return "xpub", v
    raise InvalidAccount("Enter a BIP84 xpub or a bc1q address")


def fingerprint(value: str) -> str:
    """Short label for logs and API responses: first 8 and last 4 characters."""
    v = value or ""
    return f"{v[:8]}…{v[-4:]}" if len(v) > 16 else v[:4] + "…"


# ----------------------------------------------------------------- network --
# (confirmed sats, unconfirmed sats, tx count, explorer host)
FetchAddress = Callable[[str], Awaitable[tuple[int, int, int, str]]]
# addresses -> ({address: (confirmed, unconfirmed, tx count)}, explorer host)
FetchMany = Callable[
    [list[str]], Awaitable[tuple[dict[str, tuple[int, int, int]], str]]
]


async def fetch_address_stats(
    session: aiohttp.ClientSession, address: str
) -> tuple[int, int, int, str]:
    """``(confirmed, unconfirmed, tx_count, explorer)`` for one address, or raise.

    Retries 429/5xx with backoff, then falls back to the next explorer. Other
    4xx answers skip straight to the next explorer. A network error or timeout
    marks the explorer down (skipped for ``DOWN_FOR``) and moves on at once.
    """
    errors: list[str] = []
    # A rate-limiting explorer goes last for a while, so every address does
    # not pay its retries before reaching one that answers. Still tried.
    order = sorted(explorers(), key=lambda b: _is_throttled(_host(b)))
    for base in order:
        host = _host(base)
        if _is_down(host):
            errors.append(f"{host}: skipped (down)")
            continue
        throttled = _is_throttled(host)
        for attempt in range(1 if throttled else RETRIES):
            try:
                async with session.get(
                    f"{base}/address/{address}", timeout=_timeout()
                ) as resp:
                    if resp.status == 200:
                        data = await resp.json(content_type=None)
                        chain = data.get("chain_stats") or {}
                        mem = data.get("mempool_stats") or {}
                        confirmed = int(chain.get("funded_txo_sum", 0)) - int(
                            chain.get("spent_txo_sum", 0)
                        )
                        unconfirmed = int(mem.get("funded_txo_sum", 0)) - int(
                            mem.get("spent_txo_sum", 0)
                        )
                        txs = int(chain.get("tx_count", 0)) + int(
                            mem.get("tx_count", 0)
                        )
                        return confirmed, unconfirmed, txs, host
                    errors.append(f"{host}: HTTP {resp.status}")
                    if resp.status == 429 and (
                        throttled or attempt == RETRIES - 1
                    ):
                        _throttled_until[host] = time.monotonic() + THROTTLED_FOR
                    if resp.status != 429 and resp.status < 500:
                        break
            except asyncio.CancelledError:
                raise
            except (aiohttp.ClientConnectionError, asyncio.TimeoutError, OSError) as e:
                errors.append(f"{host}: {type(e).__name__}")
                _mark_down(host)
                break
            except Exception as e:  # bad JSON, unexpected payload
                errors.append(f"{host}: {type(e).__name__}")
            if not throttled:
                await asyncio.sleep(BACKOFF * (attempt + 1))
    raise RuntimeError("; ".join(errors[-4:]) or "no explorer answered")


async def fetch_multiaddr(
    session: aiohttp.ClientSession, addresses: list[str]
) -> tuple[dict[str, tuple[int, int, int]], str]:
    """Stats for many addresses in batched requests, or raise.

    blockchain.info ``multiaddr`` gives ``final_balance`` (mempool included)
    per address, so the amount is reported as confirmed and unconfirmed is 0.
    Any address missing from an answer makes the whole call fail, so the
    caller can fall back rather than count a partial balance.
    """
    host = _host(MULTIADDR_URL)
    if _is_down(host):
        raise RuntimeError(f"{host}: skipped (down)")
    out: dict[str, tuple[int, int, int]] = {}
    for start in range(0, len(addresses), MULTIADDR_CHUNK):
        chunk = addresses[start : start + MULTIADDR_CHUNK]
        last = ""
        for attempt in range(RETRIES):
            try:
                async with session.get(
                    MULTIADDR_URL,
                    params={"active": "|".join(chunk), "n": "0"},
                    timeout=_timeout(),
                ) as resp:
                    if resp.status == 200:
                        data = await resp.json(content_type=None)
                        got = {
                            str(a["address"]): (
                                int(a.get("final_balance", 0)),
                                0,
                                int(a.get("n_tx", 0)),
                            )
                            for a in (data or {}).get("addresses") or []
                        }
                        if any(a not in got for a in chunk):
                            raise RuntimeError(f"{host}: incomplete answer")
                        out.update(got)
                        break
                    last = f"{host}: HTTP {resp.status}"
                    if resp.status != 429 and resp.status < 500:
                        raise RuntimeError(last)
            except asyncio.CancelledError:
                raise
            except (aiohttp.ClientConnectionError, asyncio.TimeoutError, OSError) as e:
                _mark_down(host)
                raise RuntimeError(f"{host}: {type(e).__name__}") from None
            await asyncio.sleep(BACKOFF * (attempt + 1))
        else:
            raise RuntimeError(last or f"{host}: no answer")
    return out, host


async def fetch_btc_usd(session: aiohttp.ClientSession) -> Optional[float]:
    """BTC/USD from mempool.space, or ``None``."""
    host = _host(EXPLORERS[0])
    if _is_down(host):
        return None
    try:
        # Short: the caller gives a price 3 s in total, and a failure here must
        # land (and mark mempool.space down) before that, not be cancelled.
        async with session.get(
            f"{EXPLORERS[0]}/v1/prices",
            timeout=aiohttp.ClientTimeout(total=PRICE_TIMEOUT, connect=PRICE_TIMEOUT),
        ) as resp:
            data = await resp.json(content_type=None)
        p = float(data.get("USD") or 0)
        return p if p > 0 else None
    except asyncio.CancelledError:
        raise
    except (aiohttp.ClientConnectionError, asyncio.TimeoutError, OSError) as e:
        _mark_down(host)
        logger.info("mempool.space price failed: %s", type(e).__name__)
        return None
    except Exception as e:
        logger.info("mempool.space price failed: %s", type(e).__name__)
        return None


# -------------------------------------------------------------------- scan --
@dataclass
class ScanState:
    """Used-address cache between scans of one account (in memory)."""

    # chain -> {"info": {index: (confirmed, unconfirmed, txs)}, "highest": int}
    chains: dict = field(default_factory=dict)


@dataclass
class ScanResult:
    confirmed: int = 0
    unconfirmed: int = 0
    used: int = 0
    txs: int = 0
    sources: list[str] = field(default_factory=list)

    @property
    def total_sats(self) -> int:
        return self.confirmed + self.unconfirmed

    @property
    def total_btc(self) -> float:
        return self.total_sats / SATS

    # The interface every scanner result shares (see ``service._SCANNERS``).
    @property
    def amount(self) -> float:
        return self.total_btc

    @property
    def staked(self) -> float:
        return 0.0


async def scan_xpub(
    deriver: XpubDeriver,
    fetch: FetchAddress,
    state: Optional[ScanState] = None,
    fetch_many: Optional[FetchMany] = None,
) -> ScanResult:
    """Scan both chains with a gap limit.

    First scan walks from index 0 until ``GAP_LIMIT`` consecutive unused
    addresses; later scans (same ``state``) re-query only known-used addresses
    plus the next window. ``state`` is updated only when the scan succeeds.

    Each window goes to ``fetch_many`` in one batch when given; if that fails
    once, the rest of the scan uses ``fetch`` (one address per request).
    """
    state = state if state is not None else ScanState()
    sem = asyncio.Semaphore(CONCURRENCY)
    sources: set[str] = set()
    batched = {"on": fetch_many is not None}

    async def q(addr: str):
        async with sem:
            res = await fetch(addr)
            await asyncio.sleep(REQUEST_DELAY)
        sources.add(res[3])
        return tuple(res[:3])

    async def lookup(chain: int, idxs: list[int]) -> list[tuple[int, tuple]]:
        if not idxs:
            return []
        # Derivation is pure Python (~10 ms an address): keep it off the loop.
        addrs = await asyncio.to_thread(
            lambda: [deriver.address(chain, i) for i in idxs]
        )
        if batched["on"]:
            try:
                got, host = await fetch_many(addrs)
                sources.add(host)
                return [(i, got[a]) for i, a in zip(idxs, addrs)]
            except asyncio.CancelledError:
                raise
            except Exception as e:
                logger.info("batched lookup failed, per address: %s", e)
                batched["on"] = False
        vals = await asyncio.gather(*(q(a) for a in addrs))
        return list(zip(idxs, vals))

    new_chains: dict = {}
    for chain in (0, 1):
        old = state.chains.get(chain) or {"info": {}, "highest": -1}
        info: dict = {}
        highest = -1
        known = [i for i, v in old["info"].items() if v[2] > 0]
        for idx, v in await lookup(chain, known):
            info[idx] = v
            if v[2] > 0:
                highest = max(highest, idx)
        nxt = 0 if not old["info"] else old["highest"] + 1
        nxt = max(nxt, 0)
        while nxt <= highest + GAP_LIMIT:
            batch = [i for i in range(nxt, highest + GAP_LIMIT + 1) if i not in info]
            batch = batch[:GAP_LIMIT]
            if not batch:
                break
            for idx, v in await lookup(chain, batch):
                info[idx] = v
                if v[2] > 0:
                    highest = max(highest, idx)
            nxt = batch[-1] + 1
        new_chains[chain] = {"info": info, "highest": highest}
    state.chains = new_chains

    out = ScanResult(sources=sorted(sources))
    for chain in (0, 1):
        for c, u, t in new_chains[chain]["info"].values():
            out.confirmed += c
            out.unconfirmed += u
            if t > 0:
                out.used += 1
                out.txs += t
    return out


async def scan_address(fetch: FetchAddress, address: str) -> ScanResult:
    c, u, t, src = await fetch(address)
    return ScanResult(
        confirmed=c, unconfirmed=u, used=1 if t else 0, txs=t, sources=[src]
    )
