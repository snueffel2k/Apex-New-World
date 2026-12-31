#!/usr/bin/env python3
"""
Apex v8.0-LEAN — Wave-3 Gate-0 Precheck Runner: Block C (H-S3-2 & H-S3-3) & Block D2/D3
========================================================================================
- Block C1: H-S3-2 Leverage-Washout Snapback — 15m short horizons (+2h..+24h),
            OI-drop & basis quantile monotony, Bybit VIP-0 (24bp) vs Hyperliquid (6-12bp).
            STRICTLY Era 2 (2024-12-01..2026-11-30).
- Block C2: H-S3-3 Same-Coin Cash-&-Carry (1x Spot Long + 1x Perp Short) dry Gate-0
            feasibility on Era 2 funding rates with 2x capital lockup & UTA margin audit.
- Block D2: Pure v8.0-LEAN risk-budget headroom curve (0.50%, 0.60%, 0.65%, 0.75%) on
            Era 2 & canonical 48M CSVs ($700 & $2,000, C1 & C2, 0 new strategy parameters).
- Block D3: Causal market anatomy of the 2 Era-2 droughts (2025-02..08 & 2026-06..11).
"""

from __future__ import annotations

import argparse
import collections
import csv
import gzip
import json
import math
import os
import sqlite3
import sys
from typing import Dict, List, Optional, Sequence, Tuple

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from run_wave1_discovery import (
    load_4h_ohlcv_from_sqlite,
    load_funding_series,
    load_micro_4h,
    load_pit_schedule,
    load_regime_4h,
    load_specs,
    parse_iso_ms,
)
from sleeve_evaluation_template import profit_factor
from wave1_signals import (
    DAY_MS,
    FOUR_H_MS,
    ONE_H_MS,
    DEFAULT_HS3_2_PARAMS,
    OhlcvBar,
    causal_funding_snapshot,
    compute_wilder_atr_at,
    evaluate_hs3_2_at_close,
    find_last_closed_idx,
    find_last_closed_micro_idx,
)
from wave3_gate0_lib import (
    BYBIT_VIP0_ALTS_RT_BPS,
    HL_ALTS_RT_BPS,
    HL_MAJORS_RT_BPS,
    ScaledTradeRecord,
    classify_drought_market_anatomy_causal,
    date_str_to_ms,
    ms_to_date_str,
    percentile,
    simulate_risk_scaling_on_daily_series,
    simulate_risk_scaling_on_trades,
    simulate_same_coin_cash_and_carry_episodes,
    summarize_dist,
)

ERA2_START_DATE = "2024-12-01"
ERA2_END_DATE = "2026-11-30"
ERA2_START_MS = date_str_to_ms("2024-12-01")
ERA2_END_MS = date_str_to_ms("2026-12-01")
FIFTEEN_M_MS = 900_000


def measure_15m_horizons(
    conn: sqlite3.Connection,
    symbol: str,
    signal_ts_ms: int,
    entry_px: float,
    delivery_ms: int,
    funding_ser,
    horizons_h: Sequence[int] = (2, 4, 6, 12, 24),
) -> Dict[int, Optional[Dict[str, float]]]:
    """
    Query strictly post-entry 15m bars (`open_time >= signal_ts_ms`) from `bybit_micro_pit48m_15m.sqlite`
    and compute raw 0bp returns, intrabar MFE/MAE, and real funding bps for each horizon in `horizons_h`.
    """
    max_h = max(horizons_h)
    max_end = signal_ts_ms + max_h * ONE_H_MS
    rows = conn.execute(
        """
        SELECT open_time, open, high, low, close
        FROM micro_klines_15m
        WHERE symbol = ? AND open_time >= ? AND open_time < ?
        ORDER BY open_time
        """,
        (symbol, signal_ts_ms, max_end),
    ).fetchall()
    if not rows or entry_px <= 0:
        return {h: None for h in horizons_h}

    out: Dict[int, Optional[Dict[str, float]]] = {}
    for h in horizons_h:
        target_end = signal_ts_ms + h * ONE_H_MS
        delisted = delivery_ms > 0 and delivery_ms <= target_end
        eff_end = min(target_end, delivery_ms) if delisted else target_end
        sub = [r for r in rows if r[0] < eff_end]
        if not sub:
            out[h] = None
            continue
        last_close_ts = sub[-1][0] + FIFTEEN_M_MS
        if not delisted and last_close_ts < target_end - FIFTEEN_M_MS:
            out[h] = None
            continue
        exit_px = float(sub[-1][4])
        max_hi = max(float(r[2]) for r in sub)
        min_lo = min(float(r[3]) for r in sub)
        ret_pct = (exit_px / entry_px - 1.0) * 100.0
        mfe_pct = max(0.0, (max_hi / entry_px - 1.0) * 100.0)
        mae_abs_pct = abs(min(0.0, (min_lo / entry_px - 1.0) * 100.0))
        fund_bps = 0.0
        if funding_ser is not None and funding_ser.ts_ms:
            import bisect
            i0 = bisect.bisect_right(funding_ser.ts_ms, signal_ts_ms)
            i1 = bisect.bisect_right(funding_ser.ts_ms, min(last_close_ts, eff_end))
            for k in range(i0, i1):
                fund_bps += -funding_ser.rates[k] * 10_000.0
        out[h] = {
            "ret_pct": ret_pct,
            "mfe_pct": mfe_pct,
            "mae_abs_pct": mae_abs_pct,
            "funding_bps": fund_bps,
        }
    return out


def run_block_c1_hs3_2(kit_dir: str) -> dict:
    print("\n=== RUNNING BLOCK C1: H-S3-2 Short-Horizon (15m) & Hyperliquid Fee Check (Era 2) ===")
    pit_by_month = load_pit_schedule(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/pit40_monthly_schedule_48m.csv")
    specs = load_specs(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/bybit_instrument_specs_pit48m.csv")
    delivery_ms = {s: sp.delivery_time_ms for s, sp in specs.items()}

    # Era-2 PIT-40 symbols union
    era2_syms = set()
    for ym, syms in pit_by_month.items():
        if "2024-12" <= ym <= "2026-11":
            era2_syms.update(syms)

    warmup_ms = ERA2_START_MS - 45 * DAY_MS
    regime_4h = load_regime_4h(
        f"{kit_dir}/02_Market_Regime_And_Universe_Panels/market_regime_4h_panel_48m.csv.gz",
        ERA2_START_MS,
        ERA2_END_MS,
    )
    funding = load_funding_series(
        f"{kit_dir}/02_Market_Regime_And_Universe_Panels/funding_rates_pit_symbols_48m.csv.gz",
        warmup_ms,
        ERA2_END_MS + 2 * DAY_MS,
    )
    bars4h = load_4h_ohlcv_from_sqlite(
        f"{kit_dir}/03_Raw_Market_Databases_SQLite/research_pit_48m.sqlite",
        sorted(era2_syms),
        warmup_ms,
        ERA2_END_MS + 2 * DAY_MS,
    )
    micro4h = load_micro_4h(
        f"{kit_dir}/02_Market_Regime_And_Universe_Panels/microstructure_4h_oi_basis_ratio_pit48m.csv.gz",
        warmup_ms,
        ERA2_END_MS + 2 * DAY_MS,
    )

    mconn = sqlite3.connect(f"file:{kit_dir}/03_Raw_Market_Databases_SQLite/bybit_micro_pit48m_15m.sqlite?mode=ro", uri=True)
    horizons_h = (2, 4, 6, 12, 24)

    # 1. Exact canonical H-S3-2 signals (matching Wave 1 bit-for-bit)
    canonical_events: List[dict] = []
    # 2. Broader washout cohort (same anti-knife/regime/green-bar/M15/PIT40 gates, no OI/basis cutoff)
    #    for true quantile monotony across OI-drop and basis-dislocation buckets!
    broad_events: List[dict] = []

    all_4h_ts = sorted(ts for ts in regime_4h.keys() if ERA2_START_MS <= ts < ERA2_END_MS)
    for ts in all_4h_ts:
        ym = ms_to_date_str(ts)[:7]
        pit_syms = pit_by_month.get(ym, [])
        reg_row = regime_4h.get(ts)
        if not pit_syms or reg_row is None:
            continue

        # Canonical H-S3-2 signals
        sigs = evaluate_hs3_2_at_close(
            signal_ts_ms=ts,
            pit40_symbols=pit_syms,
            bars4h_by_sym=bars4h,
            micro4h_by_sym=micro4h,
            regime_row=reg_row,
            funding_by_sym=funding,
            delivery_ms_by_sym=delivery_ms,
            params=DEFAULT_HS3_2_PARAMS,
        )
        for s in sigs:
            fwd = measure_15m_horizons(
                mconn, s.symbol, ts, s.signal_price, delivery_ms.get(s.symbol, 0), funding.get(s.symbol), horizons_h
            )
            canonical_events.append({
                "symbol": s.symbol,
                "signal_ts_ms": ts,
                "date_utc": ms_to_date_str(ts),
                "score": s.score,
                "oi_chg_24h_pct": s.diagnostics["oi_chg_24h_pct"],
                "premium_avg_bps": s.diagnostics["premium_avg_bps"],
                "sl_dist_pct": s.sl_dist_pct,
                "fwd": fwd,
            })

        # Broad washout monotony scan (only when regime passes all40 > 0.40)
        if reg_row.get("all40_bull_share", 0.0) <= DEFAULT_HS3_2_PARAMS["all40_bull_min"]:
            continue
        for sym in pit_syms:
            d_ms = delivery_ms.get(sym, 0)
            if d_ms > 0 and d_ms <= ts:
                continue
            fs = causal_funding_snapshot(funding.get(sym), ts, avg_days=3)
            if fs is not None and fs[2] is not None and fs[2] <= 120:
                continue
            b_list = bars4h.get(sym)
            m_list = micro4h.get(sym)
            if not b_list or not m_list:
                continue
            idx = find_last_closed_idx(b_list, ts)
            if idx < 180 or b_list[idx].close_time_ms != ts:
                continue
            midx = find_last_closed_micro_idx(m_list, ts)
            if midx < 6 or m_list[midx].close_time_ms != ts:
                continue
            if m_list[midx].close_time_ms - m_list[midx - 6].close_time_ms != 6 * FOUR_H_MS:
                continue
            cb = b_list[idx]
            if cb.close <= cb.open:
                continue
            c30 = b_list[idx - 180].close
            if c30 <= 0 or ((cb.close / c30 - 1.0) * 100.0) <= -25.0:
                continue
            mn = m_list[midx]
            mp = m_list[midx - 6]
            if mn.premium_avg_bps is None or mn.oi_close is None or mp.oi_close is None or mp.oi_close <= 0:
                continue
            if mn.acct_buy_ratio_avg is None or mp.acct_buy_ratio_avg is None:
                continue
            if not (mn.acct_buy_ratio_avg <= 0.65 or (mn.acct_buy_ratio_avg - mp.acct_buy_ratio_avg) <= 0.0):
                continue
            oi_24h = (mn.oi_close / mp.oi_close - 1.0) * 100.0
            prem = mn.premium_avg_bps
            # Only query 15m SQLite if at least mild dislocation (oi <= -4% OR prem <= -2bp) to stay super fast!
            if oi_24h <= -4.0 or prem <= -2.0:
                fwd = measure_15m_horizons(
                    mconn, sym, ts, cb.close, d_ms, funding.get(sym), (6, 12, 24)
                )
                broad_events.append({
                    "symbol": sym,
                    "signal_ts_ms": ts,
                    "oi_chg_24h_pct": oi_24h,
                    "premium_avg_bps": prem,
                    "fwd": fwd,
                })

    mconn.close()

    def dedup_12h(ev_list: Sequence[dict]) -> List[dict]:
        last: Dict[str, int] = {}
        out: List[dict] = []
        for e in sorted(ev_list, key=lambda x: (x["signal_ts_ms"], x["symbol"])):
            if e["signal_ts_ms"] - last.get(e["symbol"], -10**18) >= 12 * ONE_H_MS:
                out.append(e)
                last[e["symbol"]] = e["signal_ts_ms"]
        return out

    canon_dedup = dedup_12h(canonical_events)

    def summarize_hs3_2_horizons(ev_list: Sequence[dict]) -> dict:
        res_h = {}
        for h in horizons_h:
            valid = [e for e in ev_list if e["fwd"].get(h) is not None]
            gross = [e["fwd"][h]["ret_pct"] for e in valid]
            gross_f = [e["fwd"][h]["ret_pct"] + e["fwd"][h]["funding_bps"] / 100.0 for e in valid]
            bybit24 = [g - BYBIT_VIP0_ALTS_RT_BPS / 100.0 for g in gross_f]
            hl12 = [g - HL_ALTS_RT_BPS / 100.0 for g in gross_f]
            hl6 = [g - HL_MAJORS_RT_BPS / 100.0 for g in gross_f]
            mfes = [e["fwd"][h]["mfe_pct"] for e in valid]
            maes = [e["fwd"][h]["mae_abs_pct"] for e in valid]
            res_h[f"+{h}h"] = {
                "n": len(valid),
                "gross_0bp": summarize_dist(gross),
                "gross_pf": round(profit_factor(gross), 3),
                "bybit_24bp": summarize_dist(bybit24),
                "bybit_24bp_pf": round(profit_factor(bybit24), 3),
                "hl_12bp": summarize_dist(hl12),
                "hl_12bp_pf": round(profit_factor(hl12), 3),
                "hl_6bp": summarize_dist(hl6),
                "hl_6bp_pf": round(profit_factor(hl6), 3),
                "mfe_pct": summarize_dist(mfes),
                "mae_abs_pct": summarize_dist(maes),
            }
        return res_h

    # Quantile monotony inside canonical H-S3-2 by washout score (tertiles/quartiles)
    score_sorted = sorted(canonical_events, key=lambda e: e["score"])
    n_c = len(score_sorted)
    q_size = max(1, n_c // 4)
    canon_score_quartiles = {}
    for qi in range(4):
        lo = qi * q_size
        hi = (qi + 1) * q_size if qi < 3 else n_c
        sub = score_sorted[lo:hi]
        s_min = round(sub[0]["score"], 2) if sub else 0
        s_max = round(sub[-1]["score"], 2) if sub else 0
        canon_score_quartiles[f"Q{qi+1}_[{s_min}..{s_max}]"] = {
            "n": len(sub),
            "+6h_gross": summarize_dist([e["fwd"][6]["ret_pct"] for e in sub if e["fwd"][6] is not None]),
            "+12h_gross": summarize_dist([e["fwd"][12]["ret_pct"] for e in sub if e["fwd"][12] is not None]),
            "+24h_gross": summarize_dist([e["fwd"][24]["ret_pct"] for e in sub if e["fwd"][24] is not None]),
        }

    # Broad OI-drop buckets (conditional on basis <= -5 bps)
    oi_buckets = {}
    for label, pred in (
        ("lt_-12%", lambda v: v < -12.0),
        ("-12%..-8%", lambda v: -12.0 <= v < -8.0),
        ("-8%..-4%", lambda v: -8.0 <= v < -4.0),
        ("-4%..0%", lambda v: -4.0 <= v < 0.0),
        ("ge_0%", lambda v: v >= 0.0),
    ):
        sub = [e for e in broad_events if e["premium_avg_bps"] <= -5.0 and pred(e["oi_chg_24h_pct"])]
        oi_buckets[label] = {
            "n": len(sub),
            "+6h": summarize_dist([e["fwd"][6]["ret_pct"] for e in sub if e["fwd"].get(6) is not None]),
            "+12h": summarize_dist([e["fwd"][12]["ret_pct"] for e in sub if e["fwd"].get(12) is not None]),
            "+24h": summarize_dist([e["fwd"][24]["ret_pct"] for e in sub if e["fwd"].get(24) is not None]),
        }

    # Broad Basis-dislocation buckets (conditional on OI drop <= -8%)
    basis_buckets = {}
    for label, pred in (
        ("lt_-15bp", lambda v: v < -15.0),
        ("-15..-10bp", lambda v: -15.0 <= v < -10.0),
        ("-10..-5bp", lambda v: -10.0 <= v < -5.0),
        ("-5..0bp", lambda v: -5.0 <= v < 0.0),
        ("ge_0bp", lambda v: v >= 0.0),
    ):
        sub = [e for e in broad_events if e["oi_chg_24h_pct"] <= -8.0 and pred(e["premium_avg_bps"])]
        basis_buckets[label] = {
            "n": len(sub),
            "+6h": summarize_dist([e["fwd"][6]["ret_pct"] for e in sub if e["fwd"].get(6) is not None]),
            "+12h": summarize_dist([e["fwd"][12]["ret_pct"] for e in sub if e["fwd"].get(12) is not None]),
            "+24h": summarize_dist([e["fwd"][24]["ret_pct"] for e in sub if e["fwd"].get(24) is not None]),
        }

    out = {
        "canonical_n_all": len(canonical_events),
        "canonical_n_dedup12h": len(canon_dedup),
        "canonical_all_horizons": summarize_hs3_2_horizons(canonical_events),
        "canonical_dedup12h_horizons": summarize_hs3_2_horizons(canon_dedup),
        "canonical_score_quartiles": canon_score_quartiles,
        "broad_oi_monotony_given_basis_le_m5bp": oi_buckets,
        "broad_basis_monotony_given_oi_le_m8pct": basis_buckets,
    }
    print(f"H-S3-2 Canonical Era-2 signals: all={len(canonical_events)}, dedup12h={len(canon_dedup)}")
    for h_k, v in out["canonical_all_horizons"].items():
        print(f"  {h_k}: gross={v['gross_0bp']['mean']}% (med {v['gross_0bp']['median']}%, PF {v['gross_pf']}) | Bybit24={v['bybit_24bp']['mean']}% (PF {v['bybit_24bp_pf']}) | HL12={v['hl_12bp']['mean']}% (PF {v['hl_12bp_pf']}) | HL6={v['hl_6bp']['mean']}% (PF {v['hl_6bp_pf']})")
    return out


def run_block_c2_hs3_3(kit_dir: str) -> dict:
    print("\n=== RUNNING BLOCK C2: H-S3-3 Same-Coin Cash-&-Carry Dry Feasibility (Era 2) ===")
    pit_by_month = {k: set(v) for k, v in load_pit_schedule(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/pit40_monthly_schedule_48m.csv").items()}
    specs = load_specs(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/bybit_instrument_specs_pit48m.csv")
    delivery_ms = {s: sp.delivery_time_ms for s, sp in specs.items()}
    funding = load_funding_series(
        f"{kit_dir}/02_Market_Regime_And_Universe_Panels/funding_rates_pit_symbols_48m.csv.gz",
        ERA2_START_MS - 10 * DAY_MS,
        ERA2_END_MS + 2 * DAY_MS,
    )

    grid = {}
    for trig in ("AVG_3D", "SINGLE_8H"):
        for ent in (3.0, 5.0):
            for ex in (1.0, 0.0):
                key = f"{trig}_ent{int(ent)}bp_ex{int(ex)}bp"
                ep_res = simulate_same_coin_cash_and_carry_episodes(
                    funding_by_sym=funding,
                    pit40_by_ym=pit_by_month,
                    delivery_ms_by_sym=delivery_ms,
                    start_ms=ERA2_START_MS,
                    end_ms=ERA2_END_MS,
                    entry_threshold_bps_8h=ent,
                    exit_threshold_bps_8h=ex,
                    trigger_mode=trig,
                    rt_fee_bps=27.5,
                )
                # Compute multi-slot upper bound (up to 3 concurrent coins splitting carry budget equally)
                # AND portfolio impact for $700 and $2,000 at 30% and 50% allocated equity (2x lockup!)
                eps_sorted = sorted(ep_res["episodes"], key=lambda e: (e["entry_date"], -e["entry_sig_bps_8h"], e["symbol"]))
                years = 2.0

                def sim_k_slots(k_slots: int) -> dict:
                    slot_free = [""] * k_slots
                    taken = []
                    active_syms: Dict[str, str] = {}
                    for ep in eps_sorted:
                        # Clean expired symbols
                        active_syms = {s: ex_d for s, ex_d in active_syms.items() if ex_d > ep["entry_date"]}
                        if ep["symbol"] in active_syms:
                            continue
                        free_idx = next((i for i, f_d in enumerate(slot_free) if ep["entry_date"] >= f_d), None)
                        if free_idx is not None:
                            slot_free[free_idx] = ep["exit_date"]
                            active_syms[ep["symbol"]] = ep["exit_date"]
                            taken.append(ep)
                    # Each slot gets (1/k_slots) of carry capital, and 2x lockup -> notional = 0.5 / k_slots of carry capital
                    tot_net_bps_per_slot = sum(e["net_carry_bps"] for e in taken) / k_slots
                    tot_gross_bps_per_slot = sum(e["gross_carry_bps"] for e in taken) / k_slots
                    ann_on_carry_cap_pct = (tot_net_bps_per_slot * 0.5 / 100.0) / years
                    return {
                        "n_episodes": len(taken),
                        "gross_bps_avg_slot": round(tot_gross_bps_per_slot, 2),
                        "net_bps_avg_slot": round(tot_net_bps_per_slot, 2),
                        "ann_ret_on_locked_carry_cap_pct": round(ann_on_carry_cap_pct, 3),
                        # Portfolio return & annual R (1R = 0.5% equity) at 30% & 50% equity allocation
                        "port_ann_ret_at_30pct_alloc_pct": round(ann_on_carry_cap_pct * 0.30, 3),
                        "port_ann_r_at_30pct_alloc": round((ann_on_carry_cap_pct * 0.30) / 0.5, 2),
                        "port_ann_ret_at_50pct_alloc_pct": round(ann_on_carry_cap_pct * 0.50, 3),
                        "port_ann_r_at_50pct_alloc": round((ann_on_carry_cap_pct * 0.50) / 0.5, 2),
                        "usd_per_yr_700_at_50pct": round(700.0 * (ann_on_carry_cap_pct * 0.50 / 100.0), 2),
                        "usd_per_yr_2000_at_50pct": round(2000.0 * (ann_on_carry_cap_pct * 0.50 / 100.0), 2),
                    }

                grid[key] = {
                    k: v for k, v in ep_res.items() if k != "episodes"
                }
                grid[key]["slot_1"] = sim_k_slots(1)
                grid[key]["slot_2"] = sim_k_slots(2)
                grid[key]["slot_3"] = sim_k_slots(3)

                print(
                    f"  {key}: eps={ep_res['total_episodes']} medDur={ep_res['median_duration_days']}d "
                    f"medGross={ep_res['median_gross_carry_bps']}bp medNet={ep_res['median_net_carry_bps']}bp "
                    f"| 1-slot annOnCap={grid[key]['slot_1']['ann_ret_on_locked_carry_cap_pct']}% "
                    f"-> @50%Eq: {grid[key]['slot_1']['port_ann_ret_at_50pct_alloc_pct']}%/yr ({grid[key]['slot_1']['port_ann_r_at_50pct_alloc']}R/yr, "
                    f"${grid[key]['slot_1']['usd_per_yr_700_at_50pct']}/yr on $700, ${grid[key]['slot_1']['usd_per_yr_2000_at_50pct']}/yr on $2000)"
                )

    return {"rt_fee_bps": 27.5, "grid": grid}


def run_block_d2_risk_headroom(kit_dir: str) -> dict:
    print("\n=== RUNNING BLOCK D2: v8.0-LEAN Risk-Budget Headroom Curve (0.50% .. 0.75%, 0 new K) ===")
    specs = load_specs(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/bybit_instrument_specs_pit48m.csv")

    # Load canonical 48M trades (C1)
    all_trades: List[ScaledTradeRecord] = []
    with open(f"{kit_dir}/01_V80_LEAN_Baseline_Performance/v80_lean_trades_48m_c1.csv", "r", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            all_trades.append(
                ScaledTradeRecord(
                    trade_id=r["trade_id"],
                    era=r["era"],
                    sleeve=r["sleeve"],
                    symbol=r["symbol"],
                    side=r["side"],
                    opened_at_ms=int(r["opened_at_ms"]),
                    closed_at_ms=int(r["closed_at_ms"]),
                    entry_price=float(r["entry_price"]),
                    sl_dist_pct=float(r["sl_dist_pct"]),
                    leverage=int(float(r["leverage"])),
                    port_r=float(r["portfolio_r"]),
                    raw_realised_pnl_usd=float(r["realised_pnl_usd"]),
                )
            )
    era2_trades = [t for t in all_trades if t.era == "ERA2_2024_2026"]

    def load_daily(path: str) -> Tuple[List[str], List[float], List[str], List[float]]:
        d48, r48, d2, r2 = [], [], [], []
        with open(path, "r", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                d = r["date_utc"][:10]
                v = float(r["daily_return_pct"]) / 100.0
                d48.append(d)
                r48.append(v)
                if r["era"] == "ERA2_2024_2026":
                    d2.append(d)
                    r2.append(v)
        return d48, r48, d2, r2

    d48_c1, r48_c1, d2_c1, r2_c1 = load_daily(f"{kit_dir}/01_V80_LEAN_Baseline_Performance/v80_lean_daily_returns_48m_c1.csv")
    _, r48_c2, _, r2_c2 = load_daily(f"{kit_dir}/01_V80_LEAN_Baseline_Performance/v80_lean_daily_returns_48m_c2.csv")

    risk_grid = (0.50, 0.60, 0.65, 0.75)
    out = {
        "era2_c1_trades": {},
        "full48m_c1_trades": {},
        "era2_c2_daily_scaled": {},
        "full48m_c2_daily_scaled": {},
    }

    for rp in risk_grid:
        k = f"{rp:.2f}%"
        out["era2_c1_trades"][k] = {
            "2000_abs4r": simulate_risk_scaling_on_trades(
                trades=era2_trades, dates_utc=d2_c1, specs_by_sym=specs,
                risk_pct=rp, initial_equity_usd=2000.0, safe04_mode="ABS_4R", enforce_lot_drops=False,
            ),
            "2000_fix2pct": simulate_risk_scaling_on_trades(
                trades=era2_trades, dates_utc=d2_c1, specs_by_sym=specs,
                risk_pct=rp, initial_equity_usd=2000.0, safe04_mode="FIXED_2PCT_EQ", enforce_lot_drops=False,
            ),
            "700_abs4r_enforced": simulate_risk_scaling_on_trades(
                trades=era2_trades, dates_utc=d2_c1, specs_by_sym=specs,
                risk_pct=rp, initial_equity_usd=700.0, safe04_mode="ABS_4R", enforce_lot_drops=True,
            ),
        }
        out["full48m_c1_trades"][k] = {
            "2000_abs4r": simulate_risk_scaling_on_trades(
                trades=all_trades, dates_utc=d48_c1, specs_by_sym=specs,
                risk_pct=rp, initial_equity_usd=2000.0, safe04_mode="ABS_4R", enforce_lot_drops=False,
            ),
            "2000_fix2pct": simulate_risk_scaling_on_trades(
                trades=all_trades, dates_utc=d48_c1, specs_by_sym=specs,
                risk_pct=rp, initial_equity_usd=2000.0, safe04_mode="FIXED_2PCT_EQ", enforce_lot_drops=False,
            ),
            "700_abs4r_enforced": simulate_risk_scaling_on_trades(
                trades=all_trades, dates_utc=d48_c1, specs_by_sym=specs,
                risk_pct=rp, initial_equity_usd=700.0, safe04_mode="ABS_4R", enforce_lot_drops=True,
            ),
        }
        out["era2_c2_daily_scaled"][k] = {
            "2000": simulate_risk_scaling_on_daily_series(daily_ret_dec_base=r2_c2, risk_pct=rp, initial_equity_usd=2000.0),
            "700": simulate_risk_scaling_on_daily_series(daily_ret_dec_base=r2_c2, risk_pct=rp, initial_equity_usd=700.0),
        }
        out["full48m_c2_daily_scaled"][k] = {
            "2000": simulate_risk_scaling_on_daily_series(daily_ret_dec_base=r48_c2, risk_pct=rp, initial_equity_usd=2000.0),
            "700": simulate_risk_scaling_on_daily_series(daily_ret_dec_base=r48_c2, risk_pct=rp, initial_equity_usd=700.0),
        }

        e2 = out["era2_c1_trades"][k]["2000_abs4r"]
        f48 = out["full48m_c1_trades"][k]["2000_abs4r"]
        f48_7 = out["full48m_c1_trades"][k]["700_abs4r_enforced"]
        c2_48 = out["full48m_c2_daily_scaled"][k]["2000"]
        print(
            f"  Risk {k}: Era2 C1 $2k -> ${e2['final_equity_usd']} DD={e2['close_max_dd_pct']}% G5={e2['g5_prob_dd25_pct']}% UW={e2['max_uw_days']}d | "
            f"48M C1 $2k -> ${f48['final_equity_usd']} DD={f48['close_max_dd_pct']}% G5={f48['g5_prob_dd25_pct']}% | "
            f"48M C1 $700 -> ${f48_7['final_equity_usd']} lotDrops={f48_7['lot_drop_pct']}% G5={f48_7['g5_prob_dd25_pct']}% | "
            f"48M C2 $2k -> ${c2_48['final_equity_usd']} DD={c2_48['max_dd_pct']}% G5={c2_48['g5_prob_dd25_pct']}% KS={c2_48['kill_switch_triggered']}"
        )
    return out


def run_block_d3_drought_anatomy(kit_dir: str) -> dict:
    print("\n=== RUNNING BLOCK D3: Market Anatomy of the 2 Era-2 Droughts (Strictly Causal) ===")
    regime_by_date: Dict[str, dict] = {}
    era2_dates: List[str] = []
    with open(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/market_regime_1d_panel_48m.csv", "r", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            d = r["ts_utc"][:10]
            regime_by_date[d] = r
            if r["era"] == "ERA2_2024_2026" and ERA2_START_DATE <= d <= ERA2_END_DATE:
                era2_dates.append(d)

    bars_1d: Dict[str, List[OhlcvBar]] = {"BTCUSDT": [], "ETHUSDT": []}
    with gzip.open(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/ohlcv_1d_pit_symbols_48m.csv.gz", "rt", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            sym = r["symbol"]
            if sym not in bars_1d:
                continue
            if r["date_utc"] < "2024-07-01":
                continue
            ot = int(r["open_time_ms"])
            bars_1d[sym].append(OhlcvBar(ot, ot + DAY_MS, float(r["open"]), float(r["high"]), float(r["low"]), float(r["close"]), float(r["turnover_usd"])))
    for sym in bars_1d:
        bars_1d[sym].sort(key=lambda b: b.open_time_ms)

    windows = (
        ("Drought1_ExactUW_2025-02-06..08-14", "2025-02-06", "2025-08-14"),
        ("Drought2_ExactUW_2026-06-27..11-12", "2026-06-27", "2026-11-12"),
        ("Drought1_FullMonths_2025-02..08", "2025-02-01", "2025-08-31"),
        ("Drought2_FullMonths_2026-06..11", "2026-06-01", "2026-11-30"),
        ("Full_Era2_2024-12..2026-11", "2024-12-01", "2026-11-30"),
    )
    res = classify_drought_market_anatomy_causal(
        btc_bars_1d=bars_1d["BTCUSDT"],
        eth_bars_1d=bars_1d["ETHUSDT"],
        regime_by_date=regime_by_date,
        era2_dates=era2_dates,
        drought_windows=windows,
    )
    print(f"Era-2 btc_rv_7d P33.3 tertile = {res['era2_btc_rv_7d_p33_tertile']}%")
    for w in res["windows"]:
        print(
            f"  {w['label']} ({w['days']}d): BTC={w['btc_period_ret_pct']}% ETH={w['eth_period_ret_pct']}% flips={w['btc_ema50_flips']} | "
            f"(a) Uptrend={w['pct_a_clear_uptrend']}% (both BTC+ETH={w['pct_both_btc_eth_uptrend']}%) | "
            f"(b) LowVolChop={w['pct_b_low_vol_chop']}% (causalP33={w['pct_b_low_vol_chop_causal_p33']}%) | "
            f"(c) Bear/Whipsaw={w['pct_c_bear_whipsaw']}%"
        )
    return res


def main() -> None:
    parser = argparse.ArgumentParser(description="Run Wave-3 Gate-0 Blocks C & D2/D3 (Era 2 ONLY + D2 48M dry scaling)")
    parser.add_argument("--kit-dir", required=True)
    parser.add_argument("--out-json", required=True)
    args = parser.parse_args()

    out = {
        "block_c1_hs3_2": run_block_c1_hs3_2(args.kit_dir),
        "block_c2_hs3_3": run_block_c2_hs3_3(args.kit_dir),
        "block_d2_risk_headroom": run_block_d2_risk_headroom(args.kit_dir),
        "block_d3_drought_anatomy": run_block_d3_drought_anatomy(args.kit_dir),
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out_json)), exist_ok=True)
    with open(args.out_json, "w", encoding="utf-8") as f:
        json.dump(out, f, indent=2)
    print(f"\nSaved Blocks C & D2/D3 JSON to {args.out_json}")


if __name__ == "__main__":
    main()
