from utils.config import resolve_web_url_and_port


def test_explicit_port_wins_over_https_url():
    # tailscale serve owns 443 and proxies to 8088: Condor must bind 8088.
    assert resolve_web_url_and_port("https://vps.ts.net/", "8088") == (
        "https://vps.ts.net",
        8088,
    )


def test_port_derived_from_url_without_web_port():
    assert resolve_web_url_and_port("http://1.2.3.4:8088", "") == (
        "http://1.2.3.4:8088",
        8088,
    )
    assert resolve_web_url_and_port("https://host", "")[1] == 443
    assert resolve_web_url_and_port("http://host", "")[1] == 80


def test_defaults_without_url():
    assert resolve_web_url_and_port("", "") == ("http://localhost:8088", 8088)
    assert resolve_web_url_and_port("", "9000") == ("http://localhost:9000", 9000)
