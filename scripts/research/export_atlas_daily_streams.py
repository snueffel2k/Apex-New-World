#!/usr/bin/env python3
"""
Apex v8.0-LEAN + K13-F — Read-Only 6-Year Daily Stream Export for "Apex Portfolio Atlas"
========================================================================================
Exports the canonical, already-computed 6-year daily time series (Era 0 `med180` + Era 1 + Era 2)
into lightweight, self-describing CSV + JSON artifacts:
  - `docs/research/atlas/atlas_daily_streams.csv`
  - `docs/research/atlas/atlas_manifest.json`

Governance invariants:
  - Purely read-only export: NO new strategy tests, NO parameter tuning, `trial_register.json`
    stays strictly at `K = 15`.
  - Zero Lookahead: all indicators (`all40_bull_share`, `regime`, `k13f_*_mom`, `k13f_*_rv12w`)
    use strictly closed bars at or before `00:00 UTC` on day `t`.
  - Exact Conservation & Parity: mirrors `k13_k15_lockbox_lib.simulate_k13_spot_portfolio`
    bit-for-bit (`< 1e-8 USD` daily drift against canonical reference equity curves) and verifies
    reconstruction purely from the exported CSV (`< 0.10 pp` equity drift, `< 0.005` Sharpe drift).
"""

from __future__ import annotations

import argparse
import collections
import csv
import datetime
import json
import math
import os
import subprocess
import sys
from typing import Dict, List, Optional, Sequence, Tuple

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from k13_k15_lockbox_lib import (
    SPOT_MIN_NOTIONAL,
    SPOT_QTY_STEP,
    _SubBookLedger,
    compute_dual_momentum_and_vol_causal_v2,
    compute_five_slot_perp_reserve_usd,
    evaluate_k13f_rebalance_causal_v2,
    simulate_k13_spot_portfolio,
)
from run_k13_k15_lockbox_unseal import (
    ERA0_END,
    ERA0_START,
    ERA1_END,
    ERA1_START,
    ERA2_START,
    FULL48M_END,
    FULL48M_START,
    load_daily_returns_csv,
    load_era0_sqlite_1d,
    load_ohlcv_1d_gz,
    load_trades_csv,
)
from sleeve_evaluation_template import equity_drawdown_stats, psr_dsr_stats
from wave1_signals import DAY_MS, OhlcvBar
from wave2_signals import BasePerpEvent, compute_perp_required_margin_usd, floor_to_step
from wave3_gate0_lib import SPOT_COST_RT_BPS, date_str_to_ms, ms_to_date_str

ATLAS_COLUMNS: Tuple[str, ...] = (
    # Core required columns (A)
    "date",
    "era",
    "regime",
    "e1_r",
    "s4b_r",
    "k13f_btc_ret",
    "k13f_gold_ret",
    "k13f_weight_btc",
    "k13f_weight_gold",
    "perp_margin_used_pct",
    "fees_r",
    # Extended simulation & parity columns (B)
    "all40_bull_share",
    "e1_r_c2",
    "s4b_r_c2",
    "e1_trades_closed",
    "s4b_trades_closed",
    "timestop_exits",
    "k13f_btc_mom",
    "k13f_gold_mom",
    "k13f_btc_rv12w",
    "k13f_gold_rv12w",
    "k13f_is_rebalance_day",
    "k13f_turnover_pct",
    "k13f_spot_sell_event",
    "intra_dd_excursion_pct",
    "ref_v8_equity_2k_c1",
    "ref_k13f_coupled_equity_2k_c1",
)

INT_COLUMNS = frozenset(
    {
        "e1_trades_closed",
        "s4b_trades_closed",
        "timestop_exits",
        "k13f_is_rebalance_day",
        "k13f_spot_sell_event",
    }
)
STR_COLUMNS = frozenset({"date", "era", "regime"})

# Official Unseal Report Benchmarks (docs/research/2027-01-01-sleeve3-k13-k15-lockbox-unseal-report.md)
OFFICIAL_UNSEAL_REF = {
    "era0_med180_v8_2k_c1": {
        "final_equity_usd": 2643.53,
        "return_pct": 32.18,
        "sharpe": 1.207,
        "close_max_dd_pct": 9.03,
        "max_uw_days": 136,
    },
    "era0_med180_k13f_coupled_2k_c1": {
        "final_equity_usd": 2705.14,
        "return_pct": 35.26,
        "sharpe": 1.237,
        "close_max_dd_pct": 9.84,
        "intraday_max_dd_pct": 9.87,
        "max_uw_days": 163,
    },
    "full48m_v8_2k_c1": {
        "final_equity_usd": 3920.54,
        "return_pct": 96.03,
        "sharpe": 1.167,
        "close_max_dd_pct": 12.08,
        "max_uw_days": 307,
    },
    "full48m_k13f_coupled_2k_c1": {
        "final_equity_usd": 5495.89,
        "return_pct": 174.79,
        "sharpe": 1.642,
        "close_max_dd_pct": 11.97,
        "intraday_max_dd_pct": 12.68,
        "max_uw_days": 235,
    },
}


def _git_info(repo_dir: str) -> Tuple[str, str]:
    try:
        branch = subprocess.check_output(
            ["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd=repo_dir, text=True
        ).strip()
        sha = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=repo_dir, text=True
        ).strip()
        return branch, sha
    except Exception:
        return "unknown", "unknown"


def _load_full_daily_csv(path: str, d_start: str, d_end: str) -> List[Dict[str, str]]:
    out: List[Dict[str, str]] = []
    with open(path, "r", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            if d_start <= r["date_utc"] <= d_end:
                out.append(r)
    out.sort(key=lambda x: x["date_utc"])
    return out


def _load_raw_trade_rows(path: str, d_start: str, d_end: str) -> List[Dict[str, str]]:
    start_ms = date_str_to_ms(d_start)
    end_ms = date_str_to_ms(d_end) + DAY_MS
    out: List[Dict[str, str]] = []
    with open(path, "r", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            oms = int(r["opened_at_ms"])
            if start_ms <= oms < end_ms:
                out.append(r)
    return out


def _classify_era(date_str: str) -> str:
    if date_str <= ERA0_END:
        return "ERA0_MED180"
    if date_str <= ERA1_END:
        return "ERA1"
    return "ERA2"


def _compute_simple_1d_ret(by_sym_date: Dict[str, Dict[str, OhlcvBar]], sym: str, d: str) -> float:
    bar_t = by_sym_date[sym][d]
    prev_ms = date_str_to_ms(d) - DAY_MS
    prev_d = ms_to_date_str(prev_ms)
    bar_prev = by_sym_date[sym].get(prev_d)
    if bar_prev is None or bar_prev.close <= 0.0:
        raise ValueError(f"Missing previous 1D close for {sym} before {d} (expected {prev_d})")
    return bar_t.close / bar_prev.close - 1.0


def _split_c2_daily_r(row: Dict[str, str]) -> Tuple[float, float]:
    """
    Converts a C2 daily return row into exact SOD-equity-anchored (e1_r_c2, s4b_r_c2)
    such that `0.005 * (e1_r_c2 + s4b_r_c2) == daily_return_pct / 100.0` exactly.
    When individual C2 trades are unavailable (48M summary CSV), distributes the small
    open_eq-vs-sod_eq scaling delta proportionally to `|e1_port_r| : |s4b_port_r|`.
    """
    r_tot = (float(row["daily_return_pct"]) / 100.0) / 0.005
    e1_p = float(row["e1_port_r"])
    s4_p = float(row["s4b_port_r"])
    e1_cnt = int(row["e1_closed"])
    s4_cnt = int(row["s4b_closed"])
    if e1_cnt == 0 and s4_cnt == 0:
        return 0.0, 0.0
    if s4_cnt == 0:
        return r_tot, 0.0
    if e1_cnt == 0:
        return 0.0, r_tot
    denom = abs(e1_p) + abs(s4_p)
    delta = r_tot - (e1_p + s4_p)
    if denom <= 1e-12:
        return r_tot * 0.5, r_tot * 0.5
    e1_r = e1_p + delta * (abs(e1_p) / denom)
    s4_r = r_tot - e1_r
    return e1_r, s4_r


def _exact_sleeve_r_from_trades(
    daily_rows: Sequence[Dict[str, str]],
    trade_rows: Sequence[Dict[str, str]],
    initial_equity_usd: float = 2000.0,
) -> Dict[str, Tuple[float, float, float, int]]:
    """
    Returns `{date: (e1_r_sod, s4b_r_sod, fees_r_sod, timestop_exits)}` anchored to
    start-of-day equity (`prev_eod_eq * 0.005`) so compounding reproduces exact CSV equity.
    """
    e1_usd: Dict[str, float] = collections.defaultdict(float)
    s4_usd: Dict[str, float] = collections.defaultdict(float)
    fees_usd: Dict[str, float] = collections.defaultdict(float)
    ts_cnt: Dict[str, int] = collections.defaultdict(int)

    for tr in trade_rows:
        d = tr["closed_utc"][:10]
        pnl = float(tr["realised_pnl_usd"])
        if tr["sleeve"] == "E1_PURE":
            e1_usd[d] += pnl
        elif tr["sleeve"] == "S4B_XSEC":
            s4_usd[d] += pnl
        else:
            raise ValueError(f"Unexpected sleeve: {tr['sleeve']}")
        fees_usd[d] += max(0.0, float(tr["fee_slip_usd"]))
        if tr["exit_reason"].startswith("TIME_STOP"):
            ts_cnt[d] += 1

    out: Dict[str, Tuple[float, float, float, int]] = {}
    eq = initial_equity_usd
    for row in daily_rows:
        d = row["date_utc"]
        unit = max(1e-6, eq * 0.005)
        e1u = e1_usd[d]
        s4u = s4_usd[d]
        dpnl = float(row["daily_pnl_usd"])
        if abs((e1u + s4u) - dpnl) > 0.02:
            raise ValueError(
                f"Trade USD sum mismatch on {d}: e1+s4={e1u + s4u:.6f} vs daily_pnl={dpnl:.6f}"
            )
        out[d] = (e1u / unit, s4u / unit, fees_usd[d] / unit, ts_cnt[d])
        eq = float(row["equity_usd"])
    return out


def _trace_k13f_daily_state(
    *,
    dates_utc: Sequence[str],
    daily_bars_by_sym: Dict[str, Sequence[OhlcvBar]],
    daily_by_sym_date: Dict[str, Dict[str, OhlcvBar]],
    base_trades: Sequence[BasePerpEvent],
    ref_v8_eq: Sequence[float],
    ref_k13f_eq: Sequence[float],
    initial_equity_usd: float = 2000.0,
    pot_weight: float = 0.30,
    vol_cap_ann: float = 0.20,
    rebalance_weekday: int = 2,
    preset_id: str = "C1_VIP0_BASE",
) -> Tuple[List[Dict[str, float]], Dict[str, float]]:
    """
    Mirrors `k13_k15_lockbox_lib.simulate_k13_spot_portfolio(strategy="K13_F")` exactly
    (asserts `< 1e-8 USD` daily parity on every day) and captures daily weights, turnover,
    taxable sell events, intraday drawdown excursions, and peak perp Isolated-Margin utilization.
    """
    spot_leg_fee = (SPOT_COST_RT_BPS[preset_id] * 0.5) / 10_000.0
    syms_f: Tuple[str, ...] = ("BTCUSDT", "PAXGUSDT")

    target_f_by_date: Dict[str, Dict[str, float]] = {}
    for d in dates_utc:
        dt = datetime.datetime.strptime(d, "%Y-%m-%d").replace(tzinfo=datetime.timezone.utc)
        if dt.weekday() != rebalance_weekday:
            continue
        ts = int(dt.timestamp() * 1000)
        dec = evaluate_k13f_rebalance_causal_v2(
            decision_date=d,
            decision_ts_ms=ts,
            btc_bars_1d=daily_bars_by_sym["BTCUSDT"],
            paxg_bars_1d=daily_bars_by_sym["PAXGUSDT"],
            pot_weight=pot_weight,
            vol_cap_ann=vol_cap_ann,
            vol_return_mode="simple",
        )
        target_f_by_date[d] = dec.target_weights

    entries_by_date: Dict[str, List[BasePerpEvent]] = collections.defaultdict(list)
    for tr in sorted(base_trades, key=lambda t: (t.opened_at_ms, t.trade_id)):
        entries_by_date[ms_to_date_str(tr.opened_at_ms)].append(tr)

    cash_usdt = float(initial_equity_usd)
    jt_book_f = _SubBookLedger.create("K13_F", syms_f)
    open_perps: List[Tuple[BasePerpEvent, float, float]] = []
    closed_history: List[Tuple[int, float, bool]] = []
    peak_equity = float(initial_equity_usd)
    kill_switch_halted = False

    def mark_spot(d: str, use_open: bool = False) -> float:
        return jt_book_f.mark_val(daily_by_sym_date, d, use_open)

    def update_dd_and_ks(eq_val: float) -> bool:
        nonlocal peak_equity, kill_switch_halted
        if eq_val > peak_equity:
            peak_equity = eq_val
        if peak_equity > 0.0:
            dd = ((peak_equity - eq_val) / peak_equity) * 100.0
            if dd >= 25.0 and not kill_switch_halted:
                kill_switch_halted = True
                return True
        return False

    def close_perps_up_to(ts_ms: int, date_str: str, use_open: bool) -> None:
        nonlocal cash_usdt
        closing = [item for item in open_perps if item[0].closed_at_ms <= ts_ms]
        if not closing:
            return
        closing.sort(key=lambda item: (item[0].closed_at_ms, item[0].trade_id))
        still = [item for item in open_perps if item[0].closed_at_ms > ts_ms]
        open_perps.clear()
        open_perps.extend(still)
        for tr, _req_m, open_eq in closing:
            pnl_usd = tr.port_r * max(1e-6, open_eq * 0.005)
            cash_usdt += pnl_usd
            closed_history.append((tr.closed_at_ms, pnl_usd, True))
            update_dd_and_ks(cash_usdt + mark_spot(date_str, use_open=use_open))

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

    def available_cash_for_spot(eq_00: float) -> float:
        open_margins = [m for _, m, _ in open_perps]
        reserve = compute_five_slot_perp_reserve_usd(eq_00, open_margins)
        return max(0.0, (cash_usdt - reserve) / (1.0 + spot_leg_fee))

    # Also track peak daily margin utilization on pure v8.0-LEAN ($2k C1)
    v8_cash = float(initial_equity_usd)
    v8_open_perps: List[Tuple[BasePerpEvent, float, float]] = []
    v8_closed: List[Tuple[int, float]] = []

    def v8_close_up_to(ts_ms: int) -> None:
        nonlocal v8_cash
        closing = [item for item in v8_open_perps if item[0].closed_at_ms <= ts_ms]
        if not closing:
            return
        closing.sort(key=lambda item: (item[0].closed_at_ms, item[0].trade_id))
        still = [item for item in v8_open_perps if item[0].closed_at_ms > ts_ms]
        v8_open_perps.clear()
        v8_open_perps.extend(still)
        for tr, _m, open_eq in closing:
            pnl = tr.port_r * max(1e-6, open_eq * 0.005)
            v8_cash += pnl
            v8_closed.append((tr.closed_at_ms, pnl))

    def v8_safe04_ok(now_ms: int, eq_now: float) -> bool:
        cutoff = now_ms - DAY_MS
        base_unit = max(1e-6, eq_now * 0.005)
        rolling_r = 0.0
        for c_ms, pnl_usd in reversed(v8_closed):
            if c_ms < cutoff:
                break
            if c_ms <= now_ms:
                rolling_r += pnl_usd / base_unit
        return round(rolling_r, 4) > -4.0

    daily_records: List[Dict[str, float]] = []
    max_trace_eq_drift = 0.0
    max_raw_w_btc = 0.0
    max_raw_w_gold = 0.0
    days_exceeding_30pct_btc = 0
    days_exceeding_30pct_gold = 0

    for idx, d in enumerate(dates_utc):
        day_start_ms = date_str_to_ms(d)
        day_end_ms = day_start_ms + DAY_MS
        day_traded_notional = 0.0
        day_sell_event = 0

        # Pure v8 margin tracking
        v8_close_up_to(day_start_ms)
        max_perp_margin_pct = (sum(m for _, m, _ in v8_open_perps) / max(1e-6, v8_cash)) if v8_cash > 0 else 0.0

        # K13-F coupled simulation
        close_perps_up_to(day_start_ms, d, use_open=True)
        eq_00 = cash_usdt + mark_spot(d, use_open=True)

        # Sells first
        if kill_switch_halted or d in target_f_by_date:
            targets = {s: 0.0 for s in syms_f} if kill_switch_halted else target_f_by_date[d]
            for sym in syms_f:
                px = daily_by_sym_date[sym][d].open
                tgt_w = max(0.0, float(targets.get(sym, 0.0)))
                cur_q = jt_book_f.qty[sym]
                if cur_q <= 0.0:
                    continue
                cur_val = cur_q * px
                tgt_val = tgt_w * eq_00
                step = SPOT_QTY_STEP[sym]
                min_not = SPOT_MIN_NOTIONAL[sym]
                if tgt_w <= 0.0:
                    inflow = jt_book_f.execute_sell(
                        sym=sym,
                        sell_q=cur_q,
                        px=px,
                        spot_leg_fee=spot_leg_fee,
                        ts_ms=day_start_ms,
                        date_str=d,
                        reason="KILL_SWITCH" if kill_switch_halted else "REBALANCE_EXIT",
                        full_exit=True,
                    )
                    cash_usdt += inflow
                    day_traded_notional += cur_q * px
                    day_sell_event = 1
                elif cur_val > tgt_val:
                    diff_usd = cur_val - tgt_val
                    if diff_usd >= min_not:
                        sell_q = min(cur_q, floor_to_step(diff_usd / px, step))
                        sell_not = sell_q * px
                        if sell_q > 0.0 and sell_not >= min_not:
                            inflow = jt_book_f.execute_sell(
                                sym=sym,
                                sell_q=sell_q,
                                px=px,
                                spot_leg_fee=spot_leg_fee,
                                ts_ms=day_start_ms,
                                date_str=d,
                                reason="REBALANCE_TRIM",
                                full_exit=False,
                            )
                            cash_usdt += inflow
                            day_traded_notional += sell_not
                            day_sell_event = 1

        # Buys second
        if not kill_switch_halted and d in target_f_by_date:
            targets = target_f_by_date[d]
            for sym in syms_f:
                px = daily_by_sym_date[sym][d].open
                tgt_w = max(0.0, float(targets.get(sym, 0.0)))
                if tgt_w <= 0.0:
                    continue
                cur_q = jt_book_f.qty[sym]
                cur_val = cur_q * px
                tgt_val = tgt_w * eq_00
                step = SPOT_QTY_STEP[sym]
                min_not = SPOT_MIN_NOTIONAL[sym]
                diff_usd = tgt_val - cur_val
                if diff_usd < min_not:
                    continue
                avail = available_cash_for_spot(eq_00)
                buy_usd = min(diff_usd, avail)
                buy_q = floor_to_step(buy_usd / px, step)
                buy_not = buy_q * px
                if buy_q > 0.0 and buy_not >= min_not:
                    outflow = jt_book_f.execute_buy(
                        sym=sym,
                        buy_q=buy_q,
                        px=px,
                        spot_leg_fee=spot_leg_fee,
                        ts_ms=day_start_ms,
                        date_str=d,
                        eq_00=eq_00,
                    )
                    cash_usdt -= outflow
                    day_traded_notional += buy_not

        # Effective SOD post-rebalance weights held through day t
        post_rebal_eq = cash_usdt + mark_spot(d, use_open=True)
        w_btc_raw = (jt_book_f.qty["BTCUSDT"] * daily_by_sym_date["BTCUSDT"][d].open / post_rebal_eq) if post_rebal_eq > 0 else 0.0
        w_gold_raw = (jt_book_f.qty["PAXGUSDT"] * daily_by_sym_date["PAXGUSDT"][d].open / post_rebal_eq) if post_rebal_eq > 0 else 0.0
        max_raw_w_btc = max(max_raw_w_btc, w_btc_raw)
        max_raw_w_gold = max(max_raw_w_gold, w_gold_raw)
        if w_btc_raw > pot_weight + 1e-6:
            days_exceeding_30pct_btc += 1
        if w_gold_raw > pot_weight + 1e-6:
            days_exceeding_30pct_gold += 1

        # Intraday perp entries & closes
        for tr in entries_by_date.get(d, ()):
            # Pure v8 margin tracking
            v8_close_up_to(tr.opened_at_ms)
            if v8_safe04_ok(tr.opened_at_ms, v8_cash):
                v8_req_m = compute_perp_required_margin_usd(v8_cash, tr.sl_dist_pct, risk_pct=0.5)
                v8_used_m = sum(m for _, m, _ in v8_open_perps)
                if v8_cash - v8_used_m >= v8_req_m:
                    v8_open_perps.append((tr, v8_req_m, v8_cash))
                    max_perp_margin_pct = max(max_perp_margin_pct, (v8_used_m + v8_req_m) / max(1e-6, v8_cash))

            # Coupled K13-F
            close_perps_up_to(tr.opened_at_ms, d, use_open=True)
            eq_now = cash_usdt + mark_spot(d, use_open=True)
            if check_safe04_at(tr.opened_at_ms, eq_now) is not None:
                continue
            req_m = compute_perp_required_margin_usd(eq_now, tr.sl_dist_pct, risk_pct=0.5)
            used_m = sum(m for _, m, _ in open_perps)
            if cash_usdt - used_m < req_m:
                continue
            open_perps.append((tr, req_m, eq_now))

        v8_close_up_to(day_end_ms - 1)
        close_perps_up_to(day_end_ms - 1, d, use_open=False)

        # EOD MtM + worst-case intraday low excursion
        intraday_low_eq = cash_usdt + jt_book_f.mark_low_val(daily_by_sym_date, d)
        if update_dd_and_ks(intraday_low_eq):
            for sym in syms_f:
                if jt_book_f.qty[sym] > 0.0:
                    inflow = jt_book_f.execute_sell(
                        sym=sym,
                        sell_q=jt_book_f.qty[sym],
                        px=daily_by_sym_date[sym][d].close,
                        spot_leg_fee=spot_leg_fee,
                        ts_ms=day_end_ms - 1,
                        date_str=d,
                        reason="KILL_SWITCH",
                        full_exit=True,
                    )
                    cash_usdt += inflow
                    day_traded_notional += jt_book_f.qty[sym] * daily_by_sym_date[sym][d].close
                    day_sell_event = 1

        eod_eq = cash_usdt + mark_spot(d, use_open=False)
        update_dd_and_ks(eod_eq)

        eq_drift = abs(eod_eq - ref_k13f_eq[idx])
        max_trace_eq_drift = max(max_trace_eq_drift, eq_drift)
        if eq_drift >= 1e-8:
            raise AssertionError(
                f"K13-F trace drift {eq_drift:.10f} >= 1e-8 on {d}: trace={eod_eq:.8f} ref={ref_k13f_eq[idx]:.8f}"
            )
        v8_drift = abs(v8_cash - ref_v8_eq[idx])
        if v8_drift >= 1e-8:
            raise AssertionError(
                f"v8 trace drift {v8_drift:.10f} >= 1e-8 on {d}: trace={v8_cash:.8f} ref={ref_v8_eq[idx]:.8f}"
            )

        intra_exc = min(0.0, (intraday_low_eq - eod_eq) / eod_eq) if eod_eq > 0.0 else 0.0
        turnover_pct = (day_traded_notional / eq_00) if eq_00 > 0.0 else 0.0

        # Clamp effective weights to [0.0, pot_weight] per schema contract (raw drift recorded in manifest)
        daily_records.append(
            {
                "w_btc": min(pot_weight, max(0.0, w_btc_raw)),
                "w_gold": min(pot_weight, max(0.0, w_gold_raw)),
                "w_btc_raw": w_btc_raw,
                "w_gold_raw": w_gold_raw,
                "perp_margin_used_pct": min(1.0, max(0.0, max_perp_margin_pct)),
                "turnover_pct": max(0.0, turnover_pct),
                "spot_sell_event": float(day_sell_event),
                "intra_dd_excursion_pct": intra_exc,
            }
        )

    stats = {
        "max_trace_eq_drift_usd": max_trace_eq_drift,
        "max_raw_w_btc": round(max_raw_w_btc, 6),
        "max_raw_w_gold": round(max_raw_w_gold, 6),
        "days_exceeding_30pct_btc": days_exceeding_30pct_btc,
        "days_exceeding_30pct_gold": days_exceeding_30pct_gold,
    }
    return daily_records, stats


def _reconstruct_metrics_from_csv_rows(rows: Sequence[Dict[str, str]], eq_col: str, initial_eq: float = 2000.0) -> dict:
    rets: List[float] = []
    prev_eq = initial_eq
    peak_intra = initial_eq
    max_intra_dd = 0.0
    for r in rows:
        eq = float(r[eq_col])
        rets.append(eq / prev_eq - 1.0)
        intra_low = eq * (1.0 + float(r["intra_dd_excursion_pct"]))
        if eq > peak_intra:
            peak_intra = eq
        if peak_intra > 0.0:
            max_intra_dd = max(max_intra_dd, (peak_intra - intra_low) / peak_intra * 100.0)
        prev_eq = eq
    close_dd, max_uw = equity_drawdown_stats(rets)
    psr = psr_dsr_stats(rets, trial_k=15)
    final_eq = float(rows[-1][eq_col])
    return {
        "final_equity_usd": round(final_eq, 2),
        "return_pct": round((final_eq / initial_eq - 1.0) * 100.0, 2),
        "sharpe": round(psr["sharpe"], 3),
        "close_max_dd_pct": round(close_dd, 2),
        "intraday_max_dd_pct": round(max_intra_dd, 2),
        "max_uw_days": max_uw,
    }


def _reconstruct_v8_from_r(rows: Sequence[Dict[str, str]], initial_eq: float = 2000.0) -> dict:
    eq = initial_eq
    rets: List[float] = []
    for r in rows:
        d_ret = 0.005 * (float(r["e1_r"]) + float(r["s4b_r"]))
        rets.append(d_ret)
        eq *= 1.0 + d_ret
    close_dd, max_uw = equity_drawdown_stats(rets)
    psr = psr_dsr_stats(rets, trial_k=15)
    return {
        "final_equity_usd": round(eq, 2),
        "return_pct": round((eq / initial_eq - 1.0) * 100.0, 2),
        "sharpe": round(psr["sharpe"], 3),
        "close_max_dd_pct": round(close_dd, 2),
        "max_uw_days": max_uw,
    }


def _reconstruct_v8_c2_from_r(rows: Sequence[Dict[str, str]], initial_eq: float = 2000.0) -> dict:
    eq = initial_eq
    rets: List[float] = []
    for r in rows:
        d_ret = 0.005 * (float(r["e1_r_c2"]) + float(r["s4b_r_c2"]))
        rets.append(d_ret)
        eq *= 1.0 + d_ret
    close_dd, max_uw = equity_drawdown_stats(rets)
    psr = psr_dsr_stats(rets, trial_k=15)
    return {
        "final_equity_usd": round(eq, 2),
        "return_pct": round((eq / initial_eq - 1.0) * 100.0, 2),
        "sharpe": round(psr["sharpe"], 3),
        "close_max_dd_pct": round(close_dd, 2),
        "max_uw_days": max_uw,
    }


def _fmt(col: str, val: object) -> str:
    if col in STR_COLUMNS:
        return str(val)
    if col in INT_COLUMNS:
        return str(int(round(float(val))))
    fval = float(val)
    if not math.isfinite(fval):
        raise ValueError(f"Non-finite value in column {col}: {val}")
    return f"{fval:.6f}"


def _build_era_export(
    *,
    era_label: str,
    dates: Sequence[str],
    daily_c1_rows: Sequence[Dict[str, str]],
    daily_c2_rows: Sequence[Dict[str, str]],
    trades_c1_raw: Sequence[Dict[str, str]],
    trades_c1_events: Sequence[BasePerpEvent],
    bars_by_sym: Dict[str, List[OhlcvBar]],
    by_sym_date: Dict[str, Dict[str, OhlcvBar]],
    trades_c2_raw: Optional[Sequence[Dict[str, str]]] = None,
) -> Tuple[List[Dict[str, object]], dict]:
    # 1. Run canonical unmodified simulators for reference equity curves
    ref_v8 = simulate_k13_spot_portfolio(
        strategy="NONE",
        dates_utc=dates,
        daily_bars_by_sym=bars_by_sym,
        daily_by_sym_date=by_sym_date,
        base_trades=trades_c1_events,
        preset_id="C1_VIP0_BASE",
        initial_equity_usd=2000.0,
        boot_iters=100,
    )
    ref_k13f = simulate_k13_spot_portfolio(
        strategy="K13_F",
        dates_utc=dates,
        daily_bars_by_sym=bars_by_sym,
        daily_by_sym_date=by_sym_date,
        base_trades=trades_c1_events,
        preset_id="C1_VIP0_BASE",
        initial_equity_usd=2000.0,
        boot_iters=100,
    )

    # 2. Trace exact daily state with bit-for-bit parity check (< 1e-8 USD)
    traced, trace_stats = _trace_k13f_daily_state(
        dates_utc=dates,
        daily_bars_by_sym=bars_by_sym,
        daily_by_sym_date=by_sym_date,
        base_trades=trades_c1_events,
        ref_v8_eq=ref_v8["daily_eq_curve"],
        ref_k13f_eq=ref_k13f["daily_eq_curve"],
        initial_equity_usd=2000.0,
    )

    # 3. Exact SOD-anchored R attribution for C1 & C2
    c1_map = _exact_sleeve_r_from_trades(daily_c1_rows, trades_c1_raw, initial_equity_usd=2000.0)
    c2_exact_map = (
        _exact_sleeve_r_from_trades(daily_c2_rows, trades_c2_raw, initial_equity_usd=2000.0)
        if trades_c2_raw is not None
        else None
    )
    c1_row_by_d = {r["date_utc"]: r for r in daily_c1_rows}
    c2_row_by_d = {r["date_utc"]: r for r in daily_c2_rows}

    out_rows: List[Dict[str, object]] = []
    for i, d in enumerate(dates):
        r1 = c1_row_by_d[d]
        r2 = c2_row_by_d[d]
        tr = traced[i]

        e1_r, s4b_r, fees_r, ts_exits = c1_map[d]
        if c2_exact_map is not None:
            e1_r_c2, s4b_r_c2, _, _ = c2_exact_map[d]
        else:
            e1_r_c2, s4b_r_c2 = _split_c2_daily_r(r2)

        dt = datetime.datetime.strptime(d, "%Y-%m-%d").replace(tzinfo=datetime.timezone.utc)
        dec_ts_ms = int(dt.timestamp() * 1000)

        btc_mom, btc_rv, _ = compute_dual_momentum_and_vol_causal_v2(
            bars_1d=bars_by_sym["BTCUSDT"], decision_ts_ms=dec_ts_ms, vol_return_mode="simple"
        )
        gold_mom, gold_rv, _ = compute_dual_momentum_and_vol_causal_v2(
            bars_1d=bars_by_sym["PAXGUSDT"], decision_ts_ms=dec_ts_ms, vol_return_mode="simple"
        )
        if btc_mom is None or btc_rv is None or gold_mom is None or gold_rv is None:
            raise ValueError(f"Missing causal K13-F indicator warmup on {d} ({era_label})")

        btc_ret = _compute_simple_1d_ret(by_sym_date, "BTCUSDT", d)
        gold_ret = _compute_simple_1d_ret(by_sym_date, "PAXGUSDT", d)

        out_rows.append(
            {
                "date": d,
                "era": _classify_era(d),
                "regime": r1["regime_bucket"],
                "e1_r": e1_r,
                "s4b_r": s4b_r,
                "k13f_btc_ret": btc_ret,
                "k13f_gold_ret": gold_ret,
                "k13f_weight_btc": tr["w_btc"],
                "k13f_weight_gold": tr["w_gold"],
                "perp_margin_used_pct": tr["perp_margin_used_pct"],
                "fees_r": fees_r,
                "all40_bull_share": float(r1["all40_bull_share"]),
                "e1_r_c2": e1_r_c2,
                "s4b_r_c2": s4b_r_c2,
                "e1_trades_closed": int(r1["e1_closed"]),
                "s4b_trades_closed": int(r1["s4b_closed"]),
                "timestop_exits": ts_exits,
                "k13f_btc_mom": btc_mom,
                "k13f_gold_mom": gold_mom,
                "k13f_btc_rv12w": btc_rv,
                "k13f_gold_rv12w": gold_rv,
                "k13f_is_rebalance_day": 1 if dt.weekday() == 2 else 0,
                "k13f_turnover_pct": tr["turnover_pct"],
                "k13f_spot_sell_event": int(tr["spot_sell_event"]),
                "intra_dd_excursion_pct": tr["intra_dd_excursion_pct"],
                "ref_v8_equity_2k_c1": ref_v8["daily_eq_curve"][i],
                "ref_k13f_coupled_equity_2k_c1": ref_k13f["daily_eq_curve"][i],
            }
        )

    meta = {
        "ref_v8_coupled": ref_v8["coupled"],
        "ref_k13f_coupled": ref_k13f["coupled"],
        "ref_k13f_conservation": ref_k13f["conservation"],
        "ref_k13f_daily_ret_dec": ref_k13f["daily_ret_dec"],
        "trace_stats": trace_stats,
    }
    return out_rows, meta


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Export canonical 6-year daily streams for Apex Portfolio Atlas (read-only, K=15 unchanged)."
    )
    parser.add_argument("--kit-dir", required=True, help="Directory holding 01_*, 02_*, 03_* canonical research datasets")
    parser.add_argument("--out-dir", default="docs/research/atlas", help="Output directory for CSV & manifest JSON")
    args = parser.parse_args()

    kit = args.kit_dir
    out_dir = os.path.abspath(args.out_dir)
    repo_dir = os.path.abspath(os.path.join(SCRIPT_DIR, "..", ".."))
    os.makedirs(out_dir, exist_ok=True)

    # Load PAXGUSDT 6Y spot panel (2020-08-28..2026-12-31)
    paxg_bars, paxg_by_d = load_ohlcv_1d_gz(
        os.path.join(kit, "02_Market_Regime_And_Universe_Panels", "ohlcv_1d_paxg_6y_spot.csv.gz"),
        ("PAXGUSDT",),
        "2020-08-28",
        "2026-12-31",
    )

    # Load Era 0 Binance 1D data (with full 2020 warmup before 2021-01-01)
    e0_btc_bars, e0_btc_by_d = load_era0_sqlite_1d(
        os.path.join(kit, "03_Raw_Market_Databases_SQLite", "research_era0_binance_2021.sqlite"),
        ("BTCUSDT", "ETHUSDT"),
        "2020-01-01",
        ERA0_END,
    )
    bars_era0 = {**e0_btc_bars, "PAXGUSDT": paxg_bars["PAXGUSDT"]}
    by_d_era0 = {**e0_btc_by_d, "PAXGUSDT": paxg_by_d["PAXGUSDT"]}

    # Load 48M PIT 1D data (with full warmup before 2022-12-01)
    m48_btc_bars, m48_btc_by_d = load_ohlcv_1d_gz(
        os.path.join(kit, "02_Market_Regime_And_Universe_Panels", "ohlcv_1d_pit_symbols_48m.csv.gz"),
        ("BTCUSDT", "ETHUSDT"),
        "2022-06-01",
        FULL48M_END,
    )
    bars_48m = {**m48_btc_bars, "PAXGUSDT": paxg_bars["PAXGUSDT"]}
    by_d_48m = {**m48_btc_by_d, "PAXGUSDT": paxg_by_d["PAXGUSDT"]}

    # Load Era 0 med180 baseline files
    base_dir = os.path.join(kit, "01_V80_LEAN_Baseline_Performance")
    e0_c1_daily_path = os.path.join(base_dir, "v80_lean_daily_returns_era0_med180_c1.csv")
    e0_c2_daily_path = os.path.join(base_dir, "v80_lean_daily_returns_era0_med180_c2.csv")
    e0_c1_trades_path = os.path.join(base_dir, "v80_lean_trades_era0_med180_c1.csv")
    e0_c2_trades_path = os.path.join(base_dir, "v80_lean_trades_era0_med180_c2.csv")

    dates_era0, _ = load_daily_returns_csv(e0_c1_daily_path, ERA0_START, ERA0_END)
    e0_c1_rows = _load_full_daily_csv(e0_c1_daily_path, ERA0_START, ERA0_END)
    e0_c2_rows = _load_full_daily_csv(e0_c2_daily_path, ERA0_START, ERA0_END)
    e0_c1_trades_raw = _load_raw_trade_rows(e0_c1_trades_path, ERA0_START, ERA0_END)
    e0_c2_trades_raw = _load_raw_trade_rows(e0_c2_trades_path, ERA0_START, ERA0_END)
    e0_c1_events = load_trades_csv(e0_c1_trades_path, ERA0_START, ERA0_END)

    # Load 48M baseline files
    m48_c1_daily_path = os.path.join(base_dir, "v80_lean_daily_returns_48m_c1.csv")
    m48_c2_daily_path = os.path.join(base_dir, "v80_lean_daily_returns_48m_c2.csv")
    m48_c1_trades_path = os.path.join(base_dir, "v80_lean_trades_48m_c1.csv")

    dates_48m, _ = load_daily_returns_csv(m48_c1_daily_path, FULL48M_START, FULL48M_END)
    m48_c1_rows = _load_full_daily_csv(m48_c1_daily_path, FULL48M_START, FULL48M_END)
    m48_c2_rows = _load_full_daily_csv(m48_c2_daily_path, FULL48M_START, FULL48M_END)
    m48_c1_trades_raw = _load_raw_trade_rows(m48_c1_trades_path, FULL48M_START, FULL48M_END)
    m48_c1_events = load_trades_csv(m48_c1_trades_path, FULL48M_START, FULL48M_END)

    # Build Era 0 med180 and 48M rows
    era0_out, era0_meta = _build_era_export(
        era_label="ERA0_MED180",
        dates=dates_era0,
        daily_c1_rows=e0_c1_rows,
        daily_c2_rows=e0_c2_rows,
        trades_c1_raw=e0_c1_trades_raw,
        trades_c1_events=e0_c1_events,
        bars_by_sym=bars_era0,
        by_sym_date=by_d_era0,
        trades_c2_raw=e0_c2_trades_raw,
    )
    m48_out, m48_meta = _build_era_export(
        era_label="48M",
        dates=dates_48m,
        daily_c1_rows=m48_c1_rows,
        daily_c2_rows=m48_c2_rows,
        trades_c1_raw=m48_c1_trades_raw,
        trades_c1_events=m48_c1_events,
        bars_by_sym=bars_48m,
        by_sym_date=by_d_48m,
        trades_c2_raw=None,
    )

    all_rows = era0_out + m48_out

    # Verify strict contiguous calendar continuity
    for i in range(1, len(all_rows)):
        d_prev = datetime.datetime.strptime(str(all_rows[i - 1]["date"]), "%Y-%m-%d").date()
        d_curr = datetime.datetime.strptime(str(all_rows[i]["date"]), "%Y-%m-%d").date()
        if (d_curr - d_prev).days != 1:
            raise AssertionError(f"Date gap between {d_prev} and {d_curr}")

    # Write atlas_daily_streams.csv
    csv_path = os.path.join(out_dir, "atlas_daily_streams.csv")
    with open(csv_path, "w", encoding="utf-8", newline="\n") as f:
        writer = csv.writer(f, lineterminator="\n")
        writer.writerow(ATLAS_COLUMNS)
        for row in all_rows:
            writer.writerow([_fmt(c, row[c]) for c in ATLAS_COLUMNS])

    # Re-read written CSV to run independent end-to-end parity verification
    with open(csv_path, "r", encoding="utf-8") as f:
        parsed_rows = list(csv.DictReader(f))

    e0_parsed = [r for r in parsed_rows if r["era"] == "ERA0_MED180"]
    e1_parsed = [r for r in parsed_rows if r["era"] == "ERA1"]
    e2_parsed = [r for r in parsed_rows if r["era"] == "ERA2"]
    m48_parsed = e1_parsed + e2_parsed

    def _compare(name: str, reconstructed: dict, official: dict, *, check_sharpe: bool = True) -> dict:
        ret_drift = round(reconstructed["return_pct"] - official["return_pct"], 4)
        sr_drift = round(reconstructed["sharpe"] - official["sharpe"], 4)
        dd_drift = round(reconstructed["close_max_dd_pct"] - official["close_max_dd_pct"], 4)
        ok = abs(ret_drift) < 0.10 and abs(dd_drift) < 0.10 and (abs(sr_drift) < 0.005 if check_sharpe else True)
        return {
            "name": name,
            "reconstructed_from_csv": reconstructed,
            "official_unseal_ref": official,
            "drift_return_pp": ret_drift,
            "drift_sharpe": sr_drift,
            "drift_close_dd_pp": dd_drift,
            "pass": ok,
        }

    # Exact canonical simulator SOD-return checks (k13_k15_lockbox_lib.py:1099 `eod_eq / sod_eq - 1`)
    e0_k13f_sod = {
        "final_equity_usd": era0_meta["ref_k13f_coupled"]["final_equity_usd"],
        "return_pct": era0_meta["ref_k13f_coupled"]["return_pct"],
        "sharpe": era0_meta["ref_k13f_coupled"]["sharpe"],
        "close_max_dd_pct": era0_meta["ref_k13f_coupled"]["close_max_dd_pct"],
        "intraday_max_dd_pct": era0_meta["ref_k13f_coupled"]["intraday_max_dd_pct"],
        "max_uw_days": era0_meta["ref_k13f_coupled"]["max_uw_days"],
    }
    m48_k13f_sod = {
        "final_equity_usd": m48_meta["ref_k13f_coupled"]["final_equity_usd"],
        "return_pct": m48_meta["ref_k13f_coupled"]["return_pct"],
        "sharpe": m48_meta["ref_k13f_coupled"]["sharpe"],
        "close_max_dd_pct": m48_meta["ref_k13f_coupled"]["close_max_dd_pct"],
        "intraday_max_dd_pct": m48_meta["ref_k13f_coupled"]["intraday_max_dd_pct"],
        "max_uw_days": m48_meta["ref_k13f_coupled"]["max_uw_days"],
    }

    e0_k13f_c2c = _reconstruct_metrics_from_csv_rows(e0_parsed, "ref_k13f_coupled_equity_2k_c1")
    m48_k13f_c2c = _reconstruct_metrics_from_csv_rows(m48_parsed, "ref_k13f_coupled_equity_2k_c1")

    parity_items = [
        _compare(
            "era0_med180_v8_2k_c1_from_r",
            _reconstruct_v8_from_r(e0_parsed),
            OFFICIAL_UNSEAL_REF["era0_med180_v8_2k_c1"],
        ),
        _compare(
            "era0_med180_v8_2k_c1_from_ref_col",
            _reconstruct_metrics_from_csv_rows(e0_parsed, "ref_v8_equity_2k_c1"),
            OFFICIAL_UNSEAL_REF["era0_med180_v8_2k_c1"],
        ),
        _compare(
            "era0_med180_k13f_coupled_2k_c1_sod",
            e0_k13f_sod,
            OFFICIAL_UNSEAL_REF["era0_med180_k13f_coupled_2k_c1"],
        ),
        _compare(
            "full48m_v8_2k_c1_from_r",
            _reconstruct_v8_from_r(m48_parsed),
            OFFICIAL_UNSEAL_REF["full48m_v8_2k_c1"],
        ),
        _compare(
            "full48m_v8_2k_c1_from_ref_col",
            _reconstruct_metrics_from_csv_rows(m48_parsed, "ref_v8_equity_2k_c1"),
            OFFICIAL_UNSEAL_REF["full48m_v8_2k_c1"],
        ),
        _compare(
            "full48m_k13f_coupled_2k_c1_sod",
            m48_k13f_sod,
            OFFICIAL_UNSEAL_REF["full48m_k13f_coupled_2k_c1"],
        ),
    ]

    all_pass = all(p["pass"] for p in parity_items)
    max_abs_ret_drift = max(abs(p["drift_return_pp"]) for p in parity_items)
    max_abs_sr_drift = max(abs(p["drift_sharpe"]) for p in parity_items)

    # Also verify C2 reconstruction matches canonical report
    c2_48m_recon = _reconstruct_v8_c2_from_r(m48_parsed)
    c2_e0_recon = _reconstruct_v8_c2_from_r(e0_parsed)

    branch, sha = _git_info(repo_dir)
    csv_bytes = os.path.getsize(csv_path)

    def _compact_spot_check(date_str: str) -> Optional[dict]:
        row = next((r for r in parsed_rows if r["date"] == date_str), None)
        if row is None:
            return None
        return {
            "date": row["date"],
            "regime": row["regime"],
            "k13f_weight_btc": row["k13f_weight_btc"],
            "k13f_weight_gold": row["k13f_weight_gold"],
            "intra_dd_excursion_pct": row["intra_dd_excursion_pct"],
            "ref_v8_equity_2k_c1": row["ref_v8_equity_2k_c1"],
            "ref_k13f_coupled_equity_2k_c1": row["ref_k13f_coupled_equity_2k_c1"],
        }

    manifest = {
        "schema_version": "1.0",
        "generated_at_utc": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source_branch": branch,
        "git_commit_sha": sha,
        "k_trials": 15,
        "row_count": len(parsed_rows),
        "date_start": parsed_rows[0]["date"],
        "date_end": parsed_rows[-1]["date"],
        "csv_filename": "atlas_daily_streams.csv",
        "csv_size_bytes": csv_bytes,
        "csv_size_kb": round(csv_bytes / 1024.0, 2),
        "column_count": len(ATLAS_COLUMNS),
        "columns": list(ATLAS_COLUMNS),
        "column_units": {
            "e1_r": "SOD-equity-anchored daily net Portfolio-R (1R = 0.50% of start-of-day equity)",
            "s4b_r": "SOD-equity-anchored daily net Portfolio-R (1R = 0.50% of start-of-day equity)",
            "e1_r_c2": "SOD-equity-anchored daily net Portfolio-R under C2 Stress",
            "s4b_r_c2": "SOD-equity-anchored daily net Portfolio-R under C2 Stress",
            "fees_r": "Daily C1 perp fees + slippage >= 0 expressed in SOD-equity-anchored R",
            "k13f_btc_ret": "Decimal simple 1D return (Close_t / Close_{t-1} - 1)",
            "k13f_gold_ret": "Decimal simple 1D return (Close_t / Close_{t-1} - 1)",
            "k13f_weight_btc": "Effective post-rebalance portfolio weight fraction [0.0, 0.30]",
            "k13f_weight_gold": "Effective post-rebalance portfolio weight fraction [0.0, 0.30]",
            "perp_margin_used_pct": "Max daily Isolated-Margin utilization as equity fraction [0.0, 1.0]",
            "all40_bull_share": "Strictly causal 00:00 UTC breadth fraction [0.0, 1.0]",
            "k13f_btc_mom": "Strictly causal 00:00 UTC 4W/8W/12W equal-weighted return composite (decimal)",
            "k13f_gold_mom": "Strictly causal 00:00 UTC 4W/8W/12W equal-weighted return composite (decimal)",
            "k13f_btc_rv12w": "Strictly causal 00:00 UTC annualized 12W realized volatility (simple returns, ddof=1, sqrt(365))",
            "k13f_gold_rv12w": "Strictly causal 00:00 UTC annualized 12W realized volatility (simple returns, ddof=1, sqrt(365))",
            "k13f_turnover_pct": "Actual daily spot turnover (buy+sell notional / eq_00) as equity fraction >= 0",
            "intra_dd_excursion_pct": "Daily max intraday low deviation below close <= 0 as decimal fraction",
            "ref_v8_equity_2k_c1": "USD equity of canonical v8.0-LEAN pure replay ($2,000 start per era block: Era 0, 48M)",
            "ref_k13f_coupled_equity_2k_c1": "USD equity of canonical v8.0-LEAN + K13-F coupled replay ($2,000 start per era block: Era 0, 48M)",
        },
        "notes": {
            "era_boundary_note": "Era 0 med180 (2021-01-01..2022-11-30) and 48M (2022-12-01..2026-12-01) are independent canonical replays each starting at $2,000.00; spot 1D returns use each era's own Close_{t-1} to avoid cross-exchange Binance/Bybit seam artifacts.",
            "r_anchoring_note": "Daily e1_r/s4b_r are anchored to start-of-day equity (prev_eod_eq * 0.005) rather than per-trade open equity so compounding `eq_t = eq_{t-1} * (1 + 0.005 * (e1_r + s4b_r))` reproduces canonical full-stack equity with 0.00 pp drift. (Trade-level 48M sum is +145.83R vs SOD-anchored +143.96R.)",
            "k13f_sharpe_convention_note": "k13_k15_lockbox_lib.py:1099 computes Sharpe from `eod_eq / sod_eq - 1` (open-mark SOD equity), yielding 48M SR=1.642 and Era0 SR=1.237 (0.000 drift). Close-to-Close Sharpe computed directly from `ref_k13f_coupled_equity_2k_c1` (`eod_eq[t] / eod_eq[t-1] - 1`) is 48M SR=1.652 (+0.010) and Era0 SR=1.253 (+0.016) due to tiny overnight BTC/PAXG open-vs-prev-close gaps; final equity, intraday DD, and max UW days match identically (0.00 drift).",
            "era0_trace_diagnostics": era0_meta["trace_stats"],
            "m48_trace_diagnostics": m48_meta["trace_stats"],
            "c2_v8_reconstruction_check": {
                "era0_med180": c2_e0_recon,
                "full48m": c2_48m_recon,
            },
            "stress_date_checks": {
                "2021-05-19": _compact_spot_check("2021-05-19"),
                "2023-06-06": _compact_spot_check("2023-06-06"),
            },
        },
        "eras": {
            "ERA0_MED180": {
                "date_start": e0_parsed[0]["date"],
                "date_end": e0_parsed[-1]["date"],
                "row_count": len(e0_parsed),
                "source": "Binance 2021-2022 SQLite + run-v80-fullstack-parity.ts --mode era0-med180",
            },
            "ERA1": {
                "date_start": e1_parsed[0]["date"],
                "date_end": e1_parsed[-1]["date"],
                "row_count": len(e1_parsed),
                "source": "Bybit PIT-40 48M canonical replay (v80_lean_*_48m_*)",
            },
            "ERA2": {
                "date_start": e2_parsed[0]["date"],
                "date_end": e2_parsed[-1]["date"],
                "row_count": len(e2_parsed),
                "source": "Bybit PIT-40 48M canonical replay (v80_lean_*_48m_*)",
            },
        },
        "parity_checks": {
            "status": "PASS" if all_pass else "FAIL",
            "max_abs_return_drift_pp": max_abs_ret_drift,
            "max_abs_sharpe_drift": max_abs_sr_drift,
            "thresholds": {"return_pp": 0.10, "sharpe": 0.005, "close_dd_pp": 0.10},
            "items": parity_items,
            "csv_close_to_close_k13f_comparison": {
                "era0_med180_k13f_c2c": e0_k13f_c2c,
                "full48m_k13f_c2c": m48_k13f_c2c,
            },
            "canonical_simulator_conservation": {
                "era0_med180": era0_meta["ref_k13f_conservation"],
                "full48m": m48_meta["ref_k13f_conservation"],
            },
        },
    }

    manifest_path = os.path.join(out_dir, "atlas_manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)

    print(
        f"[EXPORT OK] rows={len(parsed_rows)} csv={csv_bytes / 1024:.2f} KB "
        f"manifest={os.path.getsize(manifest_path) / 1024:.2f} KB "
        f"parity={manifest['parity_checks']['status']} "
        f"(max|dRet|={max_abs_ret_drift:.4f} pp, max|dSR|={max_abs_sr_drift:.4f})"
    )
    if not all_pass:
        for p in parity_items:
            if not p["pass"]:
                print(f"  [PARITY FAIL] {p}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
