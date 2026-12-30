#!/usr/bin/env python3
"""
Apex v8.0-LEAN — Build Derived 1D & 4h PIT-40 Microstructure CSV Panels (48M)
=============================================================================
Aggregates `data/bybit_micro_pit48m_15m.sqlite` (92 PIT-40 symbols, 2022-11..2026-12)
into compact, zero-lookahead CSV.GZ panels for fast Python/Colab Sleeve-3 prototyping:
  1. `microstructure_daily_oi_basis_ratio_pit48m.csv.gz` (schema superset of 2Y daily CSV)
  2. `microstructure_4h_oi_basis_ratio_pit48m.csv.gz`    (4h intraday OI/Basis/Ratio panel)
  3. `microstructure_pit48m_coverage_audit.json`         (per-symbol min/max/gap/coverage audit)
"""

import argparse
import csv
import datetime
import gzip
import json
import os
import sqlite3
import time
from collections import defaultdict
from typing import Dict, Set, Tuple

DAY_MS = 86_400_000
FOUR_H_MS = 4 * 3_600_000
STEP_15M_MS = 900_000


def load_pit_schedule_flags(schedule_csv: str) -> Tuple[Set[Tuple[str, str]], Set[Tuple[str, str]]]:
    pit40: Set[Tuple[str, str]] = set()
    top15: Set[Tuple[str, str]] = set()
    with open(schedule_csv, newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            ym = r["month_key"]
            sym = r["symbol"]
            if str(r.get("in_pit40", "0")) in ("1", "True", "true"):
                pit40.add((ym, sym))
            if str(r.get("in_e1_top15", "0")) in ("1", "True", "true"):
                top15.add((ym, sym))
    return pit40, top15


def build_panels(db_path: str, schedule_csv: str, out_dir: str) -> dict:
    t0 = time.time()
    os.makedirs(out_dir, exist_ok=True)
    pit40_flags, top15_flags = load_pit_schedule_flags(schedule_csv)

    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    cur = conn.cursor()
    syms = [r[0] for r in cur.execute("SELECT DISTINCT symbol FROM micro_klines_15m ORDER BY symbol")]
    print(f"[PANELS] Building 1D & 4h panels across {len(syms)} PIT-40 symbols from {db_path} ...", flush=True)

    daily_path = os.path.join(out_dir, "microstructure_daily_oi_basis_ratio_pit48m.csv.gz")
    h4_path = os.path.join(out_dir, "microstructure_4h_oi_basis_ratio_pit48m.csv.gz")

    daily_header = [
        "symbol",
        "date_utc",
        "in_pit40",
        "in_e1_top15",
        "close",
        "high",
        "low",
        "turnover_usd",
        "oi_close",
        "oi_notional_usd",
        "oi_chg_1d_pct",
        "premium_avg_bps",
        "premium_min_bps",
        "premium_max_bps",
        "acct_buy_ratio_avg",
        "acct_buy_ratio_min",
        "acct_buy_ratio_max",
    ]
    h4_header = [
        "symbol",
        "bar_open_utc",
        "bar_open_ms",
        "in_pit40",
        "in_e1_top15",
        "close",
        "high",
        "low",
        "turnover_usd",
        "oi_close",
        "oi_notional_usd",
        "oi_chg_4h_pct",
        "premium_avg_bps",
        "premium_min_bps",
        "premium_max_bps",
        "acct_buy_ratio_avg",
        "acct_buy_ratio_min",
        "acct_buy_ratio_max",
    ]

    daily_rows_written = 0
    h4_rows_written = 0
    audit_per_sym = {}

    with gzip.open(daily_path, "wt", encoding="utf-8", newline="") as fd_d, gzip.open(
        h4_path, "wt", encoding="utf-8", newline=""
    ) as fd_4h:
        wd = csv.writer(fd_d)
        w4 = csv.writer(fd_4h)
        wd.writerow(daily_header)
        w4.writerow(h4_header)

        for sym in syms:
            # Load all 4 tables for this symbol (each <= 145k rows -> tiny in RAM!)
            kl = cur.execute(
                "SELECT open_time, high, low, close, turnover FROM micro_klines_15m WHERE symbol=? ORDER BY open_time",
                (sym,),
            ).fetchall()
            oi_rows = cur.execute(
                "SELECT ts, open_interest FROM micro_open_interest_15m WHERE symbol=? ORDER BY ts",
                (sym,),
            ).fetchall()
            pr_rows = cur.execute(
                "SELECT open_time, high, low, close FROM micro_premium_index_15m WHERE symbol=? ORDER BY open_time",
                (sym,),
            ).fetchall()
            ar_rows = cur.execute(
                "SELECT ts, buy_ratio FROM micro_account_ratio_15m WHERE symbol=? ORDER BY ts",
                (sym,),
            ).fetchall()

            audit_per_sym[sym] = {
                "klines_15m": len(kl),
                "oi_15m": len(oi_rows),
                "premium_15m": len(pr_rows),
                "acct_ratio_15m": len(ar_rows),
                "min_utc": datetime.datetime.fromtimestamp(kl[0][0] / 1000, datetime.timezone.utc).strftime("%Y-%m-%d")
                if kl
                else None,
                "max_utc": datetime.datetime.fromtimestamp(kl[-1][0] / 1000, datetime.timezone.utc).strftime("%Y-%m-%d")
                if kl
                else None,
                "oi_min_utc": datetime.datetime.fromtimestamp(oi_rows[0][0] / 1000, datetime.timezone.utc).strftime("%Y-%m-%d")
                if oi_rows
                else None,
                "ar_min_utc": datetime.datetime.fromtimestamp(ar_rows[0][0] / 1000, datetime.timezone.utc).strftime("%Y-%m-%d")
                if ar_rows
                else None,
            }

            # Bucketize into 4h and 1D maps
            def agg(bucket_ms: int):
                k_b = {}  # b_ts -> [high, low, last_ts, close, turnover_sum]
                for ts, hi, lo, cl, turn in kl:
                    b = (ts // bucket_ms) * bucket_ms
                    cur_v = k_b.get(b)
                    if cur_v is None:
                        k_b[b] = [hi, lo, ts, cl, turn]
                    else:
                        if hi > cur_v[0]:
                            cur_v[0] = hi
                        if lo < cur_v[1]:
                            cur_v[1] = lo
                        if ts >= cur_v[2]:
                            cur_v[2] = ts
                            cur_v[3] = cl
                        cur_v[4] += turn

                o_b = {}  # b_ts -> [last_ts, last_oi]
                for ts, oi in oi_rows:
                    b = (ts // bucket_ms) * bucket_ms
                    cur_v = o_b.get(b)
                    if cur_v is None or ts >= cur_v[0]:
                        o_b[b] = [ts, oi]

                p_b = {}  # b_ts -> [sum_close, cnt, min_lo, max_hi]
                for ts, hi, lo, cl in pr_rows:
                    b = (ts // bucket_ms) * bucket_ms
                    cur_v = p_b.get(b)
                    if cur_v is None:
                        p_b[b] = [cl, 1, lo, hi]
                    else:
                        cur_v[0] += cl
                        cur_v[1] += 1
                        if lo < cur_v[2]:
                            cur_v[2] = lo
                        if hi > cur_v[3]:
                            cur_v[3] = hi

                a_b = {}  # b_ts -> [sum_br, cnt, min_br, max_br]
                for ts, br in ar_rows:
                    b = (ts // bucket_ms) * bucket_ms
                    cur_v = a_b.get(b)
                    if cur_v is None:
                        a_b[b] = [br, 1, br, br]
                    else:
                        cur_v[0] += br
                        cur_v[1] += 1
                        if br < cur_v[2]:
                            cur_v[2] = br
                        if br > cur_v[3]:
                            cur_v[3] = br

                return k_b, o_b, p_b, a_b

            # 1D panel
            kd, od, pd_m, ad = agg(DAY_MS)
            prev_oi = None
            for b in sorted(kd):
                hi, lo, _, cl, turn = kd[b]
                dt = datetime.datetime.fromtimestamp(b / 1000, datetime.timezone.utc)
                date_utc = dt.strftime("%Y-%m-%d")
                ym = dt.strftime("%Y-%m")
                in_p40 = 1 if (ym, sym) in pit40_flags else 0
                in_t15 = 1 if (ym, sym) in top15_flags else 0

                oi_v = od.get(b)
                oi_close = oi_v[1] if oi_v else None
                oi_notional = (oi_close * cl) if (oi_close is not None and cl > 0) else None
                if oi_close is not None and prev_oi is not None and prev_oi > 0:
                    oi_chg = ((oi_close - prev_oi) / prev_oi) * 100.0
                else:
                    oi_chg = 0.0 if oi_close is not None else None
                if oi_close is not None:
                    prev_oi = oi_close

                pv = pd_m.get(b)
                p_avg = (pv[0] / pv[1]) * 10000.0 if pv else None
                p_min = pv[2] * 10000.0 if pv else None
                p_max = pv[3] * 10000.0 if pv else None

                av = ad.get(b)
                a_avg = (av[0] / av[1]) if av else None
                a_min = av[2] if av else None
                a_max = av[3] if av else None

                wd.writerow(
                    [
                        sym,
                        date_utc,
                        in_p40,
                        in_t15,
                        f"{cl:.8g}",
                        f"{hi:.8g}",
                        f"{lo:.8g}",
                        f"{turn:.2f}",
                        f"{oi_close:.4f}" if oi_close is not None else "",
                        f"{oi_notional:.2f}" if oi_notional is not None else "",
                        f"{oi_chg:.4f}" if oi_chg is not None else "",
                        f"{p_avg:.3f}" if p_avg is not None else "",
                        f"{p_min:.3f}" if p_min is not None else "",
                        f"{p_max:.3f}" if p_max is not None else "",
                        f"{a_avg:.4f}" if a_avg is not None else "",
                        f"{a_min:.4f}" if a_min is not None else "",
                        f"{a_max:.4f}" if a_max is not None else "",
                    ]
                )
                daily_rows_written += 1

            # 4h panel
            k4, o4, p4, a4 = agg(FOUR_H_MS)
            prev_oi4 = None
            for b in sorted(k4):
                hi, lo, _, cl, turn = k4[b]
                dt = datetime.datetime.fromtimestamp(b / 1000, datetime.timezone.utc)
                bar_utc = dt.strftime("%Y-%m-%dT%H:%M:%SZ")
                ym = dt.strftime("%Y-%m")
                in_p40 = 1 if (ym, sym) in pit40_flags else 0
                in_t15 = 1 if (ym, sym) in top15_flags else 0

                oi_v = o4.get(b)
                oi_close = oi_v[1] if oi_v else None
                oi_notional = (oi_close * cl) if (oi_close is not None and cl > 0) else None
                if oi_close is not None and prev_oi4 is not None and prev_oi4 > 0:
                    oi_chg = ((oi_close - prev_oi4) / prev_oi4) * 100.0
                else:
                    oi_chg = 0.0 if oi_close is not None else None
                if oi_close is not None:
                    prev_oi4 = oi_close

                pv = p4.get(b)
                p_avg = (pv[0] / pv[1]) * 10000.0 if pv else None
                p_min = pv[2] * 10000.0 if pv else None
                p_max = pv[3] * 10000.0 if pv else None

                av = a4.get(b)
                a_avg = (av[0] / av[1]) if av else None
                a_min = av[2] if av else None
                a_max = av[3] if av else None

                w4.writerow(
                    [
                        sym,
                        bar_utc,
                        b,
                        in_p40,
                        in_t15,
                        f"{cl:.8g}",
                        f"{hi:.8g}",
                        f"{lo:.8g}",
                        f"{turn:.2f}",
                        f"{oi_close:.4f}" if oi_close is not None else "",
                        f"{oi_notional:.2f}" if oi_notional is not None else "",
                        f"{oi_chg:.4f}" if oi_chg is not None else "",
                        f"{p_avg:.3f}" if p_avg is not None else "",
                        f"{p_min:.3f}" if p_min is not None else "",
                        f"{p_max:.3f}" if p_max is not None else "",
                        f"{a_avg:.4f}" if a_avg is not None else "",
                        f"{a_min:.4f}" if a_min is not None else "",
                        f"{a_max:.4f}" if a_max is not None else "",
                    ]
                )
                h4_rows_written += 1

    conn.close()
    summary = {
        "generated_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "symbols_count": len(syms),
        "daily_rows": daily_rows_written,
        "h4_rows": h4_rows_written,
        "daily_gz_bytes": os.path.getsize(daily_path),
        "h4_gz_bytes": os.path.getsize(h4_path),
        "elapsed_sec": round(time.time() - t0, 2),
        "per_symbol": audit_per_sym,
    }
    audit_path = os.path.join(out_dir, "microstructure_pit48m_coverage_audit.json")
    with open(audit_path, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2)
    print(
        f"[PANELS] Done in {summary['elapsed_sec']}s: daily={daily_rows_written:,} rows ({summary['daily_gz_bytes']/1e6:.2f} MB), "
        f"4h={h4_rows_written:,} rows ({summary['h4_gz_bytes']/1e6:.2f} MB)",
        flush=True,
    )
    return summary


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default="data/bybit_micro_pit48m_15m.sqlite")
    ap.add_argument("--schedule-csv", required=True)
    ap.add_argument("--out-dir", required=True)
    args = ap.parse_args()
    build_panels(args.db, args.schedule_csv, args.out_dir)


if __name__ == "__main__":
    main()
