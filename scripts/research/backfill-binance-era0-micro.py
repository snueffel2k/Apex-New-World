#!/usr/bin/env python3
"""
Apex v8.0-LEAN — Binance Vision Era-0 (2021-12..2022-11) Microstructure Panel Builder
=====================================================================================
Downloads Binance USD-M Futures `daily/metrics` (OI + count_long_short_ratio +
toptrader ratios + taker vol ratio, available from 2021-12-01) and `monthly/premiumIndexKlines`
(1h Perp-Spot Basis, available from 2021-01) for all Era-0 PIT-40 symbols, and writes:
  - `microstructure_binance_era0_1d_panel.csv.gz` (2021-01..2022-11 basis + 2021-12..2022-11 OI/LS-ratio)
  - `microstructure_binance_era0_1h_panel.csv.gz` (2021-12..2022-11 hourly OI/LS-ratio + 2021-01..2022-11 hourly basis)

Authorized by Cross-Exchange Overlap Gate:
  Pooled Spearman(Bybit buy_ratio, Binance count_long_short_ratio) = +0.8050 (>= 0.70 PASS).
  `buy_ratio_proxy = count_long_short_ratio / (1 + count_long_short_ratio)`.
"""

import argparse
import csv
import datetime
import gzip
import io
import json
import os
import time
import urllib.request
import zipfile
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Dict, List, Optional, Set, Tuple


def load_era0_schedule(schedule_csv: str) -> Tuple[List[str], Set[Tuple[str, str]], Set[Tuple[str, str]]]:
    syms: Set[str] = set()
    pit40: Set[Tuple[str, str]] = set()
    top15: Set[Tuple[str, str]] = set()
    with open(schedule_csv, newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            ym = r["month_key"]
            sym = r["symbol"]
            if str(r.get("in_pit40", "0")) in ("1", "True", "true"):
                syms.add(sym)
                pit40.add((ym, sym))
            if str(r.get("in_e1_top15", "0")) in ("1", "True", "true"):
                top15.add((ym, sym))
    return sorted(syms), pit40, top15


import http.client
import threading

_tls = threading.local()


def _get_binance_conn() -> http.client.HTTPSConnection:
    conn = getattr(_tls, "conn", None)
    if conn is None:
        conn = http.client.HTTPSConnection("data.binance.vision", timeout=15)
        _tls.conn = conn
    return conn


def _reset_binance_conn() -> None:
    conn = getattr(_tls, "conn", None)
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass
    _tls.conn = None


def _fetch_zip_bytes(path: str, max_retries: int = 5) -> Optional[bytes]:
    for attempt in range(max_retries):
        try:
            conn = _get_binance_conn()
            conn.request("GET", path, headers={"User-Agent": "ApexQuant/8.0", "Connection": "keep-alive"})
            resp = conn.getresponse()
            raw = resp.read()
            if resp.status == 200:
                return raw
            if resp.status == 404:
                return None
            # 429 / 503 / transient CloudFront throttle -> backoff & retry
            _reset_binance_conn()
            time.sleep(min(8.0, 0.4 * (2 ** attempt)))
        except Exception:
            _reset_binance_conn()
            time.sleep(min(8.0, 0.3 * (2 ** attempt)))
    return None


def fetch_prem_month(args: Tuple[str, str]) -> List[Tuple[str, int, float, float, float]]:
    sym, ym = args
    path = f"/data/futures/um/monthly/premiumIndexKlines/{sym}/1h/{sym}-1h-{ym}.zip"
    raw = _fetch_zip_bytes(path)
    if not raw:
        return []
    try:
        zf = zipfile.ZipFile(io.BytesIO(raw))
        out: List[Tuple[str, int, float, float, float]] = []
        with zf.open(zf.namelist()[0]) as f:
            for row in csv.reader(io.TextIOWrapper(f, encoding="utf-8")):
                if not row or not row[0].isdigit():
                    continue
                out.append((sym, int(row[0]), float(row[2]), float(row[3]), float(row[4])))
        return out
    except Exception:
        return []


def _opt_float(val: Optional[str]) -> Optional[float]:
    if val is None:
        return None
    s = val.strip()
    if not s:
        return None
    try:
        return float(s)
    except ValueError:
        return None


def fetch_metrics_day(
    args: Tuple[str, str]
) -> List[Tuple[str, int, Optional[float], Optional[float], Optional[float], Optional[float], Optional[float], Optional[float]]]:
    sym, d = args
    path = f"/data/futures/um/daily/metrics/{sym}/{sym}-metrics-{d}.zip"
    raw = _fetch_zip_bytes(path)
    if not raw:
        return []
    try:
        zf = zipfile.ZipFile(io.BytesIO(raw))
        out = []
        with zf.open(zf.namelist()[0]) as f:
            for row in csv.DictReader(io.TextIOWrapper(f, encoding="utf-8")):
                ts_str = row["create_time"].strip()
                if ts_str.endswith(":00:00"):
                    dt = datetime.datetime.fromisoformat(ts_str).replace(tzinfo=datetime.timezone.utc)
                    ts_ms = int(dt.timestamp() * 1000)
                    out.append(
                        (
                            sym,
                            ts_ms,
                            _opt_float(row.get("sum_open_interest")),
                            _opt_float(row.get("sum_open_interest_value")),
                            _opt_float(row.get("count_long_short_ratio")),
                            _opt_float(row.get("count_toptrader_long_short_ratio")),
                            _opt_float(row.get("sum_toptrader_long_short_ratio")),
                            _opt_float(row.get("sum_taker_long_short_vol_ratio")),
                        )
                    )
        return out
    except Exception:
        return []


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--schedule-csv", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--workers", type=int, default=32)
    args = ap.parse_args()

    t0 = time.time()
    os.makedirs(args.out_dir, exist_ok=True)
    syms, pit40_flags, top15_flags = load_era0_schedule(args.schedule_csv)
    print(f"[BINANCE-ERA0] Symbols={len(syms)} | Fetching 2021-01..2022-11 1h premiumIndexKlines...", flush=True)

    months = [f"2021-{m:02d}" for m in range(1, 13)] + [f"2022-{m:02d}" for m in range(1, 12)]
    prem_by_sym_ts: Dict[Tuple[str, int], Tuple[float, float, float]] = {}
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futs = [pool.submit(fetch_prem_month, (s, ym)) for s in syms for ym in months]
        for fut in as_completed(futs):
            for sym, ts, hi, lo, cl in fut.result():
                prem_by_sym_ts[(sym, ts)] = (hi, lo, cl)
    print(f"[BINANCE-ERA0] Premium 1h rows={len(prem_by_sym_ts):,} in {time.time()-t0:.1f}s", flush=True)

    d0 = datetime.date(2021, 12, 1)
    d1 = datetime.date(2022, 11, 30)
    metric_tasks: List[Tuple[str, str]] = []
    live_months_by_sym: Dict[str, Set[str]] = defaultdict(set)
    for (s, ts) in prem_by_sym_ts:
        live_months_by_sym[s].add(datetime.datetime.fromtimestamp(ts / 1000, datetime.timezone.utc).strftime("%Y-%m"))

    cur_d = d0
    while cur_d <= d1:
        ym = cur_d.strftime("%Y-%m")
        ds = cur_d.isoformat()
        for s in syms:
            if ym in live_months_by_sym.get(s, set()):
                metric_tasks.append((s, ds))
        cur_d += datetime.timedelta(days=1)

    print(f"[BINANCE-ERA0] Fetching {len(metric_tasks):,} daily metrics ZIPs (2021-12..2022-11)...", flush=True)
    t1 = time.time()
    metrics_by_sym_ts: Dict[
        Tuple[str, int],
        Tuple[Optional[float], Optional[float], Optional[float], Optional[float], Optional[float], Optional[float]],
    ] = {}
    done_m = 0
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futs = [pool.submit(fetch_metrics_day, t) for t in metric_tasks]
        for fut in as_completed(futs):
            done_m += 1
            for sym, ts, oi, oiv, cnt_ls, topc_ls, tops_ls, taker_r in fut.result():
                metrics_by_sym_ts[(sym, ts)] = (oi, oiv, cnt_ls, topc_ls, tops_ls, taker_r)
            if done_m % 2500 == 0 or done_m == len(metric_tasks):
                print(
                    f"  [METRICS] {done_m:,}/{len(metric_tasks):,} ({done_m/len(metric_tasks)*100:.1f}%) rows={len(metrics_by_sym_ts):,} elapsed={time.time()-t1:.1f}s",
                    flush=True,
                )

    h1_path = os.path.join(args.out_dir, "microstructure_binance_era0_1h_panel.csv.gz")
    d1_path = os.path.join(args.out_dir, "microstructure_binance_era0_1d_panel.csv.gz")

    all_keys = sorted(set(prem_by_sym_ts.keys()) | set(metrics_by_sym_ts.keys()))
    h1_rows = 0
    d1_rows = 0

    daily_prem = defaultdict(list)
    daily_met = defaultdict(list)

    def _fmt(v: Optional[float], dec: int) -> str:
        return f"{v:.{dec}f}" if v is not None else ""

    with gzip.open(h1_path, "wt", encoding="utf-8", newline="") as f1:
        w1 = csv.writer(f1)
        w1.writerow(
            [
                "symbol",
                "ts_utc",
                "ts_ms",
                "in_pit40",
                "in_e1_top15",
                "premium_close_bps",
                "premium_min_bps",
                "premium_max_bps",
                "oi_base",
                "oi_notional_usd",
                "count_long_short_ratio",
                "buy_ratio_proxy",
                "count_toptrader_ls_ratio",
                "sum_toptrader_ls_ratio",
                "taker_ls_vol_ratio",
            ]
        )
        for sym, ts in all_keys:
            dt = datetime.datetime.fromtimestamp(ts / 1000, datetime.timezone.utc)
            ym = dt.strftime("%Y-%m")
            d_utc = dt.strftime("%Y-%m-%d")
            in_p40 = 1 if (ym, sym) in pit40_flags else 0
            in_t15 = 1 if (ym, sym) in top15_flags else 0
            pr = prem_by_sym_ts.get((sym, ts))
            mt = metrics_by_sym_ts.get((sym, ts))
            if pr:
                daily_prem[(sym, d_utc)].append(pr)
            if mt:
                daily_met[(sym, d_utc)].append((ts, mt))
            buy_proxy = (mt[2] / (1.0 + mt[2])) if (mt and mt[2] is not None and mt[2] >= 0) else None
            w1.writerow(
                [
                    sym,
                    dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    ts,
                    in_p40,
                    in_t15,
                    f"{pr[2]*10000:.3f}" if pr else "",
                    f"{pr[1]*10000:.3f}" if pr else "",
                    f"{pr[0]*10000:.3f}" if pr else "",
                    _fmt(mt[0], 4) if mt else "",
                    _fmt(mt[1], 2) if mt else "",
                    _fmt(mt[2], 4) if mt else "",
                    _fmt(buy_proxy, 4),
                    _fmt(mt[3], 4) if mt else "",
                    _fmt(mt[4], 4) if mt else "",
                    _fmt(mt[5], 4) if mt else "",
                ]
            )
            h1_rows += 1

    day_keys = sorted(set(daily_prem.keys()) | set(daily_met.keys()))
    prev_oi_by_sym: Dict[str, float] = {}
    with gzip.open(d1_path, "wt", encoding="utf-8", newline="") as fd:
        wd = csv.writer(fd)
        wd.writerow(
            [
                "symbol",
                "date_utc",
                "in_pit40",
                "in_e1_top15",
                "oi_close",
                "oi_notional_usd",
                "oi_chg_1d_pct",
                "premium_avg_bps",
                "premium_min_bps",
                "premium_max_bps",
                "acct_buy_ratio_proxy_avg",
                "acct_buy_ratio_proxy_min",
                "acct_buy_ratio_proxy_max",
                "count_long_short_ratio_avg",
                "count_toptrader_ls_avg",
                "sum_toptrader_ls_avg",
                "taker_ls_vol_ratio_avg",
            ]
        )
        for sym, d_utc in day_keys:
            ym = d_utc[:7]
            in_p40 = 1 if (ym, sym) in pit40_flags else 0
            in_t15 = 1 if (ym, sym) in top15_flags else 0
            prs = daily_prem.get((sym, d_utc), [])
            mts = sorted(daily_met.get((sym, d_utc), []), key=lambda x: x[0])

            p_avg = (sum(x[2] for x in prs) / len(prs) * 10000.0) if prs else None
            p_min = (min(x[1] for x in prs) * 10000.0) if prs else None
            p_max = (max(x[0] for x in prs) * 10000.0) if prs else None

            oi_c = oi_v = oi_chg = br_avg = br_min = br_max = cnt_avg = topc_avg = tops_avg = tkr_avg = None
            if mts:
                oi_vals = [x[1][0] for x in mts if x[1][0] is not None]
                oiv_vals = [x[1][1] for x in mts if x[1][1] is not None]
                if oi_vals:
                    oi_c = oi_vals[-1]
                    prev_oi = prev_oi_by_sym.get(sym)
                    oi_chg = ((oi_c - prev_oi) / prev_oi * 100.0) if (prev_oi and prev_oi > 0) else 0.0
                    prev_oi_by_sym[sym] = oi_c
                if oiv_vals:
                    oi_v = oiv_vals[-1]
                cnt_vals = [x[1][2] for x in mts if x[1][2] is not None and x[1][2] >= 0]
                if cnt_vals:
                    cnt_avg = sum(cnt_vals) / len(cnt_vals)
                    proxies = [c / (1.0 + c) for c in cnt_vals]
                    br_avg = sum(proxies) / len(proxies)
                    br_min = min(proxies)
                    br_max = max(proxies)
                topc_vals = [x[1][3] for x in mts if x[1][3] is not None]
                if topc_vals:
                    topc_avg = sum(topc_vals) / len(topc_vals)
                tops_vals = [x[1][4] for x in mts if x[1][4] is not None]
                if tops_vals:
                    tops_avg = sum(tops_vals) / len(tops_vals)
                tkr_vals = [x[1][5] for x in mts if x[1][5] is not None]
                if tkr_vals:
                    tkr_avg = sum(tkr_vals) / len(tkr_vals)

            wd.writerow(
                [
                    sym,
                    d_utc,
                    in_p40,
                    in_t15,
                    _fmt(oi_c, 4),
                    _fmt(oi_v, 2),
                    _fmt(oi_chg, 4),
                    _fmt(p_avg, 3),
                    _fmt(p_min, 3),
                    _fmt(p_max, 3),
                    _fmt(br_avg, 4),
                    _fmt(br_min, 4),
                    _fmt(br_max, 4),
                    _fmt(cnt_avg, 4),
                    _fmt(topc_avg, 4),
                    _fmt(tops_avg, 4),
                    _fmt(tkr_avg, 4),
                ]
            )
            d1_rows += 1

    meta = {
        "generated_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "symbols_count": len(syms),
        "h1_rows": h1_rows,
        "d1_rows": d1_rows,
        "h1_gz_bytes": os.path.getsize(h1_path),
        "d1_gz_bytes": os.path.getsize(d1_path),
        "elapsed_sec": round(time.time() - t0, 2),
    }
    with open(os.path.join(args.out_dir, "binance_era0_micro_summary.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)
    print(f"[BINANCE-ERA0] DONE: {json.dumps(meta)}", flush=True)


if __name__ == "__main__":
    main()
