"""Solana watch-only balances: one public address, liquid SOL plus native stake.

Ledger Live stakes SOL by creating stake accounts whose *withdrawer* authority
is the wallet address. Those lamports are not in the address balance, so the
scan also lists stake accounts filtered on the withdrawer field (byte offset
44 of a stake account: 4-byte state tag, 8-byte rent reserve, 32-byte staker,
then the withdrawer). A stake account's lamports are its delegated stake plus
the rewards earned so far and the rent reserve: all of it comes back to the
wallet on withdrawal, so it is all counted.

Not counted yet: SPL tokens (USDC and the like) and liquid-staking tokens.

The stake lookup (``getProgramAccounts``) is an indexed query that several
free RPCs refuse; ``api.mainnet-beta.solana.com`` answers it. A private RPC
can be put first with ``WATCH_ONLY_SOLANA_RPC`` (comma-separated URLs).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

import aiohttp

from condor.watchonly import rpc
from condor.watchonly.btc import _B58, InvalidAccount

LAMPORTS = 1_000_000_000
STAKE_PROGRAM = "Stake11111111111111111111111111111111111111"
WITHDRAWER_OFFSET = 44
# Balance reads work on both; the stake lookup only on the first.
DEFAULT_RPCS = (
    "https://api.mainnet-beta.solana.com",
    "https://solana-rpc.publicnode.com",
)
ENV_RPCS = "WATCH_ONLY_SOLANA_RPC"

_PRIVATE_MSG = (
    "That looks like a private key or seed. Never enter one here: "
    "use the account's public address"
)


def _b58decode(s: str) -> bytes:
    n = 0
    for ch in s:
        n = n * 58 + _B58.index(ch)
    raw = n.to_bytes((n.bit_length() + 7) // 8, "big") if n else b""
    pad = len(s) - len(s.lstrip("1"))
    return b"\x00" * pad + raw


def parse_account(value: str) -> tuple[str, str]:
    """Validate a Solana address. Returns ``("address", address)``."""
    v = (value or "").strip()
    if not v:
        raise InvalidAccount("Enter a Solana address")
    if re.search(r"\s", v) or v.startswith("["):
        raise InvalidAccount(_PRIVATE_MSG)  # seed phrase / JSON keypair
    if not re.fullmatch(r"[1-9A-HJ-NP-Za-km-z]+", v):
        raise InvalidAccount("Not a valid Solana address (base58)")
    size = len(_b58decode(v))
    if size == 64:
        raise InvalidAccount(_PRIVATE_MSG)  # base58 keypair (secret + public)
    if size != 32:
        raise InvalidAccount("Not a valid Solana address (32-byte public key)")
    return "address", v


@dataclass
class SolHolding:
    liquid_lamports: int = 0
    staked_lamports: int = 0
    stake_accounts: int = 0
    sources: list[str] = field(default_factory=list)

    @property
    def amount(self) -> float:
        return (self.liquid_lamports + self.staked_lamports) / LAMPORTS

    @property
    def staked(self) -> float:
        return self.staked_lamports / LAMPORTS

    @property
    def used(self) -> int:
        return 0


async def fetch_holding(session: aiohttp.ClientSession, address: str) -> SolHolding:
    """Liquid and staked lamports for ``address``, or raise ``rpc.RpcError``."""
    urls = rpc.endpoints(ENV_RPCS, DEFAULT_RPCS)
    bal = await rpc.call(
        session, urls, "getBalance", [address, {"commitment": "confirmed"}]
    )
    stakes = await rpc.call(
        session,
        urls,
        "getProgramAccounts",
        [
            STAKE_PROGRAM,
            {
                "commitment": "confirmed",
                "encoding": "base64",
                "dataSlice": {"offset": 0, "length": 0},
                "filters": [
                    {"memcmp": {"offset": WITHDRAWER_OFFSET, "bytes": address}}
                ],
            },
        ],
    )
    accounts = stakes.value or []
    return SolHolding(
        liquid_lamports=int((bal.value or {}).get("value", 0)),
        staked_lamports=sum(int(a["account"]["lamports"]) for a in accounts),
        stake_accounts=len(accounts),
        sources=sorted({bal.host, stakes.host}),
    )
