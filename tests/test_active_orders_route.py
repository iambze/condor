from condor.web.routes.positions import _normalize_order


def test_normalize_order_reads_api_row():
    row = _normalize_order(
        {
            "order_id": "0xabc",
            "account_name": "master_account",
            "connector_name": "hyperliquid_perpetual",
            "trading_pair": "PUMP-USD",
            "trade_type": "BUY",
            "order_type": "LIMIT",
            "amount": 8437.0,
            "price": 0.002608,
            "status": "OPEN",
            "filled_amount": 0.0,
            "created_at": "2026-12-18T15:58:53+00:00",
            "exchange_order_id": "638334135197",
        }
    )
    assert row["trading_pair"] == "PUMP-USD"
    assert row["trade_type"] == "BUY"
    assert row["price"] == 0.002608
    assert row["amount"] == 8437.0


def test_normalize_order_tolerates_missing_numbers():
    row = _normalize_order({"order_id": "x", "amount": None, "price": "bad"})
    assert row["amount"] == 0.0
    assert row["price"] == 0.0
    assert row["trade_type"] == ""
