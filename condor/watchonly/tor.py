"""Optional Tor routing for watch-only lookups.

Set ``WATCH_ONLY_TOR_PROXY`` (e.g. ``socks5://127.0.0.1:9050``) and every
request that carries an account address (BTC explorers, Solana/Ethereum RPCs)
goes through that SOCKS proxy, DNS included, so explorers no longer see the
server's IP. There is no clear-net fallback: if Tor is down the scan fails and
the account shows an error instead of leaking.

Each session sends a fresh random SOCKS username, which Tor's default
``IsolateSOCKSAuth`` turns into a separate circuit: two accounts (or two scans
of one account) never share an exit, so an explorer cannot link them by IP.
Price lookups carry no address and stay on clear net.
"""

from __future__ import annotations

import os
import secrets
from typing import Optional

import aiohttp

ENV = "WATCH_ONLY_TOR_PROXY"


def proxy_url() -> Optional[str]:
    return os.environ.get(ENV, "").strip() or None


def enabled() -> bool:
    return proxy_url() is not None


def session(headers: dict) -> aiohttp.ClientSession:
    """A ``ClientSession`` on its own Tor circuit, or a plain one when Tor is off."""
    url = proxy_url()
    if url is None:
        return aiohttp.ClientSession(headers=headers)
    from aiohttp_socks import ProxyConnector
    from python_socks import parse_proxy_url

    proxy_type, host, port, _user, _pw = parse_proxy_url(url)
    connector = ProxyConnector(
        proxy_type=proxy_type,
        host=host,
        port=port,
        username=secrets.token_hex(8),  # own circuit (IsolateSOCKSAuth)
        password="x",
        rdns=True,  # resolve names (and .onion) inside Tor, not locally
    )
    return aiohttp.ClientSession(headers=headers, connector=connector)
