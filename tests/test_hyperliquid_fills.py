import pytest

from condor import hyperliquid_fills as hf


def fill(**over):
    row = {
        "coin": "WLD",
        "px": "0.26",
        "sz": "100",
        "side": "A",
        "time": 1_797_000_000_000,
        "dir": "Close Long",
        "closedPnl": "1.0",
        "fee": "0.01",
        "oid": 1,
        "hash": "0xh",
        "tid": 1,
        "startPosition": "100",
    }
    row.update(over)
    return row


def test_a_close_long_becomes_one_row_with_derived_entry():
    (row,) = hf.closed_trades([fill()])
    assert row["trading_pair"] == "WLD-USD"
    assert row["side"] == "LONG"
    assert row["size"] == 100
    assert row["exit_price"] == pytest.approx(0.26)
    # +1.0 over 100 units closed at 0.26 → entered at 0.25
    assert row["entry_price"] == pytest.approx(0.25)
    assert row["net_pnl"] == pytest.approx(0.99)


def test_a_short_close_derives_entry_above_exit_on_a_win():
    (row,) = hf.closed_trades([fill(dir="Close Short", side="B", closedPnl="2", px="1.0", sz="10")])
    assert row["side"] == "SHORT"
    assert row["entry_price"] == pytest.approx(1.2)


def test_partial_fills_of_one_order_merge_with_a_vwap_exit():
    rows = hf.closed_trades(
        [
            fill(px="1.0", sz="1", closedPnl="0.1", tid=1, time=1),
            fill(px="2.0", sz="3", closedPnl="0.3", tid=2, time=2),
        ]
    )
    assert len(rows) == 1
    assert rows[0]["size"] == 4
    assert rows[0]["exit_price"] == pytest.approx(1.75)
    assert rows[0]["closed_pnl"] == pytest.approx(0.4)
    assert rows[0]["time"] == 2


def test_opens_and_spot_fills_are_not_closed_trades():
    assert hf.closed_trades([fill(dir="Open Long", closedPnl="0")]) == []
    assert hf.closed_trades([fill(coin="@107", dir="Sell")]) == []
    assert hf.closed_trades([fill(coin="PURR/USDC")]) == []


def test_a_flip_closes_only_the_old_position_and_charges_its_fee_share():
    (row,) = hf.closed_trades(
        [fill(dir="Long > Short", sz="30", startPosition="10", fee="0.3", closedPnl="0.5")]
    )
    assert row["side"] == "LONG"
    assert row["size"] == 10
    assert row["fee"] == pytest.approx(0.1)


def test_rows_come_newest_first():
    rows = hf.closed_trades([fill(oid=1, time=10), fill(oid=2, time=20, coin="PUMP")])
    assert [r["coin"] for r in rows] == ["PUMP", "WLD"]


def test_wallet_setting_round_trips_and_rejects_garbage(monkeypatch, tmp_path):
    monkeypatch.setenv("CONDOR_DATA_DIR", str(tmp_path))
    assert hf.get_wallet("local") == ""
    addr = "0x" + "ab" * 20
    hf.set_wallet("local", addr)
    assert hf.get_wallet("local") == addr
    with pytest.raises(ValueError):
        hf.set_wallet("local", "not-an-address")
    hf.set_wallet("local", "")
    assert hf.get_wallet("local") == ""
