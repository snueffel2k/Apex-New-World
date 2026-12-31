#!/usr/bin/env python3
"""
Fetch full 6-year Binance Spot `PAXGUSDT` 1D OHLCV (`2020-08-28 .. 2026-12-31`)
plus live Bybit Spot `XAUTUSDT` 1D OHLCV (`2025-04-11 .. 2026-12-31`) for
tracking-error verification.

Used for the one-time, pre-frozen 6-year Lockbox Unseal (K=13..15):
  - Binance Spot PAXGUSDT listing date is 2020-08-28 (126 full calendar days /
    18 weeks prior to Era 0 start 2021-01-01 -> full 12W = 84d causal warmup).
  - Verifies 0 calendar gaps across the entire 6-year panel.
"""

from __future__ import annotations

import argparse
import csv
import datetime
import gzip
import json
import os
from typing import List

from fetch_paxg_xaut_era2_spot import (
    compute_tracking_stats,
    fetch_binance_spot_1d,
    fetch_bybit_spot_1d,
    verify_continuity,
)

START_DATE = "2020-08-27"
EXPECTED_PAXG_FIRST_DATE = "2020-08-28"
END_DATE = "2026-12-31"


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Fetch 6-year Binance Spot PAXGUSDT 1D OHLCV (2020-08-28..2026-12-31) + XAUTUSDT audit"
    )
    parser.add_argument("--out-csv-gz", required=True, help="Output .csv.gz path")
    parser.add_argument("--out-meta-json", required=True, help="Output metadata & continuity JSON path")
    parser.add_argument("--compare-era2-csv-gz", default=None, help="Optional Wave-3B Era-2 CSV.gz for 1:1 parity check")
    args = parser.parse_args()

    paxg = fetch_binance_spot_1d("PAXGUSDT", START_DATE, END_DATE)
    xaut = fetch_bybit_spot_1d("XAUTUSDT", "2025-04-01", END_DATE)

    paxg_first = paxg[0]["date_utc"] if paxg else EXPECTED_PAXG_FIRST_DATE
    paxg_audit = verify_continuity(paxg, paxg_first, END_DATE)
    xaut_first = xaut[0]["date_utc"] if xaut else "2025-04-11"
    xaut_audit = verify_continuity(xaut, xaut_first, END_DATE)
    tracking = compute_tracking_stats(paxg, xaut)

    era2_parity = None
    if args.compare_era2_csv_gz and os.path.exists(args.compare_era2_csv_gz):
        p_map = {r["date_utc"]: r for r in paxg}
        checked = 0
        mismatches = 0
        max_close_diff = 0.0
        with gzip.open(args.compare_era2_csv_gz, "rt", encoding="utf-8") as f:
            for row in csv.DictReader(f):
                if row["symbol"] != "PAXGUSDT":
                    continue
                d = row["date_utc"]
                checked += 1
                cur = p_map.get(d)
                if cur is None:
                    mismatches += 1
                    continue
                diff = abs(cur["close"] - float(row["close"]))
                if diff > max_close_diff:
                    max_close_diff = diff
                if diff > 1e-8 or abs(cur["open"] - float(row["open"])) > 1e-8:
                    mismatches += 1
        era2_parity = {
            "checked_bars": checked,
            "mismatches": mismatches,
            "max_close_diff": max_close_diff,
            "exact_parity": mismatches == 0 and checked > 0,
        }

    # Era-0 warmup check: days strictly before 2021-01-01
    era0_warmup_days = sum(1 for r in paxg if r["date_utc"] < "2021-01-01")
    era1_warmup_days = sum(1 for r in paxg if r["date_utc"] < "2022-12-01")

    os.makedirs(os.path.dirname(os.path.abspath(args.out_csv_gz)), exist_ok=True)
    fieldnames = [
        "symbol",
        "exchange",
        "date_utc",
        "open_time_ms",
        "open",
        "high",
        "low",
        "close",
        "volume",
        "turnover_usd",
    ]
    with gzip.open(args.out_csv_gz, "wt", encoding="utf-8", newline="") as f:
        wr = csv.DictWriter(f, fieldnames=fieldnames)
        wr.writeheader()
        for r in paxg + xaut:
            wr.writerow(r)

    meta = {
        "fetched_at_utc": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "window_policy": "FULL_6Y_LOCKBOX_UNSEAL (2020-08-28..2026-12-31, K=13..15 pre-frozen)",
        "requested_start_date": START_DATE,
        "binance_listing_start_date": paxg_first,
        "era0_warmup_days_before_2021_01_01": era0_warmup_days,
        "era0_warmup_sufficient_12w": era0_warmup_days >= 85,
        "era1_warmup_days_before_2022_12_01": era1_warmup_days,
        "paxg_binance_spot": paxg_audit,
        "xaut_bybit_spot": xaut_audit,
        "paxg_vs_xaut_tracking_overlap": tracking,
        "wave3b_era2_parity": era2_parity,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out_meta_json)), exist_ok=True)
    with open(args.out_meta_json, "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)
    print(json.dumps(meta, indent=2))
    assert paxg_audit["complete"] and paxg_audit["gaps"] == 0, f"PAXG continuity failed: {paxg_audit}"
    assert era0_warmup_days >= 85, f"Insufficient Era 0 warmup days: {era0_warmup_days}"
    if era2_parity is not None:
        assert era2_parity["exact_parity"], f"Era 2 PAXG parity mismatch: {era2_parity}"


if __name__ == "__main__":
    main()
