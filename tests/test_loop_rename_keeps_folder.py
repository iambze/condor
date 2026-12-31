"""Renaming a loop keeps it in its folder.

A loop's slug used to be re-derived from its name on every read, so
``manage_loops(update, name=...)`` wrote ``loop.md`` into a new, empty folder
named after the new name and answered ``updated`` with a new ``loop_id``. The
old folder kept the sessions, ``config.yml``, learnings and the running
instance; the listing then showed two loops, and the new one would start on
defaults with no history. Editing ``name:`` in ``loop.md`` from the dashboard
broke the other way: the folder kept the old name, so ``strategy.home`` pointed
at a folder that did not exist.

The slug is now the folder a loop was loaded from; the name is only displayed.
"""

import pytest
import yaml
from fastapi import FastAPI
from starlette.testclient import TestClient

from condor.agents.agent import AgentStore
from condor.agents.strategy import StrategyStore
from condor.web.auth import get_current_user
from condor.web.models import WebUser
from condor.web.routes import agents as routes
from mcp_servers.condor.tools import trading_agent as ta

USER = WebUser(id=555, username="u", first_name="U", role="user")


@pytest.fixture
def loop(tmp_path, monkeypatch):
    monkeypatch.setenv("CONDOR_AGENTS_ROOT", str(tmp_path))
    AgentStore().create(name="Scout", description="d", instructions="i")
    loop = StrategyStore().create(
        agent_slug="scout", name="Default", instructions="tick"
    )
    (loop.home / "config.yml").write_text(yaml.safe_dump({"frequency_sec": 900}))
    (loop.home / "sessions" / "session_1").mkdir(parents=True)
    return loop


def _loops_dir(loop):
    return loop.home.parent


def test_an_mcp_rename_keeps_the_loop_id_and_folder(loop):
    result = ta.manage_loops("update", loop_id=loop.key, name="Dip in trend")

    assert result["updated"]
    assert result["loop_id"] == "scout.default"
    assert result["name"] == "Dip in trend"
    assert sorted(p.name for p in _loops_dir(loop).iterdir()) == ["default"]

    stored = StrategyStore().get_by_key("scout.default")
    assert stored.name == "Dip in trend"
    assert stored.instructions.strip() == "tick"
    assert (stored.home / "config.yml").exists()
    assert (stored.home / "sessions" / "session_1").is_dir()
    assert [s.key for s in StrategyStore().list("scout")] == ["scout.default"]


def test_a_rename_with_config_writes_the_config_beside_the_sessions(loop):
    from condor.agents.config import load_full_config

    ta.manage_loops(
        "update", loop_id=loop.key, name="Renamed", config={"frequency_sec": 60}
    )

    stored = StrategyStore().get_by_key("scout.default")
    assert load_full_config(stored.home, stored.default_config)["frequency_sec"] == 60
    assert sorted(p.name for p in _loops_dir(loop).iterdir()) == ["default"]


def test_a_dashboard_edit_of_the_name_keeps_the_home(loop):
    app = FastAPI()
    app.include_router(routes.router)
    app.dependency_overrides[get_current_user] = lambda: USER
    content = (
        (loop.home / "loop.md")
        .read_text()
        .replace("name: Default", "name: Dip in trend")
    )

    res = TestClient(app).put(
        "/agents/scout/strategies/default", json={"content": content}
    )

    assert res.status_code == 200
    stored = StrategyStore().get_by_key("scout.default")
    assert stored.name == "Dip in trend"
    assert stored.key == "scout.default"
    assert stored.home == loop.home
    assert (stored.home / "config.yml").exists()


def test_a_new_loop_still_takes_its_slug_from_its_name(loop):
    created = StrategyStore().create(agent_slug="scout", name="Mean Revert")

    assert created.key == "scout.mean_revert"
    assert StrategyStore().get_by_key("scout.mean_revert").name == "Mean Revert"
