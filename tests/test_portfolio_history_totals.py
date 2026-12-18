"""Portfolio history totals: unified-account dedupe and bounded forward-fill.

Two ways the history used to disagree with the headline total:

- a Hyperliquid unified account reports the same USDC under ``hyperliquid``
  and ``hyperliquid_perpetual``; the headline dropped the duplicate, the history
  counted it twice, so the period change was doubled;
- a connector missing from a snapshot was carried forward at its last value
  with no limit, so a deleted (testnet) account stayed in every later point.
"""

import asyncio

import pytest

from condor.web.models import WebUser
from condor.web.routes.portfolio import (
    _forward_fill_max_gap,
    get_portfolio_history,
)

_USER = WebUser(id=1, role="admin")
HOUR = 3600


class _FakeSDS:
    def __init__(self, history):
        self.history = history

    async def get_or_fetch(self, *a, **kw):
        return self.history


@pytest.fixture
def serve(monkeypatch):
    def _serve(history, range_="1W", breakdown=False):
        monkeypatch.setattr(
            "condor.web.routes.portfolio.get_server_data_service",
            lambda: _FakeSDS(history),
        )
        return asyncio.run(
            get_portfolio_history(
                name="srv", range=range_, breakdown=breakdown, user=_USER
            )
        )

    return _serve


T0 = 1_797_000_000  # a real epoch: the route skips a zero timestamp


def _snap(ts, state):
    return {"timestamp": T0 + ts, "state": state}


def _hl_unified(usdc):
    return {
        "hyperliquid": [{"token": "USDC", "value": usdc}],
        "hyperliquid_perpetual": [{"token": "USD", "value": usdc}],
    }


def test_unified_hyperliquid_account_is_counted_once(serve):
    resp = serve(
        [
            _snap(1 * HOUR, {"master": _hl_unified(6.8)}),
            _snap(2 * HOUR, {"master": _hl_unified(28.52)}),
        ]
    )
    assert [p.total_usd for p in resp.points] == [6.8, 28.52]


def test_unified_dedupe_also_applies_to_the_token_breakdown(serve):
    resp = serve([_snap(HOUR, {"master": _hl_unified(28.52)})], breakdown=True)
    assert sum(resp.points[0].tokens.values()) == pytest.approx(28.52)


def test_standard_hyperliquid_account_keeps_both_balances(serve):
    state = {
        "master": {
            "hyperliquid": [{"token": "USDC", "value": 10.0}],
            "hyperliquid_perpetual": [{"token": "USD", "value": 30.0}],
        }
    }
    resp = serve([_snap(HOUR, state)])
    assert resp.points[0].total_usd == 40.0


def test_a_briefly_missing_connector_is_still_carried_forward(serve):
    # 1W samples hourly: a connector missing for one point keeps its value.
    resp = serve(
        [
            _snap(
                1 * HOUR,
                {
                    "m": {
                        "a": [{"token": "X", "value": 100.0}],
                        "b": [{"token": "Y", "value": 5.0}],
                    }
                },
            ),
            _snap(2 * HOUR, {"m": {"b": [{"token": "Y", "value": 5.0}]}}),
            _snap(
                3 * HOUR,
                {
                    "m": {
                        "a": [{"token": "X", "value": 100.0}],
                        "b": [{"token": "Y", "value": 5.0}],
                    }
                },
            ),
        ]
    )
    assert [p.total_usd for p in resp.points] == [105.0, 105.0, 105.0]


def test_a_removed_connector_ages_out_of_the_history(serve):
    # 1W: interval 1h -> carried for at most 3h after its last real report.
    removed = {
        "m": {
            "testnet": [{"token": "USDT", "value": 10_000.0}],
            "real": [{"token": "USDC", "value": 20.0}],
        }
    }
    real_only = {"m": {"real": [{"token": "USDC", "value": 20.0}]}}
    history = [_snap(0, removed)] + [_snap(h * HOUR, real_only) for h in range(1, 8)]

    totals = [p.total_usd for p in serve(history).points]

    assert totals[:4] == [10_020.0] * 4  # 0h..3h: within the gap
    assert totals[4:] == [20.0] * 4  # 4h..7h: dropped
    # The change over the window is the real account's, not a phantom.
    assert totals[-1] == 20.0


def test_a_removed_token_ages_out_of_the_breakdown(serve):
    history = [
        _snap(
            0,
            {
                "m": {
                    "t": [{"token": "BTC", "value": 50.0}],
                    "r": [{"token": "USDC", "value": 20.0}],
                }
            },
        ),
    ] + [
        _snap(h * HOUR, {"m": {"r": [{"token": "USDC", "value": 20.0}]}})
        for h in range(1, 6)
    ]

    resp = serve(history, breakdown=True)

    assert "BTC" in resp.points[3].tokens
    assert "BTC" not in resp.points[5].tokens


@pytest.mark.parametrize(
    "interval,expected",
    [("5m", HOUR), ("1h", 3 * HOUR), ("4h", 12 * HOUR), ("1d", 3 * 86400), ("?", HOUR)],
)
def test_forward_fill_gap_scales_with_the_interval(interval, expected):
    assert _forward_fill_max_gap(interval) == expected
