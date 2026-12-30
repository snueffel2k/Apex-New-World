#!/usr/bin/env python3
"""
Apex v8.0-LEAN — Sleeve-3 Discovery Wave 2 (K=11, 12): Phase-1 Era-2 Discovery Runner
======================================================================================
Strictly locked to ERA 2 (`2024-12-01 .. 2026-12-01`) during `--phase 1` — NEVER loads,
evaluates, or peeks at Era 1 OOS or Era 0!

Evaluates the 2 frozen Phase-0 pre-registered hypotheses (`docs/research/2026-12-30-sleeve3-wave2-preregistration.md`):
  - H-S3-4 (K=11): Regime-Switched 1x BTC Spot Bull-Core Overlay (30% equity, daily 00:00 UTC
                   all40 > 0.55 & BTC > EMA480(1h) -> exit < 0.45, Daily MtM + UTA free-margin
                   gate + joint 25% DD kill-switch + Buy-&-Hold 30% anti-beta benchmark).
  - H-S3-5 (K=12): Majors-Only Slow Pullback (BTCUSDT/ETHUSDT/SOLUSDT Linear Perp, 1D Close > EMA50
                   + 4h Wilder RSI(14) 3-bar dip <= 35 + green reclaim & rising RSI, all40 > 0.40,
                   funding <= +3 bps, 15m Q2bp POST_ONLY vs IOC_LIMIT, SUBORDINATE_5 s3_max_slots=1).
"""

import argparse
import collections
import csv
import datetime
import gzip
import hashlib
import json
import math
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
from typing import Dict, List, Optional, Sequence, Tuple

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from sleeve_evaluation_template import pearson_corr
from wave1_signals import (
    DAY_MS,
    FIFTEEN_M_MS,
    FOUR_H_MS,
    ONE_H_MS,
    FundingSeries,
    InstrumentSpec,
    OhlcvBar,
    simulate_single_leg_trade,
)
from wave2_signals import (
    DEFAULT_HS3_4_PARAMS,
    DEFAULT_HS3_5_PARAMS,
    BasePerpEvent,
    compute_ema_series,
    compute_gate0_lot_step_table,
    compute_wilder_rsi_series,
    evaluate_hs3_5_at_close,
    simulate_spot_overlay_coupled,
)

from run_wave1_discovery import (
    Micro15mReader,
    load_4h_ohlcv_from_sqlite,
    load_funding_series,
    load_pit_schedule,
    load_regime_4h,
    load_specs,
    parse_iso_ms,
    slice_base_csvs_for_era2,
    summarize_trades,
)


def load_1h_ohlcv_from_sqlite(
    db_path: str,
    symbol: str,
    start_ms: int,
    end_ms: int,
) -> List[OhlcvBar]:
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    rows = conn.execute(
        """
        SELECT open_time, open, high, low, close, turnover
        FROM pit_klines
        WHERE symbol = ? AND interval = '1h' AND open_time >= ? AND open_time < ?
        ORDER BY open_time
        """,
        (symbol, start_ms, end_ms),
    ).fetchall()
    conn.close()
    return [
        OhlcvBar(
            open_time_ms=r[0],
            close_time_ms=r[0] + ONE_H_MS,
            open=r[1],
            high=r[2],
            low=r[3],
            close=r[4],
            turnover=r[5],
        )
        for r in rows
    ]


def load_1d_ohlcv_from_sqlite(
    db_path: str,
    symbols: Sequence[str],
    start_ms: int,
    end_ms: int,
) -> Dict[str, List[OhlcvBar]]:
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    out: Dict[str, List[OhlcvBar]] = {}
    for sym in sorted(set(symbols)):
        rows = conn.execute(
            """
            SELECT open_time, open, high, low, close, turnover
            FROM pit_klines
            WHERE symbol = ? AND interval = '1D' AND open_time >= ? AND open_time < ?
            ORDER BY open_time
            """,
            (sym, start_ms, end_ms),
        ).fetchall()
        out[sym] = [
            OhlcvBar(
                open_time_ms=r[0],
                close_time_ms=r[0] + DAY_MS,
                open=r[1],
                high=r[2],
                low=r[3],
                close=r[4],
                turnover=r[5],
            )
            for r in rows
        ]
    conn.close()
    return out


def load_base_daily_csv(path: str, era_filter: Optional[str] = None) -> List[dict]:
    rows: List[dict] = []
    with open(path, newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            if era_filter and r.get("era") != era_filter:
                continue
            rows.append(r)
    rows.sort(key=lambda r: r["date_utc"])
    return rows


def load_base_perp_events(path: str, era_filter: Optional[str] = None) -> List[BasePerpEvent]:
    out: List[BasePerpEvent] = []
    with open(path, newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            if era_filter and r.get("era") != era_filter:
                continue
            out.append(
                BasePerpEvent(
                    trade_id=r["trade_id"],
                    sleeve=r["sleeve"],
                    symbol=r["symbol"].strip().upper(),
                    side=r["side"].strip().upper(),
                    opened_at_ms=int(float(r["opened_at_ms"])),
                    closed_at_ms=int(float(r["closed_at_ms"])),
                    sl_dist_pct=float(r["sl_dist_pct"]),
                    leverage=int(float(r["leverage"])),
                    port_r=float(r["portfolio_r"]),
                    raw_realised_pnl_usd=float(r["realised_pnl_usd"]) if r.get("realised_pnl_usd") else None,
                )
            )
    return out


def load_00utc_all40_by_date(path_1d_panel: str, era_filter: Optional[str] = None) -> Dict[str, float]:
    """
    Loads strictly causal `00:00:00 UTC` `all40_bull_share` per UTC date from `market_regime_1d_panel_48m.csv`
    (verified bit-identical to `market_regime_4h_panel_48m.csv.gz` at `D T00:00:00.000Z`).
    """
    out: Dict[str, float] = {}
    with open(path_1d_panel, newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            if era_filter and r.get("era") != era_filter:
                continue
            out[r["ts_utc"].strip()[:10]] = float(r["all40_bull_share"])
    return out


def compute_price_quantiles(bars: Sequence[OhlcvBar], start_ms: int, end_ms: int) -> Dict[str, float]:
    closes = sorted(b.close for b in bars if start_ms <= b.open_time_ms < end_ms and b.close > 0)
    if not closes:
        return {"p10": 0.0, "p50": 0.0, "p90": 0.0, "max": 0.0}
    n = len(closes)
    return {
        "p10": closes[int(0.10 * (n - 1))],
        "p50": closes[int(0.50 * (n - 1))],
        "p90": closes[int(0.90 * (n - 1))],
        "max": closes[-1],
    }


def strip_daily_series(res: dict) -> dict:
    return {k: v for k, v in res.items() if not k.startswith("daily_") and k != "spot_roundtrips"}


def compute_spot_regime_correlations(
    base_rows: Sequence[dict],
    spot_standalone_ret_dec: Sequence[float],
) -> Dict[str, Optional[float]]:
    r_base = [float(b["daily_return_pct"]) / 100.0 for b in base_rows]
    c_all = pearson_corr(r_base, spot_standalone_ret_dec)
    dd_b = [rb for b, rb in zip(base_rows, r_base) if float(b["drawdown_pct"]) >= 5.0]
    dd_s = [rs for b, rs in zip(base_rows, spot_standalone_ret_dec) if float(b["drawdown_pct"]) >= 5.0]
    c_dd5 = pearson_corr(dd_b, dd_s)
    bull_b = [rb for b, rb in zip(base_rows, r_base) if b["regime_bucket"] == "BULL_HIGH_BREADTH"]
    bull_s = [rs for b, rs in zip(base_rows, spot_standalone_ret_dec) if b["regime_bucket"] == "BULL_HIGH_BREADTH"]
    c_bull = pearson_corr(bull_b, bull_s)
    return {
        "corr_all": round(c_all, 4) if math.isfinite(c_all) else None,
        "corr_dd5": round(c_dd5, 4) if math.isfinite(c_dd5) else None,
        "corr_bull": round(c_bull, 4) if math.isfinite(c_bull) else None,
    }


def run_hs3_4_evaluation(
    *,
    dates_utc: Sequence[str],
    btc_daily_by_date: Dict[str, OhlcvBar],
    btc_bars_1h: Sequence[OhlcvBar],
    all40_by_date: Dict[str, float],
    base_rows_by_preset: Dict[str, List[dict]],
    base_trades_c1: Sequence[BasePerpEvent],
    trial_k: int = 11,
    boot_iters: int = 10_000,
    run_plateau: bool = True,
) -> dict:
    """Evaluates H-S3-4 across C1/C2/REALISTIC, $2,000 & $700, B&H benchmark, SHARED_4R stress, and 8-neighbor plateau."""
    out: dict = {"presets": {}, "plateau": None}

    for preset_id in ("C1_VIP0_BASE", "C2_POST_CASCADE", "C1_MAKER_TAKER_REALISTIC"):
        b_rows = base_rows_by_preset[preset_id]
        b_ret_map = {r["date_utc"]: float(r["daily_return_pct"]) / 100.0 for r in b_rows}
        use_trade_events = preset_id == "C1_VIP0_BASE"
        out["presets"][preset_id] = {}

        for eq in (2000.0, 700.0):
            # Always scale from portfolio_r on sliced windows so BASE, REGIME, and B&H compound
            # identically from initial_equity_usd (raw USD PnLs in 48M CSV reflect Era-1 compounded eq ~$2547!)
            res_base = simulate_spot_overlay_coupled(
                dates_utc=dates_utc,
                btc_daily_by_date=btc_daily_by_date,
                btc_bars_1h=btc_bars_1h,
                all40_by_date=all40_by_date,
                base_trades=base_trades_c1 if use_trade_events else None,
                base_daily_ret_by_date=None if use_trade_events else b_ret_map,
                base_margin_trades=None if use_trade_events else base_trades_c1,
                params=DEFAULT_HS3_4_PARAMS,
                preset_id=preset_id,
                initial_equity_usd=eq,
                overlay_mode="NONE",
                trial_k=trial_k,
                boot_iters=boot_iters,
                use_exact_base_pnl_when_none=False,
            )

            res_regime = simulate_spot_overlay_coupled(
                dates_utc=dates_utc,
                btc_daily_by_date=btc_daily_by_date,
                btc_bars_1h=btc_bars_1h,
                all40_by_date=all40_by_date,
                base_trades=base_trades_c1 if use_trade_events else None,
                base_daily_ret_by_date=None if use_trade_events else b_ret_map,
                base_margin_trades=None if use_trade_events else base_trades_c1,
                params=DEFAULT_HS3_4_PARAMS,
                preset_id=preset_id,
                initial_equity_usd=eq,
                overlay_mode="REGIME",
                shared_4r_cap=False,
                trial_k=trial_k,
                boot_iters=boot_iters,
            )

            res_bh = simulate_spot_overlay_coupled(
                dates_utc=dates_utc,
                btc_daily_by_date=btc_daily_by_date,
                btc_bars_1h=btc_bars_1h,
                all40_by_date=all40_by_date,
                base_trades=base_trades_c1 if use_trade_events else None,
                base_daily_ret_by_date=None if use_trade_events else b_ret_map,
                base_margin_trades=None if use_trade_events else base_trades_c1,
                params=DEFAULT_HS3_4_PARAMS,
                preset_id=preset_id,
                initial_equity_usd=eq,
                overlay_mode="BUY_AND_HOLD",
                shared_4r_cap=False,
                trial_k=trial_k,
                boot_iters=boot_iters,
            )

            entry = {
                "base": strip_daily_series(res_base),
                "regime": strip_daily_series(res_regime),
                "buy_and_hold": strip_daily_series(res_bh),
                "sr_lift_vs_base": round(res_regime["sharpe"] - res_base["sharpe"], 3),
                "dd_delta_vs_base_pp": round(res_regime["max_dd_pct"] - res_base["max_dd_pct"], 2),
                "uw_delta_vs_base_days": res_regime["max_uw_days"] - res_base["max_uw_days"],
                "corr_regime_vs_base": compute_spot_regime_correlations(b_rows, res_regime["daily_spot_standalone_ret_dec"]),
                "corr_bh_vs_base": compute_spot_regime_correlations(b_rows, res_bh["daily_spot_standalone_ret_dec"]),
            }

            if use_trade_events:
                # Informative SHARED_4R stress test
                res_shared4 = simulate_spot_overlay_coupled(
                    dates_utc=dates_utc,
                    btc_daily_by_date=btc_daily_by_date,
                    btc_bars_1h=btc_bars_1h,
                    all40_by_date=all40_by_date,
                    base_trades=base_trades_c1,
                    params=DEFAULT_HS3_4_PARAMS,
                    preset_id=preset_id,
                    initial_equity_usd=eq,
                    overlay_mode="REGIME",
                    shared_4r_cap=True,
                    trial_k=trial_k,
                    boot_iters=2000,
                )
                entry["regime_shared_4r_stress"] = strip_daily_series(res_shared4)
                if abs(eq - 2000.0) < 1e-6:
                    entry["spot_roundtrips"] = res_regime["spot_roundtrips"]

            out["presets"][preset_id][str(int(eq))] = entry

    if run_plateau:
        base_c1_2k = out["presets"]["C1_VIP0_BASE"]["2000"]["base"]
        base_sr = base_c1_2k["sharpe"]
        dd_limit = min(12.64, base_c1_2k["max_dd_pct"] + 1.0)
        neighbors: List[dict] = []
        for w in (0.24, 0.30, 0.36):
            for eb in (0.36, 0.45, 0.54):
                if abs(w - 0.30) < 1e-9 and abs(eb - 0.45) < 1e-9:
                    continue
                p_nb = {**DEFAULT_HS3_4_PARAMS, "spot_weight": w, "exit_breadth": eb}
                r_nb = simulate_spot_overlay_coupled(
                    dates_utc=dates_utc,
                    btc_daily_by_date=btc_daily_by_date,
                    btc_bars_1h=btc_bars_1h,
                    all40_by_date=all40_by_date,
                    base_trades=base_trades_c1,
                    params=p_nb,
                    preset_id="C1_VIP0_BASE",
                    initial_equity_usd=2000.0,
                    overlay_mode="REGIME",
                    shared_4r_cap=False,
                    trial_k=trial_k,
                    boot_iters=1000,
                )
                beats_sr = r_nb["sharpe"] > base_sr
                pos_spot = r_nb["spot_standalone"]["total_return_pct"] > 0.0
                dd_ok = r_nb["max_dd_pct"] <= dd_limit
                full_pass = beats_sr and pos_spot and dd_ok
                neighbors.append({
                    "label": f"w={w:.2f}_exit={eb:.2f}",
                    "spot_weight": w,
                    "exit_breadth": eb,
                    "coupled_sharpe": r_nb["sharpe"],
                    "sr_lift": round(r_nb["sharpe"] - base_sr, 3),
                    "coupled_max_dd_pct": r_nb["max_dd_pct"],
                    "coupled_calmar": r_nb["calmar"],
                    "spot_ret_pct": r_nb["spot_standalone"]["total_return_pct"],
                    "trades_per_year": r_nb["spot_standalone"]["trades_per_year"],
                    "beats_sr_and_pos": beats_sr and pos_spot,
                    "full_pass": full_pass,
                })
        n_beats = sum(1 for x in neighbors if x["beats_sr_and_pos"])
        n_full = sum(1 for x in neighbors if x["full_pass"])
        out["plateau"] = {
            "neighbors": neighbors,
            "n_total": len(neighbors),
            "n_beats_sr_and_pos": n_beats,
            "beats_sr_pct": round(n_beats / max(1, len(neighbors)) * 100.0, 1),
            "n_full_pass": n_full,
            "full_pass_pct": round(n_full / max(1, len(neighbors)) * 100.0, 1),
            "dd_limit_pct": round(dd_limit, 2),
        }

    return out


def check_hs3_4_phase1_gate(eval_res: dict) -> Tuple[str, List[str]]:
    reasons: List[str] = []
    c1_2k = eval_res["presets"]["C1_VIP0_BASE"]["2000"]
    c1_700 = eval_res["presets"]["C1_VIP0_BASE"]["700"]
    base = c1_2k["base"]
    reg = c1_2k["regime"]
    bh = c1_2k["buy_and_hold"]
    sp = reg["spot_standalone"]

    if sp["total_return_pct"] <= 0.0:
        reasons.append(f"Spot standalone return={sp['total_return_pct']:+.2f}% <= 0")
    if sp["trades_per_year"] > 15.0:
        reasons.append(f"Whipsaw trades/yr={sp['trades_per_year']:.2f} > 15")
    sr_lift = c1_2k["sr_lift_vs_base"]
    if sr_lift < 0.10:
        reasons.append(f"Era2 SR_lift={sr_lift:+.3f} < +0.10")
    dd_cap = min(12.64, base["max_dd_pct"] + 1.0)
    if reg["max_dd_pct"] > dd_cap + 1e-9:
        reasons.append(f"Era2 MaxDD={reg['max_dd_pct']:.2f}% > cap {dd_cap:.2f}% (base {base['max_dd_pct']:.2f}%)")
    if not (reg["max_dd_pct"] < bh["max_dd_pct"] and reg["calmar"] > bh["calmar"]):
        reasons.append(
            f"Anti-Beta FAIL vs 30% B&H: Regime DD={reg['max_dd_pct']:.2f}%/Calmar={reg['calmar']:.3f} vs "
            f"B&H DD={bh['max_dd_pct']:.2f}%/Calmar={bh['calmar']:.3f}"
        )
    plat = eval_res["plateau"]
    if plat["n_full_pass"] < 6:
        reasons.append(f"Plateau full_pass={plat['n_full_pass']}/8 (beats_sr={plat['n_beats_sr_and_pos']}/8) < 6/8")
    if reg["uta_margin_audit"]["margin_blocks"] > 0 or c1_700["regime"]["uta_margin_audit"]["margin_blocks"] > 0:
        reasons.append(
            f"UTA margin blocks > 0 ($2000={reg['uta_margin_audit']['margin_blocks']}, "
            f"$700={c1_700['regime']['uta_margin_audit']['margin_blocks']})"
        )
    return ("SURVIVE_TO_PHASE2" if not reasons else "FAST_FAIL"), reasons


def run_hs3_5_standalone(
    *,
    ts_grid: Sequence[int],
    pit_schedule: Dict[str, List[str]],
    bars4h: Dict[str, List[OhlcvBar]],
    bars1d: Dict[str, List[OhlcvBar]],
    regime_4h: Dict[int, Dict[str, float]],
    funding: Dict[str, FundingSeries],
    specs: Dict[str, InstrumentSpec],
    reader15m: Micro15mReader,
    params: dict,
    entry_mode: str = "POST_ONLY",
    equity_usd: float = 2000.0,
    s3_max_slots: int = 1,
    compute_wmiss: bool = False,
    compute_uncond_drift: bool = False,
) -> Tuple[List[dict], dict]:
    delivery_map = {sym: sp.delivery_time_ms for sym, sp in specs.items()}
    majors = tuple(str(s).upper() for s in params["majors"])
    ema_len = int(params["ema_daily_period"])
    rsi_len = int(params["rsi_period_4h"])
    time_stop_h = int(params["time_stop_hours"])
    act_r = float(params["activation_r"])
    trail_r = float(params["trail_r"])
    ttl_min = int(params.get("limit_ttl_min", 60))

    # Precompute strictly causal prefix arrays (bit-identical to single-point evaluation)
    pre_1d_ema = {
        sym: compute_ema_series([b.close for b in bars1d[sym]], ema_len)
        for sym in majors
        if sym in bars1d
    }
    pre_4h_rsi = {
        sym: compute_wilder_rsi_series([b.close for b in bars4h[sym]], rsi_len)
        for sym in majors
        if sym in bars4h
    }

    open_positions: List[Tuple[str, int]] = []
    trades: List[dict] = []
    total_signals = 0
    lot_drops = 0
    lot_drops_by_sym: Dict[str, int] = collections.Counter()
    signals_by_sym: Dict[str, int] = collections.Counter()
    raw_sl_pcts_by_sym: Dict[str, List[float]] = collections.defaultdict(list)
    expired_ioc_outcomes: List[float] = []
    filled_c1_outcomes: List[float] = []
    uncond_drifts: Dict[int, List[float]] = {4: [], 24: [], 48: [], 96: []}

    for ts in ts_grid:
        open_positions = [(s, c_ms) for (s, c_ms) in open_positions if c_ms > ts]
        if len(open_positions) >= s3_max_slots:
            continue

        dt = datetime.datetime.fromtimestamp(ts / 1000, datetime.timezone.utc)
        ym = dt.strftime("%Y-%m")
        pit_syms = pit_schedule.get(ym, [])
        if not pit_syms:
            continue
        reg = regime_4h.get(ts)

        cands = evaluate_hs3_5_at_close(
            ts,
            pit_syms,
            bars4h,
            bars1d,
            reg,
            funding,
            delivery_map,
            params,
            precomputed_1d_ema=pre_1d_ema,
            precomputed_4h_rsi=pre_4h_rsi,
        )

        open_syms = {s for s, _ in open_positions}
        for sig in cands:
            if len(open_positions) >= s3_max_slots:
                break
            if sig.symbol in open_syms:
                continue
            sp = specs.get(sig.symbol)
            if not sp:
                continue

            total_signals += 1
            signals_by_sym[sig.symbol] += 1
            raw_sl_pcts_by_sym[sig.symbol].append(sig.sl_dist_pct)

            fetch_end = ts + (max(time_stop_h, 96) + 6) * ONE_H_MS
            bars15 = reader15m.fetch(sig.symbol, ts, fetch_end)

            if compute_uncond_drift and bars15:
                # 0-bps unconditional forward return from first post-signal 15m open
                p0 = bars15[0].open
                if p0 > 0:
                    for h in (4, 24, 48, 96):
                        target_ts = ts + h * ONE_H_MS
                        b_match = None
                        for b in bars15:
                            if b.close_time_ms >= target_ts:
                                b_match = b
                                break
                        if b_match is not None:
                            uncond_drifts[h].append(((b_match.close / p0) - 1.0) * 100.0)

            res = simulate_single_leg_trade(
                sig,
                bars15,
                sp,
                funding.get(sig.symbol),
                entry_mode=entry_mode,
                equity_usd=equity_usd,
                risk_pct=0.5,
                activation_r=act_r,
                trail_r=trail_r,
                time_stop_hours=time_stop_h,
                limit_ttl_min=ttl_min,
                queue_cross_bps=2.0,
            )
            if res["status"] == "FILLED":
                trades.append(res)
                open_positions.append((sig.symbol, res["closed_at_ms"]))
                open_syms.add(sig.symbol)
                filled_c1_outcomes.append(res["presets"]["C1_VIP0_BASE"]["portfolio_r"])
            elif res["status"] == "LOT_DROP":
                lot_drops += 1
                lot_drops_by_sym[sig.symbol] += 1
            elif res["status"] == "EXPIRED" and compute_wmiss and entry_mode == "POST_ONLY":
                cf = simulate_single_leg_trade(
                    sig,
                    bars15,
                    sp,
                    funding.get(sig.symbol),
                    entry_mode="IOC_LIMIT",
                    equity_usd=equity_usd,
                    risk_pct=0.5,
                    activation_r=act_r,
                    trail_r=trail_r,
                    time_stop_hours=time_stop_h,
                    limit_ttl_min=ttl_min,
                )
                if cf["status"] == "FILLED":
                    expired_ioc_outcomes.append(cf["presets"]["C1_VIP0_BASE"]["portfolio_r"])

    wmiss_stats = {}
    if compute_wmiss and entry_mode == "POST_ONLY":
        f_wr = (sum(1 for x in filled_c1_outcomes if x > 0) / len(filled_c1_outcomes) * 100.0) if filled_c1_outcomes else 0.0
        m_wr = (sum(1 for x in expired_ioc_outcomes if x > 0) / len(expired_ioc_outcomes) * 100.0) if expired_ioc_outcomes else 0.0
        wmiss_stats = {
            "expired_count": len(expired_ioc_outcomes),
            "filled_wr_pct": round(f_wr, 1),
            "missed_wr_pct": round(m_wr, 1),
            "winner_miss_asym_pp": round(m_wr - f_wr, 1),
            "missed_sum_c1_r": round(sum(expired_ioc_outcomes), 2),
        }

    by_symbol = {}
    for sym in majors:
        sym_trs = [t for t in trades if t["symbol"] == sym]
        sl_list = sorted(raw_sl_pcts_by_sym.get(sym, []))
        med_sl = sl_list[len(sl_list) // 2] if sl_list else 0.0
        by_symbol[sym] = {
            "signals": signals_by_sym.get(sym, 0),
            "filled": len(sym_trs),
            "lot_drops": lot_drops_by_sym.get(sym, 0),
            "median_sl_pct": round(med_sl, 2),
            "c1_net_r": round(sum(t["presets"]["C1_VIP0_BASE"]["portfolio_r"] for t in sym_trs), 2),
            "c1_avg_r": round(
                sum(t["presets"]["C1_VIP0_BASE"]["portfolio_r"] for t in sym_trs) / len(sym_trs), 4
            ) if sym_trs else 0.0,
        }

    uncond_summary = {}
    if compute_uncond_drift:
        for h, vals in uncond_drifts.items():
            if vals:
                uncond_summary[f"+{h}h"] = {
                    "n": len(vals),
                    "mean_pct": round(sum(vals) / len(vals), 3),
                    "pos_pct": round(sum(1 for v in vals if v > 0) / len(vals) * 100.0, 1),
                }

    summary = {
        preset_id: summarize_trades(trades, preset_id, total_signals, lot_drops)
        for preset_id in ("C1_VIP0_BASE", "C2_POST_CASCADE", "C1_MAKER_TAKER_REALISTIC")
    }
    summary["wmiss"] = wmiss_stats
    summary["by_symbol"] = by_symbol
    summary["uncond_drift_0bp"] = uncond_summary
    summary["avg_hold_hours"] = round(
        sum((t["closed_at_ms"] - t["opened_at_ms"]) / ONE_H_MS for t in trades) / len(trades), 1
    ) if trades else 0.0
    return trades, summary


def run_coupled_evaluator_v2(
    *,
    base_daily_csv: str,
    base_trades_csv: str,
    cand_trades: Sequence[dict],
    preset_id: str,
    trial_k: int,
    s3_max_slots: int = 1,
    s3_max_same_dir: int = 1,
    boot_iters: int = 2000,
) -> dict:
    with tempfile.TemporaryDirectory(prefix="wave2_eval_") as tmp:
        cand_csv = os.path.join(tmp, "cand_trades.csv")
        json_out = os.path.join(tmp, "eval.json")
        with open(cand_csv, "w", newline="", encoding="utf-8") as f:
            wr = csv.writer(f)
            wr.writerow(["trade_id", "sleeve", "symbol", "side", "opened_at_ms", "closed_at_ms", "portfolio_r", "risk_pct"])
            for idx, t in enumerate(cand_trades):
                wr.writerow([
                    f"s3_{idx + 1}",
                    t["sleeve"],
                    t["symbol"],
                    t["side"],
                    t["opened_at_ms"],
                    t["closed_at_ms"],
                    f"{t['presets'][preset_id]['portfolio_r']:.6f}",
                    "0.5",
                ])

        cmd = [
            sys.executable,
            os.path.join(SCRIPT_DIR, "sleeve_evaluation_template.py"),
            "--base-daily", base_daily_csv,
            "--base-trades", base_trades_csv,
            "--cand-trades", cand_csv,
            "--s3-max-slots", str(s3_max_slots),
            "--s3-max-same-dir", str(s3_max_same_dir),
            "--trial-k", str(trial_k),
            "--boot-iters", str(boot_iters),
            "--json-out", json_out,
        ]
        subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL)
        with open(json_out, encoding="utf-8") as f:
            res = json.load(f)

        # Explicit E1_PURE daily correlation & Majors-only INV_03 overlap
        e1_day_r: Dict[str, float] = {}
        e1_long_days: set = set()
        e1_major_intervals: Dict[str, List[Tuple[int, int]]] = collections.defaultdict(list)
        with open(base_daily_csv, newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                e1_day_r[r["date_utc"]] = float(r.get("e1_port_r", 0.0))
        with open(base_trades_csv, newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                if r.get("sleeve") == "E1_PURE":
                    if r.get("side") == "LONG":
                        d = datetime.datetime.fromtimestamp(int(float(r["closed_at_ms"])) / 1000, datetime.timezone.utc).strftime("%Y-%m-%d")
                        e1_long_days.add(d)
                    sym = r["symbol"].strip().upper()
                    if sym in ("BTCUSDT", "ETHUSDT", "SOLUSDT"):
                        e1_major_intervals[sym].append((int(float(r["opened_at_ms"])), int(float(r["closed_at_ms"]))))

        s3_day_r: Dict[str, float] = collections.defaultdict(float)
        e1_major_overlaps = 0
        for t in cand_trades:
            d = datetime.datetime.fromtimestamp(t["closed_at_ms"] / 1000, datetime.timezone.utc).strftime("%Y-%m-%d")
            s3_day_r[d] += t["presets"][preset_id]["portfolio_r"]
            for b_o, b_c in e1_major_intervals.get(t["symbol"], ()):
                if max(b_o, t["opened_at_ms"]) < min(b_c, t["closed_at_ms"]):
                    e1_major_overlaps += 1
                    break

        dates = sorted(e1_day_r.keys())
        xs_all = [e1_day_r[d] for d in dates]
        ys_all = [s3_day_r.get(d, 0.0) for d in dates]
        xs_long = [e1_day_r[d] for d in dates if d in e1_long_days]
        ys_long = [s3_day_r.get(d, 0.0) for d in dates if d in e1_long_days]
        c_all = pearson_corr(xs_all, ys_all)
        c_long = pearson_corr(xs_long, ys_long)

        res["corr_vs_e1_all_days"] = round(c_all, 4) if math.isfinite(c_all) else None
        res["corr_vs_e1_long_days"] = round(c_long, 4) if math.isfinite(c_long) else None
        res["e1_major_inv03_overlap_count"] = e1_major_overlaps
        res["e1_major_inv03_overlap_pct"] = round(e1_major_overlaps / max(1, len(cand_trades)) * 100.0, 2)
        return res


def check_hs3_5_phase1_gate(
    *,
    best_c1: dict,
    plateau_pos_pct: float,
    coupled_res: Optional[dict],
    base_trades_n: int,
) -> Tuple[str, List[str]]:
    reasons: List[str] = []
    if best_c1["n"] < 20:
        reasons.append(f"n={best_c1['n']} < 20")
    if best_c1["net_port_r"] <= 0.0:
        reasons.append(f"C1 NetR={best_c1['net_port_r']:+.2f}R <= 0")
    if best_c1["pf"] < 1.05:
        reasons.append(f"C1 PF={best_c1['pf']:.3f} < 1.05")
    if best_c1["ex_top3_net_r"] <= 0.0:
        reasons.append(f"exTop3={best_c1['ex_top3_net_r']:+.2f}R <= 0")
    if plateau_pos_pct < 75.0:
        reasons.append(f"plateau={plateau_pos_pct:.1f}% < 75% (need >= 6/8)")
    if coupled_res and coupled_res.get("coupled", {}).get("SUBORDINATE_5"):
        sub5 = coupled_res["coupled"]["SUBORDINATE_5"]
        base_sr = coupled_res["base"]["sharpe"]
        sr_lift = sub5["sharpe"] - base_sr
        base_rej_pct = (sub5["base_displaced_total"] / max(1, base_trades_n)) * 100.0
        if sr_lift <= 0.0:
            reasons.append(f"Era2 SUB5 SR_lift={sr_lift:+.3f} <= 0")
        if base_rej_pct >= 2.0:
            reasons.append(f"base_rej={base_rej_pct:.2f}% >= 2.0%")
        c_e1 = coupled_res.get("corr_vs_e1_all_days")
        if c_e1 is not None and c_e1 > 0.30:
            reasons.append(f"corr_vs_e1={c_e1:+.4f} > 0.30")
    else:
        reasons.append("No coupled SUBORDINATE_5 result")
    return ("SURVIVE_TO_PHASE2" if not reasons else "FAST_FAIL"), reasons


def main() -> None:
    ap = argparse.ArgumentParser(description="Wave 2 Phase-1 Era-2 Discovery Runner (H-S3-4 K=11, H-S3-5 K=12)")
    ap.add_argument("--data-dir", required=True, help="Path to Apex_v80_Sleeve_Research_Kit")
    ap.add_argument("--out-dir", required=True, help="Directory to write Phase-1 JSON & CSV outputs")
    ap.add_argument("--boot-iters", type=int, default=10_000, help="Bootstrap iterations for G5")
    args = ap.parse_args()

    t0 = time.time()
    os.makedirs(args.out_dir, exist_ok=True)

    # Pre-registration SHA-256 verification
    prereg_path = os.path.join(os.path.dirname(os.path.dirname(SCRIPT_DIR)), "docs", "research", "2026-12-30-sleeve3-wave2-preregistration.md")
    prereg_sha = hashlib.sha256(open(prereg_path, "rb").read()).hexdigest() if os.path.exists(prereg_path) else "MISSING"

    # Strictly Era 2: 2024-12-01 .. 2026-12-01 (warmup from 2024-06-01 ONLY for EMA480(1h)/EMA50(1D)/RSI14(4h))
    warmup_start_ms = parse_iso_ms("2024-06-01T00:00:00Z")
    era2_start_ms = parse_iso_ms("2024-12-01T00:00:00Z")
    era2_end_ms = parse_iso_ms("2026-12-01T00:00:00Z")

    p_base = os.path.join(args.data_dir, "01_V80_LEAN_Baseline_Performance")
    p_panel = os.path.join(args.data_dir, "02_Market_Regime_And_Universe_Panels")
    p_db = os.path.join(args.data_dir, "03_Raw_Market_Databases_SQLite")

    print("=" * 96, flush=True)
    print(f"[WAVE 2 | PHASE 1] STRICTLY ERA 2 ONLY (2024-12-01..2026-12-01) — Era 1 OOS & Era 0 SEALED!", flush=True)
    print(f"[PREREG SHA256]    {prereg_sha}", flush=True)
    print("=" * 96, flush=True)

    specs = load_specs(os.path.join(p_panel, "bybit_instrument_specs_pit48m.csv"))
    pit_schedule = load_pit_schedule(os.path.join(p_panel, "pit40_monthly_schedule_48m.csv"))
    majors = ("BTCUSDT", "ETHUSDT", "SOLUSDT")

    regime_4h = load_regime_4h(os.path.join(p_panel, "market_regime_4h_panel_48m.csv.gz"), era2_start_ms, era2_end_ms)
    all40_1d_era2 = load_00utc_all40_by_date(os.path.join(p_panel, "market_regime_1d_panel_48m.csv"), era_filter="ERA2_2024_2026")
    funding = load_funding_series(os.path.join(p_panel, "funding_rates_pit_symbols_48m.csv.gz"), warmup_start_ms, era2_end_ms + 10 * DAY_MS)

    pit_db = os.path.join(p_db, "research_pit_48m.sqlite")
    btc_bars_1h = load_1h_ohlcv_from_sqlite(pit_db, "BTCUSDT", warmup_start_ms, era2_end_ms + 2 * DAY_MS)
    bars4h = load_4h_ohlcv_from_sqlite(pit_db, majors, warmup_start_ms, era2_end_ms + 10 * DAY_MS)
    bars1d = load_1d_ohlcv_from_sqlite(pit_db, majors, warmup_start_ms, era2_end_ms + 10 * DAY_MS)
    reader15m = Micro15mReader(os.path.join(p_db, "bybit_micro_pit48m_15m.sqlite"))

    btc_daily_by_date = {
        datetime.datetime.fromtimestamp(b.open_time_ms / 1000, datetime.timezone.utc).strftime("%Y-%m-%d"): b
        for b in bars1d["BTCUSDT"]
    }

    base_rows_by_preset = {
        "C1_VIP0_BASE": load_base_daily_csv(os.path.join(p_base, "v80_lean_daily_returns_48m_c1.csv"), era_filter="ERA2_2024_2026"),
        "C2_POST_CASCADE": load_base_daily_csv(os.path.join(p_base, "v80_lean_daily_returns_48m_c2.csv"), era_filter="ERA2_2024_2026"),
        "C1_MAKER_TAKER_REALISTIC": load_base_daily_csv(os.path.join(p_base, "v80_lean_daily_returns_48m_realistic.csv"), era_filter="ERA2_2024_2026"),
    }
    base_trades_c1_era2 = load_base_perp_events(os.path.join(p_base, "v80_lean_trades_48m_c1.csv"), era_filter="ERA2_2024_2026")
    dates_era2 = [r["date_utc"] for r in base_rows_by_preset["C1_VIP0_BASE"]]
    era2_base_daily_csv, era2_base_trades_csv = slice_base_csvs_for_era2(args.data_dir, args.out_dir)

    print(
        f"[LOAD] {len(dates_era2)} Era-2 days ({dates_era2[0]}..{dates_era2[-1]}), "
        f"{len(base_trades_c1_era2)} base C1 trades, {len(btc_bars_1h)} BTC 1h bars in {time.time() - t0:.1f}s",
        flush=True,
    )

    # ------------------------------------------------------------------
    # GATE 0 (DRY): $700 vs $2,000 Majors Lot-Step Feasibility Table
    # ------------------------------------------------------------------
    price_quantiles = {
        sym: compute_price_quantiles(bars1d[sym], era2_start_ms, era2_end_ms)
        for sym in majors
    }
    gate0_lot = compute_gate0_lot_step_table(specs, price_quantiles)
    print("\n--- GATE 0 (DRY): $700 vs $2,000 BYBIT LINEAR PERP LOT-STEP AUDIT (ERA 2 PRICES) ---", flush=True)
    for sym in majors:
        g = gate0_lot[sym]
        q700 = g["by_equity"]["700"]
        q2000 = g["by_equity"]["2000"]
        hl_note = f" | HL $700 p90 maxSL={g['hyperliquid_700_max_sl_pct_at_p90']}%" if "hyperliquid_700_max_sl_pct_at_p90" in g else ""
        print(
            f"  {sym:8s} (minQty={g['min_qty']}, p50=${g['price_p50']:,.1f}, p90=${g['price_p90']:,.1f}, max=${g['price_max']:,.1f}): "
            f"$700 maxSL p50={q700['p50']['max_feasible_sl_pct']:.2f}% / p90={q700['p90']['max_feasible_sl_pct']:.2f}% / max={q700['max']['max_feasible_sl_pct']:.2f}% | "
            f"$2000 maxSL p90={q2000['p90']['max_feasible_sl_pct']:.2f}%{hl_note}",
            flush=True,
        )

    # ------------------------------------------------------------------
    # H-S3-4 (K=11): REGIME-SWITCHED 1x BTC SPOT BULL-CORE OVERLAY
    # ------------------------------------------------------------------
    print("\n==================== H-S3-4 (K=11) — 1x BTC SPOT BULL-CORE OVERLAY (ERA 2) ====================", flush=True)
    hs3_4_res = run_hs3_4_evaluation(
        dates_utc=dates_era2,
        btc_daily_by_date=btc_daily_by_date,
        btc_bars_1h=btc_bars_1h,
        all40_by_date=all40_1d_era2,
        base_rows_by_preset=base_rows_by_preset,
        base_trades_c1=base_trades_c1_era2,
        trial_k=11,
        boot_iters=args.boot_iters,
        run_plateau=True,
    )
    hs3_4_verdict, hs3_4_reasons = check_hs3_4_phase1_gate(hs3_4_res)
    hs3_4_res["phase1_verdict"] = hs3_4_verdict
    hs3_4_res["phase1_fail_reasons"] = hs3_4_reasons

    for preset_id in ("C1_VIP0_BASE", "C2_POST_CASCADE", "C1_MAKER_TAKER_REALISTIC"):
        for eq_s in ("2000", "700"):
            e = hs3_4_res["presets"][preset_id][eq_s]
            b, r, bh = e["base"], e["regime"], e["buy_and_hold"]
            sp = r["spot_standalone"]
            print(
                f"  [{preset_id:24s} ${eq_s:4s}] "
                f"BASE: SR={b['sharpe']:.3f} DD={b['max_dd_pct']:.2f}% UW={b['max_uw_days']:3d}d Calmar={b['calmar']:.2f} G5={b['g5_dd25_pct']:.2f}% | "
                f"H-S3-4: SR={r['sharpe']:.3f} ({e['sr_lift_vs_base']:+.3f}) DD={r['max_dd_pct']:.2f}% UW={r['max_uw_days']:3d}d Calmar={r['calmar']:.2f} G5={r['g5_dd25_pct']:.2f}% MBlk={r['uta_margin_audit']['margin_blocks']} FreeMin={r['uta_margin_audit']['min_free_usdt_pct_eq']}% | "
                f"B&H30: SR={bh['sharpe']:.3f} DD={bh['max_dd_pct']:.2f}% UW={bh['max_uw_days']:3d}d Calmar={bh['calmar']:.2f}",
                flush=True,
            )
            if preset_id == "C1_VIP0_BASE" and eq_s == "2000":
                s4 = e["regime_shared_4r_stress"]
                print(
                    f"    Spot Standalone: n={sp['n_roundtrips']} ({sp['trades_per_year']}/yr, avgHold={sp['avg_hold_days']}d, inMkt={sp['time_in_market_pct']}%) | "
                    f"Ret={sp['total_return_pct']:+.2f}% NetR={sp['net_port_r']:+.2f}R PF={sp['pf']:.3f} WR={sp['win_rate_pct']}% exTop3={sp['ex_top3_net_r']:+.2f}R | "
                    f"Corr(all/dd5/bull)={e['corr_regime_vs_base']['corr_all']}/{e['corr_regime_vs_base']['corr_dd5']}/{e['corr_regime_vs_base']['corr_bull']}",
                    flush=True,
                )
                print(
                    f"    SHARED_4R Stress: SR={s4['sharpe']:.3f} DD={s4['max_dd_pct']:.2f}% base_rej_24h={s4['base_rejected_safe04_24h']} dispR={s4['base_displaced_r']:+.2f}R",
                    flush=True,
                )
    plat4 = hs3_4_res["plateau"]
    print(
        f"  Plateau (±20% 2D box): full_pass={plat4['n_full_pass']}/{plat4['n_total']} ({plat4['full_pass_pct']}%) | "
        f"beats_sr_and_pos={plat4['n_beats_sr_and_pos']}/{plat4['n_total']} ({plat4['beats_sr_pct']}%)",
        flush=True,
    )
    for nb in plat4["neighbors"]:
        print(
            f"    {nb['label']:18s}: SR={nb['coupled_sharpe']:.3f} ({nb['sr_lift']:+.3f}) DD={nb['coupled_max_dd_pct']:.2f}% "
            f"Calmar={nb['coupled_calmar']:.2f} SpotRet={nb['spot_ret_pct']:+.2f}% tr/yr={nb['trades_per_year']:.1f} pass={nb['full_pass']}",
            flush=True,
        )
    print(f"  >>> H-S3-4 PHASE-1 VERDICT: {hs3_4_verdict} | reasons={hs3_4_reasons}", flush=True)

    # ------------------------------------------------------------------
    # H-S3-5 (K=12): MAJORS-ONLY SLOW PULLBACK (BTC / ETH / SOL)
    # ------------------------------------------------------------------
    print("\n==================== H-S3-5 (K=12) — MAJORS-ONLY SLOW PULLBACK (ERA 2) ====================", flush=True)
    ts_grid = [ts for ts in sorted(regime_4h.keys()) if era2_start_ms <= ts < era2_end_ms]

    # Hyperliquid spec clone for informative $700 reference (0.00001 BTC minQty)
    specs_hl = dict(specs)
    btc_sp = specs["BTCUSDT"]
    specs_hl["BTCUSDT"] = InstrumentSpec(
        symbol="BTCUSDT",
        min_qty=0.00001,
        qty_step=0.00001,
        tick_size=btc_sp.tick_size,
        min_notional_usd=10.0,
        max_leverage=btc_sp.max_leverage,
        delivery_time_ms=btc_sp.delivery_time_ms,
    )

    hs3_5_modes: dict = {}
    trades_by_mode: Dict[str, List[dict]] = {}
    for mode in ("POST_ONLY", "IOC_LIMIT"):
        trs_2k, m_2k = run_hs3_5_standalone(
            ts_grid=ts_grid,
            pit_schedule=pit_schedule,
            bars4h=bars4h,
            bars1d=bars1d,
            regime_4h=regime_4h,
            funding=funding,
            specs=specs,
            reader15m=reader15m,
            params=DEFAULT_HS3_5_PARAMS,
            entry_mode=mode,
            equity_usd=2000.0,
            s3_max_slots=1,
            compute_wmiss=(mode == "POST_ONLY"),
            compute_uncond_drift=(mode == "IOC_LIMIT"),
        )
        _, m_700 = run_hs3_5_standalone(
            ts_grid=ts_grid,
            pit_schedule=pit_schedule,
            bars4h=bars4h,
            bars1d=bars1d,
            regime_4h=regime_4h,
            funding=funding,
            specs=specs,
            reader15m=reader15m,
            params=DEFAULT_HS3_5_PARAMS,
            entry_mode=mode,
            equity_usd=700.0,
            s3_max_slots=1,
        )
        _, m_700_eth_sol = run_hs3_5_standalone(
            ts_grid=ts_grid,
            pit_schedule=pit_schedule,
            bars4h=bars4h,
            bars1d=bars1d,
            regime_4h=regime_4h,
            funding=funding,
            specs=specs,
            reader15m=reader15m,
            params={**DEFAULT_HS3_5_PARAMS, "majors": ("ETHUSDT", "SOLUSDT")},
            entry_mode=mode,
            equity_usd=700.0,
            s3_max_slots=1,
        )
        _, m_700_hl = run_hs3_5_standalone(
            ts_grid=ts_grid,
            pit_schedule=pit_schedule,
            bars4h=bars4h,
            bars1d=bars1d,
            regime_4h=regime_4h,
            funding=funding,
            specs=specs_hl,
            reader15m=reader15m,
            params=DEFAULT_HS3_5_PARAMS,
            entry_mode=mode,
            equity_usd=700.0,
            s3_max_slots=1,
        )
        trades_by_mode[mode] = trs_2k
        hs3_5_modes[mode] = {
            "eq_2000": m_2k,
            "eq_700_bybit_all3": m_700,
            "eq_700_bybit_eth_sol": m_700_eth_sol,
            "eq_700_hyperliquid_all3": m_700_hl,
        }
        c1 = m_2k["C1_VIP0_BASE"]
        c2 = m_2k["C2_POST_CASCADE"]
        rl = m_2k["C1_MAKER_TAKER_REALISTIC"]
        c1_700 = m_700["C1_VIP0_BASE"]
        c1_700_es = m_700_eth_sol["C1_VIP0_BASE"]
        c1_700_hl = m_700_hl["C1_VIP0_BASE"]
        print(
            f"  [{mode:9s}] $2000 C1: n={c1['n']}/{c1['total_signals']} (fill={c1['fill_rate_pct']}%, drop={c1['lot_drop_pct']}%, avgHold={m_2k['avg_hold_hours']}h) | "
            f"NetR={c1['net_port_r']:+.2f}R (Avg={c1['avg_port_r']:+.4f}R, PF={c1['pf']:.3f}, WR={c1['win_rate_pct']}%, exTop3={c1['ex_top3_net_r']:+.2f}R) | "
            f"Gross={c1['gross_price_r']:+.2f} Fee={c1['fee_slip_r']:+.2f} Fund={c1['funding_r']:+.2f} | "
            f"C2={c2['net_port_r']:+.2f}R (PF={c2['pf']:.3f}) | REAL={rl['net_port_r']:+.2f}R",
            flush=True,
        )
        print(
            f"              $700 All3: n={c1_700['n']} (lotDrop={c1_700['lot_drops']}/{c1_700['n'] + c1_700['lot_drops']} = {c1_700['lot_drop_pct']}%, NetR={c1_700['net_port_r']:+.2f}R) | "
            f"$700 ETH/SOL: n={c1_700_es['n']} (drop={c1_700_es['lot_drop_pct']}%, NetR={c1_700_es['net_port_r']:+.2f}R) | "
            f"$700 HL All3: n={c1_700_hl['n']} (drop={c1_700_hl['lot_drop_pct']}%, NetR={c1_700_hl['net_port_r']:+.2f}R)",
            flush=True,
        )
        if m_2k["wmiss"]:
            print(f"              WMiss (POST_ONLY): {m_2k['wmiss']}", flush=True)
        print(f"              BySymbol ($2000): {m_2k['by_symbol']}", flush=True)
        if m_2k["uncond_drift_0bp"]:
            print(f"              Uncond 0bp Drift: {m_2k['uncond_drift_0bp']}", flush=True)

    # Pick better of POST_ONLY vs IOC_LIMIT on C1 NetR for plateau & coupling
    best_mode = max(
        ("POST_ONLY", "IOC_LIMIT"),
        key=lambda m: hs3_5_modes[m]["eq_2000"]["C1_VIP0_BASE"]["net_port_r"],
    )
    best_c1 = hs3_5_modes[best_mode]["eq_2000"]["C1_VIP0_BASE"]
    best_trades = trades_by_mode[best_mode]

    # 8-neighbor ±20% plateau on best_mode
    plateau_deltas_5 = [
        ("ema_1d_-20% (40)", {"ema_daily_period": 40}),
        ("ema_1d_+20% (60)", {"ema_daily_period": 60}),
        ("rsi_os_-20% (28)", {"rsi_oversold_4h": 28.0}),
        ("rsi_os_+20% (42)", {"rsi_oversold_4h": 42.0}),
        ("sl_mult_-20% (1.6)", {"sl_atr_mult": 1.6}),
        ("sl_mult_+20% (2.4)", {"sl_atr_mult": 2.4}),
        ("ts_h_-20% (76h)", {"time_stop_hours": 76}),
        ("ts_h_+20% (116h)", {"time_stop_hours": 116}),
    ]
    plat5_rows = []
    for label, delta in plateau_deltas_5:
        p_nb = {**DEFAULT_HS3_5_PARAMS, **delta}
        _, m_nb = run_hs3_5_standalone(
            ts_grid=ts_grid,
            pit_schedule=pit_schedule,
            bars4h=bars4h,
            bars1d=bars1d,
            regime_4h=regime_4h,
            funding=funding,
            specs=specs,
            reader15m=reader15m,
            params=p_nb,
            entry_mode=best_mode,
            equity_usd=2000.0,
            s3_max_slots=1,
        )
        c1_nb = m_nb["C1_VIP0_BASE"]
        plat5_rows.append({
            "label": label,
            "n": c1_nb["n"],
            "net_port_r": c1_nb["net_port_r"],
            "pf": c1_nb["pf"],
            "ex_top3_net_r": c1_nb["ex_top3_net_r"],
            "positive": c1_nb["net_port_r"] > 0.0,
            "pos_and_extop3": c1_nb["net_port_r"] > 0.0 and c1_nb["ex_top3_net_r"] > 0.0,
        })
    plat5_pos = sum(1 for x in plat5_rows if x["positive"])
    plat5_pos_pct = round(plat5_pos / len(plat5_rows) * 100.0, 1)
    print(f"  Plateau ({best_mode}): {plat5_pos}/{len(plat5_rows)} ({plat5_pos_pct}%) NetR > 0", flush=True)
    for nb in plat5_rows:
        print(
            f"    {nb['label']:20s}: n={nb['n']:3d} NetR={nb['net_port_r']:+6.2f}R PF={nb['pf']:.3f} exTop3={nb['ex_top3_net_r']:+6.2f}R",
            flush=True,
        )

    coupled_5 = None
    if best_trades:
        coupled_5 = run_coupled_evaluator_v2(
            base_daily_csv=era2_base_daily_csv,
            base_trades_csv=era2_base_trades_csv,
            cand_trades=best_trades,
            preset_id="C1_VIP0_BASE",
            trial_k=12,
            s3_max_slots=1,
            s3_max_same_dir=1,
            boot_iters=2000,
        )
        sub5 = coupled_5["coupled"]["SUBORDINATE_5"]
        base_m = coupled_5["base"]
        print(
            f"  Coupled SUB5 ({best_mode}, s3_max_slots=1): "
            f"Base SR={base_m['sharpe']:.3f} DD={base_m['max_dd_pct']:.2f}% UW={base_m['max_uw_days']}d | "
            f"Combo SR={sub5['sharpe']:.3f} ({sub5['sharpe'] - base_m['sharpe']:+.3f}) DD={sub5['max_dd_pct']:.2f}% UW={sub5['max_uw_days']}d | "
            f"S3Acc={sub5['accepted_s3_trades']}/{sub5['cand_total_trades']} S3NetR={sub5['s3_accepted_net_r']:+.2f}R BaseDisp={sub5['base_displaced_total']} | "
            f"Corr(E1_all/E1_L)={coupled_5['corr_vs_e1_all_days']}/{coupled_5['corr_vs_e1_long_days']} | "
            f"E1MajorOverlap={coupled_5['e1_major_inv03_overlap_count']} ({coupled_5['e1_major_inv03_overlap_pct']}%)",
            flush=True,
        )

    hs3_5_verdict, hs3_5_reasons = check_hs3_5_phase1_gate(
        best_c1=best_c1,
        plateau_pos_pct=plat5_pos_pct,
        coupled_res=coupled_5,
        base_trades_n=len(base_trades_c1_era2),
    )
    print(f"  >>> H-S3-5 PHASE-1 VERDICT: {hs3_5_verdict} | reasons={hs3_5_reasons}", flush=True)

    reader15m.close()

    full_results = {
        "phase": "PHASE_1_ERA2_ONLY",
        "window": "ERA2_2024_2026 (2024-12-01..2026-12-01)",
        "prereg_sha256": prereg_sha,
        "era1_era0_sealed": True,
        "gate0_majors_lot_step": gate0_lot,
        "H_S3_4": hs3_4_res,
        "H_S3_5": {
            "best_mode": best_mode,
            "entry_modes": hs3_5_modes,
            "plateau": {
                "neighbors": plat5_rows,
                "n_pos": plat5_pos,
                "pos_pct": plat5_pos_pct,
            },
            "coupled_era2_c1": coupled_5,
            "phase1_verdict": hs3_5_verdict,
            "phase1_fail_reasons": hs3_5_reasons,
        },
        "elapsed_sec": round(time.time() - t0, 1),
    }

    out_json = os.path.join(args.out_dir, "wave2_phase1_era2_results.json")
    with open(out_json, "w", encoding="utf-8") as f:
        json.dump(full_results, f, indent=2)
    print(f"\n[DONE] Phase-1 results written to {out_json} in {full_results['elapsed_sec']}s", flush=True)


if __name__ == "__main__":
    main()
