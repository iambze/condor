"""A restart cut off during its preflight must still be restarted next boot.

Seen live: the boot retired session 32 and built session 33 to replace it, then
the process went down while 33's preflight was talking to the API. The engine
writes its status only once ``start`` has passed the preflight, so 33 had a
folder and no status, 32 was already marked interrupted, and no later boot
found anything asking to be restarted — the loop stayed dead.
"""

import asyncio

import pytest

from condor.agents import engine as engine_module
from condor.agents.agent import AgentStore
from condor.agents.strategy import StrategyStore
from condor.runtime import loops as loops_module
from condor.runtime.loops import LoopSupervisor
from condor.runtime.registry_file import LoopState, read_status
from tests.test_restart_matches_start import (
    FakeConfigManager,
    RecordingEngine,
    _settled_session,
)


class DiskEngine(RecordingEngine):
    """A stand-in that, like TickEngine, owns a session folder from construction."""

    root = None
    start_raises: BaseException | None = None

    def __init__(self, agent, strategy, config, chat_id, user_id, **kw):
        super().__init__(agent, strategy, config, chat_id, user_id, **kw)
        self.user_id = user_id
        self.chat_id = chat_id
        self.journal = None
        self.session_dir = (
            DiskEngine.root
            / agent.slug
            / "loops"
            / strategy.slug
            / "sessions"
            / f"session_{self.session_num}"
        )
        self.session_dir.mkdir(parents=True, exist_ok=True)

    async def start(self):
        if DiskEngine.start_raises is not None:
            raise DiskEngine.start_raises
        await super().start()


@pytest.fixture
def setup(tmp_path, monkeypatch):
    monkeypatch.setenv("CONDOR_AGENTS_ROOT", str(tmp_path))
    monkeypatch.setattr(
        "config_manager.get_config_manager", lambda: FakeConfigManager()
    )
    monkeypatch.setattr(engine_module, "TickEngine", DiskEngine)
    RecordingEngine.built = []
    RecordingEngine.pinned = []
    RecordingEngine.first_tick_problem = ""
    RecordingEngine.supervisor = None
    DiskEngine.root = tmp_path
    DiskEngine.start_raises = None
    AgentStore().create(name="Brigado", description="BRL market making")
    StrategyStore().create(agent_slug="brigado", name="Scalp")
    yield tmp_path
    DiskEngine.start_raises = None


def _new_boot(monkeypatch, boot_id):
    monkeypatch.setattr(loops_module, "BOOT_ID", boot_id)
    from condor.runtime import registry_file

    monkeypatch.setattr(registry_file, "BOOT_ID", boot_id)


def test_a_restart_cut_off_in_preflight_is_restarted_by_the_next_boot(
    setup, monkeypatch
):
    root = setup
    _settled_session(root, "scalp", 1)

    # Boot A: the restart of session 1 dies inside the preflight.
    _new_boot(monkeypatch, "boot-a")
    DiskEngine.start_raises = asyncio.CancelledError()
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(LoopSupervisor().reconcile_boot(root))

    session_2 = root / "brigado" / "loops" / "scalp" / "sessions" / "session_2"
    status = read_status(session_2)
    assert status["state"] == LoopState.RUNNING
    assert status["restart_on_boot"] is True

    # Boot B: the cut-off session reads as interrupted and is restarted.
    _new_boot(monkeypatch, "boot-b")
    DiskEngine.start_raises = None
    RecordingEngine.built = []
    supervisor = LoopSupervisor()
    RecordingEngine.supervisor = supervisor
    report = asyncio.run(supervisor.reconcile_boot(root))

    assert len(RecordingEngine.built) == 1
    assert [run.strategy_slug for run in report.restarted] == ["scalp"]
    assert len(supervisor.for_strategy("brigado", "scalp")) == 1


def test_a_restart_whose_start_failed_is_not_left_running(setup, monkeypatch):
    """A failure the owner is told about must not read as live on disk."""
    root = setup
    _settled_session(root, "scalp", 1)
    _new_boot(monkeypatch, "boot-a")
    DiskEngine.start_raises = RuntimeError("API unreachable")

    report = asyncio.run(LoopSupervisor().reconcile_boot(root))

    assert report.restarted == [] and len(report.errors) == 1
    session_2 = root / "brigado" / "loops" / "scalp" / "sessions" / "session_2"
    assert read_status(session_2)["state"] == LoopState.ERROR
