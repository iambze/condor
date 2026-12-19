"""Multi-timeframe market regime analyzer for MM decision-making (Hyperliquid)."""

import asyncio
import logging
import math
import time

import aiohttp
import pandas as pd
import pandas_ta as ta
from pydantic import BaseModel, Field
from telegram.ext import ContextTypes

from condor.reports.footprint import build_estimated_footprint_figure, candle_timestamps
from config_manager import get_client

logger = logging.getLogger(__name__)

CATEGORY = "Analysis"

HL_URL = "https://api.hyperliquid.xyz/info"
HL_CONNECTORS = ("hyperliquid_perpetual", "hyperliquid")
INTERVAL_MS = {"1m": 60_000, "5m": 300_000, "15m": 900_000, "4h": 14_400_000}


class Config(BaseModel):
    """Analyze market regime across multiple timeframes for a Hyperliquid pair."""

    trading_pair: str = Field(
        default="JTO-USD", description="Trading pair, Hyperliquid format (e.g. JTO-USD)"
    )
    connector_name: str = Field(
        default="hyperliquid_perpetual",
        description="Connector. Hyperliquid data is read from the public HL API",
    )
    change_window: int = Field(
        default=14,
        description="Candles used for Change% — same window as RSI/ADX/ATR (14)",
    )


# ── Hyperliquid data (public API) ────────────────────────────────────────────


def _hl_coin(pair: str) -> str:
    return pair.split("-")[0]


async def _hl_post(session: aiohttp.ClientSession, payload: dict):
    async with session.post(
        HL_URL, json=payload, timeout=aiohttp.ClientTimeout(total=15)
    ) as resp:
        resp.raise_for_status()
        return await resp.json()


async def _hl_candles(session, coin: str, interval: str, n: int) -> list:
    """Last n *closed* candles, oldest first."""
    now = int(time.time() * 1000)
    step = INTERVAL_MS[interval]
    rows = await _hl_post(
        session,
        {
            "type": "candleSnapshot",
            "req": {
                "coin": coin,
                "interval": interval,
                "startTime": now - (n + 2) * step,
                "endTime": now,
            },
        },
    )
    out = [
        {
            "timestamp": int(r["t"]),
            "open": float(r["o"]),
            "high": float(r["h"]),
            "low": float(r["l"]),
            "close": float(r["c"]),
            "volume": float(r["v"]),
        }
        for r in rows or []
        # drop the still-forming candle (its close time is in the future)
        if int(r["T"]) < now
    ]
    out.sort(key=lambda c: c["timestamp"])
    return out[-n:]


async def _hl_book(session, coin: str) -> dict:
    data = await _hl_post(session, {"type": "l2Book", "coin": coin})
    levels = (data or {}).get("levels") or [[], []]
    conv = lambda side: [[float(l["px"]), float(l["sz"])] for l in side]
    return {"bids": conv(levels[0]), "asks": conv(levels[1])}


async def _hl_funding(session, coin: str) -> dict:
    """Hourly funding rate + context from metaAndAssetCtxs."""
    meta, ctxs = await _hl_post(session, {"type": "metaAndAssetCtxs"})
    for asset, ctx in zip(meta["universe"], ctxs):
        if asset["name"] == coin:
            return {
                "funding_1h": float(ctx["funding"]),
                "mark": float(ctx["markPx"]),
                "oi": float(ctx["openInterest"]),
                "premium": float(ctx.get("premium") or 0),
            }
    return {}


def _norm_candles(c) -> list:
    rows = c if isinstance(c, list) else (c or {}).get("data", (c or {}).get("candles", []))
    rows = list(rows or [])
    rows.sort(key=lambda r: float(r.get("timestamp", r.get("time", 0)) or 0))
    return rows


# ── Technical indicator helpers ──────────────────────────────────────────────


def _calc_sma(values: list, period: int) -> float:
    if len(values) < period:
        return sum(values) / len(values) if values else 0.0
    return sum(values[-period:]) / period


def _calc_ema_series(values: list, period: int) -> list:
    if not values:
        return []
    multiplier = 2 / (period + 1)
    seed = (
        sum(values[:period]) / period
        if len(values) >= period
        else sum(values) / len(values)
    )
    result = [None] * (period - 1)
    result.append(seed)
    ema = seed
    for val in values[period:]:
        ema = (val - ema) * multiplier + ema
        result.append(ema)
    return result


def _calc_sma_series(values: list, period: int) -> list:
    result = []
    for i in range(len(values)):
        if i < period - 1:
            result.append(None)
        else:
            result.append(sum(values[i - period + 1 : i + 1]) / period)
    return result


def _last(series, default: float) -> float:
    if series is None or len(series) == 0:
        return default
    v = series.iloc[-1]
    return default if pd.isna(v) else float(v)


def _calc_bbw(closes: list, period: int = 20) -> float:
    """Bollinger band width in % of SMA: (upper-lower)/SMA with 2 std = 4*std/SMA."""
    if len(closes) < period:
        return 0.0
    window = closes[-period:]
    sma = sum(window) / period
    if sma == 0:
        return 0.0
    std = (sum((x - sma) ** 2 for x in window) / period) ** 0.5
    return (4 * std / sma) * 100


def _classify_regime(
    adx: float, rsi: float, bbw: float, price_vs_sma: float, vol_ratio: float
) -> str:
    if adx > 25 and abs(price_vs_sma) > 1.0:
        if price_vs_sma > 0:
            return "trending_up"
        return "trending_down"
    if bbw > 6.0 or vol_ratio > 1.5:
        return "volatile"
    if adx < 18 and bbw < 3.0:
        return "quiet"
    return "ranging"


def _spread_recommendation(regime: str) -> str:
    if regime in ("trending_up", "trending_down"):
        return "widen (skew toward trend side)"
    if regime == "volatile":
        return "widen both sides or pause"
    if regime == "quiet":
        return "tighten (capture more flow)"
    return "moderate symmetric"


def _analyze_timeframe(candles: list, label: str, change_window: int = 14) -> dict:
    if not candles or len(candles) < 5:
        return {"timeframe": label, "error": "insufficient data"}

    df = pd.DataFrame(
        {
            k: [float(c.get(k, 0) or 0) for c in candles]
            for k in ("open", "high", "low", "close", "volume")
        }
    )
    closes = df["close"].tolist()
    volumes = df["volume"].tolist()
    last_price = closes[-1]

    sma_20 = _calc_sma(closes, 20)
    ema_9 = _last(ta.ema(df["close"], length=9), sma_20)
    # Wilder RSI / ADX / ATR (standard definitions) via pandas_ta
    rsi = _last(ta.rsi(df["close"], length=14), 50.0)
    adx_df = ta.adx(df["high"], df["low"], df["close"], length=14)
    adx = _last(adx_df.iloc[:, 0], 0.0) if adx_df is not None else 0.0
    atr = _last(ta.atr(df["high"], df["low"], df["close"], length=14), 0.0)
    bbw = _calc_bbw(closes)

    price_vs_sma = ((last_price - sma_20) / sma_20 * 100) if sma_20 else 0
    atr_pct = (atr / last_price * 100) if last_price else 0

    # Volume ratio: last 5 closed candles vs the 20 candles *before* them
    if len(volumes) >= 25:
        base = sum(volumes[-25:-5]) / 20
    else:
        base = sum(volumes[:-5]) / max(len(volumes) - 5, 1)
    recent_vol = sum(volumes[-5:]) / 5
    vol_ratio = recent_vol / base if base > 0 else 1.0

    # Change% over the SAME recent window as the indicators (not the whole fetch)
    w = min(max(change_window, 1), len(closes) - 1)
    pct_change = (closes[-1] / closes[-1 - w] - 1) * 100 if closes[-1 - w] else 0.0
    win_span = _candle_span(candles, w)

    regime = _classify_regime(adx, rsi, bbw, price_vs_sma, vol_ratio)

    return {
        "timeframe": label,
        "regime": regime,
        "price": round(last_price, 6),
        "pct_change": round(pct_change, 2),
        "window": f"{w}c ≈ {win_span}",
        "rsi": round(rsi, 1),
        "adx": round(adx, 1),
        "atr_pct": round(atr_pct, 3),
        "bbw": round(bbw, 2),
        "vol_ratio": round(vol_ratio, 2),
        "price_vs_sma20": round(price_vs_sma, 2),
        "ema9_vs_sma20": round(((ema_9 - sma_20) / sma_20 * 100) if sma_20 else 0, 3),
        "candles_analyzed": len(candles),
    }


def _candle_span(candles: list, w: int) -> str:
    try:
        t = [float(c["timestamp"]) for c in candles]
        step = t[-1] - t[-2]
        if t[-1] > 1e12:
            step /= 1000
        hours = step * w / 3600
        return f"{hours:.1f}h" if hours < 48 else f"{hours / 24:.1f}d"
    except Exception:
        return f"{w} candles"


# ── Order book helpers ───────────────────────────────────────────────────────


def _normalize_levels(raw: list) -> list:
    result = []
    for entry in raw:
        if isinstance(entry, dict):
            p = entry.get("price", entry.get("p", 0))
            s = entry.get(
                "amount", entry.get("quantity", entry.get("size", entry.get("s", 0)))
            )
        else:
            p, s = entry[0], entry[1]
        p, s = float(p), float(s)
        if s > 0:
            result.append([p, s])
    return result


def _cumulative_volume(levels: list, mid: float, pct: float, side: str) -> float:
    threshold = mid * pct / 100
    total = 0.0
    for price, size in levels:
        if side == "bid" and (mid - price) <= threshold:
            total += size
        elif side == "ask" and (price - mid) <= threshold:
            total += size
    return total


def _find_walls(levels: list, mid: float, threshold_mult: float = 3.0) -> list:
    if not levels:
        return []
    sizes = [s for _, s in levels]
    avg_size = sum(sizes) / len(sizes)
    walls = []
    for price, size in levels:
        if size >= avg_size * threshold_mult:
            dist_pct = abs(price - mid) / mid * 100
            walls.append(
                {
                    "price": price,
                    "size": size,
                    "dist_pct": dist_pct,
                    "mult": size / avg_size if avg_size > 0 else 0,
                }
            )
    walls.sort(key=lambda w: w["size"], reverse=True)
    return walls[:5]


def _analyze_orderbook(ob: dict) -> dict:
    bids = _normalize_levels(ob.get("bids", []))
    asks = _normalize_levels(ob.get("asks", []))
    if not bids or not asks:
        return {"error": "insufficient ob data"}

    bids.sort(key=lambda x: x[0], reverse=True)
    asks.sort(key=lambda x: x[0])

    best_bid = bids[0][0]
    best_ask = asks[0][0]
    mid = (best_bid + best_ask) / 2
    spread_bps = (best_ask - best_bid) / mid * 10000

    # Depth actually visible on each side (HL l2Book returns ~20 levels/side, so the
    # two sides rarely cover the same price distance). Compare like with like:
    # imbalance is computed only inside the distance both sides cover.
    bid_reach = (mid - bids[-1][0]) / mid * 100
    ask_reach = (asks[-1][0] - mid) / mid * 100
    common_reach = min(bid_reach, ask_reach)
    bid_in = _cumulative_volume(bids, mid, common_reach, "bid")
    ask_in = _cumulative_volume(asks, mid, common_reach, "ask")
    imbalance_pct = (
        (bid_in - ask_in) / (bid_in + ask_in) * 100 if (bid_in + ask_in) > 0 else 0
    )
    imb_label = (
        "Bullish"
        if imbalance_pct > 10
        else "Bearish" if imbalance_pct < -10 else "Neutral"
    )

    liq = {}
    for pct in [1.0, 2.0, 5.0]:
        bid_liq = _cumulative_volume(bids, mid, pct, "bid")
        ask_liq = _cumulative_volume(asks, mid, pct, "ask")
        liq[pct] = {
            "bid": bid_liq,
            "ask": ask_liq,
            "total": bid_liq + ask_liq,
            "partial": common_reach < pct,
        }

    return {
        "mid": mid,
        "best_bid": best_bid,
        "best_ask": best_ask,
        "spread_bps": spread_bps,
        "imbalance_pct": imbalance_pct,
        "imb_label": imb_label,
        "imb_reach_pct": common_reach,
        "liq": liq,
        "bid_walls": _find_walls(bids, mid)[:3],
        "ask_walls": _find_walls(asks, mid)[:3],
    }


# ── Return distribution helpers ──────────────────────────────────────────────


def _percentile(sorted_data: list, p: float) -> float:
    if not sorted_data:
        return 0.0
    idx = (len(sorted_data) - 1) * p / 100
    lo = int(idx)
    hi = lo + 1
    if hi >= len(sorted_data):
        return sorted_data[-1]
    return sorted_data[lo] + (idx - lo) * (sorted_data[hi] - sorted_data[lo])


def _analyze_returns(closes: list, periods_per_day: int = 24) -> dict:
    """Per-candle return stats, plus the 24h horizon (std * sqrt(periods/day)).

    The 1-std / 2-std *price ranges* use the 24h volatility, NOT the per-candle std
    (the old code applied the 1-minute std to the price => ±0.14% instead of ±5%).
    """
    if len(closes) < 3:
        return {"error": "insufficient data"}
    returns = [
        (closes[i] - closes[i - 1]) / closes[i - 1] * 100 for i in range(1, len(closes))
    ]
    sorted_r = sorted(returns)
    n = len(returns)
    mean = sum(returns) / n
    variance = sum((r - mean) ** 2 for r in returns) / n
    std = variance**0.5
    daily_vol = std * math.sqrt(periods_per_day)
    last_price = closes[-1]
    # log-normal-ish: ±k·σ_24h around the current price
    return {
        "returns": returns,
        "p5": round(_percentile(sorted_r, 5), 4),
        "p25": round(_percentile(sorted_r, 25), 4),
        "p50": round(_percentile(sorted_r, 50), 4),
        "p75": round(_percentile(sorted_r, 75), 4),
        "p95": round(_percentile(sorted_r, 95), 4),
        "std": round(std, 4),
        "daily_vol_pct": round(daily_vol, 4),
        "range_1std_low": round(last_price * (1 - daily_vol / 100), 6),
        "range_1std_high": round(last_price * (1 + daily_vol / 100), 6),
        "range_2std_low": round(last_price * (1 - 2 * daily_vol / 100), 6),
        "range_2std_high": round(last_price * (1 + 2 * daily_vol / 100), 6),
        "count": n,
    }


async def run(config: Config, context: ContextTypes.DEFAULT_TYPE) -> str:
    pair = config.trading_pair
    connector = config.connector_name
    is_hl = connector in HL_CONNECTORS
    coin = _hl_coin(pair)

    funding_info = ""
    funding_kpi = ""
    ob_data = {}

    if is_hl:
        try:
            async with aiohttp.ClientSession() as session:
                (
                    minute_candles,
                    candles_15m,
                    short_candles,
                    long_candles,
                    book,
                    fund,
                ) = await asyncio.gather(
                    _hl_candles(session, coin, "1m", 1440),
                    _hl_candles(session, coin, "15m", 100),
                    _hl_candles(session, coin, "5m", 100),
                    _hl_candles(session, coin, "4h", 100),
                    _hl_book(session, coin),
                    _hl_funding(session, coin),
                )
        except Exception as e:
            return f"Error fetching Hyperliquid data for {coin}: {e}"
        if not minute_candles:
            return f"No Hyperliquid candles for {coin} (pair {pair} unknown?)"
        ob_data = _analyze_orderbook(book)
        if fund:
            r = fund["funding_1h"] * 100  # % per hour
            funding_info = (
                f"funding (hourly on Hyperliquid): {r:+.4f}%/h "
                f"(≈ {r * 8:+.4f}%/8h, ≈ {r * 24 * 365:+.1f}% APR)"
            )
            funding_kpi = f"{r:+.4f}%/h (≈ {r * 24 * 365:+.1f}% APR)"
    else:
        client = await get_client(context._chat_id, context=context)
        if not client:
            return "No server available"
        try:
            minute_candles, candles_15m, short_candles, long_candles = (
                await asyncio.gather(
                    client.market_data.get_candles(
                        connector, pair, interval="1m", max_records=1440
                    ),
                    client.market_data.get_candles(
                        connector, pair, interval="15m", max_records=100
                    ),
                    client.market_data.get_candles(
                        connector, pair, interval="5m", max_records=100
                    ),
                    client.market_data.get_candles(
                        connector, pair, interval="4h", max_records=100
                    ),
                )
            )
        except Exception as e:
            return f"Error fetching candles: {e}"
        minute_candles = _norm_candles(minute_candles)
        candles_15m = _norm_candles(candles_15m)
        short_candles = _norm_candles(short_candles)
        long_candles = _norm_candles(long_candles)
        if "perpetual" in connector:
            try:
                funding = await client.market_data.get_funding_info(connector, pair)
                if funding:
                    rate = funding.get("rate", funding.get("funding_rate", "N/A"))
                    funding_info = f"funding_rate (per exchange interval): {rate}"
                    funding_kpi = str(rate)
            except Exception:
                funding_info = "funding_rate: unavailable"
        try:
            ob = await client.market_data.get_order_book(connector, pair, depth=50)
            if ob:
                ob_data = _analyze_orderbook(ob)
        except Exception:
            ob_data = {"error": "order_book unavailable"}

    cw = config.change_window
    short = _analyze_timeframe(short_candles, "short_5m", cw)
    medium = _analyze_timeframe(candles_15m, "medium_15m", cw)
    long_tf = _analyze_timeframe(long_candles, "long_4h", cw)

    # Return distribution from 1m candles (1440 periods/day) — 24h horizon
    ret_dist = {}
    if minute_candles and len(minute_candles) >= 3:
        min_closes = [float(c.get("close", 0)) for c in minute_candles]
        ret_dist = _analyze_returns(min_closes, periods_per_day=1440)

    regimes = [
        short.get("regime", "unknown"),
        medium.get("regime", "unknown"),
        long_tf.get("regime", "unknown"),
    ]
    regime_priority = {
        "volatile": 4,
        "trending_up": 3,
        "trending_down": 3,
        "ranging": 2,
        "quiet": 1,
    }
    overall_regime = max(regimes, key=lambda r: regime_priority.get(r, 0))

    chg_col = f"Chg {cw}c %"
    table_data = []
    for tf in [short, medium, long_tf]:
        if "error" in tf:
            continue
        table_data.append(
            {
                "Timeframe": tf["timeframe"],
                "Regime": tf["regime"],
                "Price": tf["price"],
                chg_col: tf["pct_change"],
                "Window": tf["window"],
                "RSI": tf["rsi"],
                "ADX": tf["adx"],
                "ATR%": tf["atr_pct"],
                "BBW": tf["bbw"],
                "Vol Ratio": tf["vol_ratio"],
                "vs SMA20": f"{tf['price_vs_sma20']}%",
            }
        )

    summary_parts = [
        f"**Market Analysis: {pair} on {connector}**",
        f"Overall Regime: **{overall_regime}**",
        f"Spread Recommendation: {_spread_recommendation(overall_regime)}",
    ]
    if funding_info:
        summary_parts.append(funding_info)
    if ob_data and "error" not in ob_data:
        summary_parts.append(
            f"book_spread_bps: {ob_data['spread_bps']:.1f} | imbalance (±{ob_data['imb_reach_pct']:.2f}% of mid): "
            f"{ob_data['imbalance_pct']:+.1f}% ({ob_data['imb_label']}) | best_bid: {ob_data['best_bid']} | best_ask: {ob_data['best_ask']}"
        )
    if ret_dist and "error" not in ret_dist:
        summary_parts.append(
            f"daily_vol (24h, from 1m returns): {ret_dist['daily_vol_pct']:.2f}% | "
            f"24h 1-std range: [{ret_dist['range_1std_low']}, {ret_dist['range_1std_high']}] | "
            f"24h 2-std range: [{ret_dist['range_2std_low']}, {ret_dist['range_2std_high']}]"
        )
    summary = "\n".join(summary_parts)

    # Generate report
    import plotly.graph_objects as go

    from condor.reports import ReportBuilder

    builder = ReportBuilder(f"Market Analysis: {pair}")
    builder.source("routine", "market_analyzer").tags(
        ["market-making", "regime", pair.lower()]
    )

    builder.kpi("Overall Regime", overall_regime)
    builder.kpi("Spread Rec.", _spread_recommendation(overall_regime))
    builder.kpi("Price", f"${short['price']}" if "error" not in short else "N/A")
    if funding_kpi:
        builder.kpi("Funding Rate (hourly)" if is_hl else "Funding Rate", funding_kpi)
    if ob_data and "error" not in ob_data:
        builder.kpi("Book Spread", f"{ob_data['spread_bps']:.1f} bps")
        builder.kpi(
            "OB Imbalance",
            f"{ob_data['imbalance_pct']:+.1f}% ({ob_data['imb_label']})",
        )
    if ret_dist and "error" not in ret_dist:
        builder.kpi("Daily Vol (24h)", f"{ret_dist['daily_vol_pct']:.2f}%")
        builder.kpi(
            "24h 1-std range",
            f"{ret_dist['range_1std_low']} – {ret_dist['range_1std_high']}",
        )

    # Timeframe analysis table
    builder.table(
        table_data,
        [
            "Timeframe",
            "Regime",
            "Price",
            chg_col,
            "Window",
            "RSI",
            "ADX",
            "ATR%",
            "BBW",
            "Vol Ratio",
            "vs SMA20",
        ],
    )

    # OB liquidity depth table
    if ob_data and "error" not in ob_data:
        liq_table = [
            {
                "Range": f"±{pct:.0f}%" + (" (book truncated)" if data["partial"] else ""),
                "Bid Vol": f"{data['bid']:,.4f}",
                "Ask Vol": f"{data['ask']:,.4f}",
                "Total Vol": f"{data['total']:,.4f}",
                "USD (approx)": f"${data['total'] * ob_data['mid']:,.2f}",
            }
            for pct, data in ob_data["liq"].items()
        ]
        builder.table(
            liq_table, ["Range", "Bid Vol", "Ask Vol", "Total Vol", "USD (approx)"]
        )

        # Walls table
        wall_rows = []
        for side, key in (("BID", "bid_walls"), ("ASK", "ask_walls")):
            for w in ob_data[key]:
                wall_rows.append(
                    {
                        "Side": side,
                        "Price": f"${w['price']:,.4f}",
                        "Size": f"{w['size']:,.4f}",
                        "Dist%": f"{w['dist_pct']:.3f}%",
                        "Strength": f"{w['mult']:.1f}x avg",
                    }
                )
        if wall_rows:
            builder.table(wall_rows, ["Side", "Price", "Size", "Dist%", "Strength"])

    # Return distribution histogram (1m candles)
    if ret_dist and "error" not in ret_dist and ret_dist.get("returns"):
        fig = go.Figure()
        fig.add_trace(
            go.Histogram(
                x=ret_dist["returns"],
                nbinsx=40,
                marker_color="#7c3aed",
                opacity=0.8,
                name="Returns",
            )
        )
        fig.add_vline(
            x=ret_dist["p5"],
            line_dash="dot",
            line_color="#f59e0b",
            annotation_text="p5",
        )
        fig.add_vline(
            x=ret_dist["p95"],
            line_dash="dot",
            line_color="#f59e0b",
            annotation_text="p95",
        )
        fig.add_vline(x=0, line_dash="solid", line_color="#6b7280", line_width=1)
        fig.update_layout(
            title=f"Return Distribution (1m, 24h) — {pair}",
            xaxis_title="Return per 1m candle (%)",
            yaxis_title="Frequency",
            template="plotly_dark",
            height=350,
        )
        builder.plotly(fig)

    # 15m trend chart: candlestick + EMA9 + SMA20
    if candles_15m and len(candles_15m) >= 5:
        ts_15m = candle_timestamps(candles_15m)
        closes_15m = [float(c.get("close", 0)) for c in candles_15m]
        ema9_series = _calc_ema_series(closes_15m, 9)
        sma20_series = _calc_sma_series(closes_15m, 20)
        fig_15m = go.Figure()
        fig_15m.add_trace(
            go.Candlestick(
                x=ts_15m,
                open=[float(c.get("open", 0)) for c in candles_15m],
                high=[float(c.get("high", 0)) for c in candles_15m],
                low=[float(c.get("low", 0)) for c in candles_15m],
                close=closes_15m,
                name="15m",
                increasing_line_color="#22c55e",
                decreasing_line_color="#ef4444",
            )
        )
        fig_15m.add_trace(
            go.Scatter(
                x=ts_15m,
                y=ema9_series,
                mode="lines",
                name="EMA 9",
                line=dict(color="#f59e0b", width=1.5),
            )
        )
        fig_15m.add_trace(
            go.Scatter(
                x=ts_15m,
                y=sma20_series,
                mode="lines",
                name="SMA 20",
                line=dict(color="#60a5fa", width=1.5, dash="dot"),
            )
        )
        fig_15m.update_layout(
            title=f"15m Trend — {pair}",
            xaxis_title="Time",
            yaxis_title="Price",
            template="plotly_dark",
            height=450,
            xaxis_rangeslider_visible=False,
            legend=dict(
                orientation="h", yanchor="bottom", y=1.02, xanchor="right", x=1
            ),
        )
        builder.plotly(fig_15m)

    if minute_candles and len(minute_candles) >= 5:
        fig_fp = build_estimated_footprint_figure(
            minute_candles,
            title=f"Footprint Chart (1m, 24h) — {pair}",
            candle_title="1m Candlestick (24h)",
            profile_title="Volume Profile (24h)",
            candle_name="1m",
        )
        if fig_fp is not None:
            builder.plotly(fig_fp)

    builder.markdown(summary)
    builder.manual_order()
    await builder.save()

    return summary
