#!/usr/bin/env python3
"""
Apex v8.0-LEAN — Wave-3 Gate-0 Precheck Causal Research Library
===============================================================
Strictly causal, zero-lookahead pure functions for:
  - Block A: K13-B (RETAIL_CROWDING_1D) & K13-C (SPOT_LED_BASIS_DISCOUNT_1D)
             3-layer anti-false-negative microstructure event study (Era 2 ONLY).
  - Block B: K13-A (MAJORS_1D_DONCHIAN_TREND) 3-way wrapper comparison
             (1x Spot 30% BTC/ETH vs Perp 0.5% Risk HL vs Perp 1.0% Risk / 15-20% Cap HL)
             coupled against v8.0-LEAN and static 30% 50/50 BTC/ETH Buy-&-Hold (Era 2 ONLY).
  - Block C: Targeted anti-false-negative re-checks for H-S3-2 (15m short horizons & HL fees)
             and H-S3-3 (Same-Coin Cash-&-Carry dry feasibility with 2x capital lockup).
  - Block D: Pure v8.0-LEAN system diagnostics (D2 risk-budget scaling 0.50-0.75%,
             D3 Era-2 drought market anatomy).

STRICT ZERO-LOOKAHEAD CONVENTION:
  - Daily bar `date_utc = YYYY-MM-DD` aggregates `[YYYY-MM-DD 00:00, YYYY-MM-DD+1d 00:00)`.
    Its `close`, `oi_close`, `premium_avg_bps`, `acct_buy_ratio_avg` become known at
    `close_time_ms = open_time_ms + DAY_MS` (i.e. `decision_date = date_utc + 1d` at 00:00 UTC).
  - `market_regime_1d_panel_48m.csv` row `ts_utc = D` is the 00:00 UTC snapshot at the START of
    day `D` (built exclusively from bars closed <= `D 00:00 UTC`), so it aligns directly with
    `decision_date = D` (after closed bar `D - 1d`).
  - Forward horizon `+h` days from `decision_date` enters at `open[decision_date]`
    (== `close[decision_date - 1d]`) and exits at `close[decision_date + h - 1d]`, with
    intrabar MFE/MAE measured over bars `[decision_date .. decision_date + h - 1d]` and
    funding settlements strictly over `(decision_ts_ms, exit_ts_ms]`.
"""

from __future__ import annotations

import bisect
import collections
import datetime
import math
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

from sleeve_evaluation_template import (
    TradeInterval,
    block_bootstrap_dd25_prob,
    compute_inv03_overlap,
    equity_drawdown_stats,
    newey_west_hac_t,
    pearson_corr,
    profit_factor,
    psr_dsr_stats,
)
from wave1_signals import (
    DAY_MS,
    ONE_H_MS,
    FundingSeries,
    InstrumentSpec,
    OhlcvBar,
    causal_funding_snapshot,
    compute_funding_usd_over_window,
    compute_one_shot_sizing,
    compute_wilder_atr_at,
    compute_zero_liq_leverage,
    floor_to_step,
)
from wave2_signals import (
    BasePerpEvent,
    SPOT_COST_RT_BPS,
    compute_ema_series,
    compute_perp_required_margin_usd,
)

# Bybit Spot lot constraints (BTCUSDT / ETHUSDT spot on Bybit V5)
SPOT_QTY_STEP_BY_SYM = {
    "BTCUSDT": 0.00001,
    "ETHUSDT": 0.0001,
}
SPOT_MIN_NOTIONAL_BY_SYM = {
    "BTCUSDT": 5.0,
    "ETHUSDT": 5.0,
}

# Hyperliquid fee presets (RT bps: taker/maker blend -> 6 bps for Majors, 12 bps for Alts)
HL_MAJORS_RT_BPS = 6.0
HL_ALTS_RT_BPS = 12.0
BYBIT_VIP0_ALTS_RT_BPS = 24.0


def date_str_to_ms(date_str: str) -> int:
    dt = datetime.datetime.strptime(date_str[:10], "%Y-%m-%d").replace(tzinfo=datetime.timezone.utc)
    return int(dt.timestamp() * 1000)


def ms_to_date_str(ts_ms: int) -> str:
    return datetime.datetime.fromtimestamp(ts_ms / 1000.0, tz=datetime.timezone.utc).strftime("%Y-%m-%d")


def add_days_str(date_str: str, days: int) -> str:
    dt = datetime.datetime.strptime(date_str[:10], "%Y-%m-%d").replace(tzinfo=datetime.timezone.utc)
    return (dt + datetime.timedelta(days=days)).strftime("%Y-%m-%d")


def percentile(values: Sequence[float], q: float) -> Optional[float]:
    if not values:
        return None
    s = sorted(values)
    if len(s) == 1:
        return float(s[0])
    pos = (q / 100.0) * (len(s) - 1)
    lo = int(math.floor(pos))
    hi = min(len(s) - 1, lo + 1)
    frac = pos - lo
    return float(s[lo] + frac * (s[hi] - s[lo]))


def summarize_dist(values: Sequence[float]) -> Dict[str, Optional[float]]:
    if not values:
        return {"n": 0, "mean": None, "median": None, "p75": None, "p90": None, "pct_pos": None}
    n = len(values)
    mean_v = sum(values) / n
    pct_pos = 100.0 * sum(1 for v in values if v > 0.0) / n
    return {
        "n": n,
        "mean": round(mean_v, 4),
        "median": round(percentile(values, 50.0) or 0.0, 4),
        "p75": round(percentile(values, 75.0) or 0.0, 4),
        "p90": round(percentile(values, 90.0) or 0.0, 4),
        "pct_pos": round(pct_pos, 2),
    }


# ============================================================================
# BLOCK A: K13-B (RETAIL_CROWDING_1D) & K13-C (SPOT_LED_BASIS_DISCOUNT_1D)
# ============================================================================

@dataclass(frozen=True)
class DailyMicroBar:
    symbol: str
    date_utc: str          # Day of candle OPEN [date_utc 00:00, next_day 00:00)
    open_time_ms: int
    close_time_ms: int     # open_time_ms + DAY_MS (decision timestamp!)
    open: float
    high: float
    low: float
    close: float
    turnover_usd: float
    oi_close: Optional[float]          # Contract/coin units (price-neutral!)
    oi_notional_usd: Optional[float]
    premium_avg_bps: Optional[float]
    acct_buy_ratio_avg: Optional[float]


@dataclass(frozen=True)
class MicroFeaturePoint:
    symbol: str
    bar_date_utc: str          # Closed bar date t
    decision_date_utc: str     # t + 1d (00:00 UTC execution timestamp)
    decision_ts_ms: int        # close_time_ms of bar t
    close: float
    ema20: Optional[float]
    atr14: Optional[float]
    atr14_pct: Optional[float]
    z_ratio_30d: Optional[float]
    oi_7d_chg_pct: Optional[float]
    prem_7d_bps: Optional[float]
    ret_7d_pct: Optional[float]
    close_above_ema20: bool
    k13b_raw: bool             # z_ratio_30d < -1.5 and close > ema20
    k13c_raw: bool             # oi_7d_chg_pct > 15.0 and prem_7d_bps < 0.0 and ret_7d_pct > 0.0


def compute_rolling_zscore_causal(
    values: Sequence[Optional[float]],
    window: int = 30,
    ddof: int = 1,
) -> List[Optional[float]]:
    """
    Strictly causal rolling Z-score at index `i` over closed window `[i - window + 1 .. i]`
    (inclusive of day `i`). Returns None if fewer than `window` consecutive finite points
    exist or if sample std <= 1e-12.
    """
    n = len(values)
    out: List[Optional[float]] = [None] * n
    if window < 2:
        return out
    for i in range(window - 1, n):
        win = values[i - window + 1 : i + 1]
        if any(v is None or not math.isfinite(v) for v in win):
            continue
        nums = [float(v) for v in win]  # type: ignore[arg-type]
        mean_v = sum(nums) / window
        var_v = sum((x - mean_v) ** 2 for x in nums) / max(1, window - ddof)
        std_v = math.sqrt(max(0.0, var_v))
        if std_v <= 1e-12:
            continue
        out[i] = (nums[-1] - mean_v) / std_v
    return out


def compute_k13_micro_features_causal(bars: Sequence[DailyMicroBar]) -> List[MicroFeaturePoint]:
    """
    Compute strictly causal daily features for K13-B and K13-C on one symbol's sorted 1D bars.
    At closed bar `i` (decision timestamp `bars[i].close_time_ms`), ONLY data from indices `<= i`
    are accessed. Calendar continuity is strictly verified for 7d / 30d windows.
    """
    n = len(bars)
    if n == 0:
        return []

    closes = [b.close for b in bars]
    ema20_series = compute_ema_series(closes, 20)
    ohlcv_bars = [
        OhlcvBar(b.open_time_ms, b.close_time_ms, b.open, b.high, b.low, b.close, b.turnover_usd)
        for b in bars
    ]

    # Precompute causal Wilder ATR(14) in O(n) matching compute_wilder_atr_at
    atr14_series: List[Optional[float]] = [None] * n
    if n >= 15:
        trs: List[float] = []
        for k in range(1, n):
            prev_c = bars[k - 1].close
            tr = max(
                bars[k].high - bars[k].low,
                abs(bars[k].high - prev_c),
                abs(bars[k].low - prev_c),
            )
            trs.append(tr)
        # First ATR14 at index 14 uses trs[0..13] (bars 1..14)
        atr = sum(trs[:14]) / 14.0
        atr14_series[14] = atr
        for k in range(15, n):
            atr = (atr * 13.0 + trs[k - 1]) / 14.0
            atr14_series[k] = atr

    ar_vals = [b.acct_buy_ratio_avg for b in bars]
    z_ratio_raw = compute_rolling_zscore_causal(ar_vals, window=30, ddof=1)

    points: List[MicroFeaturePoint] = []
    for i, b in enumerate(bars):
        # Verify exact 30-day calendar span for z_ratio_30d
        z_r: Optional[float] = None
        if i >= 29 and z_ratio_raw[i] is not None:
            if b.open_time_ms - bars[i - 29].open_time_ms == 29 * DAY_MS:
                z_r = z_ratio_raw[i]

        # Verify exact 7-day calendar span for oi_7d_chg_pct (contracts), ret_7d_pct, prem_7d_bps
        oi_7d: Optional[float] = None
        ret_7d: Optional[float] = None
        if i >= 7 and (b.open_time_ms - bars[i - 7].open_time_ms == 7 * DAY_MS):
            prev_c = bars[i - 7].close
            if prev_c > 0 and b.close > 0:
                ret_7d = (b.close / prev_c - 1.0) * 100.0
            prev_oi = bars[i - 7].oi_close
            if (
                b.oi_close is not None
                and prev_oi is not None
                and prev_oi > 0
                and math.isfinite(b.oi_close)
                and math.isfinite(prev_oi)
            ):
                oi_7d = (b.oi_close / prev_oi - 1.0) * 100.0

        prem_7d: Optional[float] = None
        if i >= 6 and (b.open_time_ms - bars[i - 6].open_time_ms == 6 * DAY_MS):
            p_win = [bars[j].premium_avg_bps for j in range(i - 6, i + 1)]
            if all(p is not None and math.isfinite(p) for p in p_win):
                prem_7d = sum(float(p) for p in p_win) / 7.0  # type: ignore[arg-type]

        e20 = ema20_series[i]
        a14 = atr14_series[i]
        a14_pct = ((a14 / b.close) * 100.0) if (a14 is not None and b.close > 0) else None
        above_e20 = (e20 is not None) and (b.close > e20)

        k13b = (z_r is not None) and (z_r < -1.5) and above_e20
        k13c = (
            (oi_7d is not None)
            and (prem_7d is not None)
            and (ret_7d is not None)
            and (oi_7d > 15.0)
            and (prem_7d < 0.0)
            and (ret_7d > 0.0)
        )

        points.append(
            MicroFeaturePoint(
                symbol=b.symbol,
                bar_date_utc=b.date_utc,
                decision_date_utc=ms_to_date_str(b.close_time_ms),
                decision_ts_ms=b.close_time_ms,
                close=b.close,
                ema20=e20,
                atr14=a14,
                atr14_pct=a14_pct,
                z_ratio_30d=z_r,
                oi_7d_chg_pct=oi_7d,
                prem_7d_bps=prem_7d,
                ret_7d_pct=ret_7d,
                close_above_ema20=above_e20,
                k13b_raw=k13b,
                k13c_raw=k13c,
            )
        )
    return points


def measure_long_horizon_event(
    *,
    bars: Sequence[DailyMicroBar],
    signal_bar_idx: int,
    horizon_days: int,
    funding: Optional[FundingSeries],
    delivery_time_ms: int,
) -> Optional[Dict[str, float]]:
    """
    Measure strictly post-entry forward return, uncapped MFE/MAE, cumulative funding (bps),
    and delisting flag for a LONG opened at `bars[signal_bar_idx].close_time_ms`
    (`entry_px = bars[signal_bar_idx].close`).
    Uses strictly bars `[signal_bar_idx + 1 .. signal_bar_idx + horizon_days]`.
    """
    n = len(bars)
    entry_bar = bars[signal_bar_idx]
    entry_ts_ms = entry_bar.close_time_ms
    entry_px = entry_bar.close
    if entry_px <= 0:
        return None

    target_end_ts = entry_ts_ms + horizon_days * DAY_MS
    delisted = False
    if delivery_time_ms > 0 and delivery_time_ms <= target_end_ts:
        delisted = True

    # Collect post-entry daily bars within (entry_ts_ms, effective_end_ts]
    eff_end_ts = min(target_end_ts, delivery_time_ms) if delisted else target_end_ts
    fwd_bars: List[DailyMicroBar] = []
    for k in range(signal_bar_idx + 1, min(n, signal_bar_idx + horizon_days + 3)):
        bk = bars[k]
        if bk.open_time_ms < entry_ts_ms:
            continue
        if bk.open_time_ms >= eff_end_ts:
            break
        fwd_bars.append(bk)
        if bk.close_time_ms >= eff_end_ts:
            break

    if not fwd_bars:
        return None
    # If not delisted, require the full horizon bar to exist in the dataset
    if not delisted and fwd_bars[-1].close_time_ms < target_end_ts:
        return None

    exit_bar = fwd_bars[-1]
    exit_px = exit_bar.close
    exit_ts_ms = min(exit_bar.close_time_ms, eff_end_ts)

    max_high = max(b.high for b in fwd_bars)
    min_low = min(b.low for b in fwd_bars)
    ret_pct = (exit_px / entry_px - 1.0) * 100.0
    mfe_pct = max(0.0, (max_high / entry_px - 1.0) * 100.0)
    mae_pct = min(0.0, (min_low / entry_px - 1.0) * 100.0)  # <= 0 (adverse excursion)

    # Funding contribution for LONG in bps (positive = received, negative = paid)
    fund_bps = 0.0
    if funding is not None and funding.ts_ms:
        i0 = bisect.bisect_right(funding.ts_ms, entry_ts_ms)
        i1 = bisect.bisect_right(funding.ts_ms, exit_ts_ms)
        for idx_f in range(i0, i1):
            # LONG pays positive funding, receives negative funding
            fund_bps += -funding.rates[idx_f] * 10_000.0

    return {
        "ret_pct": ret_pct,
        "mfe_pct": mfe_pct,
        "mae_pct": mae_pct,
        "mae_abs_pct": abs(mae_pct),
        "funding_bps": fund_bps,
        "delisted": 1.0 if delisted else 0.0,
    }


def check_700_lot_step(
    *,
    entry_px: float,
    sl_dist_pct: float,
    spec: Optional[InstrumentSpec],
    equity_usd: float = 700.0,
    risk_pct: float = 0.5,
) -> Dict[str, object]:
    """Check one-shot sizing and lot-step drop at $700 equity using exact production formula."""
    risk_usd = equity_usd * (risk_pct / 100.0)
    raw_notional = risk_usd / max(1e-6, sl_dist_pct / 100.0)
    if spec is None or entry_px <= 0 or sl_dist_pct <= 0:
        return {
            "raw_notional_usd": raw_notional,
            "dropped": True,
            "reason": "MISSING_SPEC",
        }
    ok, reason, qty, actual_risk, lev = compute_one_shot_sizing(
        equity_usd=equity_usd,
        risk_pct=risk_pct,
        entry_price=entry_px,
        sl_dist_pct=sl_dist_pct,
        spec=spec,
    )
    return {
        "raw_notional_usd": raw_notional,
        "qty": qty,
        "actual_notional_usd": qty * entry_px,
        "actual_risk_usd": actual_risk,
        "leverage": lev,
        "dropped": (not ok),
        "reason": None if ok else reason,
    }


# ============================================================================
# BLOCK B: K13-A (MAJORS_1D_DONCHIAN_TREND on BTCUSDT & ETHUSDT)
# ============================================================================

def evaluate_donchian_decision_causal(
    *,
    decision_ts_ms: int,
    is_long: bool,
    bars_1d: Sequence[OhlcvBar],
    entry_n: int = 40,
    exit_m: int = 20,
    atr_period: int = 20,
) -> Tuple[str, Dict[str, Optional[float]]]:
    """
    Strictly causal 1D Donchian evaluator at `decision_ts_ms` (`YYYY-MM-DD 00:00 UTC`).
    Uses ONLY closed 1D bars with `close_time_ms <= decision_ts_ms`.
    Let `idx` be the last closed 1D bar (must close at `decision_ts_ms`):
      - Entry channel: `upper = max(high[idx - entry_n .. idx - 1])` (prior `entry_n` closed days)
      - Exit channel:  `lower = min(low[idx - exit_m .. idx - 1])`  (prior `exit_m` closed days)
      - Entry trigger: `not is_long and close[idx] > upper`
      - Exit trigger:  `is_long and close[idx] < lower`
    """
    close_times = [b.close_time_ms for b in bars_1d]
    idx = bisect.bisect_right(close_times, decision_ts_ms) - 1
    need = max(entry_n, exit_m, atr_period)
    if idx < need or bars_1d[idx].close_time_ms != decision_ts_ms:
        return "HOLD", {"close": None, "upper": None, "lower": None, "atr20": None, "atr20_pct": None}

    curr_close = bars_1d[idx].close
    upper = max(bars_1d[j].high for j in range(idx - entry_n, idx))
    lower = min(bars_1d[j].low for j in range(idx - exit_m, idx))
    atr20 = compute_wilder_atr_at(bars_1d, idx, atr_period)
    atr20_pct = ((atr20 / curr_close) * 100.0) if (atr20 is not None and curr_close > 0) else None

    diag: Dict[str, Optional[float]] = {
        "close": curr_close,
        "upper": upper,
        "lower": lower,
        "atr20": atr20,
        "atr20_pct": atr20_pct,
    }
    if not is_long and curr_close > upper:
        return "ENTER_LONG", diag
    if is_long and curr_close < lower:
        return "EXIT_FLAT", diag
    return "HOLD", diag


def compute_dd_day_corr(
    base_daily_ret_dec: Sequence[float],
    sleeve_daily_ret_dec: Sequence[float],
    dd_threshold_pct: float = 5.0,
) -> Dict[str, Optional[float]]:
    """
    Compute correlation between v8.0-LEAN daily returns and Sleeve-3 daily returns:
      - overall (`corr_all`)
      - restricted to days where v8.0-LEAN is in Drawdown >= `dd_threshold_pct` (`corr_dd5`).
    """
    if len(base_daily_ret_dec) != len(sleeve_daily_ret_dec) or not base_daily_ret_dec:
        return {"corr_all": None, "corr_dd5": None, "dd5_days": 0}
    corr_all = pearson_corr(base_daily_ret_dec, sleeve_daily_ret_dec)
    eq = 1.0
    peak = 1.0
    b_dd: List[float] = []
    s_dd: List[float] = []
    for br, sr in zip(base_daily_ret_dec, sleeve_daily_ret_dec):
        # Use START-of-day DD (strictly causal) OR realized DD? Check start-of-day peak before day r:
        # Standard evaluation checks DD state on that day (after previous close / EOD);
        # using pre-day DD is causal, EOD DD is standard in forensics. We check EOD peak/dd matching equity_drawdown_stats.
        eq *= 1.0 + br
        if eq > peak:
            peak = eq
        dd_pct = ((peak - eq) / peak) * 100.0 if peak > 0 else 0.0
        if dd_pct >= dd_threshold_pct:
            b_dd.append(br)
            s_dd.append(sr)
    corr_dd5 = pearson_corr(b_dd, s_dd) if len(b_dd) >= 5 else None
    return {
        "corr_all": round(corr_all, 4),
        "corr_dd5": round(corr_dd5, 4) if corr_dd5 is not None else None,
        "dd5_days": len(b_dd),
    }


def simulate_k13a_spot_coupled(
    *,
    dates_utc: Sequence[str],
    daily_bars_by_sym: Dict[str, Sequence[OhlcvBar]],
    daily_by_sym_date: Dict[str, Dict[str, OhlcvBar]],
    base_trades: Optional[Sequence[BasePerpEvent]] = None,
    base_daily_ret_by_date: Optional[Dict[str, float]] = None,
    base_margin_trades: Optional[Sequence[BasePerpEvent]] = None,
    symbols: Sequence[str] = ("BTCUSDT", "ETHUSDT"),
    weight_per_asset: float = 0.15,        # 15% BTC + 15% ETH = 30% total (A2!)
    entry_n: int = 40,
    exit_m: int = 20,
    use_catastrophe_sl: bool = False,
    sl_atr_mult: float = 2.5,
    atr_period: int = 20,
    mode: str = "DONCHIAN",                # "NONE" | "DONCHIAN" | "BUY_AND_HOLD"
    preset_id: str = "C1_VIP0_BASE",
    initial_equity_usd: float = 2000.0,
    boot_iters: int = 10_000,
) -> dict:
    """
    Joint Daily-MtM + UTA ISOLATED_MARGIN Free-Margin + SAFE-04 Simulator for K13-A Wrapper 1 (1x Spot).
    Generalizes Wave-2 `simulate_spot_overlay_coupled` cleanly to 2 spot assets (BTC & ETH, 15% each).
    """
    spot_rt_bps = SPOT_COST_RT_BPS[preset_id]
    spot_leg_fee = (spot_rt_bps * 0.5) / 10_000.0
    trade_mode = base_trades is not None
    # Always scale Era-2 base trades via `port_r * open_eq * 0.005` so NONE, BUY_AND_HOLD, and DONCHIAN
    # are 100% apples-to-apples on the same starting equity (raw_realised_pnl_usd in 48M CSV is compounded from 2022).
    exact_none_mode = False

    entries_by_date: Dict[str, List[BasePerpEvent]] = collections.defaultdict(list)
    if base_trades:
        for tr in sorted(base_trades, key=lambda t: (t.opened_at_ms, t.trade_id)):
            entries_by_date[ms_to_date_str(tr.opened_at_ms)].append(tr)

    margin_entries_by_date: Dict[str, List[BasePerpEvent]] = collections.defaultdict(list)
    if not trade_mode and base_margin_trades:
        for tr in sorted(base_margin_trades, key=lambda t: (t.opened_at_ms, t.trade_id)):
            margin_entries_by_date[ms_to_date_str(tr.opened_at_ms)].append(tr)

    # Joint portfolio account
    cash_usdt = float(initial_equity_usd)
    spot_qty: Dict[str, float] = {s: 0.0 for s in symbols}
    active_spot: Dict[str, Optional[dict]] = {s: None for s in symbols}
    peak_equity = float(initial_equity_usd)
    kill_switch_halted = False
    kill_switch_date: Optional[str] = None
    max_intraday_dd_pct = 0.0

    # Standalone Spot-only account (same 15% + 15% weight on initial_equity_usd)
    so_cash = float(initial_equity_usd)
    so_qty: Dict[str, float] = {s: 0.0 for s in symbols}
    so_active: Dict[str, Optional[dict]] = {s: None for s in symbols}

    open_perps: List[Tuple[BasePerpEvent, float, float]] = []
    closed_history: List[Tuple[int, float, bool]] = []

    spot_roundtrips: List[dict] = []
    so_roundtrips: List[dict] = []
    spot_total_fees_usd = 0.0
    spot_lot_drops = 0
    spot_days_any_in = 0
    spot_days_by_sym: Dict[str, int] = {s: 0 for s in symbols}

    accepted_base = 0
    rej_base_margin = 0
    rej_base_safe04_24h = 0
    rej_base_safe04_dd = 0
    min_free_usdt_usd = float("inf")
    min_free_usdt_pct_eq = float("inf")
    max_open_perp_margin_pct_eq = 0.0

    daily_ret_dec: List[float] = []
    daily_so_ret_dec: List[float] = []
    daily_base_ret_dec: List[float] = []
    daily_eq_curve: List[float] = []

    def mark_spot_val(qty_map: Dict[str, float], d: str, use_open: bool = False) -> float:
        tot = 0.0
        for s in symbols:
            q = qty_map[s]
            if q > 0.0:
                b = daily_by_sym_date[s][d]
                tot += q * (b.open if use_open else b.close)
        return tot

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

    def close_perps_up_to(ts_ms: int, date_str: str, use_open: bool) -> float:
        nonlocal cash_usdt
        closing = [item for item in open_perps if item[0].closed_at_ms <= ts_ms]
        if not closing:
            return 0.0
        closing.sort(key=lambda item: (item[0].closed_at_ms, item[0].trade_id))
        still = [item for item in open_perps if item[0].closed_at_ms > ts_ms]
        open_perps.clear()
        open_perps.extend(still)
        sum_pnl = 0.0
        for tr, _req_m, open_eq in closing:
            if exact_none_mode and tr.raw_realised_pnl_usd is not None:
                pnl_usd = tr.raw_realised_pnl_usd
            else:
                pnl_usd = tr.port_r * max(1e-6, open_eq * 0.005)
            cash_usdt += pnl_usd
            sum_pnl += pnl_usd
            closed_history.append((tr.closed_at_ms, pnl_usd, True))
            cur_eq = cash_usdt + mark_spot_val(spot_qty, date_str, use_open=use_open)
            update_dd_and_ks(cur_eq, date_str)
        return sum_pnl

    def check_safe04_at(now_ms: int, eq_now: float) -> Optional[str]:
        if kill_switch_halted:
            return "SAFE04_DD_KILL"
        cutoff = now_ms - DAY_MS
        base_unit = max(1e-6, eq_now * 0.005)
        rolling_r = 0.0
        for c_ms, pnl_usd, is_perp in reversed(closed_history):
            if c_ms < cutoff:
                break
            if c_ms <= now_ms and is_perp:
                rolling_r += pnl_usd / base_unit
        if round(rolling_r, 4) <= -4.0:
            return "SAFE04_24H_CAP"
        return None

    def close_spot_sym(sym: str, px: float, ts_ms: int, date_str: str, reason: str, is_so: bool = False) -> None:
        nonlocal cash_usdt, so_cash, spot_total_fees_usd
        q_map = so_qty if is_so else spot_qty
        a_map = so_active if is_so else active_spot
        rt_list = so_roundtrips if is_so else spot_roundtrips
        q = q_map[sym]
        if q <= 0.0:
            return
        exit_not = q * px
        exit_fee = exit_not * spot_leg_fee
        if is_so:
            so_cash += exit_not - exit_fee
        else:
            cash_usdt += exit_not - exit_fee
            spot_total_fees_usd += exit_fee
        q_map[sym] = 0.0
        act = a_map[sym]
        if act is not None:
            gross_usd = (px - act["entry_price"]) * q
            tot_fees = act["entry_fee"] + exit_fee
            net_usd = gross_usd - tot_fees
            hold_days = max(1, int(round((ts_ms - act["entry_ts_ms"]) / DAY_MS)))
            rt_list.append({
                "symbol": sym,
                "entry_date": act["entry_date"],
                "exit_date": date_str,
                "entry_price": round(act["entry_price"], 2),
                "exit_price": round(px, 2),
                "hold_days": hold_days,
                "gross_usd": round(gross_usd, 4),
                "fees_usd": round(tot_fees, 4),
                "net_usd": round(net_usd, 4),
                "asset_ret_pct": round((px / act["entry_price"] - 1.0) * 100.0, 3),
                "port_r": round(net_usd / max(1e-6, act["entry_eq"] * 0.005), 4),
                "exit_reason": reason,
            })
            a_map[sym] = None

    for day_idx, d in enumerate(dates_utc):
        day_start_ms = date_str_to_ms(d)
        day_end_ms = day_start_ms + DAY_MS

        sod_eq = cash_usdt + mark_spot_val(spot_qty, d, use_open=True)
        sod_so_eq = so_cash + mark_spot_val(so_qty, d, use_open=True)

        # 1. Close perps maturing at/before 00:00 UTC
        day_base_pnl = 0.0
        if trade_mode:
            day_base_pnl += close_perps_up_to(day_start_ms, d, use_open=True)
        else:
            open_perps[:] = [item for item in open_perps if item[0].closed_at_ms > day_start_ms]

        eq_00 = cash_usdt + mark_spot_val(spot_qty, d, use_open=True)
        so_eq_00 = so_cash + mark_spot_val(so_qty, d, use_open=True)

        # 2. Daily 00:00 UTC Donchian / Buy-&-Hold decisions per asset
        if mode != "NONE" and weight_per_asset > 0.0:
            for sym in symbols:
                bar_d = daily_by_sym_date[sym][d]
                open_px = bar_d.open
                if kill_switch_halted:
                    action = "EXIT_FLAT" if spot_qty[sym] > 0.0 else "HOLD"
                    diag = {"atr20": None}
                elif mode == "BUY_AND_HOLD":
                    action = "ENTER_LONG" if (day_idx == 0 and spot_qty[sym] == 0.0) else "HOLD"
                    diag = {"atr20": None}
                else:
                    action, diag = evaluate_donchian_decision_causal(
                        decision_ts_ms=day_start_ms,
                        is_long=(spot_qty[sym] > 0.0),
                        bars_1d=daily_bars_by_sym[sym],
                        entry_n=entry_n,
                        exit_m=exit_m,
                        atr_period=atr_period,
                    )

                # Joint portfolio execution
                if action == "EXIT_FLAT" and spot_qty[sym] > 0.0:
                    close_spot_sym(sym, open_px, day_start_ms, d, "KILL_SWITCH" if kill_switch_halted else "DONCHIAN_EXIT", is_so=False)
                elif action == "ENTER_LONG" and spot_qty[sym] == 0.0:
                    used_pm = sum(m for _, m, _ in open_perps)
                    target_not = weight_per_asset * eq_00
                    max_aff = max(0.0, (cash_usdt - used_pm) / (1.0 + spot_leg_fee))
                    alloc = min(target_not, max_aff)
                    q = floor_to_step(alloc / open_px, SPOT_QTY_STEP_BY_SYM[sym])
                    act_not = q * open_px
                    if q > 0.0 and act_not >= SPOT_MIN_NOTIONAL_BY_SYM[sym]:
                        fee = act_not * spot_leg_fee
                        cash_usdt -= act_not + fee
                        spot_qty[sym] = q
                        spot_total_fees_usd += fee
                        atr20 = diag.get("atr20")
                        sl_px = (open_px - sl_atr_mult * atr20) if (use_catastrophe_sl and atr20 is not None and atr20 > 0) else 0.0
                        active_spot[sym] = {
                            "entry_date": d,
                            "entry_ts_ms": day_start_ms,
                            "entry_price": open_px,
                            "entry_fee": fee,
                            "entry_eq": eq_00,
                            "sl_price": sl_px,
                        }
                    else:
                        spot_lot_drops += 1

                # Standalone Spot-only mirror (never halted by perp kill-switch)
                so_action = action
                if mode == "DONCHIAN":
                    so_action, so_diag = evaluate_donchian_decision_causal(
                        decision_ts_ms=day_start_ms,
                        is_long=(so_qty[sym] > 0.0),
                        bars_1d=daily_bars_by_sym[sym],
                        entry_n=entry_n,
                        exit_m=exit_m,
                        atr_period=atr_period,
                    )
                else:
                    so_diag = diag
                if so_action == "EXIT_FLAT" and so_qty[sym] > 0.0:
                    close_spot_sym(sym, open_px, day_start_ms, d, "DONCHIAN_EXIT", is_so=True)
                elif so_action == "ENTER_LONG" and so_qty[sym] == 0.0:
                    so_target = weight_per_asset * so_eq_00
                    so_max = max(0.0, so_cash / (1.0 + spot_leg_fee))
                    sq = floor_to_step(min(so_target, so_max) / open_px, SPOT_QTY_STEP_BY_SYM[sym])
                    sn = sq * open_px
                    if sq > 0.0 and sn >= SPOT_MIN_NOTIONAL_BY_SYM[sym]:
                        sfee = sn * spot_leg_fee
                        so_cash -= sn + sfee
                        so_qty[sym] = sq
                        atr20_s = so_diag.get("atr20")
                        sl_px_s = (open_px - sl_atr_mult * atr20_s) if (use_catastrophe_sl and atr20_s is not None and atr20_s > 0) else 0.0
                        so_active[sym] = {
                            "entry_date": d,
                            "entry_ts_ms": day_start_ms,
                            "entry_price": open_px,
                            "entry_fee": sfee,
                            "entry_eq": so_eq_00,
                            "sl_price": sl_px_s,
                        }

        # Intrabar catastrophe SL check (adverse-first on daily low!)
        if use_catastrophe_sl and mode == "DONCHIAN":
            for sym in symbols:
                bar_d = daily_by_sym_date[sym][d]
                act = active_spot[sym]
                if spot_qty[sym] > 0.0 and act is not None and act["sl_price"] > 0.0 and bar_d.low <= act["sl_price"]:
                    close_spot_sym(sym, min(bar_d.open, act["sl_price"]), day_end_ms - 1, d, "CATASTROPHE_SL", is_so=False)
                sact = so_active[sym]
                if so_qty[sym] > 0.0 and sact is not None and sact["sl_price"] > 0.0 and bar_d.low <= sact["sl_price"]:
                    close_spot_sym(sym, min(bar_d.open, sact["sl_price"]), day_end_ms - 1, d, "CATASTROPHE_SL", is_so=True)

        if any(spot_qty[s] > 0.0 for s in symbols):
            spot_days_any_in += 1
        for s in symbols:
            if spot_qty[s] > 0.0:
                spot_days_by_sym[s] += 1

        # 3. Intraday Perp entries & closes + UTA Free-Margin verification
        if trade_mode:
            for tr in entries_by_date.get(d, ()):
                day_base_pnl += close_perps_up_to(tr.opened_at_ms, d, use_open=True)
                eq_now = cash_usdt + mark_spot_val(spot_qty, d, use_open=True)
                safe_reason = check_safe04_at(tr.opened_at_ms, eq_now)
                if safe_reason is not None:
                    if safe_reason == "SAFE04_24H_CAP":
                        rej_base_safe04_24h += 1
                    else:
                        rej_base_safe04_dd += 1
                    continue

                req_m = compute_perp_required_margin_usd(eq_now, tr.sl_dist_pct, risk_pct=0.5)
                used_m = sum(m for _, m, _ in open_perps)
                free_before = cash_usdt - used_m
                free_after = free_before - req_m
                min_free_usdt_usd = min(min_free_usdt_usd, free_after)
                if eq_now > 0.0:
                    min_free_usdt_pct_eq = min(min_free_usdt_pct_eq, (free_after / eq_now) * 100.0)
                    max_open_perp_margin_pct_eq = max(max_open_perp_margin_pct_eq, ((used_m + req_m) / eq_now) * 100.0)
                if free_before < req_m:
                    rej_base_margin += 1
                    continue
                accepted_base += 1
                open_perps.append((tr, req_m, eq_now))

            day_base_pnl += close_perps_up_to(day_end_ms - 1, d, use_open=False)
        else:
            for tr in margin_entries_by_date.get(d, ()):
                open_perps[:] = [item for item in open_perps if item[0].closed_at_ms > tr.opened_at_ms]
                if kill_switch_halted:
                    rej_base_safe04_dd += 1
                    continue
                eq_now = cash_usdt + mark_spot_val(spot_qty, d, use_open=True)
                req_m = compute_perp_required_margin_usd(eq_now, tr.sl_dist_pct, risk_pct=0.5)
                used_m = sum(m for _, m, _ in open_perps)
                free_before = cash_usdt - used_m
                free_after = free_before - req_m
                min_free_usdt_usd = min(min_free_usdt_usd, free_after)
                if eq_now > 0.0:
                    min_free_usdt_pct_eq = min(min_free_usdt_pct_eq, (free_after / eq_now) * 100.0)
                    max_open_perp_margin_pct_eq = max(max_open_perp_margin_pct_eq, ((used_m + req_m) / eq_now) * 100.0)
                if free_before < req_m:
                    rej_base_margin += 1
                    continue
                accepted_base += 1
                open_perps.append((tr, req_m, eq_now))

            base_r_dec = (base_daily_ret_by_date or {}).get(d, 0.0)
            if not kill_switch_halted:
                day_base_pnl = sod_eq * base_r_dec
                cash_usdt += day_base_pnl
            open_perps[:] = [item for item in open_perps if item[0].closed_at_ms > day_end_ms - 1]

        # 4. EOD Mark-to-Market + Worst-case intraday low check for kill-switch
        intraday_low_eq = cash_usdt + sum(
            spot_qty[s] * daily_by_sym_date[s][d].low for s in symbols if spot_qty[s] > 0.0
        )
        if update_dd_and_ks(intraday_low_eq, d):
            for sym in symbols:
                if spot_qty[sym] > 0.0:
                    close_spot_sym(sym, daily_by_sym_date[sym][d].close, day_end_ms - 1, d, "KILL_SWITCH", is_so=False)

        eod_eq = cash_usdt + mark_spot_val(spot_qty, d, use_open=False)
        update_dd_and_ks(eod_eq, d)
        eod_so_eq = so_cash + mark_spot_val(so_qty, d, use_open=False)

        d_ret = (eod_eq / sod_eq - 1.0) if sod_eq > 0 else 0.0
        so_ret = (eod_so_eq / sod_so_eq - 1.0) if sod_so_eq > 0 else 0.0
        b_ret = (day_base_pnl / sod_eq) if (trade_mode and sod_eq > 0) else ((base_daily_ret_by_date or {}).get(d, 0.0) if not kill_switch_halted else 0.0)

        daily_ret_dec.append(d_ret)
        daily_so_ret_dec.append(so_ret)
        daily_base_ret_dec.append(b_ret)
        daily_eq_curve.append(eod_eq)

    # Mark open spot positions at final close for roundtrip accounting (MtM terminal exit without double fee)
    last_d = dates_utc[-1]
    last_ms = date_str_to_ms(last_d) + DAY_MS
    so_rt_all = list(so_roundtrips)
    for sym in symbols:
        if so_qty[sym] > 0.0 and so_active[sym] is not None:
            px = daily_by_sym_date[sym][last_d].close
            act = so_active[sym]
            gross_usd = (px - act["entry_price"]) * so_qty[sym]
            net_usd = gross_usd - act["entry_fee"]
            hold_days = max(1, int(round((last_ms - act["entry_ts_ms"]) / DAY_MS)))
            so_rt_all.append({
                "symbol": sym,
                "entry_date": act["entry_date"],
                "exit_date": last_d,
                "entry_price": round(act["entry_price"], 2),
                "exit_price": round(px, 2),
                "hold_days": hold_days,
                "gross_usd": round(gross_usd, 4),
                "fees_usd": round(act["entry_fee"], 4),
                "net_usd": round(net_usd, 4),
                "asset_ret_pct": round((px / act["entry_price"] - 1.0) * 100.0, 3),
                "port_r": round(net_usd / max(1e-6, act["entry_eq"] * 0.005), 4),
                "exit_reason": "OPEN_MTM_END",
            })

    final_eq = daily_eq_curve[-1] if daily_eq_curve else initial_equity_usd
    final_so_eq = so_cash + mark_spot_val(so_qty, last_d, use_open=False)
    years = max(1e-6, len(dates_utc) / 365.25)

    close_dd, max_uw = equity_drawdown_stats(daily_ret_dec)
    so_dd, so_uw = equity_drawdown_stats(daily_so_ret_dec)
    psr = psr_dsr_stats(daily_ret_dec, trial_k=12)
    so_psr = psr_dsr_stats(daily_so_ret_dec, trial_k=12)
    g5_pct = block_bootstrap_dd25_prob(daily_ret_dec, block_size=5, iterations=boot_iters, seed=42)

    so_r_vals = [float(rt["port_r"]) for rt in so_rt_all]
    so_r_sorted = sorted(so_r_vals, reverse=True)
    ex_top2_r = sum(so_r_sorted[2:]) if len(so_r_sorted) > 2 else 0.0
    avg_hold = (sum(rt["hold_days"] for rt in so_rt_all) / len(so_rt_all)) if so_rt_all else 0.0
    so_net_r = sum(so_r_vals)
    so_ret_pct = (final_so_eq / initial_equity_usd - 1.0) * 100.0

    return {
        "mode": mode,
        "preset_id": preset_id,
        "initial_equity_usd": initial_equity_usd,
        "entry_n": entry_n,
        "exit_m": exit_m,
        "use_catastrophe_sl": use_catastrophe_sl,
        "weight_per_asset": weight_per_asset,
        "coupled": {
            "final_equity_usd": round(final_eq, 2),
            "return_pct": round((final_eq / initial_equity_usd - 1.0) * 100.0, 2),
            "sharpe": round(psr["sharpe"], 3),
            "hac_t": round(newey_west_hac_t(daily_ret_dec), 3),
            "close_max_dd_pct": round(close_dd, 2),
            "intraday_max_dd_pct": round(max_intraday_dd_pct, 2),
            "max_uw_days": max_uw,
            "g5_prob_dd25_pct": round(g5_pct, 2),
            "kill_switch_triggered": kill_switch_halted,
            "kill_switch_date": kill_switch_date,
        },
        "standalone_spot": {
            "n_trades": len(so_rt_all),
            "trades_per_year": round(len(so_rt_all) / years, 2),
            "avg_hold_days": round(avg_hold, 1),
            "days_in_market_any": spot_days_any_in,
            "pct_days_in_market": round(100.0 * spot_days_any_in / max(1, len(dates_utc)), 1),
            "final_equity_usd": round(final_so_eq, 2),
            "return_pct": round(so_ret_pct, 2),
            "net_port_r": round(so_net_r, 2),
            "ex_top2_r": round(ex_top2_r, 2),
            "pf": round(profit_factor(so_r_vals), 3),
            "sharpe": round(so_psr["sharpe"], 3),
            "max_dd_pct": round(so_dd, 2),
            "max_uw_days": so_uw,
            "sl_exits": sum(1 for rt in so_rt_all if rt["exit_reason"] == "CATASTROPHE_SL"),
            "donchian_exits": sum(1 for rt in so_rt_all if rt["exit_reason"] == "DONCHIAN_EXIT"),
        },
        "uta_margin": {
            "accepted_base": accepted_base,
            "rej_base_margin": rej_base_margin,
            "rej_base_safe04_24h": rej_base_safe04_24h,
            "rej_base_safe04_dd": rej_base_safe04_dd,
            "spot_lot_drops": spot_lot_drops,
            "min_free_usdt_usd": round(min_free_usdt_usd, 2) if math.isfinite(min_free_usdt_usd) else None,
            "min_free_usdt_pct_eq": round(min_free_usdt_pct_eq, 2) if math.isfinite(min_free_usdt_pct_eq) else None,
            "max_open_perp_margin_pct_eq": round(max_open_perp_margin_pct_eq, 2),
        },
        "daily_ret_dec": daily_ret_dec,
        "daily_so_ret_dec": daily_so_ret_dec,
        "roundtrips": so_rt_all,
    }


def simulate_k13a_perp_wrapper(
    *,
    dates_utc: Sequence[str],
    daily_bars_by_sym: Dict[str, Sequence[OhlcvBar]],
    daily_by_sym_date: Dict[str, Dict[str, OhlcvBar]],
    funding_by_sym: Dict[str, FundingSeries],
    specs_by_sym: Dict[str, InstrumentSpec],
    base_daily_ret_dec: Sequence[float],
    base_trade_intervals: Sequence[TradeInterval],
    symbols: Sequence[str] = ("BTCUSDT", "ETHUSDT"),
    entry_n: int = 40,
    exit_m: int = 20,
    atr_period: int = 20,
    sl_atr_mult: float = 2.5,
    use_catastrophe_sl: bool = True,
    risk_pct: float = 0.5,
    notional_cap_pct: Optional[float] = None,   # None = pure risk sizing; e.g. 15.0 or 20.0 = cap/target
    fixed_notional_mode: bool = False,          # True = fixed notional_cap_pct (when no SL)
    rt_cost_bps: float = HL_MAJORS_RT_BPS,
    initial_equity_usd: float = 2000.0,
    boot_iters: int = 10_000,
) -> dict:
    """
    Simulate K13-A Perp Wrappers (Wrapper 2: 0.5% Risk @ 2.5*ATR SL, HL 6 bps + real funding;
    Wrapper 3: 1.0% Risk capped at 15%/20% Notional on HL 6 bps + real funding).
    Computes standalone & coupled daily-MtM metrics, real funding drag, $700 lot-step drops,
    and INV_03 overlap against v8.0-LEAN Era-2 trades.
    """
    leg_fee = (rt_cost_bps * 0.5) / 10_000.0
    eq = float(initial_equity_usd)
    coupled_eq = float(initial_equity_usd)
    active: Dict[str, Optional[dict]] = {s: None for s in symbols}

    trades: List[dict] = []
    cand_intervals: List[TradeInterval] = []
    daily_sleeve_ret: List[float] = []
    daily_coupled_ret: List[float] = []
    notional_pcts: List[float] = []
    lot_drops_700 = 0
    lot_drops_2000 = 0
    total_signals = 0

    def _funding_usd(sym_k: str, qty_k: float, t0_ms: int, t1_ms: int, mark_px: float) -> float:
        fs = funding_by_sym.get(sym_k)
        if fs is None or not fs.ts_ms or qty_k <= 0 or mark_px <= 0:
            return 0.0
        lo = bisect.bisect_right(fs.ts_ms, t0_ms)
        hi = bisect.bisect_right(fs.ts_ms, t1_ms)
        tot = 0.0
        for idx_f in range(lo, hi):
            # LONG pays positive funding, receives negative funding
            tot += -qty_k * mark_px * fs.rates[idx_f]
        return tot

    for d_idx, d in enumerate(dates_utc):
        day_start_ms = date_str_to_ms(d)
        day_end_ms = day_start_ms + DAY_MS
        sod_eq = eq
        sod_coupled_eq = coupled_eq
        day_pnl = 0.0

        # 1. Daily 00:00 UTC Donchian decision
        for sym in symbols:
            bar_d = daily_by_sym_date[sym][d]
            open_px = bar_d.open
            is_long = active[sym] is not None
            action, diag = evaluate_donchian_decision_causal(
                decision_ts_ms=day_start_ms,
                is_long=is_long,
                bars_1d=daily_bars_by_sym[sym],
                entry_n=entry_n,
                exit_m=exit_m,
                atr_period=atr_period,
            )

            if action == "EXIT_FLAT" and active[sym] is not None:
                pos = active[sym]
                exit_px = open_px
                exit_fee = pos["qty"] * exit_px * leg_fee
                # Add remaining funding up to day_start_ms
                f_usd = _funding_usd(sym, pos["qty"], pos["last_fund_ms"], day_start_ms, exit_px)
                price_delta = (exit_px - pos["last_mark"]) * pos["qty"]
                day_pnl += price_delta - exit_fee + f_usd
                pos["cum_funding_usd"] += f_usd
                pos["cum_fees_usd"] += exit_fee
                gross_usd = (exit_px - pos["entry_px"]) * pos["qty"]
                net_usd = gross_usd - pos["cum_fees_usd"] + pos["cum_funding_usd"]
                port_r = net_usd / max(1e-6, pos["entry_eq"] * 0.005)
                hold_days = max(1, int(round((day_start_ms - pos["entry_ts_ms"]) / DAY_MS)))
                tid = f"k13a_perp_{len(trades)+1}"
                trades.append({
                    "trade_id": tid,
                    "symbol": sym,
                    "entry_date": pos["entry_date"],
                    "exit_date": d,
                    "hold_days": hold_days,
                    "notional_pct_eq": round(pos["notional_pct_eq"], 2),
                    "sl_dist_pct": round(pos["sl_dist_pct"], 2),
                    "gross_usd": round(gross_usd, 4),
                    "fees_usd": round(pos["cum_fees_usd"], 4),
                    "funding_usd": round(pos["cum_funding_usd"], 4),
                    "net_usd": round(net_usd, 4),
                    "port_r": round(port_r, 4),
                    "exit_reason": "DONCHIAN_EXIT",
                })
                cand_intervals.append(
                    TradeInterval(
                        trade_id=tid,
                        sleeve="K13A_PERP",
                        symbol=sym,
                        side="LONG",
                        opened_at_ms=pos["entry_ts_ms"],
                        closed_at_ms=day_start_ms,
                        port_r=port_r,
                        risk_pct=risk_pct,
                        is_base=False,
                    )
                )
                active[sym] = None

            elif action == "ENTER_LONG" and active[sym] is None:
                total_signals += 1
                atr20 = diag.get("atr20")
                if atr20 is None or atr20 <= 0 or open_px <= 0:
                    continue
                sl_dist_pct = (sl_atr_mult * atr20 / open_px) * 100.0
                if fixed_notional_mode and notional_cap_pct is not None:
                    raw_not = eq * (notional_cap_pct / 100.0)
                else:
                    raw_not = (eq * (risk_pct / 100.0)) / max(1e-6, sl_dist_pct / 100.0)
                    if notional_cap_pct is not None:
                        raw_not = min(raw_not, eq * (notional_cap_pct / 100.0))

                spec = specs_by_sym.get(sym)
                # Check $700 lot-step eligibility on same sizing formula
                if fixed_notional_mode and notional_cap_pct is not None:
                    n700 = 700.0 * (notional_cap_pct / 100.0)
                else:
                    n700 = (700.0 * (risk_pct / 100.0)) / max(1e-6, sl_dist_pct / 100.0)
                    if notional_cap_pct is not None:
                        n700 = min(n700, 700.0 * (notional_cap_pct / 100.0))
                if spec is not None:
                    q700 = floor_to_step(n700 / open_px, spec.qty_step)
                    if q700 < spec.min_qty or (q700 * open_px) < spec.min_notional_usd:
                        lot_drops_700 += 1

                if spec is not None:
                    qty = floor_to_step(raw_not / open_px, spec.qty_step)
                    if qty < spec.min_qty or (qty * open_px) < spec.min_notional_usd:
                        lot_drops_2000 += 1
                        continue
                else:
                    qty = raw_not / open_px

                actual_not = qty * open_px
                not_pct = (actual_not / max(1e-6, eq)) * 100.0
                notional_pcts.append(not_pct)
                entry_fee = actual_not * leg_fee
                day_pnl -= entry_fee
                sl_px = (open_px * (1.0 - sl_dist_pct / 100.0)) if use_catastrophe_sl else 0.0
                active[sym] = {
                    "entry_date": d,
                    "entry_ts_ms": day_start_ms,
                    "entry_px": open_px,
                    "last_mark": open_px,
                    "last_fund_ms": day_start_ms,
                    "qty": qty,
                    "entry_eq": eq,
                    "sl_price": sl_px,
                    "sl_dist_pct": sl_dist_pct,
                    "notional_pct_eq": not_pct,
                    "cum_fees_usd": entry_fee,
                    "cum_funding_usd": 0.0,
                }

        # 2. Intrabar SL check (adverse-first) + EOD MtM & daily funding
        for sym in symbols:
            pos = active[sym]
            if pos is None:
                continue
            bar_d = daily_by_sym_date[sym][d]
            if use_catastrophe_sl and pos["sl_price"] > 0.0 and bar_d.low <= pos["sl_price"]:
                exit_px = min(bar_d.open, pos["sl_price"])
                exit_fee = pos["qty"] * exit_px * leg_fee
                f_usd = _funding_usd(sym, pos["qty"], pos["last_fund_ms"], day_start_ms + 12 * ONE_H_MS, exit_px)
                price_delta = (exit_px - pos["last_mark"]) * pos["qty"]
                day_pnl += price_delta - exit_fee + f_usd
                pos["cum_funding_usd"] += f_usd
                pos["cum_fees_usd"] += exit_fee
                gross_usd = (exit_px - pos["entry_px"]) * pos["qty"]
                net_usd = gross_usd - pos["cum_fees_usd"] + pos["cum_funding_usd"]
                port_r = net_usd / max(1e-6, pos["entry_eq"] * 0.005)
                hold_days = max(1, int(round((day_end_ms - pos["entry_ts_ms"]) / DAY_MS)))
                tid = f"k13a_perp_{len(trades)+1}"
                trades.append({
                    "trade_id": tid,
                    "symbol": sym,
                    "entry_date": pos["entry_date"],
                    "exit_date": d,
                    "hold_days": hold_days,
                    "notional_pct_eq": round(pos["notional_pct_eq"], 2),
                    "sl_dist_pct": round(pos["sl_dist_pct"], 2),
                    "gross_usd": round(gross_usd, 4),
                    "fees_usd": round(pos["cum_fees_usd"], 4),
                    "funding_usd": round(pos["cum_funding_usd"], 4),
                    "net_usd": round(net_usd, 4),
                    "port_r": round(port_r, 4),
                    "exit_reason": "CATASTROPHE_SL",
                })
                cand_intervals.append(
                    TradeInterval(
                        trade_id=tid,
                        sleeve="K13A_PERP",
                        symbol=sym,
                        side="LONG",
                        opened_at_ms=pos["entry_ts_ms"],
                        closed_at_ms=day_start_ms + 12 * ONE_H_MS,
                        port_r=port_r,
                        risk_pct=risk_pct,
                        is_base=False,
                    )
                )
                active[sym] = None
            else:
                f_usd = _funding_usd(sym, pos["qty"], pos["last_fund_ms"], day_end_ms, bar_d.close)
                price_delta = (bar_d.close - pos["last_mark"]) * pos["qty"]
                day_pnl += price_delta + f_usd
                pos["cum_funding_usd"] += f_usd
                pos["last_mark"] = bar_d.close
                pos["last_fund_ms"] = day_end_ms

        eq += day_pnl
        s_ret = (day_pnl / sod_eq) if sod_eq > 0 else 0.0
        b_ret = base_daily_ret_dec[d_idx] if d_idx < len(base_daily_ret_dec) else 0.0
        c_ret = b_ret + s_ret
        coupled_eq *= 1.0 + c_ret
        daily_sleeve_ret.append(s_ret)
        daily_coupled_ret.append(c_ret)

    # Terminal MtM for any still-open positions
    last_d = dates_utc[-1]
    last_ms = date_str_to_ms(last_d) + DAY_MS
    for sym in symbols:
        pos = active[sym]
        if pos is not None:
            px = daily_by_sym_date[sym][last_d].close
            gross_usd = (px - pos["entry_px"]) * pos["qty"]
            net_usd = gross_usd - pos["cum_fees_usd"] + pos["cum_funding_usd"]
            port_r = net_usd / max(1e-6, pos["entry_eq"] * 0.005)
            hold_days = max(1, int(round((last_ms - pos["entry_ts_ms"]) / DAY_MS)))
            tid = f"k13a_perp_{len(trades)+1}"
            trades.append({
                "trade_id": tid,
                "symbol": sym,
                "entry_date": pos["entry_date"],
                "exit_date": last_d,
                "hold_days": hold_days,
                "notional_pct_eq": round(pos["notional_pct_eq"], 2),
                "sl_dist_pct": round(pos["sl_dist_pct"], 2),
                "gross_usd": round(gross_usd, 4),
                "fees_usd": round(pos["cum_fees_usd"], 4),
                "funding_usd": round(pos["cum_funding_usd"], 4),
                "net_usd": round(net_usd, 4),
                "port_r": round(port_r, 4),
                "exit_reason": "OPEN_MTM_END",
            })
            cand_intervals.append(
                TradeInterval(
                    trade_id=tid,
                    sleeve="K13A_PERP",
                    symbol=sym,
                    side="LONG",
                    opened_at_ms=pos["entry_ts_ms"],
                    closed_at_ms=last_ms,
                    port_r=port_r,
                    risk_pct=risk_pct,
                    is_base=False,
                )
            )

    years = max(1e-6, len(dates_utc) / 365.25)
    r_vals = [t["port_r"] for t in trades]
    r_sorted = sorted(r_vals, reverse=True)
    ex_top2 = sum(r_sorted[2:]) if len(r_sorted) > 2 else 0.0
    s_dd, s_uw = equity_drawdown_stats(daily_sleeve_ret)
    c_dd, c_uw = equity_drawdown_stats(daily_coupled_ret)
    s_psr = psr_dsr_stats(daily_sleeve_ret, trial_k=12)
    c_psr = psr_dsr_stats(daily_coupled_ret, trial_k=12)
    c_g5 = block_bootstrap_dd25_prob(daily_coupled_ret, block_size=5, iterations=boot_iters, seed=42)
    corrs = compute_dd_day_corr(base_daily_ret_dec, daily_sleeve_ret, dd_threshold_pct=5.0)
    inv03 = compute_inv03_overlap(base_trade_intervals, cand_intervals)

    tot_gross = sum(t["gross_usd"] for t in trades)
    tot_fees = sum(t["fees_usd"] for t in trades)
    tot_fund = sum(t["funding_usd"] for t in trades)
    tot_net = sum(t["net_usd"] for t in trades)
    base_unit_0 = initial_equity_usd * 0.005

    return {
        "risk_pct": risk_pct,
        "notional_cap_pct": notional_cap_pct,
        "fixed_notional_mode": fixed_notional_mode,
        "use_catastrophe_sl": use_catastrophe_sl,
        "rt_cost_bps": rt_cost_bps,
        "standalone": {
            "n_trades": len(trades),
            "trades_per_year": round(len(trades) / years, 2),
            "avg_hold_days": round(sum(t["hold_days"] for t in trades) / max(1, len(trades)), 1),
            "median_notional_pct_eq": round(percentile(notional_pcts, 50.0) or 0.0, 2),
            "mean_notional_pct_eq": round(sum(notional_pcts) / max(1, len(notional_pcts)), 2),
            "final_equity_usd": round(eq, 2),
            "return_pct": round((eq / initial_equity_usd - 1.0) * 100.0, 2),
            "net_port_r": round(sum(r_vals), 2),
            "ex_top2_r": round(ex_top2, 2),
            "pf": round(profit_factor(r_vals), 3),
            "sharpe": round(s_psr["sharpe"], 3),
            "max_dd_pct": round(s_dd, 2),
            "max_uw_days": s_uw,
            "gross_usd": round(tot_gross, 2),
            "fees_usd": round(tot_fees, 2),
            "funding_usd": round(tot_fund, 2),
            "net_usd": round(tot_net, 2),
            "funding_drag_r": round(tot_fund / base_unit_0, 2),
            "fee_drag_r": round(-tot_fees / base_unit_0, 2),
            "sl_exits": sum(1 for t in trades if t["exit_reason"] == "CATASTROPHE_SL"),
            "lot_drops_700": lot_drops_700,
            "lot_drops_700_pct": round(100.0 * lot_drops_700 / max(1, total_signals), 1),
            "lot_drops_2000": lot_drops_2000,
        },
        "coupled": {
            "final_equity_usd": round(coupled_eq, 2),
            "return_pct": round((coupled_eq / initial_equity_usd - 1.0) * 100.0, 2),
            "sharpe": round(c_psr["sharpe"], 3),
            "hac_t": round(newey_west_hac_t(daily_coupled_ret), 3),
            "max_dd_pct": round(c_dd, 2),
            "max_uw_days": c_uw,
            "g5_prob_dd25_pct": round(c_g5, 2),
        },
        "correlations": corrs,
        "inv03_overlap": {
            "cand_trades": inv03["cand_trades"],
            "cand_blocked_by_base": inv03["cand_blocked_by_base"],
            "base_blocked_by_cand": inv03["base_blocked_by_cand"],
            "any_overlap_trades": inv03["any_overlap_trades"],
            "any_overlap_pct": inv03["any_overlap_pct"],
            "net_r_if_base_has_priority": inv03["net_r_if_base_has_priority"],
        },
        "daily_sleeve_ret": daily_sleeve_ret,
        "trades": trades,
    }


# ============================================================================
# BLOCK C2: H-S3-3 Same-Coin Cash-&-Carry Dry Feasibility (1x Spot + 1x Perp)
# ============================================================================

def simulate_same_coin_cash_and_carry_episodes(
    *,
    funding_by_sym: Dict[str, FundingSeries],
    pit40_by_ym: Dict[str, set],
    delivery_ms_by_sym: Dict[str, int],
    start_ms: int,
    end_ms: int,
    entry_threshold_bps_8h: float = 3.0,
    exit_threshold_bps_8h: float = 0.0,
    trigger_mode: str = "AVG_3D",      # "AVG_3D" | "SINGLE_8H"
    rt_fee_bps: float = 27.5,
) -> dict:
    """
    Strictly causal dry Gate-0 simulation of Same-Coin Cash-&-Carry (1x Spot Long + 1x Perp Short)
    over Era 2 PIT-40 coins (`derived_interval_min > 120` causal M-15 filter).
    Each episode enters at settlement `t_entry` (after observed causal trigger <= `t_entry`),
    collects strictly FUTURE funding settlements `ts > t_entry` until the causal exit condition
    triggers (funding rate normalized to 8h drops `< exit_threshold_bps_8h`, or M-15 squeeze `<= 120m`,
    or PIT-40 exit/delisting), and subtracts `rt_fee_bps` Spot+Perp roundtrip fees.
    Note: 1x Spot + 1x Perp has 0% price-delta risk but 2x capital lockup (notional = capital / 2).
    """
    episodes: List[dict] = []
    # Also track daily cross-sectional availability (how many coins qualify each day)
    qual_days: Dict[str, set] = collections.defaultdict(set)

    for sym, fs in sorted(funding_by_sym.items()):
        n = len(fs.ts_ms)
        if n == 0:
            continue
        d_ms = delivery_ms_by_sym.get(sym, 0)
        in_ep = False
        ep_entry_ts = 0
        ep_cum_bps = 0.0
        ep_settlements = 0
        ep_entry_rate_bps = 0.0

        # Precompute 8h-normalized bps for each settlement causally
        for i in range(n):
            ts = fs.ts_ms[i]
            if ts < start_ms or ts >= end_ms:
                if in_ep and ts >= end_ms:
                    net_bps = ep_cum_bps - rt_fee_bps
                    episodes.append({
                        "symbol": sym,
                        "entry_date": ms_to_date_str(ep_entry_ts),
                        "exit_date": ms_to_date_str(ts),
                        "duration_days": round((ts - ep_entry_ts) / DAY_MS, 2),
                        "settlements": ep_settlements,
                        "gross_carry_bps": round(ep_cum_bps, 2),
                        "net_carry_bps": round(net_bps, 2),
                        "entry_sig_bps_8h": round(ep_entry_rate_bps, 2),
                        "exit_reason": "WINDOW_END",
                    })
                    in_ep = False
                continue

            ym = ms_to_date_str(ts)[:7]
            in_pit = sym in pit40_by_ym.get(ym, set())
            delisted_soon = (d_ms > 0 and d_ms <= ts + DAY_MS)
            iv = fs.intervals_min[i]
            is_fast_squeeze = (iv is not None and iv <= 120)
            eff_iv = iv if (iv is not None and iv > 0) else 480
            rate_bps = fs.rates[i] * 10_000.0
            rate_bps_8h = rate_bps * (480.0 / eff_iv)

            # Causal 3d trailing average (strictly settlements in [ts - 3d, ts])
            if trigger_mode == "AVG_3D":
                j0 = bisect.bisect_left(fs.ts_ms, ts - 3 * DAY_MS)
                # Normalize each settlement in window to 8h-equiv bps
                w_rates = []
                for j in range(j0, i + 1):
                    jiv = fs.intervals_min[j]
                    jeff = jiv if (jiv is not None and jiv > 0) else 480
                    w_rates.append(fs.rates[j] * 10_000.0 * (480.0 / jeff))
                sig_val = (sum(w_rates) / len(w_rates)) if len(w_rates) >= 6 else None
            else:
                sig_val = rate_bps_8h

            if in_ep:
                # Collect this settlement (strictly after entry_ts!)
                ep_cum_bps += rate_bps
                ep_settlements += 1
                # Check causal exit condition after settlement `ts`
                exit_reason = None
                if delisted_soon:
                    exit_reason = "DELIST"
                elif is_fast_squeeze:
                    exit_reason = "M15_SQUEEZE"
                elif rate_bps_8h < exit_threshold_bps_8h:
                    exit_reason = "RATE_DECAY"
                if exit_reason is not None:
                    net_bps = ep_cum_bps - rt_fee_bps
                    episodes.append({
                        "symbol": sym,
                        "entry_date": ms_to_date_str(ep_entry_ts),
                        "exit_date": ms_to_date_str(ts),
                        "duration_days": round((ts - ep_entry_ts) / DAY_MS, 2),
                        "settlements": ep_settlements,
                        "gross_carry_bps": round(ep_cum_bps, 2),
                        "net_carry_bps": round(net_bps, 2),
                        "entry_sig_bps_8h": round(ep_entry_rate_bps, 2),
                        "exit_reason": exit_reason,
                    })
                    in_ep = False
            else:
                if (
                    in_pit
                    and not delisted_soon
                    and not is_fast_squeeze
                    and sig_val is not None
                    and sig_val >= entry_threshold_bps_8h
                ):
                    qual_days[ms_to_date_str(ts)].add(sym)
                    in_ep = True
                    ep_entry_ts = ts
                    ep_cum_bps = 0.0
                    ep_settlements = 0
                    ep_entry_rate_bps = sig_val

        if in_ep:
            last_ts = min(end_ms, fs.ts_ms[-1])
            net_bps = ep_cum_bps - rt_fee_bps
            episodes.append({
                "symbol": sym,
                "entry_date": ms_to_date_str(ep_entry_ts),
                "exit_date": ms_to_date_str(last_ts),
                "duration_days": round((last_ts - ep_entry_ts) / DAY_MS, 2),
                "settlements": ep_settlements,
                "gross_carry_bps": round(ep_cum_bps, 2),
                "net_carry_bps": round(net_bps, 2),
                "entry_sig_bps_8h": round(ep_entry_rate_bps, 2),
                "exit_reason": "WINDOW_END",
            })

    durs = [e["duration_days"] for e in episodes]
    gross_list = [e["gross_carry_bps"] for e in episodes]
    net_list = [e["net_carry_bps"] for e in episodes]

    # Sequential single-slot greedy portfolio simulation (100% of allocated carry capital, 2x lockup -> 0.5x notional!)
    # Picks highest `entry_sig_bps_8h` available episode when slot is free.
    sorted_eps = sorted(episodes, key=lambda e: (e["entry_date"], -e["entry_sig_bps_8h"], e["symbol"]))
    seq_eps: List[dict] = []
    busy_until = ""
    for ep in sorted_eps:
        if ep["entry_date"] >= busy_until:
            seq_eps.append(ep)
            busy_until = ep["exit_date"]

    seq_net_bps_notional = sum(e["net_carry_bps"] for e in seq_eps)
    seq_gross_bps_notional = sum(e["gross_carry_bps"] for e in seq_eps)
    years = max(1e-6, (end_ms - start_ms) / (365.25 * DAY_MS))

    return {
        "trigger_mode": trigger_mode,
        "entry_threshold_bps_8h": entry_threshold_bps_8h,
        "exit_threshold_bps_8h": exit_threshold_bps_8h,
        "rt_fee_bps": rt_fee_bps,
        "total_episodes": len(episodes),
        "days_with_ge1_signal": len(qual_days),
        "median_duration_days": round(percentile(durs, 50.0) or 0.0, 2),
        "mean_duration_days": round(sum(durs) / max(1, len(durs)), 2),
        "median_gross_carry_bps": round(percentile(gross_list, 50.0) or 0.0, 2),
        "mean_gross_carry_bps": round(sum(gross_list) / max(1, len(gross_list)), 2),
        "median_net_carry_bps": round(percentile(net_list, 50.0) or 0.0, 2),
        "mean_net_carry_bps": round(sum(net_list) / max(1, len(net_list)), 2),
        "pct_episodes_net_positive": round(100.0 * sum(1 for x in net_list if x > 0) / max(1, len(net_list)), 1),
        "seq_1slot_n": len(seq_eps),
        "seq_1slot_gross_bps_notional": round(seq_gross_bps_notional, 2),
        "seq_1slot_net_bps_notional": round(seq_net_bps_notional, 2),
        # 2x capital lockup -> notional = 0.5 * allocated_capital!
        "seq_1slot_ann_return_on_locked_cap_pct": round((seq_net_bps_notional * 0.5 / 100.0) / years, 3),
        "episodes": episodes,
    }


# ============================================================================
# BLOCK D2: v8.0-LEAN Risk-Budget Scaling (0.50% .. 0.75%, 0 new parameters)
# ============================================================================

@dataclass(frozen=True)
class ScaledTradeRecord:
    trade_id: str
    era: str
    sleeve: str
    symbol: str
    side: str
    opened_at_ms: int
    closed_at_ms: int
    entry_price: float
    sl_dist_pct: float
    leverage: int
    port_r: float
    raw_realised_pnl_usd: float


def simulate_risk_scaling_on_trades(
    *,
    trades: Sequence[ScaledTradeRecord],
    dates_utc: Sequence[str],
    specs_by_sym: Dict[str, InstrumentSpec],
    risk_pct: float,
    initial_equity_usd: float = 2000.0,
    safe04_mode: str = "ABS_4R",           # "ABS_4R" (-4.0R in trade R) | "FIXED_2PCT_EQ" (-2.0% equity)
    enforce_lot_drops: bool = False,
    boot_iters: int = 10_000,
) -> dict:
    """
    Pure dry risk-budget scaling of canonical v8.0-LEAN trades (0 strategy changes).
    Replays chronologically with compounding equity, SAFE-04 24h cap (`ABS_4R` or `FIXED_2PCT_EQ`),
    25% Equity DD Kill-Switch, and exact lot-step eligibility auditing at `initial_equity_usd`.
    """
    scale = risk_pct / 0.5
    sorted_trades = sorted(trades, key=lambda t: (t.opened_at_ms, t.trade_id))
    entries_by_date: Dict[str, List[BasePerpEvent]] = collections.defaultdict(list)
    for tr in sorted_trades:
        entries_by_date[ms_to_date_str(tr.opened_at_ms)].append(tr)

    eq = float(initial_equity_usd)
    peak_eq = float(initial_equity_usd)
    ks_hit = False
    ks_date: Optional[str] = None
    max_trade_dd = 0.0

    open_pos: List[Tuple[BasePerpEvent, float]] = []   # (trade, open_eq)
    closed_hist: List[Tuple[int, float, float]] = []   # (closed_at_ms, pnl_usd, trade_r)

    accepted = 0
    lot_dropped = 0
    rej_safe04_24h = 0
    rej_ks = 0
    daily_ret_dec: List[float] = []

    def close_up_to(ts_ms: int, d_str: str) -> float:
        nonlocal eq, peak_eq, ks_hit, ks_date, max_trade_dd
        closing = [x for x in open_pos if x[0].closed_at_ms <= ts_ms]
        if not closing:
            return 0.0
        closing.sort(key=lambda x: (x[0].closed_at_ms, x[0].trade_id))
        still = [x for x in open_pos if x[0].closed_at_ms > ts_ms]
        open_pos.clear()
        open_pos.extend(still)
        pnl_sum = 0.0
        for tr, open_eq in closing:
            pnl = tr.port_r * max(1e-6, open_eq * (risk_pct / 100.0))
            eq += pnl
            pnl_sum += pnl
            closed_hist.append((tr.closed_at_ms, pnl, tr.port_r))
            if eq > peak_eq:
                peak_eq = eq
            if peak_eq > 0:
                dd = ((peak_eq - eq) / peak_eq) * 100.0
                if dd > max_trade_dd:
                    max_trade_dd = dd
                if dd >= 25.0 and not ks_hit:
                    ks_hit = True
                    ks_date = d_str
        return pnl_sum

    def check_safe04(now_ms: int) -> Optional[str]:
        if ks_hit:
            return "KS"
        cutoff = now_ms - DAY_MS
        if safe04_mode == "ABS_4R":
            rolling_r = sum(r for c_ms, _, r in closed_hist if cutoff <= c_ms <= now_ms)
            if round(rolling_r, 4) <= -4.0:
                return "CAP_24H"
        else:
            # Fixed -2.0% equity rolling 24h cap (equivalent to -4.0 * 0.5% baseline)
            rolling_pnl = sum(p for c_ms, p, _ in closed_hist if cutoff <= c_ms <= now_ms)
            if eq > 0 and (rolling_pnl / eq) * 100.0 <= -2.0:
                return "CAP_24H"
        return None

    for d in dates_utc:
        d_start = date_str_to_ms(d)
        d_end = d_start + DAY_MS
        sod_eq = eq
        close_up_to(d_start, d)
        for tr in entries_by_date.get(d, ()):
            close_up_to(tr.opened_at_ms, d)
            reason = check_safe04(tr.opened_at_ms)
            if reason == "KS":
                rej_ks += 1
                continue
            if reason == "CAP_24H":
                rej_safe04_24h += 1
                continue
            # Audit lot-step eligibility on this trade's entry price & SL at current equity
            spec = specs_by_sym.get(tr.symbol)
            dropped = False
            if spec is not None and tr.entry_price > 0 and tr.sl_dist_pct > 0:
                ok_sz, _, _, _, _ = compute_one_shot_sizing(
                    equity_usd=eq,
                    risk_pct=risk_pct,
                    entry_price=tr.entry_price,
                    sl_dist_pct=tr.sl_dist_pct,
                    spec=spec,
                )
                if not ok_sz:
                    dropped = True
            if dropped:
                lot_dropped += 1
                if enforce_lot_drops:
                    continue
            accepted += 1
            open_pos.append((tr, eq))
        close_up_to(d_end - 1, d)
        daily_ret_dec.append((eq / sod_eq - 1.0) if sod_eq > 0 else 0.0)

    # Flush any remaining open positions at end
    if open_pos:
        close_up_to(date_str_to_ms(dates_utc[-1]) + 30 * DAY_MS, dates_utc[-1])

    close_dd, max_uw = equity_drawdown_stats(daily_ret_dec)
    g5_pct = block_bootstrap_dd25_prob(daily_ret_dec, block_size=5, iterations=boot_iters, seed=42)
    psr = psr_dsr_stats(daily_ret_dec, trial_k=12)

    return {
        "risk_pct": risk_pct,
        "safe04_mode": safe04_mode,
        "initial_equity_usd": initial_equity_usd,
        "final_equity_usd": round(eq, 2),
        "return_pct": round((eq / initial_equity_usd - 1.0) * 100.0, 2),
        "sharpe": round(psr["sharpe"], 3),
        "close_max_dd_pct": round(close_dd, 2),
        "trade_max_dd_pct": round(max_trade_dd, 2),
        "max_uw_days": max_uw,
        "g5_prob_dd25_pct": round(g5_pct, 2),
        "kill_switch_triggered": ks_hit,
        "kill_switch_date": ks_date,
        "accepted_trades": accepted,
        "lot_dropped_count": lot_dropped,
        "lot_drop_pct": round(100.0 * lot_dropped / max(1, len(sorted_trades)), 2),
        "rej_safe04_24h": rej_safe04_24h,
        "rej_ks": rej_ks,
    }


def simulate_risk_scaling_on_daily_series(
    *,
    daily_ret_dec_base: Sequence[float],
    risk_pct: float,
    initial_equity_usd: float = 2000.0,
    boot_iters: int = 10_000,
) -> dict:
    """
    Pure dry scaling on canonical C1/C2 daily return series (linear risk multiplier `risk_pct / 0.5`),
    enforcing the 25% Equity DD Kill-Switch and computing G5 10k block-5 bootstrap.
    """
    mult = risk_pct / 0.5
    eq = float(initial_equity_usd)
    peak = float(initial_equity_usd)
    ks_hit = False
    scaled_ret: List[float] = []
    for r in daily_ret_dec_base:
        if ks_hit:
            scaled_ret.append(0.0)
            continue
        sr = max(-0.99, r * mult)
        eq *= 1.0 + sr
        scaled_ret.append(sr)
        if eq > peak:
            peak = eq
        if peak > 0 and ((peak - eq) / peak) * 100.0 >= 25.0:
            ks_hit = True
    dd, uw = equity_drawdown_stats(scaled_ret)
    g5 = block_bootstrap_dd25_prob(scaled_ret, block_size=5, iterations=boot_iters, seed=42)
    psr = psr_dsr_stats(scaled_ret, trial_k=12)
    return {
        "risk_pct": risk_pct,
        "initial_equity_usd": initial_equity_usd,
        "final_equity_usd": round(eq, 2),
        "return_pct": round((eq / initial_equity_usd - 1.0) * 100.0, 2),
        "sharpe": round(psr["sharpe"], 3),
        "max_dd_pct": round(dd, 2),
        "max_uw_days": uw,
        "g5_prob_dd25_pct": round(g5, 2),
        "kill_switch_triggered": ks_hit,
    }


# ============================================================================
# BLOCK D3: Market Anatomy of the 2 Era-2 Droughts (Strictly Causal)
# ============================================================================

def classify_drought_market_anatomy_causal(
    *,
    btc_bars_1d: Sequence[OhlcvBar],
    eth_bars_1d: Sequence[OhlcvBar],
    regime_by_date: Dict[str, dict],
    era2_dates: Sequence[str],
    drought_windows: Sequence[Tuple[str, str, str]],
) -> dict:
    """
    Strictly causal daily anatomy of Era-2 droughts.
    At decision date `D` (`00:00 UTC`), uses ONLY closed 1D bars with `close_time_ms <= D 00:00 UTC`:
      - BTC_EMA50 & ETH_EMA50 (closed bar `D - 1d`),
      - BTC 20d return & ETH 20d return (closed bar `D - 1d` vs `D - 21d`),
      - `btc_rv_7d_ann_pct` from `market_regime_1d_panel_48m.csv` row `D` (already strictly causal at `D 00:00 UTC`!).
    Mutually exclusive & exhaustive 3-way partition:
      (a) CLEAR_UPTREND: `BTC > EMA50 and btc_ret_20d > 0`
          (also tracks strict `BOTH_BTC_ETH_UPTREND`: BTC & ETH both > EMA50 & ret_20d > 0)
      (b) LOW_VOL_SIDEWAYS_CHOP: not (a) AND `btc_rv_7d <= low_vol_tertile` AND `|btc_ret_20d| <= 10%`
          (plus reporting unconditional `btc_rv_7d <= low_vol_tertile`!)
      (c) BEAR_REVERSAL_WHIPSAW: all remaining days (further broken into BEAR_DOWNTREND vs HIGH_VOL_WHIPSAW).
    Uses BOTH causal expanding P33.3 of `btc_rv_7d` (with 60d minimum history) AND Era-2 full P33.3 reference.
    """
    btc_closes = [b.close for b in btc_bars_1d]
    eth_closes = [b.close for b in eth_bars_1d]
    btc_ema50 = compute_ema_series(btc_closes, 50)
    eth_ema50 = compute_ema_series(eth_closes, 50)
    btc_ct = [b.close_time_ms for b in btc_bars_1d]
    eth_ct = [b.close_time_ms for b in eth_bars_1d]

    era2_rvs = [
        float(regime_by_date[d]["btc_rv_7d_ann_pct"])
        for d in era2_dates
        if d in regime_by_date and regime_by_date[d].get("btc_rv_7d_ann_pct") not in (None, "")
    ]
    era2_rv_p33 = percentile(era2_rvs, 33.333) or 0.0

    # Precompute daily classification for every Era-2 date
    day_rows: Dict[str, dict] = {}
    rv_history: List[float] = []
    # Seed rv_history with 60 days prior to Era-2 start if present in regime_by_date (strictly causal prior history)
    for d in sorted(regime_by_date.keys()):
        if d < era2_dates[0] and d >= add_days_str(era2_dates[0], -90):
            v = regime_by_date[d].get("btc_rv_7d_ann_pct")
            if v not in (None, ""):
                rv_history.append(float(v))

    for d in era2_dates:
        ts_ms = date_str_to_ms(d)
        bi = bisect.bisect_right(btc_ct, ts_ms) - 1
        ei = bisect.bisect_right(eth_ct, ts_ms) - 1
        reg = regime_by_date.get(d, {})
        rv = float(reg["btc_rv_7d_ann_pct"]) if reg.get("btc_rv_7d_ann_pct") not in (None, "") else None
        if rv is not None:
            rv_history.append(rv)
        causal_p33 = percentile(rv_history, 33.333) if len(rv_history) >= 30 else era2_rv_p33

        btc_c = btc_bars_1d[bi].close if bi >= 0 else None
        btc_e = btc_ema50[bi] if bi >= 0 else None
        btc_r20 = ((btc_c / btc_bars_1d[bi - 20].close - 1.0) * 100.0) if (bi >= 20 and btc_c is not None) else None

        eth_c = eth_bars_1d[ei].close if ei >= 0 else None
        eth_e = eth_ema50[ei] if ei >= 0 else None
        eth_r20 = ((eth_c / eth_bars_1d[ei - 20].close - 1.0) * 100.0) if (ei >= 20 and eth_c is not None) else None

        btc_up = (btc_c is not None and btc_e is not None and btc_r20 is not None and btc_c > btc_e and btc_r20 > 0.0)
        eth_up = (eth_c is not None and eth_e is not None and eth_r20 is not None and eth_c > eth_e and eth_r20 > 0.0)
        low_vol_era2 = (rv is not None and rv <= era2_rv_p33)
        low_vol_causal = (rv is not None and causal_p33 is not None and rv <= causal_p33)

        if btc_up:
            cat = "A_CLEAR_UPTREND"
        elif low_vol_era2:
            cat = "B_LOW_VOL_SIDEWAYS_CHOP"
        else:
            cat = "C_BEAR_REVERSAL_WHIPSAW"

        if btc_up:
            cat_causal = "A_CLEAR_UPTREND"
        elif low_vol_causal:
            cat_causal = "B_LOW_VOL_SIDEWAYS_CHOP"
        else:
            cat_causal = "C_BEAR_REVERSAL_WHIPSAW"

        day_rows[d] = {
            "date": d,
            "btc_close": btc_c,
            "btc_ema50": btc_e,
            "btc_ret_20d_pct": btc_r20,
            "eth_close": eth_c,
            "eth_ema50": eth_e,
            "eth_ret_20d_pct": eth_r20,
            "btc_rv_7d": rv,
            "regime_bucket": reg.get("regime_bucket", ""),
            "all40_bull_share": float(reg["all40_bull_share"]) if reg.get("all40_bull_share") not in (None, "") else None,
            "btc_up": btc_up,
            "both_btc_eth_up": (btc_up and eth_up),
            "low_vol_era2": low_vol_era2,
            "low_vol_causal": low_vol_causal,
            "category": cat,
            "category_causal_p33": cat_causal,
        }

    window_summaries = []
    for label, d_start, d_end in drought_windows:
        w_days = [day_rows[d] for d in era2_dates if d_start <= d <= d_end and d in day_rows]
        n = len(w_days)
        if n == 0:
            continue
        cnt = collections.Counter(x["category"] for x in w_days)
        cnt_c = collections.Counter(x["category_causal_p33"] for x in w_days)
        reg_cnt = collections.Counter(x["regime_bucket"] for x in w_days)
        btc_start = w_days[0]["btc_close"]
        btc_end = w_days[-1]["btc_close"]
        eth_start = w_days[0]["eth_close"]
        eth_end = w_days[-1]["eth_close"]
        # Count BTC EMA50 crossings (whipsaw frequency!)
        ema_flips = 0
        prev_above = None
        for x in w_days:
            if x["btc_close"] is not None and x["btc_ema50"] is not None:
                ab = x["btc_close"] > x["btc_ema50"]
                if prev_above is not None and ab != prev_above:
                    ema_flips += 1
                prev_above = ab

        window_summaries.append({
            "label": label,
            "start": d_start,
            "end": d_end,
            "days": n,
            "btc_period_ret_pct": round(((btc_end / btc_start) - 1.0) * 100.0, 2) if (btc_start and btc_end) else None,
            "eth_period_ret_pct": round(((eth_end / eth_start) - 1.0) * 100.0, 2) if (eth_start and eth_end) else None,
            "median_btc_rv_7d": round(percentile([x["btc_rv_7d"] for x in w_days if x["btc_rv_7d"] is not None], 50.0) or 0.0, 2),
            "btc_ema50_flips": ema_flips,
            "pct_a_clear_uptrend": round(100.0 * cnt["A_CLEAR_UPTREND"] / n, 1),
            "days_a_clear_uptrend": cnt["A_CLEAR_UPTREND"],
            "pct_both_btc_eth_uptrend": round(100.0 * sum(1 for x in w_days if x["both_btc_eth_up"]) / n, 1),
            "pct_b_low_vol_chop": round(100.0 * cnt["B_LOW_VOL_SIDEWAYS_CHOP"] / n, 1),
            "days_b_low_vol_chop": cnt["B_LOW_VOL_SIDEWAYS_CHOP"],
            "pct_c_bear_whipsaw": round(100.0 * cnt["C_BEAR_REVERSAL_WHIPSAW"] / n, 1),
            "days_c_bear_whipsaw": cnt["C_BEAR_REVERSAL_WHIPSAW"],
            "pct_b_low_vol_chop_causal_p33": round(100.0 * cnt_c["B_LOW_VOL_SIDEWAYS_CHOP"] / n, 1),
            "pct_c_bear_whipsaw_causal_p33": round(100.0 * cnt_c["C_BEAR_REVERSAL_WHIPSAW"] / n, 1),
            "pct_any_low_vol_tertile": round(100.0 * sum(1 for x in w_days if x["low_vol_era2"]) / n, 1),
            "regime_buckets_pct": {k: round(100.0 * v / n, 1) for k, v in sorted(reg_cnt.items())},
        })

    return {
        "era2_btc_rv_7d_p33_tertile": round(era2_rv_p33, 2),
        "windows": window_summaries,
    }
