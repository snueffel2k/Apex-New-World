#!/usr/bin/env python3
"""
Apex v8.0-LEAN — Resumable 48M PIT-40 15m Bybit V5 Microstructure Backfiller
============================================================================
Zero-dependency Python 3.9+ stdlib script that builds `bybit_micro_pit48m_15m.sqlite`
covering ALL causal PIT-40 symbols (2022-11..2026-12) across 4 native Bybit V5 tables:
  1. micro_klines_15m         (15m OHLCV + quote turnover)
  2. micro_open_interest_15m  (15m Open Interest in base asset units)
  3. micro_premium_index_15m  (15m Perp-Spot Premium Index OHLC)
  4. micro_account_ratio_15m  (15m Long/Short Account Ratio; plus VIEW micro_account_ratio_1h)

Features:
- Seeds overlapping rows from `bybit_micro_15m_2y.sqlite` (when present) to avoid redundant API calls.
- Queries exact [first_1h_ms, last_1h_ms] per symbol from `research_pit_48m.sqlite` so no calls
  are wasted on pre-listing or post-delisting ranges.
- Uses 60-day chunked work items across persistent HTTP/1.1 keep-alive connections + token-bucket
  rate limiting + exponential backoff + per-chunk resumable SQLite `fetch_progress`.
"""

import argparse
import csv
import datetime
import http.client
import json
import os
import queue
import sqlite3
import sys
import threading
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Dict, List, Optional, Sequence, Tuple

STEP_15M_MS = 900_000
DAY_MS = 86_400_000
CHUNK_DAYS = 45
CHUNK_MS = CHUNK_DAYS * DAY_MS

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS micro_klines_15m (
  symbol TEXT NOT NULL,
  open_time INTEGER NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL,
  turnover REAL NOT NULL,
  PRIMARY KEY (symbol, open_time)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS micro_open_interest_15m (
  symbol TEXT NOT NULL,
  ts INTEGER NOT NULL,
  open_interest REAL NOT NULL,
  PRIMARY KEY (symbol, ts)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS micro_premium_index_15m (
  symbol TEXT NOT NULL,
  open_time INTEGER NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  PRIMARY KEY (symbol, open_time)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS micro_account_ratio_15m (
  symbol TEXT NOT NULL,
  ts INTEGER NOT NULL,
  buy_ratio REAL NOT NULL,
  sell_ratio REAL NOT NULL,
  PRIMARY KEY (symbol, ts)
) WITHOUT ROWID;

CREATE VIEW IF NOT EXISTS micro_account_ratio_1h AS
SELECT symbol, ts, buy_ratio, sell_ratio
FROM micro_account_ratio_15m
WHERE (ts % 3600000) = 0;

CREATE TABLE IF NOT EXISTS fetch_progress (
  symbol TEXT NOT NULL,
  table_name TEXT NOT NULL,
  chunk_start_ms INTEGER NOT NULL,
  chunk_end_ms INTEGER NOT NULL,
  row_count INTEGER NOT NULL,
  status TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (symbol, table_name, chunk_start_ms, chunk_end_ms)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS export_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
"""


def parse_utc_ms(iso_str: str) -> int:
    s = iso_str.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    dt = datetime.datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    return int(dt.timestamp() * 1000)


class TokenBucket:
    def __init__(self, rate_per_sec: float, capacity: Optional[float] = None) -> None:
        self.rate = max(1.0, float(rate_per_sec))
        self.capacity = float(capacity if capacity is not None else max(10.0, self.rate))
        self.tokens = self.capacity
        self.last = time.monotonic()
        self.lock = threading.Lock()
        self.backoff_until = 0.0

    def penalize(self, seconds: float) -> None:
        with self.lock:
            now = time.monotonic()
            self.backoff_until = max(self.backoff_until, now + seconds)
            self.tokens = 0.0

    def acquire(self) -> None:
        while True:
            with self.lock:
                now = time.monotonic()
                if now < self.backoff_until:
                    sleep_for = self.backoff_until - now
                else:
                    elapsed = now - self.last
                    self.last = now
                    self.tokens = min(self.capacity, self.tokens + elapsed * self.rate)
                    if self.tokens >= 1.0:
                        self.tokens -= 1.0
                        return
                    sleep_for = (1.0 - self.tokens) / self.rate
            time.sleep(min(sleep_for, 1.0))


_tls = threading.local()


def _get_conn() -> http.client.HTTPSConnection:
    conn = getattr(_tls, "conn", None)
    if conn is None:
        conn = http.client.HTTPSConnection("api.bybit.com", timeout=20)
        _tls.conn = conn
    return conn


def _reset_conn() -> None:
    conn = getattr(_tls, "conn", None)
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass
    _tls.conn = None


def bybit_get_json(path: str, bucket: TokenBucket, max_retries: int = 8) -> dict:
    for attempt in range(max_retries):
        bucket.acquire()
        try:
            conn = _get_conn()
            conn.request(
                "GET",
                path,
                headers={
                    "User-Agent": "ApexQuantResearch/8.0",
                    "Connection": "keep-alive",
                },
            )
            resp = conn.getresponse()
            raw = resp.read()
            if resp.status == 429 or resp.status == 403:
                wait_s = min(15.0, 1.5 * (2 ** attempt))
                bucket.penalize(wait_s)
                _reset_conn()
                continue
            if resp.status >= 500:
                _reset_conn()
                time.sleep(min(10.0, 0.5 * (2 ** attempt)))
                continue
            data = json.loads(raw.decode("utf-8"))
            rc = data.get("retCode", -1)
            if rc == 0:
                return data
            if rc in (10006, 10018):  # Bybit rate limit
                wait_s = min(15.0, 1.5 * (2 ** attempt))
                bucket.penalize(wait_s)
                continue
            if rc in (10001, 110001):  # invalid/unknown symbol or empty window
                return {"retCode": rc, "result": {"list": []}}
            # Transient error
            time.sleep(min(8.0, 0.5 * (2 ** attempt)))
        except Exception:
            _reset_conn()
            time.sleep(min(10.0, 0.4 * (2 ** attempt)))
    raise RuntimeError(f"Failed Bybit GET after {max_retries} retries: {path}")


def fetch_chunk(
    symbol: str, table_name: str, start_ms: int, end_ms: int, bucket: TokenBucket
) -> List[tuple]:
    """Backwards-paginated fetch over [start_ms, end_ms] inclusive."""
    rows_by_ts: Dict[int, tuple] = {}
    cur_end = end_ms
    sym_q = urllib.parse.quote(symbol)

    while cur_end >= start_ms:
        if table_name == "micro_klines_15m":
            path = (
                f"/v5/market/kline?category=linear&symbol={sym_q}&interval=15"
                f"&start={start_ms}&end={cur_end}&limit=1000"
            )
            data = bybit_get_json(path, bucket)
            lst = data.get("result", {}).get("list") or []
            if not lst:
                break
            min_ts = None
            for item in lst:
                ts = int(item[0])
                if min_ts is None or ts < min_ts:
                    min_ts = ts
                if start_ms <= ts <= end_ms:
                    rows_by_ts[ts] = (
                        symbol,
                        ts,
                        float(item[1]),
                        float(item[2]),
                        float(item[3]),
                        float(item[4]),
                        float(item[5]),
                        float(item[6]),
                    )
            if min_ts is None or min_ts >= cur_end:
                break
            cur_end = min_ts - 1

        elif table_name == "micro_premium_index_15m":
            path = (
                f"/v5/market/premium-index-price-kline?category=linear&symbol={sym_q}&interval=15"
                f"&start={start_ms}&end={cur_end}&limit=1000"
            )
            data = bybit_get_json(path, bucket)
            lst = data.get("result", {}).get("list") or []
            if not lst:
                break
            min_ts = None
            for item in lst:
                ts = int(item[0])
                if min_ts is None or ts < min_ts:
                    min_ts = ts
                if start_ms <= ts <= end_ms:
                    rows_by_ts[ts] = (
                        symbol,
                        ts,
                        float(item[1]),
                        float(item[2]),
                        float(item[3]),
                        float(item[4]),
                    )
            if min_ts is None or min_ts >= cur_end:
                break
            cur_end = min_ts - 1

        elif table_name == "micro_open_interest_15m":
            path = (
                f"/v5/market/open-interest?category=linear&symbol={sym_q}&intervalTime=15min"
                f"&startTime={start_ms}&endTime={cur_end}&limit=200"
            )
            data = bybit_get_json(path, bucket)
            lst = data.get("result", {}).get("list") or []
            if not lst:
                break
            min_ts = None
            for item in lst:
                ts = int(item["timestamp"])
                if min_ts is None or ts < min_ts:
                    min_ts = ts
                if start_ms <= ts <= end_ms:
                    rows_by_ts[ts] = (symbol, ts, float(item["openInterest"]))
            if min_ts is None or min_ts >= cur_end:
                break
            cur_end = min_ts - 1

        elif table_name == "micro_account_ratio_15m":
            path = (
                f"/v5/market/account-ratio?category=linear&symbol={sym_q}&period=15min"
                f"&startTime={start_ms}&endTime={cur_end}&limit=500"
            )
            data = bybit_get_json(path, bucket)
            lst = data.get("result", {}).get("list") or []
            if not lst:
                break
            min_ts = None
            for item in lst:
                ts = int(item["timestamp"])
                if min_ts is None or ts < min_ts:
                    min_ts = ts
                if start_ms <= ts <= end_ms:
                    rows_by_ts[ts] = (
                        symbol,
                        ts,
                        float(item["buyRatio"]),
                        float(item["sellRatio"]),
                    )
            if min_ts is None or min_ts >= cur_end:
                break
            cur_end = min_ts - 1
        else:
            raise ValueError(f"Unknown table: {table_name}")

    return [rows_by_ts[k] for k in sorted(rows_by_ts)]


def seed_from_2y_db(out_conn: sqlite3.Connection, seed_db_path: str, pit_symbols: Sequence[str]) -> Dict[Tuple[str, str], Tuple[int, int]]:
    """
    Copies existing 15m rows for overlapping PIT-40 symbols from `bybit_micro_15m_2y.sqlite`
    and returns {(symbol, table): (min_ts, max_ts)} already covered by seed.
    """
    covered: Dict[Tuple[str, str], Tuple[int, int]] = {}
    if not seed_db_path or not os.path.exists(seed_db_path):
        return covered

    already_seeded = out_conn.execute(
        "SELECT value FROM export_meta WHERE key = 'seed_2y_completed'"
    ).fetchone()
    pit_set = set(pit_symbols)

    if not already_seeded:
        print(f"[SEED] Copying overlapping 15m rows from {seed_db_path} ...", flush=True)
        t0 = time.time()
        out_conn.execute("ATTACH DATABASE ? AS seed_db", (seed_db_path,))
        placeholders = ",".join("?" for _ in pit_symbols)
        for tbl in ("micro_klines_15m", "micro_open_interest_15m", "micro_premium_index_15m"):
            out_conn.execute(
                f"INSERT OR IGNORE INTO {tbl} SELECT * FROM seed_db.{tbl} WHERE symbol IN ({placeholders})",
                list(pit_symbols),
            )
        out_conn.execute(
            "INSERT OR REPLACE INTO export_meta (key, value) VALUES ('seed_2y_completed', ?)",
            (datetime.datetime.now(datetime.timezone.utc).isoformat(),),
        )
        out_conn.commit()
        out_conn.execute("DETACH DATABASE seed_db")
        print(f"[SEED] Done in {time.time() - t0:.1f}s", flush=True)

    # Read actual contiguous coverage from seed_db (only trust seed ranges that exist in seed_db)
    sconn = sqlite3.connect(f"file:{seed_db_path}?mode=ro", uri=True)
    for tbl, col in (
        ("micro_klines_15m", "open_time"),
        ("micro_open_interest_15m", "ts"),
        ("micro_premium_index_15m", "open_time"),
    ):
        for sym, mn, mx, cnt in sconn.execute(
            f"SELECT symbol, MIN({col}), MAX({col}), COUNT(*) FROM {tbl} GROUP BY symbol"
        ):
            if sym in pit_set and cnt > 50_000 and mn is not None and mx is not None:
                # Verify density >= 98% of expected 15m bars before trusting contiguous span
                expected = (mx - mn) / STEP_15M_MS + 1
                if cnt >= expected * 0.98:
                    covered[(sym, tbl)] = (int(mn), int(mx))
    sconn.close()
    print(f"[SEED] Contiguous verified seed ranges: {len(covered)} (symbol, table) pairs", flush=True)
    return covered


def subtract_interval(lo: int, hi: int, cut: Optional[Tuple[int, int]]) -> List[Tuple[int, int]]:
    if lo > hi:
        return []
    if cut is None:
        return [(lo, hi)]
    c0, c1 = cut
    if c1 < lo or c0 > hi:
        return [(lo, hi)]
    out: List[Tuple[int, int]] = []
    if lo < c0:
        out.append((lo, c0 - STEP_15M_MS))
    if hi > c1:
        out.append((c1 + STEP_15M_MS, hi))
    return [(a, b) for a, b in out if a <= b]


def chunk_range(lo: int, hi: int) -> List[Tuple[int, int]]:
    chunks: List[Tuple[int, int]] = []
    cur = lo
    while cur <= hi:
        nxt = min(hi, cur + CHUNK_MS - STEP_15M_MS)
        chunks.append((cur, nxt))
        cur = nxt + STEP_15M_MS
    return chunks


def load_pit_symbols(schedule_csv: str, pit_db_path: str, start_ms: int, end_ms: int) -> List[Tuple[str, int, int]]:
    with open(schedule_csv, newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    syms = sorted({r["symbol"] for r in rows if str(r.get("in_pit40", "1")) in ("1", "True", "true")})

    pconn = sqlite3.connect(f"file:{pit_db_path}?mode=ro", uri=True)
    spans: List[Tuple[str, int, int]] = []
    for s in syms:
        krow = pconn.execute(
            "SELECT MIN(open_time), MAX(open_time) FROM pit_klines WHERE symbol=? AND interval='1h'",
            (s,),
        ).fetchone()
        irow = pconn.execute(
            "SELECT delivery_time_ms FROM pit_instruments WHERE symbol=?",
            (s,),
        ).fetchone()
        lo = max(start_ms, int(krow[0])) if krow and krow[0] is not None else start_ms
        hi_k = int(krow[1]) + 3600_000 if krow and krow[1] is not None else end_ms
        if irow and irow[0] is not None and int(irow[0]) > 0:
            hi_k = min(hi_k, int(irow[0]))
        hi = min(end_ms, hi_k)
        # Align to 15m grid
        lo = (lo // STEP_15M_MS) * STEP_15M_MS
        hi = (hi // STEP_15M_MS) * STEP_15M_MS
        if lo <= hi:
            spans.append((s, lo, hi))
    pconn.close()
    return spans


def main() -> None:
    ap = argparse.ArgumentParser(description="Backfill 48M PIT-40 15m Bybit microstructure SQLite DB")
    ap.add_argument("--pit-db", default="data/research_pit_48m.sqlite")
    ap.add_argument("--seed-db", default="data/bybit_micro_15m_2y.sqlite")
    ap.add_argument("--schedule-csv", required=True)
    ap.add_argument("--out-db", default="data/bybit_micro_pit48m_15m.sqlite")
    ap.add_argument("--start-utc", default="2022-11-01T00:00:00Z")
    ap.add_argument("--end-utc", default="2026-12-02T00:00:00Z")
    ap.add_argument("--workers", type=int, default=24)
    ap.add_argument("--rate-limit-rps", type=float, default=55.0)
    ap.add_argument("--max-chunks", type=int, default=0, help="Optional cap on chunks per invocation (0 = unlimited)")
    ap.add_argument("--symbols", default="", help="Optional comma-separated symbol subset")
    args = ap.parse_args()

    start_ms = parse_utc_ms(args.start_utc)
    end_ms = parse_utc_ms(args.end_utc)

    spans = load_pit_symbols(args.schedule_csv, args.pit_db, start_ms, end_ms)
    if args.symbols.strip():
        want = {s.strip().upper() for s in args.symbols.split(",") if s.strip()}
        spans = [x for x in spans if x[0] in want]

    os.makedirs(os.path.dirname(os.path.abspath(args.out_db)), exist_ok=True)
    out_conn = sqlite3.connect(args.out_db, timeout=60.0, check_same_thread=False)
    out_conn.execute("PRAGMA journal_mode=WAL")
    out_conn.execute("PRAGMA synchronous=NORMAL")
    out_conn.execute("PRAGMA cache_size=-131072")
    out_conn.execute("PRAGMA temp_store=MEMORY")
    out_conn.executescript(SCHEMA_SQL)
    out_conn.commit()

    pit_syms = [s for s, _, _ in spans]
    covered = seed_from_2y_db(out_conn, args.seed_db, pit_syms)

    done_chunks = {
        (r[0], r[1], int(r[2]), int(r[3]))
        for r in out_conn.execute(
            "SELECT symbol, table_name, chunk_start_ms, chunk_end_ms FROM fetch_progress WHERE status IN ('DONE', 'EMPTY')"
        )
    }

    tables = (
        "micro_klines_15m",
        "micro_open_interest_15m",
        "micro_premium_index_15m",
        "micro_account_ratio_15m",
    )
    work_items: List[Tuple[str, str, int, int]] = []
    for sym, lo, hi in spans:
        for tbl in tables:
            sub_ranges = subtract_interval(lo, hi, covered.get((sym, tbl)))
            for rlo, rhi in sub_ranges:
                for clo, chi in chunk_range(rlo, rhi):
                    if (sym, tbl, clo, chi) not in done_chunks:
                        work_items.append((sym, tbl, clo, chi))

    # Interleave tables so Bybit endpoints distribute evenly across workers
    work_items.sort(key=lambda x: (x[2], x[1], x[0]))
    pending_before = len(work_items)
    if args.max_chunks > 0 and len(work_items) > args.max_chunks:
        work_items = work_items[: args.max_chunks]
    total_chunks = len(work_items)
    remaining_after = pending_before - total_chunks
    print(
        f"[PLAN] Symbols={len(spans)} | Wave chunks={total_chunks:,}/{pending_before:,} "
        f"(already done={len(done_chunks):,}, remaining_after={remaining_after:,}) | workers={args.workers} | rps={args.rate_limit_rps}",
        flush=True,
    )

    if total_chunks == 0:
        print("[DONE] All chunks already completed!", flush=True)
    else:
        bucket = TokenBucket(args.rate_limit_rps)
        write_lock = threading.Lock()
        insert_sql = {
            "micro_klines_15m": "INSERT OR IGNORE INTO micro_klines_15m VALUES (?,?,?,?,?,?,?,?)",
            "micro_open_interest_15m": "INSERT OR IGNORE INTO micro_open_interest_15m VALUES (?,?,?)",
            "micro_premium_index_15m": "INSERT OR IGNORE INTO micro_premium_index_15m VALUES (?,?,?,?,?,?)",
            "micro_account_ratio_15m": "INSERT OR IGNORE INTO micro_account_ratio_15m VALUES (?,?,?,?)",
        }

        t_start = time.time()
        completed = 0
        total_rows_inserted = 0
        errors: List[str] = []

        def run_one(item: Tuple[str, str, int, int]) -> Tuple[str, str, int, int, int]:
            sym, tbl, clo, chi = item
            rows = fetch_chunk(sym, tbl, clo, chi, bucket)
            now_ms = int(time.time() * 1000)
            status = "DONE" if rows else "EMPTY"
            with write_lock:
                out_conn.execute("BEGIN")
                if rows:
                    out_conn.executemany(insert_sql[tbl], rows)
                out_conn.execute(
                    "INSERT OR REPLACE INTO fetch_progress VALUES (?,?,?,?,?,?,?)",
                    (sym, tbl, clo, chi, len(rows), status, now_ms),
                )
                out_conn.execute("COMMIT")
            return sym, tbl, clo, chi, len(rows)

        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            futs = [pool.submit(run_one, it) for it in work_items]
            for fut in as_completed(futs):
                try:
                    sym, tbl, clo, chi, nrows = fut.result()
                    completed += 1
                    total_rows_inserted += nrows
                    if completed % 100 == 0 or completed == total_chunks:
                        elapsed = time.time() - t_start
                        rate = completed / max(elapsed, 0.1)
                        eta_min = (total_chunks - completed) / max(rate, 1e-6) / 60.0
                        print(
                            f"[PROGRESS] {completed:,}/{total_chunks:,} ({completed/total_chunks*100:.1f}%) | "
                            f"rows+={total_rows_inserted:,} | elapsed={elapsed/60:.1f}m | ETA={eta_min:.1f}m",
                            flush=True,
                        )
                except Exception as exc:
                    errors.append(str(exc))
                    print(f"[ERROR] {exc}", file=sys.stderr, flush=True)

        if errors:
            print(f"[WARN] Completed with {len(errors)} chunk errors! Re-run to resume.", file=sys.stderr, flush=True)
            sys.exit(2)

    # Record summary metadata and checkpoint WAL cleanly
    counts = {}
    for tbl in tables:
        c, syms_c = out_conn.execute(f"SELECT COUNT(*), COUNT(DISTINCT symbol) FROM {tbl}").fetchone()
        counts[tbl] = {"rows": int(c), "symbols": int(syms_c)}
    meta = {
        "schema_version": "v8.0-micro-pit48m-15m-v1",
        "built_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "start_utc": args.start_utc,
        "end_utc": args.end_utc,
        "pit40_symbol_count": str(len(spans)),
        "table_counts_json": json.dumps(counts),
    }
    for k, v in meta.items():
        out_conn.execute("INSERT OR REPLACE INTO export_meta (key, value) VALUES (?, ?)", (k, v))
    out_conn.commit()
    out_conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    out_conn.close()
    print(f"[SUMMARY] {json.dumps(counts, indent=2)}", flush=True)


if __name__ == "__main__":
    main()
