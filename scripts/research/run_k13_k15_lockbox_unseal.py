#!/usr/bin/env python3
"""
Apex v8.0-LEAN — One-Time Blind 6-Year Lockbox Unseal Runner (K=13, K=14, K=15)
===============================================================================
Breaks the seal on Era 1 OOS (2022-12-01..2024-11-30) and Era 0 (2021-01-01..2022-11-30,
productive `med180` reference) EXACTLY ONCE for the three pre-frozen 1x Spot finalists
in the same 30% free-cash pot:
  - K = 13 (`K13_F`): BTC/PAXG/USDT Dual Momentum (4W/8W/12W > 0%), Wed 00:00 UTC, 20% 12W Vol-Cap
  - K = 14 (`K13_A`): 15% BTC + 15% ETH 1D Donchian 40/20 + 2.5*ATR_1D(20) Catastrophe SL
  - K = 15 (`K13_COMBO`): 50/50 Dual-Spot Overlay (15% K13-F + 15% K13-A, 0 new parameters)

Benchmarks (mandatory 4-way comparison):
  1. `NONE`          : v8.0-LEAN pure
  2. `BH30_BTC_ETH`  : 15% BTC + 15% ETH static Buy-&-Hold
  3. `BH30_BTC_PAXG` : 15% BTC + 15% PAXG static Buy-&-Hold
  4. `BH30_PAXG`     : 30% PAXG static Buy-&-Hold (anti-gold-beta lie detector)

Outputs a complete structured JSON report for the decision markdown report, AGENTS.md §4,
and docs/research/trial_register.json (K=12 -> K=15).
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
import time
from typing import Dict, List, Optional, Sequence, Tuple

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from k13_k15_lockbox_lib import (
    evaluate_promotion_gates,
    simulate_k13_spot_portfolio,
    window_dd_and_sharpe,
    window_return_pct,
)
from sleeve_evaluation_template import pearson_corr
from wave1_signals import DAY_MS, OhlcvBar
from wave2_signals import BasePerpEvent
from wave3_gate0_lib import compute_dd_day_corr, date_str_to_ms

ERA0_START = "2021-01-01"
ERA0_END = "2022-11-30"
ERA1_START = "2022-12-01"
ERA1_END = "2024-11-30"
ERA2_START = "2024-12-01"
ERA2_END = "2026-11-30"
FULL48M_START = "2022-12-01"
FULL48M_END = "2026-12-01"

ALL_STRATEGIES = (
    "NONE",
    "BH30_BTC_ETH",
    "BH30_BTC_PAXG",
    "BH30_PAXG",
    "K13_F",
    "K13_A",
    "K13_COMBO",
)


def load_daily_returns_csv(path: str, d_start: str, d_end: str) -> Tuple[List[str], Dict[str, float]]:
    dates: List[str] = []
    ret_map: Dict[str, float] = {}
    with open(path, "r", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            d = r["date_utc"]
            if d_start <= d <= d_end:
                dates.append(d)
                ret_map[d] = float(r["daily_return_pct"]) / 100.0
    return dates, ret_map


def load_trades_csv(path: str, d_start: str, d_end: str) -> List[BasePerpEvent]:
    start_ms = date_str_to_ms(d_start)
    end_ms = date_str_to_ms(d_end) + DAY_MS
    out: List[BasePerpEvent] = []
    with open(path, "r", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            oms = int(r["opened_at_ms"])
            cms = int(r["closed_at_ms"])
            if oms < start_ms or oms >= end_ms:
                continue
            out.append(
                BasePerpEvent(
                    trade_id=r["trade_id"],
                    sleeve=r["sleeve"],
                    symbol=r["symbol"],
                    side=r["side"],
                    opened_at_ms=oms,
                    closed_at_ms=cms,
                    sl_dist_pct=float(r["sl_dist_pct"]),
                    leverage=float(r["leverage"]),
                    port_r=float(r["portfolio_r"]),
                    raw_realised_pnl_usd=float(r["realised_pnl_usd"]),
                )
            )
    return out


def load_ohlcv_1d_gz(
    path: str,
    symbols: Sequence[str],
    min_date: str,
    max_date: str,
) -> Tuple[Dict[str, List[OhlcvBar]], Dict[str, Dict[str, OhlcvBar]]]:
    sym_set = set(symbols)
    bars_by_sym: Dict[str, List[OhlcvBar]] = collections.defaultdict(list)
    by_sym_date: Dict[str, Dict[str, OhlcvBar]] = collections.defaultdict(dict)
    with gzip.open(path, "rt", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            sym = r["symbol"]
            if sym not in sym_set:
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


def load_era0_sqlite_1d(
    db_path: str,
    symbols: Sequence[str],
    min_date: str = "2020-01-01",
    max_date: str = ERA0_END,
) -> Tuple[Dict[str, List[OhlcvBar]], Dict[str, Dict[str, OhlcvBar]]]:
    min_ms = date_str_to_ms(min_date)
    max_ms = date_str_to_ms(max_date)
    conn = sqlite3.connect(db_path)
    bars_by_sym: Dict[str, List[OhlcvBar]] = {}
    by_sym_date: Dict[str, Dict[str, OhlcvBar]] = {}
    try:
        for sym in symbols:
            rows = conn.execute(
                """
                SELECT open_time, open, high, low, close, turnover
                FROM pit_klines
                WHERE symbol = ? AND interval = '1D' AND open_time >= ? AND open_time <= ?
                ORDER BY open_time ASC
                """,
                (sym, min_ms, max_ms),
            ).fetchall()
            lst: List[OhlcvBar] = []
            dmap: Dict[str, OhlcvBar] = {}
            for ot, op, hi, lo, cl, turn in rows:
                ot_i = int(ot)
                b = OhlcvBar(ot_i, ot_i + DAY_MS, float(op), float(hi), float(lo), float(cl), float(turn))
                d = datetime.datetime.fromtimestamp(ot_i / 1000.0, tz=datetime.timezone.utc).strftime("%Y-%m-%d")
                lst.append(b)
                dmap[d] = b
            bars_by_sym[sym] = lst
            by_sym_date[sym] = dmap
    finally:
        conn.close()
    return bars_by_sym, by_sym_date


def strip_heavy(res: dict) -> dict:
    return {
        k: v
        for k, v in res.items()
        if k not in ("daily_ret_dec", "daily_so_ret_dec", "daily_eq_curve", "daily_so_eq_curve", "episodes")
    }


def compute_asset_bh_ret_pct(by_sym_date: Dict[str, Dict[str, OhlcvBar]], sym: str, d_start: str, d_end: str) -> float:
    b0 = by_sym_date[sym][d_start]
    b1 = by_sym_date[sym][d_end]
    return round((b1.close / b0.open - 1.0) * 100.0, 2)


def run_block_matrix(
    *,
    block_name: str,
    dates: Sequence[str],
    all_bars: Dict[str, List[OhlcvBar]],
    all_by_d: Dict[str, Dict[str, OhlcvBar]],
    base_trades_c1_2k: Sequence[BasePerpEvent],
    base_trades_c1_700: Sequence[BasePerpEvent],
    base_daily_ret_c2: Optional[Dict[str, float]] = None,
    base_trades_c2_2k: Optional[Sequence[BasePerpEvent]] = None,
    base_trades_c2_700: Optional[Sequence[BasePerpEvent]] = None,
    boot_iters: int = 10_000,
    drought_windows: Optional[Dict[str, Tuple[str, str]]] = None,
) -> Tuple[Dict[str, dict], Dict[str, dict]]:
    """
    Runs all 7 strategies (NONE, 3 BH30 benchmarks, K13-F, K13-A, K13-COMBO) across:
      - C1 $2k, C1 $700, C2 $2k, C2 $700, plus 0 bps Gross $2k (for exact fee-drag pp).
    Returns `(stripped_results, raw_c1_2k_map)` where `raw_c1_2k_map` retains daily return series.
    """
    print(f"\n{'=' * 92}\nBLOCK: {block_name} ({dates[0]} .. {dates[-1]}, {len(dates)} days)\n{'=' * 92}")
    out: Dict[str, dict] = {}
    raw_c1_2k: Dict[str, dict] = {}
    raw_c1_700: Dict[str, dict] = {}
    raw_c2_2k: Dict[str, dict] = {}
    raw_c2_700: Dict[str, dict] = {}

    # Run NONE baseline first so we have `base_daily_ret` for corr_all & corr_dd5
    for strat in ALL_STRATEGIES:
        r_gross = simulate_k13_spot_portfolio(
            strategy=strat,
            dates_utc=dates,
            daily_bars_by_sym=all_bars,
            daily_by_sym_date=all_by_d,
            base_trades=base_trades_c1_2k,
            preset_id="C1_VIP0_BASE",
            rt_cost_bps_override=0.0,
            initial_equity_usd=2000.0,
            boot_iters=1000,
        )
        r_c1_2k = simulate_k13_spot_portfolio(
            strategy=strat,
            dates_utc=dates,
            daily_bars_by_sym=all_bars,
            daily_by_sym_date=all_by_d,
            base_trades=base_trades_c1_2k,
            preset_id="C1_VIP0_BASE",
            initial_equity_usd=2000.0,
            boot_iters=boot_iters,
        )
        r_c1_700 = simulate_k13_spot_portfolio(
            strategy=strat,
            dates_utc=dates,
            daily_bars_by_sym=all_bars,
            daily_by_sym_date=all_by_d,
            base_trades=base_trades_c1_700,
            preset_id="C1_VIP0_BASE",
            initial_equity_usd=700.0,
            boot_iters=boot_iters,
        )
        if base_trades_c2_2k is not None:
            r_c2_2k = simulate_k13_spot_portfolio(
                strategy=strat,
                dates_utc=dates,
                daily_bars_by_sym=all_bars,
                daily_by_sym_date=all_by_d,
                base_trades=base_trades_c2_2k,
                preset_id="C2_POST_CASCADE",
                initial_equity_usd=2000.0,
                boot_iters=boot_iters,
            )
            r_c2_700 = simulate_k13_spot_portfolio(
                strategy=strat,
                dates_utc=dates,
                daily_bars_by_sym=all_bars,
                daily_by_sym_date=all_by_d,
                base_trades=base_trades_c2_700 if base_trades_c2_700 is not None else base_trades_c2_2k,
                preset_id="C2_POST_CASCADE",
                initial_equity_usd=700.0,
                boot_iters=boot_iters,
            )
        else:
            r_c2_2k = simulate_k13_spot_portfolio(
                strategy=strat,
                dates_utc=dates,
                daily_bars_by_sym=all_bars,
                daily_by_sym_date=all_by_d,
                base_trades=None,
                base_daily_ret_by_date=base_daily_ret_c2,
                base_margin_trades=base_trades_c1_2k,
                preset_id="C2_POST_CASCADE",
                initial_equity_usd=2000.0,
                boot_iters=boot_iters,
            )
            r_c2_700 = simulate_k13_spot_portfolio(
                strategy=strat,
                dates_utc=dates,
                daily_bars_by_sym=all_bars,
                daily_by_sym_date=all_by_d,
                base_trades=None,
                base_daily_ret_by_date=base_daily_ret_c2,
                base_margin_trades=base_trades_c1_700,
                preset_id="C2_POST_CASCADE",
                initial_equity_usd=700.0,
                boot_iters=boot_iters,
            )

        raw_c1_2k[strat] = r_c1_2k
        raw_c1_700[strat] = r_c1_700
        raw_c2_2k[strat] = r_c2_2k
        raw_c2_700[strat] = r_c2_700

        base_daily = raw_c1_2k["NONE"]["daily_ret_dec"]
        corrs = (
            compute_dd_day_corr(base_daily, r_c1_2k["daily_so_ret_dec"], 5.0)
            if strat != "NONE"
            else {"corr_all": None, "corr_dd5": None, "dd5_days": 0}
        )
        r_c1_2k["correlations"] = corrs

        fee_drag_so_pp = round(r_gross["standalone_spot"]["return_pct"] - r_c1_2k["standalone_spot"]["return_pct"], 2)
        fee_drag_cp_pp = round(r_gross["coupled"]["return_pct"] - r_c1_2k["coupled"]["return_pct"], 2)

        win_stats: Dict[str, dict] = {}
        if drought_windows:
            for w_name, (ws, we) in drought_windows.items():
                win_stats[w_name] = {
                    "standalone": window_dd_and_sharpe(dates, r_c1_2k["daily_so_ret_dec"], ws, we),
                    "coupled_c1_2k": window_dd_and_sharpe(dates, r_c1_2k["daily_ret_dec"], ws, we),
                    "coupled_c2_2k": window_dd_and_sharpe(dates, r_c2_2k["daily_ret_dec"], ws, we),
                }

        out[strat] = {
            "c1_2k": strip_heavy(r_c1_2k),
            "c1_700": strip_heavy(r_c1_700),
            "c2_2k": strip_heavy(r_c2_2k),
            "c2_700": strip_heavy(r_c2_700),
            "gross_0bp_so_ret_pct": r_gross["standalone_spot"]["return_pct"],
            "fee_drag_so_pp": fee_drag_so_pp,
            "fee_drag_coupled_pp": fee_drag_cp_pp,
            "correlations": corrs,
            "windows": win_stats,
        }

        cp1 = r_c1_2k["coupled"]
        so1 = r_c1_2k["standalone_spot"]
        cp2 = r_c2_2k["coupled"]
        u700 = r_c1_700["uta_margin"]
        print(
            f"  {strat:14s} | SO: ret={so1['return_pct']:+6.2f}% R={so1['net_port_r']:+6.2f} SR={so1['sharpe']:+5.3f} DD={so1['max_dd_pct']:5.2f}% | "
            f"C1$2k: ret={cp1['return_pct']:+6.2f}% SR={cp1['sharpe']:5.3f} DSR15={cp1['dsr_k15_pct']:5.1f}% DD={cp1['intraday_max_dd_pct']:5.2f}%({cp1['close_max_dd_pct']:5.2f}%) UW={cp1['max_uw_days']:3d}d G5={cp1['g5_prob_dd25_pct']:4.2f}% | "
            f"C2$2k: SR={cp2['sharpe']:5.3f} DD={cp2['intraday_max_dd_pct']:5.2f}% | "
            f"corrDD5={str(corrs['corr_dd5']):>7s} minFree700={u700['min_free_usdt_usd']} blks700={u700['rej_base_margin']+u700['spot_uta_blocks']+u700['spot_uta_caps']}"
        )

    # Inter-strategy correlation between K13_F and K13_A standalone daily returns
    k13f_vs_k13a_corr = round(
        pearson_corr(raw_c1_2k["K13_F"]["daily_so_ret_dec"], raw_c1_2k["K13_A"]["daily_so_ret_dec"]), 4
    )
    print(f"  [Diag] corr(K13_F_SO, K13_A_SO) = {k13f_vs_k13a_corr:+.4f}")

    return out, {
        "c1_2k": raw_c1_2k,
        "c1_700": raw_c1_700,
        "c2_2k": raw_c2_2k,
        "c2_700": raw_c2_700,
        "corr_k13f_k13a_so": k13f_vs_k13a_corr,
    }


def run_diagnostics(
    *,
    dates_48m: Sequence[str],
    bars_48m: Dict[str, List[OhlcvBar]],
    by_d_48m: Dict[str, Dict[str, OhlcvBar]],
    trades_48m_c1: Sequence[BasePerpEvent],
    daily_48m_c2: Dict[str, float],
    dates_era1: Sequence[str],
    trades_era1_c1: Sequence[BasePerpEvent],
    dates_era2: Sequence[str],
    trades_era2_c1: Sequence[BasePerpEvent],
    dates_era0: Sequence[str],
    bars_era0: Dict[str, List[OhlcvBar]],
    by_d_era0: Dict[str, Dict[str, OhlcvBar]],
    trades_era0_c1: Sequence[BasePerpEvent],
    boot_iters: int = 5_000,
) -> dict:
    print(f"\n{'=' * 92}\nDIAGNOSTICS (LIE-DETECTOR PLATEAU, ALLOCATION SCALE & LOG-VOL FOOTNOTE — NO CHERRY-PICKING)\n{'=' * 92}")

    def _quick(label: str, strat: str, **kwargs) -> dict:
        r48 = simulate_k13_spot_portfolio(
            strategy=strat, dates_utc=dates_48m, daily_bars_by_sym=bars_48m, daily_by_sym_date=by_d_48m,
            base_trades=trades_48m_c1, preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0, boot_iters=boot_iters, **kwargs
        )
        r48_c2 = simulate_k13_spot_portfolio(
            strategy=strat, dates_utc=dates_48m, daily_bars_by_sym=bars_48m, daily_by_sym_date=by_d_48m,
            base_trades=None, base_daily_ret_by_date=daily_48m_c2, base_margin_trades=trades_48m_c1,
            preset_id="C2_POST_CASCADE", initial_equity_usd=2000.0, boot_iters=boot_iters, **kwargs
        )
        r48_700 = simulate_k13_spot_portfolio(
            strategy=strat, dates_utc=dates_48m, daily_bars_by_sym=bars_48m, daily_by_sym_date=by_d_48m,
            base_trades=trades_48m_c1, preset_id="C1_VIP0_BASE", initial_equity_usd=700.0, boot_iters=boot_iters, **kwargs
        )
        re1 = simulate_k13_spot_portfolio(
            strategy=strat, dates_utc=dates_era1, daily_bars_by_sym=bars_48m, daily_by_sym_date=by_d_48m,
            base_trades=trades_era1_c1, preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0, boot_iters=2000, **kwargs
        )
        re2 = simulate_k13_spot_portfolio(
            strategy=strat, dates_utc=dates_era2, daily_bars_by_sym=bars_48m, daily_by_sym_date=by_d_48m,
            base_trades=trades_era2_c1, preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0, boot_iters=2000, **kwargs
        )
        re0 = simulate_k13_spot_portfolio(
            strategy=strat, dates_utc=dates_era0, daily_bars_by_sym=bars_era0, daily_by_sym_date=by_d_era0,
            base_trades=trades_era0_c1, preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0, boot_iters=2000, **kwargs
        )
        rec = {
            "label": label,
            "m48_c1_2k": {
                "so_ret_pct": r48["standalone_spot"]["return_pct"],
                "so_sr": r48["standalone_spot"]["sharpe"],
                "so_dd": r48["standalone_spot"]["max_dd_pct"],
                "cp_ret_pct": r48["coupled"]["return_pct"],
                "cp_sr": r48["coupled"]["sharpe"],
                "cp_dsr15": r48["coupled"]["dsr_k15_pct"],
                "cp_dd": r48["coupled"]["intraday_max_dd_pct"],
                "cp_close_dd": r48["coupled"]["close_max_dd_pct"],
                "cp_uw": r48["coupled"]["max_uw_days"],
                "cp_g5": r48["coupled"]["g5_prob_dd25_pct"],
            },
            "m48_c2_2k": {
                "cp_ret_pct": r48_c2["coupled"]["return_pct"],
                "cp_sr": r48_c2["coupled"]["sharpe"],
                "cp_dd": r48_c2["coupled"]["intraday_max_dd_pct"],
            },
            "m48_c1_700": {
                "cp_sr": r48_700["coupled"]["sharpe"],
                "min_free_usd": r48_700["uta_margin"]["min_free_usdt_usd"],
                "min_free_after_5slot": r48_700["uta_margin"]["min_free_after_5slot_reserve_usd"],
                "uta_blocks_caps": r48_700["uta_margin"]["rej_base_margin"] + r48_700["uta_margin"]["spot_uta_blocks"] + r48_700["uta_margin"]["spot_uta_caps"],
                "spot_lot_drops": r48_700["uta_margin"]["spot_lot_drops"],
            },
            "era1_c1_2k": {
                "so_ret_pct": re1["standalone_spot"]["return_pct"],
                "cp_sr": re1["coupled"]["sharpe"],
                "cp_dd": re1["coupled"]["intraday_max_dd_pct"],
            },
            "era2_c1_2k": {
                "so_ret_pct": re2["standalone_spot"]["return_pct"],
                "cp_sr": re2["coupled"]["sharpe"],
                "cp_dd": re2["coupled"]["intraday_max_dd_pct"],
            },
            "era0_c1_2k": {
                "so_ret_pct": re0["standalone_spot"]["return_pct"],
                "cp_sr": re0["coupled"]["sharpe"],
                "cp_dd": re0["coupled"]["intraday_max_dd_pct"],
            },
        }
        print(
            f"  {label:30s} | 48M SO={rec['m48_c1_2k']['so_ret_pct']:+6.2f}% | "
            f"48M C1: SR={rec['m48_c1_2k']['cp_sr']:5.3f} DSR15={rec['m48_c1_2k']['cp_dsr15']:5.1f}% DD={rec['m48_c1_2k']['cp_dd']:5.2f}% UW={rec['m48_c1_2k']['cp_uw']:3d}d G5={rec['m48_c1_2k']['cp_g5']:4.2f}% | "
            f"E1 SO={rec['era1_c1_2k']['so_ret_pct']:+6.2f}% E2 SO={rec['era2_c1_2k']['so_ret_pct']:+6.2f}% E0 SO={rec['era0_c1_2k']['so_ret_pct']:+6.2f}% | "
            f"$700 free5={rec['m48_c1_700']['min_free_after_5slot']} blks={rec['m48_c1_700']['uta_blocks_caps']}"
        )
        return rec

    k13f_plateau = [
        _quick("K13-F Wed 20% VC (FROZEN)", "K13_F", k13f_rebalance_weekday=2, k13f_vol_cap_ann=0.20, k13f_vol_return_mode="simple"),
        _quick("K13-F Wed 20% VC (LOG-RET)", "K13_F", k13f_rebalance_weekday=2, k13f_vol_cap_ann=0.20, k13f_vol_return_mode="log"),
        _quick("K13-F Mon 20% VC", "K13_F", k13f_rebalance_weekday=0, k13f_vol_cap_ann=0.20),
        _quick("K13-F Wed 30% VC", "K13_F", k13f_rebalance_weekday=2, k13f_vol_cap_ann=0.30),
        _quick("K13-F Wed Uncapped (30%)", "K13_F", k13f_rebalance_weekday=2, k13f_vol_cap_ann=None),
    ]
    k13a_plateau = [
        _quick("K13-A 30/15 SL 2.5x", "K13_A", k13a_entry_n=30, k13a_exit_m=15, k13a_use_catastrophe_sl=True, k13a_sl_atr_mult=2.5),
        _quick("K13-A 40/20 SL 2.5x (FROZEN)", "K13_A", k13a_entry_n=40, k13a_exit_m=20, k13a_use_catastrophe_sl=True, k13a_sl_atr_mult=2.5),
        _quick("K13-A 50/25 SL 2.5x", "K13_A", k13a_entry_n=50, k13a_exit_m=25, k13a_use_catastrophe_sl=True, k13a_sl_atr_mult=2.5),
        _quick("K13-A 60/30 SL 2.5x", "K13_A", k13a_entry_n=60, k13a_exit_m=30, k13a_use_catastrophe_sl=True, k13a_sl_atr_mult=2.5),
        _quick("K13-A 40/20 SL 2.0x", "K13_A", k13a_entry_n=40, k13a_exit_m=20, k13a_use_catastrophe_sl=True, k13a_sl_atr_mult=2.0),
        _quick("K13-A 40/20 SL 3.0x", "K13_A", k13a_entry_n=40, k13a_exit_m=20, k13a_use_catastrophe_sl=True, k13a_sl_atr_mult=3.0),
        _quick("K13-A 40/20 NO_SL", "K13_A", k13a_entry_n=40, k13a_exit_m=20, k13a_use_catastrophe_sl=False),
    ]
    alloc_scale = [
        _quick("K13-F 20% pot", "K13_F", pot_weight=0.20),
        _quick("K13-F 30% pot (FROZEN)", "K13_F", pot_weight=0.30),
        _quick("K13-F 40% pot", "K13_F", pot_weight=0.40),
        _quick("K13-A 20% pot", "K13_A", pot_weight=0.20),
        _quick("K13-A 30% pot (FROZEN)", "K13_A", pot_weight=0.30),
        _quick("K13-A 40% pot", "K13_A", pot_weight=0.40),
        _quick("K13-COMBO 20% pot (10+10)", "K13_COMBO", pot_weight=0.20),
        _quick("K13-COMBO 30% pot (FROZEN)", "K13_COMBO", pot_weight=0.30),
        _quick("K13-COMBO 40% pot (20+20)", "K13_COMBO", pot_weight=0.40),
    ]
    return {
        "k13f_plateau": k13f_plateau,
        "k13a_plateau": k13a_plateau,
        "allocation_scale": alloc_scale,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Run One-Time Blind 6-Year Lockbox Unseal for K=13, K=14, K=15")
    parser.add_argument("--kit-dir", required=True, help="Directory holding 01_*, 02_*, 03_* datasets")
    parser.add_argument("--out-json", required=True, help="Output complete JSON path")
    parser.add_argument("--boot-iters", type=int, default=10_000, help="Block bootstrap iterations for G5")
    args = parser.parse_args()

    t0 = time.time()
    kit = args.kit_dir

    # Load 48M + Era 1 + Era 2 market data (with > 12W causal warmup before 2022-12-01)
    btc_eth_48m_bars, btc_eth_48m_d = load_ohlcv_1d_gz(
        f"{kit}/02_Market_Regime_And_Universe_Panels/ohlcv_1d_pit_symbols_48m.csv.gz",
        ("BTCUSDT", "ETHUSDT"),
        "2022-06-01",
        FULL48M_END,
    )
    paxg_6y_bars, paxg_6y_d = load_ohlcv_1d_gz(
        f"{kit}/02_Market_Regime_And_Universe_Panels/ohlcv_1d_paxg_6y_spot.csv.gz",
        ("PAXGUSDT",),
        "2020-08-28",
        "2026-12-31",
    )
    bars_48m = {**btc_eth_48m_bars, "PAXGUSDT": paxg_6y_bars["PAXGUSDT"]}
    by_d_48m = {**btc_eth_48m_d, "PAXGUSDT": paxg_6y_d["PAXGUSDT"]}

    # Load Era 0 Binance market data (2020-01-01..2022-11-30) + PAXGUSDT (2020-08-28..2022-11-30)
    btc_eth_e0_bars, btc_eth_e0_d = load_era0_sqlite_1d(
        f"{kit}/03_Raw_Market_Databases_SQLite/research_era0_binance_2021.sqlite",
        ("BTCUSDT", "ETHUSDT"),
        "2020-01-01",
        ERA0_END,
    )
    bars_era0 = {**btc_eth_e0_bars, "PAXGUSDT": paxg_6y_bars["PAXGUSDT"]}
    by_d_era0 = {**btc_eth_e0_d, "PAXGUSDT": paxg_6y_d["PAXGUSDT"]}

    # Load 48M / Era 1 / Era 2 baseline trades & daily returns
    c1_daily_path = f"{kit}/01_V80_LEAN_Baseline_Performance/v80_lean_daily_returns_48m_c1.csv"
    c2_daily_path = f"{kit}/01_V80_LEAN_Baseline_Performance/v80_lean_daily_returns_48m_c2.csv"
    c1_trades_path = f"{kit}/01_V80_LEAN_Baseline_Performance/v80_lean_trades_48m_c1.csv"

    dates_48m, _ = load_daily_returns_csv(c1_daily_path, FULL48M_START, FULL48M_END)
    _, daily_48m_c2 = load_daily_returns_csv(c2_daily_path, FULL48M_START, FULL48M_END)
    trades_48m_c1 = load_trades_csv(c1_trades_path, FULL48M_START, FULL48M_END)

    dates_era1, _ = load_daily_returns_csv(c1_daily_path, ERA1_START, ERA1_END)
    _, daily_era1_c2 = load_daily_returns_csv(c2_daily_path, ERA1_START, ERA1_END)
    trades_era1_c1 = load_trades_csv(c1_trades_path, ERA1_START, ERA1_END)

    dates_era2, _ = load_daily_returns_csv(c1_daily_path, ERA2_START, ERA2_END)
    _, daily_era2_c2 = load_daily_returns_csv(c2_daily_path, ERA2_START, ERA2_END)
    trades_era2_c1 = load_trades_csv(c1_trades_path, ERA2_START, ERA2_END)

    # Load Era 0 med180 baseline trades & daily returns (C1 & C2, $2k & $700)
    e0_c1_2k_trades = load_trades_csv(
        f"{kit}/01_V80_LEAN_Baseline_Performance/v80_lean_trades_era0_med180_c1.csv", ERA0_START, ERA0_END
    )
    e0_c1_700_trades = load_trades_csv(
        f"{kit}/01_V80_LEAN_Baseline_Performance/v80_lean_trades_era0_med180_c1_700.csv", ERA0_START, ERA0_END
    )
    e0_c2_2k_trades = load_trades_csv(
        f"{kit}/01_V80_LEAN_Baseline_Performance/v80_lean_trades_era0_med180_c2.csv", ERA0_START, ERA0_END
    )
    e0_c2_700_trades = load_trades_csv(
        f"{kit}/01_V80_LEAN_Baseline_Performance/v80_lean_trades_era0_med180_c2_700.csv", ERA0_START, ERA0_END
    )
    dates_era0, _ = load_daily_returns_csv(
        f"{kit}/01_V80_LEAN_Baseline_Performance/v80_lean_daily_returns_era0_med180_c1.csv", ERA0_START, ERA0_END
    )

    # -------------------------------------------------------------------------
    # BLOCK 1: ERA 2 PARITY CHECK (2024-12-01..2026-11-30, 730d)
    # -------------------------------------------------------------------------
    era2_res, era2_raw = run_block_matrix(
        block_name="ERA 2 PARITY CHECK (2024-12-01..2026-11-30, 730d)",
        dates=dates_era2,
        all_bars=bars_48m,
        all_by_d=by_d_48m,
        base_trades_c1_2k=trades_era2_c1,
        base_trades_c1_700=trades_era2_c1,
        base_daily_ret_c2=daily_era2_c2,
        boot_iters=args.boot_iters,
        drought_windows={
            "era2_drought1_189d": ("2025-02-06", "2025-08-14"),
            "era2_drought2_138d": ("2026-06-27", "2026-11-12"),
        },
    )

    # Verify strict 1:1 Era-2 parity against Wave 3B report!
    assert era2_res["NONE"]["c1_2k"]["coupled"]["return_pct"] == 51.84, f"Era 2 NONE parity mismatch: {era2_res['NONE']['c1_2k']['coupled']}"
    assert era2_res["K13_F"]["c1_2k"]["standalone_spot"]["return_pct"] == 11.18, f"Era 2 K13-F SO parity mismatch"
    assert era2_res["K13_F"]["c1_2k"]["coupled"]["return_pct"] == 69.37, f"Era 2 K13-F C1 parity mismatch"
    assert era2_res["K13_F"]["c1_2k"]["coupled"]["sharpe"] == 1.715, f"Era 2 K13-F SR parity mismatch"
    assert era2_res["K13_A"]["c1_2k"]["standalone_spot"]["return_pct"] == 1.57, f"Era 2 K13-A SO parity mismatch"
    assert era2_res["K13_A"]["c1_2k"]["coupled"]["return_pct"] == 53.95, f"Era 2 K13-A C1 parity mismatch"
    assert era2_res["K13_A"]["c1_2k"]["coupled"]["sharpe"] == 1.405, f"Era 2 K13-A SR parity mismatch"
    print("  [PARITY CHECK PASS] Exact 0.00 pp 1:1 Era-2 parity confirmed against Wave-3B report!")

    # -------------------------------------------------------------------------
    # BLOCK 2: ERA 1 OOS — BLIND LOCKBOX UNSEAL (2022-12-01..2024-11-30, 731d)
    # -------------------------------------------------------------------------
    era1_res, era1_raw = run_block_matrix(
        block_name="ERA 1 OOS UNSEAL (2022-12-01..2024-11-30, 731d)",
        dates=dates_era1,
        all_bars=bars_48m,
        all_by_d=by_d_48m,
        base_trades_c1_2k=trades_era1_c1,
        base_trades_c1_700=trades_era1_c1,
        base_daily_ret_c2=daily_era1_c2,
        boot_iters=args.boot_iters,
        drought_windows={
            "era1_drought1_307d": ("2023-03-21", "2024-01-22"),
            "era1_drought2_e1part": ("2024-08-08", "2024-11-30"),
        },
    )

    # -------------------------------------------------------------------------
    # BLOCK 3: 48M COMBINED (2022-12-01..2026-12-01, 1462d)
    # -------------------------------------------------------------------------
    m48_res, m48_raw = run_block_matrix(
        block_name="48M COMBINED (2022-12-01..2026-12-01, 1462d)",
        dates=dates_48m,
        all_bars=bars_48m,
        all_by_d=by_d_48m,
        base_trades_c1_2k=trades_48m_c1,
        base_trades_c1_700=trades_48m_c1,
        base_daily_ret_c2=daily_48m_c2,
        boot_iters=args.boot_iters,
        drought_windows={
            "drought_307d_2023": ("2023-03-21", "2024-01-22"),
            "drought_164d_2024": ("2024-08-08", "2025-01-19"),
            "drought_189d_2025": ("2025-02-06", "2025-08-14"),
            "drought_138d_2026": ("2026-06-27", "2026-11-12"),
        },
    )

    # -------------------------------------------------------------------------
    # BLOCK 4: ERA 0 MED180 (2021-01-01..2022-11-30, 699d)
    # -------------------------------------------------------------------------
    era0_res, era0_raw = run_block_matrix(
        block_name="ERA 0 MED180 UNSEAL (2021-01-01..2022-11-30, 699d)",
        dates=dates_era0,
        all_bars=bars_era0,
        all_by_d=by_d_era0,
        base_trades_c1_2k=e0_c1_2k_trades,
        base_trades_c1_700=e0_c1_700_trades,
        base_trades_c2_2k=e0_c2_2k_trades,
        base_trades_c2_700=e0_c2_700_trades,
        boot_iters=args.boot_iters,
        drought_windows={
            "era0_2021_bull": ("2021-01-01", "2021-12-31"),
            "era0_2022_crash": ("2022-01-01", "2022-11-30"),
        },
    )

    # -------------------------------------------------------------------------
    # FORMAL 5-GATE VERDICTS FOR K=13, K=14, K=15
    # -------------------------------------------------------------------------
    benchmarks_48m = {
        "BH30_BTC_ETH": m48_res["BH30_BTC_ETH"]["c1_2k"],
        "BH30_BTC_PAXG": m48_res["BH30_BTC_PAXG"]["c1_2k"],
        "BH30_PAXG": m48_res["BH30_PAXG"]["c1_2k"],
    }
    verdicts: Dict[str, dict] = {}
    print(f"\n{'=' * 92}\nFORMAL BINDING GATE VERDICTS (K=13, K=14, K=15 — DSR ON K=15)\n{'=' * 92}")
    for k_id, strat in (("K13_K13F", "K13_F"), ("K14_K13A", "K13_A"), ("K15_K13COMBO", "K13_COMBO")):
        v = evaluate_promotion_gates(
            cand_48m_c1_2k=m48_res[strat]["c1_2k"],
            cand_48m_c1_700=m48_res[strat]["c1_700"],
            cand_48m_c2_2k=m48_res[strat]["c2_2k"],
            cand_48m_c2_700=m48_res[strat]["c2_700"],
            cand_era1_c1_2k=era1_res[strat]["c1_2k"],
            cand_era0_c1_2k=era0_res[strat]["c1_2k"],
            cand_era0_c2_2k=era0_res[strat]["c2_2k"],
            base_48m_c1_2k=m48_res["NONE"]["c1_2k"],
            base_48m_c2_2k=m48_res["NONE"]["c2_2k"],
            base_era1_c1_2k=era1_res["NONE"]["c1_2k"],
            benchmarks_48m_c1_2k=benchmarks_48m,
        )
        verdicts[k_id] = v
        print(
            f"  {k_id:14s} => {v['verdict']} | "
            f"G1(AntiBeta)={'PASS' if v['G1_ANTI_BETA']['pass'] else 'FAIL'} | "
            f"G2(48M)={v['G2_48M_LIFT']['status']} (SR={v['G2_48M_LIFT']['sr_2k']}, DSR15={v['G2_48M_LIFT']['dsr_k15_2k']}%, DD={v['G2_48M_LIFT']['dd_2k']}%, G5={v['G2_48M_LIFT']['g5_2k']}%) | "
            f"G3(UW/Tail/UTA)={'PASS' if v['G3_DROUGHT_TAIL_UTA']['pass'] else 'FAIL'} (UW={v['G3_DROUGHT_TAIL_UTA']['max_uw_2k']}d, corrDD5={v['G3_DROUGHT_TAIL_UTA']['corr_dd5']}, blks={v['G3_DROUGHT_TAIL_UTA']['uta_blocks_700']}) | "
            f"G4(MultiEra)={'PASS' if v['G4_MULTI_ERA']['pass'] else 'FAIL'} (E1_SO={v['G4_MULTI_ERA']['era1_so_ret_pct']:+.2f}%, E1_dSR={v['G4_MULTI_ERA']['era1_sr_lift']:+.3f}, E0_DD={v['G4_MULTI_ERA']['era0_c1_dd_pct']}%/{v['G4_MULTI_ERA']['era0_c2_dd_pct']}%) | "
            f"G5(C2)={'PASS' if v['G5_C2_STRESS']['pass'] else 'FAIL'}"
        )

    # -------------------------------------------------------------------------
    # LIE-DETECTOR DIAGNOSTICS (STRICTLY DIAGNOSTIC)
    # -------------------------------------------------------------------------
    diagnostics = run_diagnostics(
        dates_48m=dates_48m,
        bars_48m=bars_48m,
        by_d_48m=by_d_48m,
        trades_48m_c1=trades_48m_c1,
        daily_48m_c2=daily_48m_c2,
        dates_era1=dates_era1,
        trades_era1_c1=trades_era1_c1,
        dates_era2=dates_era2,
        trades_era2_c1=trades_era2_c1,
        dates_era0=dates_era0,
        bars_era0=bars_era0,
        by_d_era0=by_d_era0,
        trades_era0_c1=e0_c1_2k_trades,
        boot_iters=5_000,
    )

    # Raw underlying asset benchmark returns across all periods
    underlying_returns = {
        "era0_2021_bull": {s: compute_asset_bh_ret_pct(by_d_era0, s, "2021-01-01", "2021-12-31") for s in ("BTCUSDT", "ETHUSDT", "PAXGUSDT")},
        "era0_2022_crash": {s: compute_asset_bh_ret_pct(by_d_era0, s, "2022-01-01", "2022-11-30") for s in ("BTCUSDT", "ETHUSDT", "PAXGUSDT")},
        "era0_full": {s: compute_asset_bh_ret_pct(by_d_era0, s, ERA0_START, ERA0_END) for s in ("BTCUSDT", "ETHUSDT", "PAXGUSDT")},
        "era1_oos": {s: compute_asset_bh_ret_pct(by_d_48m, s, ERA1_START, ERA1_END) for s in ("BTCUSDT", "ETHUSDT", "PAXGUSDT")},
        "era2_parity": {s: compute_asset_bh_ret_pct(by_d_48m, s, ERA2_START, ERA2_END) for s in ("BTCUSDT", "ETHUSDT", "PAXGUSDT")},
        "full_48m": {s: compute_asset_bh_ret_pct(by_d_48m, s, FULL48M_START, FULL48M_END) for s in ("BTCUSDT", "ETHUSDT", "PAXGUSDT")},
    }

    payload = {
        "generated_at_utc": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "elapsed_sec": round(time.time() - t0, 2),
        "boot_iters": args.boot_iters,
        "trial_k_dsr": 15,
        "underlying_returns_pct": underlying_returns,
        "inter_strategy_corr_k13f_vs_k13a_so": {
            "era0": era0_raw["corr_k13f_k13a_so"],
            "era1": era1_raw["corr_k13f_k13a_so"],
            "era2": era2_raw["corr_k13f_k13a_so"],
            "full_48m": m48_raw["corr_k13f_k13a_so"],
        },
        "era2_parity": era2_res,
        "era1_oos": era1_res,
        "full_48m": m48_res,
        "era0_med180": era0_res,
        "verdicts": verdicts,
        "diagnostics": diagnostics,
    }

    os.makedirs(os.path.dirname(os.path.abspath(args.out_json)), exist_ok=True)
    with open(args.out_json, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2)
    print(f"\n[DONE] Complete 6-year Lockbox Unseal saved to {args.out_json} in {payload['elapsed_sec']}s")


if __name__ == "__main__":
    main()
