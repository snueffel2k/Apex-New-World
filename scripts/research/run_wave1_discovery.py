#!/usr/bin/env python3
"""
Apex v8.0-LEAN — Sleeve-3 Discovery Wave 1 (K=8, 9, 10): Phase-1 Era-2 Discovery Runner
=======================================================================================
Strictly locked to ERA 2 (`2024-12-01 .. 2026-12-01`) — NEVER loads or evaluates Era 1
or Era 0! Evaluates the 3 frozen Phase-0 pre-registered hypotheses:
  - H-S3-1 (K=8):  Bull-Regime RS Compression Breakout (LONG-Only)
  - H-S3-2 (K=9):  48M PIT-40 Leverage-Washout-Snapback (LONG-Only)
  - H-S3-3 (K=10): Cross-Sectional Funding-Carry Pair (Alt-Short vs. Alt-Long)

For each hypothesis, executes:
  1. Exact 15m Q2bp binary entry comparison (`POST_ONLY` vs `IOC_LIMIT`), adverse-first,
     with Winner-Miss Asymmetry (pp), 4-way R decomposition (`C1`, `C2`, `REALISTIC`),
     $2,000 & $700 real Bybit lot-step verification, and delisted-coin audit.
  2. Local +/-20% parameter plateau check (8 neighbors for H-S3-1/2, 6 for H-S3-3).
  3. Event-based Era-2 coupled evaluation via `sleeve_evaluation_template.py` v2
     (`SUBORDINATE_5` primary with `s3_max_slots=2, s3_max_same_dir=2`, plus `FCFS_5`,
     `BULL_SLOT_6`, `UNCOUPLED`), plus explicit E1_PURE correlation & INV_03 overlap.
  4. Objective A5 Phase-1 Unseal Gate verdict (`SURVIVE_TO_PHASE2` vs `FAST_FAIL`).
"""

import argparse
import collections
import csv
import datetime
import gzip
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

from wave1_signals import (
    DAY_MS,
    FIFTEEN_M_MS,
    FOUR_H_MS,
    ONE_H_MS,
    DEFAULT_HS3_1_PARAMS,
    DEFAULT_HS3_2_PARAMS,
    DEFAULT_HS3_3_PARAMS,
    FundingSeries,
    InstrumentSpec,
    Micro4hBar,
    OhlcvBar,
    SignalCandidate,
    evaluate_hs3_1_at_close,
    evaluate_hs3_2_at_close,
    evaluate_hs3_3_at_close,
    simulate_pair_trade,
    simulate_single_leg_trade,
)

DELISTED_PIT48M_SET = {
    "BITUSDT",
    "BLZUSDT",
    "EOSUSDT",
    "FTMUSDT",
    "MATICUSDT",
    "RNDRUSDT",
    "TONUSDT",
    "UNFIUSDT",
}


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


def load_specs(path: str) -> Dict[str, InstrumentSpec]:
    out: Dict[str, InstrumentSpec] = {}
    with open(path, newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            sym = r["symbol"].strip().upper()
            out[sym] = InstrumentSpec(
                symbol=sym,
                min_qty=float(r["min_qty"] or 0.0),
                qty_step=float(r["qty_step"] or 0.0),
                tick_size=float(r["tick_size"] or 0.0),
                min_notional_usd=float(r["min_notional_usd"] or 5.0),
                max_leverage=float(r["max_leverage"] or 10.0),
                delivery_time_ms=parse_iso_ms(r.get("delivery_time_utc", "")),
            )
    return out


def load_pit_schedule(path: str) -> Dict[str, List[str]]:
    by_month: Dict[str, List[str]] = collections.defaultdict(list)
    with open(path, newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            if str(r.get("in_pit40", "0")) in ("1", "True", "true"):
                by_month[r["month_key"].strip()].append(r["symbol"].strip().upper())
    return dict(by_month)


def load_regime_4h(path: str, start_ms: int, end_ms: int) -> Dict[int, Dict[str, float]]:
    out: Dict[int, Dict[str, float]] = {}
    with gzip.open(path, "rt", encoding="utf-8", newline="") as f:
        for r in csv.DictReader(f):
            ts_ms = parse_iso_ms(r["ts_utc"])
            if ts_ms < start_ms or ts_ms > end_ms:
                continue
            out[ts_ms] = {
                "all40_bull_share": float(r["all40_bull_share"]),
                "maj10_bull_share": float(r["maj10_bull_share"]),
                "btc_close": float(r["btc_close"]),
            }
    return out


def load_funding_series(path: str, start_ms: int, end_ms: int) -> Dict[str, FundingSeries]:
    raw: Dict[str, List[Tuple[int, float, Optional[int]]]] = collections.defaultdict(list)
    with gzip.open(path, "rt", encoding="utf-8", newline="") as f:
        for r in csv.DictReader(f):
            ts_ms = int(r["ts_ms"])
            if ts_ms < start_ms or ts_ms > end_ms:
                continue
            sym = r["symbol"].strip().upper()
            rate = float(r["funding_rate"])
            iv_s = r.get("derived_interval_min", "").strip()
            iv = int(float(iv_s)) if iv_s else None
            raw[sym].append((ts_ms, rate, iv))
    out: Dict[str, FundingSeries] = {}
    for sym, rows in raw.items():
        rows.sort(key=lambda x: x[0])
        out[sym] = FundingSeries(
            ts_ms=tuple(x[0] for x in rows),
            rates=tuple(x[1] for x in rows),
            intervals_min=tuple(x[2] for x in rows),
        )
    return out


def load_4h_ohlcv_from_sqlite(
    db_path: str,
    symbols: Sequence[str],
    start_ms: int,
    end_ms: int,
) -> Dict[str, List[OhlcvBar]]:
    """Aggregates 1h `pit_klines` into exact causal 4h OHLCV bars (including exact `open`)."""
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    cur = conn.cursor()
    sym_set = sorted(set(symbols))
    out: Dict[str, List[OhlcvBar]] = {}
    for sym in sym_set:
        rows = cur.execute(
            """
            SELECT open_time, open, high, low, close, turnover
            FROM pit_klines
            WHERE symbol = ? AND interval = '1h' AND open_time >= ? AND open_time < ?
            ORDER BY open_time
            """,
            (sym, start_ms, end_ms),
        ).fetchall()
        buckets: Dict[int, List[Tuple[int, float, float, float, float, float]]] = collections.defaultdict(list)
        for row in rows:
            b = (row[0] // FOUR_H_MS) * FOUR_H_MS
            buckets[b].append(row)
        bars: List[OhlcvBar] = []
        for b in sorted(buckets):
            grp = buckets[b]
            # Require complete 4x 1h bars for clean 4h candle
            if len(grp) != 4:
                continue
            bars.append(
                OhlcvBar(
                    open_time_ms=b,
                    close_time_ms=b + FOUR_H_MS,
                    open=grp[0][1],
                    high=max(x[2] for x in grp),
                    low=min(x[3] for x in grp),
                    close=grp[-1][4],
                    turnover=sum(x[5] for x in grp),
                )
            )
        out[sym] = bars
    conn.close()
    return out


def load_micro_4h(path: str, start_ms: int, end_ms: int) -> Dict[str, List[Micro4hBar]]:
    raw: Dict[str, List[Micro4hBar]] = collections.defaultdict(list)
    with gzip.open(path, "rt", encoding="utf-8", newline="") as f:
        for r in csv.DictReader(f):
            b_open = int(r["bar_open_ms"])
            b_close = b_open + FOUR_H_MS
            if b_close < start_ms or b_open > end_ms:
                continue
            sym = r["symbol"].strip().upper()
            oi_s = r["oi_close"].strip()
            pr_s = r["premium_avg_bps"].strip()
            ar_s = r["acct_buy_ratio_avg"].strip()
            raw[sym].append(
                Micro4hBar(
                    open_time_ms=b_open,
                    close_time_ms=b_close,
                    oi_close=float(oi_s) if oi_s else None,
                    premium_avg_bps=float(pr_s) if pr_s else None,
                    acct_buy_ratio_avg=float(ar_s) if ar_s else None,
                )
            )
    for sym in raw:
        raw[sym].sort(key=lambda b: b.open_time_ms)
    return dict(raw)


class Micro15mReader:
    """Fast indexed SQLite reader for `micro_klines_15m` (WITHOUT ROWID PK on symbol, open_time)."""

    def __init__(self, db_path: str) -> None:
        self.conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        self.cur = self.conn.cursor()

    def fetch(self, symbol: str, start_ms: int, end_ms: int) -> List[OhlcvBar]:
        rows = self.cur.execute(
            """
            SELECT open_time, open, high, low, close, turnover
            FROM micro_klines_15m
            WHERE symbol = ? AND open_time >= ? AND open_time <= ?
            ORDER BY open_time
            """,
            (symbol, start_ms, end_ms),
        ).fetchall()
        return [
            OhlcvBar(
                open_time_ms=r[0],
                close_time_ms=r[0] + FIFTEEN_M_MS,
                open=r[1],
                high=r[2],
                low=r[3],
                close=r[4],
                turnover=r[5],
            )
            for r in rows
        ]

    def close(self) -> None:
        self.conn.close()


def summarize_trades(trades: List[dict], preset_id: str, total_signals: int, lot_drops: int) -> dict:
    if not trades:
        return {
            "n": 0,
            "total_signals": total_signals,
            "fill_rate_pct": 0.0,
            "lot_drops": lot_drops,
            "lot_drop_pct": round((lot_drops / max(1, total_signals)) * 100.0, 2),
            "net_port_r": 0.0,
            "avg_port_r": 0.0,
            "pf": 0.0,
            "win_rate_pct": 0.0,
            "ex_top3_net_r": 0.0,
            "gross_price_r": 0.0,
            "fee_slip_r": 0.0,
            "funding_r": 0.0,
            "delisting_trades": 0,
            "delisting_net_r": 0.0,
            "exit_reasons": {},
        }
    pr = [t["presets"][preset_id]["portfolio_r"] for t in trades]
    gp = [t["presets"][preset_id]["gross_price_r"] for t in trades]
    fs = [t["presets"][preset_id]["fee_slip_r"] for t in trades]
    fu = [t["presets"][preset_id]["funding_r"] for t in trades]
    pos = sum(x for x in pr if x > 0)
    neg = abs(sum(x for x in pr if x < 0))
    pf = (pos / neg) if neg > 1e-12 else (99.0 if pos > 0 else 0.0)
    wins = sum(1 for x in pr if x > 0)
    s_desc = sorted(pr, reverse=True)
    ex_top3 = sum(s_desc[3:]) if len(s_desc) > 3 else 0.0
    delist_trs = [
        t for t in trades
        if t["symbol"] in DELISTED_PIT48M_SET or (t.get("pair_long_symbol") in DELISTED_PIT48M_SET)
    ]
    exits = collections.Counter(t["exit_reason"] for t in trades)
    filled_plus_drop = len(trades) + lot_drops
    return {
        "n": len(trades),
        "total_signals": total_signals,
        "fill_rate_pct": round((filled_plus_drop / max(1, total_signals)) * 100.0, 2),
        "lot_drops": lot_drops,
        "lot_drop_pct": round((lot_drops / max(1, filled_plus_drop)) * 100.0, 2),
        "net_port_r": round(sum(pr), 2),
        "avg_port_r": round(sum(pr) / len(pr), 4),
        "pf": round(pf, 3),
        "win_rate_pct": round((wins / len(pr)) * 100.0, 1),
        "ex_top3_net_r": round(ex_top3, 2),
        "gross_price_r": round(sum(gp), 2),
        "fee_slip_r": round(sum(fs), 2),
        "funding_r": round(sum(fu), 2),
        "delisting_trades": len(delist_trs),
        "delisting_net_r": round(sum(t["presets"][preset_id]["portfolio_r"] for t in delist_trs), 2),
        "exit_reasons": dict(exits),
    }


def run_single_leg_sleeve(
    hyp_id: str,
    ts_grid: Sequence[int],
    pit_schedule: Dict[str, List[str]],
    bars4h: Dict[str, List[OhlcvBar]],
    micro4h: Dict[str, List[Micro4hBar]],
    regime_4h: Dict[int, Dict[str, float]],
    funding: Dict[str, FundingSeries],
    specs: Dict[str, InstrumentSpec],
    reader15m: Micro15mReader,
    params: dict,
    *,
    entry_mode: str = "POST_ONLY",
    equity_usd: float = 2000.0,
    s3_max_slots: int = 2,
    compute_wmiss: bool = False,
) -> Tuple[List[dict], dict]:
    """
    Runs a standalone causal backtest for H-S3-1 or H-S3-2 enforcing own slot cap (`s3_max_slots=2`)
    and own INV_03 symbol lock on 15m bars.
    """
    delivery_map = {sym: sp.delivery_time_ms for sym, sp in specs.items()}
    time_stop_h = int(params["time_stop_hours"])
    act_r = float(params["activation_r"])
    trail_r = float(params["trail_r"])
    ttl_min = int(params.get("limit_ttl_min", 60))

    open_positions: List[Tuple[str, int]] = []  # (symbol, closed_at_ms)
    trades: List[dict] = []
    total_signals = 0
    lot_drops = 0
    expired_ioc_outcomes: List[float] = []
    filled_c1_outcomes: List[float] = []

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

        if hyp_id == "H_S3_1":
            cands = evaluate_hs3_1_at_close(ts, pit_syms, bars4h, reg, funding, delivery_map, params)
        elif hyp_id == "H_S3_2":
            cands = evaluate_hs3_2_at_close(ts, pit_syms, bars4h, micro4h, reg, funding, delivery_map, params)
        else:
            raise ValueError(hyp_id)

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
            fetch_end = ts + (time_stop_h + 6) * ONE_H_MS
            bars15 = reader15m.fetch(sig.symbol, ts, fetch_end)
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
            "filled_n": len(filled_c1_outcomes),
            "missed_n": len(expired_ioc_outcomes),
            "filled_win_rate_pct": round(f_wr, 2),
            "missed_ioc_win_rate_pct": round(m_wr, 2),
            "winner_miss_asym_pp": round(m_wr - f_wr, 2),
            "missed_ioc_net_r": round(sum(expired_ioc_outcomes), 2),
        }

    meta = {
        "total_signals": total_signals,
        "lot_drops": lot_drops,
        "wmiss": wmiss_stats,
        "C1_VIP0_BASE": summarize_trades(trades, "C1_VIP0_BASE", total_signals, lot_drops),
        "C2_POST_CASCADE": summarize_trades(trades, "C2_POST_CASCADE", total_signals, lot_drops),
        "C1_MAKER_TAKER_REALISTIC": summarize_trades(trades, "C1_MAKER_TAKER_REALISTIC", total_signals, lot_drops),
    }
    return trades, meta


def run_pair_sleeve(
    ts_grid: Sequence[int],
    pit_schedule: Dict[str, List[str]],
    bars4h: Dict[str, List[OhlcvBar]],
    funding: Dict[str, FundingSeries],
    specs: Dict[str, InstrumentSpec],
    reader15m: Micro15mReader,
    params: dict,
    *,
    entry_mode: str = "IOC_LIMIT",
    equity_usd: float = 2000.0,
    compute_wmiss: bool = False,
) -> Tuple[List[dict], dict]:
    """Runs H-S3-3 (K=10) atomic 2-leg funding-carry pair (max 1 pair = 2 slots at a time)."""
    delivery_map = {sym: sp.delivery_time_ms for sym, sp in specs.items()}
    hold_h = int(params["hold_hours"])
    pair_sl_pct = float(params["pair_sl_pct"])
    leg_hw_sl_pct = float(params["leg_hw_sl_pct"])
    ttl_min = int(params.get("limit_ttl_min", 60))

    active_close_ms = 0
    trades: List[dict] = []
    total_signals = 0
    lot_drops = 0
    expired_ioc_outcomes: List[float] = []
    filled_c1_outcomes: List[float] = []

    for ts in ts_grid:
        if ts % DAY_MS != 0:
            continue
        if ts < active_close_ms:
            continue

        dt = datetime.datetime.fromtimestamp(ts / 1000, datetime.timezone.utc)
        ym = dt.strftime("%Y-%m")
        pit_syms = pit_schedule.get(ym, [])
        if not pit_syms:
            continue

        cands = evaluate_hs3_3_at_close(ts, pit_syms, bars4h, funding, delivery_map, params)
        if not cands:
            continue
        sig = cands[0]
        sp_s = specs.get(sig.symbol)
        sp_l = specs.get(sig.pair_long_symbol or "")
        if not sp_s or not sp_l:
            continue

        total_signals += 1
        fetch_end = ts + (hold_h + 12) * ONE_H_MS
        s_bars15 = reader15m.fetch(sig.symbol, ts, fetch_end)
        l_bars15 = reader15m.fetch(sig.pair_long_symbol, ts, fetch_end)

        res = simulate_pair_trade(
            sig,
            s_bars15,
            l_bars15,
            sp_s,
            sp_l,
            funding.get(sig.symbol),
            funding.get(sig.pair_long_symbol),
            entry_mode=entry_mode,
            equity_usd=equity_usd,
            risk_pct=0.5,
            pair_sl_pct=pair_sl_pct,
            leg_hw_sl_pct=leg_hw_sl_pct,
            hold_hours=hold_h,
            limit_ttl_min=ttl_min,
            queue_cross_bps=2.0,
        )
        if res["status"] == "FILLED":
            trades.append(res)
            active_close_ms = res["closed_at_ms"]
            filled_c1_outcomes.append(res["presets"]["C1_VIP0_BASE"]["portfolio_r"])
        elif res["status"] == "LOT_DROP":
            lot_drops += 1
        elif res["status"] == "EXPIRED" and compute_wmiss and entry_mode == "POST_ONLY":
            cf = simulate_pair_trade(
                sig,
                s_bars15,
                l_bars15,
                sp_s,
                sp_l,
                funding.get(sig.symbol),
                funding.get(sig.pair_long_symbol),
                entry_mode="IOC_LIMIT",
                equity_usd=equity_usd,
                risk_pct=0.5,
                pair_sl_pct=pair_sl_pct,
                leg_hw_sl_pct=leg_hw_sl_pct,
                hold_hours=hold_h,
                limit_ttl_min=ttl_min,
            )
            if cf["status"] == "FILLED":
                expired_ioc_outcomes.append(cf["presets"]["C1_VIP0_BASE"]["portfolio_r"])

    wmiss_stats = {}
    if compute_wmiss and entry_mode == "POST_ONLY":
        f_wr = (sum(1 for x in filled_c1_outcomes if x > 0) / len(filled_c1_outcomes) * 100.0) if filled_c1_outcomes else 0.0
        m_wr = (sum(1 for x in expired_ioc_outcomes if x > 0) / len(expired_ioc_outcomes) * 100.0) if expired_ioc_outcomes else 0.0
        wmiss_stats = {
            "filled_n": len(filled_c1_outcomes),
            "missed_n": len(expired_ioc_outcomes),
            "filled_win_rate_pct": round(f_wr, 2),
            "missed_ioc_win_rate_pct": round(m_wr, 2),
            "winner_miss_asym_pp": round(m_wr - f_wr, 2),
            "missed_ioc_net_r": round(sum(expired_ioc_outcomes), 2),
        }

    meta = {
        "total_signals": total_signals,
        "lot_drops": lot_drops,
        "wmiss": wmiss_stats,
        "C1_VIP0_BASE": summarize_trades(trades, "C1_VIP0_BASE", total_signals, lot_drops),
        "C2_POST_CASCADE": summarize_trades(trades, "C2_POST_CASCADE", total_signals, lot_drops),
        "C1_MAKER_TAKER_REALISTIC": summarize_trades(trades, "C1_MAKER_TAKER_REALISTIC", total_signals, lot_drops),
    }
    return trades, meta


def filter_pair_trades_atomic_subordinate(
    pair_trades: List[dict],
    base_trades_csv: str,
    max_open_slots: int = 5,
    max_same_dir: int = 3,
) -> Tuple[List[dict], dict]:
    """
    Enforces strict atomic all-or-nothing 2-slot SUBORDINATE_5 check for H-S3-3 pairs:
    both SHORT and LONG legs must have zero INV_03 / slot / sameDir displacement of v8.0-LEAN.
    """
    base_rows = []
    base_by_sym: Dict[str, List[Tuple[int, int, str]]] = collections.defaultdict(list)
    with open(base_trades_csv, newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            op = int(r["opened_at_ms"])
            cl = int(r["closed_at_ms"])
            sym = r["symbol"].strip().upper()
            side = r["side"].strip().upper()
            base_rows.append((op, cl, sym, side))
            base_by_sym[sym].append((op, cl, side))

    accepted: List[dict] = []
    rej_inv03 = 0
    rej_slots = 0
    rej_samedir = 0

    for p in pair_trades:
        op, cl = p["opened_at_ms"], p["closed_at_ms"]
        s_sym, l_sym = p["symbol"], p["pair_long_symbol"]

        # 1. INV_03 check on BOTH legs
        inv_hit = False
        for sym in (s_sym, l_sym):
            for b_op, b_cl, _ in base_by_sym.get(sym, ()):
                if max(b_op, op) < min(b_cl, cl):
                    inv_hit = True
                    break
            if inv_hit:
                break
        if inv_hit:
            rej_inv03 += 1
            continue

        # 2a. Entry-time atomic capacity check at `op` (total +2 slots, +1 SHORT, +1 LONG)
        open_at_op = [x for x in base_rows if x[0] <= op < x[1]]
        if len(open_at_op) + 2 > max_open_slots:
            rej_slots += 1
            continue
        if sum(1 for x in open_at_op if x[3] == "SHORT") + 1 > max_same_dir or sum(1 for x in open_at_op if x[3] == "LONG") + 1 > max_same_dir:
            rej_samedir += 1
            continue

        # 2b. Slot & same-dir check against every base entry opening during [op, cl)
        blocked_reason = None
        for b_op, _b_cl, _b_sym, b_side in base_rows:
            if op <= b_op < cl:
                open_base = [x for x in base_rows if x[0] <= b_op < x[1]]
                # Pair uses 2 total slots (1 SHORT + 1 LONG)
                if len(open_base) + 2 > max_open_slots:
                    blocked_reason = "SLOTS"
                    break
                same_dir_base = sum(1 for x in open_base if x[3] == b_side)
                if same_dir_base + 1 > max_same_dir:
                    blocked_reason = "SAME_DIR"
                    break
        if blocked_reason == "SLOTS":
            rej_slots += 1
            continue
        if blocked_reason == "SAME_DIR":
            rej_samedir += 1
            continue
        accepted.append(p)

    return accepted, {
        "raw_pairs": len(pair_trades),
        "atomic_accepted_pairs": len(accepted),
        "atomic_rej_inv03": rej_inv03,
        "atomic_rej_slots": rej_slots,
        "atomic_rej_same_dir": rej_samedir,
    }


def evaluate_with_template(
    trades: List[dict],
    preset_id: str,
    base_daily_csv: str,
    base_trades_csv: str,
    trial_k: int,
    *,
    is_pair: bool = False,
    s3_max_slots: int = 2,
    s3_max_same_dir: int = 2,
    boot_iters: int = 5000,
) -> dict:
    """Runs `scripts/research/sleeve_evaluation_template.py` v2 and computes extra E1 correlation."""
    tpl = os.path.join(SCRIPT_DIR, "sleeve_evaluation_template.py")
    with tempfile.TemporaryDirectory(prefix="wave1_eval_") as tmp:
        cand_csv = os.path.join(tmp, "cand_trades.csv")
        json_out = os.path.join(tmp, "eval.json")
        atomic_meta = None

        use_trades = trades
        if is_pair:
            use_trades, atomic_meta = filter_pair_trades_atomic_subordinate(trades, base_trades_csv)

        with open(cand_csv, "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            w.writerow(["trade_id", "sleeve", "symbol", "side", "opened_at_ms", "closed_at_ms", "portfolio_r", "risk_pct"])
            for i, t in enumerate(use_trades):
                pr = t["presets"][preset_id]["portfolio_r"]
                if is_pair:
                    # Emit synchronized 2 legs (1 SHORT + 1 LONG, each 0.5 * pair_r -> exact sum & exact 2 slots!)
                    w.writerow([f"p{i}_S", t["sleeve"], t["symbol"], "SHORT", t["opened_at_ms"], t["closed_at_ms"], f"{pr * 0.5:.6f}", "0.5"])
                    w.writerow([f"p{i}_L", t["sleeve"], t["pair_long_symbol"], "LONG", t["opened_at_ms"], t["closed_at_ms"], f"{pr * 0.5:.6f}", "0.5"])
                else:
                    w.writerow([f"t{i}", t["sleeve"], t["symbol"], t["side"], t["opened_at_ms"], t["closed_at_ms"], f"{pr:.6f}", "0.5"])

        if not use_trades:
            return {"error": "NO_TRADES", "atomic_pair_meta": atomic_meta}

        cmd = [
            sys.executable,
            tpl,
            "--base-daily",
            base_daily_csv,
            "--base-trades",
            base_trades_csv,
            "--cand-trades",
            cand_csv,
            "--s3-max-slots",
            str(s3_max_slots),
            "--s3-max-same-dir",
            str(s3_max_same_dir),
            "--trial-k",
            str(trial_k),
            "--boot-iters",
            str(boot_iters),
            "--json-out",
            json_out,
        ]
        p = subprocess.run(cmd, capture_output=True, text=True)
        if p.returncode != 0:
            raise RuntimeError(f"sleeve_evaluation_template failed: {p.stderr}\n{p.stdout}")
        with open(json_out, encoding="utf-8") as f:
            res = json.load(f)

        # Extra E1_PURE correlation (all days & E1-Long days)
        e1_day_r: Dict[str, float] = {}
        e1_long_days = set()
        with open(base_daily_csv, newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                e1_day_r[r["date_utc"]] = float(r.get("e1_port_r", 0.0))
        with open(base_trades_csv, newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                if r["sleeve"] == "E1_PURE" and r["side"] == "LONG":
                    d = datetime.datetime.fromtimestamp(int(r["closed_at_ms"]) / 1000, datetime.timezone.utc).strftime("%Y-%m-%d")
                    e1_long_days.add(d)

        s3_day_r: Dict[str, float] = collections.defaultdict(float)
        for t in use_trades:
            d = datetime.datetime.fromtimestamp(t["closed_at_ms"] / 1000, datetime.timezone.utc).strftime("%Y-%m-%d")
            s3_day_r[d] += t["presets"][preset_id]["portfolio_r"]

        dates = sorted(e1_day_r.keys())
        xs_all = [e1_day_r[d] for d in dates]
        ys_all = [s3_day_r.get(d, 0.0) for d in dates]
        xs_long = [e1_day_r[d] for d in dates if d in e1_long_days]
        ys_long = [s3_day_r.get(d, 0.0) for d in dates if d in e1_long_days]

        def corr(a: List[float], b: List[float]) -> Optional[float]:
            n = len(a)
            if n < 5:
                return None
            ma, mb = sum(a) / n, sum(b) / n
            num = sum((x - ma) * (y - mb) for x, y in zip(a, b))
            da = math.sqrt(sum((x - ma) ** 2 for x in a))
            db = math.sqrt(sum((y - mb) ** 2 for y in b))
            return round(num / (da * db), 4) if (da > 1e-12 and db > 1e-12) else None

        res["corr_vs_e1_all_days"] = corr(xs_all, ys_all)
        res["corr_vs_e1_long_days"] = corr(xs_long, ys_long)
        if atomic_meta is not None:
            res["atomic_pair_meta"] = atomic_meta
        return res


def slice_base_csvs_for_era2(data_dir: str, out_dir: str) -> Tuple[str, str]:
    base_d = os.path.join(data_dir, "01_V80_LEAN_Baseline_Performance", "v80_lean_daily_returns_48m_c1.csv")
    base_t = os.path.join(data_dir, "01_V80_LEAN_Baseline_Performance", "v80_lean_trades_48m_c1.csv")
    out_d = os.path.join(out_dir, "base_era2_daily_c1.csv")
    out_t = os.path.join(out_dir, "base_era2_trades_c1.csv")
    with open(base_d, newline="", encoding="utf-8") as fin, open(out_d, "w", newline="", encoding="utf-8") as fout:
        rd = csv.DictReader(fin)
        wr = csv.DictWriter(fout, fieldnames=rd.fieldnames)
        wr.writeheader()
        for r in rd:
            if r["era"] == "ERA2_2024_2026":
                wr.writerow(r)
    with open(base_t, newline="", encoding="utf-8") as fin, open(out_t, "w", newline="", encoding="utf-8") as fout:
        rd = csv.DictReader(fin)
        wr = csv.DictWriter(fout, fieldnames=rd.fieldnames)
        wr.writeheader()
        for r in rd:
            if r["era"] == "ERA2_2024_2026":
                wr.writerow(r)
    return out_d, out_t


def check_a5_gate(
    *,
    is_pair: bool,
    best_mode: str,
    best_c1: dict,
    plateau_pos_pct: float,
    coupled_sub5: Optional[dict],
    base_sharpe: float,
    base_trades_n: int,
) -> Tuple[str, List[str]]:
    reasons: List[str] = []
    min_n = 15 if is_pair else 25
    if best_c1["n"] < min_n:
        reasons.append(f"n={best_c1['n']} < {min_n}")
    if best_c1["net_port_r"] <= 0.0:
        reasons.append(f"C1 NetR={best_c1['net_port_r']:+.2f}R <= 0")
    if best_c1["pf"] < 1.05:
        reasons.append(f"C1 PF={best_c1['pf']:.3f} < 1.05")
    if best_c1["ex_top3_net_r"] <= 0.0:
        reasons.append(f"exTop3={best_c1['ex_top3_net_r']:+.2f}R <= 0")
    if plateau_pos_pct < 75.0:
        reasons.append(f"plateau={plateau_pos_pct:.1f}% < 75%")
    if coupled_sub5:
        sr_lift = coupled_sub5["sharpe"] - base_sharpe
        base_rej_pct = (coupled_sub5["base_displaced_total"] / max(1, base_trades_n)) * 100.0
        if sr_lift <= 0.0:
            reasons.append(f"Era2 SUB5 SR_lift={sr_lift:+.3f} <= 0")
        if base_rej_pct >= 2.0:
            reasons.append(f"base_rej={base_rej_pct:.2f}% >= 2.0%")
    else:
        reasons.append("No coupled SUBORDINATE_5 trades accepted")
    return ("SURVIVE_TO_PHASE2" if not reasons else "FAST_FAIL"), reasons


def main() -> None:
    ap = argparse.ArgumentParser(description="Wave 1 Phase-1 Era-2 Discovery Runner (K=8, 9, 10)")
    ap.add_argument("--data-dir", required=True, help="Path to Apex_v80_Sleeve_Research_Kit")
    ap.add_argument("--out-dir", required=True, help="Directory to write Phase-1 JSON & CSV outputs")
    args = ap.parse_args()

    t0 = time.time()
    os.makedirs(args.out_dir, exist_ok=True)

    # Strictly Era 2: 2024-12-01 .. 2026-12-01 (warmup from 2024-10-15 ONLY for 30d/ATR indicators)
    warmup_start_ms = parse_iso_ms("2024-10-15T00:00:00Z")
    era2_start_ms = parse_iso_ms("2024-12-01T00:00:00Z")
    era2_end_ms = parse_iso_ms("2026-12-01T00:00:00Z")

    p_panel = os.path.join(args.data_dir, "02_Market_Regime_And_Universe_Panels")
    p_db = os.path.join(args.data_dir, "03_Raw_Market_Databases_SQLite")

    print("[PHASE 1] Loading Era-2-ONLY data (2024-12-01..2026-12-01, Era 1 & Era 0 SEALED)...", flush=True)
    specs = load_specs(os.path.join(p_panel, "bybit_instrument_specs_pit48m.csv"))
    pit_schedule = load_pit_schedule(os.path.join(p_panel, "pit40_monthly_schedule_48m.csv"))
    # Collect ONLY symbols that appear in Era-2 months (+ BTCUSDT benchmark)
    era2_syms = {"BTCUSDT"}
    for ym, syms in pit_schedule.items():
        if ym >= "2024-12":
            era2_syms.update(syms)

    regime_4h = load_regime_4h(os.path.join(p_panel, "market_regime_4h_panel_48m.csv.gz"), era2_start_ms, era2_end_ms)
    funding = load_funding_series(os.path.join(p_panel, "funding_rates_pit_symbols_48m.csv.gz"), warmup_start_ms, era2_end_ms + 16 * DAY_MS)
    bars4h = load_4h_ohlcv_from_sqlite(os.path.join(p_db, "research_pit_48m.sqlite"), sorted(era2_syms), warmup_start_ms, era2_end_ms + 16 * DAY_MS)
    micro4h = load_micro_4h(os.path.join(p_panel, "microstructure_4h_oi_basis_ratio_pit48m.csv.gz"), warmup_start_ms, era2_end_ms)
    reader15m = Micro15mReader(os.path.join(p_db, "bybit_micro_pit48m_15m.sqlite"))

    era2_base_daily, era2_base_trades = slice_base_csvs_for_era2(args.data_dir, args.out_dir)
    with open(era2_base_trades, newline="", encoding="utf-8") as f:
        era2_base_n = sum(1 for _ in csv.DictReader(f))

    ts_grid = [ts for ts in sorted(regime_4h.keys()) if era2_start_ms <= ts < era2_end_ms]
    print(f"[PHASE 1] Loaded {len(era2_syms)} Era-2 PIT symbols, {len(ts_grid)} 4h timestamps in {time.time() - t0:.1f}s", flush=True)

    full_results = {
        "window": "ERA2_2024_2026 (2024-12-01..2026-12-01)",
        "era2_base_trades": era2_base_n,
        "hypotheses": {},
    }

    # ------------------------------------------------------------------
    # Evaluate H-S3-1 (K=8), H-S3-2 (K=9), H-S3-3 (K=10)
    # ------------------------------------------------------------------
    hyp_specs = [
        (
            "H_S3_1",
            8,
            False,
            DEFAULT_HS3_1_PARAMS,
            [
                ("rs_top_frac_-20%", {"rs_top_frac": 0.20}),
                ("rs_top_frac_+20%", {"rs_top_frac": 0.30}),
                ("vol_comp_max_-20%", {"vol_comp_max": 0.60}),
                ("vol_comp_max_+20%", {"vol_comp_max": 0.90}),
                ("breakout_bars_-20%", {"breakout_bars": 14}),
                ("breakout_bars_+20%", {"breakout_bars": 22}),
                ("sl_atr_mult_-20%", {"sl_atr_mult": 1.6}),
                ("sl_atr_mult_+20%", {"sl_atr_mult": 2.4}),
            ],
        ),
        (
            "H_S3_2",
            9,
            False,
            DEFAULT_HS3_2_PARAMS,
            [
                ("oi_drop_-20%", {"oi_drop_24h_max_pct": -6.4}),
                ("oi_drop_+20%", {"oi_drop_24h_max_pct": -9.6}),
                ("basis_max_-20%", {"basis_max_bps": -4.0}),
                ("basis_max_+20%", {"basis_max_bps": -6.0}),
                ("acct_ceil_-20%", {"acct_ratio_ceiling": 0.52}),
                ("acct_ceil_+20%", {"acct_ratio_ceiling": 0.78}),
                ("sl_atr_mult_-20%", {"sl_atr_mult": 1.6}),
                ("sl_atr_mult_+20%", {"sl_atr_mult": 2.4}),
            ],
        ),
        (
            "H_S3_3",
            10,
            True,
            DEFAULT_HS3_3_PARAMS,
            [
                ("min_spread_-20%", {"min_spread_3d_8h_bps": 2.8}),
                ("min_spread_+20%", {"min_spread_3d_8h_bps": 4.2}),
                ("hold_hours_-20%", {"hold_hours": 264}),
                ("hold_hours_+20%", {"hold_hours": 408}),
                ("pair_sl_-20%", {"pair_sl_pct": 8.0}),
                ("pair_sl_+20%", {"pair_sl_pct": 12.0}),
            ],
        ),
    ]

    for hyp_id, trial_k, is_pair, base_params, plateau_deltas in hyp_specs:
        print(f"\n==================== {hyp_id} (K={trial_k}) — ERA 2 DISCOVERY ====================", flush=True)
        entry_results = {}
        trades_by_mode = {}
        for mode in ("POST_ONLY", "IOC_LIMIT"):
            if is_pair:
                trs_2k, m_2k = run_pair_sleeve(ts_grid, pit_schedule, bars4h, funding, specs, reader15m, base_params, entry_mode=mode, equity_usd=2000.0, compute_wmiss=(mode == "POST_ONLY"))
                _, m_700 = run_pair_sleeve(ts_grid, pit_schedule, bars4h, funding, specs, reader15m, base_params, entry_mode=mode, equity_usd=700.0, compute_wmiss=False)
            else:
                trs_2k, m_2k = run_single_leg_sleeve(hyp_id, ts_grid, pit_schedule, bars4h, micro4h, regime_4h, funding, specs, reader15m, base_params, entry_mode=mode, equity_usd=2000.0, s3_max_slots=2, compute_wmiss=(mode == "POST_ONLY"))
                _, m_700 = run_single_leg_sleeve(hyp_id, ts_grid, pit_schedule, bars4h, micro4h, regime_4h, funding, specs, reader15m, base_params, entry_mode=mode, equity_usd=700.0, s3_max_slots=2, compute_wmiss=False)

            trades_by_mode[mode] = trs_2k
            entry_results[mode] = {"eq_2000": m_2k, "eq_700": m_700}
            c1 = m_2k["C1_VIP0_BASE"]
            c2 = m_2k["C2_POST_CASCADE"]
            rl = m_2k["C1_MAKER_TAKER_REALISTIC"]
            c1_700 = m_700["C1_VIP0_BASE"]
            print(
                f"  [{mode:9s}] $2000 C1: n={c1['n']} (fill={c1['fill_rate_pct']}%, drop={c1['lot_drop_pct']}%) | "
                f"NetR={c1['net_port_r']:+.2f}R (Avg={c1['avg_port_r']:+.4f}R, PF={c1['pf']:.3f}, WR={c1['win_rate_pct']}%, exTop3={c1['ex_top3_net_r']:+.2f}R) | "
                f"Gross={c1['gross_price_r']:+.2f} Fee={c1['fee_slip_r']:+.2f} Fund={c1['funding_r']:+.2f} | "
                f"C2={c2['net_port_r']:+.2f}R (PF {c2['pf']:.3f}) | REAL={rl['net_port_r']:+.2f}R (PF {rl['pf']:.3f}) | "
                f"$700: n={c1_700['n']} (drop={c1_700['lot_drop_pct']}%, NetR={c1_700['net_port_r']:+.2f}R) | Delist={c1['delisting_trades']} ({c1['delisting_net_r']:+.2f}R)",
                flush=True,
            )
            if m_2k.get("wmiss"):
                wm = m_2k["wmiss"]
                print(
                    f"             15m WMiss: filled={wm['filled_n']} (WR {wm['filled_win_rate_pct']}%) vs missed={wm['missed_n']} (IOC WR {wm['missed_ioc_win_rate_pct']}%, NetR {wm['missed_ioc_net_r']:+.2f}R) -> Asym = {wm['winner_miss_asym_pp']:+.2f} pp",
                    flush=True,
                )

        # Pick the better entry mode on Era 2 C1 Net-R (binary choice pre-registered in Phase 0)
        c1_po = entry_results["POST_ONLY"]["eq_2000"]["C1_VIP0_BASE"]
        c1_ioc = entry_results["IOC_LIMIT"]["eq_2000"]["C1_VIP0_BASE"]
        best_mode = "POST_ONLY" if c1_po["net_port_r"] >= c1_ioc["net_port_r"] else "IOC_LIMIT"
        best_c1 = entry_results[best_mode]["eq_2000"]["C1_VIP0_BASE"]
        best_trades = trades_by_mode[best_mode]

        # Local +/-20% plateau check on best_mode (Era 2 only)
        plateau_rows = []
        pos_neighbors = 0
        for label, delta in plateau_deltas:
            p_var = dict(base_params)
            p_var.update(delta)
            if is_pair:
                _, mp = run_pair_sleeve(ts_grid, pit_schedule, bars4h, funding, specs, reader15m, p_var, entry_mode=best_mode, equity_usd=2000.0)
            else:
                _, mp = run_single_leg_sleeve(hyp_id, ts_grid, pit_schedule, bars4h, micro4h, regime_4h, funding, specs, reader15m, p_var, entry_mode=best_mode, equity_usd=2000.0, s3_max_slots=2)
            pc1 = mp["C1_VIP0_BASE"]
            is_pos = pc1["net_port_r"] > 0.0
            if is_pos:
                pos_neighbors += 1
            plateau_rows.append({"neighbor": label, "n": pc1["n"], "net_port_r": pc1["net_port_r"], "pf": pc1["pf"], "ex_top3_net_r": pc1["ex_top3_net_r"], "positive": is_pos})
        plateau_pos_pct = (pos_neighbors / len(plateau_deltas) * 100.0) if plateau_deltas else 0.0
        print(f"  [PLATEAU ±20% on {best_mode}] {pos_neighbors}/{len(plateau_deltas)} positive ({plateau_pos_pct:.1f}%):", flush=True)
        for pr in plateau_rows:
            print(f"    - {pr['neighbor']:20s}: n={pr['n']:3d}, NetR={pr['net_port_r']:+6.2f}R, PF={pr['pf']:.3f}, exTop3={pr['ex_top3_net_r']:+6.2f}R", flush=True)

        # Era-2 Coupled Evaluation via sleeve_evaluation_template.py v2
        coupled = evaluate_with_template(
            best_trades,
            "C1_VIP0_BASE",
            era2_base_daily,
            era2_base_trades,
            trial_k,
            is_pair=is_pair,
            s3_max_slots=2,
            s3_max_same_dir=2,
            boot_iters=3000,
        )
        sub5 = coupled.get("coupled", {}).get("SUBORDINATE_5") if isinstance(coupled, dict) else None
        base_sr = coupled.get("base", {}).get("sharpe", 0.0) if isinstance(coupled, dict) else 0.0
        if sub5:
            sr_lift = sub5["sharpe"] - base_sr
            print(
                f"  [ERA-2 SUBORDINATE_5] Base SR={base_sr:.3f} -> Combo SR={sub5['sharpe']:.3f} (Lift={sr_lift:+.3f}) | "
                f"NetR={sub5['net_port_r']:+.2f}R | S3Acc={sub5['accepted_s3_trades']}/{sub5['cand_total_trades']} (S3NetR={sub5['s3_accepted_net_r']:+.2f}R) | "
                f"MaxDD={sub5['max_dd_pct']:.2f}% | MaxUW={sub5['max_uw_days']}d (Base {coupled['base']['max_uw_days']}d) | "
                f"CorrAll={coupled['corr_all']} | CorrDD5={coupled['corr_dd5']} | CorrE1={coupled['corr_vs_e1_all_days']} (E1Long={coupled['corr_vs_e1_long_days']}) | "
                f"INV03_ov={coupled['inv03_audit']['any_overlap_pct']}% | BaseRej={sub5['base_displaced_total']}/{era2_base_n}",
                flush=True,
            )

        verdict, fail_reasons = check_a5_gate(
            is_pair=is_pair,
            best_mode=best_mode,
            best_c1=best_c1,
            plateau_pos_pct=plateau_pos_pct,
            coupled_sub5=sub5,
            base_sharpe=base_sr,
            base_trades_n=era2_base_n,
        )
        print(f"  >>> {hyp_id} (K={trial_k}) PHASE-1 VERDICT: {verdict}" + (f" ({'; '.join(fail_reasons)})" if fail_reasons else " (ALL A5 GATES PASSED)"), flush=True)

        full_results["hypotheses"][hyp_id] = {
            "trial_k": trial_k,
            "is_pair": is_pair,
            "selected_entry_mode": best_mode,
            "entry_comparison": entry_results,
            "plateau_20pct": {
                "positive_count": pos_neighbors,
                "total_neighbors": len(plateau_deltas),
                "positive_pct": round(plateau_pos_pct, 1),
                "rows": plateau_rows,
            },
            "era2_coupled_c1": coupled,
            "phase1_verdict": verdict,
            "phase1_fail_reasons": fail_reasons,
        }

    reader15m.close()
    out_json = os.path.join(args.out_dir, "phase1_era2_discovery.json")
    with open(out_json, "w", encoding="utf-8") as f:
        json.dump(full_results, f, indent=2)
    print(f"\n[PHASE 1 DONE] Saved {out_json} in {time.time() - t0:.1f}s", flush=True)


if __name__ == "__main__":
    main()
