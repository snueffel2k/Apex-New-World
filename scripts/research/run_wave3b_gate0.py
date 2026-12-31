#!/usr/bin/env python3
"""
Apex v8.0-LEAN — Wave-3B Gate-0 Precheck Runner (Blocks 1, 2, 3 — STRICT ERA 2 ONLY)
====================================================================================
Evaluates K13-F (BTC/Gold Dual Momentum + Vol-Cap), K13-G (PIT-40 Low-Vol Anomaly),
and K13-H (Monday Asia Open 15m Intraday Trend) head-to-head against Baseline Champion
K13-A Wrapper 1 (15/15 BTC/ETH Donchian 40/20 + 2.5*ATR20 SL) and v8.0-LEAN pure.

STRICT OOS PROTECTION:
  - Evaluation window: STRICTLY Era 2 (`2024-12-01 .. 2026-11-30`, 730 days, exact K13-A parity).
  - Warmup bars (`2024-08-01 .. 2024-11-30`) used ONLY for causal indicators (12W return/vol,
    30d vol, EMA50, Donchian-40/ATR20). Zero returns or stats evaluated prior to 2024-12-01.
  - Era 1 OOS (`2022-12..2024-11`) and Era 0 (`2021-2022`) are NEVER evaluated!
  - `trial_register.json` remains locked at K = 12.
"""

from __future__ import annotations

import argparse
import collections
import csv
import datetime
import gzip
import json
import math
import os
import sqlite3
import sys
from typing import Dict, List, Optional, Sequence, Set, Tuple

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from run_wave3_gate0_ab import (
    ERA2_END_DATE,
    ERA2_START_DATE,
    WARMUP_START_DATE,
    load_base_era2_daily_returns,
    load_base_era2_trades,
    load_pit40_schedule,
    load_specs_and_delistings,
)
from sleeve_evaluation_template import equity_drawdown_stats, psr_dsr_stats
from wave1_signals import DAY_MS, ONE_H_MS, OhlcvBar
from wave3_gate0_lib import (
    compute_dd_day_corr,
    date_str_to_ms,
    simulate_k13a_spot_coupled,
)
from wave3b_gate0_lib import (
    Bar15m,
    FIFTEEN_M_MS,
    build_k13g_top5_spot_targets,
    evaluate_asia_open_events_causal,
    evaluate_k13f_rebalance_causal,
    evaluate_k13h_operational_checks,
    run_pit40_low_vol_quintile_study,
    simulate_spot_rebalance_coupled,
    summarize_intraday_returns,
    welch_t_stat,
)


def load_ohlcv_1d_era2_with_warmup(
    ohlcv_gz_path: str,
    symbols_filter: Optional[Set[str]] = None,
    min_date: str = WARMUP_START_DATE,
    max_date: str = ERA2_END_DATE,
) -> Tuple[Dict[str, List[OhlcvBar]], Dict[str, Dict[str, OhlcvBar]]]:
    bars_by_sym: Dict[str, List[OhlcvBar]] = collections.defaultdict(list)
    by_sym_date: Dict[str, Dict[str, OhlcvBar]] = collections.defaultdict(dict)
    with gzip.open(ohlcv_gz_path, "rt", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            sym = r["symbol"]
            if symbols_filter is not None and sym not in symbols_filter:
                continue
            d = r["date_utc"]
            if d < min_date or d > max_date:
                continue
            ot = int(r["open_time_ms"])
            b = OhlcvBar(
                ot,
                ot + DAY_MS,
                float(r["open"]),
                float(r["high"]),
                float(r["low"]),
                float(r["close"]),
                float(r["turnover_usd"]),
            )
            bars_by_sym[sym].append(b)
            by_sym_date[sym][d] = b
    for sym in bars_by_sym:
        bars_by_sym[sym].sort(key=lambda x: x.open_time_ms)
    return dict(bars_by_sym), dict(by_sym_date)


def load_gold_spot_era2(
    gold_gz_path: str,
    min_date: str = WARMUP_START_DATE,
    max_date: str = ERA2_END_DATE,
) -> Tuple[Dict[str, List[OhlcvBar]], Dict[str, Dict[str, OhlcvBar]]]:
    return load_ohlcv_1d_era2_with_warmup(gold_gz_path, symbols_filter=None, min_date=min_date, max_date=max_date)


def strip_series(d: dict) -> dict:
    return {k: v for k, v in d.items() if k not in ("daily_ret_dec", "daily_so_ret_dec", "daily_rets_by_q")}


def drought_window_return_pct(dates_utc: Sequence[str], daily_ret_dec: Sequence[float], d_start: str, d_end: str) -> float:
    eq = 1.0
    for d, r in zip(dates_utc, daily_ret_dec):
        if d_start <= d <= d_end:
            eq *= (1.0 + r)
    return round((eq - 1.0) * 100.0, 2)


def run_block1_k13f(kit_dir: str, boot_iters: int = 10_000) -> Tuple[dict, dict]:
    print("\n" + "=" * 88)
    print("BLOCK 1: K13-F (BTC/GOLD DUAL MOMENTUM + VOL-CAP) vs K13-A CHAMPION & BENCHMARKS (ERA 2)")
    print("=" * 88)

    base_trades_c1, _ = load_base_era2_trades(f"{kit_dir}/01_V80_LEAN_Baseline_Performance/v80_lean_trades_48m_c1.csv")
    dates_c1, _ = load_base_era2_daily_returns(f"{kit_dir}/01_V80_LEAN_Baseline_Performance/v80_lean_daily_returns_48m_c1.csv")
    _, daily_ret_c2 = load_base_era2_daily_returns(f"{kit_dir}/01_V80_LEAN_Baseline_Performance/v80_lean_daily_returns_48m_c2.csv")

    assert dates_c1[0] == ERA2_START_DATE and dates_c1[-1] == ERA2_END_DATE, (
        f"Unexpected Era-2 date span: {dates_c1[0]}..{dates_c1[-1]}"
    )

    btc_eth_bars, btc_eth_by_d = load_ohlcv_1d_era2_with_warmup(
        f"{kit_dir}/02_Market_Regime_And_Universe_Panels/ohlcv_1d_pit_symbols_48m.csv.gz",
        symbols_filter={"BTCUSDT", "ETHUSDT"},
    )
    gold_bars, gold_by_d = load_gold_spot_era2(
        f"{kit_dir}/02_Market_Regime_And_Universe_Panels/ohlcv_1d_paxg_xaut_era2_spot.csv.gz"
    )
    with open(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/ohlcv_1d_paxg_xaut_era2_spot_audit.json", "r", encoding="utf-8") as f:
        gold_audit = json.load(f)

    all_bars = {**btc_eth_bars, "PAXGUSDT": gold_bars["PAXGUSDT"]}
    all_by_d = {**btc_eth_by_d, "PAXGUSDT": gold_by_d["PAXGUSDT"]}

    # 1. Pure v8.0-LEAN Baseline (1:1 parity)
    base_c1_2k = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=btc_eth_bars, daily_by_sym_date=btc_eth_by_d,
        base_trades=base_trades_c1, mode="NONE", preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0, boot_iters=boot_iters,
    )
    base_c1_700 = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=btc_eth_bars, daily_by_sym_date=btc_eth_by_d,
        base_trades=base_trades_c1, mode="NONE", preset_id="C1_VIP0_BASE", initial_equity_usd=700.0, boot_iters=boot_iters,
    )
    base_c2_2k = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=btc_eth_bars, daily_by_sym_date=btc_eth_by_d,
        base_trades=None, base_daily_ret_by_date=daily_ret_c2, base_margin_trades=base_trades_c1,
        mode="NONE", preset_id="C2_POST_CASCADE", initial_equity_usd=2000.0, boot_iters=boot_iters,
    )
    base_daily_ret = base_c1_2k["daily_ret_dec"]

    # 2. Champion K13-A Wrapper 1 (15/15 BTC/ETH Donchian 40/20 WITH_SL 2.5*ATR20 — full C1 $2k, C1 $700, C2 $2k + NO_SL)
    k13a_sl_c1_2k = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=btc_eth_bars, daily_by_sym_date=btc_eth_by_d,
        base_trades=base_trades_c1, weight_per_asset=0.15, entry_n=40, exit_m=20,
        use_catastrophe_sl=True, sl_atr_mult=2.5, mode="DONCHIAN", preset_id="C1_VIP0_BASE",
        initial_equity_usd=2000.0, boot_iters=boot_iters,
    )
    k13a_sl_c1_2k["correlations"] = compute_dd_day_corr(base_daily_ret, k13a_sl_c1_2k["daily_so_ret_dec"], 5.0)
    k13a_sl_c1_700 = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=btc_eth_bars, daily_by_sym_date=btc_eth_by_d,
        base_trades=base_trades_c1, weight_per_asset=0.15, entry_n=40, exit_m=20,
        use_catastrophe_sl=True, sl_atr_mult=2.5, mode="DONCHIAN", preset_id="C1_VIP0_BASE",
        initial_equity_usd=700.0, boot_iters=boot_iters,
    )
    k13a_sl_c2_2k = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=btc_eth_bars, daily_by_sym_date=btc_eth_by_d,
        base_trades=None, base_daily_ret_by_date=daily_ret_c2, base_margin_trades=base_trades_c1,
        weight_per_asset=0.15, entry_n=40, exit_m=20,
        use_catastrophe_sl=True, sl_atr_mult=2.5, mode="DONCHIAN", preset_id="C2_POST_CASCADE",
        initial_equity_usd=2000.0, boot_iters=boot_iters,
    )
    k13a_nosl_c1_2k = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=btc_eth_bars, daily_by_sym_date=btc_eth_by_d,
        base_trades=base_trades_c1, weight_per_asset=0.15, entry_n=40, exit_m=20,
        use_catastrophe_sl=False, mode="DONCHIAN", preset_id="C1_VIP0_BASE",
        initial_equity_usd=2000.0, boot_iters=boot_iters,
    )
    k13a_nosl_c1_2k["correlations"] = compute_dd_day_corr(base_daily_ret, k13a_nosl_c1_2k["daily_so_ret_dec"], 5.0)
    k13a_nosl_c2_2k = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=btc_eth_bars, daily_by_sym_date=btc_eth_by_d,
        base_trades=None, base_daily_ret_by_date=daily_ret_c2, base_margin_trades=base_trades_c1,
        weight_per_asset=0.15, entry_n=40, exit_m=20, use_catastrophe_sl=False,
        mode="DONCHIAN", preset_id="C2_POST_CASCADE", initial_equity_usd=2000.0, boot_iters=boot_iters,
    )

    # 3. Static Buy-&-Hold Benchmarks (30% pot = 15% BTC + 15% PAXG; plus 30% BTC, 30% PAXG, 15/15 BTC/ETH)
    bh_btc_paxg_targets = {dates_c1[0]: {"BTCUSDT": 0.15, "PAXGUSDT": 0.15}}
    bh_btc_paxg_c1_2k = simulate_spot_rebalance_coupled(
        dates_utc=dates_c1, symbols=("BTCUSDT", "PAXGUSDT"), daily_by_sym_date=all_by_d,
        target_weights_by_date=bh_btc_paxg_targets, base_trades=base_trades_c1,
        preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0, boot_iters=boot_iters,
    )
    bh_btc_paxg_c1_2k["correlations"] = compute_dd_day_corr(base_daily_ret, bh_btc_paxg_c1_2k["daily_so_ret_dec"], 5.0)
    bh_btc_paxg_c1_700 = simulate_spot_rebalance_coupled(
        dates_utc=dates_c1, symbols=("BTCUSDT", "PAXGUSDT"), daily_by_sym_date=all_by_d,
        target_weights_by_date=bh_btc_paxg_targets, base_trades=base_trades_c1,
        preset_id="C1_VIP0_BASE", initial_equity_usd=700.0, boot_iters=boot_iters,
    )
    bh_btc_paxg_c2_2k = simulate_spot_rebalance_coupled(
        dates_utc=dates_c1, symbols=("BTCUSDT", "PAXGUSDT"), daily_by_sym_date=all_by_d,
        target_weights_by_date=bh_btc_paxg_targets, base_trades=None, base_daily_ret_by_date=daily_ret_c2,
        base_margin_trades=base_trades_c1, preset_id="C2_POST_CASCADE", initial_equity_usd=2000.0, boot_iters=boot_iters,
    )
    bh_btc_30_c1_2k = simulate_spot_rebalance_coupled(
        dates_utc=dates_c1, symbols=("BTCUSDT", "PAXGUSDT"), daily_by_sym_date=all_by_d,
        target_weights_by_date={dates_c1[0]: {"BTCUSDT": 0.30, "PAXGUSDT": 0.0}}, base_trades=base_trades_c1,
        preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0, boot_iters=boot_iters,
    )
    bh_btc_30_c1_2k["correlations"] = compute_dd_day_corr(base_daily_ret, bh_btc_30_c1_2k["daily_so_ret_dec"], 5.0)
    bh_paxg_30_c1_2k = simulate_spot_rebalance_coupled(
        dates_utc=dates_c1, symbols=("BTCUSDT", "PAXGUSDT"), daily_by_sym_date=all_by_d,
        target_weights_by_date={dates_c1[0]: {"BTCUSDT": 0.0, "PAXGUSDT": 0.30}}, base_trades=base_trades_c1,
        preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0, boot_iters=boot_iters,
    )
    bh_paxg_30_c1_2k["correlations"] = compute_dd_day_corr(base_daily_ret, bh_paxg_30_c1_2k["daily_so_ret_dec"], 5.0)

    # Helper to build weekly K13-F target schedule
    def build_k13f_targets(rebalance_weekday: int, vol_cap_ann: Optional[float]) -> Tuple[Dict[str, Dict[str, float]], List[dict]]:
        targets: Dict[str, Dict[str, float]] = {}
        log: List[dict] = []
        for d in dates_c1:
            dt = datetime.datetime.strptime(d, "%Y-%m-%d").replace(tzinfo=datetime.timezone.utc)
            if dt.weekday() != rebalance_weekday:
                continue
            ts = int(dt.timestamp() * 1000)
            dec = evaluate_k13f_rebalance_causal(
                decision_date=d,
                decision_ts_ms=ts,
                btc_bars_1d=all_bars["BTCUSDT"],
                paxg_bars_1d=all_bars["PAXGUSDT"],
                pot_weight=0.30,
                vol_cap_ann=vol_cap_ann,
            )
            targets[d] = dec.target_weights
            log.append({
                "date": d,
                "selected": dec.selected_asset or "USDT",
                "btc_score_pct": round(dec.btc_score * 100.0, 2) if dec.btc_score is not None else None,
                "paxg_score_pct": round(dec.paxg_score * 100.0, 2) if dec.paxg_score is not None else None,
                "btc_rv_pct": round(dec.btc_rv_12w * 100.0, 2) if dec.btc_rv_12w is not None else None,
                "paxg_rv_pct": round(dec.paxg_rv_12w * 100.0, 2) if dec.paxg_rv_12w is not None else None,
                "scale": round(dec.sleeve_scale, 4),
                "w_btc_pct": round(dec.target_weights["BTCUSDT"] * 100.0, 2),
                "w_paxg_pct": round(dec.target_weights["PAXGUSDT"] * 100.0, 2),
            })
        return targets, log

    # 4. Run K13-F variants:
    # Primary: Wednesday 00:00 UTC (weekday=2), 20% Vol-Cap
    # Diagnostics: 30% Vol-Cap, Uncapped (30% fixed), Monday 00:00 UTC (weekday=0), Thursday 00:00 UTC (Wed 24:00 close, weekday=3)
    k13f_configs = [
        ("wed_vc20", 2, 0.20, True),
        ("wed_vc30", 2, 0.30, False),
        ("wed_uncapped", 2, None, False),
        ("mon_vc20", 0, 0.20, False),
        ("thu_vc20", 3, 0.20, False),
    ]
    k13f_results: Dict[str, dict] = {}
    for cfg_name, wd, vc, full_matrix in k13f_configs:
        targets, dec_log = build_k13f_targets(wd, vc)
        r_gross = simulate_spot_rebalance_coupled(
            dates_utc=dates_c1, symbols=("BTCUSDT", "PAXGUSDT"), daily_by_sym_date=all_by_d,
            target_weights_by_date=targets, base_trades=base_trades_c1,
            preset_id="C1_VIP0_BASE", rt_cost_bps_override=0.0, initial_equity_usd=2000.0, boot_iters=5000,
        )
        r_c1_2k = simulate_spot_rebalance_coupled(
            dates_utc=dates_c1, symbols=("BTCUSDT", "PAXGUSDT"), daily_by_sym_date=all_by_d,
            target_weights_by_date=targets, base_trades=base_trades_c1,
            preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0, boot_iters=boot_iters,
        )
        r_c1_2k["correlations"] = compute_dd_day_corr(base_daily_ret, r_c1_2k["daily_so_ret_dec"], 5.0)
        r_c2_2k = simulate_spot_rebalance_coupled(
            dates_utc=dates_c1, symbols=("BTCUSDT", "PAXGUSDT"), daily_by_sym_date=all_by_d,
            target_weights_by_date=targets, base_trades=None, base_daily_ret_by_date=daily_ret_c2,
            base_margin_trades=base_trades_c1, preset_id="C2_POST_CASCADE", initial_equity_usd=2000.0, boot_iters=boot_iters,
        )
        entry = {
            "rebalance_weekday": wd,
            "vol_cap_ann": vc,
            "n_rebalance_dates": len(dec_log),
            "rebalance_counts": dict(collections.Counter(x["selected"] for x in dec_log)),
            "gross_0bp_2k": strip_series(r_gross),
            "c1_2k": strip_series(r_c1_2k),
            "c2_2k": strip_series(r_c2_2k),
            "drought1_so_ret_pct": drought_window_return_pct(dates_c1, r_c1_2k["daily_so_ret_dec"], "2025-02-06", "2025-08-14"),
            "drought2_so_ret_pct": drought_window_return_pct(dates_c1, r_c1_2k["daily_so_ret_dec"], "2026-06-27", "2026-11-12"),
        }
        if full_matrix or cfg_name in ("wed_vc30", "wed_uncapped", "mon_vc20"):
            r_c1_700 = simulate_spot_rebalance_coupled(
                dates_utc=dates_c1, symbols=("BTCUSDT", "PAXGUSDT"), daily_by_sym_date=all_by_d,
                target_weights_by_date=targets, base_trades=base_trades_c1,
                preset_id="C1_VIP0_BASE", initial_equity_usd=700.0, boot_iters=boot_iters,
            )
            entry["c1_700"] = strip_series(r_c1_700)
        k13f_results[cfg_name] = entry

    # Also compute drought-window standalone returns for K13-A and BH30 BTC/PAXG
    drought_refs = {
        "k13a_with_sl": {
            "drought1_pct": drought_window_return_pct(dates_c1, k13a_sl_c1_2k["daily_so_ret_dec"], "2025-02-06", "2025-08-14"),
            "drought2_pct": drought_window_return_pct(dates_c1, k13a_sl_c1_2k["daily_so_ret_dec"], "2026-06-27", "2026-11-12"),
        },
        "bh30_btc_paxg": {
            "drought1_pct": drought_window_return_pct(dates_c1, bh_btc_paxg_c1_2k["daily_so_ret_dec"], "2025-02-06", "2025-08-14"),
            "drought2_pct": drought_window_return_pct(dates_c1, bh_btc_paxg_c1_2k["daily_so_ret_dec"], "2026-06-27", "2026-11-12"),
        },
    }

    # Print crisp summary
    def _p(label: str, c1: dict, c2: dict, c700: Optional[dict] = None) -> None:
        so = c1["standalone_spot"]
        cp1 = c1["coupled"]
        cp2 = c2["coupled"]
        corr = c1.get("correlations", {})
        mf700 = c700["uta_margin"]["min_free_usdt_usd"] if c700 else None
        ep_y = so.get("episodes_per_year", so.get("trades_per_year"))
        print(
            f"  {label:28s} | SO: ret={so['return_pct']:+6.2f}% netR={so['net_port_r']:+6.2f} exT2={so['ex_top2_r']:+6.2f} "
            f"SR={so['sharpe']:+5.3f} DD={so['max_dd_pct']:5.2f}% ep/y={ep_y:4.1f} | "
            f"C1: ret={cp1['return_pct']:+6.2f}% SR={cp1['sharpe']:5.3f} DD={cp1['close_max_dd_pct']:5.2f}% UW={cp1['max_uw_days']:3d}d G5={cp1['g5_prob_dd25_pct']:4.2f}% | "
            f"C2: SR={cp2['sharpe']:5.3f} DD={cp2['close_max_dd_pct']:5.2f}% UW={cp2['max_uw_days']:3d}d | "
            f"corrDD5={str(corr.get('corr_dd5')):>7s} minFree700={mf700}"
        )

    print(f"Baseline v8.0-LEAN (C1 $2k): ret={base_c1_2k['coupled']['return_pct']:+.2f}% SR={base_c1_2k['coupled']['sharpe']:.3f} DD={base_c1_2k['coupled']['close_max_dd_pct']:.2f}% UW={base_c1_2k['coupled']['max_uw_days']}d G5={base_c1_2k['coupled']['g5_prob_dd25_pct']:.2f}% | C2: ret={base_c2_2k['coupled']['return_pct']:+.2f}% SR={base_c2_2k['coupled']['sharpe']:.3f} DD={base_c2_2k['coupled']['close_max_dd_pct']:.2f}% UW={base_c2_2k['coupled']['max_uw_days']}d")
    _p("K13-A W1 (WITH_SL 2.5ATR)", k13a_sl_c1_2k, k13a_sl_c2_2k, k13a_sl_c1_700)
    _p("K13-A W1 (NO_SL)", k13a_nosl_c1_2k, k13a_nosl_c2_2k)
    _p("BH30 (50/50 BTC/PAXG)", bh_btc_paxg_c1_2k, bh_btc_paxg_c2_2k, bh_btc_paxg_c1_700)
    for k, v in k13f_results.items():
        _p(f"K13-F {k}", v["c1_2k"], v["c2_2k"], v.get("c1_700"))
        wp = v["c1_2k"]["weight_profile"]
        print(
            f"      weights({k}): BTC days={wp['by_symbol']['BTCUSDT']['pct_days_held']}% "
            f"(active mean={wp['by_symbol']['BTCUSDT']['mean_active_weight_pct']}%, uncond={wp['by_symbol']['BTCUSDT']['mean_uncond_weight_pct']}%) | "
            f"PAXG days={wp['by_symbol']['PAXGUSDT']['pct_days_held']}% "
            f"(active mean={wp['by_symbol']['PAXGUSDT']['mean_active_weight_pct']}%, uncond={wp['by_symbol']['PAXGUSDT']['mean_uncond_weight_pct']}%) | "
            f"Cash-only={wp['pct_days_cash_only']}% | rebal_orders={v['c1_2k']['standalone_spot']['rebalance_orders']} "
            f"gross0bp={v['gross_0bp_2k']['standalone_spot']['return_pct']:+.2f}% | D1={v['drought1_so_ret_pct']:+.2f}% D2={v['drought2_so_ret_pct']:+.2f}%"
        )

    out = {
        "dates_count": len(dates_c1),
        "date_range": f"{dates_c1[0]}..{dates_c1[-1]}",
        "gold_data_audit": gold_audit,
        "baseline_v80": {
            "c1_2k": strip_series(base_c1_2k),
            "c1_700": strip_series(base_c1_700),
            "c2_2k": strip_series(base_c2_2k),
        },
        "k13a_champion": {
            "with_sl_c1_2k": strip_series(k13a_sl_c1_2k),
            "with_sl_c1_700": strip_series(k13a_sl_c1_700),
            "with_sl_c2_2k": strip_series(k13a_sl_c2_2k),
            "no_sl_c1_2k": strip_series(k13a_nosl_c1_2k),
            "no_sl_c2_2k": strip_series(k13a_nosl_c2_2k),
        },
        "benchmarks": {
            "bh30_btc_paxg_c1_2k": strip_series(bh_btc_paxg_c1_2k),
            "bh30_btc_paxg_c1_700": strip_series(bh_btc_paxg_c1_700),
            "bh30_btc_paxg_c2_2k": strip_series(bh_btc_paxg_c2_2k),
            "bh30_btc_c1_2k": strip_series(bh_btc_30_c1_2k),
            "bh30_paxg_c1_2k": strip_series(bh_paxg_30_c1_2k),
        },
        "k13f_variants": k13f_results,
        "drought_refs": drought_refs,
    }
    shared = {
        "dates_c1": dates_c1,
        "base_trades_c1": base_trades_c1,
        "daily_ret_c2": daily_ret_c2,
        "base_daily_ret": base_daily_ret,
        "gold_bars": gold_bars,
        "gold_by_d": gold_by_d,
    }
    return out, shared


def run_block2_k13g(kit_dir: str, shared: dict, boot_iters: int = 10_000) -> dict:
    print("\n" + "=" * 88)
    print("BLOCK 2: K13-G (PIT-40 CROSS-SECTIONAL LOW-VOLATILITY ANOMALY, LONG-ONLY — ERA 2)")
    print("=" * 88)

    dates_c1 = shared["dates_c1"]
    base_trades_c1 = shared["base_trades_c1"]
    daily_ret_c2 = shared["daily_ret_c2"]
    base_daily_ret = shared["base_daily_ret"]

    pit40_by_month = load_pit40_schedule(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/pit40_monthly_schedule_48m.csv")
    specs, delist_ms = load_specs_and_delistings(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/bybit_instrument_specs_pit48m.csv")
    bars_by_sym, by_sym_date = load_ohlcv_1d_era2_with_warmup(
        f"{kit_dir}/02_Market_Regime_And_Universe_Panels/ohlcv_1d_pit_symbols_48m.csv.gz",
        symbols_filter=None,
    )

    # Layer 1: Quintile study at 14d and 30d rebalancing (0 bps, strictly causal PIT-40 incl. delistings)
    study_14d = run_pit40_low_vol_quintile_study(
        dates_utc=dates_c1, pit40_by_month=pit40_by_month,
        daily_bars_by_sym=bars_by_sym, daily_by_sym_date=by_sym_date,
        delisting_ms_by_sym=delist_ms, rebalance_days=14, vol_window_days=30,
    )
    study_30d = run_pit40_low_vol_quintile_study(
        dates_utc=dates_c1, pit40_by_month=pit40_by_month,
        daily_bars_by_sym=bars_by_sym, daily_by_sym_date=by_sym_date,
        delisting_ms_by_sym=delist_ms, rebalance_days=30, vol_window_days=30,
    )

    # Reference 100% Buy-&-Hold BTC & PAXG over exact Era 2 (0 bps) for Lie Detector #2
    def summarize_100pct_bh(sym_by_d: Dict[str, OhlcvBar]) -> dict:
        rets: List[float] = []
        for idx_d, d in enumerate(dates_c1):
            b = sym_by_d[d]
            if idx_d == 0:
                rets.append(b.close / b.open - 1.0)
            else:
                pb = sym_by_d[dates_c1[idx_d - 1]]
                rets.append(b.close / pb.close - 1.0)
        eq = 1.0
        for r in rets:
            eq *= (1.0 + r)
        dd, uw = equity_drawdown_stats(rets)
        psr = psr_dsr_stats(rets, trial_k=12)
        yrs = len(rets) / 365.25
        sd = math.sqrt(sum((r - sum(rets) / len(rets)) ** 2 for r in rets) / max(1, len(rets) - 1)) * math.sqrt(365.0) * 100.0
        return {
            "cum_ret_pct": round((eq - 1.0) * 100.0, 2),
            "ann_ret_pct": round(((eq ** (1.0 / yrs)) - 1.0) * 100.0, 2),
            "ann_vol_pct": round(sd, 2),
            "sharpe": round(psr["sharpe"], 3),
            "max_dd_pct": round(dd, 2),
            "max_uw_days": uw,
        }

    bh_100_refs = {
        "BTCUSDT_100pct": summarize_100pct_bh(by_sym_date["BTCUSDT"]),
        "ETHUSDT_100pct": summarize_100pct_bh(by_sym_date["ETHUSDT"]),
        "PAXGUSDT_100pct": summarize_100pct_bh(shared["gold_by_d"]["PAXGUSDT"]),
    }

    for label, st in (("14d Rebal", study_14d), ("30d Rebal", study_30d)):
        print(f"\n  --- Layer 1 Quintiles ({label}, 0 bps, eligible min/med/max={st['eligible_coins_min_med_max']}) ---")
        for q in ("Q1", "Q2", "Q3", "Q4", "Q5", "EW_ALL"):
            m = st["quintiles"][q]
            print(
                f"    {q:6s}: cum={m['cum_ret_pct']:+7.2f}% ann={m['ann_ret_pct']:+7.2f}% vol={m['ann_vol_pct']:5.1f}% "
                f"SR={m['sharpe']:+6.3f} DD={m['max_dd_pct']:5.2f}% UW={m['max_uw_days']:3d}d exTop3={m['ex_top3_periods_comp_pct']:+7.2f}%"
            )
        sp = st["q1_minus_q5_spread"]
        cc = st["clone_check"]
        print(
            f"    Q1-Q5 : cum={sp['cum_ret_pct']:+7.2f}% SR={sp['sharpe']:+6.3f} DD={sp['max_dd_pct']:5.2f}% | "
            f"Q1 log share={sp['q1_log_contribution_pct']}% vs Q5-decay share={sp['q5_decay_log_contribution_pct']}%"
        )
        print(
            f"    Clone-Check {{BTC,ETH,TRX,BNB,PAXG}}: {cc['q1_clone_pct']}% ({cc['q1_clone_coin_days']}/{cc['q1_total_coin_days']} coin-days) | "
            f"Top-6 Q1: {[(x['symbol'], x['pct_of_q1_days']) for x in cc['top12_q1_coins'][:6]]}"
        )
        print(f"    Delistings hit causally: {st['delistings_hit']}")

    print(
        f"  Benchmarks (100% BH, 0 bps): BTC={bh_100_refs['BTCUSDT_100pct']} | "
        f"PAXG={bh_100_refs['PAXGUSDT_100pct']}"
    )

    # Layer 2 & 3 diagnostic wrapper (Top-5 lowest 30d-vol, 30% pot = 6% each, 30d rebal, Pure vs EMA50 gate)
    # Run cleanly for full diagnostic transparency even if Layer 1 already flags DEAD_SIGNAL
    all_era2_syms = sorted(bars_by_sym.keys())
    step_map = {s: (specs[s].qty_step if s in specs else 0.0001) for s in all_era2_syms}
    # For Spot proxy use small realistic spot steps (min $5 notional)
    spot_step_map = {s: min(step_map[s], 0.0001) if s in ("BTCUSDT", "ETHUSDT") else 0.001 for s in all_era2_syms}
    spot_step_map["BTCUSDT"] = 0.00001
    spot_step_map["ETHUSDT"] = 0.0001
    spot_min_not = {s: 5.0 for s in all_era2_syms}

    layer23 = {}
    for variant, use_gate in (("top5_pure_30d", False), ("top5_ema50_gate_30d", True)):
        targets = build_k13g_top5_spot_targets(
            dates_utc=dates_c1, pit40_by_month=pit40_by_month,
            daily_bars_by_sym=bars_by_sym, delisting_ms_by_sym=delist_ms,
            pot_weight=0.30, top_k=5, rebalance_days=30, vol_window_days=30,
            use_ema50_gate=use_gate,
        )
        r_c1_2k = simulate_spot_rebalance_coupled(
            dates_utc=dates_c1, symbols=all_era2_syms, daily_by_sym_date=by_sym_date,
            target_weights_by_date=targets, base_trades=base_trades_c1,
            preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0, boot_iters=boot_iters,
            delisting_ms_by_sym=delist_ms, qty_step_by_sym=spot_step_map, min_notional_by_sym=spot_min_not,
        )
        r_c1_2k["correlations"] = compute_dd_day_corr(base_daily_ret, r_c1_2k["daily_so_ret_dec"], 5.0)
        r_c1_700 = simulate_spot_rebalance_coupled(
            dates_utc=dates_c1, symbols=all_era2_syms, daily_by_sym_date=by_sym_date,
            target_weights_by_date=targets, base_trades=base_trades_c1,
            preset_id="C1_VIP0_BASE", initial_equity_usd=700.0, boot_iters=boot_iters,
            delisting_ms_by_sym=delist_ms, qty_step_by_sym=spot_step_map, min_notional_by_sym=spot_min_not,
        )
        r_c2_2k = simulate_spot_rebalance_coupled(
            dates_utc=dates_c1, symbols=all_era2_syms, daily_by_sym_date=by_sym_date,
            target_weights_by_date=targets, base_trades=None, base_daily_ret_by_date=daily_ret_c2,
            base_margin_trades=base_trades_c1, preset_id="C2_POST_CASCADE", initial_equity_usd=2000.0, boot_iters=boot_iters,
            delisting_ms_by_sym=delist_ms, qty_step_by_sym=spot_step_map, min_notional_by_sym=spot_min_not,
        )
        # Keep only compact summary of weight_profile (not 92 symbols)
        for rr in (r_c1_2k, r_c1_700, r_c2_2k):
            rr["weight_profile"] = {
                "pct_days_any_in": rr["weight_profile"]["pct_days_any_in"],
                "pct_days_cash_only": rr["weight_profile"]["pct_days_cash_only"],
                "mean_usdt_weight_pct": rr["weight_profile"]["mean_usdt_weight_pct"],
            }
        layer23[variant] = {
            "c1_2k": strip_series(r_c1_2k),
            "c1_700": strip_series(r_c1_700),
            "c2_2k": strip_series(r_c2_2k),
        }
        so = r_c1_2k["standalone_spot"]
        cp1 = r_c1_2k["coupled"]
        cp2 = r_c2_2k["coupled"]
        print(
            f"  Wrapper {variant:20s} | SO: ret={so['return_pct']:+6.2f}% netR={so['net_port_r']:+6.2f} SR={so['sharpe']:+5.3f} DD={so['max_dd_pct']:5.2f}% | "
            f"C1: ret={cp1['return_pct']:+6.2f}% SR={cp1['sharpe']:5.3f} DD={cp1['close_max_dd_pct']:5.2f}% UW={cp1['max_uw_days']:3d}d G5={cp1['g5_prob_dd25_pct']:4.2f}% | "
            f"C2: SR={cp2['sharpe']:5.3f} DD={cp2['close_max_dd_pct']:5.2f}% | corrDD5={r_c1_2k['correlations']['corr_dd5']} minFree700={r_c1_700['uta_margin']['min_free_usdt_usd']}"
        )

    return {
        "layer1_14d": strip_series(study_14d),
        "layer1_30d": strip_series(study_30d),
        "benchmarks_100pct_bh_0bp": bh_100_refs,
        "layer23_wrappers": layer23,
    }


def run_block3_k13h(kit_dir: str) -> dict:
    print("\n" + "=" * 88)
    print("BLOCK 3: K13-H (MONDAY ASIA OPEN INTRADAY TREND on 15m BTC & ETH — ERA 2)")
    print("=" * 88)

    _, base_intervals_c1 = load_base_era2_trades(f"{kit_dir}/01_V80_LEAN_Baseline_Performance/v80_lean_trades_48m_c1.csv")
    e1_intervals_c1 = [iv for iv in base_intervals_c1 if iv.sleeve == "E1_PURE"]

    db_path = f"{kit_dir}/03_Raw_Market_Databases_SQLite/bybit_micro_pit48m_15m.sqlite"
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    # Strict Era 2 bounds: 2024-11-30 22:00 UTC (2h warmup before 2024-12-01 00:00) through 2026-12-01 02:00 UTC (for +24h exit on 2026-11-30)
    min_ot = date_str_to_ms(ERA2_START_DATE) - 2 * ONE_H_MS
    max_ot = date_str_to_ms(ERA2_END_DATE) + 26 * ONE_H_MS

    bars_15m: Dict[str, List[Bar15m]] = {}
    for sym in ("BTCUSDT", "ETHUSDT"):
        rows = conn.execute(
            "SELECT open_time, open, high, low, close FROM micro_klines_15m "
            "WHERE symbol = ? AND open_time >= ? AND open_time <= ? ORDER BY open_time",
            (sym, min_ot, max_ot),
        ).fetchall()
        bars_15m[sym] = [Bar15m(int(r[0]), int(r[0]) + FIFTEEN_M_MS, float(r[1]), float(r[2]), float(r[3]), float(r[4])) for r in rows]
    conn.close()

    horizons = (4, 8, 12, 24)
    wd_names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    out: Dict[str, dict] = {}

    for win_h, win_label in ((1, "win1h_00_01_utc"), (2, "win2h_23_01_utc")):
        events_by_sym = {
            sym: evaluate_asia_open_events_causal(
                symbol=sym,
                bars_15m=bars_15m[sym],
                start_date_utc=ERA2_START_DATE,
                end_date_utc=ERA2_END_DATE,
                window_hours=win_h,
                horizons_h=horizons,
            )
            for sym in ("BTCUSDT", "ETHUSDT")
        }
        all_events = events_by_sym["BTCUSDT"] + events_by_sym["ETHUSDT"]
        mon_events = [e for e in all_events if e.weekday_utc == 0]
        tuesat_events = [e for e in all_events if 1 <= e.weekday_utc <= 5]

        # Build horizon summaries for Mon vs Tue-Sat Placebo, by direction & symbol
        horizon_summary = {}
        for h in horizons:
            def _extract(ev_list, side_filter=None, sym_filter=None):
                return [
                    e.horizon_rets_pct[h]
                    for e in ev_list
                    if e.horizon_rets_pct.get(h) is not None
                    and (side_filter is None or e.side == side_filter)
                    and (sym_filter is None or e.symbol == sym_filter)
                ]

            mon_all = _extract(mon_events)
            tuesat_all = _extract(tuesat_events)
            mon_long = _extract(mon_events, side_filter="LONG")
            tuesat_long = _extract(tuesat_events, side_filter="LONG")
            mon_short = _extract(mon_events, side_filter="SHORT")
            tuesat_short = _extract(tuesat_events, side_filter="SHORT")
            mon_btc = _extract(mon_events, sym_filter="BTCUSDT")
            mon_eth = _extract(mon_events, sym_filter="ETHUSDT")

            # Equal-weight Monday portfolio return per Monday date (avg of BTC & ETH on that Monday)
            mon_by_date: Dict[str, List[float]] = collections.defaultdict(list)
            for e in mon_events:
                r = e.horizon_rets_pct.get(h)
                if r is not None:
                    mon_by_date[e.date_utc].append(r)
            mon_ew_port = [sum(v) / len(v) for _, v in sorted(mon_by_date.items())]

            # Per-weekday breakdown (0 bps)
            by_wd = {}
            for wd_idx, wd_name in enumerate(wd_names):
                vals = _extract([e for e in all_events if e.weekday_utc == wd_idx])
                by_wd[wd_name] = summarize_intraday_returns(vals, rt_cost_bps=0.0, events_per_year_override=len(vals) / 2.0)

            horizon_summary[f"+{h}h"] = {
                "monday_combined_0bp": summarize_intraday_returns(mon_all, 0.0, len(mon_all) / 2.0),
                "tuesat_placebo_0bp": summarize_intraday_returns(tuesat_all, 0.0, len(tuesat_all) / 2.0),
                "welch_t_mon_vs_tuesat": welch_t_stat(mon_all, tuesat_all),
                "monday_long_only_0bp": summarize_intraday_returns(mon_long, 0.0, len(mon_long) / 2.0),
                "tuesat_long_only_0bp": summarize_intraday_returns(tuesat_long, 0.0, len(tuesat_long) / 2.0),
                "welch_t_long_mon_vs_tuesat": welch_t_stat(mon_long, tuesat_long),
                "monday_short_only_0bp": summarize_intraday_returns(mon_short, 0.0, len(mon_short) / 2.0),
                "tuesat_short_only_0bp": summarize_intraday_returns(tuesat_short, 0.0, len(tuesat_short) / 2.0),
                "monday_btc_0bp": summarize_intraday_returns(mon_btc, 0.0, len(mon_btc) / 2.0),
                "monday_eth_0bp": summarize_intraday_returns(mon_eth, 0.0, len(mon_eth) / 2.0),
                "monday_ew_port_0bp": summarize_intraday_returns(mon_ew_port, 0.0, len(mon_ew_port) / 2.0),
                "friction_waterfall_monday_all": {
                    "gross_0bp": summarize_intraday_returns(mon_all, 0.0, len(mon_all) / 2.0),
                    "hl_6bp": summarize_intraday_returns(mon_all, 6.0, len(mon_all) / 2.0),
                    "bybit_12_5bp": summarize_intraday_returns(mon_all, 12.5, len(mon_all) / 2.0),
                    "bybit_15bp": summarize_intraday_returns(mon_all, 15.0, len(mon_all) / 2.0),
                },
                "friction_waterfall_monday_long": {
                    "gross_0bp": summarize_intraday_returns(mon_long, 0.0, len(mon_long) / 2.0),
                    "hl_6bp": summarize_intraday_returns(mon_long, 6.0, len(mon_long) / 2.0),
                    "bybit_12_5bp": summarize_intraday_returns(mon_long, 12.5, len(mon_long) / 2.0),
                    "bybit_15bp": summarize_intraday_returns(mon_long, 15.0, len(mon_long) / 2.0),
                },
                "by_weekday_0bp": by_wd,
            }

        # Operational checks (+8h and +12h and +24h)
        ops = {
            f"+{h}h": evaluate_k13h_operational_checks(
                monday_events=mon_events,
                horizon_h=h,
                base_trade_intervals=base_intervals_c1,
                e1_trade_intervals=e1_intervals_c1,
            )
            for h in horizons
        }

        out[win_label] = {
            "window_hours": win_h,
            "n_total_events": len(all_events),
            "n_monday_events": len(mon_events),
            "n_tuesat_events": len(tuesat_events),
            "horizons": horizon_summary,
            "operational": ops,
        }

        print(f"\n  --- {win_label} (Monday n={len(mon_events)} vs Tue-Sat Placebo n={len(tuesat_events)}) ---")
        for h in horizons:
            hs = horizon_summary[f"+{h}h"]
            m = hs["monday_combined_0bp"]
            p = hs["tuesat_placebo_0bp"]
            ml = hs["monday_long_only_0bp"]
            ms = hs["monday_short_only_0bp"]
            wf = hs["friction_waterfall_monday_all"]
            print(
                f"    +{h:2d}h | Mon ALL 0bp: mean={m['mean_pct']:+.4f}% med={m['median_pct']:+.4f}% PF={m['pf']:.3f} exT3={m['ex_top3_mean_pct']:+.4f}% SR={m['ann_sharpe']:+.2f} | "
                f"Tue-Sat 0bp: mean={p['mean_pct']:+.4f}% PF={p['pf']:.3f} | Welch-t={hs['welch_t_mon_vs_tuesat']:+.2f}"
            )
            print(
                f"         | Mon LONG={ml['mean_pct']:+.4f}% (n={ml['n']}, PF={ml['pf']:.3f}) SHORT={ms['mean_pct']:+.4f}% (n={ms['n']}, PF={ms['pf']:.3f}) | "
                f"HL6bp={wf['hl_6bp']['mean_pct']:+.4f}% (PF={wf['hl_6bp']['pf']:.3f}) | "
                f"Bybit12.5={wf['bybit_12_5bp']['mean_pct']:+.4f}% | Bybit15={wf['bybit_15bp']['mean_pct']:+.4f}%"
            )
        op8 = ops["+8h"]
        op24 = ops["+24h"]
        print(
            f"    Ops ($700): BTC 0.001 lot-drops @15%($105)={op8['lot_drops_700']['btc_001_at_15pct_fixed_notional_105usd']['drop_pct']}% | "
            f"@4%SL($87.5)={op8['lot_drops_700']['btc_001_at_05pct_risk_4pct_sl_87_5usd']['drop_pct']}% | "
            f"INV03 vs E1 (+8h / +24h)={op8['inv03_overlap_vs_e1_pure']['any_overlap_pct']}% / {op24['inv03_overlap_vs_e1_pure']['any_overlap_pct']}% | "
            f"vs ALL v8.0 (+8h / +24h)={op8['inv03_overlap_vs_all_v80']['any_overlap_pct']}% / {op24['inv03_overlap_vs_all_v80']['any_overlap_pct']}%"
        )

    return out


def main() -> None:
    parser = argparse.ArgumentParser(description="Run Wave-3B Gate-0 Precheck (K13-F, K13-G, K13-H vs K13-A — Era 2 ONLY)")
    parser.add_argument("--kit-dir", required=True, help="Path to Apex_v80_Sleeve_Research_Kit directory")
    parser.add_argument("--out-json", required=True, help="Output JSON path")
    parser.add_argument("--boot-iters", type=int, default=10_000, help="Block bootstrap iterations (default 10000)")
    args = parser.parse_args()

    block1, shared = run_block1_k13f(args.kit_dir, boot_iters=args.boot_iters)
    block2 = run_block2_k13g(args.kit_dir, shared, boot_iters=args.boot_iters)
    block3 = run_block3_k13h(args.kit_dir)

    result = {
        "policy": "STRICT_ERA2_ONLY_2024_12_01_TO_2026_11_30__TRIAL_REGISTER_LOCKED_K12",
        "block1_k13f": block1,
        "block2_k13g": block2,
        "block3_k13h": block3,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out_json)), exist_ok=True)
    with open(args.out_json, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)
    print(f"\nSaved full Wave-3B Gate-0 JSON results to {args.out_json}")


if __name__ == "__main__":
    main()
