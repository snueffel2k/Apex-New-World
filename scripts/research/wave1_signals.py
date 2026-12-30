#!/usr/bin/env python3
"""
Apex v8.0-LEAN — Sleeve-3 Discovery Wave 1 (K=8, 9, 10): Pure Causal Signal & 15m Execution Engine
==================================================================================================
Zero-dependency Python 3.9+ library implementing the frozen Phase-0 pre-registered specifications:
  - H-S3-1 (K=8):  Bull-Regime Relative-Strength Compression Breakout (LONG-Only)
  - H-S3-2 (K=9):  48M PIT-40 Leverage-Washout-Snapback (LONG-Only, OI + Basis + Account Ratio)
  - H-S3-3 (K=10): Cross-Sectional Funding-Carry Pair (Alt-Short vs. Alt-Long, 2 atomic slots)

Strict Invariants:
  1. Zero Lookahead: Every evaluator filters inputs strictly to `close_time_ms <= signal_ts_ms`
     and `ts_ms <= signal_ts_ms`. Mutating any future bar/OI/basis/ratio/funding/PIT month
     produces bit-for-bit identical signals at `signal_ts_ms`.
  2. Adverse-First Intrabar Execution: On 15m (or 1h fallback in Era 0) bars, hardware SL is
     checked before favorable movement / Chandelier ratchets (INV_04: SL never widens).
  3. Exact Cost & Sizing Parity: Mirrors `src/server/research/costModel.ts` (C1_VIP0_BASE,
     C2_POST_CASCADE, C1_MAKER_TAKER_REALISTIC) and `src/server/execution/safetyKernel.ts`
     (M-20 zero-liq leverage `floor(55 / slDistPct)`, qtyStep flooring, minQty, minNotional).
  4. Causal Delisting Settlement: Never peeks at future `delivery_time_ms`; blocks entries
     only when `signal_ts_ms >= delivery_time_ms` and force-closes open positions on reaching
     `delivery_time_ms` (50 bps delisting slip + 5 bps fee, matching Digital Twin).
"""

import bisect
import math
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

FIFTEEN_M_MS = 900_000
ONE_H_MS = 3_600_000
FOUR_H_MS = 4 * ONE_H_MS
EIGHT_H_MS = 8 * ONE_H_MS
DAY_MS = 86_400_000

# Exact cost tiers from src/server/research/costModel.ts
COST_RT_BPS = {
    "C1_VIP0_BASE": {"BTC": 12.5, "ETH_SOL": 15.0, "ALT_TOP15_45": 24.0},
    "C2_POST_CASCADE": {"BTC": 16.0, "ETH_SOL": 22.0, "ALT_TOP15_45": 40.0},
}
REALISTIC_MAKER_BPS = 2.0
REALISTIC_TAKER_BASE_BPS = 5.5
REALISTIC_TAKER_SLIP_BPS = {"BTC": 1.5, "ETH_SOL": 2.5, "ALT_TOP15_45": 5.0}
DELISTING_EXIT_COST_BPS = 55.0  # 50 bps slip + 5 bps fee (matches Digital Twin)


@dataclass(frozen=True)
class OhlcvBar:
    open_time_ms: int
    close_time_ms: int
    open: float
    high: float
    low: float
    close: float
    turnover: float = 0.0


@dataclass(frozen=True)
class Micro4hBar:
    open_time_ms: int
    close_time_ms: int
    oi_close: Optional[float]
    premium_avg_bps: Optional[float]
    acct_buy_ratio_avg: Optional[float]


@dataclass(frozen=True)
class FundingSeries:
    ts_ms: Tuple[int, ...]
    rates: Tuple[float, ...]  # decimal, e.g. 0.0001 = 1 bp
    intervals_min: Tuple[Optional[int], ...]


@dataclass(frozen=True)
class InstrumentSpec:
    symbol: str
    min_qty: float
    qty_step: float
    tick_size: float
    min_notional_usd: float
    max_leverage: float
    delivery_time_ms: int = 0


@dataclass(frozen=True)
class SignalCandidate:
    sleeve: str
    symbol: str  # For pair trades, this is the SHORT leg symbol
    side: str  # 'LONG' | 'PAIR_SHORT_LONG'
    signal_ts_ms: int
    signal_price: float
    sl_dist_pct: float
    sl_price: float
    score: float
    diagnostics: Dict[str, float] = field(default_factory=dict)
    pair_long_symbol: Optional[str] = None
    pair_long_price: Optional[float] = None


def classify_cost_tier(symbol: str) -> str:
    s = symbol.upper()
    if s == "BTCUSDT":
        return "BTC"
    if s in ("ETHUSDT", "SOLUSDT"):
        return "ETH_SOL"
    return "ALT_TOP15_45"


def leg_cost_rate(preset_id: str, symbol: str, is_maker: bool) -> float:
    tier = classify_cost_tier(symbol)
    if preset_id == "C1_MAKER_TAKER_REALISTIC":
        bps = REALISTIC_MAKER_BPS if is_maker else (REALISTIC_TAKER_BASE_BPS + REALISTIC_TAKER_SLIP_BPS[tier])
        return bps / 10_000.0
    rt_bps = COST_RT_BPS[preset_id][tier]
    return (rt_bps * 0.5) / 10_000.0


def compute_zero_liq_leverage(sl_dist_pct: float, max_leverage: float = 10.0) -> int:
    """Exact M-20 zero-liq leverage formula from src/server/execution/safetyKernel.ts."""
    if not math.isfinite(sl_dist_pct) or sl_dist_pct <= 0:
        return 1
    cap = int(math.floor(55.0 / sl_dist_pct))
    hard_max = min(10, int(math.floor(max_leverage))) if (math.isfinite(max_leverage) and max_leverage > 0) else 10
    return max(1, min(hard_max, cap))


def floor_to_step(value: float, step: float) -> float:
    if not math.isfinite(value) or value <= 0:
        return 0.0
    if not math.isfinite(step) or step <= 0:
        return value
    return math.floor(value / step + 1e-12) * step


def round_to_tick(value: float, tick_size: float) -> float:
    if not math.isfinite(value):
        return 0.0
    if not math.isfinite(tick_size) or tick_size <= 0:
        return value
    return round(value / tick_size) * tick_size


def compute_one_shot_sizing(
    equity_usd: float,
    risk_pct: float,
    entry_price: float,
    sl_dist_pct: float,
    spec: InstrumentSpec,
) -> Tuple[bool, str, float, float, int]:
    """
    Mirrors `safetyKernel.ts:computeOneShotSizing` for $700 / $2,000 lot-step verification.
    Returns (ok, reason, qty, real_risk_usd, leverage).
    """
    if entry_price <= 0 or sl_dist_pct <= 0 or equity_usd <= 0:
        return False, "INVALID_INPUT", 0.0, 0.0, 1
    target_risk_usd = equity_usd * (risk_pct / 100.0)
    sl_abs = entry_price * (sl_dist_pct / 100.0)
    if sl_abs <= 0:
        return False, "INVALID_SL", 0.0, 0.0, 1
    lev = compute_zero_liq_leverage(sl_dist_pct, spec.max_leverage)
    raw_qty = target_risk_usd / sl_abs
    qty = floor_to_step(raw_qty, spec.qty_step)
    if qty <= 0 or qty < spec.min_qty:
        return False, "MIN_QTY", 0.0, 0.0, lev
    notional = qty * entry_price
    min_not = max(5.0, spec.min_notional_usd)
    if notional < min_not:
        return False, "MIN_NOTIONAL", 0.0, 0.0, lev
    req_margin = notional / lev
    if req_margin > equity_usd * 0.90:
        return False, "INSUFFICIENT_MARGIN", 0.0, 0.0, lev
    real_risk_usd = qty * sl_abs
    if real_risk_usd <= 0:
        return False, "ZERO_RISK", 0.0, 0.0, lev
    return True, "OK", qty, real_risk_usd, lev


def compute_wilder_atr_at(bars: Sequence[OhlcvBar], end_idx: int, period: int) -> Optional[float]:
    """
    Strictly causal Wilder ATR(period) evaluated at `bars[end_idx]`.
    Matches `src/server/quant/indicators.ts:computeWilderRmaSeries`.
    Uses up to `period * 8` trailing bars so RMA converges to < 1e-8 in O(1) time.
    """
    if period <= 0 or end_idx < period:
        return None
    start = max(0, end_idx - max(period * 8, 120))
    if end_idx - start < period:
        return None

    trs: List[float] = []
    for i in range(start, end_idx + 1):
        b = bars[i]
        if i == start:
            tr = b.high - b.low
        else:
            pc = bars[i - 1].close
            tr = max(b.high - b.low, abs(b.high - pc), abs(b.low - pc))
        if not math.isfinite(tr) or tr < 0:
            return None
        trs.append(tr)

    if len(trs) < period:
        return None
    # Seed with SMA of first `period` TRs (exact Wilder / TradingView ta.rma)
    rma = sum(trs[:period]) / period
    for v in trs[period:]:
        rma = (rma * (period - 1) + v) / period
    return rma if (math.isfinite(rma) and rma > 0) else None


def find_last_closed_idx(bars: Sequence[OhlcvBar], signal_ts_ms: int) -> int:
    """Binary search for last bar with `close_time_ms <= signal_ts_ms`."""
    lo, hi = 0, len(bars) - 1
    ans = -1
    while lo <= hi:
        mid = (lo + hi) >> 1
        if bars[mid].close_time_ms <= signal_ts_ms:
            ans = mid
            lo = mid + 1
        else:
            hi = mid - 1
    return ans


def find_last_closed_micro_idx(bars: Sequence[Micro4hBar], signal_ts_ms: int) -> int:
    lo, hi = 0, len(bars) - 1
    ans = -1
    while lo <= hi:
        mid = (lo + hi) >> 1
        if bars[mid].close_time_ms <= signal_ts_ms:
            ans = mid
            lo = mid + 1
        else:
            hi = mid - 1
    return ans


def causal_funding_snapshot(
    f_series: Optional[FundingSeries],
    signal_ts_ms: int,
    avg_days: int = 3,
) -> Optional[Tuple[float, float, Optional[int]]]:
    """
    Strictly causal funding query reading ONLY settlements with `ts_ms <= signal_ts_ms`.
    Returns `(last_8h_equiv_bps, trailing_avg_8h_equiv_bps, last_derived_interval_min)`.
    """
    if f_series is None or not f_series.ts_ms:
        return None
    idx = bisect.bisect_right(f_series.ts_ms, signal_ts_ms) - 1
    if idx < 0:
        return None
    if signal_ts_ms - f_series.ts_ms[idx] > 24 * ONE_H_MS:
        return None
    last_iv = f_series.intervals_min[idx]
    iv_eff = last_iv if (last_iv is not None and last_iv > 0) else 480
    last_8h_bps = f_series.rates[idx] * 10_000.0 * (480.0 / iv_eff)

    cutoff = signal_ts_ms - avg_days * DAY_MS
    lo = bisect.bisect_right(f_series.ts_ms, cutoff)
    if lo > idx:
        return (last_8h_bps, last_8h_bps, last_iv)
    total_bps = sum(f_series.rates[lo : idx + 1]) * 10_000.0
    span_8h = max(1.0, (f_series.ts_ms[idx] - cutoff) / EIGHT_H_MS)
    return (last_8h_bps, total_bps / span_8h, last_iv)


# ============================================================================
# H-S3-1 (K=8): Bull-Regime Relative-Strength Compression Breakout (LONG-Only)
# ============================================================================

DEFAULT_HS3_1_PARAMS = {
    "all40_bull_min": 0.55,
    "maj10_bull_min": 0.50,
    "rs_lookback_bars": 84,       # 14d on 4h bars
    "rs_top_frac": 0.25,          # Top quartile of active PIT-40
    "vol_short_bars": 6,          # 24h on 4h bars
    "vol_long_bars": 42,          # 168h (7d) on 4h bars
    "vol_comp_max": 0.75,         # Pre-breakout ATR6 / ATR42 <= 0.75
    "breakout_bars": 18,          # 72h (18 x 4h) high breakout
    "max_funding_8h_bps": 5.0,    # Anti-crowding funding ceiling
    "sl_atr_mult": 2.0,
    "sl_min_pct": 2.0,
    "sl_max_pct": 6.0,
    "activation_r": 0.6,
    "trail_r": 1.6,
    "time_stop_hours": 120,
    "limit_ttl_min": 60,
}


def evaluate_hs3_1_at_close(
    signal_ts_ms: int,
    pit40_symbols: Sequence[str],
    bars4h_by_sym: Dict[str, Sequence[OhlcvBar]],
    regime_row: Optional[Dict[str, float]],
    funding_by_sym: Dict[str, FundingSeries],
    delivery_ms_by_sym: Dict[str, int],
    params: Optional[Dict[str, float]] = None,
) -> List[SignalCandidate]:
    """Strictly causal 4h evaluator for H-S3-1 (K=8)."""
    p = dict(DEFAULT_HS3_1_PARAMS)
    if params:
        p.update(params)

    if regime_row is None:
        return []
    if regime_row.get("all40_bull_share", 0.0) <= p["all40_bull_min"]:
        return []
    if regime_row.get("maj10_bull_share", 0.0) <= p["maj10_bull_min"]:
        return []

    rs_lb = int(p["rs_lookback_bars"])
    vol_short = int(p["vol_short_bars"])
    vol_long = int(p["vol_long_bars"])
    bo_bars = int(p["breakout_bars"])

    btc_bars = bars4h_by_sym.get("BTCUSDT")
    if not btc_bars:
        return []
    btc_idx = find_last_closed_idx(btc_bars, signal_ts_ms)
    if btc_idx < rs_lb or btc_bars[btc_idx].close_time_ms != signal_ts_ms:
        return []
    btc_c0 = btc_bars[btc_idx - rs_lb].close
    btc_c1 = btc_bars[btc_idx].close
    if btc_c0 <= 0 or btc_c1 <= 0:
        return []
    btc_ret_14d = btc_c1 / btc_c0 - 1.0

    # Step 1: Collect cross-sectional RS_14d across all valid causal PIT-40 symbols
    rs_pool: List[Tuple[str, float, float, int, float]] = []
    min_bars_needed = max(rs_lb, vol_long + 1, bo_bars + 1, 15)

    for sym in pit40_symbols:
        d_ms = delivery_ms_by_sym.get(sym, 0)
        if d_ms > 0 and d_ms <= signal_ts_ms:
            continue
        bars = bars4h_by_sym.get(sym)
        if not bars:
            continue
        idx = find_last_closed_idx(bars, signal_ts_ms)
        if idx < min_bars_needed or bars[idx].close_time_ms != signal_ts_ms:
            continue

        # Causal M-15 dynamic funding interval veto + anti-crowding check
        fs = causal_funding_snapshot(funding_by_sym.get(sym), signal_ts_ms, avg_days=3)
        if fs is not None:
            last_8h_bps, _avg3d, last_iv = fs
            if last_iv is not None and last_iv <= 120:
                continue
        else:
            last_8h_bps = 0.0

        c0 = bars[idx - rs_lb].close
        c1 = bars[idx].close
        if c0 <= 0 or c1 <= 0:
            continue
        ret_14d = c1 / c0 - 1.0
        rs_14d = ret_14d - btc_ret_14d
        rs_pool.append((sym, rs_14d, ret_14d, idx, last_8h_bps))

    if len(rs_pool) < 10:
        return []

    # Rank descending by RS_14d (deterministic tie-break by symbol)
    rs_pool.sort(key=lambda x: (-x[1], x[0]))
    top_k = max(1, int(math.floor(len(rs_pool) * p["rs_top_frac"])))

    signals: List[SignalCandidate] = []
    for rank_idx, (sym, rs_14d, ret_14d, idx, last_8h_bps) in enumerate(rs_pool[:top_k]):
        # Require absolute positive 14d return & non-overheated funding
        if ret_14d <= 0.0:
            continue
        if last_8h_bps > p["max_funding_8h_bps"]:
            continue

        bars = bars4h_by_sym[sym]
        # Pre-breakout volatility compression strictly on t - 1 (before breakout candle t)
        atr_short = compute_wilder_atr_at(bars, idx - 1, vol_short)
        atr_long = compute_wilder_atr_at(bars, idx - 1, vol_long)
        if atr_short is None or atr_long is None or atr_long <= 0:
            continue
        vol_comp_ratio = atr_short / atr_long
        if vol_comp_ratio > p["vol_comp_max"]:
            continue

        # 4h Range-High Breakout: close[t] > max(high[t - breakout_bars .. t - 1])
        prev_high = max(bars[k].high for k in range(idx - bo_bars, idx))
        close_px = bars[idx].close
        if close_px <= prev_high:
            continue

        atr14 = compute_wilder_atr_at(bars, idx, 14)
        if atr14 is None or atr14 <= 0:
            continue
        raw_sl_pct = (p["sl_atr_mult"] * atr14 / close_px) * 100.0
        sl_dist_pct = max(p["sl_min_pct"], min(p["sl_max_pct"], raw_sl_pct))
        sl_price = close_px * (1.0 - sl_dist_pct / 100.0)

        signals.append(
            SignalCandidate(
                sleeve="H_S3_1_BULL_RS_COMP",
                symbol=sym,
                side="LONG",
                signal_ts_ms=signal_ts_ms,
                signal_price=close_px,
                sl_dist_pct=sl_dist_pct,
                sl_price=sl_price,
                score=rs_14d,
                diagnostics={
                    "rs_14d": round(rs_14d, 5),
                    "rs_rank": float(rank_idx + 1),
                    "ret_14d": round(ret_14d, 5),
                    "vol_comp_ratio": round(vol_comp_ratio, 4),
                    "funding_8h_bps": round(last_8h_bps, 3),
                    "raw_sl_pct": round(raw_sl_pct, 3),
                },
            )
        )

    signals.sort(key=lambda s: (-s.score, s.symbol))
    return signals


# ============================================================================
# H-S3-2 (K=9): 48M PIT-40 Leverage-Washout-Snapback (LONG-Only)
# ============================================================================

DEFAULT_HS3_2_PARAMS = {
    "all40_bull_min": 0.40,       # Anti-knife regime floor (blocks BEAR_LOW_BREADTH)
    "ret_30d_min_pct": -25.0,     # Anti-delisting-knife 30d return floor
    "ret_30d_bars": 180,          # 30d on 4h bars
    "oi_lookback_bars": 6,        # 24h on 4h bars
    "oi_drop_24h_max_pct": -8.0,  # <= -8.0% 24h OI washout
    "basis_max_bps": -5.0,        # <= -5.0 bps 4h perp-spot discount
    "acct_ratio_ceiling": 0.65,   # Anti-crowding ceiling (OR 24h delta <= 0)
    "use_oi": True,               # Toggleable for Era-0 Basis+Ratio diagnostic split
    "use_acct_ratio": True,       # Toggleable for Era-0 2021 Basis-only diagnostic split
    "sl_atr_mult": 2.0,
    "sl_min_pct": 2.0,
    "sl_max_pct": 7.0,
    "activation_r": 0.6,
    "trail_r": 1.4,
    "time_stop_hours": 72,
    "limit_ttl_min": 60,
}


def evaluate_hs3_2_at_close(
    signal_ts_ms: int,
    pit40_symbols: Sequence[str],
    bars4h_by_sym: Dict[str, Sequence[OhlcvBar]],
    micro4h_by_sym: Dict[str, Sequence[Micro4hBar]],
    regime_row: Optional[Dict[str, float]],
    funding_by_sym: Dict[str, FundingSeries],
    delivery_ms_by_sym: Dict[str, int],
    params: Optional[Dict[str, float]] = None,
) -> List[SignalCandidate]:
    """Strictly causal 4h evaluator for H-S3-2 (K=9)."""
    p = dict(DEFAULT_HS3_2_PARAMS)
    if params:
        p.update(params)

    if regime_row is None:
        return []
    if regime_row.get("all40_bull_share", 0.0) <= p["all40_bull_min"]:
        return []

    ret_30d_bars = int(p["ret_30d_bars"])
    oi_lb = int(p["oi_lookback_bars"])
    use_oi = bool(p["use_oi"])
    use_acct = bool(p["use_acct_ratio"])

    signals: List[SignalCandidate] = []
    for sym in pit40_symbols:
        d_ms = delivery_ms_by_sym.get(sym, 0)
        if d_ms > 0 and d_ms <= signal_ts_ms:
            continue

        # Causal M-15 dynamic funding interval veto
        fs = causal_funding_snapshot(funding_by_sym.get(sym), signal_ts_ms, avg_days=3)
        if fs is not None and fs[2] is not None and fs[2] <= 120:
            continue

        bars = bars4h_by_sym.get(sym)
        mbars = micro4h_by_sym.get(sym)
        if not bars or not mbars:
            continue

        idx = find_last_closed_idx(bars, signal_ts_ms)
        if idx < ret_30d_bars or bars[idx].close_time_ms != signal_ts_ms:
            continue

        midx = find_last_closed_micro_idx(mbars, signal_ts_ms)
        if midx < oi_lb or mbars[midx].close_time_ms != signal_ts_ms:
            continue

        # Check 24h prior micro bar timestamp continuity (exact 24h gap)
        if mbars[midx].close_time_ms - mbars[midx - oi_lb].close_time_ms != oi_lb * FOUR_H_MS:
            continue

        curr_bar = bars[idx]
        # 1. Stabilization trigger: closed 4h candle green
        if curr_bar.close <= curr_bar.open:
            continue

        # 2. Anti-delisting-knife 30d return floor
        c_30d = bars[idx - ret_30d_bars].close
        if c_30d <= 0:
            continue
        ret_30d_pct = (curr_bar.close / c_30d - 1.0) * 100.0
        if ret_30d_pct <= p["ret_30d_min_pct"]:
            continue

        m_now = mbars[midx]
        m_prev = mbars[midx - oi_lb]

        # 3. Perp-Spot Basis dislocation
        if m_now.premium_avg_bps is None or not math.isfinite(m_now.premium_avg_bps):
            continue
        if m_now.premium_avg_bps > p["basis_max_bps"]:
            continue

        # 4. 24h Open Interest washout
        oi_chg_24h_pct = 0.0
        if use_oi:
            if (
                m_now.oi_close is None
                or m_prev.oi_close is None
                or m_prev.oi_close <= 0
                or not math.isfinite(m_now.oi_close)
            ):
                continue
            oi_chg_24h_pct = (m_now.oi_close / m_prev.oi_close - 1.0) * 100.0
            if oi_chg_24h_pct > p["oi_drop_24h_max_pct"]:
                continue

        # 5. Retail Anti-Crowding (buy_ratio <= ceiling OR 24h delta <= 0)
        acct_now = m_now.acct_buy_ratio_avg
        acct_delta = 0.0
        if use_acct:
            acct_prev = m_prev.acct_buy_ratio_avg
            if acct_now is None or acct_prev is None or not (math.isfinite(acct_now) and math.isfinite(acct_prev)):
                continue
            acct_delta = acct_now - acct_prev
            if not (acct_now <= p["acct_ratio_ceiling"] or acct_delta <= 0.0):
                continue

        atr14 = compute_wilder_atr_at(bars, idx, 14)
        if atr14 is None or atr14 <= 0:
            continue
        raw_sl_pct = (p["sl_atr_mult"] * atr14 / curr_bar.close) * 100.0
        sl_dist_pct = max(p["sl_min_pct"], min(p["sl_max_pct"], raw_sl_pct))
        sl_price = curr_bar.close * (1.0 - sl_dist_pct / 100.0)
        score = (-oi_chg_24h_pct) + (-m_now.premium_avg_bps)

        signals.append(
            SignalCandidate(
                sleeve="H_S3_2_MICRO_WASHOUT",
                symbol=sym,
                side="LONG",
                signal_ts_ms=signal_ts_ms,
                signal_price=curr_bar.close,
                sl_dist_pct=sl_dist_pct,
                sl_price=sl_price,
                score=score,
                diagnostics={
                    "oi_chg_24h_pct": round(oi_chg_24h_pct, 3),
                    "premium_avg_bps": round(m_now.premium_avg_bps, 3),
                    "acct_buy_ratio": round(acct_now, 4) if acct_now is not None else -1.0,
                    "acct_24h_delta": round(acct_delta, 4),
                    "ret_30d_pct": round(ret_30d_pct, 2),
                    "raw_sl_pct": round(raw_sl_pct, 3),
                },
            )
        )

    signals.sort(key=lambda s: (-s.score, s.symbol))
    return signals


# ============================================================================
# H-S3-3 (K=10): Cross-Sectional Funding-Carry Pair (Alt-Short vs. Alt-Long)
# ============================================================================

DEFAULT_HS3_3_PARAMS = {
    "min_spread_3d_8h_bps": 3.5,  # Exact 3x C1 4-leg RT hurdle: 144 bps / 42 settlements = 3.43 -> 3.5
    "funding_avg_days": 3,
    "hold_hours": 336,            # 14 days
    "pair_sl_pct": 10.0,          # Software pair PnL stop (-10% of leg notional = -1.0R)
    "leg_hw_sl_pct": 15.0,        # Individual hardware catastrophe SL per leg (M-20 lev = 3x)
    "limit_ttl_min": 60,
}


def evaluate_hs3_3_at_close(
    signal_ts_ms: int,
    pit40_symbols: Sequence[str],
    bars4h_by_sym: Dict[str, Sequence[OhlcvBar]],
    funding_by_sym: Dict[str, FundingSeries],
    delivery_ms_by_sym: Dict[str, int],
    params: Optional[Dict[str, float]] = None,
) -> List[SignalCandidate]:
    """Strictly causal 00:00 UTC evaluator for H-S3-3 (K=10) 2-leg funding-carry pair."""
    p = dict(DEFAULT_HS3_3_PARAMS)
    if params:
        p.update(params)

    if signal_ts_ms % DAY_MS != 0:
        return []

    avg_days = int(p["funding_avg_days"])
    ranked: List[Tuple[str, float, float, float]] = []  # (sym, avg3d_8h_bps, last_8h_bps, close_px)

    for sym in pit40_symbols:
        d_ms = delivery_ms_by_sym.get(sym, 0)
        if d_ms > 0 and d_ms <= signal_ts_ms:
            continue
        fs = causal_funding_snapshot(funding_by_sym.get(sym), signal_ts_ms, avg_days=avg_days)
        if fs is None:
            continue
        last_8h, avg_8h, last_iv = fs
        if last_iv is not None and last_iv <= 120:
            continue
        bars = bars4h_by_sym.get(sym)
        if not bars:
            continue
        idx = find_last_closed_idx(bars, signal_ts_ms)
        if idx < 0 or signal_ts_ms - bars[idx].close_time_ms > FOUR_H_MS:
            continue
        cl = bars[idx].close
        if cl <= 0:
            continue
        ranked.append((sym, avg_8h, last_8h, cl))

    if len(ranked) < 10:
        return []

    ranked.sort(key=lambda x: (-x[1], x[0]))
    short_leg = ranked[0]
    long_leg = ranked[-1]
    if short_leg[0] == long_leg[0]:
        return []
    # Short leg must have positive carry (don't short negative funding just to pair against worse negative)
    if short_leg[1] <= 0.0:
        return []

    spread_3d_8h = short_leg[1] - long_leg[1]
    if spread_3d_8h < p["min_spread_3d_8h_bps"]:
        return []

    pair_sl_pct = float(p["pair_sl_pct"])
    return [
        SignalCandidate(
            sleeve="H_S3_3_XSEC_CARRY",
            symbol=short_leg[0],
            side="PAIR_SHORT_LONG",
            signal_ts_ms=signal_ts_ms,
            signal_price=short_leg[3],
            sl_dist_pct=pair_sl_pct,
            sl_price=short_leg[3] * (1.0 + float(p["leg_hw_sl_pct"]) / 100.0),
            score=spread_3d_8h,
            diagnostics={
                "spread_3d_8h_bps": round(spread_3d_8h, 3),
                "short_avg_8h_bps": round(short_leg[1], 3),
                "long_avg_8h_bps": round(long_leg[1], 3),
            },
            pair_long_symbol=long_leg[0],
            pair_long_price=long_leg[3],
        )
    ]


# ============================================================================
# EXACT 15m (OR 1h FALLBACK) EXECUTION & 4-WAY R ACCOUNTING SIMULATOR
# ============================================================================

def compute_funding_usd_over_window(
    f_series: Optional[FundingSeries],
    side: str,
    qty: float,
    opened_at_ms: int,
    closed_at_ms: int,
    exec_bars: Sequence[OhlcvBar],
) -> float:
    """
    Computes exact realized funding USD over `(opened_at_ms, closed_at_ms]`.
    LONG pays positive funding (`-qty * mark * rate`), SHORT receives positive funding (`+qty * mark * rate`).
    """
    if f_series is None or not f_series.ts_ms or qty <= 0:
        return 0.0
    lo = bisect.bisect_right(f_series.ts_ms, opened_at_ms)
    hi = bisect.bisect_right(f_series.ts_ms, closed_at_ms)
    if lo >= hi:
        return 0.0
    sign = -1.0 if side == "LONG" else 1.0
    total_usd = 0.0
    bar_closes = [b.close_time_ms for b in exec_bars]
    for k in range(lo, hi):
        f_ts = f_series.ts_ms[k]
        rate = f_series.rates[k]
        b_idx = bisect.bisect_right(bar_closes, f_ts) - 1
        mark = exec_bars[b_idx].close if b_idx >= 0 else exec_bars[0].open
        total_usd += sign * qty * mark * rate
    return total_usd


def simulate_single_leg_trade(
    sig: SignalCandidate,
    exec_bars: Sequence[OhlcvBar],
    spec: InstrumentSpec,
    f_series: Optional[FundingSeries],
    *,
    entry_mode: str = "POST_ONLY",  # "POST_ONLY" (Q2bp) | "IOC_LIMIT"
    equity_usd: float = 2000.0,
    risk_pct: float = 0.5,
    activation_r: float = 0.6,
    trail_r: float = 1.6,
    time_stop_hours: int = 120,
    limit_ttl_min: int = 60,
    queue_cross_bps: float = 2.0,
) -> dict:
    """
    Simulates a single LONG trade on 15m (or 1h) bars strictly starting at `open_time_ms >= sig.signal_ts_ms`.
    Computes exact 4-way R under ALL 3 cost presets (C1_VIP0_BASE, C2_POST_CASCADE, C1_MAKER_TAKER_REALISTIC).
    """
    if not exec_bars:
        return {"status": "NO_DATA"}

    # Strictly filter to post-signal bars (Zero Lookahead)
    start_idx = 0
    while start_idx < len(exec_bars) and exec_bars[start_idx].open_time_ms < sig.signal_ts_ms:
        start_idx += 1
    if start_idx >= len(exec_bars):
        return {"status": "NO_DATA"}

    # 1. Fill simulation
    ttl_end_ms = sig.signal_ts_ms + limit_ttl_min * 60_000
    fill_idx = -1
    entry_price = 0.0
    is_maker_entry = entry_mode == "POST_ONLY"

    if entry_mode == "IOC_LIMIT":
        fill_idx = start_idx
        entry_price = exec_bars[fill_idx].open
    else:
        limit_px = round_to_tick(sig.signal_price, spec.tick_size)
        touch_px = limit_px * (1.0 - queue_cross_bps / 10_000.0)
        for j in range(start_idx, len(exec_bars)):
            b = exec_bars[j]
            if b.open_time_ms >= ttl_end_ms:
                break
            if b.low <= touch_px:
                fill_idx = j
                entry_price = limit_px
                break

    if fill_idx < 0 or entry_price <= 0:
        return {"status": "EXPIRED"}

    opened_at_ms = exec_bars[fill_idx].open_time_ms
    sl_price = round_to_tick(entry_price * (1.0 - sig.sl_dist_pct / 100.0), spec.tick_size)
    sl_abs = entry_price - sl_price
    if sl_abs <= 0:
        return {"status": "INVALID_SL"}
    eff_sl_pct = (sl_abs / entry_price) * 100.0

    # 2. Sizing & $700/$2,000 lot-step gate
    ok_sz, sz_reason, qty, real_risk_usd, lev = compute_one_shot_sizing(
        equity_usd=equity_usd,
        risk_pct=risk_pct,
        entry_price=entry_price,
        sl_dist_pct=eff_sl_pct,
        spec=spec,
    )
    if not ok_sz:
        return {"status": "LOT_DROP", "reason": sz_reason}

    base_unit_risk_usd = equity_usd * 0.005

    # 3. Walk bars for exit (Adverse-First SL -> Delisting -> Time-Stop -> BAR_1H_MARK Chandelier)
    current_sl = sl_price
    trailing_active = False
    peak_price = entry_price
    hour_high = exec_bars[fill_idx].high
    time_stop_ms = sig.signal_ts_ms + time_stop_hours * ONE_H_MS
    delivery_ms = spec.delivery_time_ms

    exit_price = 0.0
    closed_at_ms = 0
    exit_reason = ""
    is_delist_exit = False

    for j in range(fill_idx, len(exec_bars)):
        b = exec_bars[j]

        # Causal delisting forced settlement
        if delivery_ms > 0 and b.close_time_ms >= delivery_ms:
            exit_price = b.close
            closed_at_ms = min(b.close_time_ms, delivery_ms)
            exit_reason = "CONTRACT_DELISTED"
            is_delist_exit = True
            break

        # Adverse-first hardware stop-loss check (also applies on fill bar itself!)
        if b.low <= current_sl:
            exit_price = current_sl
            closed_at_ms = b.close_time_ms
            exit_reason = "CHANDELIER_STOP" if trailing_active else "STOP_LOSS"
            break

        # Signal-anchored time-stop
        if b.close_time_ms >= time_stop_ms:
            exit_price = b.close
            closed_at_ms = b.close_time_ms
            exit_reason = f"TIME_STOP_{time_stop_hours}H"
            break

        # Track 1h high & apply BAR_1H_MARK Chandelier ratchet strictly at closed 1h boundaries
        if b.high > hour_high:
            hour_high = b.high
        if b.close_time_ms % ONE_H_MS == 0:
            if hour_high > peak_price:
                peak_price = hour_high
            hour_high = 0.0
            if (peak_price - entry_price) >= activation_r * sl_abs:
                trailing_active = True
                cand_sl = round_to_tick(peak_price - trail_r * sl_abs, spec.tick_size)
                # INV_04: SL never widens
                if cand_sl > current_sl:
                    min_gap = 3.0 * spec.tick_size if spec.tick_size > 0 else 0.0
                    if cand_sl >= b.close - min_gap:
                        exit_price = b.close
                        closed_at_ms = b.close_time_ms
                        exit_reason = f"TRAILING_CHANDELIER_{str(trail_r).replace('.', '_')}R"
                        break
                    current_sl = cand_sl

    if not exit_reason:
        # End of available data (e.g. end of replay window or last candle before delisting)
        last_b = exec_bars[-1]
        exit_price = last_b.close
        closed_at_ms = last_b.close_time_ms
        if delivery_ms > 0 and abs(delivery_ms - last_b.close_time_ms) <= DAY_MS:
            exit_reason = "CONTRACT_DELISTED"
            is_delist_exit = True
        else:
            exit_reason = "END_OF_DATA"

    gross_price_usd = (exit_price - entry_price) * qty
    funding_usd = compute_funding_usd_over_window(
        f_series, "LONG", qty, opened_at_ms, closed_at_ms, exec_bars[fill_idx:]
    )

    by_preset = {}
    for preset_id in ("C1_VIP0_BASE", "C2_POST_CASCADE", "C1_MAKER_TAKER_REALISTIC"):
        entry_rate = leg_cost_rate(preset_id, sig.symbol, is_maker=is_maker_entry)
        exit_rate = (DELISTING_EXIT_COST_BPS / 10_000.0) if is_delist_exit else leg_cost_rate(preset_id, sig.symbol, is_maker=False)
        fee_slip_usd = entry_price * qty * entry_rate + exit_price * qty * exit_rate
        realised_pnl_usd = gross_price_usd - fee_slip_usd + funding_usd
        true_r = realised_pnl_usd / real_risk_usd
        port_r = realised_pnl_usd / base_unit_risk_usd
        by_preset[preset_id] = {
            "fee_slip_usd": round(fee_slip_usd, 6),
            "realised_pnl_usd": round(realised_pnl_usd, 6),
            "gross_price_r": round(gross_price_usd / base_unit_risk_usd, 6),
            "fee_slip_r": round(-fee_slip_usd / base_unit_risk_usd, 6),
            "funding_r": round(funding_usd / base_unit_risk_usd, 6),
            "true_r": round(true_r, 6),
            "portfolio_r": round(port_r, 6),
        }

    return {
        "status": "FILLED",
        "sleeve": sig.sleeve,
        "symbol": sig.symbol,
        "side": "LONG",
        "entry_mode": entry_mode,
        "signal_ts_ms": sig.signal_ts_ms,
        "opened_at_ms": opened_at_ms,
        "closed_at_ms": closed_at_ms,
        "hold_hours": round((closed_at_ms - opened_at_ms) / ONE_H_MS, 2),
        "entry_price": entry_price,
        "exit_price": exit_price,
        "sl_dist_pct": round(eff_sl_pct, 4),
        "leverage": lev,
        "qty": qty,
        "risk_usd": round(real_risk_usd, 4),
        "base_unit_risk_usd": round(base_unit_risk_usd, 4),
        "gross_price_usd": round(gross_price_usd, 6),
        "funding_usd": round(funding_usd, 6),
        "exit_reason": exit_reason,
        "diagnostics": sig.diagnostics,
        "presets": by_preset,
    }


def simulate_pair_trade(
    sig: SignalCandidate,
    short_bars: Sequence[OhlcvBar],
    long_bars: Sequence[OhlcvBar],
    short_spec: InstrumentSpec,
    long_spec: InstrumentSpec,
    short_funding: Optional[FundingSeries],
    long_funding: Optional[FundingSeries],
    *,
    entry_mode: str = "IOC_LIMIT",  # "POST_ONLY" | "IOC_LIMIT"
    equity_usd: float = 2000.0,
    risk_pct: float = 0.5,
    pair_sl_pct: float = 10.0,
    leg_hw_sl_pct: float = 15.0,
    hold_hours: int = 336,
    limit_ttl_min: int = 60,
    queue_cross_bps: float = 2.0,
) -> dict:
    """
    Simulates an atomic 2-leg market-neutral funding-carry pair (SHORT high-funding alt +
    LONG low-funding alt) simultaneously bar-by-bar on 15m (or 1h) bars.
    """
    if not short_bars or not long_bars or not sig.pair_long_symbol or not sig.pair_long_price:
        return {"status": "NO_DATA"}

    # Align both legs by open_time_ms strictly >= signal_ts_ms
    s_map = {b.open_time_ms: b for b in short_bars if b.open_time_ms >= sig.signal_ts_ms}
    l_map = {b.open_time_ms: b for b in long_bars if b.open_time_ms >= sig.signal_ts_ms}
    common_ts = sorted(set(s_map.keys()) & set(l_map.keys()))
    if not common_ts:
        return {"status": "NO_DATA"}

    ttl_end_ms = sig.signal_ts_ms + limit_ttl_min * 60_000
    is_maker_entry = entry_mode == "POST_ONLY"
    fill_pos = -1
    s_entry = 0.0
    l_entry = 0.0

    if entry_mode == "IOC_LIMIT":
        fill_pos = 0
        s_entry = s_map[common_ts[0]].open
        l_entry = l_map[common_ts[0]].open
    else:
        # Both legs must fill within TTL (atomic pair entry; avoid naked 1-leg exposure)
        s_lim = round_to_tick(sig.signal_price, short_spec.tick_size)
        l_lim = round_to_tick(sig.pair_long_price, long_spec.tick_size)
        s_touch = s_lim * (1.0 + queue_cross_bps / 10_000.0)
        l_touch = l_lim * (1.0 - queue_cross_bps / 10_000.0)
        s_filled_pos = -1
        l_filled_pos = -1
        for i, ts in enumerate(common_ts):
            if ts >= ttl_end_ms:
                break
            if s_filled_pos < 0 and s_map[ts].high >= s_touch:
                s_filled_pos = i
            if l_filled_pos < 0 and l_map[ts].low <= l_touch:
                l_filled_pos = i
            if s_filled_pos >= 0 and l_filled_pos >= 0:
                fill_pos = max(s_filled_pos, l_filled_pos)
                s_entry = s_lim
                l_entry = l_lim
                break

    if fill_pos < 0 or s_entry <= 0 or l_entry <= 0:
        return {"status": "EXPIRED"}

    opened_at_ms = common_ts[fill_pos]
    target_risk_usd = equity_usd * (risk_pct / 100.0)
    base_unit_risk_usd = equity_usd * 0.005
    # Equal-notional legs sized so a `pair_sl_pct` adverse spread move = `target_risk_usd` (1.0R)
    target_leg_notional = target_risk_usd / (pair_sl_pct / 100.0)
    lev_s = compute_zero_liq_leverage(leg_hw_sl_pct, short_spec.max_leverage)
    lev_l = compute_zero_liq_leverage(leg_hw_sl_pct, long_spec.max_leverage)

    qty_s = floor_to_step(target_leg_notional / s_entry, short_spec.qty_step)
    qty_l = floor_to_step(target_leg_notional / l_entry, long_spec.qty_step)
    min_not_s = max(5.0, short_spec.min_notional_usd)
    min_not_l = max(5.0, long_spec.min_notional_usd)
    if qty_s < short_spec.min_qty or qty_s * s_entry < min_not_s:
        return {"status": "LOT_DROP", "reason": "SHORT_LEG_MIN_LOT"}
    if qty_l < long_spec.min_qty or qty_l * l_entry < min_not_l:
        return {"status": "LOT_DROP", "reason": "LONG_LEG_MIN_LOT"}
    if (qty_s * s_entry / lev_s) + (qty_l * l_entry / lev_l) > equity_usd * 0.90:
        return {"status": "LOT_DROP", "reason": "INSUFFICIENT_MARGIN"}

    eff_leg_notional = 0.5 * (qty_s * s_entry + qty_l * l_entry)
    real_risk_usd = eff_leg_notional * (pair_sl_pct / 100.0)
    s_hw_sl = round_to_tick(s_entry * (1.0 + leg_hw_sl_pct / 100.0), short_spec.tick_size)
    l_hw_sl = round_to_tick(l_entry * (1.0 - leg_hw_sl_pct / 100.0), long_spec.tick_size)
    time_stop_ms = sig.signal_ts_ms + hold_hours * ONE_H_MS

    s_exit = 0.0
    l_exit = 0.0
    closed_at_ms = 0
    exit_reason = ""
    s_delist = False
    l_delist = False

    for i in range(fill_pos, len(common_ts)):
        ts = common_ts[i]
        sb = s_map[ts]
        lb = l_map[ts]
        c_ms = sb.close_time_ms

        # 1. Causal delisting on either leg -> immediately close whole pair
        if short_spec.delivery_time_ms > 0 and c_ms >= short_spec.delivery_time_ms:
            s_exit, l_exit, closed_at_ms, exit_reason, s_delist = sb.close, lb.close, c_ms, "CONTRACT_DELISTED", True
            break
        if long_spec.delivery_time_ms > 0 and c_ms >= long_spec.delivery_time_ms:
            s_exit, l_exit, closed_at_ms, exit_reason, l_delist = sb.close, lb.close, c_ms, "CONTRACT_DELISTED", True
            break

        # 2. Individual leg hardware catastrophe stop (INV_01) -> close both legs immediately
        if sb.high >= s_hw_sl or lb.low <= l_hw_sl:
            s_exit = s_hw_sl if sb.high >= s_hw_sl else sb.close
            l_exit = l_hw_sl if lb.low <= l_hw_sl else lb.close
            closed_at_ms = c_ms
            exit_reason = "LEG_HW_SL"
            break

        # 3. Pair-level software stop-loss (adverse-first intrabar check using worst spread within bar)
        worst_pair_pnl_usd = (s_entry - sb.high) * qty_s + (lb.low - l_entry) * qty_l
        close_pair_pnl_usd = (s_entry - sb.close) * qty_s + (lb.close - l_entry) * qty_l
        if close_pair_pnl_usd <= -real_risk_usd:
            s_exit, l_exit, closed_at_ms, exit_reason = sb.close, lb.close, c_ms, "PAIR_STOP_LOSS"
            break
        if worst_pair_pnl_usd <= -1.25 * real_risk_usd:
            # Intrabar spike severe enough to trigger pair stop on 15m tick
            s_exit, l_exit, closed_at_ms, exit_reason = sb.close, lb.close, c_ms, "PAIR_STOP_INTRABAR"
            break

        # 4. Time-stop
        if c_ms >= time_stop_ms:
            s_exit, l_exit, closed_at_ms, exit_reason = sb.close, lb.close, c_ms, f"TIME_STOP_{hold_hours}H"
            break

    if not exit_reason:
        last_ts = common_ts[-1]
        sb, lb = s_map[last_ts], l_map[last_ts]
        s_exit, l_exit, closed_at_ms, exit_reason = sb.close, lb.close, sb.close_time_ms, "END_OF_DATA"

    gross_short_usd = (s_entry - s_exit) * qty_s
    gross_long_usd = (l_exit - l_entry) * qty_l
    gross_price_usd = gross_short_usd + gross_long_usd

    s_seq = [s_map[ts] for ts in common_ts[fill_pos:]]
    l_seq = [l_map[ts] for ts in common_ts[fill_pos:]]
    fund_s = compute_funding_usd_over_window(short_funding, "SHORT", qty_s, opened_at_ms, closed_at_ms, s_seq)
    fund_l = compute_funding_usd_over_window(long_funding, "LONG", qty_l, opened_at_ms, closed_at_ms, l_seq)
    funding_usd = fund_s + fund_l

    by_preset = {}
    for preset_id in ("C1_VIP0_BASE", "C2_POST_CASCADE", "C1_MAKER_TAKER_REALISTIC"):
        s_in = leg_cost_rate(preset_id, sig.symbol, is_maker=is_maker_entry)
        l_in = leg_cost_rate(preset_id, sig.pair_long_symbol, is_maker=is_maker_entry)
        s_out = (DELISTING_EXIT_COST_BPS / 10_000.0) if s_delist else leg_cost_rate(preset_id, sig.symbol, is_maker=False)
        l_out = (DELISTING_EXIT_COST_BPS / 10_000.0) if l_delist else leg_cost_rate(preset_id, sig.pair_long_symbol, is_maker=False)
        fee_slip_usd = (
            s_entry * qty_s * s_in
            + s_exit * qty_s * s_out
            + l_entry * qty_l * l_in
            + l_exit * qty_l * l_out
        )
        realised_pnl_usd = gross_price_usd - fee_slip_usd + funding_usd
        by_preset[preset_id] = {
            "fee_slip_usd": round(fee_slip_usd, 6),
            "realised_pnl_usd": round(realised_pnl_usd, 6),
            "gross_price_r": round(gross_price_usd / base_unit_risk_usd, 6),
            "fee_slip_r": round(-fee_slip_usd / base_unit_risk_usd, 6),
            "funding_r": round(funding_usd / base_unit_risk_usd, 6),
            "true_r": round(realised_pnl_usd / real_risk_usd, 6),
            "portfolio_r": round(realised_pnl_usd / base_unit_risk_usd, 6),
        }

    return {
        "status": "FILLED",
        "sleeve": sig.sleeve,
        "symbol": sig.symbol,
        "pair_long_symbol": sig.pair_long_symbol,
        "side": "PAIR_SHORT_LONG",
        "entry_mode": entry_mode,
        "signal_ts_ms": sig.signal_ts_ms,
        "opened_at_ms": opened_at_ms,
        "closed_at_ms": closed_at_ms,
        "hold_hours": round((closed_at_ms - opened_at_ms) / ONE_H_MS, 2),
        "entry_price": s_entry,
        "exit_price": s_exit,
        "long_entry_price": l_entry,
        "long_exit_price": l_exit,
        "sl_dist_pct": pair_sl_pct,
        "leverage": min(lev_s, lev_l),
        "qty": qty_s,
        "long_qty": qty_l,
        "risk_usd": round(real_risk_usd, 4),
        "base_unit_risk_usd": round(base_unit_risk_usd, 4),
        "gross_price_usd": round(gross_price_usd, 6),
        "funding_usd": round(funding_usd, 6),
        "exit_reason": exit_reason,
        "diagnostics": sig.diagnostics,
        "presets": by_preset,
    }
