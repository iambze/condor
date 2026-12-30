"""Ethereum watch-only balances: one public address, native ETH on mainnet.

The address is validated and stored in its EIP-55 checksum spelling, so the
same account typed in lower case is recognised as a duplicate. A mixed-case
address with a wrong checksum is refused: that is how EIP-55 catches typos.
``hashlib`` has no Keccak-256 (its ``sha3_256`` pads differently), hence the
small pure-Python one below; an address needs a single hash.

Not counted yet: ERC-20 tokens (including stETH and other staking tokens) and
other EVM chains (Base, Arbitrum…) where the same address may hold funds.
A private RPC can be put first with ``WATCH_ONLY_ETHEREUM_RPC``.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

import aiohttp

from condor.watchonly import rpc
from condor.watchonly.btc import InvalidAccount

WEI = 10**18
DEFAULT_RPCS = (
    "https://ethereum-rpc.publicnode.com",
    "https://eth-mainnet.g.alchemy.com/public",
    "https://1rpc.io/eth",
)
ENV_RPCS = "WATCH_ONLY_ETHEREUM_RPC"

_PRIVATE_MSG = (
    "That looks like a private key or seed. Never enter one here: "
    "use the account's public address"
)

# ------------------------------------------------------------- keccak-256 --
_RC = [
    0x0000000000000001, 0x0000000000008082, 0x800000000000808A, 0x8000000080008000,
    0x000000000000808B, 0x0000000080000001, 0x8000000080008081, 0x8000000000008009,
    0x000000000000008A, 0x0000000000000088, 0x0000000080008009, 0x000000008000000A,
    0x000000008000808B, 0x800000000000008B, 0x8000000000008089, 0x8000000000008003,
    0x8000000000008002, 0x8000000000000080, 0x000000000000800A, 0x800000008000000A,
    0x8000000080008081, 0x8000000000008080, 0x0000000080000001, 0x8000000080008008,
]  # fmt: skip
_ROT = [
    [0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61],
    [28, 55, 25, 21, 56], [27, 20, 39, 8, 14],
]  # fmt: skip
_M = 2**64 - 1


def _rol(x: int, n: int) -> int:
    return ((x << n) | (x >> (64 - n))) & _M if n else x


def _keccak_f(a: list[list[int]]) -> None:
    for rc in _RC:
        c = [a[x][0] ^ a[x][1] ^ a[x][2] ^ a[x][3] ^ a[x][4] for x in range(5)]
        d = [c[(x - 1) % 5] ^ _rol(c[(x + 1) % 5], 1) for x in range(5)]
        for x in range(5):
            for y in range(5):
                a[x][y] ^= d[x]
        b = [[0] * 5 for _ in range(5)]
        for x in range(5):
            for y in range(5):
                b[y][(2 * x + 3 * y) % 5] = _rol(a[x][y], _ROT[x][y])
        for x in range(5):
            for y in range(5):
                a[x][y] = b[x][y] ^ ((~b[(x + 1) % 5][y]) & b[(x + 2) % 5][y])
        a[0][0] ^= rc


def keccak256(data: bytes) -> bytes:
    rate = 136
    msg = bytearray(data) + b"\x01"
    msg += b"\x00" * (-len(msg) % rate)
    msg[-1] |= 0x80
    a = [[0] * 5 for _ in range(5)]
    for off in range(0, len(msg), rate):
        block = msg[off : off + rate]
        for i in range(rate // 8):
            a[i % 5][i // 5] ^= int.from_bytes(block[8 * i : 8 * i + 8], "little")
        _keccak_f(a)
    out = b"".join(a[i % 5][i // 5].to_bytes(8, "little") for i in range(4))
    return out


# -------------------------------------------------------------- validation --
def to_checksum(address: str) -> str:
    """EIP-55 spelling of a ``0x`` + 40-hex address."""
    hexpart = address[2:].lower()
    digest = keccak256(hexpart.encode()).hex()
    return "0x" + "".join(
        ch.upper() if ch.isalpha() and int(digest[i], 16) >= 8 else ch
        for i, ch in enumerate(hexpart)
    )


def parse_account(value: str) -> tuple[str, str]:
    """Validate an Ethereum address. Returns ``("address", checksummed)``."""
    v = (value or "").strip()
    if not v:
        raise InvalidAccount("Enter an Ethereum address (0x…)")
    if re.search(r"\s", v):
        raise InvalidAccount(_PRIVATE_MSG)  # seed phrase
    if re.fullmatch(r"(0x)?[0-9a-fA-F]{64}", v):
        raise InvalidAccount(_PRIVATE_MSG)  # raw hex private key
    if not re.fullmatch(r"0x[0-9a-fA-F]{40}", v):
        raise InvalidAccount("Not a valid Ethereum address (0x + 40 hex characters)")
    checksummed = to_checksum(v)
    body = v[2:]
    mixed = body != body.lower() and body != body.upper()
    if mixed and v != checksummed:
        raise InvalidAccount("Address checksum does not match: check for a typo")
    return "address", checksummed


@dataclass
class EthHolding:
    wei: int = 0
    sources: list[str] = field(default_factory=list)

    @property
    def amount(self) -> float:
        return self.wei / WEI

    @property
    def staked(self) -> float:
        return 0.0

    @property
    def used(self) -> int:
        return 0


async def fetch_holding(session: aiohttp.ClientSession, address: str) -> EthHolding:
    """Native ETH balance of ``address``, or raise ``rpc.RpcError``."""
    urls = rpc.endpoints(ENV_RPCS, DEFAULT_RPCS)
    res = await rpc.call(session, urls, "eth_getBalance", [address, "latest"])
    return EthHolding(wei=int(str(res.value), 16), sources=[res.host])
