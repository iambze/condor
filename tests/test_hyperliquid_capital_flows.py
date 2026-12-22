from condor.hyperliquid_fills import capital_flows

ME = "0xAbC"


def test_only_external_money_counts_and_is_signed():
    updates = [
        {"time": 2, "delta": {"type": "withdraw", "usdc": "5", "fee": "1"}},
        {"time": 1, "delta": {"type": "deposit", "usdc": "12.5"}},
        {"time": 3, "delta": {"type": "accountClassTransfer", "usdc": "9"}},
        {"time": 4, "delta": {"type": "send", "token": "USDC", "amount": "3",
                              "user": "0xabc", "destination": "0xdef", "fee": "0"}},
    ]
    assert [r["delta"] for r in capital_flows(updates, ME)] == [12.5, -6.0, -3.0]
