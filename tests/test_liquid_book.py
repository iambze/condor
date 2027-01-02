"""The Liquid book overlay: only the loop's own positions, display only."""

from condor.agents.journal import _parse_snapshot_line
from condor.liquid_book import format_field, own_figures

BOOK = {
    "trades": [
        {"strategy": "dip", "status": "closed", "net": 4.5, "asset": "XRP"},
        {"strategy": "dip", "net": -2.5, "asset": "VVV"},  # legacy, no status
        {
            "strategy": "dip",
            "status": "open",
            "asset": "NEAR",
            "side": "LONG",
            "size": 100,
        },
        {
            "strategy": "dip",
            "status": "open",
            "asset": "SOL",
            "side": "SHORT",
            "size": 1,
        },
        {
            "strategy": "other",
            "status": "open",
            "asset": "BTC",
            "side": "LONG",
            "size": 1,
        },
    ]
}
SNAP = {
    "paper": True,
    "positions": [
        {
            "base": "NEAR",
            "side": "long",
            "size": 200,
            "mark_price": 2.0,
            "unrealized_pnl": -4.0,
        },
        {
            "base": "BTC",
            "side": "long",
            "size": 1,
            "mark_price": 90000,
            "unrealized_pnl": 50,
        },
        {
            "base": "xyz:DRAM",
            "side": "short",
            "size": 3,
            "mark_price": 10,
            "unrealized_pnl": 1,
        },
    ],
}


def test_only_own_positions_counted_and_capped():
    f = own_figures(BOOK, SNAP, "dip")
    assert f["open"] == 1
    assert f["exposure"] == 200.0  # 100 of the 200 NEAR, at mark 2
    assert f["unrealized"] == -2.0  # half the live unrealized
    assert f["realized"] == 2.0
    assert f["pnl"] == 0.0
    assert f["stale"] == ["SOL"]


def test_side_must_match():
    snap = {
        "positions": [{"base": "NEAR", "side": "short", "size": 100, "mark_price": 2}]
    }
    assert own_figures(BOOK, snap, "dip")["open"] == 0


def test_field_is_invisible_to_the_snapshot_parser():
    line = (
        "- 2027-01-02 10:00 | pnl=$+1.00 | volume=$0 | open=0 | exposure=$0.00 | "
        + format_field(own_figures(BOOK, SNAP, "dip"))
    )
    parsed = _parse_snapshot_line(line)
    assert parsed["pnl"] == 1.0 and parsed["open"] == 0 and parsed["exposure"] == 0.0
