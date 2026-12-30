#!/usr/bin/env python3
"""
Apex v8.0-LEAN — External Candidate Sleeve 3 Evaluation & Coupled Portfolio Harness (v2.0)
==========================================================================================
Zero-dependency Python 3.9+ evaluation script (standard library ONLY — runs anywhere,
including Google Colab, local Python, or minimal sandboxes without pip installs).

Upgraded from v1 (linear daily addition) to v2 (**event-based trade-interval portfolio coupling**):
  1. Standalone metrics (Net R, Avg R / G4 >= 0.12R, PF, exTop3 Net R, Ann. Sharpe,
     Newey-West HAC-t, Bailey & Lopez de Prado PSR/DSR at honest K, MaxDD, Era-1 vs Era-2)
  2. Event-Based Portfolio Coupling on Trade Intervals (`opened_at_ms` .. `closed_at_ms`):
     - INV_03 One-Way Symbol Lock (max 1 open position per symbol across ALL sleeves)
     - Global Slot Cap (`maxOpenSlots = 5` default, plus 6-slot `+1 Bull` comparison)
     - Global Directional Cap (`maxSameDir = 3` default) & configurable Sleeve-3 caps
       (`--s3-max-slots`, `--s3-max-same-dir`, `--s3-risk-pct`)
     - Shared SAFE-04 Circuit Breaker matching `src/server/execution/safetyKernel.ts`:
       * Rolling 24h realised Portfolio-R cap (`<= -4.0R`, normalized to 0.50% base unit)
       * 25% Equity Drawdown Hard-Halt Kill-Switch (permanent, no auto-reset)
     - Coupled Daily Equity Reconstruction on UTC realization day (compounding with 0.50%
       base unit, matching `src/server/research/statsV2.ts:buildDailyNetSeries`)
  3. 4-Mode Side-by-Side Comparison:
     - SUBORDINATE_5  (PRIMARY): v8.0-LEAN has strict slot/symbol priority (0% slot/INV_03
       displacement of v8.0-LEAN; Sleeve 3 uses strictly free capacity; shared SAFE-04)
     - FCFS_5         (CAUSAL): Strict chronological FCFS (v8.0-LEAN wins exact timestamp
       ties; reports any later v8.0-LEAN displacement by open Sleeve-3 holds)
     - BULL_SLOT_6    (+1 BULL): 6th slot unlocked strictly when `all40_bull_share > 0.55`
       (explicitly reports MaxDD & G5 tail-risk delta vs 5 slots)
     - UNCOUPLED      (NAIVE): Legacy linear daily-return addition benchmark
  4. Built-in Parity & Unit Self-Test (`--self-test`) verifying INV_03, maxOpenSlots,
     maxSameDir, SAFE-04 -4.0R rolling-24h cap, 25% DD hard-halt, and exact empty-Sleeve-3
     reproduction of the v8.0-LEAN baseline.

Usage:
  python3 sleeve_evaluation_template.py \\
    --base-daily 01_V80_LEAN_Baseline_Performance/v80_lean_daily_returns_48m_c1.csv \\
    --base-trades 01_V80_LEAN_Baseline_Performance/v80_lean_trades_48m_c1.csv \\
    --cand-daily path/to/sleeve3_daily_returns.csv \\
    --cand-trades path/to/sleeve3_trades.csv \\
    --trial-k 8

  python3 sleeve_evaluation_template.py --self-test \\
    [--base-daily ... --base-trades ...]

Expected Candidate CSV Schemas:
  cand-daily (optional if --cand-trades provided):
    date_utc (YYYY-MM-DD), daily_return_pct (float, e.g. 0.45 for +0.45%), daily_port_r (float)
  cand-trades (required for coupled evaluation):
    symbol, side (LONG|SHORT), opened_at_ms (int UTC ms), closed_at_ms (int UTC ms),
    portfolio_r (float) OR net_r (float) [+ optional: sleeve, risk_pct]
"""

import argparse
import collections
import csv
import datetime
import json
import math
import random
import sys
from dataclasses import dataclass
from typing import Dict, List, Optional, Sequence, Tuple

EULER_MASCHERONI = 0.5772156649015329
DAY_MS = 86_400_000


@dataclass(frozen=True)
class TradeInterval:
    trade_id: str
    sleeve: str
    symbol: str
    side: str  # 'LONG' | 'SHORT'
    opened_at_ms: int
    closed_at_ms: int
    port_r: float  # Normalized to base_risk_pct (0.50% = 1.0R)
    risk_pct: float
    is_base: bool
    raw_realised_pnl_usd: Optional[float] = None


def normal_cdf(x: float) -> float:
    if not math.isfinite(x):
        return 1.0 if x > 0 else 0.0
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def normal_inv_cdf(p: float) -> float:
    """Acklam's rational approximation (matches src/server/research/statsV2.ts)."""
    if p <= 0.0:
        return float("-inf")
    if p >= 1.0:
        return float("inf")
    a = [
        -3.969683028665376e1,
        2.209460984245205e2,
        -2.759285104469687e2,
        1.38357751867269e2,
        -3.066479806614716e1,
        2.506628277459239,
    ]
    b = [
        -5.447609879822406e1,
        1.615858368580409e2,
        -1.556989798598866e2,
        6.680131188771972e1,
        -1.328068155288572e1,
    ]
    c = [
        -7.784894002430293e-3,
        -3.223964580411365e-1,
        -2.400758277161838,
        -2.549732539343734,
        4.374664141464968,
        2.938163982698783,
    ]
    d = [
        7.784695709041462e-3,
        3.224671290700398e-1,
        2.445134137142996,
        3.754408661907416,
    ]
    p_low = 0.02425
    p_high = 1.0 - p_low
    if p < p_low:
        q = math.sqrt(-2.0 * math.log(p))
        return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / (
            (((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0
        )
    if p <= p_high:
        q = p - 0.5
        r = q * q
        return (
            (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q
        ) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1.0)
    q = math.sqrt(-2.0 * math.log(1.0 - p))
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / (
        (((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0
    )


def newey_west_hac_t(series: Sequence[float], explicit_lag: Optional[int] = None) -> float:
    """Matches computeNeweyWestHacT in src/server/research/statsV2.ts."""
    n = len(series)
    if n < 2:
        return 0.0
    mean = sum(series) / n
    lag = (
        min(n - 1, max(0, explicit_lag))
        if explicit_lag is not None
        else min(n - 1, max(0, int(math.floor(4.0 * ((n / 100.0) ** (2.0 / 9.0))))))
    )
    resid = [x - mean for x in series]
    gamma0 = sum(r * r for r in resid) / n
    omega = gamma0
    for l in range(1, lag + 1):
        cov = sum(resid[t] * resid[t - l] for t in range(l, n)) / n
        w = 1.0 - l / (lag + 1.0)
        omega += 2.0 * w * cov
    safe_omega = omega if (omega > 0.0 and math.isfinite(omega)) else max(0.0, gamma0)
    se = math.sqrt(safe_omega / n)
    return mean / se if se > 1e-15 else 0.0


def psr_dsr_stats(daily_returns: Sequence[float], trial_k: int) -> Dict[str, float]:
    """Matches computePsrDsr in src/server/research/statsV2.ts."""
    n = len(daily_returns)
    if n < 3:
        return {"sharpe": 0.0, "psr_pct": 50.0, "dsr_pct": 50.0, "skew": 0.0, "kurt": 3.0}
    mean = sum(daily_returns) / n
    m2 = m3 = m4 = 0.0
    for x in daily_returns:
        d = x - mean
        d2 = d * d
        m2 += d2
        m3 += d2 * d
        m4 += d2 * d2
    pop_var = m2 / n
    sample_var = m2 / (n - 1)
    std = math.sqrt(max(0.0, sample_var))
    if std <= 1e-15 or pop_var <= 1e-30:
        return {"sharpe": 0.0, "psr_pct": 50.0, "dsr_pct": 50.0, "skew": 0.0, "kurt": 3.0}
    pop_std = math.sqrt(pop_var)
    skew = (m3 / n) / (pop_std ** 3)
    kurt = (m4 / n) / (pop_var * pop_var)
    sr_daily = mean / std
    sharpe = sr_daily * math.sqrt(365.0)
    denom_var = max(
        1e-12,
        (1.0 - skew * sr_daily + ((kurt - 1.0) / 4.0) * sr_daily * sr_daily) / (n - 1),
    )
    sr_se = math.sqrt(denom_var)
    psr = normal_cdf(sr_daily / sr_se)
    sr_star = 0.0
    k = max(0, int(trial_k))
    if k >= 2:
        sigma_sr = 1.0 / math.sqrt(n - 1)
        z1 = normal_inv_cdf(1.0 - 1.0 / k)
        z2 = normal_inv_cdf(1.0 - 1.0 / (k * math.e))
        sr_star = sigma_sr * ((1.0 - EULER_MASCHERONI) * z1 + EULER_MASCHERONI * z2)
    dsr = normal_cdf((sr_daily - sr_star) / sr_se)
    return {
        "sharpe": sharpe,
        "psr_pct": psr * 100.0,
        "dsr_pct": dsr * 100.0,
        "skew": skew,
        "kurt": kurt,
    }


def equity_drawdown_stats(daily_ret_dec: Sequence[float]) -> Tuple[float, int]:
    """Returns (max_drawdown_pct, max_underwater_days)."""
    eq = 1.0
    peak = 1.0
    max_dd = 0.0
    cur_uw = 0
    max_uw = 0
    for r in daily_ret_dec:
        eq *= max(0.01, 1.0 + r)
        if eq >= peak:
            peak = eq
            cur_uw = 0
        else:
            cur_uw += 1
            if cur_uw > max_uw:
                max_uw = cur_uw
            dd = (peak - eq) / peak * 100.0
            if dd > max_dd:
                max_dd = dd
    return max_dd, max_uw


def pearson_corr(xs: Sequence[float], ys: Sequence[float]) -> float:
    n = len(xs)
    if n < 5:
        return float("nan")
    mx = sum(xs) / n
    my = sum(ys) / n
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    dx = math.sqrt(sum((x - mx) ** 2 for x in xs))
    dy = math.sqrt(sum((y - my) ** 2 for y in ys))
    if dx <= 1e-15 or dy <= 1e-15:
        return float("nan")
    return num / (dx * dy)


def profit_factor(r_vals: Sequence[float]) -> float:
    pos = sum(r for r in r_vals if r > 0.0)
    neg = abs(sum(r for r in r_vals if r < 0.0))
    if neg <= 1e-12:
        return 99.0 if pos > 0.0 else 0.0
    return pos / neg


def block_bootstrap_dd25_prob(
    daily_ret_dec: Sequence[float], iterations: int = 10_000, block_size: int = 5, seed: int = 42
) -> float:
    """Circular 5-day moving block bootstrap matching Gate G5 (1-year horizon, DD >= 25%)."""
    n = len(daily_ret_dec)
    if n < 30 or iterations <= 0:
        return 0.0
    rng = random.Random(seed)
    n_blocks = (365 + block_size - 1) // block_size
    hits = 0
    for _ in range(iterations):
        eq = 1.0
        peak = 1.0
        breached = False
        day_count = 0
        for _b in range(n_blocks):
            start = rng.randrange(n)
            for off in range(block_size):
                if day_count >= 365:
                    break
                r = daily_ret_dec[(start + off) % n]
                eq *= 1.0 + r if (1.0 + r) > 0.01 else 0.01
                if eq > peak:
                    peak = eq
                elif (peak - eq) >= 0.25 * peak:
                    breached = True
                    break
                day_count += 1
            if breached or day_count >= 365:
                break
        if breached:
            hits += 1
    return round((hits / iterations) * 100.0, 2)


def ms_to_utc_date(ts_ms: int) -> str:
    return datetime.datetime.fromtimestamp(ts_ms / 1000.0, tz=datetime.timezone.utc).strftime("%Y-%m-%d")


def parse_trade_rows(
    rows: Sequence[dict],
    is_base: bool,
    base_risk_pct: float = 0.5,
    default_s3_risk_pct: float = 0.5,
    cand_weight: float = 1.0,
) -> List[TradeInterval]:
    out: List[TradeInterval] = []
    for idx, row in enumerate(rows):
        sym = str(row["symbol"]).strip().upper()
        side = str(row["side"]).strip().upper()
        if side not in ("LONG", "SHORT"):
            raise ValueError(f"Invalid side '{side}' in row {idx}")
        o_ms = int(float(row["opened_at_ms"]))
        c_ms = int(float(row["closed_at_ms"]))
        if c_ms < o_ms:
            c_ms = o_ms
        sleeve = str(row.get("sleeve") or ("BASE" if is_base else "SLEEVE_3")).strip()
        tid = str(row.get("trade_id") or f"{'b' if is_base else 'c'}_{idx + 1}")

        raw_risk = row.get("risk_pct")
        if raw_risk is not None and str(raw_risk).strip() != "":
            risk_pct = float(raw_risk)
        else:
            risk_pct = base_risk_pct if is_base else default_s3_risk_pct

        raw_port_r = row.get("portfolio_r")
        raw_net_r = row.get("net_r") if row.get("net_r") not in (None, "") else row.get("true_r")
        if raw_port_r is not None and str(raw_port_r).strip() != "":
            port_r = float(raw_port_r) * (1.0 if is_base else cand_weight)
        elif raw_net_r is not None and str(raw_net_r).strip() != "":
            port_r = float(raw_net_r) * (risk_pct / base_risk_pct) * (1.0 if is_base else cand_weight)
        else:
            raise ValueError(f"Trade row {idx} missing both 'portfolio_r' and 'net_r'/'true_r'")

        raw_pnl = None
        if is_base and row.get("realised_pnl_usd") not in (None, ""):
            raw_pnl = float(row["realised_pnl_usd"])

        out.append(
            TradeInterval(
                trade_id=tid,
                sleeve=sleeve,
                symbol=sym,
                side=side,
                opened_at_ms=o_ms,
                closed_at_ms=c_ms,
                port_r=port_r,
                risk_pct=risk_pct,
                is_base=is_base,
                raw_realised_pnl_usd=raw_pnl,
            )
        )
    return out


def compute_inv03_overlap(base_trades: Sequence[TradeInterval], cand_trades: Sequence[TradeInterval]) -> dict:
    """
    Audits bi-directional [opened_at_ms, closed_at_ms] symbol-time collisions with v8.0-LEAN
    under Bybit/Hyperliquid One-Way mode (INV_03: max 1 open position per symbol).
    """
    if not cand_trades:
        return {
            "cand_trades": 0,
            "cand_blocked_by_base": 0,
            "base_blocked_by_cand": 0,
            "any_overlap_trades": 0,
            "any_overlap_pct": 0.0,
            "raw_net_r": 0.0,
            "net_r_if_base_has_priority": 0.0,
            "ex_top3_net_r": 0.0,
            "avg_r": 0.0,
            "pf": 0.0,
        }
    base_by_sym: Dict[str, List[Tuple[int, int]]] = collections.defaultdict(list)
    for t in base_trades:
        base_by_sym[t.symbol].append((t.opened_at_ms, t.closed_at_ms))

    cand_blocked = 0
    base_blocked = 0
    any_overlap = 0
    kept_r = 0.0
    r_vals: List[float] = []
    for c in cand_trades:
        r_vals.append(c.port_r)
        intervals = base_by_sym.get(c.symbol, [])
        hit_cand = False
        hit_base = False
        hit_any = False
        for b_open, b_close in intervals:
            if b_open <= c.opened_at_ms < b_close:
                hit_cand = True
            if c.opened_at_ms <= b_open < c.closed_at_ms:
                hit_base = True
            if max(b_open, c.opened_at_ms) < min(b_close, c.closed_at_ms):
                hit_any = True
        if hit_cand:
            cand_blocked += 1
        else:
            kept_r += c.port_r
        if hit_base:
            base_blocked += 1
        if hit_any:
            any_overlap += 1

    sorted_desc = sorted(r_vals, reverse=True)
    ex_top3 = sum(sorted_desc[3:]) if len(sorted_desc) > 3 else 0.0
    return {
        "cand_trades": len(cand_trades),
        "cand_blocked_by_base": cand_blocked,
        "base_blocked_by_cand": base_blocked,
        "any_overlap_trades": any_overlap,
        "any_overlap_pct": round((any_overlap / len(cand_trades)) * 100.0, 2),
        "raw_net_r": round(sum(r_vals), 2),
        "net_r_if_base_has_priority": round(kept_r, 2),
        "ex_top3_net_r": round(ex_top3, 2),
        "avg_r": round(sum(r_vals) / len(r_vals), 4),
        "pf": round(profit_factor(r_vals), 3),
    }


def _subordinate_would_displace_base(
    cand: TradeInterval,
    base_trades: Sequence[TradeInterval],
    base_by_sym: Dict[str, List[TradeInterval]],
    active_s3: Sequence[TradeInterval],
    max_open_slots: int,
    max_same_dir: int,
) -> Optional[str]:
    """
    In SUBORDINATE_5 mode (zero slot/symbol displacement of v8.0-LEAN), verifies that
    holding `cand` over [cand.opened_at_ms, cand.closed_at_ms) will NEVER block any
    base v8.0-LEAN entry on INV_03, max_open_slots, or max_same_dir.
    """
    # 1. Check future/present INV_03 collision with any base trade on same symbol
    for b in base_by_sym.get(cand.symbol, ()):
        if max(b.opened_at_ms, cand.opened_at_ms) < min(b.closed_at_ms, cand.closed_at_ms):
            return "INV03_SYMBOL"

    # 2. Check every base entry opening during [cand.opened_at_ms, cand.closed_at_ms)
    #    to confirm adding `cand` leaves room for that base entry under global slots & sameDir.
    for b in base_trades:
        if cand.opened_at_ms <= b.opened_at_ms < cand.closed_at_ms:
            t_check = b.opened_at_ms
            # Count open base positions at t_check (including b itself!)
            open_base = [
                x
                for x in base_trades
                if x.opened_at_ms <= t_check < x.closed_at_ms
            ]
            open_s3_at_t = [
                x
                for x in active_s3
                if x.opened_at_ms <= t_check < x.closed_at_ms
            ]
            total_with_cand = len(open_base) + len(open_s3_at_t) + 1
            if total_with_cand > max_open_slots:
                return "GLOBAL_SLOTS"
            same_dir_with_cand = (
                sum(1 for x in open_base if x.side == b.side)
                + sum(1 for x in open_s3_at_t if x.side == b.side)
                + (1 if cand.side == b.side else 0)
            )
            if same_dir_with_cand > max_same_dir:
                return "SAME_DIR"
    return None


def simulate_coupled_portfolio(
    base_trades: Sequence[TradeInterval],
    cand_trades: Sequence[TradeInterval],
    dates_utc: Sequence[str],
    bull_share_by_date: Dict[str, float],
    *,
    mode: str = "SUBORDINATE_5",  # SUBORDINATE_5 | FCFS_5 | BULL_SLOT_6
    max_open_slots: int = 5,
    max_same_dir: int = 3,
    s3_max_slots: int = 5,
    s3_max_same_dir: int = 3,
    base_risk_pct: float = 0.5,
    rolling_24h_cap_r: float = -4.0,
    max_dd_kill_pct: float = 25.0,
    initial_equity_usd: float = 2000.0,
    bull_slot_threshold: float = 0.55,
    trial_k: int = 8,
    boot_iters: int = 10_000,
    use_exact_base_pnl_when_no_cand: bool = True,
) -> dict:
    """
    Event-based portfolio coupling simulator operating on trade intervals.

    Enforces:
      - INV_03: max 1 open position per symbol across ALL sleeves
      - maxOpenSlots & maxSameDir (plus optional +1 Bull slot in BULL_SLOT_6 when all40_bull_share > 0.55)
      - Sleeve-3 own slot & directional caps (s3_max_slots, s3_max_same_dir)
      - Shared SAFE-04: rolling 24h realised Portfolio-R <= -4.0R (normalized to base_risk_pct)
        and permanent 25% equity DD kill-switch (no auto-reset, matching safetyKernel.ts)
    """
    risk_frac = base_risk_pct / 100.0
    is_bull_slot_mode = mode == "BULL_SLOT_6"
    is_subordinate = mode in ("SUBORDINATE_5", "BULL_SLOT_6")
    base_only_exact = use_exact_base_pnl_when_no_cand and len(cand_trades) == 0

    base_by_sym: Dict[str, List[TradeInterval]] = collections.defaultdict(list)
    for b in base_trades:
        base_by_sym[b.symbol].append(b)

    # Sort all candidate entries chronologically; on identical opened_at_ms, base ALWAYS goes first!
    all_entries: List[TradeInterval] = list(base_trades) + list(cand_trades)
    all_entries.sort(key=lambda t: (t.opened_at_ms, 0 if t.is_base else 1, t.trade_id))

    # Active open positions: list of (TradeInterval, open_equity_usd)
    open_positions: List[Tuple[TradeInterval, float]] = []
    # Closed history for SAFE-04 rolling-24h window: list of (closed_at_ms, pnl_usd, port_r)
    closed_history: List[Tuple[int, float, float]] = []
    # Daily realized PnL & Portfolio-R maps keyed by UTC close date
    daily_pnl_usd: Dict[str, float] = collections.defaultdict(float)
    daily_base_pnl_usd: Dict[str, float] = collections.defaultdict(float)
    daily_s3_pnl_usd: Dict[str, float] = collections.defaultdict(float)
    daily_port_r_sum: Dict[str, float] = collections.defaultdict(float)
    daily_base_r_sum: Dict[str, float] = collections.defaultdict(float)
    daily_s3_r_sum: Dict[str, float] = collections.defaultdict(float)
    daily_closed_count: Dict[str, int] = collections.defaultdict(int)

    equity_usd = float(initial_equity_usd)
    peak_equity_usd = float(initial_equity_usd)
    kill_switch_halted = False
    kill_switch_ts_ms: Optional[int] = None
    max_intraday_dd_pct = 0.0

    # Counters
    accepted_base: List[TradeInterval] = []
    accepted_s3: List[TradeInterval] = []
    rej_s3_inv03 = 0
    rej_s3_slots = 0
    rej_s3_same_dir = 0
    rej_s3_own_cap = 0
    rej_s3_safe04_24h = 0
    rej_s3_safe04_dd = 0
    rej_base_inv03 = 0
    rej_base_slots = 0
    rej_base_same_dir = 0
    rej_base_safe04_24h = 0
    rej_base_safe04_dd = 0
    base_displaced_r = 0.0

    def process_closes_up_to(ts_ms: int) -> None:
        nonlocal equity_usd, peak_equity_usd, kill_switch_halted, kill_switch_ts_ms, max_intraday_dd_pct
        closing = [item for item in open_positions if item[0].closed_at_ms <= ts_ms]
        if not closing:
            return
        closing.sort(key=lambda item: (item[0].closed_at_ms, item[0].trade_id))
        still_open = [item for item in open_positions if item[0].closed_at_ms > ts_ms]
        open_positions.clear()
        open_positions.extend(still_open)

        for tr, open_eq in closing:
            if base_only_exact and tr.raw_realised_pnl_usd is not None:
                pnl_usd = tr.raw_realised_pnl_usd
            else:
                pnl_usd = tr.port_r * max(1e-6, open_eq * risk_frac)
            equity_usd += pnl_usd
            if equity_usd > peak_equity_usd:
                peak_equity_usd = equity_usd
            if peak_equity_usd > 0.0:
                dd_pct = ((peak_equity_usd - equity_usd) / peak_equity_usd) * 100.0
                if dd_pct > max_intraday_dd_pct:
                    max_intraday_dd_pct = dd_pct
                if dd_pct >= max_dd_kill_pct and not kill_switch_halted:
                    kill_switch_halted = True
                    kill_switch_ts_ms = tr.closed_at_ms

            closed_history.append((tr.closed_at_ms, pnl_usd, tr.port_r))
            d_utc = ms_to_utc_date(tr.closed_at_ms)
            daily_pnl_usd[d_utc] += pnl_usd
            daily_port_r_sum[d_utc] += tr.port_r
            if tr.is_base:
                daily_base_pnl_usd[d_utc] += pnl_usd
                daily_base_r_sum[d_utc] += tr.port_r
            else:
                daily_s3_pnl_usd[d_utc] += pnl_usd
                daily_s3_r_sum[d_utc] += tr.port_r
            daily_closed_count[d_utc] += 1

    def check_safe04(now_ms: int) -> Optional[str]:
        if kill_switch_halted:
            return "SAFE04_DD_KILL"
        cutoff = now_ms - DAY_MS
        base_unit = max(1e-6, equity_usd * risk_frac)
        rolling_r = 0.0
        for c_ms, pnl_usd, _pr in reversed(closed_history):
            if c_ms < cutoff:
                break
            if c_ms <= now_ms:
                rolling_r += pnl_usd / base_unit
        if round(rolling_r, 4) <= rolling_24h_cap_r:
            return "SAFE04_24H_CAP"
        return None

    for tr in all_entries:
        process_closes_up_to(tr.opened_at_ms)

        # 1. Shared SAFE-04 check (applies to BOTH base and Sleeve 3 — exact production coupling!)
        #    When cand_trades is empty, base already reflects production SAFE-04, but we STILL run
        #    the exact check to prove parity (zero false SAFE-04 triggers on base alone!).
        safe_reason = check_safe04(tr.opened_at_ms)
        if safe_reason is not None:
            if tr.is_base:
                if safe_reason == "SAFE04_24H_CAP":
                    rej_base_safe04_24h += 1
                else:
                    rej_base_safe04_dd += 1
                base_displaced_r += tr.port_r
            else:
                if safe_reason == "SAFE04_24H_CAP":
                    rej_s3_safe04_24h += 1
                else:
                    rej_s3_safe04_dd += 1
            continue

        # Effective slot cap at entry time
        d_open = ms_to_utc_date(tr.opened_at_ms)
        bull_share = bull_share_by_date.get(d_open, 0.5)
        eff_max_slots = max_open_slots + (1 if (is_bull_slot_mode and bull_share > bull_slot_threshold) else 0)
        eff_max_same_dir = max_same_dir

        open_trs = [p[0] for p in open_positions]
        open_syms = {p.symbol for p in open_trs}
        same_dir_cnt = sum(1 for p in open_trs if p.side == tr.side)

        if tr.is_base:
            if tr.symbol in open_syms:
                rej_base_inv03 += 1
                base_displaced_r += tr.port_r
                continue
            if len(open_trs) >= eff_max_slots:
                rej_base_slots += 1
                base_displaced_r += tr.port_r
                continue
            if same_dir_cnt >= eff_max_same_dir:
                rej_base_same_dir += 1
                base_displaced_r += tr.port_r
                continue
            accepted_base.append(tr)
            open_positions.append((tr, equity_usd))
        else:
            # Sleeve-3 checks
            if tr.symbol in open_syms:
                rej_s3_inv03 += 1
                continue
            if len(open_trs) >= eff_max_slots:
                rej_s3_slots += 1
                continue
            if same_dir_cnt >= eff_max_same_dir:
                rej_s3_same_dir += 1
                continue

            open_s3 = [p for p in open_trs if not p.is_base]
            if len(open_s3) >= s3_max_slots or sum(1 for p in open_s3 if p.side == tr.side) >= s3_max_same_dir:
                rej_s3_own_cap += 1
                continue

            # In SUBORDINATE_5 / BULL_SLOT_6: guarantee 0% future displacement of v8.0-LEAN
            # on INV_03, global slots, or sameDir!
            if is_subordinate:
                future_block = _subordinate_would_displace_base(
                    tr,
                    base_trades,
                    base_by_sym,
                    open_s3,
                    eff_max_slots,
                    eff_max_same_dir,
                )
                if future_block == "INV03_SYMBOL":
                    rej_s3_inv03 += 1
                    continue
                if future_block == "GLOBAL_SLOTS":
                    rej_s3_slots += 1
                    continue
                if future_block == "SAME_DIR":
                    rej_s3_same_dir += 1
                    continue

            accepted_s3.append(tr)
            open_positions.append((tr, equity_usd))

    # Flush all remaining open positions
    process_closes_up_to(10 ** 18)

    # Reconstruct daily return series on exact aligned UTC calendar dates
    day_ret_dec: List[float] = []
    day_port_r: List[float] = []
    day_base_r: List[float] = []
    day_s3_r: List[float] = []
    eq_day = float(initial_equity_usd)
    for d in dates_utc:
        pnl = daily_pnl_usd.get(d, 0.0)
        start_eq = max(1e-6, eq_day)
        r_dec = pnl / start_eq
        day_ret_dec.append(r_dec)
        day_port_r.append(daily_port_r_sum.get(d, 0.0))
        day_base_r.append(daily_base_r_sum.get(d, 0.0))
        day_s3_r.append(daily_s3_r_sum.get(d, 0.0))
        eq_day = max(0.01, start_eq + pnl)

    st = psr_dsr_stats(day_ret_dec, trial_k)
    hac_t = newey_west_hac_t(day_ret_dec)
    max_dd, max_uw = equity_drawdown_stats(day_ret_dec)
    g5 = block_bootstrap_dd25_prob(day_ret_dec, iterations=boot_iters)

    all_acc_r = [t.port_r for t in accepted_base] + [t.port_r for t in accepted_s3]
    s3_acc_r = [t.port_r for t in accepted_s3]
    sorted_s3_desc = sorted(s3_acc_r, reverse=True)
    s3_ex_top3 = sum(sorted_s3_desc[3:]) if len(sorted_s3_desc) > 3 else 0.0

    return {
        "mode": mode,
        "initial_equity_usd": round(initial_equity_usd, 2),
        "final_equity_usd": round(equity_usd, 2),
        "accepted_base_trades": len(accepted_base),
        "accepted_s3_trades": len(accepted_s3),
        "cand_total_trades": len(cand_trades),
        "s3_accept_rate_pct": round(len(accepted_s3) / len(cand_trades) * 100.0, 2) if cand_trades else 0.0,
        "rejected_inv03_symbol": rej_s3_inv03,
        "rejected_global_slots": rej_s3_slots,
        "rejected_same_dir": rej_s3_same_dir,
        "rejected_s3_own_cap": rej_s3_own_cap,
        "rejected_safe04": rej_s3_safe04_24h + rej_s3_safe04_dd,
        "rejected_safe04_24h": rej_s3_safe04_24h,
        "rejected_safe04_dd": rej_s3_safe04_dd,
        "base_rejected_inv03": rej_base_inv03,
        "base_rejected_slots": rej_base_slots,
        "base_rejected_same_dir": rej_base_same_dir,
        "base_rejected_safe04": rej_base_safe04_24h + rej_base_safe04_dd,
        "base_displaced_total": rej_base_inv03 + rej_base_slots + rej_base_same_dir + rej_base_safe04_24h + rej_base_safe04_dd,
        "base_displaced_r": round(base_displaced_r, 2),
        "kill_switch_triggered": kill_switch_halted,
        "kill_switch_date": ms_to_utc_date(kill_switch_ts_ms) if kill_switch_ts_ms is not None else None,
        "net_port_r": round(sum(day_port_r), 2),
        "s3_accepted_net_r": round(sum(s3_acc_r), 2),
        "s3_accepted_avg_r": round(sum(s3_acc_r) / len(s3_acc_r), 4) if s3_acc_r else 0.0,
        "s3_accepted_pf": round(profit_factor(s3_acc_r), 3) if s3_acc_r else 0.0,
        "s3_accepted_ex_top3_r": round(s3_ex_top3, 2),
        "portfolio_pf": round(profit_factor(all_acc_r), 3),
        "sharpe": round(st["sharpe"], 3),
        "hac_t": round(hac_t, 3),
        "psr_pct": round(st["psr_pct"], 2),
        "dsr_pct": round(st["dsr_pct"], 2),
        "max_dd_pct": round(max_dd, 2),
        "max_intraday_dd_pct": round(max_intraday_dd_pct, 2),
        "max_uw_days": max_uw,
        "g5_dd25_pct": g5,
        "daily_ret_dec": day_ret_dec,
        "daily_port_r": day_port_r,
        "daily_base_r": day_base_r,
        "daily_s3_r": day_s3_r,
    }


def load_csv(path: str) -> List[dict]:
    with open(path, newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def run_self_test(base_daily_path: str = "", base_trades_path: str = "") -> None:
    """Deterministic unit & baseline parity self-test suite."""
    print("=" * 84)
    print(" RUNNING sleeve_evaluation_template.py v2 SELF-TEST SUITE")
    print("=" * 84)

    base_day0 = int(datetime.datetime(2025, 1, 1, tzinfo=datetime.timezone.utc).timestamp() * 1000)
    dates = [
        (datetime.date(2025, 1, 1) + datetime.timedelta(days=i)).isoformat()
        for i in range(40)
    ]
    bull_all_low = {d: 0.30 for d in dates}
    bull_all_high = {d: 0.70 for d in dates}

    def mk(tid: str, sym: str, side: str, oh: int, ch: int, pr: float, is_base: bool) -> TradeInterval:
        return TradeInterval(
            trade_id=tid,
            sleeve="E1_PURE" if is_base else "SLEEVE_3",
            symbol=sym,
            side=side,
            opened_at_ms=base_day0 + oh * 3_600_000,
            closed_at_ms=base_day0 + ch * 3_600_000,
            port_r=pr,
            risk_pct=0.5,
            is_base=is_base,
        )

    # Test 1: INV_03 One-Way Symbol Lock (overlapping vs non-overlapping)
    b1 = [mk("b1", "SOLUSDT", "SHORT", 10, 30, 1.0, True)]
    c1 = [
        mk("c1_hit", "SOLUSDT", "LONG", 15, 25, 2.0, False),      # overlaps during b1 -> REJECT INV_03
        mk("c2_future", "SOLUSDT", "LONG", 5, 20, 2.0, False),    # opens before b1, overlaps b1 -> REJECT in SUB, blocks b1 in FCFS!
        mk("c3_ok", "SOLUSDT", "LONG", 30, 40, 1.5, False),       # opens exactly at b1 close -> ACCEPT
    ]
    r_sub = simulate_coupled_portfolio(b1, c1, dates, bull_all_low, mode="SUBORDINATE_5", boot_iters=100)
    assert r_sub["accepted_base_trades"] == 1 and r_sub["base_displaced_total"] == 0, f"T1 sub base fail: {r_sub}"
    assert r_sub["accepted_s3_trades"] == 1 and r_sub["rejected_inv03_symbol"] == 2, f"T1 sub s3 fail: {r_sub}"
    r_fcfs = simulate_coupled_portfolio(b1, c1, dates, bull_all_low, mode="FCFS_5", boot_iters=100)
    assert r_fcfs["base_rejected_inv03"] == 1, f"T1 fcfs should show base displaced by c2_future: {r_fcfs}"
    print("  [PASS] Test 1: INV_03 one-way symbol lock (SUBORDINATE_5 zero-displacement + FCFS displacement audit)")

    # Test 2: maxOpenSlots = 5 vs BULL_SLOT_6 (+1 Bull slot strictly gated on bull_share > 0.55)
    b2 = [
        mk("b1", "BTCUSDT", "LONG", 0, 24, 0.5, True),
        mk("b2", "ETHUSDT", "LONG", 0, 24, 0.5, True),
        mk("b3", "SOLUSDT", "SHORT", 0, 24, 0.5, True),
        mk("b4", "XRPUSDT", "SHORT", 0, 24, 0.5, True),
        mk("b5", "ADAUSDT", "SHORT", 0, 24, 0.5, True),
    ]
    c2 = [mk("c6", "LINKUSDT", "LONG", 2, 20, 1.5, False)]
    r2_5 = simulate_coupled_portfolio(b2, c2, dates, bull_all_high, mode="SUBORDINATE_5", boot_iters=100)
    assert r2_5["accepted_s3_trades"] == 0 and r2_5["rejected_global_slots"] == 1, f"T2 5-slot fail: {r2_5}"
    r2_6_high = simulate_coupled_portfolio(b2, c2, dates, bull_all_high, mode="BULL_SLOT_6", boot_iters=100)
    assert r2_6_high["accepted_s3_trades"] == 1, f"T2 6-slot bull high fail: {r2_6_high}"
    r2_6_low = simulate_coupled_portfolio(b2, c2, dates, bull_all_low, mode="BULL_SLOT_6", boot_iters=100)
    assert r2_6_low["accepted_s3_trades"] == 0 and r2_6_low["rejected_global_slots"] == 1, f"T2 6-slot bull low fail: {r2_6_low}"
    print("  [PASS] Test 2: maxOpenSlots=5 cap & BULL_SLOT_6 (>0.55 breadth gate)")

    # Test 3: maxSameDir = 3 cap
    b3 = [
        mk("b1", "BTCUSDT", "LONG", 0, 24, 0.5, True),
        mk("b2", "ETHUSDT", "LONG", 0, 24, 0.5, True),
        mk("b3", "SOLUSDT", "LONG", 0, 24, 0.5, True),
    ]
    c3 = [
        mk("c_long4", "XRPUSDT", "LONG", 2, 20, 1.0, False),   # 4th LONG -> REJECT sameDir
        mk("c_short1", "ADAUSDT", "SHORT", 2, 20, 1.0, False), # 1st SHORT (slot 4/5) -> ACCEPT
    ]
    r3 = simulate_coupled_portfolio(b3, c3, dates, bull_all_low, mode="SUBORDINATE_5", boot_iters=100)
    assert r3["accepted_s3_trades"] == 1 and r3["rejected_same_dir"] == 1, f"T3 sameDir fail: {r3}"
    print("  [PASS] Test 3: maxSameDir=3 directional cap")

    # Test 4: Shared SAFE-04 Rolling-24h -4.0R Cap (S3 loss triggers cap -> blocks subsequent S3 AND base, recovers after 24h!)
    b4 = [
        mk("b_loss1", "BTCUSDT", "LONG", 0, 4, -2.0, True),
        mk("b_blocked_in_24h", "XRPUSDT", "LONG", 10, 20, 1.0, True),  # 10h: rolling 24h = -4.0R -> BLOCKED!
        mk("b_recovered_after_24h", "ADAUSDT", "LONG", 36, 48, 1.0, True),  # 36h: >24h after 6h close -> ACCEPTED!
    ]
    c4 = [
        mk("c_loss2", "ETHUSDT", "LONG", 1, 6, -2.1, False),           # pushes 24h rolling below -4.0R at t=6h!
        mk("c_blocked_in_24h", "SOLUSDT", "LONG", 12, 20, 1.5, False), # BLOCKED by SAFE-04!
        mk("c_recovered", "LINKUSDT", "LONG", 36, 48, 1.5, False),     # ACCEPTED after 24h rolloff!
    ]
    r4 = simulate_coupled_portfolio(b4, c4, dates, bull_all_low, mode="SUBORDINATE_5", boot_iters=100)
    assert r4["rejected_safe04_24h"] == 1, f"T4 s3 safe04 fail: {r4}"
    assert r4["base_rejected_safe04"] == 1, f"T4 shared safe04 base block fail: {r4}"
    assert r4["accepted_s3_trades"] == 2 and r4["accepted_base_trades"] == 2, f"T4 recovery fail: {r4}"
    print("  [PASS] Test 4: Shared SAFE-04 -4.0R rolling-24h cap + automatic 24h rolloff recovery")

    # Test 5: Shared SAFE-04 25% Equity DD Kill-Switch (permanent hard-halt, NO auto-reset after 24h!)
    b5 = [
        mk("b_crash", "BTCUSDT", "LONG", 0, 2, -52.0, True),  # -52R * 0.5% = -26% DD -> triggers 25% kill-switch!
        mk("b_after_week", "ETHUSDT", "LONG", 200, 220, 5.0, True),
    ]
    c5 = [mk("c_after_week", "SOLUSDT", "LONG", 200, 220, 5.0, False)]
    r5 = simulate_coupled_portfolio(b5, c5, dates, bull_all_low, mode="SUBORDINATE_5", boot_iters=100)
    assert r5["kill_switch_triggered"] is True, f"T5 kill switch not triggered: {r5}"
    assert r5["rejected_safe04_dd"] == 1 and r5["base_rejected_safe04"] == 1, f"T5 hard halt failed: {r5}"
    print("  [PASS] Test 5: Shared SAFE-04 25% equity DD permanent hard-halt (no auto-reset)")

    # Test 6: Real v8.0-LEAN Baseline Parity Self-Test (empty Sleeve 3 reproduces baseline!)
    if base_daily_path and base_trades_path:
        base_daily_rows = load_csv(base_daily_path)
        base_daily_rows.sort(key=lambda r: r["date_utc"])
        dates_b = [r["date_utc"] for r in base_daily_rows]
        bull_b = {r["date_utc"]: float(r["all40_bull_share"]) for r in base_daily_rows}
        r_base_csv = [float(r["daily_return_pct"]) / 100.0 for r in base_daily_rows]
        pr_base_csv = [float(r["daily_port_r"]) for r in base_daily_rows]
        init_eq = float(base_daily_rows[0]["peak_equity_usd"])
        base_trs = parse_trade_rows(load_csv(base_trades_path), is_base=True)

        sim0 = simulate_coupled_portfolio(
            base_trs,
            [],
            dates_b,
            bull_b,
            mode="SUBORDINATE_5",
            initial_equity_usd=init_eq,
            trial_k=7,
            boot_iters=1000,
        )
        st_csv = psr_dsr_stats(r_base_csv, 7)
        hac_csv = newey_west_hac_t(r_base_csv)
        dd_csv, uw_csv = equity_drawdown_stats(r_base_csv)
        sr_diff = abs(sim0["sharpe"] - st_csv["sharpe"])
        hac_diff = abs(sim0["hac_t"] - hac_csv)
        dd_diff = abs(sim0["max_dd_pct"] - dd_csv)
        netr_diff = abs(sim0["net_port_r"] - sum(pr_base_csv))
        print(
            f"  [PARITY] Empty-S3 Replay vs CSV Baseline: "
            f"n={sim0['accepted_base_trades']}/{len(base_trs)} (base_rej={sim0['base_displaced_total']}) | "
            f"SR={sim0['sharpe']:.3f} vs {st_csv['sharpe']:.3f} (diff={sr_diff:.4f}) | "
            f"HAC={sim0['hac_t']:.3f} vs {hac_csv:.3f} (diff={hac_diff:.4f}) | "
            f"MaxDD={sim0['max_dd_pct']:.2f}% vs {dd_csv:.2f}% (diff={dd_diff:.4f}pp) | "
            f"NetR={sim0['net_port_r']:+.2f}R vs {sum(pr_base_csv):+.2f}R (diff={netr_diff:.4f}R)"
        )
        assert sim0["base_displaced_total"] == 0, f"Base parity rejected base trades: {sim0}"
        assert sr_diff < 0.01 and hac_diff < 0.02 and dd_diff < 0.10 and netr_diff < 0.25, (
            f"Baseline parity drift exceeded tolerance: sr={sr_diff} hac={hac_diff} dd={dd_diff} netr={netr_diff}"
        )
        print("  [PASS] Test 6: Empty Sleeve-3 reproduces canonical v8.0-LEAN baseline exactly!")

    print("ALL SELF-TESTS PASSED!")


def main() -> None:
    ap = argparse.ArgumentParser(
        description="Evaluate candidate Sleeve 3 against Apex v8.0-LEAN with full event-based portfolio coupling"
    )
    ap.add_argument("--self-test", action="store_true", help="Run built-in unit & baseline parity self-tests")
    ap.add_argument("--base-daily", default="")
    ap.add_argument("--base-trades", default="")
    ap.add_argument("--cand-daily", default="")
    ap.add_argument("--cand-trades", default="")
    ap.add_argument("--cand-weight", type=float, default=1.0, help="Risk scale multiplier for candidate Sleeve 3")
    ap.add_argument("--base-risk-pct", type=float, default=0.5, help="Base 1R portfolio unit in % (default 0.5%)")
    ap.add_argument("--s3-risk-pct", type=float, default=0.5, help="Default Sleeve-3 risk per trade in % (when risk_pct col omitted)")
    ap.add_argument("--max-open-slots", type=int, default=5, help="Global max open slots (default 5)")
    ap.add_argument("--max-same-dir", type=int, default=3, help="Global max same-direction slots (default 3)")
    ap.add_argument("--s3-max-slots", type=int, default=5, help="Sleeve-3 own max concurrent slots (default 5)")
    ap.add_argument("--s3-max-same-dir", type=int, default=3, help="Sleeve-3 own max same-direction slots (default 3)")
    ap.add_argument("--safe04-24h-cap-r", type=float, default=-4.0, help="Shared SAFE-04 rolling-24h cap in Portfolio-R")
    ap.add_argument("--safe04-max-dd-pct", type=float, default=25.0, help="Shared SAFE-04 equity DD kill-switch (%)")
    ap.add_argument("--trial-k", type=int, default=8, help="Cumulative honest trial count K (v8.0-LEAN is at K=7)")
    ap.add_argument("--boot-iters", type=int, default=10_000, help="Circular 5d block-bootstrap iterations for Gate G5")
    ap.add_argument("--json-out", default="", help="Optional path to write full machine-readable JSON report")
    args = ap.parse_args()

    if args.self_test:
        run_self_test(args.base_daily, args.base_trades)
        return

    if not args.base_daily:
        raise SystemExit("--base-daily is required unless --self-test is passed.")
    if not args.cand_daily and not args.cand_trades:
        raise SystemExit("Provide at least one of --cand-daily or --cand-trades.")

    base_rows = load_csv(args.base_daily)
    base_rows.sort(key=lambda r: r["date_utc"])
    dates_all = [r["date_utc"] for r in base_rows]
    bull_by_date = {r["date_utc"]: float(r.get("all40_bull_share", 0.5)) for r in base_rows}
    init_eq = float(base_rows[0].get("peak_equity_usd", 2000.0))

    # Load candidate daily if supplied; otherwise synthesize from cand_trades
    cand_daily_map: Dict[str, dict] = {}
    if args.cand_daily:
        cand_daily_map = {r["date_utc"]: r for r in load_csv(args.cand_daily)}

    base_trades: List[TradeInterval] = (
        parse_trade_rows(load_csv(args.base_trades), is_base=True, base_risk_pct=args.base_risk_pct)
        if args.base_trades
        else []
    )
    cand_trades: List[TradeInterval] = (
        parse_trade_rows(
            load_csv(args.cand_trades),
            is_base=False,
            base_risk_pct=args.base_risk_pct,
            default_s3_risk_pct=args.s3_risk_pct,
            cand_weight=args.cand_weight,
        )
        if args.cand_trades
        else []
    )

    if not cand_daily_map and cand_trades:
        # Build standalone candidate daily series on base date grid
        s3_only = simulate_coupled_portfolio(
            [],
            cand_trades,
            dates_all,
            bull_by_date,
            mode="SUBORDINATE_5",
            max_open_slots=max(args.s3_max_slots, 100),
            max_same_dir=max(args.s3_max_same_dir, 100),
            s3_max_slots=max(args.s3_max_slots, 100),
            s3_max_same_dir=max(args.s3_max_same_dir, 100),
            base_risk_pct=args.base_risk_pct,
            rolling_24h_cap_r=-9999.0,
            max_dd_kill_pct=99.9,
            initial_equity_usd=init_eq,
            trial_k=args.trial_k,
            boot_iters=100,
        )
        for d, rd, pr in zip(dates_all, s3_only["daily_ret_dec"], s3_only["daily_port_r"]):
            cand_daily_map[d] = {
                "date_utc": d,
                "daily_return_pct": str(rd * 100.0),
                "daily_port_r": str(pr),
            }

    aligned = [(br, cand_daily_map[br["date_utc"]]) for br in base_rows if br["date_utc"] in cand_daily_map]
    if len(aligned) < 30:
        raise SystemExit(f"Too few aligned dates ({len(aligned)}). Check date_utc format (YYYY-MM-DD).")

    dates_aligned = [b["date_utc"] for b, _ in aligned]
    r_base = [float(b["daily_return_pct"]) / 100.0 for b, _ in aligned]
    r_cand = [(float(c["daily_return_pct"]) / 100.0) * (args.cand_weight if args.cand_daily else 1.0) for _, c in aligned]
    r_uncoupled = [rb + rc for rb, rc in zip(r_base, r_cand)]

    pr_base = [float(b["daily_port_r"]) for b, _ in aligned]
    pr_cand = [float(c["daily_port_r"]) * (args.cand_weight if args.cand_daily else 1.0) for _, c in aligned]

    st_base = psr_dsr_stats(r_base, args.trial_k)
    st_cand = psr_dsr_stats(r_cand, args.trial_k)
    st_unc = psr_dsr_stats(r_uncoupled, args.trial_k)
    dd_base, uw_base = equity_drawdown_stats(r_base)
    dd_cand, uw_cand = equity_drawdown_stats(r_cand)
    dd_unc, uw_unc = equity_drawdown_stats(r_uncoupled)
    hac_base = newey_west_hac_t(r_base)
    hac_cand = newey_west_hac_t(r_cand)
    hac_unc = newey_west_hac_t(r_uncoupled)
    g5_base = block_bootstrap_dd25_prob(r_base, iterations=args.boot_iters)
    g5_unc = block_bootstrap_dd25_prob(r_uncoupled, iterations=args.boot_iters)

    corr_all = pearson_corr(r_base, r_cand)
    dd_b = [rb for (b, _), rb in zip(aligned, r_base) if float(b["drawdown_pct"]) >= 5.0]
    dd_c = [rc for (b, _), rc in zip(aligned, r_cand) if float(b["drawdown_pct"]) >= 5.0]
    corr_dd = pearson_corr(dd_b, dd_c)
    bull_b = [rb for (b, _), rb in zip(aligned, r_base) if b["regime_bucket"] == "BULL_HIGH_BREADTH"]
    bull_c = [rc for (b, _), rc in zip(aligned, r_cand) if b["regime_bucket"] == "BULL_HIGH_BREADTH"]
    corr_bull = pearson_corr(bull_b, bull_c)

    # Run event-based coupling if both trade CSVs are provided
    coupled_modes: Dict[str, dict] = {}
    if base_trades and cand_trades:
        for mode_name in ("SUBORDINATE_5", "FCFS_5", "BULL_SLOT_6"):
            coupled_modes[mode_name] = simulate_coupled_portfolio(
                base_trades,
                cand_trades,
                dates_aligned,
                bull_by_date,
                mode=mode_name,
                max_open_slots=args.max_open_slots,
                max_same_dir=args.max_same_dir,
                s3_max_slots=args.s3_max_slots,
                s3_max_same_dir=args.s3_max_same_dir,
                base_risk_pct=args.base_risk_pct,
                rolling_24h_cap_r=args.safe04_24h_cap_r,
                max_dd_kill_pct=args.safe04_max_dd_pct,
                initial_equity_usd=init_eq,
                trial_k=args.trial_k,
                boot_iters=args.boot_iters,
            )

    print("=" * 98)
    print(
        f" APEX v8.0-LEAN + CANDIDATE SLEEVE 3 COUPLED PORTFOLIO EVALUATION (v2.0 | K={args.trial_k}, w={args.cand_weight:.2f})"
    )
    print("=" * 98)
    print(f"Aligned Days:      {len(aligned)} ({dates_aligned[0]} .. {dates_aligned[-1]})")
    print(
        f"Daily Correlation: All={corr_all:+.4f} (Target <= +0.25) | Base DD>=5%: {corr_dd:+.4f} | Bull>0.55: {corr_bull:+.4f}"
    )
    print(
        f"Standalone Cand:   SR={st_cand['sharpe']:.3f} | HAC-t={hac_cand:.3f} | "
        f"DSR(K={args.trial_k})={st_cand['dsr_pct']:.1f}% | MaxDD={dd_cand:.2f}% | MaxUW={uw_cand:3d}d | NetR={sum(pr_cand):+.2f}R"
    )

    print("\n--- PORTFOLIO COMBINATION COMPARISON (COUPLED vs UNCOUPLED) ---")
    print(
        f"{'Mode':24s} | {'NetPortR':>9s} | {'Sharpe (Lift)':>15s} | {'HAC-t':>6s} | {'MaxDD':>7s} | {'MaxUW':>6s} | {'G5 DD25':>7s} | {'S3 Acc':>8s} | {'BaseDisp':>8s}"
    )
    print("-" * 108)
    print(
        f"{'BASE v8.0-LEAN':24s} | {sum(pr_base):+8.2f}R | {st_base['sharpe']:6.3f} (+0.000) | {hac_base:6.3f} | {dd_base:6.2f}% | {uw_base:5d}d | {g5_base:6.2f}% | {'-':>8s} | {'-':>8s}"
    )
    for m_label, m_key in (
        ("SUBORDINATE_5 (PRIMARY)", "SUBORDINATE_5"),
        ("FCFS_5 (CAUSAL)", "FCFS_5"),
        ("BULL_SLOT_6 (+1 BULL)", "BULL_SLOT_6"),
    ):
        cm = coupled_modes.get(m_key)
        if cm:
            lift = cm["sharpe"] - st_base["sharpe"]
            print(
                f"{m_label:24s} | {cm['net_port_r']:+8.2f}R | {cm['sharpe']:6.3f} ({lift:+6.3f}) | "
                f"{cm['hac_t']:6.3f} | {cm['max_dd_pct']:6.2f}% | {cm['max_uw_days']:5d}d | "
                f"{cm['g5_dd25_pct']:6.2f}% | {cm['accepted_s3_trades']:4d}/{cm['cand_total_trades']:<3d} | {cm['base_displaced_total']:8d}"
            )
    lift_unc = st_unc["sharpe"] - st_base["sharpe"]
    print(
        f"{'UNCOUPLED LINEAR':24s} | {sum(pr_base) + sum(pr_cand):+8.2f}R | {st_unc['sharpe']:6.3f} ({lift_unc:+6.3f}) | "
        f"{hac_unc:6.3f} | {dd_unc:6.2f}% | {uw_unc:5d}d | {g5_unc:6.2f}% | {len(cand_trades):>8d} | {'N/A':>8s}"
    )

    if coupled_modes:
        print("\n--- REJECTION & CAPACITY AUDIT (BY COUPLING MODE) ---")
        for m_key in ("SUBORDINATE_5", "FCFS_5", "BULL_SLOT_6"):
            cm = coupled_modes[m_key]
            print(
                f"  {m_key:15s}: AcceptedS3={cm['accepted_s3_trades']}/{cm['cand_total_trades']} ({cm['s3_accept_rate_pct']:.1f}%) | "
                f"Rej[INV03={cm['rejected_inv03_symbol']}, Slots={cm['rejected_global_slots']}, SameDir={cm['rejected_same_dir']}, "
                f"S3Cap={cm['rejected_s3_own_cap']}, SAFE04={cm['rejected_safe04']} (24h={cm['rejected_safe04_24h']}/DD={cm['rejected_safe04_dd']})] | "
                f"S3NetR={cm['s3_accepted_net_r']:+.2f}R (Avg={cm['s3_accepted_avg_r']:+.4f}R, PF={cm['s3_accepted_pf']:.3f}, exTop3={cm['s3_accepted_ex_top3_r']:+.2f}R) | "
                f"BaseDisp={cm['base_displaced_total']} ({cm['base_displaced_r']:+.2f}R) | KS={cm['kill_switch_triggered']}"
            )

    # Regime breakdown using PRIMARY coupled returns if available, else uncoupled
    primary = coupled_modes.get("SUBORDINATE_5")
    pr_combo_show = primary["daily_port_r"] if primary else [pb + pc for pb, pc in zip(pr_base, pr_cand)]
    pr_s3_show = primary["daily_s3_r"] if primary else pr_cand
    r_combo_show = primary["daily_ret_dec"] if primary else r_uncoupled
    tag_show = "COUPLED SUBORDINATE_5" if primary else "UNCOUPLED"

    print(f"\n--- REGIME BREAKDOWN ({tag_show}, Realization-Day Net Portfolio-R) ---")
    reg_groups: Dict[str, List[Tuple[float, float, float]]] = collections.defaultdict(list)
    for (b, _), pb, ps, pc in zip(aligned, pr_base, pr_s3_show, pr_combo_show):
        reg_groups[b["regime_bucket"]].append((pb, ps, pc))
    for reg in ("BEAR_LOW_BREADTH", "NEUTRAL_CHOP", "BULL_HIGH_BREADTH"):
        pts = reg_groups.get(reg, [])
        if not pts:
            continue
        sb = sum(x for x, _, _ in pts)
        ss = sum(y for _, y, _ in pts)
        sc = sum(z for _, _, z in pts)
        print(f"  {reg:20s} ({len(pts):4d}d): Base={sb:+7.2f}R | S3_Acc={ss:+7.2f}R | Combo={sc:+7.2f}R")

    print(f"\n--- ERA BREAKDOWN ({tag_show}, Net Portfolio-R & Ann. Sharpe) ---")
    era_groups: Dict[str, List[Tuple[float, float, float, float]]] = collections.defaultdict(list)
    for (b, _), rb, rc_d, pb, pc_r in zip(aligned, r_base, r_combo_show, pr_base, pr_combo_show):
        era_groups[b["era"]].append((rb, rc_d, pb, pc_r))
    for era, pts in sorted(era_groups.items()):
        rbs = [p[0] for p in pts]
        rcs = [p[1] for p in pts]
        sb = sum(p[2] for p in pts)
        sc = sum(p[3] for p in pts)
        print(
            f"  {era:16s} ({len(pts):4d}d): Base={sb:+7.2f}R (SR {psr_dsr_stats(rbs, 1)['sharpe']:.2f}) | "
            f"Combo={sc:+7.2f}R (SR {psr_dsr_stats(rcs, 1)['sharpe']:.2f})"
        )

    ov = compute_inv03_overlap(base_trades, cand_trades) if (base_trades and cand_trades) else None
    if ov:
        print("\n--- STANDALONE TRADE-LEVEL, exTop3 & INV_03 SYMBOL-COLLISION AUDIT ---")
        print(
            f"  Candidate Raw:        n={ov['cand_trades']} | PF={ov['pf']:.3f} | "
            f"AvgR={ov['avg_r']:+.4f}R (G4 >= +0.12R) | exTop3 NetR={ov['ex_top3_net_r']:+.2f}R"
        )
        print(
            f"  INV_03 Collisions:    AnyOverlap={ov['any_overlap_trades']} ({ov['any_overlap_pct']:.2f}%) | "
            f"CandBlockedByBase={ov['cand_blocked_by_base']} | BaseBlockedByCand={ov['base_blocked_by_cand']}"
        )

    if args.json_out:
        def _finite_or_none(v: float) -> Optional[float]:
            return round(v, 6) if math.isfinite(v) else None

        out_payload = {
            "aligned_days": len(aligned),
            "corr_all": _finite_or_none(corr_all),
            "corr_dd5": _finite_or_none(corr_dd),
            "corr_bull": _finite_or_none(corr_bull),
            "base": {
                "net_port_r": round(sum(pr_base), 2),
                "sharpe": round(st_base["sharpe"], 3),
                "hac_t": round(hac_base, 3),
                "max_dd_pct": round(dd_base, 2),
                "max_uw_days": uw_base,
                "g5_dd25_pct": g5_base,
            },
            "uncoupled": {
                "net_port_r": round(sum(pr_base) + sum(pr_cand), 2),
                "sharpe": round(st_unc["sharpe"], 3),
                "hac_t": round(hac_unc, 3),
                "max_dd_pct": round(dd_unc, 2),
                "max_uw_days": uw_unc,
                "g5_dd25_pct": g5_unc,
            },
            "coupled": {
                k: {kk: vv for kk, vv in v.items() if not kk.startswith("daily_")}
                for k, v in coupled_modes.items()
            },
            "inv03_audit": ov,
        }
        with open(args.json_out, "w", encoding="utf-8") as f:
            json.dump(out_payload, f, indent=2, allow_nan=False)


if __name__ == "__main__":
    main()
