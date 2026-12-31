#!/usr/bin/env python3
"""
Apex v8.0-LEAN — Wave-3 Gate-0 Precheck Runner: Block A (K13-B vs K13-C) & Block B (K13-A)
===========================================================================================
STRICT ERA-2 ONLY (`2024-12-01 .. 2026-11-30`, causal warmup prior to 2024-12-01 ONLY for
rolling indicators: 30d Z-score, EMA20, ATR14/20, Donchian-40/60).
Era 1 OOS (`2022-12..2024-11`) and Era 0 (`2021-2022`) are NEVER evaluated!
"""

from __future__ import annotations

import argparse
import collections
import csv
import gzip
import json
import math
import os
import sys
from typing import Dict, List, Optional, Sequence, Tuple

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from sleeve_evaluation_template import TradeInterval, profit_factor
from wave1_signals import (
    DAY_MS,
    FundingSeries,
    InstrumentSpec,
    OhlcvBar,
    causal_funding_snapshot,
)
from wave2_signals import BasePerpEvent
from wave3_gate0_lib import (
    BYBIT_VIP0_ALTS_RT_BPS,
    HL_ALTS_RT_BPS,
    HL_MAJORS_RT_BPS,
    DailyMicroBar,
    MicroFeaturePoint,
    check_700_lot_step,
    compute_dd_day_corr,
    compute_k13_micro_features_causal,
    date_str_to_ms,
    measure_long_horizon_event,
    percentile,
    simulate_k13a_perp_wrapper,
    simulate_k13a_spot_coupled,
    summarize_dist,
)

ERA2_START_DATE = "2024-12-01"
ERA2_END_DATE = "2026-11-30"   # Inclusive last decision/trading day in Era 2 (matches 24M window)
WARMUP_START_DATE = "2024-08-01"  # Strictly for causal indicator warmup (Donchian-60 / ATR20 / EMA20 / 30d Z)


def load_pit40_schedule(path: str) -> Dict[str, set]:
    out: Dict[str, set] = collections.defaultdict(set)
    with open(path, "r", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            ym = r.get("month_key") or r.get("month_utc") or r.get("ym") or r.get("month")
            sym = r["symbol"]
            if ym and str(r.get("in_pit40", "1")).strip() in ("1", "True", "true"):
                out[ym].add(sym)
    return out


def load_specs_and_delistings(path: str) -> Tuple[Dict[str, InstrumentSpec], Dict[str, int]]:
    specs: Dict[str, InstrumentSpec] = {}
    delist: Dict[str, int] = {}
    with open(path, "r", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            sym = r["symbol"]
            specs[sym] = InstrumentSpec(
                symbol=sym,
                min_qty=float(r["min_qty"]),
                qty_step=float(r["qty_step"]),
                tick_size=float(r["tick_size"]),
                min_notional_usd=float(r["min_notional_usd"]),
                max_leverage=float(r["max_leverage"]),
            )
            dt_s = (r.get("delivery_time_utc") or "").strip()
            if dt_s:
                import datetime
                dt = datetime.datetime.fromisoformat(dt_s.replace("Z", "+00:00"))
                delist[sym] = int(dt.timestamp() * 1000)
    return specs, delist


def load_funding_era2(path: str, min_date: str = "2024-11-01") -> Dict[str, FundingSeries]:
    min_ms = date_str_to_ms(min_date)
    raw: Dict[str, List[Tuple[int, float, Optional[int]]]] = collections.defaultdict(list)
    with gzip.open(path, "rt", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            ts_ms = int(r["ts_ms"])
            if ts_ms < min_ms:
                continue
            iv_raw = (r.get("derived_interval_min") or "").strip()
            iv = int(float(iv_raw)) if iv_raw else None
            raw[r["symbol"]].append((ts_ms, float(r["funding_rate"]), iv))
    out: Dict[str, FundingSeries] = {}
    for sym, rows in raw.items():
        rows.sort(key=lambda x: x[0])
        out[sym] = FundingSeries(
            ts_ms=[x[0] for x in rows],
            rates=[x[1] for x in rows],
            intervals_min=[x[2] for x in rows],
        )
    return out


def load_regime_1d(path: str) -> Dict[str, dict]:
    out: Dict[str, dict] = {}
    with open(path, "r", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            out[r["ts_utc"][:10]] = r
    return out


def load_joined_daily_micro_bars(
    ohlcv_path: str,
    micro_path: str,
    min_date: str = WARMUP_START_DATE,
) -> Dict[str, List[DailyMicroBar]]:
    ohlcv_map: Dict[Tuple[str, str], dict] = {}
    with gzip.open(ohlcv_path, "rt", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            d = r["date_utc"]
            if d < min_date:
                continue
            ohlcv_map[(r["symbol"], d)] = r

    micro_map: Dict[Tuple[str, str], dict] = {}
    with gzip.open(micro_path, "rt", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            d = r["date_utc"]
            if d < min_date:
                continue
            micro_map[(r["symbol"], d)] = r

    by_sym: Dict[str, List[DailyMicroBar]] = collections.defaultdict(list)
    for (sym, d), ro in ohlcv_map.items():
        rm = micro_map.get((sym, d))
        ot = int(ro["open_time_ms"])
        ct = ot + DAY_MS

        def _f(val: Optional[str]) -> Optional[float]:
            if val is None or val.strip() == "":
                return None
            v = float(val)
            return v if math.isfinite(v) else None

        by_sym[sym].append(
            DailyMicroBar(
                symbol=sym,
                date_utc=d,
                open_time_ms=ot,
                close_time_ms=ct,
                open=float(ro["open"]),
                high=float(ro["high"]),
                low=float(ro["low"]),
                close=float(ro["close"]),
                turnover_usd=float(ro["turnover_usd"]),
                oi_close=_f(rm.get("oi_close")) if rm else None,
                oi_notional_usd=_f(rm.get("oi_notional_usd")) if rm else None,
                premium_avg_bps=_f(rm.get("premium_avg_bps")) if rm else None,
                acct_buy_ratio_avg=_f(rm.get("acct_buy_ratio_avg")) if rm else None,
            )
        )
    for sym in by_sym:
        by_sym[sym].sort(key=lambda b: b.open_time_ms)
    return by_sym


def load_base_era2_trades(path: str) -> Tuple[List[BasePerpEvent], List[TradeInterval]]:
    events: List[BasePerpEvent] = []
    intervals: List[TradeInterval] = []
    start_ms = date_str_to_ms(ERA2_START_DATE)
    end_ms = date_str_to_ms("2026-12-01")
    with open(path, "r", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            if r.get("era") != "ERA2_2024_2026":
                continue
            oms = int(r["opened_at_ms"])
            cms = int(r["closed_at_ms"])
            if oms < start_ms or oms >= end_ms:
                continue
            pr = float(r["portfolio_r"])
            ev = BasePerpEvent(
                trade_id=r["trade_id"],
                sleeve=r["sleeve"],
                symbol=r["symbol"],
                side=r["side"],
                opened_at_ms=oms,
                closed_at_ms=cms,
                sl_dist_pct=float(r["sl_dist_pct"]),
                leverage=int(float(r["leverage"])),
                port_r=pr,
                raw_realised_pnl_usd=float(r["realised_pnl_usd"]),
            )
            events.append(ev)
            intervals.append(
                TradeInterval(
                    trade_id=r["trade_id"],
                    sleeve=r["sleeve"],
                    symbol=r["symbol"],
                    side=r["side"],
                    opened_at_ms=oms,
                    closed_at_ms=cms,
                    port_r=pr,
                    risk_pct=0.5,
                    is_base=True,
                )
            )
    return events, intervals


def load_base_era2_daily_returns(path: str) -> Tuple[List[str], Dict[str, float]]:
    dates: List[str] = []
    ret_map: Dict[str, float] = {}
    with open(path, "r", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            if r.get("era") != "ERA2_2024_2026":
                continue
            d = r["date_utc"][:10]
            if d < ERA2_START_DATE or d > ERA2_END_DATE:
                continue
            dates.append(d)
            ret_map[d] = float(r["daily_return_pct"]) / 100.0
    return dates, ret_map


def run_block_a(kit_dir: str) -> dict:
    print("\n=== RUNNING BLOCK A: K13-B vs K13-C (Era 2 Microstructure 3-Layer Event Study) ===")
    pit40_by_ym = load_pit40_schedule(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/pit40_monthly_schedule_48m.csv")
    specs, delist = load_specs_and_delistings(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/bybit_instrument_specs_pit48m.csv")
    funding = load_funding_era2(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/funding_rates_pit_symbols_48m.csv.gz")
    regime_1d = load_regime_1d(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/market_regime_1d_panel_48m.csv")
    daily_by_sym = load_joined_daily_micro_bars(
        f"{kit_dir}/02_Market_Regime_And_Universe_Panels/ohlcv_1d_pit_symbols_48m.csv.gz",
        f"{kit_dir}/02_Market_Regime_And_Universe_Panels/microstructure_daily_oi_basis_ratio_pit48m.csv.gz",
    )

    horizons = (1, 3, 5, 10, 20)
    all_eligible_obs: List[dict] = []

    for sym, bars in sorted(daily_by_sym.items()):
        feats = compute_k13_micro_features_causal(bars)
        d_ms = delist.get(sym, 0)
        f_ser = funding.get(sym)

        for idx, pt in enumerate(feats):
            dec_d = pt.decision_date_utc
            # Strictly Era 2 decision window [2024-12-01 .. 2026-11-30]
            if dec_d < ERA2_START_DATE or dec_d > ERA2_END_DATE:
                continue
            # Causal PIT-40 gate at decision timestamp
            if sym not in pit40_by_ym.get(dec_d[:7], set()):
                continue
            # Causal delisting check
            if d_ms > 0 and d_ms <= pt.decision_ts_ms:
                continue
            # Causal M-15 funding interval > 120m gate
            fsnap = causal_funding_snapshot(f_ser, pt.decision_ts_ms, avg_days=3)
            if fsnap is not None and fsnap[2] is not None and fsnap[2] <= 120:
                continue

            reg = regime_1d.get(dec_d, {})
            reg_bucket = reg.get("regime_bucket", "UNKNOWN")

            # Compute strictly forward horizons (+1d, +3d, +5d, +10d, +20d)
            fwd: Dict[int, Optional[Dict[str, float]]] = {}
            for h in horizons:
                fwd[h] = measure_long_horizon_event(
                    bars=bars,
                    signal_bar_idx=idx,
                    horizon_days=h,
                    funding=f_ser,
                    delivery_time_ms=d_ms,
                )

            all_eligible_obs.append({
                "symbol": sym,
                "bar_date": pt.bar_date_utc,
                "decision_date": dec_d,
                "decision_ts_ms": pt.decision_ts_ms,
                "regime": reg_bucket,
                "close": pt.close,
                "atr14_pct": pt.atr14_pct,
                "z_ratio_30d": pt.z_ratio_30d,
                "oi_7d_chg_pct": pt.oi_7d_chg_pct,
                "prem_7d_bps": pt.prem_7d_bps,
                "ret_7d_pct": pt.ret_7d_pct,
                "close_above_ema20": pt.close_above_ema20,
                "k13b": pt.k13b_raw,
                "k13c": pt.k13c_raw,
                "fwd": fwd,
            })

    def summarize_group(obs_list: Sequence[dict]) -> dict:
        out_h = {}
        for h in horizons:
            rets = [o["fwd"][h]["ret_pct"] for o in obs_list if o["fwd"][h] is not None]
            out_h[f"+{h}d"] = summarize_dist(rets)
        by_reg = {}
        for rb in ("BULL_HIGH_BREADTH", "NEUTRAL_CHOP", "BEAR_LOW_BREADTH"):
            sub = [o for o in obs_list if o["regime"] == rb]
            by_reg[rb] = {}
            for h in horizons:
                rets = [o["fwd"][h]["ret_pct"] for o in sub if o["fwd"][h] is not None]
                by_reg[rb][f"+{h}d"] = summarize_dist(rets)
        return {"total_events": len(obs_list), "horizons": out_h, "by_regime": by_reg}

    def dedup_cooldown(obs_list: Sequence[dict], cooldown_days: int = 5) -> List[dict]:
        """Non-overlapping per-symbol events with `cooldown_days` minimum spacing."""
        last_ts: Dict[str, int] = {}
        out: List[dict] = []
        for o in sorted(obs_list, key=lambda x: (x["decision_ts_ms"], x["symbol"])):
            prev = last_ts.get(o["symbol"], -10**18)
            if o["decision_ts_ms"] - prev >= cooldown_days * DAY_MS:
                out.append(o)
                last_ts[o["symbol"]] = o["decision_ts_ms"]
        return out

    def layer2_and_layer3(obs_list: Sequence[dict]) -> dict:
        # ATR & $700 lot-step checks
        atr20_pcts = [2.0 * o["atr14_pct"] for o in obs_list if o["atr14_pct"] is not None]
        atr25_pcts = [2.5 * o["atr14_pct"] for o in obs_list if o["atr14_pct"] is not None]

        lot_20 = []
        lot_25 = []
        for o in obs_list:
            if o["atr14_pct"] is None:
                continue
            sp = specs.get(o["symbol"])
            lot_20.append(check_700_lot_step(entry_px=o["close"], sl_dist_pct=2.0 * o["atr14_pct"], spec=sp, equity_usd=700.0))
            lot_25.append(check_700_lot_step(entry_px=o["close"], sl_dist_pct=2.5 * o["atr14_pct"], spec=sp, equity_usd=700.0))

        def _lot_summary(rows: Sequence[dict]) -> dict:
            if not rows:
                return {"n": 0}
            nots = [float(r["raw_notional_usd"]) for r in rows]
            drops = sum(1 for r in rows if r["dropped"])
            return {
                "n": len(rows),
                "median_700_notional_usd": round(percentile(nots, 50.0) or 0.0, 2),
                "p10_700_notional_usd": round(percentile(nots, 10.0) or 0.0, 2),
                "lot_drops_700": drops,
                "lot_drop_700_pct": round(100.0 * drops / len(rows), 2),
            }

        mfe_mae = {}
        waterfall = {}
        for h in (5, 10, 20):
            valid = [o for o in obs_list if o["fwd"][h] is not None and o["atr14_pct"] is not None and o["atr14_pct"] > 0]
            mfes = [o["fwd"][h]["mfe_pct"] for o in valid]
            maes = [o["fwd"][h]["mae_abs_pct"] for o in valid]
            mfe_atr = [o["fwd"][h]["mfe_pct"] / o["atr14_pct"] for o in valid]
            mae_atr = [o["fwd"][h]["mae_abs_pct"] / o["atr14_pct"] for o in valid]
            funds = [o["fwd"][h]["funding_bps"] for o in valid]
            delists = sum(1 for o in valid if o["fwd"][h]["delisted"] > 0.5)

            mfe_mae[f"+{h}d"] = {
                "n": len(valid),
                "mfe_pct": summarize_dist(mfes),
                "mae_abs_pct": summarize_dist(maes),
                "mfe_atr14_mult": summarize_dist(mfe_atr),
                "mae_atr14_mult": summarize_dist(mae_atr),
                "funding_bps": summarize_dist(funds),
                "delisting_count": delists,
                "delisting_pct": round(100.0 * delists / max(1, len(valid)), 2),
            }

            # Layer 3 Friction Waterfall (in % return AND indicative R at 2.0*ATR14 risk unit)
            gross_pct = [o["fwd"][h]["ret_pct"] for o in valid]
            gross_plus_fund_pct = [o["fwd"][h]["ret_pct"] + o["fwd"][h]["funding_bps"] / 100.0 for o in valid]
            bybit_net_pct = [g - BYBIT_VIP0_ALTS_RT_BPS / 100.0 for g in gross_plus_fund_pct]
            hl_net_pct = [g - HL_ALTS_RT_BPS / 100.0 for g in gross_plus_fund_pct]

            # Risk-normalized R (unit risk = 2.0 * ATR14_pct)
            gross_r = [o["fwd"][h]["ret_pct"] / (2.0 * o["atr14_pct"]) for o in valid]
            bybit_r = [(o["fwd"][h]["ret_pct"] + o["fwd"][h]["funding_bps"] / 100.0 - BYBIT_VIP0_ALTS_RT_BPS / 100.0) / (2.0 * o["atr14_pct"]) for o in valid]
            hl_r = [(o["fwd"][h]["ret_pct"] + o["fwd"][h]["funding_bps"] / 100.0 - HL_ALTS_RT_BPS / 100.0) / (2.0 * o["atr14_pct"]) for o in valid]

            waterfall[f"+{h}d"] = {
                "n": len(valid),
                "gross_0bp_pct": summarize_dist(gross_pct),
                "gross_plus_funding_pct": summarize_dist(gross_plus_fund_pct),
                "bybit_vip0_24bp_pct": summarize_dist(bybit_net_pct),
                "hyperliquid_12bp_pct": summarize_dist(hl_net_pct),
                "gross_0bp_pf_pct": round(profit_factor(gross_pct), 3),
                "bybit_vip0_pf_pct": round(profit_factor(bybit_net_pct), 3),
                "hl_12bp_pf_pct": round(profit_factor(hl_net_pct), 3),
                "gross_0bp_net_r_2atr": round(sum(gross_r), 2),
                "bybit_vip0_net_r_2atr": round(sum(bybit_r), 2),
                "hl_12bp_net_r_2atr": round(sum(hl_r), 2),
                "bybit_vip0_avg_r_2atr": round(sum(bybit_r) / max(1, len(bybit_r)), 4),
                "hl_12bp_avg_r_2atr": round(sum(hl_r) / max(1, len(hl_r)), 4),
            }

        return {
            "sl_2_0_atr14_pct": summarize_dist(atr20_pcts),
            "sl_2_5_atr14_pct": summarize_dist(atr25_pcts),
            "lot_step_700_at_2_0_atr": _lot_summary(lot_20),
            "lot_step_700_at_2_5_atr": _lot_summary(lot_25),
            "mfe_mae_and_funding": mfe_mae,
            "friction_waterfall": waterfall,
        }

    k13b_obs = [o for o in all_eligible_obs if o["k13b"]]
    k13c_obs = [o for o in all_eligible_obs if o["k13c"]]
    base_ema20_obs = [o for o in all_eligible_obs if o["close_above_ema20"]]
    base_ret7_obs = [o for o in all_eligible_obs if o["ret_7d_pct"] is not None and o["ret_7d_pct"] > 0.0]
    base_oi15_ret7_obs = [
        o for o in all_eligible_obs
        if o["oi_7d_chg_pct"] is not None and o["oi_7d_chg_pct"] > 15.0
        and o["ret_7d_pct"] is not None and o["ret_7d_pct"] > 0.0
    ]

    # Monotony buckets for K13-B (conditional on Close > EMA20)
    k13b_buckets_spec = [
        ("lt_-2.0", lambda z: z < -2.0),
        ("-2.0..-1.5", lambda z: -2.0 <= z < -1.5),
        ("-1.5..-1.0", lambda z: -1.5 <= z < -1.0),
        ("-1.0..0.0", lambda z: -1.0 <= z < 0.0),
        ("ge_0.0", lambda z: z >= 0.0),
    ]
    k13b_monotony = {}
    for label, pred in k13b_buckets_spec:
        sub = [o for o in base_ema20_obs if o["z_ratio_30d"] is not None and pred(o["z_ratio_30d"])]
        k13b_monotony[label] = {
            "n": len(sub),
            "+5d": summarize_dist([o["fwd"][5]["ret_pct"] for o in sub if o["fwd"][5] is not None]),
            "+10d": summarize_dist([o["fwd"][10]["ret_pct"] for o in sub if o["fwd"][10] is not None]),
        }

    # Monotony buckets for K13-C (conditional on oi_7d > 15% & ret_7d > 0)
    k13c_buckets_spec = [
        ("lt_-5bp", lambda p: p < -5.0),
        ("-5..0bp", lambda p: -5.0 <= p < 0.0),
        ("0..+5bp", lambda p: 0.0 <= p < 5.0),
        ("ge_+5bp", lambda p: p >= 5.0),
    ]
    k13c_monotony = {}
    for label, pred in k13c_buckets_spec:
        sub = [o for o in base_oi15_ret7_obs if o["prem_7d_bps"] is not None and pred(o["prem_7d_bps"])]
        k13c_monotony[label] = {
            "n": len(sub),
            "+5d": summarize_dist([o["fwd"][5]["ret_pct"] for o in sub if o["fwd"][5] is not None]),
            "+10d": summarize_dist([o["fwd"][10]["ret_pct"] for o in sub if o["fwd"][10] is not None]),
        }

    # Signal overlap within +-2 days on the same symbol
    k13c_ts_by_sym: Dict[str, List[int]] = collections.defaultdict(list)
    for o in k13c_obs:
        k13c_ts_by_sym[o["symbol"]].append(o["decision_ts_ms"])
    k13b_ts_by_sym: Dict[str, List[int]] = collections.defaultdict(list)
    for o in k13b_obs:
        k13b_ts_by_sym[o["symbol"]].append(o["decision_ts_ms"])

    b_near_c = sum(
        1 for o in k13b_obs
        if any(abs(o["decision_ts_ms"] - tc) <= 2 * DAY_MS for tc in k13c_ts_by_sym.get(o["symbol"], ()))
    )
    c_near_b = sum(
        1 for o in k13c_obs
        if any(abs(o["decision_ts_ms"] - tb) <= 2 * DAY_MS for tb in k13b_ts_by_sym.get(o["symbol"], ()))
    )

    # Deduplicated (5d cooldown per symbol) check to verify independence from streak clustering
    k13b_dedup = dedup_cooldown(k13b_obs, cooldown_days=5)
    k13c_dedup = dedup_cooldown(k13c_obs, cooldown_days=5)

    res = {
        "eligible_pit40_m15_obs": len(all_eligible_obs),
        "k13b_all": summarize_group(k13b_obs),
        "k13b_dedup_5d": summarize_group(k13b_dedup),
        "k13b_monotony_given_gt_ema20": k13b_monotony,
        "k13b_layer2_layer3_all": layer2_and_layer3(k13b_obs),
        "k13b_layer2_layer3_dedup5d": layer2_and_layer3(k13b_dedup),
        "k13c_all": summarize_group(k13c_obs),
        "k13c_dedup_5d": summarize_group(k13c_dedup),
        "k13c_monotony_given_oi15_retpos": k13c_monotony,
        "k13c_layer2_layer3_all": layer2_and_layer3(k13c_obs),
        "k13c_layer2_layer3_dedup5d": layer2_and_layer3(k13c_dedup),
        "baselines": {
            "all_pit40_m15": summarize_group(all_eligible_obs),
            "close_gt_ema20": summarize_group(base_ema20_obs),
            "ret_7d_gt_0": summarize_group(base_ret7_obs),
            "oi_7d_gt_15_and_ret_7d_gt_0": summarize_group(base_oi15_ret7_obs),
        },
        "overlap_pm2d": {
            "k13b_total": len(k13b_obs),
            "k13b_within_2d_of_k13c": b_near_c,
            "k13b_overlap_pct": round(100.0 * b_near_c / max(1, len(k13b_obs)), 2),
            "k13c_total": len(k13c_obs),
            "k13c_within_2d_of_k13b": c_near_b,
            "k13c_overlap_pct": round(100.0 * c_near_b / max(1, len(k13c_obs)), 2),
        },
    }

    print(f"Eligible Era-2 PIT-40 M-15 obs: {len(all_eligible_obs)}")
    print(f"K13-B events: {len(k13b_obs)} (dedup5d: {len(k13b_dedup)}) | +5d mean={res['k13b_all']['horizons']['+5d']['mean']}% med={res['k13b_all']['horizons']['+5d']['median']}% | +10d mean={res['k13b_all']['horizons']['+10d']['mean']}% med={res['k13b_all']['horizons']['+10d']['median']}%")
    print(f"  Baseline Close>EMA20 (n={len(base_ema20_obs)}): +5d mean={res['baselines']['close_gt_ema20']['horizons']['+5d']['mean']}% | +10d mean={res['baselines']['close_gt_ema20']['horizons']['+10d']['mean']}%")
    print(f"K13-C events: {len(k13c_obs)} (dedup5d: {len(k13c_dedup)}) | +5d mean={res['k13c_all']['horizons']['+5d']['mean']}% med={res['k13c_all']['horizons']['+5d']['median']}% | +10d mean={res['k13c_all']['horizons']['+10d']['mean']}% med={res['k13c_all']['horizons']['+10d']['median']}%")
    print(f"  Baseline ret7d>0 (n={len(base_ret7_obs)}): +5d mean={res['baselines']['ret_7d_gt_0']['horizons']['+5d']['mean']}% | +10d mean={res['baselines']['ret_7d_gt_0']['horizons']['+10d']['mean']}%")
    print(f"  Baseline oi7d>15&ret7d>0 (n={len(base_oi15_ret7_obs)}): +5d mean={res['baselines']['oi_7d_gt_15_and_ret_7d_gt_0']['horizons']['+5d']['mean']}% | +10d mean={res['baselines']['oi_7d_gt_15_and_ret_7d_gt_0']['horizons']['+10d']['mean']}%")
    print(f"Overlap +-2d: K13-B in K13-C = {res['overlap_pm2d']['k13b_overlap_pct']}% ({b_near_c}/{len(k13b_obs)}), K13-C in K13-B = {res['overlap_pm2d']['k13c_overlap_pct']}% ({c_near_b}/{len(k13c_obs)})")
    return res


def run_block_b(kit_dir: str) -> dict:
    print("\n=== RUNNING BLOCK B: K13-A (MAJORS_1D_DONCHIAN_TREND on BTCUSDT & ETHUSDT, Era 2) ===")
    specs, _ = load_specs_and_delistings(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/bybit_instrument_specs_pit48m.csv")
    funding = load_funding_era2(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/funding_rates_pit_symbols_48m.csv.gz")
    base_trades_c1, base_intervals_c1 = load_base_era2_trades(f"{kit_dir}/01_V80_LEAN_Baseline_Performance/v80_lean_trades_48m_c1.csv")
    dates_c1, daily_ret_c1 = load_base_era2_daily_returns(f"{kit_dir}/01_V80_LEAN_Baseline_Performance/v80_lean_daily_returns_48m_c1.csv")
    _, daily_ret_c2 = load_base_era2_daily_returns(f"{kit_dir}/01_V80_LEAN_Baseline_Performance/v80_lean_daily_returns_48m_c2.csv")
    _, daily_ret_real = load_base_era2_daily_returns(f"{kit_dir}/01_V80_LEAN_Baseline_Performance/v80_lean_daily_returns_48m_realistic.csv")

    # Load 1D OHLCV for BTCUSDT and ETHUSDT (with causal warmup from 2024-08-01)
    daily_bars_by_sym: Dict[str, List[OhlcvBar]] = {"BTCUSDT": [], "ETHUSDT": []}
    daily_by_sym_date: Dict[str, Dict[str, OhlcvBar]] = {"BTCUSDT": {}, "ETHUSDT": {}}
    with gzip.open(f"{kit_dir}/02_Market_Regime_And_Universe_Panels/ohlcv_1d_pit_symbols_48m.csv.gz", "rt", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            sym = r["symbol"]
            if sym not in daily_bars_by_sym:
                continue
            d = r["date_utc"]
            if d < WARMUP_START_DATE:
                continue
            ot = int(r["open_time_ms"])
            bar = OhlcvBar(ot, ot + DAY_MS, float(r["open"]), float(r["high"]), float(r["low"]), float(r["close"]), float(r["turnover_usd"]))
            daily_bars_by_sym[sym].append(bar)
            daily_by_sym_date[sym][d] = bar
    for sym in daily_bars_by_sym:
        daily_bars_by_sym[sym].sort(key=lambda b: b.open_time_ms)

    # 1. Pure v8.0-LEAN Baseline (C1 $2000 & $700, C2 $2000)
    base_c1_2000 = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
        base_trades=base_trades_c1, mode="NONE", preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0,
    )
    base_c1_700 = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
        base_trades=base_trades_c1, mode="NONE", preset_id="C1_VIP0_BASE", initial_equity_usd=700.0,
    )
    base_c2_2000 = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
        base_trades=None, base_daily_ret_by_date=daily_ret_c2, base_margin_trades=base_trades_c1,
        mode="NONE", preset_id="C2_POST_CASCADE", initial_equity_usd=2000.0,
    )
    base_daily_ret_list = base_c1_2000["daily_ret_dec"]

    # 2. Static 30% Buy-&-Hold Benchmark (15% BTC + 15% ETH, C1 & C2)
    bh30_c1_2000 = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
        base_trades=base_trades_c1, weight_per_asset=0.15, mode="BUY_AND_HOLD",
        preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0,
    )
    bh30_c1_2000["correlations"] = compute_dd_day_corr(base_daily_ret_list, bh30_c1_2000["daily_so_ret_dec"], 5.0)
    bh30_c1_700 = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
        base_trades=base_trades_c1, weight_per_asset=0.15, mode="BUY_AND_HOLD",
        preset_id="C1_VIP0_BASE", initial_equity_usd=700.0,
    )
    bh30_c2_2000 = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
        base_trades=None, base_daily_ret_by_date=daily_ret_c2, base_margin_trades=base_trades_c1,
        weight_per_asset=0.15, mode="BUY_AND_HOLD", preset_id="C2_POST_CASCADE", initial_equity_usd=2000.0,
    )

    # 3. Wrapper 1: 1x Spot 30% (15% BTC + 15% ETH) — NO_SL vs WITH_SL (2.5*ATR20) across C1/C2 and $2000/$700
    w1_nosl_c1_2000 = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
        base_trades=base_trades_c1, weight_per_asset=0.15, entry_n=40, exit_m=20,
        use_catastrophe_sl=False, mode="DONCHIAN", preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0,
    )
    w1_nosl_c1_2000["correlations"] = compute_dd_day_corr(base_daily_ret_list, w1_nosl_c1_2000["daily_so_ret_dec"], 5.0)

    w1_withsl_c1_2000 = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
        base_trades=base_trades_c1, weight_per_asset=0.15, entry_n=40, exit_m=20,
        use_catastrophe_sl=True, sl_atr_mult=2.5, mode="DONCHIAN", preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0,
    )
    w1_withsl_c1_2000["correlations"] = compute_dd_day_corr(base_daily_ret_list, w1_withsl_c1_2000["daily_so_ret_dec"], 5.0)

    w1_nosl_c1_700 = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
        base_trades=base_trades_c1, weight_per_asset=0.15, entry_n=40, exit_m=20,
        use_catastrophe_sl=False, mode="DONCHIAN", preset_id="C1_VIP0_BASE", initial_equity_usd=700.0,
    )
    w1_nosl_c2_2000 = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
        base_trades=None, base_daily_ret_by_date=daily_ret_c2, base_margin_trades=base_trades_c1,
        weight_per_asset=0.15, entry_n=40, exit_m=20, use_catastrophe_sl=False,
        mode="DONCHIAN", preset_id="C2_POST_CASCADE", initial_equity_usd=2000.0,
    )
    w1_nosl_real_2000 = simulate_k13a_spot_coupled(
        dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
        base_trades=None, base_daily_ret_by_date=daily_ret_real, base_margin_trades=base_trades_c1,
        weight_per_asset=0.15, entry_n=40, exit_m=20, use_catastrophe_sl=False,
        mode="DONCHIAN", preset_id="C1_MAKER_TAKER_REALISTIC", initial_equity_usd=2000.0,
    )

    # 4. Wrapper 2: Perp 0.5% Risk @ 2.5*ATR_1D(20) SL, Hyperliquid 6 bps RT + real funding (WITH_SL & NO_SL comparison)
    w2_perp_hl_withsl = simulate_k13a_perp_wrapper(
        dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
        funding_by_sym=funding, specs_by_sym=specs,
        base_daily_ret_dec=base_daily_ret_list, base_trade_intervals=base_intervals_c1,
        entry_n=40, exit_m=20, sl_atr_mult=2.5, use_catastrophe_sl=True,
        risk_pct=0.5, notional_cap_pct=None, fixed_notional_mode=False,
        rt_cost_bps=HL_MAJORS_RT_BPS, initial_equity_usd=2000.0,
    )
    w2_perp_hl_nosl = simulate_k13a_perp_wrapper(
        dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
        funding_by_sym=funding, specs_by_sym=specs,
        base_daily_ret_dec=base_daily_ret_list, base_trade_intervals=base_intervals_c1,
        entry_n=40, exit_m=20, sl_atr_mult=2.5, use_catastrophe_sl=False,
        risk_pct=0.5, notional_cap_pct=None, fixed_notional_mode=False,
        rt_cost_bps=HL_MAJORS_RT_BPS, initial_equity_usd=2000.0,
    )

    # 5. Wrapper 3: Perp 1.0% Risk / 15% & 20% Notional Cap on Hyperliquid 6 bps RT + real funding
    w3_perp_1pct_cap15_sl = simulate_k13a_perp_wrapper(
        dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
        funding_by_sym=funding, specs_by_sym=specs,
        base_daily_ret_dec=base_daily_ret_list, base_trade_intervals=base_intervals_c1,
        entry_n=40, exit_m=20, sl_atr_mult=2.5, use_catastrophe_sl=True,
        risk_pct=1.0, notional_cap_pct=15.0, fixed_notional_mode=False,
        rt_cost_bps=HL_MAJORS_RT_BPS, initial_equity_usd=2000.0,
    )
    w3_perp_1pct_cap20_sl = simulate_k13a_perp_wrapper(
        dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
        funding_by_sym=funding, specs_by_sym=specs,
        base_daily_ret_dec=base_daily_ret_list, base_trade_intervals=base_intervals_c1,
        entry_n=40, exit_m=20, sl_atr_mult=2.5, use_catastrophe_sl=True,
        risk_pct=1.0, notional_cap_pct=20.0, fixed_notional_mode=False,
        rt_cost_bps=HL_MAJORS_RT_BPS, initial_equity_usd=2000.0,
    )
    w3_perp_fix15_nosl = simulate_k13a_perp_wrapper(
        dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
        funding_by_sym=funding, specs_by_sym=specs,
        base_daily_ret_dec=base_daily_ret_list, base_trade_intervals=base_intervals_c1,
        entry_n=40, exit_m=20, sl_atr_mult=2.5, use_catastrophe_sl=False,
        risk_pct=1.0, notional_cap_pct=15.0, fixed_notional_mode=True,
        rt_cost_bps=HL_MAJORS_RT_BPS, initial_equity_usd=2000.0,
    )

    # 6. Layer 1 Plateau / Monotony Diagnostic: (30/15), (40/20), (50/25), (60/30) on Wrapper 1 (NO_SL and WITH_SL)
    plateau = {}
    for en, ex in ((30, 15), (40, 20), (50, 25), (60, 30)):
        k = f"{en}/{ex}"
        r_no = simulate_k13a_spot_coupled(
            dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
            base_trades=base_trades_c1, weight_per_asset=0.15, entry_n=en, exit_m=ex,
            use_catastrophe_sl=False, mode="DONCHIAN", preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0,
            boot_iters=5000,
        )
        r_sl = simulate_k13a_spot_coupled(
            dates_utc=dates_c1, daily_bars_by_sym=daily_bars_by_sym, daily_by_sym_date=daily_by_sym_date,
            base_trades=base_trades_c1, weight_per_asset=0.15, entry_n=en, exit_m=ex,
            use_catastrophe_sl=True, sl_atr_mult=2.5, mode="DONCHIAN", preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0,
            boot_iters=5000,
        )
        plateau[k] = {
            "no_sl": {
                "standalone": r_no["standalone_spot"],
                "coupled": r_no["coupled"],
                "correlations": compute_dd_day_corr(base_daily_ret_list, r_no["daily_so_ret_dec"], 5.0),
            },
            "with_sl": {
                "standalone": r_sl["standalone_spot"],
                "coupled": r_sl["coupled"],
                "correlations": compute_dd_day_corr(base_daily_ret_list, r_sl["daily_so_ret_dec"], 5.0),
            },
        }

    def strip_series(d: dict) -> dict:
        return {k: v for k, v in d.items() if k not in ("daily_ret_dec", "daily_so_ret_dec", "daily_sleeve_ret")}

    out = {
        "dates_count": len(dates_c1),
        "date_range": f"{dates_c1[0]}..{dates_c1[-1]}",
        "baseline_v80": {
            "c1_2000": strip_series(base_c1_2000),
            "c1_700": strip_series(base_c1_700),
            "c2_2000": strip_series(base_c2_2000),
        },
        "benchmark_bh30_50_50": {
            "c1_2000": strip_series(bh30_c1_2000),
            "c1_700": strip_series(bh30_c1_700),
            "c2_2000": strip_series(bh30_c2_2000),
        },
        "wrapper1_spot_30pct": {
            "no_sl_c1_2000": strip_series(w1_nosl_c1_2000),
            "with_sl_c1_2000": strip_series(w1_withsl_c1_2000),
            "no_sl_c1_700": strip_series(w1_nosl_c1_700),
            "no_sl_c2_2000": strip_series(w1_nosl_c2_2000),
            "no_sl_real_2000": strip_series(w1_nosl_real_2000),
        },
        "wrapper2_perp_05pct_hl": {
            "with_sl": strip_series(w2_perp_hl_withsl),
            "no_sl": strip_series(w2_perp_hl_nosl),
        },
        "wrapper3_perp_10pct_cap_hl": {
            "cap15_with_sl": strip_series(w3_perp_1pct_cap15_sl),
            "cap20_with_sl": strip_series(w3_perp_1pct_cap20_sl),
            "fix15_no_sl": strip_series(w3_perp_fix15_nosl),
        },
        "plateau_diagnostic": plateau,
    }

    print(f"Baseline v8.0-LEAN (C1 $2000): ret={base_c1_2000['coupled']['return_pct']}% SR={base_c1_2000['coupled']['sharpe']} DD={base_c1_2000['coupled']['close_max_dd_pct']}% UW={base_c1_2000['coupled']['max_uw_days']}d G5={base_c1_2000['coupled']['g5_prob_dd25_pct']}%")
    print(f"Static BH30 (15/15 BTC/ETH): standalone ret={bh30_c1_2000['standalone_spot']['return_pct']}% | coupled SR={bh30_c1_2000['coupled']['sharpe']} DD={bh30_c1_2000['coupled']['close_max_dd_pct']}% UW={bh30_c1_2000['coupled']['max_uw_days']}d G5={bh30_c1_2000['coupled']['g5_prob_dd25_pct']}% corr_dd5={bh30_c1_2000['correlations']['corr_dd5']}")
    print(f"W1 Spot 40/20 NO_SL (C1 $2000): n={w1_nosl_c1_2000['standalone_spot']['n_trades']} ret={w1_nosl_c1_2000['standalone_spot']['return_pct']}% netR={w1_nosl_c1_2000['standalone_spot']['net_port_r']} exTop2={w1_nosl_c1_2000['standalone_spot']['ex_top2_r']} | coupled SR={w1_nosl_c1_2000['coupled']['sharpe']} DD={w1_nosl_c1_2000['coupled']['close_max_dd_pct']}% UW={w1_nosl_c1_2000['coupled']['max_uw_days']}d G5={w1_nosl_c1_2000['coupled']['g5_prob_dd25_pct']}% | $700 UTA blocks={w1_nosl_c1_700['uta_margin']['rej_base_margin']} minFree={w1_nosl_c1_700['uta_margin']['min_free_usdt_pct_eq']}%")
    print(f"W1 Spot 40/20 WITH_SL (C1 $2000): n={w1_withsl_c1_2000['standalone_spot']['n_trades']} ret={w1_withsl_c1_2000['standalone_spot']['return_pct']}% netR={w1_withsl_c1_2000['standalone_spot']['net_port_r']} slExits={w1_withsl_c1_2000['standalone_spot']['sl_exits']} | coupled SR={w1_withsl_c1_2000['coupled']['sharpe']} DD={w1_withsl_c1_2000['coupled']['close_max_dd_pct']}%")
    print(f"W2 Perp 0.5% HL WITH_SL: n={w2_perp_hl_withsl['standalone']['n_trades']} medNot={w2_perp_hl_withsl['standalone']['median_notional_pct_eq']}% ret={w2_perp_hl_withsl['standalone']['return_pct']}% netR={w2_perp_hl_withsl['standalone']['net_port_r']} fundR={w2_perp_hl_withsl['standalone']['funding_drag_r']} $700drops={w2_perp_hl_withsl['standalone']['lot_drops_700_pct']}% | coupled SR={w2_perp_hl_withsl['coupled']['sharpe']} INV03_ov={w2_perp_hl_withsl['inv03_overlap']['any_overlap_pct']}%")
    print(f"W3 Perp 1.0% Cap15 HL WITH_SL: medNot={w3_perp_1pct_cap15_sl['standalone']['median_notional_pct_eq']}% ret={w3_perp_1pct_cap15_sl['standalone']['return_pct']}% netR={w3_perp_1pct_cap15_sl['standalone']['net_port_r']} fundR={w3_perp_1pct_cap15_sl['standalone']['funding_drag_r']} | coupled SR={w3_perp_1pct_cap15_sl['coupled']['sharpe']}")
    print(f"W3 Perp Fix15 NO_SL HL: ret={w3_perp_fix15_nosl['standalone']['return_pct']}% netR={w3_perp_fix15_nosl['standalone']['net_port_r']} fundR={w3_perp_fix15_nosl['standalone']['funding_drag_r']} | coupled SR={w3_perp_fix15_nosl['coupled']['sharpe']} DD={w3_perp_fix15_nosl['coupled']['max_dd_pct']}%")
    for k, v in plateau.items():
        print(f"  Plateau {k}: NO_SL n={v['no_sl']['standalone']['n_trades']} ret={v['no_sl']['standalone']['return_pct']}% netR={v['no_sl']['standalone']['net_port_r']} cSR={v['no_sl']['coupled']['sharpe']} cDD={v['no_sl']['coupled']['close_max_dd_pct']}% | WITH_SL ret={v['with_sl']['standalone']['return_pct']}% netR={v['with_sl']['standalone']['net_port_r']} cSR={v['with_sl']['coupled']['sharpe']}")
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description="Run Wave-3 Gate-0 Blocks A & B (Era 2 ONLY)")
    parser.add_argument("--kit-dir", required=True, help="Path to Apex_v80_Sleeve_Research_Kit directory")
    parser.add_argument("--out-json", required=True, help="Output JSON path for Blocks A & B results")
    args = parser.parse_args()

    block_a = run_block_a(args.kit_dir)
    block_b = run_block_b(args.kit_dir)
    result = {"block_a": block_a, "block_b": block_b}
    os.makedirs(os.path.dirname(os.path.abspath(args.out_json)), exist_ok=True)
    with open(args.out_json, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)
    print(f"\nSaved Blocks A & B JSON to {args.out_json}")


if __name__ == "__main__":
    main()
