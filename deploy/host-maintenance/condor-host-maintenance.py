#!/usr/bin/python3 -I
"""Guarded host maintenance for the machine Condor trades from.

Installed as root to /usr/local/sbin/condor-host-maintenance by install.sh and
driven by two systemd units:

* ``check``     — condor-host-maintenance.timer, every 30 min. Reboots only
  when Ubuntu asks for it (/var/run/reboot-required) AND nothing is trading:
  no running executor and no open exchange position. A hummingbot-api restart
  reaps running executors and leaves their positions without SL/TP, so if the
  API cannot be asked, the answer is "do not reboot".
* ``post-boot`` — condor-host-postboot.service, after a reboot this script made:
  waits for Condor and reports what came back (loops with restart_on_boot).

Docker is deliberately left out of unattended-upgrades (an upgrade restarts
dockerd, i.e. hummingbot-api); ``check`` only reports a new version once.

Everything it decides is written to STATE (world-readable JSON) for the
dashboard's Host page. Telegram messages are sent on events only.
"""

from __future__ import annotations

import base64
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

CONDOR_DIR = Path(os.environ.get("CONDOR_DIR", "/home/ubuntu/trading/condor"))
STATE_DIR = Path("/var/lib/condor-host")
STATE = STATE_DIR / "maintenance.json"
REBOOT_MARKER = STATE_DIR / "reboot-pending"
REBOOT_FLAG = Path("/var/run/reboot-required")
REBOOT_PKGS = Path("/var/run/reboot-required.pkgs")
APT_HISTORY = Path("/var/log/apt/history.log")
MANUAL_PACKAGES = (
    "docker-ce",
    "docker-ce-cli",
    "containerd.io",
    "docker-compose-plugin",
)
DEFER_REMIND_DAYS = 3
HISTORY_KEEP = 30
POLICY = {
    "reboot_window": "every 30 min (apt installs at 03:00 UTC)",
    "auto_sources": ["Ubuntu (security + updates)", "Tailscale"],
    "manual_sources": ["Docker"],
    "reboot_guard": "no running executor and no open position",
}


# --------------------------------------------------------------------------- io


def _env() -> dict[str, str]:
    out: dict[str, str] = {}
    try:
        for line in (CONDOR_DIR / ".env").read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return out


def load_state() -> dict:
    try:
        return json.loads(STATE.read_text())
    except (OSError, ValueError):
        return {}


def save_state(state: dict) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    os.chmod(STATE_DIR, 0o755)
    state["policy"] = POLICY
    state["updated_at"] = time.time()
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=2))
    os.chmod(tmp, 0o644)
    tmp.replace(STATE)


def notify(text: str) -> bool:
    env = _env()
    token, chat = env.get("TELEGRAM_TOKEN"), env.get("ADMIN_USER_ID")
    if not token or not chat:
        return False
    data = json.dumps({"chat_id": chat, "text": text}).encode()
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{token}/sendMessage",
        data=data,
        headers={"Content-Type": "application/json"},
    )
    try:
        urllib.request.urlopen(req, timeout=15).read()
        return True
    except Exception as e:  # noqa: BLE001 — a failed ping must not stop the check
        print(f"telegram notify failed: {type(e).__name__}", file=sys.stderr)
        return False


# ------------------------------------------------------------------ trading API


def _api_auth() -> tuple[str, str]:
    import yaml  # system python3-yaml

    cfg = yaml.safe_load((CONDOR_DIR / "config.yml").read_text())
    server = cfg["servers"]["local"]
    base = f"http://{server['host']}:{server['port']}"
    token = base64.b64encode(f"{server['username']}:{server['password']}".encode())
    return base, "Basic " + token.decode()


def _api(method: str, path: str, body: dict | None = None) -> dict:
    base, auth = _api_auth()
    req = urllib.request.Request(
        base + path,
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Authorization": auth, "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read())


def trading_activity() -> dict:
    """Running executors and open positions. Raises if the API can't be asked."""
    summary = _api("GET", "/executors/summary")
    positions = _api("POST", "/trading/positions", {}).get("data", [])
    return {
        "active_executors": int(summary.get("total_active", 0) or 0),
        "open_positions": [
            f"{p.get('trading_pair')} {p.get('side')}"
            for p in positions
            if float(p.get("amount") or 0)
        ],
    }


# ------------------------------------------------------------------------- apt


def reboot_packages() -> list[str]:
    try:
        return sorted(set(REBOOT_PKGS.read_text().split()))
    except OSError:
        return []


def manual_updates() -> list[dict]:
    """Docker packages with a newer candidate (apt lists are refreshed daily)."""
    out = subprocess.run(
        ["apt-cache", "policy", *MANUAL_PACKAGES], capture_output=True, text=True
    ).stdout
    found, pkg, inst = [], None, None
    for line in out.splitlines():
        if line and not line.startswith(" "):
            pkg, inst = line.rstrip(":"), None
        elif "Installed:" in line:
            inst = line.split(":", 1)[1].strip()
        elif "Candidate:" in line and pkg:
            cand = line.split(":", 1)[1].strip()
            if inst and inst != "(none)" and cand not in ("(none)", inst):
                found.append({"package": pkg, "installed": inst, "candidate": cand})
    return found


def recent_upgrades(limit: int = 8) -> list[dict]:
    """The last apt runs from history.log, newest first, unattended or not."""
    try:
        text = APT_HISTORY.read_text(errors="replace")
    except OSError:
        return []
    runs = []
    for block in text.split("\n\n"):
        start = re.search(r"^Start-Date: (.+)$", block, re.M)
        if not start:
            continue
        cmd = re.search(r"^Commandline: (.+)$", block, re.M)
        pkgs: set[str] = set()
        for key in ("Upgrade", "Install"):
            m = re.search(rf"^{key}: (.+)$", block, re.M)
            if m:
                for item in re.split(r"\),\s*", m.group(1)):
                    name = item.strip().split(" ")[0].split(":")[0]
                    if name:
                        pkgs.add(name)
        if not pkgs:
            continue
        source = "auto" if cmd and "unattended-upgrade" in cmd.group(1) else "manual"
        date = " ".join(start.group(1).split())[:16]  # "YYYY-MM-DD HH:MM"
        # unattended-upgrade splits one run into several apt calls seconds apart.
        if runs and runs[-1]["source"] == source and runs[-1]["date"] == date:
            runs[-1]["packages"] = sorted(set(runs[-1]["packages"]) | pkgs)
        else:
            runs.append({"date": date, "source": source, "packages": sorted(pkgs)})
    for r in runs:
        r["count"] = len(r["packages"])
        r["packages"] = r["packages"][:40]
    return list(reversed(runs))[:limit]


# ----------------------------------------------------------------------- check


def _record(state: dict, decision: str, reason: str, **extra) -> dict:
    entry = {"ts": time.time(), "decision": decision, "reason": reason, **extra}
    prev = state.get("history", [])
    state["last_check"] = entry
    # The timer fires every 30 min: only log a decision when it changes, so the
    # history keeps meaningful events instead of 48 identical lines a day.
    if prev and prev[0].get("decision") == decision and prev[0].get("reason") == reason:
        return entry
    state["history"] = ([entry] + prev)[:HISTORY_KEEP]
    return entry


def check(dry_run: bool = False) -> int:
    state = load_state()
    state["recent_upgrades"] = recent_upgrades()

    docker = manual_updates()
    state["manual_updates"] = docker
    seen = state.get("manual_updates_notified", [])
    new = [d for d in docker if f"{d['package']}={d['candidate']}" not in seen]
    if new and not dry_run:
        lines = "\n".join(
            f"• {d['package']} {d['installed']} → {d['candidate']}" for d in new
        )
        notify(
            "🐳 Mise à jour Docker disponible (non installée automatiquement) :\n"
            f"{lines}\nÀ faire à la main quand aucun trade n'est ouvert."
        )
        state["manual_updates_notified"] = [
            f"{d['package']}={d['candidate']}" for d in docker
        ]

    pkgs = reboot_packages()
    if not REBOOT_FLAG.exists():
        state["deferred_since"] = None
        _record(state, "not_needed", "no reboot required")
        save_state(state)
        print("no reboot required")
        return 0

    try:
        activity = trading_activity()
    except Exception as e:  # noqa: BLE001
        reason = f"trading API unreachable ({type(e).__name__}) — not rebooting blind"
        entry = _record(state, "deferred", reason, packages=pkgs)
        _defer_notice(state, entry, dry_run)
        save_state(state)
        print(reason)
        return 0

    busy = activity["active_executors"] or activity["open_positions"]
    if busy:
        parts = []
        if activity["active_executors"]:
            parts.append(f"{activity['active_executors']} executor(s) running")
        if activity["open_positions"]:
            parts.append("open: " + ", ".join(activity["open_positions"]))
        entry = _record(state, "deferred", "; ".join(parts), packages=pkgs, **activity)
        _defer_notice(state, entry, dry_run)
        save_state(state)
        print("deferred:", entry["reason"])
        return 0

    if dry_run:
        _record(
            state, "would_reboot", "dry run — idle and reboot required", packages=pkgs
        )
        save_state(state)
        print("dry run: would reboot now")
        return 0

    _record(state, "rebooted", "idle and reboot required", packages=pkgs, **activity)
    state["deferred_since"] = None
    state["last_reboot"] = {"ts": time.time(), "packages": pkgs}
    save_state(state)
    REBOOT_MARKER.write_text(
        json.dumps({"ts": time.time(), "loops": running_restartable_loops()})
    )
    notify(
        "🔄 Redémarrage de l'hôte pour finir les mises à jour"
        + (f" ({', '.join(pkgs[:6])})" if pkgs else "")
        + ".\nAucun executor ni position ouverte. Retour prévu dans ~2 min."
    )
    subprocess.run(["systemctl", "reboot"], check=False)
    return 0


def _defer_notice(state: dict, entry: dict, dry_run: bool) -> None:
    now = time.time()
    first = not state.get("deferred_since")
    if first:
        state["deferred_since"] = now
    last = state.get("defer_notified_at") or 0
    if dry_run or not (first or now - last >= DEFER_REMIND_DAYS * 86400):
        return
    days = int((now - state["deferred_since"]) // 86400)
    since = f" (reporté depuis {days} j)" if days else ""
    notify(
        f"⏸ Redémarrage de l'hôte reporté{since} : {entry['reason']}.\n"
        "Nouvel essai toutes les 30 min, dès que plus rien n'est ouvert. Pour le faire à la main : "
        "`sudo systemctl reboot` quand rien n'est ouvert."
    )
    state["defer_notified_at"] = now


# ------------------------------------------------------------------- post-boot


def _condor_up() -> bool:
    r = subprocess.run(["pgrep", "-f", "python main.py"], capture_output=True)
    return r.returncode == 0


def _newest_sessions() -> dict[str, dict]:
    """agent/loop -> status.json of its newest session."""
    newest: dict[str, dict] = {}
    for f in (CONDOR_DIR / ".condor/agents").glob("*/loops/*/sessions/*/status.json"):
        try:
            st = json.loads(f.read_text())
        except (OSError, ValueError):
            continue
        key = f"{f.parts[-6]}/{f.parts[-4]}"
        if int(st.get("session_num", 0) or 0) >= int(
            newest.get(key, {}).get("session_num", -1)
        ):
            newest[key] = st
    return newest


def running_restartable_loops() -> list[str]:
    """Loops live now that opted into restart_on_boot — what must come back."""
    return sorted(
        k
        for k, st in _newest_sessions().items()
        if st.get("restart_on_boot") and st.get("state") in ("running", "paused")
    )


def _loops_this_boot(
    expected: list[str], boot_ts: float
) -> tuple[list[str], list[str]]:
    """Of the loops live before the reboot, which are running again."""
    newest = _newest_sessions()
    back, missing = [], []
    for key in expected:
        st = newest.get(key, {})
        fresh = float(st.get("updated_at") or 0) > boot_ts
        (
            back if fresh and st.get("state") in ("running", "paused") else missing
        ).append(key)
    return back, missing


def post_boot(wait: int = 600) -> int:
    if not REBOOT_MARKER.exists():
        return 0
    try:
        expected = json.loads(REBOOT_MARKER.read_text()).get("loops", [])
    except (OSError, ValueError, AttributeError):
        expected = []
    boot_ts = time.time() - float(Path("/proc/uptime").read_text().split()[0])
    deadline = time.time() + wait
    back, missing = [], []
    while time.time() < deadline:
        if _condor_up():
            back, missing = _loops_this_boot(expected, boot_ts)
            if not missing:
                break
        time.sleep(20)
    up = _condor_up()
    state = load_state()
    state["last_post_boot"] = {
        "ts": time.time(),
        "condor_up": up,
        "loops_back": back,
        "loops_missing": missing,
    }
    save_state(state)
    REBOOT_MARKER.unlink(missing_ok=True)
    lines = [
        "✅ Hôte redémarré." if up else "⚠️ Hôte redémarré mais Condor ne tourne pas."
    ]
    if back:
        lines.append("Boucles relancées : " + ", ".join(back))
    if missing:
        lines.append("⚠️ Boucles NON relancées : " + ", ".join(missing))
    notify("\n".join(lines))
    return 0


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "check"
    if cmd == "check":
        sys.exit(check(dry_run="--dry-run" in sys.argv))
    if cmd == "post-boot":
        sys.exit(post_boot())
    print(
        "usage: condor-host-maintenance [check [--dry-run] | post-boot]",
        file=sys.stderr,
    )
    sys.exit(2)
