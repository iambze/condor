"""HIP-3 market scanner — ranks xyz-issuer perps for volume-farming market-making.

Score (fee-aware):
    ratio = impact spread (bps) / round-trip maker/maker fee (bps, real per-market fee)
    keep only markets with ratio >= min_spread_fee_ratio (default 1.5)
    score = ln(24h volume) + RATIO_WEIGHT * min(ratio, RATIO_CAP) - 0.4 * daily drift %
(RATIO_WEIGHT=1.5, RATIO_CAP=5: ratio is the dominant term; the old raw-spread term is
replaced since the ratio already includes the spread.)

100% Hyperliquid data (metaAndAssetCtxs, l2Book, userFees schedule) — no other venue.
Fees are computed from the Hyperliquid API (base schedule x HIP-3 multiplier x growth
mode) + the Hummingbot builder fee, instead of a hard-coded round-trip guess.
"""

import asyncio
import logging
import math
from datetime import datetime, timezone

import aiohttp
from pydantic import BaseModel, Field
from telegram.ext import ContextTypes

from config_manager import get_client

logger = logging.getLogger(__name__)

CATEGORY = "Market Data"

HL_URL = "https://api.hyperliquid.xyz/info"
# Public fee schedule is account-independent; any address returns the base rates.
SCHEDULE_PROBE_ADDR = "0x0000000000000000000000000000000000000001"
# US equity session (UTC, standard-time; DST shifts it by 1h earlier in summer)
US_OPEN_UTC = (14, 30)
US_CLOSE_UTC = (21, 0)
# Score: weight and cap of the spread/fee-RT ratio
RATIO_WEIGHT = 1.5
RATIO_CAP = 5.0


class Config(BaseModel):
    """Scan all markets of a HIP-3 builder issuer and return a shortlist for volume-farming MM."""

    issuer: str = Field(
        default="xyz", description="HIP-3 builder issuer slug (e.g. 'xyz')"
    )
    min_spread_bps: float = Field(
        default=3.0, description="Minimum impact spread in bps"
    )
    max_daily_drift_pct: float = Field(
        default=3.0, description="Maximum daily price drift %"
    )
    min_oi_notional: float = Field(
        default=1_000_000.0, description="Minimum open interest in USD"
    )
    min_book_depth_usd: float = Field(
        default=10_000.0,
        description="Min resting book notional within depth_within_bps, per side (liquidity filter)",
    )
    depth_within_bps: float = Field(
        default=10.0,
        description="Band (bps from mid) over which book depth is measured",
    )
    depth_check_top_k: int = Field(
        default=12,
        description="How many top-scored survivors to depth-check via l2Book (bounds API calls)",
    )
    min_spread_fee_ratio: float = Field(
        default=1.5,
        description="Exclude markets whose spread / round-trip maker fee is below this (0 = off)",
    )
    top_n: int = Field(default=5, description="Number of top markets to return")
    builder_fee_bps: float = Field(
        default=1.0,
        description="Hummingbot builder fee per order, bps (0 if builder not approved by the account)",
    )
    fee_override_bps_roundtrip: float = Field(
        default=0.0,
        description="If > 0, force this all-in maker round-trip fee (bps) instead of the API-derived one",
    )
    maker_discount: float = Field(
        default=0.0,
        description="Account-specific fee discount 0-1 (referral/staking/tier) applied to the exchange fee",
    )
    ignore_session: bool = Field(
        default=False, description="Suppress the out-of-US-session warning"
    )


def _session_warning(now: datetime):
    """Return a warning string if the US equity session is closed, else None."""
    wd = now.weekday()  # 0=Mon .. 6=Sun
    hm = (now.hour, now.minute)
    if wd >= 5:
        return "week-end"
    if hm < US_OPEN_UTC:
        return "avant l'ouverture US (14:30 UTC)"
    if hm >= US_CLOSE_UTC:
        return "après la clôture US (21:00 UTC)"
    return None


def _hip3_exchange_fee(base_bps: float, deployer_scale: float, growth: bool) -> float:
    """HIP-3 exchange fee in bps: base x2 (x scale if >1; x(1+scale) if <1), growth mode -90%."""
    mult = (1.0 + deployer_scale) if deployer_scale < 1.0 else 2.0 * deployer_scale
    fee = base_bps * mult
    return fee * 0.1 if growth else fee


async def _fetch_base_fees(session):
    """(maker_bps, taker_bps) base perp schedule from Hyperliquid userFees; defaults on failure."""
    try:
        async with session.post(
            HL_URL,
            json={"type": "userFees", "user": SCHEDULE_PROBE_ADDR},
            timeout=aiohttp.ClientTimeout(total=10),
        ) as resp:
            if resp.status == 200:
                d = await resp.json()
                fs = d.get("feeSchedule", {})
                return float(fs["add"]) * 1e4, float(fs["cross"]) * 1e4, "API"
    except Exception as e:
        logger.warning(f"userFees schedule fetch failed: {e}")
    return 1.5, 4.5, "défaut"


async def _fetch_book_depth(session, coin, ctx_mid, within_bps):
    """Return (bid_depth_usd, ask_depth_usd) resting within `within_bps` of mid. (0,0) on failure/empty."""
    try:
        async with session.post(
            HL_URL,
            json={"type": "l2Book", "coin": coin},
            timeout=aiohttp.ClientTimeout(total=10),
        ) as resp:
            if resp.status != 200:
                return 0.0, 0.0
            book = await resp.json()
        levels = book.get("levels") if isinstance(book, dict) else None
        if not levels or len(levels) != 2 or not levels[0] or not levels[1]:
            return 0.0, 0.0  # empty book = closed / illiquid
        bids, asks = levels[0], levels[1]
        best_bid = float(bids[0]["px"])
        best_ask = float(asks[0]["px"])
        mid = (best_bid + best_ask) / 2 or ctx_mid
        if mid <= 0:
            return 0.0, 0.0

        def _side(side_levels, is_bid):
            tot = 0.0
            for lvl in side_levels:
                px = float(lvl["px"])
                sz = float(lvl["sz"])
                off = (mid - px) / mid * 1e4 if is_bid else (px - mid) / mid * 1e4
                if off > within_bps:
                    break
                tot += px * sz
            return tot

        return _side(bids, True), _side(asks, False)
    except Exception as e:
        logger.warning(f"l2Book depth fetch failed for {coin}: {e}")
        return 0.0, 0.0


async def run(config: Config, context: ContextTypes.DEFAULT_TYPE) -> str:
    # Client is optional — only used for report persistence, not for the scan itself.
    client = await get_client(context._chat_id, context=context)

    issuer = config.issuer.lower()
    issuer_upper = issuer.upper()
    now = datetime.now(timezone.utc)
    session_warn = None if config.ignore_session else _session_warning(now)

    # ── 1. Fetch universe + contexts + fee schedule (Hyperliquid only) ───────
    payload = {"type": "metaAndAssetCtxs", "dex": issuer}
    try:
        async with aiohttp.ClientSession() as session:
            base_maker, base_taker, fee_src = await _fetch_base_fees(session)
            async with session.post(
                HL_URL, json=payload, timeout=aiohttp.ClientTimeout(total=10)
            ) as resp:
                if resp.status != 200:
                    return f"Hyperliquid API error: HTTP {resp.status}"
                data = await resp.json()
    except Exception as e:
        return f"Failed to fetch Hyperliquid data: {e}"

    if not isinstance(data, list) or len(data) < 2:
        return f"Unexpected API response shape: {type(data)}"

    meta, ctxs = data[0], data[1]
    universe = meta.get("universe", [])
    if not universe:
        return f"No markets found for issuer '{issuer}'"

    disc = 1.0 - max(0.0, min(config.maker_discount, 1.0))

    # ── 2. Compute per-market metrics ─────────────────────────────────────────
    markets = []
    for asset, ctx in zip(universe, ctxs):
        try:
            name = asset.get("name", "")  # e.g. "xyz:SMSN" (l2Book coin)
            pair = name.upper() + "-USD"  # e.g. "XYZ:SMSN-USD" (trading_pair)

            mid_raw = ctx.get("midPx")
            mark_raw = ctx.get("markPx")
            prev_raw = ctx.get("prevDayPx")
            impact_pxs = ctx.get("impactPxs")

            volume = float(ctx.get("dayNtlVlm", 0) or 0)
            mid = float(mid_raw) if mid_raw else 0.0
            mark = float(mark_raw) if mark_raw else 0.0
            prev = float(prev_raw) if prev_raw else 0.0

            open_market = (
                mid > 0 and isinstance(impact_pxs, list) and len(impact_pxs) == 2
            )

            spread_bps = None
            if open_market:
                try:
                    bid_impact = float(impact_pxs[0])
                    ask_impact = float(impact_pxs[1])
                    spread_bps = (ask_impact - bid_impact) / mid * 1e4
                except (ValueError, TypeError, ZeroDivisionError):
                    open_market = False

            daily_drift_pct = abs(mark / prev - 1) * 100 if prev else 999.0
            oi_notional = float(ctx.get("openInterest", 0) or 0) * mark

            # Per-market fee (HIP-3 deployer scale + growth mode), from the API
            scale = float(asset.get("deployerFeeScale", 1.0) or 1.0)
            growth = asset.get("growthMode") == "enabled"
            mk_ex = _hip3_exchange_fee(base_maker, scale, growth) * disc
            tk_ex = _hip3_exchange_fee(base_taker, scale, growth) * disc
            maker_side = mk_ex + config.builder_fee_bps
            taker_side = tk_ex + config.builder_fee_bps
            rt_maker = (
                config.fee_override_bps_roundtrip
                if config.fee_override_bps_roundtrip > 0
                else 2 * maker_side
            )

            markets.append(
                {
                    "pair": pair,
                    "coin": name,
                    "volume": volume,
                    "mid": mid,
                    "mark": mark,
                    "spread_bps": spread_bps,
                    "daily_drift_pct": daily_drift_pct,
                    "oi_notional": oi_notional,
                    "book_depth_usd": None,
                    "open_market": open_market,
                    "maxLeverage": int(asset.get("maxLeverage", 0)),
                    "funding": ctx.get("funding", "N/A"),
                    "fee_maker_side": rt_maker / 2,
                    "fee_taker_side": taker_side,
                    "fee_rt_maker": rt_maker,
                    "fee_rt_mixed": maker_side + taker_side,
                    "growth": growth,
                    "scale": scale,
                }
            )
        except Exception as e:
            logger.warning(f"Error processing market {asset.get('name', '?')}: {e}")

    total_markets = len(markets)
    for m in markets:
        m["spread_over_fee"] = (
            m["spread_bps"] / m["fee_rt_maker"]
            if m["spread_bps"] is not None and m["fee_rt_maker"] > 0
            else None
        )

    # ── 3. Pre-filters (open / spread / drift / OI) ───────────────────────────
    prelim = [
        m
        for m in markets
        if (
            m["open_market"]
            and m["spread_bps"] is not None
            and m["spread_bps"] >= config.min_spread_bps
            and m["spread_over_fee"] is not None
            and m["spread_over_fee"] >= config.min_spread_fee_ratio
            and m["daily_drift_pct"] <= config.max_daily_drift_pct
            and m["oi_notional"] >= config.min_oi_notional
        )
    ]

    # ── 4. Score and rank (before depth check) ────────────────────────────────
    for m in prelim:
        m["score"] = (
            math.log(max(m["volume"], 1))
            + RATIO_WEIGHT * min(m["spread_over_fee"], RATIO_CAP)
            - 0.4 * m["daily_drift_pct"]
        )
    prelim.sort(key=lambda m: m["score"], reverse=True)

    # ── 5. LIQUIDITY FILTER — real book depth on the top-scored candidates ────
    candidates = prelim[: config.depth_check_top_k]
    if candidates:
        try:
            async with aiohttp.ClientSession() as session:
                depths = await asyncio.gather(
                    *[
                        _fetch_book_depth(
                            session, m["coin"], m["mid"], config.depth_within_bps
                        )
                        for m in candidates
                    ]
                )
            for m, (bid_d, ask_d) in zip(candidates, depths):
                m["book_depth_usd"] = min(bid_d, ask_d)
        except Exception as e:
            logger.warning(f"Depth-check batch failed: {e}")

    survivors = [
        m
        for m in candidates
        if m["book_depth_usd"] is not None
        and m["book_depth_usd"] >= config.min_book_depth_usd
    ]
    survivors.sort(key=lambda m: m["score"], reverse=True)
    shortlist = survivors[: config.top_n]

    # ── 6. Fallback if zero survivors ─────────────────────────────────────────
    no_survivors = len(survivors) == 0
    fallback = []
    if no_survivors:
        fallback = sorted(markets, key=lambda m: m["volume"], reverse=True)[:5]

    # ── 7. Build summary ──────────────────────────────────────────────────────
    top_pick = shortlist[0]["pair"] if shortlist else "NONE"
    ref = (shortlist or fallback or markets)[0]
    fee_rt_ref = ref["fee_rt_maker"]

    lines = []
    if session_warn:
        lines.append(
            f"⚠️ HORS SÉANCE US ({session_warn}, {now:%a %H:%M} UTC): les actions sous-jacentes sont fermées, "
            f"les spreads/volumes ne sont PAS représentatifs. Relancer 14:30–21:00 UTC en semaine."
        )
        lines.append("")
    lines += [
        f"**HIP-3 Market Scanner — issuer: {issuer_upper}**",
        f"Scanned: {total_markets} markets | Pre-filter pass: {len(prelim)} | Depth-checked: {len(candidates)} | Survivors: {len(survivors)} | Top-{config.top_n} shown",
        f"Score = ln(vol) + {RATIO_WEIGHT}×min(spread/feeRT, {RATIO_CAP:g}) − 0.4×drift% ; exclu si spread/feeRT < {config.min_spread_fee_ratio}",
        f"Filters: spread >= {config.min_spread_bps}bps | spread/feeRT >= {config.min_spread_fee_ratio} | drift <= {config.max_daily_drift_pct}% | OI >= ${config.min_oi_notional:,.0f} | depth >= ${config.min_book_depth_usd:,.0f}/side within {config.depth_within_bps}bps",
        (
            f"Fees (source {fee_src}, base HL maker {base_maker:.2f}/taker {base_taker:.2f}bps; "
            f"HIP-3 x2, scale {ref['scale']}, growth {'-90%' if ref['growth'] else 'off'}; builder {config.builder_fee_bps}bps): "
            f"maker {ref['fee_maker_side']:.2f}bps/side → {fee_rt_ref:.2f}bps RT maker/maker; "
            f"taker {ref['fee_taker_side']:.2f}bps/side; RT maker+taker {ref['fee_rt_mixed']:.2f}bps"
        ),
        "",
    ]

    def _mrow(rank, m, note=""):
        spd = f"{m['spread_bps']:.2f}" if m["spread_bps"] is not None else "N/A"
        dep = (
            f"${m['book_depth_usd']:,.0f}"
            if m.get("book_depth_usd") is not None
            else "n/a"
        )
        sof = f"{m['spread_over_fee']:.2f}x" if m["spread_over_fee"] is not None else "N/A"
        flag = f" [{note}]" if note else ""
        score_str = f" | Score={m['score']:.3f}" if "score" in m else ""
        return (
            f"  {rank}. {m['pair']}: Vol=${m['volume']:,.0f} | Spread={spd}bps | Spread/FeeRT={sof}"
            f" | Drift={m['daily_drift_pct']:.2f}% | Depth={dep}/side | OI=${m['oi_notional']:,.0f}"
            f" | Lev={m['maxLeverage']}x{score_str}{flag}"
        )

    if no_survivors:
        lines.append("WARNING: NONE PASSED FILTERS — top 5 by volume (informational):")
        for rank, m in enumerate(fallback, 1):
            lines.append(_mrow(rank, m, "NO FILTER PASS"))
    else:
        lines.append(f"TOP PICK: {top_pick}")
        lines.append("")
        for rank, m in enumerate(shortlist, 1):
            lines.append(_mrow(rank, m))

    summary = "\n".join(lines)

    # ── 8. Persistent report ──────────────────────────────────────────────────
    from condor.reports import ReportBuilder

    builder = ReportBuilder(f"HIP-3 Scanner: {issuer_upper}")
    builder.source("routine", "hip3_market_scanner").tags(
        ["market-making", "hip3", issuer, "scanner"]
    )
    if session_warn:
        builder.markdown(
            f"> ⚠️ **Hors séance US** ({session_warn}, {now:%a %Y-%m-%d %H:%M} UTC) — marchés actions "
            f"sous-jacents fermés, spreads non représentatifs."
        )
    builder.kpi("Markets Scanned", str(total_markets))
    builder.kpi("Survivors", str(len(survivors)))
    builder.kpi("Top Pick", top_pick)
    builder.kpi("Fee RT maker", f"{fee_rt_ref:.2f}bps")
    builder.kpi("Fee RT maker+taker", f"{ref['fee_rt_mixed']:.2f}bps")

    display_list = shortlist if not no_survivors else fallback
    note_col = "Score" if not no_survivors else "Note"
    table_rows = []
    for rank, m in enumerate(display_list, 1):
        table_rows.append(
            {
                "Rank": rank,
                "Pair": m["pair"],
                "24h Vol ($)": f"${m['volume']:,.0f}",
                "Spread (bps)": (
                    f"{m['spread_bps']:.2f}" if m["spread_bps"] is not None else "N/A"
                ),
                "Spread/Fee RT": (
                    f"{m['spread_over_fee']:.2f}x"
                    if m["spread_over_fee"] is not None
                    else "N/A"
                ),
                "Drift %": f"{m['daily_drift_pct']:.2f}%",
                "Depth/side ($)": (
                    f"${m['book_depth_usd']:,.0f}"
                    if m.get("book_depth_usd") is not None
                    else "n/a"
                ),
                "OI ($)": f"${m['oi_notional']:,.0f}",
                "MaxLev": m["maxLeverage"],
                note_col: f"{m['score']:.3f}" if "score" in m else "NO FILTER PASS",
            }
        )

    if table_rows:
        builder.table(
            table_rows,
            [
                "Rank",
                "Pair",
                "24h Vol ($)",
                "Spread (bps)",
                "Spread/Fee RT",
                "Drift %",
                "Depth/side ($)",
                "OI ($)",
                "MaxLev",
                note_col,
            ],
        )

    builder.markdown(summary)
    builder.manual_order()
    await builder.save()

    return summary
