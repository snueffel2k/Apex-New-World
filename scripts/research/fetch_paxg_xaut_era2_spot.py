#!/usr/bin/env python3
"""
Fetch strictly Era-2 (+ 12W causal warmup) 1D Spot OHLCV for Gold tokens:
  1. PAXGUSDT (Binance Spot, 2024-08-01 .. 2026-11-30) — continuous full Era-2 + 12W warmup
  2. XAUTUSDT (Bybit Spot, 2025-04-11 .. 2026-11-30)   — live Bybit Spot gold listing for tracking check

STRICT OOS PROTECTION:
  - Never fetches or touches Era 1 OOS (2022-12..2024-11 performance) or Era 0 (2021-2022).
  - Earliest candle fetched is 2024-08-01 (strictly causal 12W warmup before Era 2 start 2024-12-01).
  - Last candle fetched is 2026-11-30 (exact Era 2 end date matching K13-A).
"""

from __future__ import annotations

import argparse
import csv
import datetime
import gzip
import json
import math
import os
import time
import urllib.parse
import urllib.request
from typing import Dict, List, Tuple

DAY_MS = 86_400_000
START_DATE = "2024-08-01"
END_DATE = "2026-11-30"


def date_to_ms(d: str) -> int:
    dt = datetime.datetime.strptime(d, "%Y-%m-%d").replace(tzinfo=datetime.timezone.utc)
    return int(dt.timestamp() * 1000)


def ms_to_date(ms: int) -> str:
    return datetime.datetime.fromtimestamp(ms / 1000.0, tz=datetime.timezone.utc).strftime("%Y-%m-%d")


def fetch_json(url: str, timeout: float = 15.0) -> object:
    req = urllib.request.Request(url, headers={"User-Agent": "Apex-v80-Research/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fetch_binance_spot_1d(symbol: str, start_date: str, end_date: str) -> List[dict]:
    start_ms = date_to_ms(start_date)
    end_ms = date_to_ms(end_date)
    rows: Dict[int, dict] = {}
    cur = start_ms
    while cur <= end_ms:
        params = urllib.parse.urlencode({
            "symbol": symbol,
            "interval": "1d",
            "startTime": cur,
            "endTime": end_ms + DAY_MS - 1,
            "limit": 1000,
        })
        url = f"https://api.binance.com/api/v3/klines?{params}"
        data = fetch_json(url)
        if not isinstance(data, list) or not data:
            break
        max_ot = cur
        for k in data:
            ot = int(k[0])
            if ot < start_ms or ot > end_ms:
                continue
            rows[ot] = {
                "symbol": symbol,
                "exchange": "BINANCE_SPOT",
                "date_utc": ms_to_date(ot),
                "open_time_ms": ot,
                "open": float(k[1]),
                "high": float(k[2]),
                "low": float(k[3]),
                "close": float(k[4]),
                "volume": float(k[5]),
                "turnover_usd": float(k[7]),
            }
            if ot > max_ot:
                max_ot = ot
        if len(data) < 1000 or max_ot < cur:
            break
        cur = max_ot + DAY_MS
        time.sleep(0.15)
    return [rows[k] for k in sorted(rows.keys())]


def fetch_bybit_spot_1d(symbol: str, start_date: str, end_date: str) -> List[dict]:
    start_ms = date_to_ms(start_date)
    end_ms = date_to_ms(end_date)
    rows: Dict[int, dict] = {}
    cur_end = end_ms
    while cur_end >= start_ms:
        params = urllib.parse.urlencode({
            "category": "spot",
            "symbol": symbol,
            "interval": "D",
            "start": start_ms,
            "end": cur_end,
            "limit": 1000,
        })
        url = f"https://api.bybit.com/v5/market/kline?{params}"
        payload = fetch_json(url)
        assert isinstance(payload, dict) and payload.get("retCode") == 0, f"Bybit error: {payload}"
        lst = payload["result"]["list"]
        if not lst:
            break
        min_ot = cur_end
        for k in lst:
            ot = int(k[0])
            if ot < start_ms or ot > end_ms:
                continue
            rows[ot] = {
                "symbol": symbol,
                "exchange": "BYBIT_SPOT",
                "date_utc": ms_to_date(ot),
                "open_time_ms": ot,
                "open": float(k[1]),
                "high": float(k[2]),
                "low": float(k[3]),
                "close": float(k[4]),
                "volume": float(k[5]),
                "turnover_usd": float(k[6]),
            }
            if ot < min_ot:
                min_ot = ot
        if len(lst) < 1000 or min_ot >= cur_end:
            break
        cur_end = min_ot - DAY_MS
        time.sleep(0.15)
    return [rows[k] for k in sorted(rows.keys())]


def compute_tracking_stats(paxg_rows: List[dict], xaut_rows: List[dict]) -> dict:
    p_by_d = {r["date_utc"]: r for r in paxg_rows}
    x_by_d = {r["date_utc"]: r for r in xaut_rows}
    overlap = sorted(set(p_by_d.keys()) & set(x_by_d.keys()))
    if len(overlap) < 10:
        return {"overlap_days": len(overlap)}
    p_rets: List[float] = []
    x_rets: List[float] = []
    diffs_bps: List[float] = []
    px_spread_bps: List[float] = []
    for i in range(1, len(overlap)):
        d0, d1 = overlap[i - 1], overlap[i]
        if date_to_ms(d1) - date_to_ms(d0) != DAY_MS:
            continue
        pr = p_by_d[d1]["close"] / p_by_d[d0]["close"] - 1.0
        xr = x_by_d[d1]["close"] / x_by_d[d0]["close"] - 1.0
        p_rets.append(pr)
        x_rets.append(xr)
        diffs_bps.append((xr - pr) * 10_000.0)
        px_spread_bps.append((x_by_d[d1]["close"] / p_by_d[d1]["close"] - 1.0) * 10_000.0)

    n = len(p_rets)
    mp = sum(p_rets) / n
    mx = sum(x_rets) / n
    cov = sum((a - mp) * (b - mx) for a, b in zip(p_rets, x_rets))
    vp = sum((a - mp) ** 2 for a in p_rets)
    vx = sum((b - mx) ** 2 for b in x_rets)
    corr = cov / math.sqrt(vp * vx) if vp > 0 and vx > 0 else 0.0
    md = sum(diffs_bps) / n
    sd_diff = math.sqrt(sum((x - md) ** 2 for x in diffs_bps) / max(1, n - 1))
    te_ann_pct = (sd_diff / 100.0) * math.sqrt(365.0)
    paxg_cum_pct = (p_by_d[overlap[-1]]["close"] / p_by_d[overlap[0]]["close"] - 1.0) * 100.0
    xaut_cum_pct = (x_by_d[overlap[-1]]["close"] / x_by_d[overlap[0]]["close"] - 1.0) * 100.0
    return {
        "overlap_start": overlap[0],
        "overlap_end": overlap[-1],
        "overlap_days": len(overlap),
        "daily_ret_pairs": n,
        "daily_return_pearson_corr": round(corr, 5),
        "daily_diff_mean_bps": round(md, 3),
        "daily_diff_std_bps": round(sd_diff, 3),
        "annualized_tracking_error_pct": round(te_ann_pct, 3),
        "price_basis_mean_bps": round(sum(px_spread_bps) / len(px_spread_bps), 2),
        "price_basis_min_bps": round(min(px_spread_bps), 2),
        "price_basis_max_bps": round(max(px_spread_bps), 2),
        "paxg_overlap_cum_ret_pct": round(paxg_cum_pct, 3),
        "xaut_overlap_cum_ret_pct": round(xaut_cum_pct, 3),
        "paxg_median_turnover_usd": round(sorted(p_by_d[d]["turnover_usd"] for d in overlap)[len(overlap) // 2], 2),
        "xaut_median_turnover_usd": round(sorted(x_by_d[d]["turnover_usd"] for d in overlap)[len(overlap) // 2], 2),
    }


def verify_continuity(rows: List[dict], expected_start: str, expected_end: str) -> dict:
    if not rows:
        return {"count": 0, "gaps": -1}
    gaps = 0
    for i in range(1, len(rows)):
        if rows[i]["open_time_ms"] - rows[i - 1]["open_time_ms"] != DAY_MS:
            gaps += 1
    expected_days = (date_to_ms(expected_end) - date_to_ms(expected_start)) // DAY_MS + 1
    return {
        "count": len(rows),
        "expected_days": expected_days,
        "start_date": rows[0]["date_utc"],
        "end_date": rows[-1]["date_utc"],
        "gaps": gaps,
        "complete": (len(rows) == expected_days and gaps == 0 and rows[0]["date_utc"] == expected_start and rows[-1]["date_utc"] == expected_end),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Fetch Era-2 (+12W warmup) PAXGUSDT & XAUTUSDT 1D Spot OHLCV")
    parser.add_argument("--out-csv-gz", required=True, help="Output .csv.gz path")
    parser.add_argument("--out-meta-json", required=True, help="Output metadata & tracking JSON path")
    args = parser.parse_args()

    paxg = fetch_binance_spot_1d("PAXGUSDT", START_DATE, END_DATE)
    xaut = fetch_bybit_spot_1d("XAUTUSDT", START_DATE, END_DATE)

    paxg_audit = verify_continuity(paxg, START_DATE, END_DATE)
    xaut_audit = verify_continuity(xaut, xaut[0]["date_utc"] if xaut else START_DATE, END_DATE)
    tracking = compute_tracking_stats(paxg, xaut)

    os.makedirs(os.path.dirname(os.path.abspath(args.out_csv_gz)), exist_ok=True)
    fieldnames = ["symbol", "exchange", "date_utc", "open_time_ms", "open", "high", "low", "close", "volume", "turnover_usd"]
    with gzip.open(args.out_csv_gz, "wt", encoding="utf-8", newline="") as f:
        wr = csv.DictWriter(f, fieldnames=fieldnames)
        wr.writeheader()
        for r in paxg + xaut:
            wr.writerow(r)

    meta = {
        "fetched_at_utc": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "window_policy": "STRICT_ERA2_PLUS_12W_WARMUP_ONLY (2024-08-01..2026-11-30; Era 1/0 untouched)",
        "paxg_binance_spot": paxg_audit,
        "xaut_bybit_spot": xaut_audit,
        "paxg_vs_xaut_tracking_overlap": tracking,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out_meta_json)), exist_ok=True)
    with open(args.out_meta_json, "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)
    print(json.dumps(meta, indent=2))


if __name__ == "__main__":
    main()
