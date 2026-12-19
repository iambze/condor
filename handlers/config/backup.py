"""Backup card in the /start config menu (admin only).

A Telegram view over :mod:`condor.backup`, the same engine as the web
Settings → Backup tab: status, run now, and the tail of the log. Restores are
deliberately left to the web tab, which can show the archive list and a
confirmation dialog.

Callbacks: ``config_backup`` (status), ``config_backup_run``, ``config_backup_log``.
"""

from __future__ import annotations

import logging
from datetime import datetime

from telegram import InlineKeyboardButton, InlineKeyboardMarkup, Update
from telegram.ext import ContextTypes

from condor import backup
from config_manager import get_config_manager
from utils.telegram_formatters import escape_markdown_v2

logger = logging.getLogger(__name__)


def _keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        [
            [
                InlineKeyboardButton(
                    "💾 Backup now", callback_data="config_backup_run"
                ),
                InlineKeyboardButton("📜 Log", callback_data="config_backup_log"),
            ],
            [
                InlineKeyboardButton("🔄 Refresh", callback_data="config_backup"),
                InlineKeyboardButton("« Back", callback_data="config_back"),
            ],
        ]
    )


def _code(text: str) -> str:
    """Escape text for a MarkdownV2 ``` block (only \\ and ` need it)."""
    return text.replace("\\", "\\\\").replace("`", "\\`")


def _size(n: int) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024
    return f"{n} B"


def format_status(st: dict) -> str:
    """MarkdownV2 status card."""
    e = escape_markdown_v2
    lines = ["💾 *Backup*", ""]
    last = st.get("last_result")
    if last:
        icon = "✅" if last["ok"] else "❌"
        lines.append(f"{icon} Last run: {e(last.get('at') or last['line'])}")
    else:
        lines.append("Last run: none yet")
    repo = st.get("repo", {})
    commit = repo.get("last_commit")
    if commit:
        lines.append(
            f"Last commit: `{e(commit['hash'])}` {e(commit['date'][:16].replace('T', ' '))}"
        )
    if repo.get("remote"):
        lines.append(f"Repo: {e(repo['remote'])}")
    if repo.get("unpushed"):
        lines.append(f"⚠️ {repo['unpushed']} commit\\(s\\) not pushed")
    daily = [a for a in st.get("archives", []) if a["kind"] == "daily"]
    if daily:
        lines.append(
            f"Local archives: {len(daily)}, latest {e(daily[0]['name'])} \\({e(_size(daily[0]['size']))}\\)"
        )
    lines.append(f"Schedule: {e(st['schedule']) if st.get('schedule') else 'none'}")
    if not st.get("script", {}).get("exists"):
        lines.append(f"❌ Script missing: `{e(st['script']['path'])}`")
    if st.get("running"):
        lines.append("⏳ A backup or restore is running")
    lines += ["", "_Restore from the web dashboard: Settings → Backup_"]
    return "\n".join(lines)


async def show_backup_menu(query, context: ContextTypes.DEFAULT_TYPE) -> None:
    st = await backup.status()
    await query.edit_message_text(
        format_status(st), parse_mode="MarkdownV2", reply_markup=_keyboard()
    )


async def handle_backup_callback(
    update: Update, context: ContextTypes.DEFAULT_TYPE
) -> None:
    query = update.callback_query
    user_id = query.from_user.id
    cm = get_config_manager()
    if not cm.is_admin(user_id):
        await query.answer("Admin only", show_alert=True)
        return

    data = query.data
    if data == "config_backup":
        await show_backup_menu(query, context)
    elif data == "config_backup_run":
        await query.edit_message_text(
            "⏳ Backup running\\.\\.\\.", parse_mode="MarkdownV2"
        )
        try:
            result = await backup.run_backup(f"telegram:{user_id}")
        except (FileNotFoundError, RuntimeError) as err:
            text = f"❌ {escape_markdown_v2(str(err))}"
        else:
            cm.record_audit(
                "backup_run" if result["ok"] else "backup_run_failed",
                "backup",
                "condor-config",
                user_id,
                {"code": result["code"], "via": "telegram"},
            )
            icon = (
                "✅ Backup done"
                if result["ok"]
                else f"❌ Backup failed \\(code {result['code']}\\)"
            )
            tail = "\n".join(result["output"][-8:]) or "(no output)"
            text = f"{icon}\n```\n{_code(tail)}\n```"
        await query.edit_message_text(
            text, parse_mode="MarkdownV2", reply_markup=_keyboard()
        )
    elif data == "config_backup_log":
        lines = backup.log_tail(20) or ["(empty log)"]
        body = _code("\n".join(lines)[-3500:])
        stamp = datetime.now().strftime("%H:%M")
        await query.edit_message_text(
            f"📜 *Backup log* \\(last 20 lines, {escape_markdown_v2(stamp)}\\)\n```\n{body}\n```",
            parse_mode="MarkdownV2",
            reply_markup=_keyboard(),
        )
