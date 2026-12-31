#!/usr/bin/env python3
"""
Apex v8.0-LEAN — Pre-Frozen 6-Year Lockbox Unseal Library (K=13 K13-F, K=14 K13-A, K=15 K13-COMBO)
==================================================================================================
Unified, zero-drift, strictly causal Daily-MtM + UTA ISOLATED_MARGIN (with explicit 5-slot Perp
reserve guard) + SAFE-04 Spot Overlay Engine achieving 1:1 (0.00 pp drift) Era-2 parity with
Wave-3A (`wave3_gate0_lib.simulate_k13a_spot_coupled`) and Wave-3B (`wave3b_gate0_lib.simulate_spot_rebalance_coupled`).

Pre-frozen specifications (0 post-unseal tuning):
  - K = 13 (`K13_F`): 30% 1x Spot (`BTCUSDT / PAXGUSDT / USDT`), weekly Wed 00:00 UTC Close,
    4W/8W/12W equal-weighted return composite > 0%, 20% annualized 12W realized-vol cap
    (exact Wave-3B `c1/c0 - 1`, `ddof=1`, `sqrt(365)` formula; `"log"` mode strictly diagnostic).
  - K = 14 (`K13_A`): 30% 1x Spot (`15% BTCUSDT + 15% ETHUSDT`), daily 00:00 UTC Close,
    Donchian 40/20 + 2.5 * ATR_1D(20) adverse-first intrabar catastrophe SL.
  - K = 15 (`K13_COMBO`): 50/50 Dual-Spot Overlay in the same 30% pot = 15% K13-F + 15% K13-A
    (`7.5% BTC + 7.5% ETH`), strictly separated sub-sleeve books (K13-F weekly vol-cap rebalances
    never disturb K13-A BTC positions/SL and vice versa), 0 new parameters.

Governance & Accounting Invariants:
  - Zero Lookahead: all signals use strictly closed 1D bars with `close_time_ms <= decision_ts_ms`.
  - Equity/Cash Conservation: verified on EVERY UTC day (`drift < 1e-6` USD) for both Joint and
    Standalone accounts via independent cost-basis + realized-PnL + MtM + fees ledger.
  - UTA 5-Slot Free-Margin Guard: before every Spot buy, reserves `used_open_perp_margin` PLUS
    `(5 - n_open_perps) * worst_case_1pct_sl_perp_margin` so all 5 Isolated Perp slots of v8.0-LEAN
    always have guaranteed free USDT margin even at $700 equity.
  - Kill-Switch / SAFE-04 Separation: Joint Equity (v8.0-LEAN + Spot) enforces the 25% DD hard-halt;
    Spot daily PnL does NOT falsely trigger the Perp-only -4.0R rolling-24h circuit breaker.
  - DSR honestly computed at K = 15 (`trial_k=15` default).
"""

from __future__ import annotations

import bisect
import collections
import datetime
import math
from dataclasses import dataclass
from typing import Dict, List, Optional, Sequence, Tuple

from sleeve_evaluation_template import (
    block_bootstrap_dd25_prob,
    equity_drawdown_stats,
    newey_west_hac_t,
    pearson_corr,
    profit_factor,
    psr_dsr_stats,
)
from wave1_signals import DAY_MS, OhlcvBar
from wave2_signals import BasePerpEvent, compute_perp_required_margin_usd, floor_to_step
from wave3_gate0_lib import (
    SPOT_COST_RT_BPS,
    compute_dd_day_corr,
    date_str_to_ms,
    evaluate_donchian_decision_causal,
    ms_to_date_str,
    percentile,
)
from wave3b_gate0_lib import (
    EXTENDED_SPOT_MIN_NOTIONAL,
    EXTENDED_SPOT_QTY_STEP,
    K13FDecision,
    _sample_std,
)

# Canonical Bybit Spot lot steps & min notional ($5)
SPOT_QTY_STEP: Dict[str, float] = {
    **EXTENDED_SPOT_QTY_STEP,
    "BTCUSDT": 0.00001,
    "ETHUSDT": 0.0001,
    "PAXGUSDT": 0.00001,
    "XAUTUSDT": 0.00001,
}
SPOT_MIN_NOTIONAL: Dict[str, float] = {
    **EXTENDED_SPOT_MIN_NOTIONAL,
    "BTCUSDT": 5.0,
    "ETHUSDT": 5.0,
    "PAXGUSDT": 5.0,
    "XAUTUSDT": 5.0,
}


def compute_dual_momentum_and_vol_causal_v2(
    *,
    bars_1d: Sequence[OhlcvBar],
    decision_ts_ms: int,
    return_windows_days: Tuple[int, int, int] = (28, 56, 84),
    vol_window_days: int = 84,
    vol_return_mode: str = "simple",  # "simple" (exact Wave-3B) | "log" (diagnostic footnote)
) -> Tuple[Optional[float], Optional[float], Dict[str, Optional[float]]]:
    """
    Strictly causal Dual-Momentum composite (equal-weighted 4W/8W/12W return)
    and annualized 12W realized volatility (`ddof=1`, `sqrt(365)`) at `decision_ts_ms`.

    Uses ONLY closed 1D bars with `close_time_ms <= decision_ts_ms`.
    Fail-closed to `(None, None, ...)` on missing bar, insufficient history, or calendar gaps.
    """
    if not bars_1d:
        return None, None, {"r_4w": None, "r_8w": None, "r_12w": None}
    close_times = [b.close_time_ms for b in bars_1d]
    idx = bisect.bisect_right(close_times, decision_ts_ms) - 1
    max_lag = max(max(return_windows_days), vol_window_days)
    if idx < max_lag or bars_1d[idx].close_time_ms != decision_ts_ms:
        return None, None, {"r_4w": None, "r_8w": None, "r_12w": None}

    # Strict calendar continuity across [idx - max_lag .. idx]
    if bars_1d[idx].open_time_ms - bars_1d[idx - max_lag].open_time_ms != max_lag * DAY_MS:
        return None, None, {"r_4w": None, "r_8w": None, "r_12w": None}

    c_now = bars_1d[idx].close
    if c_now <= 0.0:
        return None, None, {"r_4w": None, "r_8w": None, "r_12w": None}

    rets_w: List[float] = []
    for lag in return_windows_days:
        c_prev = bars_1d[idx - lag].close
        if c_prev <= 0.0:
            return None, None, {"r_4w": None, "r_8w": None, "r_12w": None}
        rets_w.append(c_now / c_prev - 1.0)
    composite = sum(rets_w) / len(rets_w)

    daily_rets: List[float] = []
    for j in range(idx - vol_window_days + 1, idx + 1):
        c0 = bars_1d[j - 1].close
        c1 = bars_1d[j].close
        if c0 <= 0.0 or c1 <= 0.0:
            return None, None, {"r_4w": None, "r_8w": None, "r_12w": None}
        if vol_return_mode == "log":
            daily_rets.append(math.log(c1 / c0))
        else:
            daily_rets.append(c1 / c0 - 1.0)
    rv_ann = _sample_std(daily_rets) * math.sqrt(365.0)
    if not math.isfinite(rv_ann) or rv_ann <= 0.0:
        return None, None, {"r_4w": None, "r_8w": None, "r_12w": None}

    return composite, rv_ann, {
        "r_4w": rets_w[0],
        "r_8w": rets_w[1],
        "r_12w": rets_w[2],
    }


def evaluate_k13f_rebalance_causal_v2(
    *,
    decision_date: str,
    decision_ts_ms: int,
    btc_bars_1d: Sequence[OhlcvBar],
    paxg_bars_1d: Sequence[OhlcvBar],
    pot_weight: float = 0.30,
    vol_cap_ann: Optional[float] = 0.20,
    return_windows_days: Tuple[int, int, int] = (28, 56, 84),
    vol_window_days: int = 84,
    vol_return_mode: str = "simple",
) -> K13FDecision:
    btc_score, btc_rv, _ = compute_dual_momentum_and_vol_causal_v2(
        bars_1d=btc_bars_1d,
        decision_ts_ms=decision_ts_ms,
        return_windows_days=return_windows_days,
        vol_window_days=vol_window_days,
        vol_return_mode=vol_return_mode,
    )
    paxg_score, paxg_rv, _ = compute_dual_momentum_and_vol_causal_v2(
        bars_1d=paxg_bars_1d,
        decision_ts_ms=decision_ts_ms,
        return_windows_days=return_windows_days,
        vol_window_days=vol_window_days,
        vol_return_mode=vol_return_mode,
    )
    if btc_score is None or paxg_score is None or btc_rv is None or paxg_rv is None:
        return K13FDecision(
            decision_date=decision_date,
            decision_ts_ms=decision_ts_ms,
            selected_asset=None,
            btc_score=btc_score,
            paxg_score=paxg_score,
            btc_rv_12w=btc_rv,
            paxg_rv_12w=paxg_rv,
            selected_rv_12w=None,
            sleeve_scale=0.0,
            target_weights={"BTCUSDT": 0.0, "PAXGUSDT": 0.0},
        )

    best_asset: Optional[str] = None
    best_score = 0.0
    best_rv: Optional[float] = None
    if btc_score >= paxg_score and btc_score > 0.0:
        best_asset = "BTCUSDT"
        best_score = btc_score
        best_rv = btc_rv
    elif paxg_score > btc_score and paxg_score > 0.0:
        best_asset = "PAXGUSDT"
        best_score = paxg_score
        best_rv = paxg_rv

    if best_asset is None or best_rv is None or best_score <= 0.0:
        return K13FDecision(
            decision_date=decision_date,
            decision_ts_ms=decision_ts_ms,
            selected_asset=None,
            btc_score=btc_score,
            paxg_score=paxg_score,
            btc_rv_12w=btc_rv,
            paxg_rv_12w=paxg_rv,
            selected_rv_12w=None,
            sleeve_scale=0.0,
            target_weights={"BTCUSDT": 0.0, "PAXGUSDT": 0.0},
        )

    scale = 1.0 if vol_cap_ann is None else min(1.0, max(0.0, vol_cap_ann / best_rv))
    target_w = {"BTCUSDT": 0.0, "PAXGUSDT": 0.0}
    target_w[best_asset] = pot_weight * scale

    return K13FDecision(
        decision_date=decision_date,
        decision_ts_ms=decision_ts_ms,
        selected_asset=best_asset,
        btc_score=btc_score,
        paxg_score=paxg_score,
        btc_rv_12w=btc_rv,
        paxg_rv_12w=paxg_rv,
        selected_rv_12w=best_rv,
        sleeve_scale=scale,
        target_weights=target_w,
    )


def compute_five_slot_perp_reserve_usd(
    equity_usd: float,
    open_perps_margins: Sequence[float],
    *,
    global_max_slots: int = 5,
    risk_pct: float = 0.5,
    max_leverage: float = 10.0,
    worst_case_sl_pct: float = 1.0,
) -> float:
    """
    Conservative UTA Isolated-Margin reserve for all `global_max_slots` (5) Perp slots:
      reserve = sum(currently_open_perp_margins)
              + max(0, global_max_slots - n_open_perps) * worst_case_single_slot_margin
    where `worst_case_single_slot_margin` uses `safetyKernel.ts:250` at `sl = 1.0%`, `lev = 10x`
    (= 5.075% of equity per remaining openable slot -> 25.375% of equity for 5 simultaneous slots).
    """
    used_pm = sum(open_perps_margins)
    rem_slots = max(0, global_max_slots - len(open_perps_margins))
    worst_slot_m = compute_perp_required_margin_usd(
        equity_usd, worst_case_sl_pct, risk_pct=risk_pct, max_leverage=max_leverage
    )
    return used_pm + rem_slots * worst_slot_m


@dataclass
class _SubBookLedger:
    """Strictly isolated spot sub-book for one strategy leg (K13_F or K13_A or BH)."""
    name: str
    symbols: Tuple[str, ...]
    qty: Dict[str, float]
    cost_basis: Dict[str, float]
    active_ep: Dict[str, Optional[dict]]
    realized_gross_by_sym: Dict[str, float]
    fees_by_sym: Dict[str, float]
    episodes: List[dict]
    buy_orders: int = 0
    sell_orders: int = 0  # Every executed Spot sell (taxable § 23 EStG disposal event)
    full_exits: int = 0
    partial_trims: int = 0
    traded_notional_usd: float = 0.0
    total_fees_usd: float = 0.0
    sl_exits: int = 0
    donchian_exits: int = 0
    rebalance_exits: int = 0

    @classmethod
    def create(cls, name: str, symbols: Sequence[str]) -> "_SubBookLedger":
        syms = tuple(symbols)
        return cls(
            name=name,
            symbols=syms,
            qty={s: 0.0 for s in syms},
            cost_basis={s: 0.0 for s in syms},
            active_ep={s: None for s in syms},
            realized_gross_by_sym={s: 0.0 for s in syms},
            fees_by_sym={s: 0.0 for s in syms},
            episodes=[],
        )

    def mark_val(self, daily_by_sym_date: Dict[str, Dict[str, OhlcvBar]], d: str, use_open: bool = False) -> float:
        tot = 0.0
        for s in self.symbols:
            q = self.qty[s]
            if q > 0.0:
                b = daily_by_sym_date[s][d]
                tot += q * (b.open if use_open else b.close)
        return tot

    def mark_low_val(self, daily_by_sym_date: Dict[str, Dict[str, OhlcvBar]], d: str) -> float:
        tot = 0.0
        for s in self.symbols:
            q = self.qty[s]
            if q > 0.0:
                tot += q * daily_by_sym_date[s][d].low
        return tot

    def unrealized_gross(self, daily_by_sym_date: Dict[str, Dict[str, OhlcvBar]], d: str, use_open: bool = False) -> float:
        tot = 0.0
        for s in self.symbols:
            q = self.qty[s]
            if q > 0.0:
                b = daily_by_sym_date[s][d]
                px = b.open if use_open else b.close
                tot += q * px - self.cost_basis[s]
        return tot

    def total_realized_gross(self) -> float:
        return sum(self.realized_gross_by_sym.values())

    def execute_buy(
        self,
        *,
        sym: str,
        buy_q: float,
        px: float,
        spot_leg_fee: float,
        ts_ms: int,
        date_str: str,
        eq_00: float,
        sl_price: float = 0.0,
    ) -> float:
        """Executes a spot buy on this sub-book. Returns total cash outflow (`notional + fee`)."""
        buy_not = buy_q * px
        fee = buy_not * spot_leg_fee
        was_flat = self.qty[sym] <= 0.0
        self.qty[sym] += buy_q
        self.cost_basis[sym] += buy_not
        self.fees_by_sym[sym] += fee
        self.total_fees_usd += fee
        self.traded_notional_usd += buy_not
        self.buy_orders += 1

        if was_flat:
            self.active_ep[sym] = {
                "sub_sleeve": self.name,
                "symbol": sym,
                "entry_date": date_str,
                "entry_ts_ms": ts_ms,
                "entry_price": px,
                "entry_eq": eq_00,
                "entry_fee": fee,
                "realized_cashflow": -(buy_not + fee),
                "fees_usd": fee,
                "sl_price": sl_price,
            }
        else:
            ep = self.active_ep[sym]
            if ep is not None:
                ep["realized_cashflow"] -= (buy_not + fee)
                ep["fees_usd"] += fee
        return buy_not + fee

    def execute_sell(
        self,
        *,
        sym: str,
        sell_q: float,
        px: float,
        spot_leg_fee: float,
        ts_ms: int,
        date_str: str,
        reason: str,
        full_exit: bool,
    ) -> float:
        """Executes a spot sell (full or partial) on this sub-book. Returns net cash inflow (`notional - fee`)."""
        cur_q = self.qty[sym]
        if cur_q <= 0.0 or sell_q <= 0.0:
            return 0.0
        actual_q = cur_q if (full_exit or sell_q >= cur_q - 1e-12) else sell_q
        is_full = actual_q >= cur_q - 1e-12
        avg_cost = (self.cost_basis[sym] / cur_q) if cur_q > 0.0 else 0.0
        sell_not = actual_q * px
        fee = sell_not * spot_leg_fee
        removed_cost = self.cost_basis[sym] if is_full else (avg_cost * actual_q)
        gross = sell_not - removed_cost

        self.realized_gross_by_sym[sym] += gross
        self.fees_by_sym[sym] += fee
        self.total_fees_usd += fee
        self.traded_notional_usd += sell_not
        self.sell_orders += 1

        if is_full:
            self.qty[sym] = 0.0
            self.cost_basis[sym] = 0.0
            self.full_exits += 1
            if reason == "CATASTROPHE_SL":
                self.sl_exits += 1
            elif reason == "DONCHIAN_EXIT":
                self.donchian_exits += 1
            elif reason == "REBALANCE_EXIT":
                self.rebalance_exits += 1
            ep = self.active_ep[sym]
            if ep is not None:
                net_usd = ep["realized_cashflow"] + (sell_not - fee)
                hold_days = max(1, int(round((ts_ms - ep["entry_ts_ms"]) / DAY_MS)))
                self.episodes.append({
                    "sub_sleeve": self.name,
                    "symbol": sym,
                    "entry_date": ep["entry_date"],
                    "exit_date": date_str,
                    "entry_price": round(ep["entry_price"], 4),
                    "exit_price": round(px, 4),
                    "hold_days": hold_days,
                    "net_usd": round(net_usd, 4),
                    "fees_usd": round(ep["fees_usd"] + fee, 4),
                    "port_r": round(net_usd / max(1e-6, ep["entry_eq"] * 0.005), 4),
                    "exit_reason": reason,
                })
                self.active_ep[sym] = None
        else:
            self.qty[sym] = max(0.0, cur_q - actual_q)
            self.cost_basis[sym] = max(0.0, self.cost_basis[sym] - removed_cost)
            self.partial_trims += 1
            ep = self.active_ep[sym]
            if ep is not None:
                ep["realized_cashflow"] += (sell_not - fee)
                ep["fees_usd"] += fee
        return sell_not - fee


def simulate_k13_spot_portfolio(
    *,
    strategy: str,  # "NONE" | "K13_F" | "K13_A" | "K13_COMBO" | "BH30_BTC_ETH" | "BH30_BTC_PAXG" | "BH30_PAXG"
    dates_utc: Sequence[str],
    daily_bars_by_sym: Dict[str, Sequence[OhlcvBar]],
    daily_by_sym_date: Dict[str, Dict[str, OhlcvBar]],
    base_trades: Optional[Sequence[BasePerpEvent]] = None,
    base_daily_ret_by_date: Optional[Dict[str, float]] = None,
    base_margin_trades: Optional[Sequence[BasePerpEvent]] = None,
    pot_weight: float = 0.30,
    # K13-F parameters (frozen defaults)
    k13f_rebalance_weekday: int = 2,       # Wednesday 00:00 UTC
    k13f_vol_cap_ann: Optional[float] = 0.20,
    k13f_vol_return_mode: str = "simple",  # "simple" (1:1 Wave-3B) | "log" (diagnostic footnote)
    # K13-A parameters (frozen defaults)
    k13a_entry_n: int = 40,
    k13a_exit_m: int = 20,
    k13a_use_catastrophe_sl: bool = True,
    k13a_sl_atr_mult: float = 2.5,
    k13a_atr_period: int = 20,
    # Costs, account, governance
    preset_id: str = "C1_VIP0_BASE",
    rt_cost_bps_override: Optional[float] = None,
    initial_equity_usd: float = 2000.0,
    enforce_five_slot_reserve: bool = True,
    trial_k_dsr: int = 15,
    boot_iters: int = 10_000,
    assert_conservation: bool = True,
) -> dict:
    """
    Unified Joint + Standalone Spot Overlay Simulator with strict cash/equity conservation
    (`drift < 1e-6`), 5-slot UTA Free-Margin Reserve Guard, and exact Wave-3A/3B Era-2 parity.
    """
    valid_strategies = {
        "NONE",
        "K13_F",
        "K13_A",
        "K13_COMBO",
        "BH30_BTC_ETH",
        "BH30_BTC_PAXG",
        "BH30_PAXG",
    }
    if strategy not in valid_strategies:
        raise ValueError(f"Unsupported strategy: {strategy}")

    spot_rt_bps = rt_cost_bps_override if rt_cost_bps_override is not None else SPOT_COST_RT_BPS[preset_id]
    spot_leg_fee = (spot_rt_bps * 0.5) / 10_000.0
    trade_mode = base_trades is not None

    # Pot split
    if strategy == "K13_F":
        pot_f, pot_a = pot_weight, 0.0
    elif strategy == "K13_A":
        pot_f, pot_a = 0.0, pot_weight
    elif strategy == "K13_COMBO":
        pot_f, pot_a = pot_weight * 0.5, pot_weight * 0.5
    elif strategy in ("BH30_BTC_ETH", "BH30_BTC_PAXG", "BH30_PAXG"):
        pot_f, pot_a = pot_weight, 0.0
    else:
        pot_f, pot_a = 0.0, 0.0

    # Symbols per sub-book
    if strategy in ("K13_F", "K13_COMBO", "BH30_BTC_PAXG", "BH30_PAXG"):
        syms_f: Tuple[str, ...] = ("BTCUSDT", "PAXGUSDT")
    elif strategy == "BH30_BTC_ETH":
        syms_f = ("BTCUSDT", "ETHUSDT")
    else:
        syms_f = ()

    syms_a: Tuple[str, ...] = ("BTCUSDT", "ETHUSDT") if pot_a > 0.0 else ()
    all_syms: Tuple[str, ...] = tuple(dict.fromkeys(list(syms_f) + list(syms_a)))

    # Pre-compute strictly causal K13-F / BH target schedule (uses ONLY bars <= decision_ts_ms)
    target_f_by_date: Dict[str, Dict[str, float]] = {}
    k13f_decision_log: List[dict] = []
    if strategy in ("K13_F", "K13_COMBO"):
        for d in dates_utc:
            dt = datetime.datetime.strptime(d, "%Y-%m-%d").replace(tzinfo=datetime.timezone.utc)
            if dt.weekday() != k13f_rebalance_weekday:
                continue
            ts = int(dt.timestamp() * 1000)
            dec = evaluate_k13f_rebalance_causal_v2(
                decision_date=d,
                decision_ts_ms=ts,
                btc_bars_1d=daily_bars_by_sym["BTCUSDT"],
                paxg_bars_1d=daily_bars_by_sym["PAXGUSDT"],
                pot_weight=pot_f,
                vol_cap_ann=k13f_vol_cap_ann,
                vol_return_mode=k13f_vol_return_mode,
            )
            target_f_by_date[d] = dec.target_weights
            k13f_decision_log.append({
                "date": d,
                "selected": dec.selected_asset or "USDT",
                "scale": round(dec.sleeve_scale, 4),
                "w_btc_pct": round(dec.target_weights["BTCUSDT"] * 100.0, 2),
                "w_paxg_pct": round(dec.target_weights["PAXGUSDT"] * 100.0, 2),
            })
    elif strategy == "BH30_BTC_ETH":
        target_f_by_date[dates_utc[0]] = {"BTCUSDT": pot_f * 0.5, "ETHUSDT": pot_f * 0.5}
    elif strategy == "BH30_BTC_PAXG":
        target_f_by_date[dates_utc[0]] = {"BTCUSDT": pot_f * 0.5, "PAXGUSDT": pot_f * 0.5}
    elif strategy == "BH30_PAXG":
        target_f_by_date[dates_utc[0]] = {"BTCUSDT": 0.0, "PAXGUSDT": pot_f}

    # Index Base Perp trades by UTC open date
    entries_by_date: Dict[str, List[BasePerpEvent]] = collections.defaultdict(list)
    if base_trades:
        for tr in sorted(base_trades, key=lambda t: (t.opened_at_ms, t.trade_id)):
            entries_by_date[ms_to_date_str(tr.opened_at_ms)].append(tr)

    margin_entries_by_date: Dict[str, List[BasePerpEvent]] = collections.defaultdict(list)
    if not trade_mode and base_margin_trades:
        for tr in sorted(base_margin_trades, key=lambda t: (t.opened_at_ms, t.trade_id)):
            margin_entries_by_date[ms_to_date_str(tr.opened_at_ms)].append(tr)

    # Joint Account State
    cash_usdt = float(initial_equity_usd)
    cum_perp_pnl_usd = 0.0
    cum_base_port_r = 0.0
    sub_f_label = "K13_F" if strategy in ("K13_F", "K13_COMBO") else "BH"
    jt_book_f = _SubBookLedger.create(sub_f_label, syms_f)
    jt_book_a = _SubBookLedger.create("K13_A", syms_a)
    peak_equity = float(initial_equity_usd)
    kill_switch_halted = False
    kill_switch_date: Optional[str] = None
    max_intraday_dd_pct = 0.0
    max_joint_conservation_drift = 0.0

    # Standalone Spot-Only Account State (exact mirror on `initial_equity_usd`, never halted by Perp KS)
    so_cash = float(initial_equity_usd)
    so_book_f = _SubBookLedger.create(sub_f_label, syms_f)
    so_book_a = _SubBookLedger.create("K13_A", syms_a)
    max_so_conservation_drift = 0.0

    open_perps: List[Tuple[BasePerpEvent, float, float]] = []
    closed_history: List[Tuple[int, float, bool]] = []

    # Telemetry & Guard Counters
    accepted_base = 0
    rej_base_margin = 0
    rej_base_safe04_24h = 0
    rej_base_safe04_dd = 0
    spot_lot_drops = 0
    spot_uta_caps = 0
    spot_uta_blocks = 0
    min_free_usdt_usd = float("inf")
    min_free_usdt_pct_eq = float("inf")
    min_free_after_5slot_usd = float("inf")
    max_open_perp_margin_pct_eq = 0.0

    # Daily weight telemetry on Standalone account
    weight_sum_by_sym: Dict[str, float] = {s: 0.0 for s in all_syms}
    active_weights_by_sym: Dict[str, List[float]] = {s: [] for s in all_syms}
    days_held_by_sym: Dict[str, int] = {s: 0 for s in all_syms}
    days_any_in = 0
    days_cash_only = 0
    usdt_weight_sum = 0.0

    # Sub-book standalone weight telemetry
    sub_weight_sum: Dict[str, float] = {"K13_F": 0.0, "K13_A": 0.0}
    sub_days_held: Dict[str, int] = {"K13_F": 0, "K13_A": 0}

    daily_ret_dec: List[float] = []
    daily_so_ret_dec: List[float] = []
    daily_eq_curve: List[float] = []
    daily_so_eq_curve: List[float] = []
    daily_joint_port_r: List[float] = []

    def mark_joint_spot(d: str, use_open: bool = False) -> float:
        return jt_book_f.mark_val(daily_by_sym_date, d, use_open) + jt_book_a.mark_val(daily_by_sym_date, d, use_open)

    def mark_so_spot(d: str, use_open: bool = False) -> float:
        return so_book_f.mark_val(daily_by_sym_date, d, use_open) + so_book_a.mark_val(daily_by_sym_date, d, use_open)

    def update_dd_and_ks(eq_val: float, date_str: str) -> bool:
        nonlocal peak_equity, kill_switch_halted, kill_switch_date, max_intraday_dd_pct
        if eq_val > peak_equity:
            peak_equity = eq_val
        if peak_equity > 0.0:
            dd = ((peak_equity - eq_val) / peak_equity) * 100.0
            if dd > max_intraday_dd_pct:
                max_intraday_dd_pct = dd
            if dd >= 25.0 and not kill_switch_halted:
                kill_switch_halted = True
                kill_switch_date = date_str
                return True
        return False

    def close_perps_up_to(ts_ms: int, date_str: str, use_open: bool) -> float:
        nonlocal cash_usdt, cum_perp_pnl_usd, cum_base_port_r
        closing = [item for item in open_perps if item[0].closed_at_ms <= ts_ms]
        if not closing:
            return 0.0
        closing.sort(key=lambda item: (item[0].closed_at_ms, item[0].trade_id))
        still = [item for item in open_perps if item[0].closed_at_ms > ts_ms]
        open_perps.clear()
        open_perps.extend(still)
        sum_pnl = 0.0
        for tr, _req_m, open_eq in closing:
            pnl_usd = tr.port_r * max(1e-6, open_eq * 0.005)
            cash_usdt += pnl_usd
            cum_perp_pnl_usd += pnl_usd
            cum_base_port_r += tr.port_r
            sum_pnl += pnl_usd
            closed_history.append((tr.closed_at_ms, pnl_usd, True))
            cur_eq = cash_usdt + mark_joint_spot(date_str, use_open=use_open)
            update_dd_and_ks(cur_eq, date_str)
        return sum_pnl

    def check_safe04_at(now_ms: int, eq_now: float) -> Optional[str]:
        if kill_switch_halted:
            return "SAFE04_DD_KILL"
        cutoff = now_ms - DAY_MS
        base_unit = max(1e-6, eq_now * 0.005)
        rolling_r = 0.0
        for c_ms, pnl_usd, is_perp in reversed(closed_history):
            if c_ms < cutoff:
                break
            if c_ms <= now_ms and is_perp:
                rolling_r += pnl_usd / base_unit
        if round(rolling_r, 4) <= -4.0:
            return "SAFE04_24H_CAP"
        return None

    def available_cash_for_joint_spot(eq_00: float) -> float:
        nonlocal min_free_after_5slot_usd
        open_margins = [m for _, m, _ in open_perps]
        used_pm = sum(open_margins)
        if enforce_five_slot_reserve:
            reserve = compute_five_slot_perp_reserve_usd(eq_00, open_margins)
        else:
            reserve = used_pm
        free_after_res = cash_usdt - reserve
        min_free_after_5slot_usd = min(min_free_after_5slot_usd, free_after_res)
        return max(0.0, free_after_res / (1.0 + spot_leg_fee))

    def run_rebalance_sells(
        *,
        is_so: bool,
        targets: Dict[str, float],
        d: str,
        day_start_ms: int,
        eq_00: float,
    ) -> None:
        nonlocal cash_usdt, so_cash
        book = so_book_f if is_so else jt_book_f
        for sym in syms_f:
            b = daily_by_sym_date[sym][d]
            px = b.open
            tgt_w = max(0.0, float(targets.get(sym, 0.0)))
            cur_q = book.qty[sym]
            if cur_q <= 0.0:
                continue
            cur_val = cur_q * px
            tgt_val = tgt_w * eq_00
            step = SPOT_QTY_STEP.get(sym, 0.00001)
            min_not = SPOT_MIN_NOTIONAL.get(sym, 5.0)
            if tgt_w <= 0.0:
                inflow = book.execute_sell(
                    sym=sym,
                    sell_q=cur_q,
                    px=px,
                    spot_leg_fee=spot_leg_fee,
                    ts_ms=day_start_ms,
                    date_str=d,
                    reason="KILL_SWITCH" if (not is_so and kill_switch_halted) else "REBALANCE_EXIT",
                    full_exit=True,
                )
                if is_so:
                    so_cash += inflow
                else:
                    cash_usdt += inflow
            elif cur_val > tgt_val:
                diff_usd = cur_val - tgt_val
                if diff_usd >= min_not:
                    sell_q = min(cur_q, floor_to_step(diff_usd / px, step))
                    sell_not = sell_q * px
                    if sell_q > 0.0 and sell_not >= min_not:
                        inflow = book.execute_sell(
                            sym=sym,
                            sell_q=sell_q,
                            px=px,
                            spot_leg_fee=spot_leg_fee,
                            ts_ms=day_start_ms,
                            date_str=d,
                            reason="REBALANCE_TRIM",
                            full_exit=False,
                        )
                        if is_so:
                            so_cash += inflow
                        else:
                            cash_usdt += inflow

    def run_rebalance_buys(
        *,
        is_so: bool,
        targets: Dict[str, float],
        d: str,
        day_start_ms: int,
        eq_00: float,
    ) -> None:
        nonlocal cash_usdt, so_cash, spot_lot_drops, spot_uta_caps, spot_uta_blocks
        book = so_book_f if is_so else jt_book_f
        for sym in syms_f:
            b = daily_by_sym_date[sym][d]
            px = b.open
            tgt_w = max(0.0, float(targets.get(sym, 0.0)))
            if tgt_w <= 0.0:
                continue
            cur_q = book.qty[sym]
            cur_val = cur_q * px
            tgt_val = tgt_w * eq_00
            step = SPOT_QTY_STEP.get(sym, 0.00001)
            min_not = SPOT_MIN_NOTIONAL.get(sym, 5.0)
            diff_usd = tgt_val - cur_val
            if diff_usd < min_not:
                if not is_so and cur_q == 0.0 and tgt_val > 0.0:
                    spot_lot_drops += 1
                continue

            if is_so:
                avail = max(0.0, so_cash / (1.0 + spot_leg_fee))
            else:
                avail = available_cash_for_joint_spot(eq_00)
                if avail + 1e-9 < diff_usd:
                    spot_uta_caps += 1
                    if avail < min_not:
                        spot_uta_blocks += 1

            buy_usd = min(diff_usd, avail)
            buy_q = floor_to_step(buy_usd / px, step)
            buy_not = buy_q * px
            if buy_q > 0.0 and buy_not >= min_not:
                outflow = book.execute_buy(
                    sym=sym,
                    buy_q=buy_q,
                    px=px,
                    spot_leg_fee=spot_leg_fee,
                    ts_ms=day_start_ms,
                    date_str=d,
                    eq_00=eq_00,
                )
                if is_so:
                    so_cash -= outflow
                else:
                    cash_usdt -= outflow
            elif not is_so and cur_q == 0.0:
                spot_lot_drops += 1

    weight_per_a_asset = pot_a * 0.5  # 15% each in K13_A (30% pot); 7.5% each in K13_COMBO (15% sub-pot)

    for d in dates_utc:
        day_start_ms = date_str_to_ms(d)
        day_end_ms = day_start_ms + DAY_MS

        sod_eq = cash_usdt + mark_joint_spot(d, use_open=True)
        sod_so_eq = so_cash + mark_so_spot(d, use_open=True)

        # 1. Close Perps maturing at/before 00:00 UTC
        if trade_mode:
            close_perps_up_to(day_start_ms, d, use_open=True)
        else:
            open_perps[:] = [item for item in open_perps if item[0].closed_at_ms > day_start_ms]

        eq_00 = cash_usdt + mark_joint_spot(d, use_open=True)
        so_eq_00 = so_cash + mark_so_spot(d, use_open=True)

        # 2. Evaluate causal K13-A decisions at 00:00 UTC BEFORE executing sells/buys
        jt_a_decisions: Dict[str, Tuple[str, Dict[str, Optional[float]]]] = {}
        so_a_decisions: Dict[str, Tuple[str, Dict[str, Optional[float]]]] = {}
        if pot_a > 0.0:
            for sym in syms_a:
                if kill_switch_halted:
                    jt_a_decisions[sym] = ("EXIT_FLAT" if jt_book_a.qty[sym] > 0.0 else "HOLD", {"atr20": None})
                else:
                    jt_a_decisions[sym] = evaluate_donchian_decision_causal(
                        decision_ts_ms=day_start_ms,
                        is_long=(jt_book_a.qty[sym] > 0.0),
                        bars_1d=daily_bars_by_sym[sym],
                        entry_n=k13a_entry_n,
                        exit_m=k13a_exit_m,
                        atr_period=k13a_atr_period,
                    )
                so_a_decisions[sym] = evaluate_donchian_decision_causal(
                    decision_ts_ms=day_start_ms,
                    is_long=(so_book_a.qty[sym] > 0.0),
                    bars_1d=daily_bars_by_sym[sym],
                    entry_n=k13a_entry_n,
                    exit_m=k13a_exit_m,
                    atr_period=k13a_atr_period,
                )

        # 2a. SELLS FIRST across both sub-books (frees USDT cash before any buys)
        if pot_f > 0.0:
            if kill_switch_halted:
                run_rebalance_sells(is_so=False, targets={s: 0.0 for s in syms_f}, d=d, day_start_ms=day_start_ms, eq_00=eq_00)
            elif d in target_f_by_date:
                run_rebalance_sells(is_so=False, targets=target_f_by_date[d], d=d, day_start_ms=day_start_ms, eq_00=eq_00)
            if d in target_f_by_date:
                run_rebalance_sells(is_so=True, targets=target_f_by_date[d], d=d, day_start_ms=day_start_ms, eq_00=so_eq_00)

        if pot_a > 0.0:
            for sym in syms_a:
                open_px = daily_by_sym_date[sym][d].open
                jt_act, _ = jt_a_decisions[sym]
                if jt_act == "EXIT_FLAT" and jt_book_a.qty[sym] > 0.0:
                    inflow = jt_book_a.execute_sell(
                        sym=sym,
                        sell_q=jt_book_a.qty[sym],
                        px=open_px,
                        spot_leg_fee=spot_leg_fee,
                        ts_ms=day_start_ms,
                        date_str=d,
                        reason="KILL_SWITCH" if kill_switch_halted else "DONCHIAN_EXIT",
                        full_exit=True,
                    )
                    cash_usdt += inflow
                so_act, _ = so_a_decisions[sym]
                if so_act == "EXIT_FLAT" and so_book_a.qty[sym] > 0.0:
                    inflow = so_book_a.execute_sell(
                        sym=sym,
                        sell_q=so_book_a.qty[sym],
                        px=open_px,
                        spot_leg_fee=spot_leg_fee,
                        ts_ms=day_start_ms,
                        date_str=d,
                        reason="DONCHIAN_EXIT",
                        full_exit=True,
                    )
                    so_cash += inflow

        # 2b. BUYS SECOND across both sub-books (enforcing 5-slot UTA Free-Margin Reserve Guard)
        if pot_f > 0.0:
            if not kill_switch_halted and d in target_f_by_date:
                run_rebalance_buys(is_so=False, targets=target_f_by_date[d], d=d, day_start_ms=day_start_ms, eq_00=eq_00)
            if d in target_f_by_date:
                run_rebalance_buys(is_so=True, targets=target_f_by_date[d], d=d, day_start_ms=day_start_ms, eq_00=so_eq_00)

        if pot_a > 0.0:
            for sym in syms_a:
                open_px = daily_by_sym_date[sym][d].open
                step = SPOT_QTY_STEP[sym]
                min_not = SPOT_MIN_NOTIONAL[sym]

                jt_act, jt_diag = jt_a_decisions[sym]
                if jt_act == "ENTER_LONG" and jt_book_a.qty[sym] == 0.0 and not kill_switch_halted:
                    target_not = weight_per_a_asset * eq_00
                    avail = available_cash_for_joint_spot(eq_00)
                    if avail + 1e-9 < target_not:
                        spot_uta_caps += 1
                        if avail < min_not:
                            spot_uta_blocks += 1
                    alloc = min(target_not, avail)
                    q = floor_to_step(alloc / open_px, step)
                    act_not = q * open_px
                    if q > 0.0 and act_not >= min_not:
                        atr20 = jt_diag.get("atr20")
                        sl_px = (
                            open_px - k13a_sl_atr_mult * atr20
                            if (k13a_use_catastrophe_sl and atr20 is not None and atr20 > 0.0)
                            else 0.0
                        )
                        outflow = jt_book_a.execute_buy(
                            sym=sym,
                            buy_q=q,
                            px=open_px,
                            spot_leg_fee=spot_leg_fee,
                            ts_ms=day_start_ms,
                            date_str=d,
                            eq_00=eq_00,
                            sl_price=sl_px,
                        )
                        cash_usdt -= outflow
                    else:
                        spot_lot_drops += 1

                so_act, so_diag = so_a_decisions[sym]
                if so_act == "ENTER_LONG" and so_book_a.qty[sym] == 0.0:
                    so_target = weight_per_a_asset * so_eq_00
                    so_avail = max(0.0, so_cash / (1.0 + spot_leg_fee))
                    sq = floor_to_step(min(so_target, so_avail) / open_px, step)
                    sn = sq * open_px
                    if sq > 0.0 and sn >= min_not:
                        atr20_s = so_diag.get("atr20")
                        sl_px_s = (
                            open_px - k13a_sl_atr_mult * atr20_s
                            if (k13a_use_catastrophe_sl and atr20_s is not None and atr20_s > 0.0)
                            else 0.0
                        )
                        outflow = so_book_a.execute_buy(
                            sym=sym,
                            buy_q=sq,
                            px=open_px,
                            spot_leg_fee=spot_leg_fee,
                            ts_ms=day_start_ms,
                            date_str=d,
                            eq_00=so_eq_00,
                            sl_price=sl_px_s,
                        )
                        so_cash -= outflow

        # 2c. Intrabar Catastrophe SL check for K13-A ONLY (adverse-first on daily low!)
        # Strictly touches ONLY `book_a`; never disturbs `book_f`!
        if pot_a > 0.0 and k13a_use_catastrophe_sl:
            for sym in syms_a:
                bar_d = daily_by_sym_date[sym][d]
                act = jt_book_a.active_ep[sym]
                if jt_book_a.qty[sym] > 0.0 and act is not None and act["sl_price"] > 0.0 and bar_d.low <= act["sl_price"]:
                    inflow = jt_book_a.execute_sell(
                        sym=sym,
                        sell_q=jt_book_a.qty[sym],
                        px=min(bar_d.open, act["sl_price"]),
                        spot_leg_fee=spot_leg_fee,
                        ts_ms=day_end_ms - 1,
                        date_str=d,
                        reason="CATASTROPHE_SL",
                        full_exit=True,
                    )
                    cash_usdt += inflow

                sact = so_book_a.active_ep[sym]
                if so_book_a.qty[sym] > 0.0 and sact is not None and sact["sl_price"] > 0.0 and bar_d.low <= sact["sl_price"]:
                    inflow = so_book_a.execute_sell(
                        sym=sym,
                        sell_q=so_book_a.qty[sym],
                        px=min(bar_d.open, sact["sl_price"]),
                        spot_leg_fee=spot_leg_fee,
                        ts_ms=day_end_ms - 1,
                        date_str=d,
                        reason="CATASTROPHE_SL",
                        full_exit=True,
                    )
                    so_cash += inflow

        # 3. Intraday Perp entries & closes + UTA Free-Margin verification
        if trade_mode:
            for tr in entries_by_date.get(d, ()):
                close_perps_up_to(tr.opened_at_ms, d, use_open=True)
                eq_now = cash_usdt + mark_joint_spot(d, use_open=True)
                safe_reason = check_safe04_at(tr.opened_at_ms, eq_now)
                if safe_reason is not None:
                    if safe_reason == "SAFE04_24H_CAP":
                        rej_base_safe04_24h += 1
                    else:
                        rej_base_safe04_dd += 1
                    continue
                req_m = compute_perp_required_margin_usd(eq_now, tr.sl_dist_pct, risk_pct=0.5)
                used_m = sum(m for _, m, _ in open_perps)
                free_before = cash_usdt - used_m
                free_after = free_before - req_m
                min_free_usdt_usd = min(min_free_usdt_usd, free_after)
                if eq_now > 0.0:
                    min_free_usdt_pct_eq = min(min_free_usdt_pct_eq, (free_after / eq_now) * 100.0)
                    max_open_perp_margin_pct_eq = max(max_open_perp_margin_pct_eq, ((used_m + req_m) / eq_now) * 100.0)
                if free_before < req_m:
                    rej_base_margin += 1
                    continue
                accepted_base += 1
                open_perps.append((tr, req_m, eq_now))
            close_perps_up_to(day_end_ms - 1, d, use_open=False)
        else:
            for tr in margin_entries_by_date.get(d, ()):
                open_perps[:] = [item for item in open_perps if item[0].closed_at_ms > tr.opened_at_ms]
                if kill_switch_halted:
                    rej_base_safe04_dd += 1
                    continue
                eq_now = cash_usdt + mark_joint_spot(d, use_open=True)
                req_m = compute_perp_required_margin_usd(eq_now, tr.sl_dist_pct, risk_pct=0.5)
                used_m = sum(m for _, m, _ in open_perps)
                free_before = cash_usdt - used_m
                free_after = free_before - req_m
                min_free_usdt_usd = min(min_free_usdt_usd, free_after)
                if eq_now > 0.0:
                    min_free_usdt_pct_eq = min(min_free_usdt_pct_eq, (free_after / eq_now) * 100.0)
                    max_open_perp_margin_pct_eq = max(max_open_perp_margin_pct_eq, ((used_m + req_m) / eq_now) * 100.0)
                if free_before < req_m:
                    rej_base_margin += 1
                    continue
                accepted_base += 1
                open_perps.append((tr, req_m, eq_now))
            base_r_dec = (base_daily_ret_by_date or {}).get(d, 0.0)
            if not kill_switch_halted:
                base_pnl = sod_eq * base_r_dec
                cash_usdt += base_pnl
                cum_perp_pnl_usd += base_pnl
                cum_base_port_r += base_r_dec / 0.005
            open_perps[:] = [item for item in open_perps if item[0].closed_at_ms > day_end_ms - 1]

        # 4. EOD MtM + Worst-case Intraday Low Kill-Switch check
        intraday_low_eq = (
            cash_usdt
            + jt_book_f.mark_low_val(daily_by_sym_date, d)
            + jt_book_a.mark_low_val(daily_by_sym_date, d)
        )
        if update_dd_and_ks(intraday_low_eq, d):
            for book in (jt_book_f, jt_book_a):
                for sym in book.symbols:
                    if book.qty[sym] > 0.0:
                        inflow = book.execute_sell(
                            sym=sym,
                            sell_q=book.qty[sym],
                            px=daily_by_sym_date[sym][d].close,
                            spot_leg_fee=spot_leg_fee,
                            ts_ms=day_end_ms - 1,
                            date_str=d,
                            reason="KILL_SWITCH",
                            full_exit=True,
                        )
                        cash_usdt += inflow

        eod_eq = cash_usdt + mark_joint_spot(d, use_open=False)
        update_dd_and_ks(eod_eq, d)
        eod_so_eq = so_cash + mark_so_spot(d, use_open=False)

        # 4b. Strict Accounting Conservation Check (drift < 1e-6 USD on BOTH accounts!)
        expected_jt_eq = (
            initial_equity_usd
            + cum_perp_pnl_usd
            + jt_book_f.total_realized_gross()
            + jt_book_a.total_realized_gross()
            + jt_book_f.unrealized_gross(daily_by_sym_date, d, use_open=False)
            + jt_book_a.unrealized_gross(daily_by_sym_date, d, use_open=False)
            - jt_book_f.total_fees_usd
            - jt_book_a.total_fees_usd
        )
        jt_drift = abs(eod_eq - expected_jt_eq)
        if jt_drift > max_joint_conservation_drift:
            max_joint_conservation_drift = jt_drift

        expected_so_eq = (
            initial_equity_usd
            + so_book_f.total_realized_gross()
            + so_book_a.total_realized_gross()
            + so_book_f.unrealized_gross(daily_by_sym_date, d, use_open=False)
            + so_book_a.unrealized_gross(daily_by_sym_date, d, use_open=False)
            - so_book_f.total_fees_usd
            - so_book_a.total_fees_usd
        )
        so_drift = abs(eod_so_eq - expected_so_eq)
        if so_drift > max_so_conservation_drift:
            max_so_conservation_drift = so_drift

        if assert_conservation:
            assert jt_drift < 1e-6, f"Joint equity conservation drift {jt_drift} >= 1e-6 on {d}"
            assert so_drift < 1e-6, f"Standalone equity conservation drift {so_drift} >= 1e-6 on {d}"

        # 5. Daily Standalone Weight Telemetry
        any_held = False
        if eod_so_eq > 0.0:
            for s in all_syms:
                q_tot = so_book_f.qty.get(s, 0.0) + so_book_a.qty.get(s, 0.0)
                w = (q_tot * daily_by_sym_date[s][d].close / eod_so_eq) if q_tot > 0.0 else 0.0
                weight_sum_by_sym[s] += w
                if q_tot > 0.0:
                    days_held_by_sym[s] += 1
                    active_weights_by_sym[s].append(w * 100.0)
                    any_held = True
            usdt_weight_sum += max(0.0, so_cash / eod_so_eq)
            wf = so_book_f.mark_val(daily_by_sym_date, d, False) / eod_so_eq
            wa = so_book_a.mark_val(daily_by_sym_date, d, False) / eod_so_eq
            sub_weight_sum["K13_F"] += wf
            sub_weight_sum["K13_A"] += wa
            if wf > 0.0:
                sub_days_held["K13_F"] += 1
            if wa > 0.0:
                sub_days_held["K13_A"] += 1
        if any_held:
            days_any_in += 1
        else:
            days_cash_only += 1

        d_ret = (eod_eq / sod_eq - 1.0) if sod_eq > 0 else 0.0
        so_ret = (eod_so_eq / sod_so_eq - 1.0) if sod_so_eq > 0 else 0.0
        daily_ret_dec.append(d_ret)
        daily_so_ret_dec.append(so_ret)
        daily_eq_curve.append(eod_eq)
        daily_so_eq_curve.append(eod_so_eq)
        daily_joint_port_r.append(d_ret / 0.005)

    # Terminal MtM for open standalone episodes (no artificial exit double fee — matches Wave 3A/3B)
    last_d = dates_utc[-1]
    last_ms = date_str_to_ms(last_d) + DAY_MS

    def collect_episodes(book_f: _SubBookLedger, book_a: _SubBookLedger) -> List[dict]:
        eps = list(book_f.episodes) + list(book_a.episodes)
        for book in (book_f, book_a):
            for sym in book.symbols:
                ep = book.active_ep[sym]
                if book.qty[sym] > 0.0 and ep is not None:
                    val_end = book.qty[sym] * daily_by_sym_date[sym][last_d].close
                    net_usd = ep["realized_cashflow"] + val_end
                    hold_days = max(1, int(round((last_ms - ep["entry_ts_ms"]) / DAY_MS)))
                    eps.append({
                        "sub_sleeve": book.name,
                        "symbol": sym,
                        "entry_date": ep["entry_date"],
                        "exit_date": last_d,
                        "entry_price": round(ep["entry_price"], 4),
                        "exit_price": round(daily_by_sym_date[sym][last_d].close, 4),
                        "hold_days": hold_days,
                        "net_usd": round(net_usd, 4),
                        "fees_usd": round(ep["fees_usd"], 4),
                        "port_r": round(net_usd / max(1e-6, ep["entry_eq"] * 0.005), 4),
                        "exit_reason": "OPEN_MTM_END",
                    })
        return eps

    so_ep_all = collect_episodes(so_book_f, so_book_a)
    jt_ep_all = collect_episodes(jt_book_f, jt_book_a)

    n_days = max(1, len(dates_utc))
    years = max(1e-6, n_days / 365.25)
    final_eq = daily_eq_curve[-1] if daily_eq_curve else initial_equity_usd
    final_so_eq = so_cash + mark_so_spot(last_d, use_open=False)

    ret_pct = (final_eq / initial_equity_usd - 1.0) * 100.0
    cagr_pct = ((final_eq / initial_equity_usd) ** (1.0 / years) - 1.0) * 100.0 if final_eq > 0 else -100.0
    so_ret_pct = (final_so_eq / initial_equity_usd - 1.0) * 100.0
    so_cagr_pct = ((final_so_eq / initial_equity_usd) ** (1.0 / years) - 1.0) * 100.0 if final_so_eq > 0 else -100.0

    close_dd, max_uw = equity_drawdown_stats(daily_ret_dec)
    so_dd, so_uw = equity_drawdown_stats(daily_so_ret_dec)
    psr = psr_dsr_stats(daily_ret_dec, trial_k=trial_k_dsr)
    so_psr = psr_dsr_stats(daily_so_ret_dec, trial_k=trial_k_dsr)
    g5_pct = block_bootstrap_dd25_prob(daily_ret_dec, block_size=5, iterations=boot_iters, seed=42)
    calmar = (cagr_pct / max(0.01, max_intraday_dd_pct)) if max_intraday_dd_pct > 0 else 0.0
    calmar_close = (cagr_pct / max(0.01, close_dd)) if close_dd > 0 else 0.0

    # Net-R accounting (sum of daily Portfolio-R + exact trade/episode Portfolio-R)
    jt_spot_port_r = sum(float(ep["port_r"]) for ep in jt_ep_all)
    coupled_net_port_r = cum_base_port_r + jt_spot_port_r
    coupled_daily_port_r = sum(daily_joint_port_r)

    so_r_vals = [float(ep["port_r"]) for ep in so_ep_all]
    so_r_sorted = sorted(so_r_vals, reverse=True)
    ex_top2_r = sum(so_r_sorted[2:]) if len(so_r_sorted) > 2 else 0.0
    so_net_r = sum(so_r_vals)

    # Asset attribution (Standalone exact realized + unrealized net PnL per symbol & sub-sleeve)
    total_so_pnl_usd = final_so_eq - initial_equity_usd
    attr_by_sym: Dict[str, dict] = {}
    for s in all_syms:
        net_s = 0.0
        fees_s = 0.0
        for book in (so_book_f, so_book_a):
            if s in book.symbols:
                unr = (book.qty[s] * daily_by_sym_date[s][last_d].close - book.cost_basis[s]) if book.qty[s] > 0.0 else 0.0
                net_s += book.realized_gross_by_sym[s] + unr - book.fees_by_sym[s]
                fees_s += book.fees_by_sym[s]
        s_eps = [ep for ep in so_ep_all if ep["symbol"] == s]
        attr_by_sym[s] = {
            "days_held": days_held_by_sym[s],
            "pct_days_held": round(100.0 * days_held_by_sym[s] / n_days, 2),
            "mean_uncond_weight_pct": round(100.0 * weight_sum_by_sym[s] / n_days, 2),
            "mean_active_weight_pct": round(
                sum(active_weights_by_sym[s]) / len(active_weights_by_sym[s]), 2
            ) if active_weights_by_sym[s] else 0.0,
            "n_episodes": len(s_eps),
            "net_pnl_usd": round(net_s, 2),
            "net_port_r": round(sum(float(ep["port_r"]) for ep in s_eps), 2),
            "fees_usd": round(fees_s, 2),
            "pnl_share_of_total_pct": round((net_s / total_so_pnl_usd) * 100.0, 1) if abs(total_so_pnl_usd) > 1e-6 else 0.0,
        }

    attr_by_sub: Dict[str, dict] = {}
    for sub_name, book in (("K13_F", so_book_f), ("K13_A", so_book_a)):
        if not book.symbols:
            continue
        unr = book.unrealized_gross(daily_by_sym_date, last_d, use_open=False)
        net_sub = book.total_realized_gross() + unr - book.total_fees_usd
        sub_eps = [ep for ep in so_ep_all if ep["sub_sleeve"] == book.name]
        attr_by_sub[sub_name] = {
            "days_held": sub_days_held[sub_name],
            "pct_days_held": round(100.0 * sub_days_held[sub_name] / n_days, 2),
            "mean_uncond_weight_pct": round(100.0 * sub_weight_sum[sub_name] / n_days, 2),
            "n_episodes": len(sub_eps),
            "buy_orders": book.buy_orders,
            "sell_orders_taxable": book.sell_orders,
            "full_exits": book.full_exits,
            "partial_trims": book.partial_trims,
            "net_pnl_usd": round(net_sub, 2),
            "net_port_r": round(sum(float(ep["port_r"]) for ep in sub_eps), 2),
            "fees_usd": round(book.total_fees_usd, 2),
        }

    # Tax & Practical Ops (§ 23 EStG)
    so_buy_orders = so_book_f.buy_orders + so_book_a.buy_orders
    so_sell_orders = so_book_f.sell_orders + so_book_a.sell_orders
    so_total_orders = so_buy_orders + so_sell_orders
    so_full_exits = so_book_f.full_exits + so_book_a.full_exits
    so_partial_trims = so_book_f.partial_trims + so_book_a.partial_trims
    so_traded_not = so_book_f.traded_notional_usd + so_book_a.traded_notional_usd
    so_total_fees = so_book_f.total_fees_usd + so_book_a.total_fees_usd
    avg_hold_days = (sum(ep["hold_days"] for ep in so_ep_all) / len(so_ep_all)) if so_ep_all else 0.0

    return {
        "strategy": strategy,
        "preset_id": preset_id,
        "spot_rt_bps": spot_rt_bps,
        "pot_weight": pot_weight,
        "initial_equity_usd": initial_equity_usd,
        "date_start": dates_utc[0],
        "date_end": dates_utc[-1],
        "n_days": n_days,
        "years": round(years, 4),
        "trial_k_dsr": trial_k_dsr,
        "conservation": {
            "max_joint_drift_usd": max_joint_conservation_drift,
            "max_standalone_drift_usd": max_so_conservation_drift,
            "ok": max_joint_conservation_drift < 1e-6 and max_so_conservation_drift < 1e-6,
        },
        "coupled": {
            "final_equity_usd": round(final_eq, 2),
            "return_pct": round(ret_pct, 2),
            "cagr_pct": round(cagr_pct, 2),
            "net_port_r": round(coupled_net_port_r, 2),
            "daily_sum_port_r": round(coupled_daily_port_r, 2),
            "base_port_r": round(cum_base_port_r, 2),
            "spot_joint_port_r": round(jt_spot_port_r, 2),
            "sharpe": round(psr["sharpe"], 3),
            "calmar": round(calmar, 3),
            "calmar_close": round(calmar_close, 3),
            "hac_t": round(newey_west_hac_t(daily_ret_dec), 3),
            "psr_pct": round(psr["psr_pct"], 2),
            "dsr_k15_pct": round(psr["dsr_pct"], 2),
            "intraday_max_dd_pct": round(max_intraday_dd_pct, 2),
            "close_max_dd_pct": round(close_dd, 2),
            "max_uw_days": max_uw,
            "g5_prob_dd25_pct": round(g5_pct, 2),
            "kill_switch_triggered": kill_switch_halted,
            "kill_switch_date": kill_switch_date,
        },
        "standalone_spot": {
            "final_equity_usd": round(final_so_eq, 2),
            "return_pct": round(so_ret_pct, 2),
            "cagr_pct": round(so_cagr_pct, 2),
            "net_port_r": round(so_net_r, 2),
            "ex_top2_r": round(ex_top2_r, 2),
            "pf": round(profit_factor(so_r_vals), 3),
            "sharpe": round(so_psr["sharpe"], 3),
            "hac_t": round(newey_west_hac_t(daily_so_ret_dec), 3),
            "psr_pct": round(so_psr["psr_pct"], 2),
            "dsr_k15_pct": round(so_psr["dsr_pct"], 2),
            "max_dd_pct": round(so_dd, 2),
            "max_uw_days": so_uw,
            "n_episodes": len(so_ep_all),
            "episodes_per_year": round(len(so_ep_all) / years, 2),
            "avg_hold_days": round(avg_hold_days, 1),
            "pct_days_any_in": round(100.0 * days_any_in / n_days, 2),
            "pct_days_cash_only": round(100.0 * days_cash_only / n_days, 2),
            "mean_usdt_weight_pct": round(100.0 * usdt_weight_sum / n_days, 2),
            "sl_exits": so_book_a.sl_exits,
            "donchian_exits": so_book_a.donchian_exits,
            "rebalance_exits": so_book_f.rebalance_exits,
        },
        "tax_and_ops": {
            "buy_orders": so_buy_orders,
            "completed_spot_sell_events": so_sell_orders,
            "taxable_sells_per_year": round(so_sell_orders / years, 2),
            "completed_full_exits": so_full_exits,
            "partial_trims": so_partial_trims,
            "total_spot_orders": so_total_orders,
            "orders_per_year": round(so_total_orders / years, 2),
            "avg_hold_days": round(avg_hold_days, 1),
            "annualized_turnover_pct": round((so_traded_not / initial_equity_usd) / years * 100.0, 1),
            "total_fees_usd": round(so_total_fees, 2),
        },
        "asset_attribution": {
            "by_symbol": attr_by_sym,
            "by_sub_sleeve": attr_by_sub,
        },
        "uta_margin": {
            "enforce_five_slot_reserve": enforce_five_slot_reserve,
            "accepted_base": accepted_base,
            "rej_base_margin": rej_base_margin,
            "rej_base_safe04_24h": rej_base_safe04_24h,
            "rej_base_safe04_dd": rej_base_safe04_dd,
            "spot_uta_caps": spot_uta_caps,
            "spot_uta_blocks": spot_uta_blocks,
            "spot_lot_drops": spot_lot_drops,
            "min_free_usdt_usd": round(min_free_usdt_usd, 2) if math.isfinite(min_free_usdt_usd) else None,
            "min_free_usdt_pct_eq": round(min_free_usdt_pct_eq, 2) if math.isfinite(min_free_usdt_pct_eq) else None,
            "min_free_after_5slot_reserve_usd": round(min_free_after_5slot_usd, 2) if math.isfinite(min_free_after_5slot_usd) else None,
            "max_open_perp_margin_pct_eq": round(max_open_perp_margin_pct_eq, 2),
        },
        "daily_ret_dec": daily_ret_dec,
        "daily_so_ret_dec": daily_so_ret_dec,
        "daily_eq_curve": daily_eq_curve,
        "daily_so_eq_curve": daily_so_eq_curve,
        "episodes": so_ep_all,
        "k13f_rebalance_counts": dict(collections.Counter(x["selected"] for x in k13f_decision_log)),
    }


def window_return_pct(dates_utc: Sequence[str], daily_ret_dec: Sequence[float], d_start: str, d_end: str) -> float:
    eq = 1.0
    for d, r in zip(dates_utc, daily_ret_dec):
        if d_start <= d <= d_end:
            eq *= (1.0 + r)
    return round((eq - 1.0) * 100.0, 2)


def window_dd_and_sharpe(dates_utc: Sequence[str], daily_ret_dec: Sequence[float], d_start: str, d_end: str) -> dict:
    sub = [r for d, r in zip(dates_utc, daily_ret_dec) if d_start <= d <= d_end]
    if not sub:
        return {"days": 0, "return_pct": 0.0, "sharpe": 0.0, "close_max_dd_pct": 0.0, "max_uw_days": 0}
    eq = 1.0
    for r in sub:
        eq *= (1.0 + r)
    dd, uw = equity_drawdown_stats(sub)
    psr = psr_dsr_stats(sub, trial_k=15)
    return {
        "days": len(sub),
        "return_pct": round((eq - 1.0) * 100.0, 2),
        "sharpe": round(psr["sharpe"], 3),
        "close_max_dd_pct": round(dd, 2),
        "max_uw_days": uw,
    }


def evaluate_promotion_gates(
    *,
    cand_48m_c1_2k: dict,
    cand_48m_c1_700: dict,
    cand_48m_c2_2k: dict,
    cand_48m_c2_700: dict,
    cand_era1_c1_2k: dict,
    cand_era0_c1_2k: dict,
    cand_era0_c2_2k: dict,
    base_48m_c1_2k: dict,
    base_48m_c2_2k: dict,
    base_era1_c1_2k: dict,
    benchmarks_48m_c1_2k: Dict[str, dict],  # BH30_BTC_ETH, BH30_BTC_PAXG, BH30_PAXG
) -> dict:
    """
    Evaluates the 5 binding PASS / FAIL promotion gates from Section 3.B on the pre-frozen candidate.
    """
    c2k = cand_48m_c1_2k["coupled"]
    c700 = cand_48m_c1_700["coupled"]
    b2k = base_48m_c1_2k["coupled"]
    u700 = cand_48m_c1_700["uta_margin"]
    corr = cand_48m_c1_2k.get("correlations", {})

    # Gate 1: Anti-Beta Gate — beats pure v8.0-LEAN AND all 3 BH30 benchmarks risk-adjusted (SR, MaxDD, G5)
    anti_beta_checks: Dict[str, dict] = {}
    all_refs = {"v80_pure": base_48m_c1_2k, **benchmarks_48m_c1_2k}
    g1_pass = True
    for ref_name, ref_res in all_refs.items():
        rc = ref_res["coupled"]
        beats_sr = c2k["sharpe"] > rc["sharpe"]
        beats_dd = c2k["intraday_max_dd_pct"] <= rc["intraday_max_dd_pct"]
        beats_g5 = c2k["g5_prob_dd25_pct"] <= rc["g5_prob_dd25_pct"]
        ok_ref = beats_sr and beats_dd and beats_g5
        anti_beta_checks[ref_name] = {
            "beats_sr": beats_sr,
            "beats_dd": beats_dd,
            "beats_g5": beats_g5,
            "pass": ok_ref,
            "ref_sr": rc["sharpe"],
            "ref_dd": rc["intraday_max_dd_pct"],
            "ref_g5": rc["g5_prob_dd25_pct"],
        }
        if not ok_ref:
            g1_pass = False

    # Gate 2: 48M C1 Portfolio Lift ($2k & $700)
    # SR >= 1.37 (+0.20 lift = STRONG PASS; +0.10..+0.20 = MARGINAL), MaxDD <= 12.64%, G5 <= 1.0%, DSR(K=15) >= 85%
    sr_lift_2k = round(c2k["sharpe"] - b2k["sharpe"], 3)
    sr_lift_700 = round(c700["sharpe"] - base_48m_c1_2k["coupled"]["sharpe"], 3)
    g2_sr_strong = (c2k["sharpe"] >= 1.37) and (c700["sharpe"] >= 1.35)
    g2_sr_marginal = (sr_lift_2k >= 0.10) and (c700["sharpe"] - b2k["sharpe"] >= 0.08)
    g2_dd = (c2k["intraday_max_dd_pct"] <= 12.64) and (c700["intraday_max_dd_pct"] <= 12.64)
    g2_g5 = (c2k["g5_prob_dd25_pct"] <= 1.0) and (c700["g5_prob_dd25_pct"] <= 1.0)
    g2_dsr = (c2k["dsr_k15_pct"] >= 85.0) and (c700["dsr_k15_pct"] >= 85.0)
    g2_status = "STRONG_PASS" if (g2_sr_strong and g2_dd and g2_g5 and g2_dsr) else (
        "MARGINAL" if (g2_sr_marginal and g2_dd and g2_g5 and g2_dsr) else "FAIL"
    )

    # Gate 3: Drought, Tail & $700 UTA Gate
    corr_dd5 = corr.get("corr_dd5")
    uta_blocks_700 = u700["rej_base_margin"] + u700["spot_uta_blocks"] + u700["spot_uta_caps"]
    g3_uw = c2k["max_uw_days"] < 220 and c700["max_uw_days"] < 220
    g3_corr = (corr_dd5 is not None) and (corr_dd5 <= 0.15)
    g3_uta = uta_blocks_700 == 0
    g3_pass = g3_uw and g3_corr and g3_uta

    # Gate 4: Multi-Era Robustness (Era 1 OOS + Era 0 med180)
    e1_so_pos = cand_era1_c1_2k["standalone_spot"]["return_pct"] > 0.0
    e1_sr_lift = round(cand_era1_c1_2k["coupled"]["sharpe"] - base_era1_c1_2k["coupled"]["sharpe"], 3)
    e1_sr_pos = e1_sr_lift > 0.0
    e0_no_ks = (not cand_era0_c1_2k["coupled"]["kill_switch_triggered"]) and (not cand_era0_c2_2k["coupled"]["kill_switch_triggered"])
    e0_dd_ok = (cand_era0_c1_2k["coupled"]["intraday_max_dd_pct"] < 20.0) and (cand_era0_c2_2k["coupled"]["intraday_max_dd_pct"] < 20.0)
    g4_pass = e1_so_pos and e1_sr_pos and e0_no_ks and e0_dd_ok

    # Gate 5: Stress Robustness (C2)
    c2_sr_lift_2k = round(cand_48m_c2_2k["coupled"]["sharpe"] - base_48m_c2_2k["coupled"]["sharpe"], 3)
    c2_dd_ok = cand_48m_c2_2k["coupled"]["intraday_max_dd_pct"] <= base_48m_c2_2k["coupled"]["intraday_max_dd_pct"]
    c2_no_ks = (not cand_48m_c2_2k["coupled"]["kill_switch_triggered"]) and (not cand_48m_c2_700["coupled"]["kill_switch_triggered"])
    g5_pass = (c2_sr_lift_2k > 0.0) and c2_dd_ok and c2_no_ks

    if g1_pass and g2_status == "STRONG_PASS" and g3_pass and g4_pass and g5_pass:
        verdict = "STRONG_PASS_PROMOTE_TO_PRODUCTION_CANDIDATE"
    elif g1_pass and g2_status in ("STRONG_PASS", "MARGINAL") and g3_pass and g4_pass and g5_pass:
        verdict = "MARGINAL_PASS"
    else:
        verdict = "FAIL"

    return {
        "verdict": verdict,
        "G1_ANTI_BETA": {"pass": g1_pass, "details": anti_beta_checks},
        "G2_48M_LIFT": {
            "status": g2_status,
            "pass": g2_status in ("STRONG_PASS", "MARGINAL"),
            "sr_2k": c2k["sharpe"],
            "sr_700": c700["sharpe"],
            "sr_lift_2k": sr_lift_2k,
            "dd_2k": c2k["intraday_max_dd_pct"],
            "dd_700": c700["intraday_max_dd_pct"],
            "g5_2k": c2k["g5_prob_dd25_pct"],
            "g5_700": c700["g5_prob_dd25_pct"],
            "dsr_k15_2k": c2k["dsr_k15_pct"],
            "dsr_k15_700": c700["dsr_k15_pct"],
        },
        "G3_DROUGHT_TAIL_UTA": {
            "pass": g3_pass,
            "max_uw_2k": c2k["max_uw_days"],
            "max_uw_700": c700["max_uw_days"],
            "corr_dd5": corr_dd5,
            "uta_blocks_700": uta_blocks_700,
        },
        "G4_MULTI_ERA": {
            "pass": g4_pass,
            "era1_so_ret_pct": cand_era1_c1_2k["standalone_spot"]["return_pct"],
            "era1_sr_lift": e1_sr_lift,
            "era0_c1_dd_pct": cand_era0_c1_2k["coupled"]["intraday_max_dd_pct"],
            "era0_c2_dd_pct": cand_era0_c2_2k["coupled"]["intraday_max_dd_pct"],
            "era0_no_ks": e0_no_ks,
        },
        "G5_C2_STRESS": {
            "pass": g5_pass,
            "c2_sr_2k": cand_48m_c2_2k["coupled"]["sharpe"],
            "base_c2_sr_2k": base_48m_c2_2k["coupled"]["sharpe"],
            "c2_sr_lift_2k": c2_sr_lift_2k,
            "c2_dd_2k": cand_48m_c2_2k["coupled"]["intraday_max_dd_pct"],
            "base_c2_dd_2k": base_48m_c2_2k["coupled"]["intraday_max_dd_pct"],
            "c2_no_ks": c2_no_ks,
        },
    }
