"""Host page history: minute rows, bucketing, gaps, retention, route gate."""

import time

import pytest
from starlette.testclient import TestClient

from condor import host_history as hh
from condor.web.app import create_app
from condor.web.auth import get_current_user
from condor.web.models import WebUser


def _row(cpu, **kw):
    base = {c: 1.0 for c in hh._COLS}
    base.update(cpu=cpu, cpu_max=kw.pop("cpu_max", cpu), **kw)
    return base


def test_flush_keeps_mean_and_cpu_peak():
    s = hh.Sampler()
    s._minute = [
        {c: 0.0 for c in hh._MEAN_COLS} | {"cpu": 10.0, "mem": 40.0},
        {c: 0.0 for c in hh._MEAN_COLS} | {"cpu": 90.0, "mem": 60.0},
    ]
    row = s.flush()
    assert row["cpu"] == 50.0
    assert row["cpu_max"] == 90.0
    assert row["mem"] == 50.0
    assert s.flush() is None  # the minute was consumed


def test_first_sample_is_only_a_baseline():
    s = hh.Sampler()
    assert s.sample() is None
    time.sleep(0.05)
    p = s.sample()
    assert p is not None and 0.0 <= p["cpu"] <= 100.0


def test_series_buckets_means_and_peaks(tmp_path):
    db = tmp_path / "h.sqlite3"
    conn = hh._connect(db)
    t0 = 1_800_000_000 - 1_800_000_000 % 300  # a 5-minute boundary
    for i, cpu in enumerate([10, 20, 30, 40, 50]):
        hh.write_row(conn, t0 + 60 * i, _row(cpu, cpu_max=cpu + 5))
    conn.close()
    out = hh.series("1D", now=t0 + 299, path=db)
    assert out["bucket_sec"] == 300
    assert len(out["points"]) == 1
    p = out["points"][0]
    assert p["t"] == t0
    assert p["cpu"] == 30.0
    assert p["cpu_max"] == 55.0


def test_series_shows_downtime_as_gap_and_starts_at_first_sample(tmp_path):
    db = tmp_path / "h.sqlite3"
    conn = hh._connect(db)
    t0 = 1_800_000_000 - 1_800_000_000 % 60
    hh.write_row(conn, t0, _row(10))
    hh.write_row(conn, t0 + 180, _row(20))  # minutes 1 and 2 missing
    conn.close()
    pts = hh.series("12H", now=t0 + 200, path=db)["points"]
    assert [p["t"] - t0 for p in pts] == [0, 60, 120, 180]
    assert [p["cpu"] for p in pts] == [10.0, None, None, 20.0]


def test_series_drops_the_still_open_bucket(tmp_path):
    db = tmp_path / "h.sqlite3"
    conn = hh._connect(db)
    t0 = 1_800_000_000 - 1_800_000_000 % 60
    hh.write_row(conn, t0, _row(10))
    conn.close()
    # now is inside minute t0+60, whose row is not written yet
    pts = hh.series("12H", now=t0 + 90, path=db)["points"]
    assert [p["t"] for p in pts] == [t0]


def test_series_without_db_is_empty(tmp_path):
    out = hh.series("1M", path=tmp_path / "none.sqlite3")
    assert out["points"] == [] and out["first_ts"] is None


def test_unknown_period_is_refused():
    with pytest.raises(ValueError):
        hh.series("ALL")


def test_prune_drops_rows_past_retention(tmp_path):
    conn = hh._connect(tmp_path / "h.sqlite3")
    now = 1_800_000_000
    hh.write_row(conn, now - 40 * 86400, _row(1))
    hh.write_row(conn, now - 10 * 86400, _row(2))
    assert hh.prune(conn, now) == 1
    assert conn.execute("SELECT COUNT(*) FROM samples").fetchone()[0] == 1


@pytest.fixture()
def client(monkeypatch, tmp_path):
    class _CM:
        def is_admin(self, uid):
            return uid == 7

        def get_user_role(self, uid):
            return "user"

    monkeypatch.setattr("condor.web.auth.get_config_manager", lambda: _CM())
    monkeypatch.setattr(hh, "db_path", lambda: tmp_path / "h.sqlite3")
    app = create_app()

    def as_user(uid):
        app.dependency_overrides[get_current_user] = lambda: WebUser(
            id=uid, username="u", first_name="u", role="user"
        )
        return TestClient(app)

    return as_user


def test_history_route_is_admin_only(client):
    assert client(8).get("/api/v1/host/history?period=1D").status_code == 403


def test_history_route_validates_period(client):
    c = client(7)
    assert c.get("/api/v1/host/history?period=ALL").status_code == 400
    r = c.get("/api/v1/host/history?period=1W")
    assert r.status_code == 200
    assert r.json()["bucket_sec"] == 1800


def test_connection_is_usable_from_another_thread(tmp_path):
    """The sampler opens the DB in one pool thread and writes from others."""
    import threading

    conn = hh._connect(tmp_path / "h.sqlite3")
    errors = []

    def write():
        try:
            hh.write_row(conn, 600, dict.fromkeys(hh._COLS, 1.0))
        except Exception as e:  # noqa: BLE001
            errors.append(e)

    t = threading.Thread(target=write)
    t.start()
    t.join()
    conn.close()
    assert errors == []
