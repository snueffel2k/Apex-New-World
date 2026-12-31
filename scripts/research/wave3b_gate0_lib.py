#!/usr/bin/env python3
"""
Apex v8.0-LEAN — Wave-3B Gate-0 Precheck Causal Research Library
================================================================
Strictly causal, zero-lookahead pure functions for Wave-3B (Era 2 ONLY):
  - Block 1 (`K13-F`): BTC / Gold Dual Momentum + Volatility Cap (1x Spot BTCUSDT / PAXGUSDT / USDT)
  - Block 2 (`K13-G`): PIT-40 Cross-Sectional Low-Volatility Anomaly (LONG-Only, delisting-safe)
  - Block 3 (`K13-H`): Monday Asia Open Intraday Trend (15m BTCUSDT / ETHUSDT, weekday placebo)

STRICT ZERO-LOOKAHEAD & OOS-PROTECTION CONVENTIONS:
  - Daily bar `date_utc = YYYY-MM-DD` aggregates `[YYYY-MM-DD 00:00, YYYY-MM-DD+1d 00:00)`
    and closes at `close_time_ms = open_time_ms + DAY_MS`.
  - At decision timestamp `decision_ts_ms` (`D 00:00 UTC`), ONLY closed 1D bars with
    `close_time_ms <= decision_ts_ms` may be read (last closed bar is `D - 1d`).
  - For 15m bars, at `decision_ts_ms`, ONLY closed bars with `open_time + 900_000 <= decision_ts_ms`
    may be read; entry occurs at `open` of the bar with `open_time == decision_ts_ms`.
  - All evaluations operate strictly on Era 2 (`2024-12-01 .. 2026-11-30`); Era 1 OOS and Era 0
    are NEVER evaluated.
"""

from __future__ import annotations

import bisect
import collections
import datetime
import math
from dataclasses import dataclass
from typing import Dict, List, Optional, Sequence, Set, Tuple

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
from wave1_signals import DAY_MS, ONE_H_MS, OhlcvBar, floor_to_step
from wave2_signals import BasePerpEvent, SPOT_COST_RT_BPS, compute_ema_series, compute_perp_required_margin_usd
from wave3_gate0_lib import (
    SPOT_MIN_NOTIONAL_BY_SYM,
    SPOT_QTY_STEP_BY_SYM,
    compute_dd_day_corr,
    date_str_to_ms,
    ms_to_date_str,
    percentile,
    summarize_dist,
)

FIFTEEN_M_MS = 15 * 60 * 1000

# Extended spot lot constraints (Bybit V5 Spot verified specs; PAXG proxying Bybit XAUTUSDT)
EXTENDED_SPOT_QTY_STEP: Dict[str, float] = {
    **SPOT_QTY_STEP_BY_SYM,
    "PAXGUSDT": 0.00001,
    "XAUTUSDT": 0.00001,
}
EXTENDED_SPOT_MIN_NOTIONAL: Dict[str, float] = {
    **SPOT_MIN_NOTIONAL_BY_SYM,
    "PAXGUSDT": 5.0,
    "XAUTUSDT": 5.0,
}

# Explicit stablecoin / TradFi / commodity exclusions for PIT-40 crypto low-vol
EXCLUDED_STABLE_OR_TRADFI_PREFIXES = (
    "USDC", "USDE", "FDUSD", "DAI", "TUSD", "BUSD", "USDD", "PYUSD", "USDT", "EUR",
    "PAXG", "XAUT", "XAU", "XAG", "GOLD", "SPY", "QQQ", "NVDA", "TSLA", "AAPL", "XYZ100",
)

# Canonical K13-G Clone-Check set requested in Wave-3B spec
LOW_VOL_CLONE_CHECK_SET: Set[str] = {"BTCUSDT", "ETHUSDT", "TRXUSDT", "BNBUSDT", "PAXGUSDT"}


def is_eligible_pit40_crypto_symbol(symbol: str) -> bool:
    """Fail-closed filter excluding stablecoins and TradFi/commodity tickers from PIT-40 crypto ranking."""
    s = symbol.upper().strip()
    if not s.endswith("USDT"):
        return False
    base = s[:-4]
    if not base:
        return False
    for pref in EXCLUDED_STABLE_OR_TRADFI_PREFIXES:
        if base == pref or s == pref + "USDT":
            return False
    return True


def _sample_std(vals: Sequence[float]) -> float:
    n = len(vals)
    if n < 2:
        return 0.0
    m = sum(vals) / n
    var = sum((x - m) ** 2 for x in vals) / (n - 1)
    return math.sqrt(max(0.0, var))


# =============================================================================
# BLOCK 1: K13-F — BTC / Gold Dual Momentum + Volatility Cap (1x Spot)
# =============================================================================


@dataclass(frozen=True)
class K13FDecision:
    decision_date: str
    decision_ts_ms: int
    selected_asset: Optional[str]          # "BTCUSDT" | "PAXGUSDT" | None (USDT Cash)
    btc_score: Optional[float]
    paxg_score: Optional[float]
    btc_rv_12w: Optional[float]
    paxg_rv_12w: Optional[float]
    selected_rv_12w: Optional[float]
    sleeve_scale: float                    # in [0.0, 1.0]
    target_weights: Dict[str, float]       # portfolio equity fraction per asset (sums to <= pot_weight)


def compute_dual_momentum_and_vol_causal(
    *,
    bars_1d: Sequence[OhlcvBar],
    decision_ts_ms: int,
    return_windows_days: Tuple[int, int, int] = (28, 56, 84),
    vol_window_days: int = 84,
) -> Tuple[Optional[float], Optional[float], Dict[str, Optional[float]]]:
    """
    Strictly causal Dual-Momentum composite (equal-weighted 4W/8W/12W return)
    and annualized 12W rolling realized volatility (`ddof=1`, `sqrt(365)`) at `decision_ts_ms`.

    Uses ONLY closed 1D bars with `close_time_ms <= decision_ts_ms`.
    Fail-closed to `(None, None, ...)` on missing bar, insufficient history, or calendar gaps.
    """
    if not bars_1d:
        return None, None, {"r_4w": None, "r_8w": None, "r_12w": None}
    close_times = [b.close_time_ms for b in bars_1d]
    idx = bisect.bisect_right(close_times, decision_ts_ms) - 1
    max_lag = max(max(return_windows_days), vol_window_days)
    if idx < max_lag or bars_1d[idx].close_time_ms != decision_ts_ms:
        return None, None, {"r_4w": None, "r_8w": None, "r_12w": None}

    # Verify strict calendar continuity across the full lookback [idx - max_lag .. idx]
    if bars_1d[idx].open_time_ms - bars_1d[idx - max_lag].open_time_ms != max_lag * DAY_MS:
        return None, None, {"r_4w": None, "r_8w": None, "r_12w": None}

    c_now = bars_1d[idx].close
    if c_now <= 0.0:
        return None, None, {"r_4w": None, "r_8w": None, "r_12w": None}

    rets_w: List[float] = []
    for lag in return_windows_days:
        c_prev = bars_1d[idx - lag].close
        if c_prev <= 0.0:
            return None, None, {"r_4w": None, "r_8w": None, "r_12w": None}
        rets_w.append(c_now / c_prev - 1.0)
    composite = sum(rets_w) / len(rets_w)

    # 12W (84 daily returns) realized volatility annualized by sqrt(365)
    daily_rets: List[float] = []
    for j in range(idx - vol_window_days + 1, idx + 1):
        c0 = bars_1d[j - 1].close
        c1 = bars_1d[j].close
        if c0 <= 0.0 or c1 <= 0.0:
            return None, None, {"r_4w": None, "r_8w": None, "r_12w": None}
        daily_rets.append(c1 / c0 - 1.0)
    rv_ann = _sample_std(daily_rets) * math.sqrt(365.0)
    if not math.isfinite(rv_ann) or rv_ann <= 0.0:
        return None, None, {"r_4w": None, "r_8w": None, "r_12w": None}

    return composite, rv_ann, {
        "r_4w": rets_w[0],
        "r_8w": rets_w[1],
        "r_12w": rets_w[2],
    }


def evaluate_k13f_rebalance_causal(
    *,
    decision_date: str,
    decision_ts_ms: int,
    btc_bars_1d: Sequence[OhlcvBar],
    paxg_bars_1d: Sequence[OhlcvBar],
    pot_weight: float = 0.30,
    vol_cap_ann: Optional[float] = 0.20,
    return_windows_days: Tuple[int, int, int] = (28, 56, 84),
    vol_window_days: int = 84,
) -> K13FDecision:
    """
    Evaluate K13-F (BTC/Gold Dual Momentum + Vol-Cap) strictly causally at `decision_ts_ms`.
    Selects the asset with higher composite (4W/8W/12W) score if score > 0, else 100% USDT.
    Applies hard annualized 12W realized volatility cap `min(1.0, vol_cap / rv_12w)` to `pot_weight`.
    """
    btc_score, btc_rv, _ = compute_dual_momentum_and_vol_causal(
        bars_1d=btc_bars_1d,
        decision_ts_ms=decision_ts_ms,
        return_windows_days=return_windows_days,
        vol_window_days=vol_window_days,
    )
    paxg_score, paxg_rv, _ = compute_dual_momentum_and_vol_causal(
        bars_1d=paxg_bars_1d,
        decision_ts_ms=decision_ts_ms,
        return_windows_days=return_windows_days,
        vol_window_days=vol_window_days,
    )

    # Fail-closed if either asset lacks causal warmup/continuity
    if btc_score is None or paxg_score is None or btc_rv is None or paxg_rv is None:
        return K13FDecision(
            decision_date=decision_date,
            decision_ts_ms=decision_ts_ms,
            selected_asset=None,
            btc_score=btc_score,
            paxg_score=paxg_score,
            btc_rv_12w=btc_rv,
            paxg_rv_12w=paxg_rv,
            selected_rv_12w=None,
            sleeve_scale=0.0,
            target_weights={"BTCUSDT": 0.0, "PAXGUSDT": 0.0},
        )

    best_asset: Optional[str] = None
    best_score = 0.0
    best_rv: Optional[float] = None
    if btc_score >= paxg_score and btc_score > 0.0:
        best_asset = "BTCUSDT"
        best_score = btc_score
        best_rv = btc_rv
    elif paxg_score > btc_score and paxg_score > 0.0:
        best_asset = "PAXGUSDT"
        best_score = paxg_score
        best_rv = paxg_rv

    if best_asset is None or best_rv is None or best_score <= 0.0:
        return K13FDecision(
            decision_date=decision_date,
            decision_ts_ms=decision_ts_ms,
            selected_asset=None,
            btc_score=btc_score,
            paxg_score=paxg_score,
            btc_rv_12w=btc_rv,
            paxg_rv_12w=paxg_rv,
            selected_rv_12w=None,
            sleeve_scale=0.0,
            target_weights={"BTCUSDT": 0.0, "PAXGUSDT": 0.0},
        )

    scale = 1.0 if vol_cap_ann is None else min(1.0, max(0.0, vol_cap_ann / best_rv))
    target_w = {"BTCUSDT": 0.0, "PAXGUSDT": 0.0}
    target_w[best_asset] = pot_weight * scale

    return K13FDecision(
        decision_date=decision_date,
        decision_ts_ms=decision_ts_ms,
        selected_asset=best_asset,
        btc_score=btc_score,
        paxg_score=paxg_score,
        btc_rv_12w=btc_rv,
        paxg_rv_12w=paxg_rv,
        selected_rv_12w=best_rv,
        sleeve_scale=scale,
        target_weights=target_w,
    )


def simulate_spot_rebalance_coupled(
    *,
    dates_utc: Sequence[str],
    symbols: Sequence[str],
    daily_by_sym_date: Dict[str, Dict[str, OhlcvBar]],
    target_weights_by_date: Dict[str, Dict[str, float]],
    base_trades: Optional[Sequence[BasePerpEvent]] = None,
    base_daily_ret_by_date: Optional[Dict[str, float]] = None,
    base_margin_trades: Optional[Sequence[BasePerpEvent]] = None,
    preset_id: str = "C1_VIP0_BASE",
    rt_cost_bps_override: Optional[float] = None,
    initial_equity_usd: float = 2000.0,
    boot_iters: int = 10_000,
    delisting_ms_by_sym: Optional[Dict[str, int]] = None,
    qty_step_by_sym: Optional[Dict[str, float]] = None,
    min_notional_by_sym: Optional[Dict[str, float]] = None,
) -> dict:
    """
    Generic, 1:1 parity Joint Daily-MtM + UTA ISOLATED_MARGIN Free-Margin + SAFE-04
    Spot Overlay Simulator matching `wave3_gate0_lib.simulate_k13a_spot_coupled`.

    - On any date `d` present in `target_weights_by_date`, rebalances spot holdings at `open[d]`
      to the causal target weights (selling reductions/exits first to free USDT cash, then buying
      additions/entries subject to free USDT cash, `min_notional`, and `qty_step`).
    - Only trades the notional delta when staying in the same asset (avoids artificial fee churn).
    - Handles causal forced delisting closes if `delisting_ms_by_sym` triggers during holding.
    - Tracks both Joint (`v8.0-LEAN + Spot Sleeve`) and Standalone (`Spot Sleeve` on `initial_equity_usd`)
      accounts, UTA free margin, `SAFE-04`, holding episodes (for `trades/year` & `exTop2`),
      weight-over-time telemetry, and block-bootstrap `G5`.
    """
    spot_rt_bps = rt_cost_bps_override if rt_cost_bps_override is not None else SPOT_COST_RT_BPS[preset_id]
    spot_leg_fee = (spot_rt_bps * 0.5) / 10_000.0
    delist_fee = 0.0055  # 50 bps delisting slip + 5 bps fee (matches Digital Twin)
    trade_mode = base_trades is not None
    step_map = qty_step_by_sym or EXTENDED_SPOT_QTY_STEP
    min_not_map = min_notional_by_sym or EXTENDED_SPOT_MIN_NOTIONAL
    delist_map = delisting_ms_by_sym or {}

    entries_by_date: Dict[str, List[BasePerpEvent]] = collections.defaultdict(list)
    if base_trades:
        for tr in sorted(base_trades, key=lambda t: (t.opened_at_ms, t.trade_id)):
            entries_by_date[ms_to_date_str(tr.opened_at_ms)].append(tr)

    margin_entries_by_date: Dict[str, List[BasePerpEvent]] = collections.defaultdict(list)
    if not trade_mode and base_margin_trades:
        for tr in sorted(base_margin_trades, key=lambda t: (t.opened_at_ms, t.trade_id)):
            margin_entries_by_date[ms_to_date_str(tr.opened_at_ms)].append(tr)

    # Joint portfolio state
    cash_usdt = float(initial_equity_usd)
    spot_qty: Dict[str, float] = {s: 0.0 for s in symbols}
    peak_equity = float(initial_equity_usd)
    kill_switch_halted = False
    kill_switch_date: Optional[str] = None
    max_intraday_dd_pct = 0.0

    # Standalone spot-only state (same portfolio equity fraction)
    so_cash = float(initial_equity_usd)
    so_qty: Dict[str, float] = {s: 0.0 for s in symbols}
    so_active_ep: Dict[str, Optional[dict]] = {s: None for s in symbols}
    so_episodes: List[dict] = []

    open_perps: List[Tuple[BasePerpEvent, float, float]] = []
    closed_history: List[Tuple[int, float, bool]] = []

    accepted_base = 0
    rej_base_margin = 0
    rej_base_safe04_24h = 0
    rej_base_safe04_dd = 0
    spot_lot_drops = 0
    so_rebalance_orders = 0
    so_total_traded_notional = 0.0
    so_total_fees_usd = 0.0
    delisting_forced_exits = 0

    min_free_usdt_usd = float("inf")
    min_free_usdt_pct_eq = float("inf")
    max_open_perp_margin_pct_eq = 0.0

    # Daily weight telemetry (standalone spot account EOD weights)
    weight_sum_by_sym: Dict[str, float] = {s: 0.0 for s in symbols}
    active_weight_vals_by_sym: Dict[str, List[float]] = {s: [] for s in symbols}
    days_held_by_sym: Dict[str, int] = {s: 0 for s in symbols}
    days_any_in = 0
    days_cash_only = 0
    usdt_weight_sum = 0.0

    daily_ret_dec: List[float] = []
    daily_so_ret_dec: List[float] = []
    daily_eq_curve: List[float] = []

    def _bar_or_none(sym: str, d: str) -> Optional[OhlcvBar]:
        return daily_by_sym_date.get(sym, {}).get(d)

    def mark_spot_val(qty_map: Dict[str, float], d: str, use_open: bool = False) -> float:
        tot = 0.0
        for s in symbols:
            q = qty_map[s]
            if q > 0.0:
                b = _bar_or_none(s, d)
                if b is not None:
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

    def close_so_episode(sym: str, exit_px: float, exit_ts_ms: int, exit_date: str, reason: str, fee_rate: float) -> None:
        nonlocal so_cash, so_rebalance_orders, so_total_traded_notional, so_total_fees_usd
        q = so_qty[sym]
        if q <= 0.0:
            return
        notional = q * exit_px
        fee = notional * fee_rate
        so_cash += notional - fee
        so_qty[sym] = 0.0
        so_rebalance_orders += 1
        so_total_traded_notional += notional
        so_total_fees_usd += fee
        ep = so_active_ep[sym]
        if ep is not None:
            ep["realized_cashflow"] += notional - fee
            ep["fees_usd"] += fee
            net_usd = ep["realized_cashflow"]
            hold_days = max(1, int(round((exit_ts_ms - ep["entry_ts_ms"]) / DAY_MS)))
            so_episodes.append({
                "symbol": sym,
                "entry_date": ep["entry_date"],
                "exit_date": exit_date,
                "hold_days": hold_days,
                "net_usd": round(net_usd, 4),
                "fees_usd": round(ep["fees_usd"], 4),
                "port_r": round(net_usd / max(1e-6, ep["entry_eq"] * 0.005), 4),
                "exit_reason": reason,
            })
            so_active_ep[sym] = None

    def rebalance_account(
        *,
        is_so: bool,
        targets: Dict[str, float],
        d: str,
        day_start_ms: int,
        eq_00: float,
    ) -> None:
        nonlocal cash_usdt, so_cash, spot_lot_drops, so_rebalance_orders, so_total_traded_notional, so_total_fees_usd
        q_map = so_qty if is_so else spot_qty

        # Step A: Full exits and partial trims first (frees cash)
        for sym in symbols:
            b = _bar_or_none(sym, d)
            if b is None:
                continue
            px = b.open
            tgt_w = max(0.0, float(targets.get(sym, 0.0)))
            cur_q = q_map[sym]
            cur_val = cur_q * px
            tgt_val = tgt_w * eq_00
            step = step_map.get(sym, 0.00001)
            min_not = min_not_map.get(sym, 5.0)

            if tgt_w <= 0.0 and cur_q > 0.0:
                if is_so:
                    close_so_episode(sym, px, day_start_ms, d, "REBALANCE_EXIT", spot_leg_fee)
                else:
                    not_s = cur_q * px
                    fee = not_s * spot_leg_fee
                    cash_usdt += not_s - fee
                    q_map[sym] = 0.0
            elif cur_val > tgt_val and cur_q > 0.0:
                diff_usd = cur_val - tgt_val
                if diff_usd >= min_not:
                    sell_q = min(cur_q, floor_to_step(diff_usd / px, step))
                    sell_not = sell_q * px
                    if sell_q > 0.0 and sell_not >= min_not:
                        fee = sell_not * spot_leg_fee
                        q_map[sym] = max(0.0, cur_q - sell_q)
                        if is_so:
                            so_cash += sell_not - fee
                            so_rebalance_orders += 1
                            so_total_traded_notional += sell_not
                            so_total_fees_usd += fee
                            ep = so_active_ep[sym]
                            if ep is not None:
                                ep["realized_cashflow"] += sell_not - fee
                                ep["fees_usd"] += fee
                        else:
                            cash_usdt += sell_not - fee

        # Step B: Entries and partial adds second
        for sym in symbols:
            b = _bar_or_none(sym, d)
            if b is None:
                continue
            px = b.open
            tgt_w = max(0.0, float(targets.get(sym, 0.0)))
            if tgt_w <= 0.0:
                continue
            cur_q = q_map[sym]
            cur_val = cur_q * px
            tgt_val = tgt_w * eq_00
            step = step_map.get(sym, 0.00001)
            min_not = min_not_map.get(sym, 5.0)
            diff_usd = tgt_val - cur_val
            if diff_usd < min_not:
                # If entering from flat and target < min_not, record a lot drop
                if not is_so and cur_q == 0.0 and tgt_val > 0.0:
                    spot_lot_drops += 1
                continue

            if is_so:
                avail = max(0.0, so_cash / (1.0 + spot_leg_fee))
            else:
                used_pm = sum(m for _, m, _ in open_perps)
                avail = max(0.0, (cash_usdt - used_pm) / (1.0 + spot_leg_fee))

            buy_usd = min(diff_usd, avail)
            buy_q = floor_to_step(buy_usd / px, step)
            buy_not = buy_q * px
            if buy_q > 0.0 and buy_not >= min_not:
                fee = buy_not * spot_leg_fee
                was_flat = (cur_q <= 0.0)
                q_map[sym] = cur_q + buy_q
                if is_so:
                    so_cash -= buy_not + fee
                    so_rebalance_orders += 1
                    so_total_traded_notional += buy_not
                    so_total_fees_usd += fee
                    if was_flat:
                        so_active_ep[sym] = {
                            "entry_date": d,
                            "entry_ts_ms": day_start_ms,
                            "entry_eq": eq_00,
                            "realized_cashflow": -(buy_not + fee),
                            "fees_usd": fee,
                        }
                    else:
                        ep = so_active_ep[sym]
                        if ep is not None:
                            ep["realized_cashflow"] -= (buy_not + fee)
                            ep["fees_usd"] += fee
                else:
                    cash_usdt -= buy_not + fee
            elif not is_so and cur_q == 0.0:
                spot_lot_drops += 1

    for d in dates_utc:
        day_start_ms = date_str_to_ms(d)
        day_end_ms = day_start_ms + DAY_MS

        sod_eq = cash_usdt + mark_spot_val(spot_qty, d, use_open=True)
        sod_so_eq = so_cash + mark_spot_val(so_qty, d, use_open=True)

        # 1. Close perps maturing at/before 00:00 UTC
        if trade_mode:
            close_perps_up_to(day_start_ms, d, use_open=True)
        else:
            open_perps[:] = [item for item in open_perps if item[0].closed_at_ms > day_start_ms]

        eq_00 = cash_usdt + mark_spot_val(spot_qty, d, use_open=True)
        so_eq_00 = so_cash + mark_spot_val(so_qty, d, use_open=True)

        # 2. Scheduled rebalance (or kill-switch liquidation on joint account)
        if kill_switch_halted:
            zero_t = {s: 0.0 for s in symbols}
            rebalance_account(is_so=False, targets=zero_t, d=d, day_start_ms=day_start_ms, eq_00=eq_00)
        elif d in target_weights_by_date:
            rebalance_account(is_so=False, targets=target_weights_by_date[d], d=d, day_start_ms=day_start_ms, eq_00=eq_00)

        if d in target_weights_by_date:
            rebalance_account(is_so=True, targets=target_weights_by_date[d], d=d, day_start_ms=day_start_ms, eq_00=so_eq_00)

        # 2b. Causal delisting forced close if any held symbol delists on day `d`
        for sym in symbols:
            dl_ms = delist_map.get(sym, 0)
            if dl_ms > 0 and day_start_ms <= dl_ms < day_end_ms:
                b = _bar_or_none(sym, d)
                if b is not None:
                    if spot_qty[sym] > 0.0:
                        not_s = spot_qty[sym] * b.close
                        cash_usdt += not_s * (1.0 - delist_fee)
                        spot_qty[sym] = 0.0
                        delisting_forced_exits += 1
                    if so_qty[sym] > 0.0:
                        close_so_episode(sym, b.close, dl_ms, d, "DELISTING_FORCE_CLOSE", delist_fee)

        # 3. Intraday Perp entries & closes + UTA Free-Margin verification
        if trade_mode:
            for tr in entries_by_date.get(d, ()):
                close_perps_up_to(tr.opened_at_ms, d, use_open=True)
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
            close_perps_up_to(day_end_ms - 1, d, use_open=False)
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
                cash_usdt += sod_eq * base_r_dec
            open_perps[:] = [item for item in open_perps if item[0].closed_at_ms > day_end_ms - 1]

        # 4. EOD MtM + worst-case intraday low kill-switch check
        intraday_low_eq = cash_usdt + sum(
            spot_qty[s] * daily_by_sym_date[s][d].low
            for s in symbols
            if spot_qty[s] > 0.0 and _bar_or_none(s, d) is not None
        )
        if update_dd_and_ks(intraday_low_eq, d):
            for sym in symbols:
                if spot_qty[sym] > 0.0 and _bar_or_none(sym, d) is not None:
                    not_s = spot_qty[sym] * daily_by_sym_date[sym][d].close
                    cash_usdt += not_s * (1.0 - spot_leg_fee)
                    spot_qty[sym] = 0.0

        eod_eq = cash_usdt + mark_spot_val(spot_qty, d, use_open=False)
        update_dd_and_ks(eod_eq, d)
        eod_so_eq = so_cash + mark_spot_val(so_qty, d, use_open=False)

        # Standalone daily weight telemetry
        any_held = False
        if eod_so_eq > 0.0:
            for s in symbols:
                q = so_qty[s]
                b = _bar_or_none(s, d)
                w = (q * b.close / eod_so_eq) if (q > 0.0 and b is not None) else 0.0
                weight_sum_by_sym[s] += w
                if q > 0.0:
                    days_held_by_sym[s] += 1
                    active_weight_vals_by_sym[s].append(w * 100.0)
                    any_held = True
            usdt_weight_sum += max(0.0, so_cash / eod_so_eq)
        if any_held:
            days_any_in += 1
        else:
            days_cash_only += 1

        d_ret = (eod_eq / sod_eq - 1.0) if sod_eq > 0 else 0.0
        so_ret = (eod_so_eq / sod_so_eq - 1.0) if sod_so_eq > 0 else 0.0
        daily_ret_dec.append(d_ret)
        daily_so_ret_dec.append(so_ret)
        daily_eq_curve.append(eod_eq)

    # Terminal MtM for open standalone episodes (no exit double fee, matching K13-A)
    last_d = dates_utc[-1]
    last_ms = date_str_to_ms(last_d) + DAY_MS
    so_ep_all = list(so_episodes)
    for sym in symbols:
        if so_qty[sym] > 0.0 and so_active_ep[sym] is not None and _bar_or_none(sym, last_d) is not None:
            ep = so_active_ep[sym]
            val_end = so_qty[sym] * daily_by_sym_date[sym][last_d].close
            net_usd = ep["realized_cashflow"] + val_end
            hold_days = max(1, int(round((last_ms - ep["entry_ts_ms"]) / DAY_MS)))
            so_ep_all.append({
                "symbol": sym,
                "entry_date": ep["entry_date"],
                "exit_date": last_d,
                "hold_days": hold_days,
                "net_usd": round(net_usd, 4),
                "fees_usd": round(ep["fees_usd"], 4),
                "port_r": round(net_usd / max(1e-6, ep["entry_eq"] * 0.005), 4),
                "exit_reason": "OPEN_MTM_END",
            })

    n_days = max(1, len(dates_utc))
    years = max(1e-6, n_days / 365.25)
    final_eq = daily_eq_curve[-1] if daily_eq_curve else initial_equity_usd
    final_so_eq = so_cash + mark_spot_val(so_qty, last_d, use_open=False)

    close_dd, max_uw = equity_drawdown_stats(daily_ret_dec)
    so_dd, so_uw = equity_drawdown_stats(daily_so_ret_dec)
    psr = psr_dsr_stats(daily_ret_dec, trial_k=12)
    so_psr = psr_dsr_stats(daily_so_ret_dec, trial_k=12)
    g5_pct = block_bootstrap_dd25_prob(daily_ret_dec, block_size=5, iterations=boot_iters, seed=42)

    so_r_vals = [float(ep["port_r"]) for ep in so_ep_all]
    so_r_sorted = sorted(so_r_vals, reverse=True)
    ex_top2_r = sum(so_r_sorted[2:]) if len(so_r_sorted) > 2 else 0.0
    so_net_r = sum(so_r_vals)
    so_ret_pct = (final_so_eq / initial_equity_usd - 1.0) * 100.0

    weight_profile = {
        "pct_days_any_in": round(100.0 * days_any_in / n_days, 2),
        "pct_days_cash_only": round(100.0 * days_cash_only / n_days, 2),
        "mean_usdt_weight_pct": round(100.0 * usdt_weight_sum / n_days, 2),
        "by_symbol": {
            s: {
                "days_held": days_held_by_sym[s],
                "pct_days_held": round(100.0 * days_held_by_sym[s] / n_days, 2),
                "mean_uncond_weight_pct": round(100.0 * weight_sum_by_sym[s] / n_days, 2),
                "mean_active_weight_pct": round(
                    sum(active_weight_vals_by_sym[s]) / len(active_weight_vals_by_sym[s]), 2
                ) if active_weight_vals_by_sym[s] else 0.0,
                "median_active_weight_pct": round(
                    percentile(active_weight_vals_by_sym[s], 50.0) or 0.0, 2
                ) if active_weight_vals_by_sym[s] else 0.0,
            }
            for s in symbols
        },
    }

    return {
        "preset_id": preset_id,
        "spot_rt_bps": spot_rt_bps,
        "initial_equity_usd": initial_equity_usd,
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
            "n_episodes": len(so_ep_all),
            "episodes_per_year": round(len(so_ep_all) / years, 2),
            "rebalance_orders": so_rebalance_orders,
            "orders_per_year": round(so_rebalance_orders / years, 2),
            "annualized_turnover_pct": round((so_total_traded_notional / initial_equity_usd) / years * 100.0, 1),
            "total_fees_usd": round(so_total_fees_usd, 2),
            "avg_hold_days": round(sum(ep["hold_days"] for ep in so_ep_all) / max(1, len(so_ep_all)), 1),
            "final_equity_usd": round(final_so_eq, 2),
            "return_pct": round(so_ret_pct, 2),
            "net_port_r": round(so_net_r, 2),
            "ex_top2_r": round(ex_top2_r, 2),
            "pf": round(profit_factor(so_r_vals), 3),
            "sharpe": round(so_psr["sharpe"], 3),
            "max_dd_pct": round(so_dd, 2),
            "max_uw_days": so_uw,
            "delisting_forced_exits": delisting_forced_exits,
        },
        "weight_profile": weight_profile,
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
        "episodes": so_ep_all,
    }


# =============================================================================
# BLOCK 2: K13-G — PIT-40 Cross-Sectional Low-Volatility Anomaly (LONG-Only)
# =============================================================================


def compute_realized_vol_nd_causal(
    *,
    bars_1d: Sequence[OhlcvBar],
    decision_ts_ms: int,
    vol_window_days: int = 30,
) -> Optional[float]:
    """
    Strictly causal `vol_window_days` realized annualized volatility (`ddof=1`, `sqrt(365)`)
    at `decision_ts_ms` (`D 00:00 UTC`), using ONLY closed 1D bars with `close_time_ms <= decision_ts_ms`.
    Fail-closed on missing bar, insufficient history, or calendar gaps.
    """
    if not bars_1d:
        return None
    close_times = [b.close_time_ms for b in bars_1d]
    idx = bisect.bisect_right(close_times, decision_ts_ms) - 1
    if idx < vol_window_days or bars_1d[idx].close_time_ms != decision_ts_ms:
        return None
    if bars_1d[idx].open_time_ms - bars_1d[idx - vol_window_days].open_time_ms != vol_window_days * DAY_MS:
        return None
    rets: List[float] = []
    for j in range(idx - vol_window_days + 1, idx + 1):
        c0 = bars_1d[j - 1].close
        c1 = bars_1d[j].close
        if c0 <= 0.0 or c1 <= 0.0:
            return None
        rets.append(c1 / c0 - 1.0)
    rv = _sample_std(rets) * math.sqrt(365.0)
    return rv if (math.isfinite(rv) and rv > 0.0) else None


def rank_pit40_vol_quintiles_causal(
    *,
    decision_date: str,
    decision_ts_ms: int,
    pit40_active_syms: Set[str],
    daily_bars_by_sym: Dict[str, Sequence[OhlcvBar]],
    delisting_ms_by_sym: Dict[str, int],
    vol_window_days: int = 30,
    n_quintiles: int = 5,
) -> Tuple[List[Tuple[str, float]], Dict[str, List[str]]]:
    """
    Strictly causal cross-sectional ranking of active PIT-40 crypto symbols by realized `30d` vol
    at `decision_ts_ms`. Includes any coin that is still trading at `decision_ts_ms` even if it
    delists later (zero survivorship bias!).

    Returns:
      - sorted list of `(symbol, rv_30d)` ascending (lowest vol first, tie-broken by symbol name)
      - quintile dict `{"Q1": [...], ..., "Q5": [...]}`
    """
    ranked: List[Tuple[str, float]] = []
    for sym in sorted(pit40_active_syms):
        if not is_eligible_pit40_crypto_symbol(sym):
            continue
        dl_ms = delisting_ms_by_sym.get(sym, 0)
        if dl_ms > 0 and decision_ts_ms >= dl_ms:
            continue
        bars = daily_bars_by_sym.get(sym)
        if not bars:
            continue
        rv = compute_realized_vol_nd_causal(bars_1d=bars, decision_ts_ms=decision_ts_ms, vol_window_days=vol_window_days)
        if rv is None:
            continue
        ranked.append((sym, rv))

    ranked.sort(key=lambda x: (x[1], x[0]))
    quintiles: Dict[str, List[str]] = {f"Q{i + 1}": [] for i in range(n_quintiles)}
    m = len(ranked)
    if m < n_quintiles:
        return ranked, quintiles

    base_sz = m // n_quintiles
    rem = m % n_quintiles
    pos = 0
    for q in range(n_quintiles):
        sz = base_sz + (1 if q < rem else 0)
        quintiles[f"Q{q + 1}"] = [sym for sym, _ in ranked[pos : pos + sz]]
        pos += sz
    return ranked, quintiles


def run_pit40_low_vol_quintile_study(
    *,
    dates_utc: Sequence[str],
    pit40_by_month: Dict[str, Set[str]],
    daily_bars_by_sym: Dict[str, Sequence[OhlcvBar]],
    daily_by_sym_date: Dict[str, Dict[str, OhlcvBar]],
    delisting_ms_by_sym: Dict[str, int],
    rebalance_days: int = 30,
    vol_window_days: int = 30,
) -> dict:
    """
    Layer 1 Raw-Physics & Lie-Detector Study (`0 bps`, strictly causal PIT-40 incl. delistings)
    for Q1 (lowest 30d vol) through Q5 (highest 30d vol) + Q1-Q5 spread + Equal-Weight PIT-40.
    """
    rebal_indices = list(range(0, len(dates_utc), rebalance_days))
    q_names = ["Q1", "Q2", "Q3", "Q4", "Q5", "EW_ALL"]

    daily_rets_by_q: Dict[str, List[float]] = {q: [] for q in q_names}
    period_rets_by_q: Dict[str, List[float]] = {q: [] for q in q_names}
    coin_period_rets_by_q: Dict[str, List[float]] = {q: [] for q in q_names}
    q1_coin_day_counts: Dict[str, int] = collections.Counter()
    q1_total_coin_days = 0
    q1_clone_coin_days = 0
    q1_rebal_snapshots: List[dict] = []
    delistings_hit: List[dict] = []
    eligible_counts: List[int] = []

    for r_pos, start_idx in enumerate(rebal_indices):
        end_idx = rebal_indices[r_pos + 1] if r_pos + 1 < len(rebal_indices) else len(dates_utc)
        d_rebal = dates_utc[start_idx]
        ts_rebal = date_str_to_ms(d_rebal)
        ym = d_rebal[:7]
        active_syms = pit40_by_month.get(ym, set())
        ranked, quintiles = rank_pit40_vol_quintiles_causal(
            decision_date=d_rebal,
            decision_ts_ms=ts_rebal,
            pit40_active_syms=active_syms,
            daily_bars_by_sym=daily_bars_by_sym,
            delisting_ms_by_sym=delisting_ms_by_sym,
            vol_window_days=vol_window_days,
            n_quintiles=5,
        )
        eligible_counts.append(len(ranked))
        rv_lookup = {s: rv for s, rv in ranked}
        buckets = {**quintiles, "EW_ALL": [s for s, _ in ranked]}
        q1_syms = quintiles["Q1"]
        q1_rebal_snapshots.append({
            "date": d_rebal,
            "n_eligible": len(ranked),
            "q1_syms": q1_syms,
            "q1_median_rv_pct": round((percentile([rv_lookup[s] * 100.0 for s in q1_syms], 50.0) or 0.0), 2) if q1_syms else None,
            "q5_median_rv_pct": round((percentile([rv_lookup[s] * 100.0 for s in quintiles["Q5"]], 50.0) or 0.0), 2) if quintiles["Q5"] else None,
        })

        # Simulate buy-and-hold equal-weight portfolio within [start_idx .. end_idx - 1]
        for q in q_names:
            syms_q = buckets[q]
            if not syms_q:
                for _ in range(start_idx, end_idx):
                    daily_rets_by_q[q].append(0.0)
                period_rets_by_q[q].append(0.0)
                continue

            # Equal weight 1/K at open[d_rebal]
            w_init = 1.0 / len(syms_q)
            val_by_sym: Dict[str, float] = {}
            alive_by_sym: Dict[str, bool] = {}
            entry_px_by_sym: Dict[str, float] = {}
            for s in syms_q:
                b0 = daily_by_sym_date.get(s, {}).get(d_rebal)
                if b0 is not None and b0.open > 0.0:
                    val_by_sym[s] = w_init
                    alive_by_sym[s] = True
                    entry_px_by_sym[s] = b0.open
                else:
                    val_by_sym[s] = w_init
                    alive_by_sym[s] = False
                    entry_px_by_sym[s] = 0.0

            prev_total = 1.0
            for idx_d in range(start_idx, end_idx):
                d = dates_utc[idx_d]
                d_start_ms = date_str_to_ms(d)
                d_end_ms = d_start_ms + DAY_MS
                for s in syms_q:
                    if not alive_by_sym[s]:
                        continue
                    b = daily_by_sym_date.get(s, {}).get(d)
                    if b is None or b.open <= 0.0:
                        alive_by_sym[s] = False
                        continue
                    # Mark to close from prior close (or entry open on start_idx)
                    if idx_d == start_idx:
                        r_day = b.close / b.open - 1.0
                    else:
                        prev_b = daily_by_sym_date.get(s, {}).get(dates_utc[idx_d - 1])
                        r_day = (b.close / prev_b.close - 1.0) if (prev_b and prev_b.close > 0.0) else 0.0
                    val_by_sym[s] *= (1.0 + r_day)

                    if q == "Q1":
                        q1_coin_day_counts[s] += 1
                        q1_total_coin_days += 1
                        if s in LOW_VOL_CLONE_CHECK_SET:
                            q1_clone_coin_days += 1

                    # Causal delisting forced freeze in USDT at last bar close
                    dl_ms = delisting_ms_by_sym.get(s, 0)
                    if dl_ms > 0 and d_start_ms <= dl_ms < d_end_ms:
                        alive_by_sym[s] = False
                        if q != "EW_ALL":
                            delistings_hit.append({
                                "quintile": q,
                                "symbol": s,
                                "delist_date": d,
                                "rebal_date": d_rebal,
                                "period_ret_pct": round((val_by_sym[s] / w_init - 1.0) * 100.0, 2),
                            })

                cur_total = sum(val_by_sym.values())
                d_ret = (cur_total / prev_total - 1.0) if prev_total > 0.0 else 0.0
                daily_rets_by_q[q].append(d_ret)
                prev_total = cur_total

            period_rets_by_q[q].append((prev_total - 1.0) * 100.0)
            for s in syms_q:
                coin_period_rets_by_q[q].append((val_by_sym[s] / w_init - 1.0) * 100.0)

    def summarize_q(daily_r: Sequence[float], per_r: Sequence[float], coin_r: Sequence[float]) -> dict:
        eq = 1.0
        for r in daily_r:
            eq *= (1.0 + r)
        n_d = max(1, len(daily_r))
        yrs = n_d / 365.25
        cum_ret = (eq - 1.0) * 100.0
        ann_ret = ((eq ** (1.0 / yrs)) - 1.0) * 100.0 if eq > 0 else -100.0
        ann_vol = _sample_std(daily_r) * math.sqrt(365.0) * 100.0
        dd, uw = equity_drawdown_stats(daily_r)
        psr = psr_dsr_stats(daily_r, trial_k=12)
        per_sorted = sorted(per_r, reverse=True)
        ex_top3_periods_sum = sum(per_sorted[3:]) if len(per_sorted) > 3 else 0.0
        # Compounded return excluding top 3 rebalance periods
        eq_ex3 = 1.0
        for pr in per_sorted[3:]:
            eq_ex3 *= (1.0 + pr / 100.0)
        ex_top3_comp_pct = (eq_ex3 - 1.0) * 100.0 if len(per_sorted) > 3 else 0.0
        coin_sorted = sorted(coin_r, reverse=True)
        ex_top3_coin_mean = (sum(coin_sorted[3:]) / len(coin_sorted[3:])) if len(coin_sorted) > 3 else 0.0
        return {
            "cum_ret_pct": round(cum_ret, 2),
            "ann_ret_pct": round(ann_ret, 2),
            "ann_vol_pct": round(ann_vol, 2),
            "sharpe": round(psr["sharpe"], 3),
            "hac_t": round(newey_west_hac_t(daily_r), 3),
            "max_dd_pct": round(dd, 2),
            "max_uw_days": uw,
            "n_periods": len(per_r),
            "ex_top3_periods_comp_pct": round(ex_top3_comp_pct, 2),
            "ex_top3_periods_sum_pct": round(ex_top3_periods_sum, 2),
            "coin_period_mean_pct": round(sum(coin_r) / max(1, len(coin_r)), 3),
            "coin_period_ex_top3_mean_pct": round(ex_top3_coin_mean, 3),
        }

    q_summary = {q: summarize_q(daily_rets_by_q[q], period_rets_by_q[q], coin_period_rets_by_q[q]) for q in q_names}

    # Long Q1 / Short Q5 daily spread (equal 100% long Q1, 100% short Q5, zero funding/fees)
    q1_minus_q5_daily = [a - b for a, b in zip(daily_rets_by_q["Q1"], daily_rets_by_q["Q5"])]
    q1_minus_q5_per = [a - b for a, b in zip(period_rets_by_q["Q1"], period_rets_by_q["Q5"])]
    spread_summary = summarize_q(q1_minus_q5_daily, q1_minus_q5_per, q1_minus_q5_per)

    # Spread attribution: Q1 cumulative vs -Q5 cumulative (linear log-return additive decomposition!)
    q1_log_sum = sum(math.log(max(1e-9, 1.0 + r)) for r in daily_rets_by_q["Q1"])
    q5_log_sum = sum(math.log(max(1e-9, 1.0 + r)) for r in daily_rets_by_q["Q5"])
    spread_log = q1_log_sum - q5_log_sum
    q1_share_pct = round(100.0 * q1_log_sum / spread_log, 1) if abs(spread_log) > 1e-9 else None
    q5_short_share_pct = round(100.0 * (-q5_log_sum) / spread_log, 1) if abs(spread_log) > 1e-9 else None

    top10_q1 = [
        {
            "symbol": sym,
            "coin_days": cnt,
            "pct_of_q1_days": round(100.0 * cnt / max(1, q1_total_coin_days), 2),
        }
        for sym, cnt in sorted(q1_coin_day_counts.items(), key=lambda x: (-x[1], x[0]))[:12]
    ]

    return {
        "rebalance_days": rebalance_days,
        "vol_window_days": vol_window_days,
        "n_rebalances": len(rebal_indices),
        "eligible_coins_min_med_max": [
            min(eligible_counts) if eligible_counts else 0,
            int(percentile(eligible_counts, 50.0) or 0),
            max(eligible_counts) if eligible_counts else 0,
        ],
        "quintiles": q_summary,
        "q1_minus_q5_spread": {
            **spread_summary,
            "q1_cum_ret_pct": q_summary["Q1"]["cum_ret_pct"],
            "q5_cum_ret_pct": q_summary["Q5"]["cum_ret_pct"],
            "q1_log_contribution_pct": q1_share_pct,
            "q5_decay_log_contribution_pct": q5_short_share_pct,
        },
        "clone_check": {
            "clone_set": sorted(LOW_VOL_CLONE_CHECK_SET),
            "q1_total_coin_days": q1_total_coin_days,
            "q1_clone_coin_days": q1_clone_coin_days,
            "q1_clone_pct": round(100.0 * q1_clone_coin_days / max(1, q1_total_coin_days), 2),
            "top12_q1_coins": top10_q1,
        },
        "delistings_hit": delistings_hit,
        "daily_rets_by_q": daily_rets_by_q,
    }


def build_k13g_top5_spot_targets(
    *,
    dates_utc: Sequence[str],
    pit40_by_month: Dict[str, Set[str]],
    daily_bars_by_sym: Dict[str, Sequence[OhlcvBar]],
    delisting_ms_by_sym: Dict[str, int],
    pot_weight: float = 0.30,
    top_k: int = 5,
    rebalance_days: int = 30,
    vol_window_days: int = 30,
    use_ema50_gate: bool = False,
) -> Dict[str, Dict[str, float]]:
    """
    Build strictly causal target spot weights for K13-G Layer 2/3 wrapper:
    Top-5 lowest 30d-vol PIT-40 coins, equal-weighted inside `pot_weight` (6% each),
    rebalanced every `rebalance_days`, optionally gated by `close[D-1] > EMA(50)[D-1]`
    (failing slots fall back to USDT cash).
    """
    ema50_by_sym_close_ms: Dict[str, Dict[int, Optional[float]]] = {}
    if use_ema50_gate:
        for sym, bars in daily_bars_by_sym.items():
            closes = [b.close for b in bars]
            emas = compute_ema_series(closes, 50)
            ema50_by_sym_close_ms[sym] = {b.close_time_ms: e for b, e in zip(bars, emas)}

    targets_by_date: Dict[str, Dict[str, float]] = {}
    for idx_d in range(0, len(dates_utc), rebalance_days):
        d = dates_utc[idx_d]
        ts = date_str_to_ms(d)
        ranked, _ = rank_pit40_vol_quintiles_causal(
            decision_date=d,
            decision_ts_ms=ts,
            pit40_active_syms=pit40_by_month.get(d[:7], set()),
            daily_bars_by_sym=daily_bars_by_sym,
            delisting_ms_by_sym=delisting_ms_by_sym,
            vol_window_days=vol_window_days,
            n_quintiles=5,
        )
        top_syms = [s for s, _ in ranked[:top_k]]
        slot_w = pot_weight / float(top_k)
        w_map: Dict[str, float] = {}
        for s in top_syms:
            if not use_ema50_gate:
                w_map[s] = slot_w
            else:
                bars = daily_bars_by_sym[s]
                cts = [b.close_time_ms for b in bars]
                b_idx = bisect.bisect_right(cts, ts) - 1
                if b_idx >= 0 and bars[b_idx].close_time_ms == ts:
                    e50 = ema50_by_sym_close_ms[s].get(ts)
                    if e50 is not None and bars[b_idx].close > e50:
                        w_map[s] = slot_w
        targets_by_date[d] = w_map
    return targets_by_date


# =============================================================================
# BLOCK 3: K13-H — Monday Asia Open Intraday Trend (15m BTC & ETH)
# =============================================================================


@dataclass(frozen=True)
class Bar15m:
    open_time_ms: int
    close_time_ms: int
    open: float
    high: float
    low: float
    close: float


@dataclass(frozen=True)
class AsiaOpenEvent:
    symbol: str
    date_utc: str
    weekday_utc: int               # 0=Mon, 1=Tue, ..., 6=Sun
    window_hours: int              # 1 (00:00-01:00 UTC) or 2 (23:00-01:00 UTC)
    side: str                      # "LONG" | "SHORT"
    signal_ret_pct: float
    entry_ts_ms: int
    entry_price: float
    horizon_rets_pct: Dict[int, Optional[float]]    # {4, 8, 12, 24} -> signed gross return %
    horizon_exit_ms: Dict[int, Optional[int]]


def evaluate_asia_open_events_causal(
    *,
    symbol: str,
    bars_15m: Sequence[Bar15m],
    start_date_utc: str,
    end_date_utc: str,
    window_hours: int = 1,
    horizons_h: Sequence[int] = (4, 8, 12, 24),
) -> List[AsiaOpenEvent]:
    """
    Strictly causal 0-parameter Asia Open Opening-Momentum event extractor on 15m bars:
      - `window_hours = 1`: observes strictly closed 15m bars in `[D 00:00, D 01:00)`
        (4 bars: `00:00, 00:15, 00:30, 00:45`, all closed <= `D 01:00:00Z`).
      - `window_hours = 2`: observes strictly closed 15m bars in `[D-1 23:00, D 01:00)`
        (8 bars, all closed <= `D 01:00:00Z`).
      - Signal: `close(D 00:45 bar) > open(window_start) -> LONG`, `< -> SHORT`.
      - Entry: `open` of `D 01:00 UTC` bar (`entry_ts_ms = D 01:00:00Z`).
      - Exit at horizon `+h`: `close` of bar closing at `entry_ts_ms + h * 3600_000`
        (i.e. `open_time == entry_ts_ms + h * 3600_000 - 900_000`).
      - Fail-closed if any bar inside signal window or exact entry/exit timestamp is missing.
    """
    by_ot: Dict[int, Bar15m] = {b.open_time_ms: b for b in bars_15m}
    start_ms = date_str_to_ms(start_date_utc)
    end_ms = date_str_to_ms(end_date_utc)
    events: List[AsiaOpenEvent] = []

    cur_day_ms = start_ms
    while cur_day_ms <= end_ms:
        entry_ts_ms = cur_day_ms + ONE_H_MS  # D 01:00 UTC
        win_start_ms = entry_ts_ms - window_hours * ONE_H_MS
        n_win_bars = window_hours * 4

        # Verify all signal window bars exist and are strictly closed <= entry_ts_ms
        win_ok = True
        first_bar = by_ot.get(win_start_ms)
        last_bar = by_ot.get(entry_ts_ms - FIFTEEN_M_MS)
        entry_bar = by_ot.get(entry_ts_ms)
        if first_bar is None or last_bar is None or entry_bar is None:
            win_ok = False
        else:
            for k in range(n_win_bars):
                b = by_ot.get(win_start_ms + k * FIFTEEN_M_MS)
                if b is None or b.close_time_ms > entry_ts_ms:
                    win_ok = False
                    break

        if win_ok and first_bar is not None and last_bar is not None and entry_bar is not None:
            if first_bar.open > 0.0 and entry_bar.open > 0.0:
                sig_ret = (last_bar.close / first_bar.open) - 1.0
                if sig_ret != 0.0:
                    side = "LONG" if sig_ret > 0.0 else "SHORT"
                    sign = 1.0 if side == "LONG" else -1.0
                    h_rets: Dict[int, Optional[float]] = {}
                    h_exits: Dict[int, Optional[int]] = {}
                    for h in horizons_h:
                        exit_ts_ms = entry_ts_ms + h * ONE_H_MS
                        exit_bar = by_ot.get(exit_ts_ms - FIFTEEN_M_MS)
                        if exit_bar is not None and exit_bar.close_time_ms == exit_ts_ms and exit_bar.close > 0.0:
                            raw_ret = (exit_bar.close / entry_bar.open) - 1.0
                            h_rets[h] = sign * raw_ret * 100.0
                            h_exits[h] = exit_ts_ms
                        else:
                            h_rets[h] = None
                            h_exits[h] = None

                    dt = datetime.datetime.fromtimestamp(cur_day_ms / 1000.0, tz=datetime.timezone.utc)
                    events.append(
                        AsiaOpenEvent(
                            symbol=symbol,
                            date_utc=dt.strftime("%Y-%m-%d"),
                            weekday_utc=dt.weekday(),
                            window_hours=window_hours,
                            side=side,
                            signal_ret_pct=sig_ret * 100.0,
                            entry_ts_ms=entry_ts_ms,
                            entry_price=entry_bar.open,
                            horizon_rets_pct=h_rets,
                            horizon_exit_ms=h_exits,
                        )
                    )
        cur_day_ms += DAY_MS
    return events


def summarize_intraday_returns(
    rets_pct: Sequence[float],
    rt_cost_bps: float = 0.0,
    events_per_year_override: Optional[float] = None,
) -> dict:
    """Summarize gross or net intraday event returns with exTop3, PF, median, and t-stat."""
    if not rets_pct:
        return {
            "n": 0, "mean_pct": None, "median_pct": None, "pct_pos": None,
            "pf": None, "sum_pct": None, "ex_top3_mean_pct": None, "ex_top3_pf": None,
            "t_stat": None, "ann_sharpe": None,
        }
    cost_pct = rt_cost_bps / 100.0
    net = [r - cost_pct for r in rets_pct]
    n = len(net)
    mean_v = sum(net) / n
    sd = _sample_std(net)
    t_stat = (mean_v / (sd / math.sqrt(n))) if sd > 1e-12 else 0.0
    epy = events_per_year_override if events_per_year_override is not None else (n / 2.0)
    ann_sr = ((mean_v / sd) * math.sqrt(epy)) if (sd > 1e-12 and epy > 0.0) else 0.0
    sorted_desc = sorted(net, reverse=True)
    ex3 = sorted_desc[3:] if n > 3 else []
    return {
        "n": n,
        "mean_pct": round(mean_v, 4),
        "median_pct": round(percentile(net, 50.0) or 0.0, 4),
        "pct_pos": round(100.0 * sum(1 for x in net if x > 0.0) / n, 1),
        "pf": round(profit_factor(net), 3),
        "sum_pct": round(sum(net), 2),
        "ex_top3_mean_pct": round(sum(ex3) / len(ex3), 4) if ex3 else None,
        "ex_top3_pf": round(profit_factor(ex3), 3) if ex3 else None,
        "t_stat": round(t_stat, 3),
        "ann_sharpe": round(ann_sr, 3),
    }


def welch_t_stat(a: Sequence[float], b: Sequence[float]) -> Optional[float]:
    if len(a) < 2 or len(b) < 2:
        return None
    ma = sum(a) / len(a)
    mb = sum(b) / len(b)
    va = _sample_std(a) ** 2
    vb = _sample_std(b) ** 2
    denom = math.sqrt(va / len(a) + vb / len(b))
    if denom <= 1e-12:
        return 0.0
    return round((ma - mb) / denom, 3)


def evaluate_k13h_operational_checks(
    *,
    monday_events: Sequence[AsiaOpenEvent],
    horizon_h: int,
    base_trade_intervals: Sequence[TradeInterval],
    e1_trade_intervals: Sequence[TradeInterval],
    btc_min_qty: float = 0.001,
    eth_min_qty: float = 0.01,
    equity_usd: float = 700.0,
) -> dict:
    """
    Evaluate K13-H operational feasibility on Bybit ($700 account):
      1. `0.001 BTC` / `0.01 ETH` lot-drop rate under:
         - 0.5% risk sizing with a 1.5% intraday stop (`notional = 33.3% eq = $233.33`)
         - 0.5% risk sizing with a 2.5% intraday stop (`notional = 20.0% eq = $140.00`)
         - 0.5% risk sizing with a 4.0% intraday stop (`notional = 12.5% eq = $87.50`)
         - fixed 15% notional per coin (`$105.00` on `$700`)
      2. INV_03 symbol/time overlap against E1_PURE and full v8.0-LEAN Era-2 trades.
    """
    cand_intervals: List[TradeInterval] = []
    btc_prices: List[float] = []
    eth_prices: List[float] = []
    for i, ev in enumerate(monday_events):
        ex_ms = ev.horizon_exit_ms.get(horizon_h)
        if ex_ms is None:
            continue
        if ev.symbol == "BTCUSDT":
            btc_prices.append(ev.entry_price)
        elif ev.symbol == "ETHUSDT":
            eth_prices.append(ev.entry_price)
        cand_intervals.append(
            TradeInterval(
                trade_id=f"k13h_{i}",
                sleeve="K13H_MON_ASIA",
                symbol=ev.symbol,
                side=ev.side,
                opened_at_ms=ev.entry_ts_ms,
                closed_at_ms=ex_ms,
                port_r=0.0,
                risk_pct=0.5,
                is_base=False,
            )
        )

    def drop_rate(prices: Sequence[float], min_qty: float, target_notional_usd: float) -> dict:
        if not prices:
            return {"n": 0, "drops": 0, "drop_pct": 0.0}
        drops = sum(1 for p in prices if (target_notional_usd / p) < min_qty)
        return {
            "n": len(prices),
            "drops": drops,
            "drop_pct": round(100.0 * drops / len(prices), 1),
            "min_notional_needed_median_usd": round((percentile(prices, 50.0) or 0.0) * min_qty, 2),
            "min_notional_needed_max_usd": round(max(prices) * min_qty, 2),
        }

    lot_checks = {
        "btc_001_at_15pct_fixed_notional_105usd": drop_rate(btc_prices, btc_min_qty, equity_usd * 0.15),
        "btc_001_at_05pct_risk_4pct_sl_87_5usd": drop_rate(btc_prices, btc_min_qty, (equity_usd * 0.005) / 0.04),
        "btc_001_at_05pct_risk_3pct_sl_116_7usd": drop_rate(btc_prices, btc_min_qty, (equity_usd * 0.005) / 0.03),
        "btc_001_at_05pct_risk_2_5pct_sl_140usd": drop_rate(btc_prices, btc_min_qty, (equity_usd * 0.005) / 0.025),
        "eth_01_at_15pct_fixed_notional_105usd": drop_rate(eth_prices, eth_min_qty, equity_usd * 0.15),
    }

    return {
        "horizon_h": horizon_h,
        "n_monday_events": len(cand_intervals),
        "lot_drops_700": lot_checks,
        "inv03_overlap_vs_e1_pure": compute_inv03_overlap(e1_trade_intervals, cand_intervals),
        "inv03_overlap_vs_all_v80": compute_inv03_overlap(base_trade_intervals, cand_intervals),
    }
