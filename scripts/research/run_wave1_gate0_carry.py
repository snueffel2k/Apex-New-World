#!/usr/bin/env python3
"""
Apex v8.0-LEAN — Sleeve-3 Discovery Wave 1: H-S3-3 (K=10) Gate-0 Dry Feasibility Audit
======================================================================================
Strictly dry mathematical & empirical Gate-0 feasibility check on Era 2 (2024-12-01..2026-12-01)
for Cross-Sectional Funding-Carry (2-Leg Market-Neutral):
  - Variant A: Alt-Short (Top causal funding) vs. Alt-Long (Lowest causal funding) in PIT-40
  - Variant B: Alt-Short (Top causal funding) vs. BTCUSDT-Long hedge in PIT-40

Evaluates against frozen Phase-0 Gate-0 Fast-Fail criteria:
  1. Realized 7d / 14d net funding carry >= 3.0x C1_VIP0_BASE 4-leg RT fees
     (48.0 bps Alt-Alt -> >= 144.0 bps; 36.5 bps Alt-BTC -> >= 109.5 bps)
  2. Price-basis variance vs. carry yield at 0.50% portfolio risk (1.0R) & stop-out survival
  3. Exact $700 & $2,000 Bybit VIP-0 lot-step / minOrderQty / minNotional drop rate (<= 2.0%)
  4. Slot opportunity cost (2 atomic slots out of 5 in SUBORDINATE_5)

Zero Lookahead: Pair selection uses strictly funding timestamps <= entry_ts_ms and
causal monthly PIT-40 membership + M-15 (derived_interval_min > 120).
"""

import argparse
import bisect
import collections
import csv
import datetime
import gzip
import json
import math
import os
from typing import Dict, List, Optional, Tuple

DAY_MS = 86_400_000
EIGHT_H_MS = 8 * 3_600_000

# Exact C1_VIP0_BASE RT bps from src/server/research/costModel.ts
C1_RT_BPS = {"BTC": 12.5, "ETH_SOL": 15.0, "ALT_TOP15_45": 24.0}
C2_RT_BPS = {"BTC": 16.0, "ETH_SOL": 22.0, "ALT_TOP15_45": 40.0}
REALISTIC_ALL_MAKER_LEG_RT_BPS = 4.0  # 2.0 bps entry + 2.0 bps exit
REALISTIC_MT_LEG_RT_BPS = {"BTC": 9.0, "ETH_SOL": 10.0, "ALT_TOP15_45": 12.5}  # 2bp maker + 5.5bp taker + slip


def cost_tier(symbol: str) -> str:
    s = symbol.upper()
    if s == "BTCUSDT":
        return "BTC"
    if s in ("ETHUSDT", "SOLUSDT"):
        return "ETH_SOL"
    return "ALT_TOP15_45"


def parse_iso_ms(s: str) -> int:
    if not s:
        return 0
    s = s.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    dt = datetime.datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    return int(dt.timestamp() * 1000)


def load_specs(path: str) -> Dict[str, dict]:
    out: Dict[str, dict] = {}
    with open(path, newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            sym = r["symbol"].strip().upper()
            out[sym] = {
                "symbol": sym,
                "cost_tier": r["cost_tier"].strip(),
                "min_qty": float(r["min_qty"] or 0.0),
                "qty_step": float(r["qty_step"] or 0.0),
                "tick_size": float(r["tick_size"] or 0.0),
                "min_notional_usd": float(r["min_notional_usd"] or 5.0),
                "max_leverage": float(r["max_leverage"] or 10.0),
                "delivery_time_ms": parse_iso_ms(r.get("delivery_time_utc", "")),
            }
    return out


def load_pit_schedule(path: str) -> Dict[str, List[str]]:
    by_month: Dict[str, List[str]] = collections.defaultdict(list)
    with open(path, newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            if str(r.get("in_pit40", "0")) in ("1", "True", "true"):
                by_month[r["month_key"].strip()].append(r["symbol"].strip().upper())
    return dict(by_month)


def load_funding(path: str) -> Dict[str, Tuple[List[int], List[float], List[Optional[int]]]]:
    raw: Dict[str, List[Tuple[int, float, Optional[int]]]] = collections.defaultdict(list)
    with gzip.open(path, "rt", encoding="utf-8", newline="") as f:
        for r in csv.DictReader(f):
            sym = r["symbol"].strip().upper()
            ts_ms = int(r["ts_ms"])
            bps = float(r["funding_bps"])
            iv_s = r.get("derived_interval_min", "").strip()
            iv = int(float(iv_s)) if iv_s else None
            raw[sym].append((ts_ms, bps, iv))
    out: Dict[str, Tuple[List[int], List[float], List[Optional[int]]]] = {}
    for sym, rows in raw.items():
        rows.sort(key=lambda x: x[0])
        out[sym] = ([x[0] for x in rows], [x[1] for x in rows], [x[2] for x in rows])
    return out


def load_4h_closes(path: str) -> Dict[str, Tuple[List[int], List[float], List[float], List[float]]]:
    """Loads 4h bars keyed by bar_close_ms (= bar_open_ms + 4h) for strictly causal price queries."""
    FOUR_H_MS = 4 * 3_600_000
    raw: Dict[str, List[Tuple[int, float, float, float]]] = collections.defaultdict(list)
    with gzip.open(path, "rt", encoding="utf-8", newline="") as f:
        for r in csv.DictReader(f):
            sym = r["symbol"].strip().upper()
            close_ms = int(r["bar_open_ms"]) + FOUR_H_MS
            cl = float(r["close"])
            hi = float(r["high"])
            lo = float(r["low"])
            raw[sym].append((close_ms, cl, hi, lo))
    out: Dict[str, Tuple[List[int], List[float], List[float], List[float]]] = {}
    for sym, rows in raw.items():
        rows.sort(key=lambda x: x[0])
        out[sym] = (
            [x[0] for x in rows],
            [x[1] for x in rows],
            [x[2] for x in rows],
            [x[3] for x in rows],
        )
    return out


def causal_funding_stats(
    fund_tuple: Tuple[List[int], List[float], List[Optional[int]]],
    as_of_ms: int,
    lookback_days: int = 3,
) -> Optional[Tuple[float, float, Optional[int]]]:
    """
    Strictly causal funding query using only settlements with ts_ms <= as_of_ms.
    Returns (last_8h_equiv_bps, trailing_avg_8h_equiv_bps, last_interval_min).
    """
    ts_list, bps_list, iv_list = fund_tuple
    idx = bisect.bisect_right(ts_list, as_of_ms) - 1
    if idx < 0:
        return None
    if as_of_ms - ts_list[idx] > 24 * 3_600_000:
        return None  # stale/delisted
    last_iv = iv_list[idx]
    iv_eff = last_iv if (last_iv is not None and last_iv > 0) else 480
    last_8h = bps_list[idx] * (480.0 / iv_eff)

    cutoff = as_of_ms - lookback_days * DAY_MS
    lo = bisect.bisect_right(ts_list, cutoff)
    if lo > idx:
        return (last_8h, last_8h, last_iv)
    total_bps = sum(bps_list[lo : idx + 1])
    span_8h = max(1.0, (ts_list[idx] - cutoff) / EIGHT_H_MS)
    avg_8h = total_bps / span_8h
    return (last_8h, avg_8h, last_iv)


def forward_realized_funding_bps(
    fund_tuple: Tuple[List[int], List[float], List[Optional[int]]],
    start_ms: int,
    end_ms: int,
) -> Tuple[float, int]:
    """Sum of actual realized funding bps strictly in (start_ms, end_ms]."""
    ts_list, bps_list, _ = fund_tuple
    lo = bisect.bisect_right(ts_list, start_ms)
    hi = bisect.bisect_right(ts_list, end_ms)
    return sum(bps_list[lo:hi]), max(0, hi - lo)


def causal_price_at(
    bar_tuple: Tuple[List[int], List[float], List[float], List[float]],
    ts_ms: int,
) -> Optional[float]:
    ts_list, cl_list, _, _ = bar_tuple
    idx = bisect.bisect_right(ts_list, ts_ms) - 1
    if idx < 0 or ts_ms - ts_list[idx] > 24 * 3_600_000:
        return None
    return cl_list[idx]


def pair_forward_price_stats(
    short_bars: Tuple[List[int], List[float], List[float], List[float]],
    long_bars: Tuple[List[int], List[float], List[float], List[float]],
    start_ms: int,
    end_ms: int,
) -> Optional[Tuple[float, float]]:
    """
    Computes equal-notional pair return (bps) and max adverse excursion (pct) over (start_ms, end_ms]
    using 4h closed marks: pair_ret = long_ret - short_ret.
    """
    p_s0 = causal_price_at(short_bars, start_ms)
    p_l0 = causal_price_at(long_bars, start_ms)
    p_s1 = causal_price_at(short_bars, end_ms)
    p_l1 = causal_price_at(long_bars, end_ms)
    if not (p_s0 and p_l0 and p_s1 and p_l1 and p_s0 > 0 and p_l0 > 0):
        return None

    # Walk aligned 4h closes inside (start_ms, end_ms] for pair MAE
    s_ts, s_cl, _, _ = short_bars
    l_ts, l_cl, _, _ = long_bars
    s_lo = bisect.bisect_right(s_ts, start_ms)
    s_hi = bisect.bisect_right(s_ts, end_ms)
    l_map = {}
    l_lo = bisect.bisect_right(l_ts, start_ms)
    l_hi = bisect.bisect_right(l_ts, end_ms)
    for j in range(l_lo, l_hi):
        l_map[l_ts[j]] = l_cl[j]

    min_pair_ret = 0.0
    for i in range(s_lo, s_hi):
        t = s_ts[i]
        lc = l_map.get(t)
        if lc is None:
            continue
        pr = (lc / p_l0 - 1.0) - (s_cl[i] / p_s0 - 1.0)
        if pr < min_pair_ret:
            min_pair_ret = pr

    final_pair_ret = (p_l1 / p_l0 - 1.0) - (p_s1 / p_s0 - 1.0)
    if final_pair_ret < min_pair_ret:
        min_pair_ret = final_pair_ret
    return final_pair_ret * 10_000.0, abs(min_pair_ret) * 100.0


def can_execute_leg(spec: dict, price: float, notional_usd: float) -> Tuple[bool, str]:
    if price <= 0 or notional_usd <= 0:
        return False, "INVALID_PRICE"
    min_not = max(5.0, float(spec.get("min_notional_usd", 5.0)))
    if notional_usd < min_not:
        return False, "MIN_NOTIONAL"
    raw_qty = notional_usd / price
    step = float(spec.get("qty_step", 0.0))
    min_qty = float(spec.get("min_qty", 0.0))
    if step > 0:
        qty = math.floor(raw_qty / step + 1e-12) * step
    else:
        qty = raw_qty
    if qty < min_qty or qty <= 0:
        return False, "MIN_QTY"
    if qty * price < min_not:
        return False, "FLOORED_MIN_NOTIONAL"
    return True, "OK"


def mean(xs: List[float]) -> float:
    return sum(xs) / len(xs) if xs else 0.0


def median(xs: List[float]) -> float:
    if not xs:
        return 0.0
    s = sorted(xs)
    m = len(s) // 2
    return s[m] if len(s) % 2 == 1 else 0.5 * (s[m - 1] + s[m])


def stdev(xs: List[float]) -> float:
    if len(xs) < 2:
        return 0.0
    m = mean(xs)
    return math.sqrt(sum((x - m) ** 2 for x in xs) / (len(xs) - 1))


def run_gate0(data_dir: str, json_out: str) -> dict:
    p_panel = os.path.join(data_dir, "02_Market_Regime_And_Universe_Panels")
    specs = load_specs(os.path.join(p_panel, "bybit_instrument_specs_pit48m.csv"))
    schedule = load_pit_schedule(os.path.join(p_panel, "pit40_monthly_schedule_48m.csv"))
    funding = load_funding(os.path.join(p_panel, "funding_rates_pit_symbols_48m.csv.gz"))
    bars4h = load_4h_closes(os.path.join(p_panel, "microstructure_4h_oi_basis_ratio_pit48m.csv.gz"))

    # Strictly Era 2: 2024-12-01 .. 2026-12-01 (matches v80_lean_daily_returns_48m_c1.csv ERA2_2024_2026)
    era2_start = parse_iso_ms("2024-12-01T00:00:00Z")
    era2_end = parse_iso_ms("2026-12-01T00:00:00Z")

    report: dict = {
        "window": "ERA2_2024_2026 (2024-12-01..2026-12-01)",
        "cost_reference_bps": {
            "C1_VIP0_BASE_ALT_ALT_4LEG_RT": 48.0,
            "C1_VIP0_BASE_ALT_BTC_4LEG_RT": 36.5,
            "C1_3X_HURDLE_ALT_ALT": 144.0,
            "C1_3X_HURDLE_ALT_BTC": 109.5,
            "REALISTIC_ALL_MAKER_4LEG_RT": 8.0,
            "REALISTIC_MT_ALT_ALT_4LEG_RT": 25.0,
            "REALISTIC_MT_ALT_BTC_4LEG_RT": 21.5,
        },
        "variants": {},
    }

    for variant_name in ("ALT_SHORT_VS_ALT_LONG", "ALT_SHORT_VS_BTC_LONG"):
        var_res: dict = {}
        for hold_days in (7, 14):
            hold_ms = hold_days * DAY_MS
            # Evaluate BOTH non-overlapping cohorts (realistic 1-pair-at-a-time cycle)
            # AND daily rolling cohorts (full distribution of opportunities)
            rows_all: List[dict] = []
            t = era2_start
            while t + hold_ms <= era2_end:
                dt = datetime.datetime.fromtimestamp(t / 1000, datetime.timezone.utc)
                ym = dt.strftime("%Y-%m")
                pit_syms = schedule.get(ym, [])
                cands: List[Tuple[str, float, float]] = []
                btc_stat = None
                for sym in pit_syms:
                    sp = specs.get(sym)
                    if not sp:
                        continue
                    # Causal delisting guard (never use future delivery_time_ms; only block if already closed <= t)
                    if sp["delivery_time_ms"] > 0 and sp["delivery_time_ms"] <= t:
                        continue
                    ft = funding.get(sym)
                    if not ft or sym not in bars4h:
                        continue
                    st = causal_funding_stats(ft, t, lookback_days=3)
                    if st is None:
                        continue
                    last_8h, avg3d_8h, last_iv = st
                    # M-15 dynamic funding interval veto (<= 120m blocked)
                    if last_iv is not None and last_iv <= 120:
                        continue
                    if sym == "BTCUSDT":
                        btc_stat = (sym, last_8h, avg3d_8h)
                    cands.append((sym, last_8h, avg3d_8h))

                if len(cands) >= 10:
                    # Rank by 3d trailing average funding (more stable than noisy single 8h print)
                    cands_sorted = sorted(cands, key=lambda x: x[2], reverse=True)
                    if variant_name == "ALT_SHORT_VS_ALT_LONG":
                        short_c = cands_sorted[0]
                        long_c = cands_sorted[-1]
                        if short_c[0] == long_c[0]:
                            t += DAY_MS
                            continue
                    else:
                        if btc_stat is None:
                            t += DAY_MS
                            continue
                        alt_shorts = [c for c in cands_sorted if c[0] != "BTCUSDT"]
                        if not alt_shorts:
                            t += DAY_MS
                            continue
                        short_c = alt_shorts[0]
                        long_c = btc_stat

                    s_sym, s_last, s_avg3d = short_c
                    l_sym, l_last, l_avg3d = long_c
                    entry_spread_3d_8h = s_avg3d - l_avg3d
                    entry_spread_last_8h = s_last - l_last

                    # Realized forward carry & price basis over [t, t + hold_ms]
                    # Check if either coin delists mid-hold -> force settlement at delivery_time_ms
                    eff_end = t + hold_ms
                    for sym_leg in (s_sym, l_sym):
                        d_ms = specs[sym_leg]["delivery_time_ms"]
                        if d_ms > t and d_ms < eff_end:
                            eff_end = d_ms

                    f_short, n_fs = forward_realized_funding_bps(funding[s_sym], t, eff_end)
                    f_long, n_fl = forward_realized_funding_bps(funding[l_sym], t, eff_end)
                    realized_carry_bps = f_short - f_long

                    p_stats = pair_forward_price_stats(bars4h[s_sym], bars4h[l_sym], t, eff_end)
                    if p_stats is not None:
                        pair_price_bps, pair_mae_pct = p_stats
                        c1_rt = C1_RT_BPS[cost_tier(s_sym)] + C1_RT_BPS[cost_tier(l_sym)]
                        c2_rt = C2_RT_BPS[cost_tier(s_sym)] + C2_RT_BPS[cost_tier(l_sym)]
                        mt_rt = REALISTIC_MT_LEG_RT_BPS[cost_tier(s_sym)] + REALISTIC_MT_LEG_RT_BPS[cost_tier(l_sym)]
                        mk_rt = 2.0 * REALISTIC_ALL_MAKER_LEG_RT_BPS
                        p_s0 = causal_price_at(bars4h[s_sym], t) or 0.0
                        p_l0 = causal_price_at(bars4h[l_sym], t) or 0.0
                        rows_all.append(
                            {
                                "ts_ms": t,
                                "date_utc": dt.strftime("%Y-%m-%d"),
                                "short_sym": s_sym,
                                "long_sym": l_sym,
                                "entry_spread_3d_8h": entry_spread_3d_8h,
                                "entry_spread_last_8h": entry_spread_last_8h,
                                "realized_carry_bps": realized_carry_bps,
                                "pair_price_bps": pair_price_bps,
                                "pair_total_gross_bps": realized_carry_bps + pair_price_bps,
                                "pair_mae_pct": pair_mae_pct,
                                "c1_rt_bps": c1_rt,
                                "c2_rt_bps": c2_rt,
                                "mt_rt_bps": mt_rt,
                                "mk_rt_bps": mk_rt,
                                "p_s0": p_s0,
                                "p_l0": p_l0,
                                "n_settle_s": n_fs,
                                "n_settle_l": n_fl,
                            }
                        )
                t += DAY_MS

            # Summarize across causal entry spread thresholds (in bps/8h on 3d trailing avg)
            thresh_summary = {}
            for thr_label, thr_val in (
                ("ALL_SPREADS", -999.0),
                ("SPREAD_GE_2BP_8H", 2.0),
                ("SPREAD_GE_3BP_8H", 3.0),
                ("SPREAD_GE_5BP_8H", 5.0),
                ("SPREAD_GE_7BP_8H", 7.0),
            ):
                sub = [r for r in rows_all if r["entry_spread_3d_8h"] >= thr_val]
                # Non-overlapping realistic sequence (step by hold_ms once triggered)
                non_ov: List[dict] = []
                next_free = 0
                for r in sub:
                    if r["ts_ms"] >= next_free:
                        non_ov.append(r)
                        next_free = r["ts_ms"] + hold_ms

                if not sub:
                    thresh_summary[thr_label] = {"rolling_n": 0, "non_overlap_n": 0}
                    continue

                carries = [r["realized_carry_bps"] for r in sub]
                c1_fees = [r["c1_rt_bps"] for r in sub]
                net_c1_carry = [r["realized_carry_bps"] - r["c1_rt_bps"] for r in sub]
                net_mk_carry = [r["realized_carry_bps"] - r["mk_rt_bps"] for r in sub]
                price_rets = [r["pair_price_bps"] for r in sub]
                total_net_c1 = [r["realized_carry_bps"] + r["pair_price_bps"] - r["c1_rt_bps"] for r in sub]
                maes = [r["pair_mae_pct"] for r in sub]

                mean_carry = mean(carries)
                med_carry = median(carries)
                mean_c1 = mean(c1_fees)
                fee_mult = mean_carry / mean_c1 if mean_c1 > 0 else 0.0
                price_vol_bps = stdev(price_rets)
                carry_to_vol = mean(net_c1_carry) / price_vol_bps if price_vol_bps > 0 else 0.0

                # Non-overlapping trade-level simulation with pair stops (8%, 10%, 15%) at 0.50% risk
                stop_checks = {}
                for stop_pct in (8.0, 10.0, 15.0):
                    # Risk = 0.50% equity -> per-leg notional = Risk_USD / (stop_pct / 100)
                    lot_stats = {}
                    for eq_usd in (700.0, 2000.0):
                        risk_usd = eq_usd * 0.005
                        notional_leg = risk_usd / (stop_pct / 100.0)
                        drops = 0
                        drop_reasons: Dict[str, int] = collections.Counter()
                        for r in non_ov:
                            ok_s, rs = can_execute_leg(specs[r["short_sym"]], r["p_s0"], notional_leg)
                            ok_l, rl = can_execute_leg(specs[r["long_sym"]], r["p_l0"], notional_leg)
                            if not (ok_s and ok_l):
                                drops += 1
                                drop_reasons[f"S:{rs}|L:{rl}"] += 1
                        lot_stats[f"eq_{int(eq_usd)}"] = {
                            "risk_usd": round(risk_usd, 2),
                            "notional_per_leg_usd": round(notional_leg, 2),
                            "pairs_tested": len(non_ov),
                            "lot_drops": drops,
                            "lot_drop_pct": round((drops / len(non_ov) * 100.0) if non_ov else 0.0, 2),
                            "top_reasons": dict(drop_reasons.most_common(3)),
                        }

                    # Approximate R outcome per non-overlapping pair with hard stop at stop_pct
                    r_outcomes = []
                    stopped_cnt = 0
                    for r in non_ov:
                        if r["pair_mae_pct"] >= stop_pct:
                            stopped_cnt += 1
                            # Hit pair SL + C1 fees + partial carry (~50% avg hold before stop)
                            loss_bps = -(stop_pct * 100.0) - r["c1_rt_bps"] + 0.5 * r["realized_carry_bps"]
                            r_outcomes.append(loss_bps / (stop_pct * 100.0))
                        else:
                            net_bps = r["realized_carry_bps"] + r["pair_price_bps"] - r["c1_rt_bps"]
                            r_outcomes.append(net_bps / (stop_pct * 100.0))

                    pos_r = sum(x for x in r_outcomes if x > 0)
                    neg_r = abs(sum(x for x in r_outcomes if x < 0))
                    pf = (pos_r / neg_r) if neg_r > 1e-9 else (99.0 if pos_r > 0 else 0.0)
                    exp_carry_only_r = (mean([r["realized_carry_bps"] - r["c1_rt_bps"] for r in non_ov]) / (stop_pct * 100.0)) if non_ov else 0.0

                    stop_checks[f"stop_{int(stop_pct)}pct"] = {
                        "non_overlap_n": len(non_ov),
                        "stopout_rate_pct": round((stopped_cnt / len(non_ov) * 100.0) if non_ov else 0.0, 1),
                        "expected_carry_only_r_per_pair": round(exp_carry_only_r, 4),
                        "approx_net_r_c1": round(sum(r_outcomes), 2),
                        "approx_avg_r_c1": round(mean(r_outcomes), 4),
                        "approx_pf_c1": round(pf, 3),
                        "lot_step": lot_stats,
                    }

                thresh_summary[thr_label] = {
                    "rolling_n": len(sub),
                    "non_overlap_n": len(non_ov),
                    "mean_entry_spread_3d_8h_bps": round(mean([r["entry_spread_3d_8h"] for r in sub]), 2),
                    "mean_realized_carry_bps": round(mean_carry, 2),
                    "median_realized_carry_bps": round(med_carry, 2),
                    "pct_positive_carry": round(sum(1 for x in carries if x > 0) / len(carries) * 100.0, 1),
                    "mean_c1_4leg_rt_bps": round(mean_c1, 2),
                    "carry_to_c1_fee_multiple": round(fee_mult, 3),
                    "passes_3x_c1_fee_gate": fee_mult >= 3.0,
                    "mean_net_carry_after_c1_bps": round(mean(net_c1_carry), 2),
                    "mean_net_carry_after_all_maker_8bp": round(mean(net_mk_carry), 2),
                    "pair_price_ret_mean_bps": round(mean(price_rets), 1),
                    "pair_price_ret_std_bps": round(price_vol_bps, 1),
                    "pair_mae_median_pct": round(median(maes), 2),
                    "pair_mae_p75_pct": round(sorted(maes)[int(0.75 * (len(maes) - 1))], 2),
                    "carry_to_price_vol_ratio": round(carry_to_vol, 4),
                    "mean_total_net_c1_bps": round(mean(total_net_c1), 1),
                    "stop_and_lot_audit": stop_checks,
                }
            var_res[f"hold_{hold_days}d"] = thresh_summary
        report["variants"][variant_name] = var_res

    # Automated Gate-0 decision check across ALL cells with non_overlap_n >= 15
    qualifying_cells = []
    for v_name, holds in report["variants"].items():
        for h_name, thrs in holds.items():
            for t_name, st in thrs.items():
                if st.get("non_overlap_n", 0) < 15:
                    continue
                if not st.get("passes_3x_c1_fee_gate", False):
                    continue
                for s_name, sc in st.get("stop_and_lot_audit", {}).items():
                    lot700 = sc["lot_step"]["eq_700"]["lot_drop_pct"]
                    if lot700 <= 2.0 and sc["approx_net_r_c1"] > 0 and sc["approx_pf_c1"] >= 1.05:
                        qualifying_cells.append(
                            {
                                "variant": v_name,
                                "hold": h_name,
                                "threshold": t_name,
                                "stop": s_name,
                                "non_overlap_n": st["non_overlap_n"],
                                "carry_fee_mult": st["carry_to_c1_fee_multiple"],
                                "approx_net_r_c1": sc["approx_net_r_c1"],
                                "approx_pf_c1": sc["approx_pf_c1"],
                                "lot700_drop_pct": lot700,
                            }
                        )
    report["gate0_qualifying_cells"] = qualifying_cells
    report["gate0_verdict"] = "PASS_TO_PHASE1" if qualifying_cells else "FAST_FAIL"

    if json_out:
        os.makedirs(os.path.dirname(os.path.abspath(json_out)), exist_ok=True)
        with open(json_out, "w", encoding="utf-8") as f:
            json.dump(report, f, indent=2)

    print("=" * 100)
    print(" H-S3-3 (K=10) GATE-0 DRY FEASIBILITY AUDIT — ERA 2 (2024-12-01..2026-12-01)")
    print("=" * 100)
    for v_name, holds in report["variants"].items():
        print(f"\n### {v_name}")
        print(
            f"{'Hold':>4s} | {'Threshold':>17s} | {'RollN':>5s} | {'SeqN':>4s} | {'Carry':>7s} | {'C1Fee':>5s} | {'xFee':>5s} | {'NetC1':>7s} | {'PxStd':>7s} | {'C/Vol':>6s} | {'MedMAE':>6s} | {'10%SL_R':>7s} | {'$700Drop':>8s}"
        )
        print("-" * 116)
        for h_name, thrs in holds.items():
            for t_name, st in thrs.items():
                if st.get("rolling_n", 0) == 0:
                    continue
                s10 = st["stop_and_lot_audit"]["stop_10pct"]
                d700 = s10["lot_step"]["eq_700"]["lot_drop_pct"]
                print(
                    f"{h_name:>4s} | {t_name:>17s} | {st['rolling_n']:5d} | {st['non_overlap_n']:4d} | "
                    f"{st['mean_realized_carry_bps']:+6.1f}b | {st['mean_c1_4leg_rt_bps']:4.1f}b | {st['carry_to_c1_fee_multiple']:4.2f}x | "
                    f"{st['mean_net_carry_after_c1_bps']:+6.1f}b | {st['pair_price_ret_std_bps']:6.0f}b | {st['carry_to_price_vol_ratio']:+6.3f} | "
                    f"{st['pair_mae_median_pct']:5.1f}% | {s10['approx_net_r_c1']:+6.2f}R | {d700:7.1f}%"
                )
    print(f"\n>>> GATE-0 VERDICT: {report['gate0_verdict']} (qualifying cells: {len(qualifying_cells)})")
    return report


def main() -> None:
    ap = argparse.ArgumentParser(description="H-S3-3 (K=10) Gate-0 Dry Feasibility Audit on Era 2")
    ap.add_argument("--data-dir", required=True, help="Path to Apex_v80_Sleeve_Research_Kit directory")
    ap.add_argument("--json-out", default="", help="Optional path to save JSON report")
    args = ap.parse_args()
    run_gate0(args.data_dir, args.json_out)


if __name__ == "__main__":
    main()
