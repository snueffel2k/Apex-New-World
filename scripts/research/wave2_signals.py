#!/usr/bin/env python3
"""
Apex v8.0-LEAN — Sleeve-3 Discovery Wave 2 (K=11, 12): Pure Causal Signal, Spot-Overlay & Execution Engine
===========================================================================================================
Zero-dependency Python 3.9+ library implementing the frozen Phase-0 pre-registered specifications
(`docs/research/2026-12-30-sleeve3-wave2-preregistration.md`):
  - H-S3-4 (K=11): Regime-switched 1x BTC Spot Bull-Core Overlay (30% equity allocation,
                   daily 00:00 UTC check: entry all40BullShare > 0.55 & BTC > EMA480(1h),
                   exit all40BullShare < 0.45, 0 bps funding, Daily MtM + UTA ISOLATED_MARGIN
                   free-margin verification + joint 25% DD kill-switch + Perp-only SAFE-04 -4.0R).
  - H-S3-5 (K=12): Majors-Only Slow Pullback (BTCUSDT / ETHUSDT / SOLUSDT Linear Perp,
                   1D Close > EMA50_1D + 4h Wilder RSI(14) 3-bar dip <= 35 + green reclaim with
                   rising RSI, all40BullShare > 0.40, funding <= +3 bps & M-15 > 120m,
                   SL 2.0*ATR14(4h) [1.5%, 6.0%], Chandelier 0.6R/1.6R, 96h Time-Stop,
                   15m Q2bp adverse-first execution, SUBORDINATE_5 s3_max_slots=1).

Strict Invariants:
  1. Zero Lookahead: Every evaluator filters strictly to `close_time_ms <= signal_ts_ms` and
     `ts_ms <= signal_ts_ms`. Future bar/funding/delisting mutations leave outputs bit-identical.
  2. Exact Indicator Parity: `compute_ema_series` matches `src/server/quant/indicators.ts:computeEmaSeries`
     (SMA-seeded); Wilder ATR(14) and Wilder RSI(14) match TradingView `ta.atr` / `ta.rsi`.
  3. Exact UTA Margin & Cost Parity: Mirrors `src/server/execution/safetyKernel.ts` (M-20 leverage
     `floor(55 / slDistPct)`, `requiredMargin = notional/lev + notional*0.0015`) and Bybit VIP-0
     Spot fees (C1 24 bps, C2 40 bps, REALISTIC 20 bps RT; 0 bps funding).
"""

import bisect
import collections
import datetime
import math
import os
import sys
from dataclasses import dataclass
from typing import Dict, List, Optional, Sequence, Tuple

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from sleeve_evaluation_template import (
    block_bootstrap_dd25_prob,
    equity_drawdown_stats,
    ms_to_utc_date,
    newey_west_hac_t,
    pearson_corr,
    profit_factor,
    psr_dsr_stats,
)
from wave1_signals import (
    DAY_MS,
    FIFTEEN_M_MS,
    FOUR_H_MS,
    ONE_H_MS,
    FundingSeries,
    InstrumentSpec,
    OhlcvBar,
    SignalCandidate,
    causal_funding_snapshot,
    compute_one_shot_sizing,
    compute_wilder_atr_at,
    compute_zero_liq_leverage,
    find_last_closed_idx,
    floor_to_step,
    simulate_single_leg_trade,
)

# ============================================================================
# FROZEN WAVE-2 PARAMETER DEFAULTS (Phase-0 Pre-Registration)
# ============================================================================

SPOT_COST_RT_BPS: Dict[str, float] = {
    "C1_VIP0_BASE": 24.0,              # 10 bp VIP-0 Spot + 2 bp slip per leg = 24 bps RT
    "C2_POST_CASCADE": 40.0,           # Stress 20 bps per leg = 40 bps RT
    "C1_MAKER_TAKER_REALISTIC": 20.0,  # Pure Bybit VIP-0 Spot 10 bp + 10 bp = 20 bps RT
}

SPOT_BTC_QTY_STEP = 0.000001  # Bybit Spot BTCUSDT basePrecision
SPOT_BTC_MIN_NOTIONAL_USD = 5.0

DEFAULT_HS3_4_PARAMS: Dict[str, object] = {
    "spot_weight": 0.30,
    "entry_breadth": 0.55,
    "exit_breadth": 0.45,
    "btc_ema_1h_period": 480,  # Exact breadthEngine.ts BREADTH_EMA_LENGTH (20d on 1h)
    "require_btc_ema": True,
}

DEFAULT_HS3_5_PARAMS: Dict[str, object] = {
    "majors": ("BTCUSDT", "ETHUSDT", "SOLUSDT"),
    "min_all40_bull_share": 0.40,
    "ema_daily_period": 50,
    "rsi_period_4h": 14,
    "rsi_oversold_4h": 35.0,
    "dip_lookback_bars": 3,
    "max_funding_8h_bps": 3.0,
    "sl_atr_mult": 2.0,
    "sl_min_pct": 1.5,
    "sl_max_pct": 6.0,
    "activation_r": 0.6,
    "trail_r": 1.6,
    "time_stop_hours": 96,
    "limit_ttl_min": 60,
}


# ============================================================================
# STRICTLY CAUSAL INDICATOR MATH (1:1 PARITY WITH indicators.ts)
# ============================================================================

def compute_ema_series(values: Sequence[float], length: int) -> List[Optional[float]]:
    """
    Exact Python port of `src/server/quant/indicators.ts:computeEmaSeries`.
    Seeds with SMA of the first `length` consecutive finite values, then applies
    `alpha * v + (1 - alpha) * prev` where `alpha = 2 / (length + 1)`.
    """
    n = len(values)
    out: List[Optional[float]] = [None] * n
    if length <= 0 or n < length:
        return out

    alpha = 2.0 / (length + 1.0)
    seeded = False
    prev = 0.0
    consec_valid = 0
    seed_sum = 0.0

    for i in range(n):
        v = values[i]
        if not math.isfinite(v):
            if not seeded:
                consec_valid = 0
                seed_sum = 0.0
            else:
                out[i] = prev
            continue
        if not seeded:
            seed_sum += v
            consec_valid += 1
            if consec_valid == length:
                prev = seed_sum / length
                out[i] = prev
                seeded = True
        else:
            prev = alpha * v + (1.0 - alpha) * prev
            out[i] = prev
    return out


def compute_wilder_rsi_series(closes: Sequence[float], period: int = 14) -> List[Optional[float]]:
    """
    Strictly causal Wilder RSI(period) matching TradingView `ta.rsi(close, period)`.
    `out[i]` depends ONLY on `closes[0..i]`.
    """
    n = len(closes)
    out: List[Optional[float]] = [None] * n
    if period <= 0 or n <= period:
        return out

    gains: List[float] = []
    losses: List[float] = []
    for i in range(1, n):
        c0 = closes[i - 1]
        c1 = closes[i]
        if not (math.isfinite(c0) and math.isfinite(c1)):
            gains.append(0.0)
            losses.append(0.0)
        else:
            d = c1 - c0
            gains.append(d if d > 0.0 else 0.0)
            losses.append(-d if d < 0.0 else 0.0)

    avg_gain = sum(gains[:period]) / period
    avg_loss = sum(losses[:period]) / period

    def _rsi_from(ag: float, al: float) -> float:
        if al <= 1e-18:
            return 100.0 if ag > 1e-18 else 50.0
        rs = ag / al
        return 100.0 - (100.0 / (1.0 + rs))

    out[period] = _rsi_from(avg_gain, avg_loss)
    for j in range(period, len(gains)):
        avg_gain = (avg_gain * (period - 1) + gains[j]) / period
        avg_loss = (avg_loss * (period - 1) + losses[j]) / period
        out[j + 1] = _rsi_from(avg_gain, avg_loss)

    return out


# ============================================================================
# H-S3-4 (K=11): REGIME-SWITCHED 1x BTC SPOT BULL-CORE OVERLAY
# ============================================================================

@dataclass(frozen=True)
class BasePerpEvent:
    trade_id: str
    sleeve: str
    symbol: str
    side: str
    opened_at_ms: int
    closed_at_ms: int
    sl_dist_pct: float
    leverage: int
    port_r: float
    raw_realised_pnl_usd: Optional[float] = None


def evaluate_hs3_4_decision_causal(
    decision_ts_ms: int,
    is_long: bool,
    all40_bull_share: Optional[float],
    btc_bars_1h: Sequence[OhlcvBar],
    params: Optional[Dict[str, object]] = None,
    *,
    precomputed_ema480: Optional[Sequence[Optional[float]]] = None,
) -> Tuple[str, Dict[str, Optional[float]]]:
    """
    Strictly causal daily 00:00 UTC Spot-Overlay decision.
    Uses ONLY 1h BTC bars with `close_time_ms <= decision_ts_ms`.

    Returns `(action, diag)` where `action` is `'ENTER_LONG' | 'EXIT_FLAT' | 'HOLD'`.
    """
    p = DEFAULT_HS3_4_PARAMS if params is None else {**DEFAULT_HS3_4_PARAMS, **params}
    entry_b = float(p["entry_breadth"])
    exit_b = float(p["exit_breadth"])
    ema_len = int(p["btc_ema_1h_period"])
    req_ema = bool(p["require_btc_ema"])

    diag: Dict[str, Optional[float]] = {
        "all40_bull_share": all40_bull_share,
        "btc_close": None,
        "btc_ema480": None,
    }
    if all40_bull_share is None or not math.isfinite(all40_bull_share):
        return "HOLD", diag

    idx = find_last_closed_idx(btc_bars_1h, decision_ts_ms)
    if idx < 0 or decision_ts_ms - btc_bars_1h[idx].close_time_ms > DAY_MS:
        return "HOLD", diag

    btc_close = btc_bars_1h[idx].close
    diag["btc_close"] = btc_close

    btc_ema: Optional[float] = None
    if req_ema:
        if precomputed_ema480 is not None and idx < len(precomputed_ema480):
            btc_ema = precomputed_ema480[idx]
        else:
            # Strictly slice prefix up to `idx` (Zero Lookahead)
            closes_prefix = [btc_bars_1h[k].close for k in range(idx + 1)]
            ema_series = compute_ema_series(closes_prefix, ema_len)
            btc_ema = ema_series[idx] if idx < len(ema_series) else None
        diag["btc_ema480"] = btc_ema

    if not is_long:
        if all40_bull_share > entry_b:
            if not req_ema or (btc_ema is not None and math.isfinite(btc_ema) and btc_close > btc_ema):
                return "ENTER_LONG", diag
        return "HOLD", diag

    # Currently LONG -> exit strictly on hysteresis breach
    if all40_bull_share < exit_b:
        return "EXIT_FLAT", diag
    return "HOLD", diag


def compute_perp_required_margin_usd(
    equity_usd: float,
    sl_dist_pct: float,
    risk_pct: float = 0.5,
    max_leverage: float = 10.0,
) -> float:
    """
    Exact `src/server/execution/safetyKernel.ts:250` isolated margin formula:
      notional = (equity * risk_pct/100) / (sl_dist_pct/100)
      leverage = floor(55 / sl_dist_pct) clamped to [1, max_leverage]
      requiredMarginUsd = notional / leverage + notional * 0.0015
    """
    safe_sl = max(1.0, sl_dist_pct) if (math.isfinite(sl_dist_pct) and sl_dist_pct > 0) else 1.0
    target_risk = max(0.0, equity_usd * (risk_pct / 100.0))
    notional = target_risk / (safe_sl / 100.0)
    lev = compute_zero_liq_leverage(safe_sl, max_leverage)
    return notional / lev + notional * 0.0015


def simulate_spot_overlay_coupled(
    *,
    dates_utc: Sequence[str],
    btc_daily_by_date: Dict[str, OhlcvBar],
    btc_bars_1h: Sequence[OhlcvBar],
    all40_by_date: Dict[str, float],
    base_trades: Optional[Sequence[BasePerpEvent]] = None,
    base_daily_ret_by_date: Optional[Dict[str, float]] = None,
    base_margin_trades: Optional[Sequence[BasePerpEvent]] = None,
    params: Optional[Dict[str, object]] = None,
    preset_id: str = "C1_VIP0_BASE",
    initial_equity_usd: float = 2000.0,
    overlay_mode: str = "REGIME",  # "REGIME" | "BUY_AND_HOLD" | "NONE"
    shared_4r_cap: bool = False,   # False = Perp-only -4.0R (primary); True = Shared -4.0R stress
    trial_k: int = 11,
    boot_iters: int = 10_000,
    use_exact_base_pnl_when_none: bool = True,
) -> dict:
    """
    Joint Daily-MtM + UTA ISOLATED_MARGIN Free-Margin + SAFE-04 Portfolio Simulator for H-S3-4.

    Supports two base-coupling modes:
      - Trade-event mode (`base_trades` provided, used for exact C1 $2,000 & $700):
        Every v8.0-LEAN Perp trade is processed chronologically with exact UTA free-margin
        verification (`cash_usdt - open_perp_margins >= required_margin`), Perp-only (or shared)
        SAFE-04 -4.0R 24h cap, and joint 25% total-equity DD kill-switch.
      - Daily-return mode (`base_trades is None`, `base_daily_ret_by_date` provided, used for
        C2 / REALISTIC where only daily baseline CSVs exist):
        Applies exact base daily return to total equity (halted on 25% DD kill-switch) AND
        still verifies UTA free-margin headroom over `base_margin_trades` intervals.
    """
    p = DEFAULT_HS3_4_PARAMS if params is None else {**DEFAULT_HS3_4_PARAMS, **params}
    spot_weight = 0.0 if overlay_mode == "NONE" else float(p["spot_weight"])
    ema_len = int(p["btc_ema_1h_period"])
    spot_rt_bps = SPOT_COST_RT_BPS[preset_id]
    spot_leg_fee = (spot_rt_bps * 0.5) / 10_000.0

    # Precompute causal BTC 1h EMA480 once (each index i uses strictly bars[0..i])
    btc_1h_closes = [b.close for b in btc_bars_1h]
    btc_1h_ema480 = compute_ema_series(btc_1h_closes, ema_len) if btc_bars_1h else []
    btc_1h_close_times = [b.close_time_ms for b in btc_bars_1h]

    def btc_mark_at(ts_ms: int, fallback: float) -> float:
        if not btc_1h_close_times:
            return fallback
        idx = bisect.bisect_right(btc_1h_close_times, ts_ms) - 1
        return btc_bars_1h[idx].close if idx >= 0 else fallback

    # Group base trades by UTC open date if event mode
    trade_mode = base_trades is not None
    exact_none_mode = trade_mode and overlay_mode == "NONE" and use_exact_base_pnl_when_none
    entries_by_date: Dict[str, List[BasePerpEvent]] = collections.defaultdict(list)
    if base_trades:
        for tr in sorted(base_trades, key=lambda t: (t.opened_at_ms, t.trade_id)):
            entries_by_date[ms_to_utc_date(tr.opened_at_ms)].append(tr)

    # For daily-return mode (C2 / REALISTIC), also audit UTA margin intervals if supplied
    margin_entries_by_date: Dict[str, List[BasePerpEvent]] = collections.defaultdict(list)
    if not trade_mode and base_margin_trades:
        for tr in sorted(base_margin_trades, key=lambda t: (t.opened_at_ms, t.trade_id)):
            margin_entries_by_date[ms_to_utc_date(tr.opened_at_ms)].append(tr)

    # Account state (strictly conserving: total_equity = cash_usdt + spot_qty * mark_price)
    cash_usdt = float(initial_equity_usd)
    spot_qty = 0.0
    peak_equity = float(initial_equity_usd)
    kill_switch_halted = False
    kill_switch_date: Optional[str] = None
    max_intraday_dd_pct = 0.0

    # Active open perp positions: (BasePerpEvent, required_margin_usd, open_eq_usd)
    open_perps: List[Tuple[BasePerpEvent, float, float]] = []
    # Closed history for SAFE-04 24h cap: (closed_at_ms, pnl_usd, is_perp)
    closed_history: List[Tuple[int, float, bool]] = []

    # Spot roundtrip tracking
    active_spot: Optional[dict] = None
    spot_roundtrips: List[dict] = []
    spot_days_in_market = 0
    spot_total_fees_usd = 0.0
    spot_lot_drops = 0

    # Margin & rejection counters
    accepted_base = 0
    rej_base_margin = 0
    rej_base_safe04_24h = 0
    rej_base_safe04_dd = 0
    base_displaced_r = 0.0
    min_free_usdt_usd = float("inf")
    min_free_usdt_pct_eq = float("inf")
    max_open_perp_margin_pct_eq = 0.0

    # Daily output series
    daily_ret_dec: List[float] = []
    daily_spot_contrib_dec: List[float] = []
    daily_spot_standalone_ret_dec: List[float] = []
    daily_base_ret_dec: List[float] = []
    daily_port_r: List[float] = []
    daily_eq_curve: List[float] = []

    # Also track standalone 100%-notional and weight-scaled Spot-only equity
    spot_only_eq = float(initial_equity_usd)
    spot_only_cash = float(initial_equity_usd)
    spot_only_qty = 0.0

    def update_dd_and_ks(eq_val: float, date_str: str) -> bool:
        nonlocal peak_equity, kill_switch_halted, kill_switch_date, max_intraday_dd_pct
        if eq_val > peak_equity:
            peak_equity = eq_val
        if peak_equity > 0.0:
            dd = ((peak_equity - eq_val) / peak_equity) * 100.0
            if dd > max_intraday_dd_pct:
                max_intraday_dd_pct = dd
            if dd >= 25.0 and not kill_switch_halted:
                kill_switch_halted = True
                kill_switch_date = date_str
                return True
        return False

    def close_perps_up_to(ts_ms: int, date_str: str, fallback_btc: float) -> Tuple[float, float]:
        nonlocal cash_usdt
        closing = [item for item in open_perps if item[0].closed_at_ms <= ts_ms]
        if not closing:
            return 0.0, 0.0
        closing.sort(key=lambda item: (item[0].closed_at_ms, item[0].trade_id))
        still = [item for item in open_perps if item[0].closed_at_ms > ts_ms]
        open_perps.clear()
        open_perps.extend(still)

        sum_pnl = 0.0
        sum_r = 0.0
        for tr, _req_m, open_eq in closing:
            if exact_none_mode and tr.raw_realised_pnl_usd is not None:
                pnl_usd = tr.raw_realised_pnl_usd
            else:
                pnl_usd = tr.port_r * max(1e-6, open_eq * 0.005)
            cash_usdt += pnl_usd
            sum_pnl += pnl_usd
            sum_r += tr.port_r
            closed_history.append((tr.closed_at_ms, pnl_usd, True))
            cur_eq = cash_usdt + spot_qty * btc_mark_at(tr.closed_at_ms, fallback_btc)
            update_dd_and_ks(cur_eq, date_str)
        return sum_pnl, sum_r

    def check_safe04_at(now_ms: int, eq_now: float) -> Optional[str]:
        if kill_switch_halted:
            return "SAFE04_DD_KILL"
        cutoff = now_ms - DAY_MS
        base_unit = max(1e-6, eq_now * 0.005)
        rolling_r = 0.0
        for c_ms, pnl_usd, is_perp in reversed(closed_history):
            if c_ms < cutoff:
                break
            if c_ms <= now_ms and (is_perp or shared_4r_cap):
                rolling_r += pnl_usd / base_unit
        if round(rolling_r, 4) <= -4.0:
            return "SAFE04_24H_CAP"
        return None

    def liquidate_spot(px: float, ts_ms: int, date_str: str, reason: str) -> float:
        nonlocal cash_usdt, spot_qty, active_spot, spot_total_fees_usd
        if spot_qty <= 0.0:
            return 0.0
        exit_notional = spot_qty * px
        exit_fee = exit_notional * spot_leg_fee
        cash_usdt += exit_notional - exit_fee
        spot_total_fees_usd += exit_fee
        qty_closed = spot_qty
        spot_qty = 0.0

        net_usd = 0.0
        if active_spot is not None:
            gross_usd = (px - active_spot["entry_price"]) * qty_closed
            tot_fees = active_spot["entry_fee"] + exit_fee
            net_usd = gross_usd - tot_fees
            entry_eq = active_spot["entry_eq"]
            hold_days = max(1, int(round((ts_ms - active_spot["entry_ts_ms"]) / DAY_MS)))
            spot_roundtrips.append({
                "entry_date": active_spot["entry_date"],
                "exit_date": date_str,
                "entry_price": round(active_spot["entry_price"], 2),
                "exit_price": round(px, 2),
                "qty_btc": round(qty_closed, 6),
                "hold_days": hold_days,
                "gross_usd": round(gross_usd, 4),
                "fees_usd": round(tot_fees, 4),
                "net_usd": round(net_usd, 4),
                "asset_ret_pct": round(((px / active_spot["entry_price"]) - 1.0) * 100.0, 3),
                "port_r": round(net_usd / max(1e-6, entry_eq * 0.005), 4),
                "exit_reason": reason,
            })
            if shared_4r_cap:
                closed_history.append((ts_ms, net_usd, False))
            active_spot = None
        return -exit_fee

    last_sod_eq = float(initial_equity_usd)
    last_so_sod_eq = float(initial_equity_usd)

    for day_idx, d in enumerate(dates_utc):
        bar = btc_daily_by_date.get(d)
        if bar is None:
            raise ValueError(f"Missing BTC daily bar for {d}")
        day_start_ms = bar.open_time_ms
        day_end_ms = bar.close_time_ms
        open_px = bar.open
        low_px = bar.low
        close_px = bar.close

        # Capture start-of-day equity BEFORE any Day-d events (including exact 00:00:00 UTC closes!)
        # Note: open_px == previous day's close_px on continuous 24/7 crypto feeds.
        sod_eq = cash_usdt + spot_qty * open_px
        sod_spot_only_eq = spot_only_cash + spot_only_qty * open_px
        last_sod_eq = sod_eq
        last_so_sod_eq = sod_spot_only_eq

        # 1. Close any perps maturing at/before 00:00:00 UTC (belongs to Day d per ms_to_utc_date)
        day_base_pnl = 0.0
        day_base_r = 0.0
        if trade_mode:
            p_pnl, p_r = close_perps_up_to(day_start_ms, d, open_px)
            day_base_pnl += p_pnl
            day_base_r += p_r
        else:
            # Release completed margin audit intervals
            open_perps[:] = [item for item in open_perps if item[0].closed_at_ms > day_start_ms]

        eq_at_00_decision = cash_usdt + spot_qty * open_px

        # 2. Daily 00:00 UTC Spot regime decision
        if overlay_mode == "NONE" or spot_weight <= 0.0:
            action = "HOLD"
        elif kill_switch_halted:
            action = "EXIT_FLAT" if spot_qty > 0.0 else "HOLD"
        elif overlay_mode == "BUY_AND_HOLD":
            action = "ENTER_LONG" if (day_idx == 0 and spot_qty == 0.0) else "HOLD"
        else:
            action, _ = evaluate_hs3_4_decision_causal(
                decision_ts_ms=day_start_ms,
                is_long=(spot_qty > 0.0),
                all40_bull_share=all40_by_date.get(d),
                btc_bars_1h=btc_bars_1h,
                params=p,
                precomputed_ema480=btc_1h_ema480,
            )

        if action == "ENTER_LONG" and spot_qty == 0.0:
            used_perp_margin = sum(m for _, m, _ in open_perps)
            target_notional = spot_weight * eq_at_00_decision
            max_afford = max(0.0, (cash_usdt - used_perp_margin) / (1.0 + spot_leg_fee))
            alloc_notional = min(target_notional, max_afford)
            qty = floor_to_step(alloc_notional / open_px, SPOT_BTC_QTY_STEP)
            actual_notional = qty * open_px
            if qty > 0.0 and actual_notional >= SPOT_BTC_MIN_NOTIONAL_USD:
                entry_fee = actual_notional * spot_leg_fee
                cash_usdt -= actual_notional + entry_fee
                spot_qty = qty
                spot_total_fees_usd += entry_fee
                active_spot = {
                    "entry_date": d,
                    "entry_ts_ms": day_start_ms,
                    "entry_price": open_px,
                    "entry_fee": entry_fee,
                    "entry_eq": eq_at_00_decision,
                }
            else:
                spot_lot_drops += 1

            # Mirror on standalone Spot-only account
            so_target = spot_weight * sod_spot_only_eq
            so_qty = floor_to_step(so_target / open_px, SPOT_BTC_QTY_STEP)
            so_not = so_qty * open_px
            if so_qty > 0.0 and so_not >= SPOT_BTC_MIN_NOTIONAL_USD:
                so_fee = so_not * spot_leg_fee
                spot_only_cash -= so_not + so_fee
                spot_only_qty = so_qty

        elif action == "EXIT_FLAT" and spot_qty > 0.0:
            liquidate_spot(open_px, day_start_ms, d, "KILL_SWITCH" if kill_switch_halted else "REGIME_EXIT")
            if spot_only_qty > 0.0:
                so_exit = spot_only_qty * open_px
                spot_only_cash += so_exit - so_exit * spot_leg_fee
                spot_only_qty = 0.0

        # Track Spot exposure days
        if spot_qty > 0.0:
            spot_days_in_market += 1

        # 3. Intraday Perp entries & closes (exact UTA Free-Margin Gate!)
        if trade_mode:
            for tr in entries_by_date.get(d, ()):
                p_pnl, p_r = close_perps_up_to(tr.opened_at_ms, d, open_px)
                day_base_pnl += p_pnl
                day_base_r += p_r

                eq_now = cash_usdt + spot_qty * btc_mark_at(tr.opened_at_ms, open_px)
                safe_reason = check_safe04_at(tr.opened_at_ms, eq_now)
                if safe_reason is not None:
                    if safe_reason == "SAFE04_24H_CAP":
                        rej_base_safe04_24h += 1
                    else:
                        rej_base_safe04_dd += 1
                    base_displaced_r += tr.port_r
                    continue

                req_margin = compute_perp_required_margin_usd(eq_now, tr.sl_dist_pct, risk_pct=0.5)
                used_perp_margin = sum(m for _, m, _ in open_perps)
                free_usdt_before = cash_usdt - used_perp_margin
                free_after = free_usdt_before - req_margin
                if free_after < min_free_usdt_usd:
                    min_free_usdt_usd = free_after
                if eq_now > 0.0:
                    free_after_pct = (free_after / eq_now) * 100.0
                    if free_after_pct < min_free_usdt_pct_eq:
                        min_free_usdt_pct_eq = free_after_pct
                    tot_margin_pct = ((used_perp_margin + req_margin) / eq_now) * 100.0
                    if tot_margin_pct > max_open_perp_margin_pct_eq:
                        max_open_perp_margin_pct_eq = tot_margin_pct

                if free_usdt_before < req_margin:
                    rej_base_margin += 1
                    base_displaced_r += tr.port_r
                    continue

                accepted_base += 1
                open_perps.append((tr, req_margin, eq_now))

            # Close remaining perps maturing before end of UTC day
            p_pnl, p_r = close_perps_up_to(day_end_ms - 1, d, close_px)
            day_base_pnl += p_pnl
            day_base_r += p_r
        else:
            # Daily-return mode (C2 / REALISTIC) + exact UTA free-margin audit over margin_entries
            for tr in margin_entries_by_date.get(d, ()):
                open_perps[:] = [item for item in open_perps if item[0].closed_at_ms > tr.opened_at_ms]
                if kill_switch_halted:
                    rej_base_safe04_dd += 1
                    continue
                eq_now = cash_usdt + spot_qty * btc_mark_at(tr.opened_at_ms, open_px)
                req_margin = compute_perp_required_margin_usd(eq_now, tr.sl_dist_pct, risk_pct=0.5)
                used_perp_margin = sum(m for _, m, _ in open_perps)
                free_usdt_before = cash_usdt - used_perp_margin
                free_after = free_usdt_before - req_margin
                if free_after < min_free_usdt_usd:
                    min_free_usdt_usd = free_after
                if eq_now > 0.0:
                    free_after_pct = (free_after / eq_now) * 100.0
                    if free_after_pct < min_free_usdt_pct_eq:
                        min_free_usdt_pct_eq = free_after_pct
                    tot_margin_pct = ((used_perp_margin + req_margin) / eq_now) * 100.0
                    if tot_margin_pct > max_open_perp_margin_pct_eq:
                        max_open_perp_margin_pct_eq = tot_margin_pct
                if free_usdt_before < req_margin:
                    rej_base_margin += 1
                    continue
                accepted_base += 1
                open_perps.append((tr, req_margin, eq_now))

            if not kill_switch_halted and base_daily_ret_by_date is not None:
                r_b = base_daily_ret_by_date.get(d, 0.0)
                day_base_pnl = r_b * sod_eq
                cash_usdt += day_base_pnl
                day_base_r = day_base_pnl / max(1e-6, sod_eq * 0.005)

        # 4. Intraday worst-case BTC low DD check (adverse fill if 25% DD breached)
        if spot_qty > 0.0:
            intraday_low_eq = cash_usdt + spot_qty * low_px
            if update_dd_and_ks(intraday_low_eq, d):
                liquidate_spot(low_px, day_end_ms, d, "KILL_SWITCH_INTRADAY")

        # 5. End-of-Day MtM Valuation
        eod_eq = cash_usdt + spot_qty * close_px
        if update_dd_and_ks(eod_eq, d) and spot_qty > 0.0:
            liquidate_spot(close_px, day_end_ms, d, "KILL_SWITCH_EOD")
            eod_eq = cash_usdt

        day_total_pnl = eod_eq - sod_eq
        day_spot_pnl = day_total_pnl - day_base_pnl
        r_day = day_total_pnl / max(1e-6, sod_eq)
        daily_ret_dec.append(r_day)
        daily_spot_contrib_dec.append(day_spot_pnl / max(1e-6, sod_eq))
        daily_base_ret_dec.append(day_base_pnl / max(1e-6, sod_eq))
        daily_port_r.append(day_total_pnl / max(1e-6, sod_eq * 0.005))
        daily_eq_curve.append(eod_eq)

        # Standalone Spot-only daily return
        so_eod_eq = spot_only_cash + spot_only_qty * close_px
        daily_spot_standalone_ret_dec.append((so_eod_eq - sod_spot_only_eq) / max(1e-6, sod_spot_only_eq))
        spot_only_eq = so_eod_eq

    # Force-settle any remaining open Spot at final day's close for clean roundtrip accounting
    if spot_qty > 0.0 and dates_utc:
        last_d = dates_utc[-1]
        last_bar = btc_daily_by_date[last_d]
        liquidate_spot(last_bar.close, last_bar.close_time_ms, last_d, "END_OF_WINDOW")
        daily_eq_curve[-1] = cash_usdt
        adj_tot_pnl = cash_usdt - last_sod_eq
        daily_ret_dec[-1] = adj_tot_pnl / max(1e-6, last_sod_eq)
        daily_spot_contrib_dec[-1] = (adj_tot_pnl - daily_base_ret_dec[-1] * last_sod_eq) / max(1e-6, last_sod_eq)
        daily_port_r[-1] = adj_tot_pnl / max(1e-6, last_sod_eq * 0.005)
        if spot_only_qty > 0.0:
            so_last_exit = spot_only_qty * last_bar.close
            spot_only_cash += so_last_exit - so_last_exit * spot_leg_fee
            spot_only_qty = 0.0
            spot_only_eq = spot_only_cash
            daily_spot_standalone_ret_dec[-1] = (spot_only_eq - last_so_sod_eq) / max(1e-6, last_so_sod_eq)

    # Flush remaining open perps at end of window if any
    if trade_mode and open_perps and dates_utc:
        close_perps_up_to(10 ** 18, dates_utc[-1], btc_daily_by_date[dates_utc[-1]].close)

    # Portfolio statistics (using exact sleeve_evaluation_template.py v2 primitives!)
    n_days = len(dates_utc)
    years = max(1e-6, n_days / 365.25)
    st = psr_dsr_stats(daily_ret_dec, trial_k)
    hac_t = newey_west_hac_t(daily_ret_dec)
    max_dd, max_uw = equity_drawdown_stats(daily_ret_dec)
    g5 = block_bootstrap_dd25_prob(daily_ret_dec, iterations=boot_iters)
    final_eq = daily_eq_curve[-1] if daily_eq_curve else float(initial_equity_usd)
    total_ret_pct = ((final_eq / initial_equity_usd) - 1.0) * 100.0
    cagr_pct = (((final_eq / initial_equity_usd) ** (1.0 / years)) - 1.0) * 100.0 if final_eq > 0 else -100.0
    calmar = (cagr_pct / max_dd) if max_dd > 1e-9 else (99.0 if cagr_pct > 0 else 0.0)

    # Standalone Spot statistics
    st_spot = psr_dsr_stats(daily_spot_standalone_ret_dec, trial_k)
    dd_spot, uw_spot = equity_drawdown_stats(daily_spot_standalone_ret_dec)
    spot_tot_ret_pct = ((spot_only_eq / initial_equity_usd) - 1.0) * 100.0
    spot_r_vals = [rt["port_r"] for rt in spot_roundtrips]
    spot_ex_top3 = sum(sorted(spot_r_vals, reverse=True)[3:]) if len(spot_r_vals) > 3 else 0.0
    avg_hold_days = (sum(rt["hold_days"] for rt in spot_roundtrips) / len(spot_roundtrips)) if spot_roundtrips else 0.0
    trades_per_year = len(spot_roundtrips) / years
    corr_spot_vs_base = pearson_corr(daily_base_ret_dec, daily_spot_standalone_ret_dec)

    return {
        "overlay_mode": overlay_mode,
        "preset_id": preset_id,
        "spot_rt_bps": spot_rt_bps,
        "shared_4r_cap": shared_4r_cap,
        "initial_equity_usd": round(initial_equity_usd, 2),
        "final_equity_usd": round(final_eq, 2),
        "total_return_pct": round(total_ret_pct, 2),
        "cagr_pct": round(cagr_pct, 2),
        "calmar": round(calmar, 3),
        "net_port_r": round(sum(daily_port_r), 2),
        "sharpe": round(st["sharpe"], 3),
        "hac_t": round(hac_t, 3),
        "psr_pct": round(st["psr_pct"], 2),
        "dsr_pct": round(st["dsr_pct"], 2),
        "max_dd_pct": round(max_dd, 2),
        "max_intraday_dd_pct": round(max_intraday_dd_pct, 2),
        "max_uw_days": max_uw,
        "g5_dd25_pct": g5,
        "kill_switch_triggered": kill_switch_halted,
        "kill_switch_date": kill_switch_date,
        "accepted_base_trades": accepted_base,
        "base_rejected_margin": rej_base_margin,
        "base_rejected_safe04_24h": rej_base_safe04_24h,
        "base_rejected_safe04_dd": rej_base_safe04_dd,
        "base_displaced_total": rej_base_margin + rej_base_safe04_24h + rej_base_safe04_dd,
        "base_displaced_r": round(base_displaced_r, 2),
        "uta_margin_audit": {
            "min_free_usdt_usd": round(min_free_usdt_usd, 2) if math.isfinite(min_free_usdt_usd) else None,
            "min_free_usdt_pct_eq": round(min_free_usdt_pct_eq, 2) if math.isfinite(min_free_usdt_pct_eq) else None,
            "max_open_perp_margin_pct_eq": round(max_open_perp_margin_pct_eq, 2),
            "margin_blocks": rej_base_margin,
        },
        "spot_standalone": {
            "n_roundtrips": len(spot_roundtrips),
            "trades_per_year": round(trades_per_year, 2),
            "avg_hold_days": round(avg_hold_days, 1),
            "time_in_market_pct": round((spot_days_in_market / max(1, n_days)) * 100.0, 1),
            "total_return_pct": round(spot_tot_ret_pct, 2),
            "net_port_r": round(sum(spot_r_vals), 2),
            "pf": round(profit_factor(spot_r_vals), 3) if spot_r_vals else 0.0,
            "win_rate_pct": round((sum(1 for r in spot_r_vals if r > 0) / len(spot_r_vals)) * 100.0, 1) if spot_r_vals else 0.0,
            "ex_top3_net_r": round(spot_ex_top3, 2),
            "sharpe": round(st_spot["sharpe"], 3),
            "max_dd_pct": round(dd_spot, 2),
            "max_uw_days": uw_spot,
            "total_fees_usd": round(spot_total_fees_usd, 2),
            "spot_lot_drops": spot_lot_drops,
            "corr_vs_base": round(corr_spot_vs_base, 4) if math.isfinite(corr_spot_vs_base) else None,
        },
        "spot_roundtrips": spot_roundtrips,
        "daily_ret_dec": daily_ret_dec,
        "daily_spot_standalone_ret_dec": daily_spot_standalone_ret_dec,
        "daily_base_ret_dec": daily_base_ret_dec,
        "daily_port_r": daily_port_r,
    }


# ============================================================================
# H-S3-5 (K=12): MAJORS-ONLY SLOW PULLBACK (BTC / ETH / SOL LINEAR PERP)
# ============================================================================

def evaluate_hs3_5_at_close(
    signal_ts_ms: int,
    pit_symbols: Sequence[str],
    bars4h_by_sym: Dict[str, Sequence[OhlcvBar]],
    bars1d_by_sym: Dict[str, Sequence[OhlcvBar]],
    regime_row: Optional[Dict[str, float]],
    funding_by_sym: Dict[str, FundingSeries],
    delivery_by_sym: Dict[str, int],
    params: Optional[Dict[str, object]] = None,
    *,
    precomputed_1d_ema: Optional[Dict[str, Sequence[Optional[float]]]] = None,
    precomputed_4h_rsi: Optional[Dict[str, Sequence[Optional[float]]]] = None,
) -> List[SignalCandidate]:
    """
    Strictly causal H-S3-5 (K=12) Majors-Only Slow Pullback LONG evaluator at closed 4h bar `signal_ts_ms`.

    Conditions (0% overlap with E1_PURE WaveTrend H-Div / 4h SuperTrend):
      1. Regime: `all40_bull_share > 0.40` (BULL or NEUTRAL_CHOP)
      2. Universe: `symbol in ('BTCUSDT', 'ETHUSDT', 'SOLUSDT')` AND in active PIT-40
      3. Hygiene: causal `delivery_time_ms` check, M-15 `funding_interval > 120m`, `last_8h_funding <= +3.0 bps`
      4. 1D Uptrend (strictly closed daily bar `close_time_ms <= signal_ts_ms`): `Close_1D > EMA_50(1D)`
      5. 4h Oversold Dip: `min(RSI14[t-3..t-1]) <= 35.0`
      6. 4h Green Reclaim: `close[t] > open[t]` AND `RSI14[t] > RSI14[t-1]`
      7. SL: `2.0 * ATR14(4h)` clamped to `[1.5%, 6.0%]`
    """
    if regime_row is None:
        return []
    p = DEFAULT_HS3_5_PARAMS if params is None else {**DEFAULT_HS3_5_PARAMS, **params}

    if regime_row.get("all40_bull_share", 0.0) <= float(p["min_all40_bull_share"]):
        return []

    majors = tuple(str(s).upper() for s in p["majors"])  # type: ignore[arg-type]
    pit_set = {s.upper() for s in pit_symbols}
    ema_d_len = int(p["ema_daily_period"])
    rsi_len = int(p["rsi_period_4h"])
    rsi_os = float(p["rsi_oversold_4h"])
    dip_lb = int(p["dip_lookback_bars"])
    max_fund_bps = float(p["max_funding_8h_bps"])
    sl_mult = float(p["sl_atr_mult"])
    sl_min = float(p["sl_min_pct"])
    sl_max = float(p["sl_max_pct"])

    out: List[SignalCandidate] = []
    for sym in majors:
        if sym not in pit_set:
            continue

        # Causal delisting guard (never peeks at future delivery_time_ms)
        del_ms = delivery_by_sym.get(sym, 0)
        if del_ms > 0 and signal_ts_ms >= del_ms:
            continue

        # Funding hygiene: M-15 (>120m) & anti-crowding (<= +3 bps)
        fs = causal_funding_snapshot(funding_by_sym.get(sym), signal_ts_ms, avg_days=3)
        if fs is None:
            continue
        last_8h_bps, _avg_8h_bps, last_iv = fs
        if last_iv is not None and last_iv <= 120:
            continue
        if last_8h_bps > max_fund_bps:
            continue

        # 1. Strictly closed 1D bar trend filter: Close_1D > EMA(50, 1D)
        b1d = bars1d_by_sym.get(sym)
        if not b1d:
            continue
        d_idx = find_last_closed_idx(b1d, signal_ts_ms)
        if d_idx < ema_d_len - 1:
            continue
        if signal_ts_ms - b1d[d_idx].close_time_ms > 2 * DAY_MS:
            continue
        if precomputed_1d_ema is not None and sym in precomputed_1d_ema and d_idx < len(precomputed_1d_ema[sym]):
            ema_d = precomputed_1d_ema[sym][d_idx]
        else:
            ema_series = compute_ema_series([b1d[k].close for k in range(d_idx + 1)], ema_d_len)
            ema_d = ema_series[d_idx]
        if ema_d is None or not math.isfinite(ema_d) or b1d[d_idx].close <= ema_d:
            continue

        # 2. Strictly closed 4h bar RSI(14) dip + green reclaim
        b4h = bars4h_by_sym.get(sym)
        if not b4h:
            continue
        idx = find_last_closed_idx(b4h, signal_ts_ms)
        if idx < rsi_len + dip_lb + 2:
            continue
        # Require exact freshly closed 4h bar at signal_ts_ms (no stale re-firing)
        if b4h[idx].close_time_ms != signal_ts_ms:
            continue

        bar = b4h[idx]
        if bar.close <= bar.open or bar.close <= 0.0:
            continue

        if precomputed_4h_rsi is not None and sym in precomputed_4h_rsi and idx < len(precomputed_4h_rsi[sym]):
            rsi_arr = precomputed_4h_rsi[sym]
        else:
            rsi_arr = compute_wilder_rsi_series([b4h[k].close for k in range(idx + 1)], rsi_len)

        rsi_now = rsi_arr[idx]
        rsi_prev = rsi_arr[idx - 1]
        if rsi_now is None or rsi_prev is None:
            continue
        if rsi_now <= rsi_prev:
            continue

        prev_rsis = [rsi_arr[idx - k] for k in range(1, dip_lb + 1)]
        if any(r is None for r in prev_rsis):
            continue
        min_prev_rsi = min(float(r) for r in prev_rsis if r is not None)
        if min_prev_rsi > rsi_os:
            continue

        # 3. Causal Wilder ATR14(4h) Stop Loss
        atr14 = compute_wilder_atr_at(b4h, idx, 14)
        if atr14 is None or atr14 <= 0.0:
            continue
        raw_sl_pct = (sl_mult * atr14 / bar.close) * 100.0
        sl_dist_pct = max(sl_min, min(sl_max, raw_sl_pct))
        sl_price = bar.close * (1.0 - sl_dist_pct / 100.0)

        out.append(
            SignalCandidate(
                sleeve="H_S3_5_MAJORS_PULLBACK",
                symbol=sym,
                side="LONG",
                signal_ts_ms=signal_ts_ms,
                signal_price=bar.close,
                sl_dist_pct=sl_dist_pct,
                sl_price=sl_price,
                score=-min_prev_rsi,  # Deepest oversold pullback gets highest priority
                diagnostics={
                    "min_prev_rsi_4h": round(min_prev_rsi, 2),
                    "rsi_now_4h": round(rsi_now, 2),
                    "rsi_prev_4h": round(rsi_prev, 2),
                    "close_1d": round(b1d[d_idx].close, 2),
                    "ema50_1d": round(ema_d, 2),
                    "dist_1d_ema_pct": round(((b1d[d_idx].close / ema_d) - 1.0) * 100.0, 2),
                    "raw_sl_pct": round(raw_sl_pct, 3),
                    "last_funding_8h_bps": round(last_8h_bps, 3),
                },
            )
        )

    out.sort(key=lambda c: (-c.score, c.symbol))
    return out


def compute_gate0_lot_step_table(
    specs: Dict[str, InstrumentSpec],
    price_quantiles_by_sym: Dict[str, Dict[str, float]],
    equities: Sequence[float] = (700.0, 2000.0),
    risk_pct: float = 0.5,
) -> Dict[str, dict]:
    """
    Dry analytical Gate-0 lot-step feasibility audit for BTCUSDT / ETHUSDT / SOLUSDT
    on Bybit Linear Perp (plus informative Hyperliquid 0.00001 BTC).

    Max feasible SL (%) for 1 minimum lot (`min_qty`) at `risk_pct`:
      target_risk_usd = equity * (risk_pct / 100)
      raw_qty = target_risk_usd / (price * sl_dist_pct / 100) >= min_qty
      => max_sl_pct = (equity * risk_pct) / (price * min_qty)
    """
    out: Dict[str, dict] = {}
    for sym in ("BTCUSDT", "ETHUSDT", "SOLUSDT"):
        sp = specs[sym]
        qs = price_quantiles_by_sym[sym]
        sym_entry: dict = {
            "min_qty": sp.min_qty,
            "qty_step": sp.qty_step,
            "tick_size": sp.tick_size,
            "price_p10": round(qs["p10"], 2),
            "price_p50": round(qs["p50"], 2),
            "price_p90": round(qs["p90"], 2),
            "price_max": round(qs["max"], 2),
            "by_equity": {},
        }
        for eq in equities:
            by_q = {}
            for qk in ("p10", "p50", "p90", "max"):
                px = qs[qk]
                min_notional_lot = sp.min_qty * px
                max_sl_pct = (eq * risk_pct) / max(1e-9, min_notional_lot)
                by_q[qk] = {
                    "min_lot_usd": round(min_notional_lot, 2),
                    "max_feasible_sl_pct": round(max_sl_pct, 2),
                }
            sym_entry["by_equity"][str(int(eq))] = by_q

        if sym == "BTCUSDT":
            hl_min_qty = 0.00001
            sym_entry["hyperliquid_700_max_sl_pct_at_p90"] = round((700.0 * risk_pct) / (qs["p90"] * hl_min_qty), 1)
        out[sym] = sym_entry
    return out
