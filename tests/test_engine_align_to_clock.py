"""align_to_clock: ticks land on wall-clock slots instead of drifting.

Without it a loop sleeps ``frequency_sec`` after each tick ends, so the tick
duration accumulates and a 15m loop walks round the candle close.
"""

from condor.agents.config import AgentConfig


def _engine(tmp_path, monkeypatch, **config):
    from condor.agents.agent import Agent
    from condor.agents.engine import TickEngine
    from condor.agents.strategy import Strategy

    monkeypatch.setenv("CONDOR_AGENTS_ROOT", str(tmp_path / "agents"))
    monkeypatch.setenv("CONDOR_REPORTS_DIR", str(tmp_path / "reports"))
    strategy = Strategy(agent_slug="brigado", name="Grid")
    strategy.home.mkdir(parents=True, exist_ok=True)
    return TickEngine(
        agent=Agent(slug="brigado", name="Brigado"),
        strategy=strategy,
        config={"execution_mode": "loop", **config},
        chat_id=1,
        user_id=1,
    )


# 2027-01-01 12:00:00 UTC, a multiple of 900
T0 = 1798804800.0


def test_default_sleeps_full_frequency(tmp_path, monkeypatch):
    engine = _engine(tmp_path, monkeypatch, frequency_sec=900)
    assert engine._sleep_before_next_tick(900, now=T0 + 624) == 900


def test_aligned_sleeps_to_next_slot_plus_offset(tmp_path, monkeypatch):
    engine = _engine(
        tmp_path,
        monkeypatch,
        frequency_sec=900,
        align_to_clock=True,
        align_offset_sec=30,
    )
    # tick ended at 12:01:25 -> next tick 12:15:30
    assert engine._sleep_before_next_tick(900, now=T0 + 85) == 900 - 85 + 30
    # tick ended at 12:00:10, before this slot's offset -> 12:00:30
    assert engine._sleep_before_next_tick(900, now=T0 + 10) == 20


def test_aligned_overrun_skips_to_following_slot(tmp_path, monkeypatch):
    engine = _engine(tmp_path, monkeypatch, frequency_sec=900, align_to_clock=True)
    # a tick that ends exactly on a slot waits for the next one, never 0s twice
    assert engine._sleep_before_next_tick(900, now=T0) == 900
    # ran past 12:15 -> 12:30, not an immediate catch-up tick
    assert engine._sleep_before_next_tick(900, now=T0 + 905) == 895


def test_aligned_ticks_do_not_drift(tmp_path, monkeypatch):
    engine = _engine(
        tmp_path,
        monkeypatch,
        frequency_sec=900,
        align_to_clock=True,
        align_offset_sec=30,
    )
    now = T0 + 30
    for _ in range(20):
        now += 60  # each tick takes a minute
        now += engine._sleep_before_next_tick(900, now=now)
        assert (now - 30) % 900 == 0


def test_config_fields_default_off():
    cfg = AgentConfig()
    assert cfg.align_to_clock is False
    assert cfg.align_offset_sec == 0
