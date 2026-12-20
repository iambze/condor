"""Bell entries link to the thing they announce, not to a list."""

from condor.notifications import agent_link, delegation_link, routine_link


def test_agent_link_session_run():
    assert (
        agent_link("hyperliquid_scanner", "hyperliquid_scanner.scan_and_trade_22")
        == "/agents/hyperliquid_scanner?strategy=scan_and_trade&run=s%3A22"
    )


def test_agent_link_experiment_run():
    assert agent_link("a", "a.grid_e3") == "/agents/a?strategy=grid&run=e%3A3"


def test_agent_link_falls_back_to_agent_page():
    assert agent_link("brigado", "") == "/agents/brigado"
    assert agent_link("brigado", "not-an-id") == "/agents/brigado"
    assert agent_link("", "") is None


def test_delegation_link():
    assert delegation_link("x", "x-delegate-1") == "/agents/x?run=d%3Ax-delegate-1"
    assert delegation_link("x") == "/agents/x"


def test_routine_link_agent_local():
    assert routine_link(
        "hyperliquid_scanner/shadow_tracker", instance_id="abc", report_id="6111b2"
    ) == (
        "/routines?agent=hyperliquid_scanner&routine=shadow_tracker"
        "&report=6111b2&run=abc"
    )


def test_routine_link_global_and_empty():
    assert routine_link("logs_summary", instance_id="i1") == (
        "/routines?routine=logs_summary&run=i1"
    )
    assert routine_link(None) == "/routines?tab=reports"


def _req(**kw):
    from condor.web.routes.agents import NotifyRequest

    return NotifyRequest(text="hi", **kw)


def test_notify_target_loop_tick_links_to_its_run():
    from condor.web.routes.agents import _notify_target

    title, link = _notify_target(
        _req(
            agent_slug="hyperliquid_scanner",
            caller_id="hyperliquid_scanner.scan_and_trade_22",
        ),
        "",
    )
    assert link == "/agents/hyperliquid_scanner?strategy=scan_and_trade&run=s%3A22"
    assert title == "hyperliquid_scanner · scan_and_trade (session 22)"


def test_notify_target_chat_links_to_conversation():
    from condor.web.routes.agents import _notify_target

    assert _notify_target(_req(agent_slug="condor"), "3a87ef858e61") == (
        "condor",
        "/?conversation=3a87ef858e61",
    )


def test_notify_target_worker_links_to_agent_and_condor_to_nothing():
    from condor.web.routes.agents import _notify_target

    assert _notify_target(_req(agent_slug="scout"), "") == ("scout", "/agents/scout")
    assert _notify_target(_req(agent_slug="condor"), "") == (None, None)
    assert _notify_target(_req(), "") == (None, None)
