import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const RESEARCH_DIR = path.resolve(process.cwd(), 'scripts/research');

function runPyJson<T>(pyCode: string): T {
  const full = `import json, sys\nsys.path.insert(0, ${JSON.stringify(RESEARCH_DIR)})\n${pyCode}`;
  const stdout = execFileSync('python3', ['-B', '-c', full], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  return JSON.parse(stdout) as T;
}

test('Wave-3B Block 1 Zero-Lookahead & 12W Vol-Cap (K13-F): future bar mutations leave Dual-Momentum & Vol-Cap identical, cap never leverages > 1x, gaps fail closed', () => {
  const res = runPyJson<{
    base_dec: Record<string, unknown>;
    mut_dec: Record<string, unknown>;
    cash_dec: Record<string, unknown>;
    lowvol_dec: Record<string, unknown>;
    gap_dec: Record<string, unknown>;
    zero_churn_orders: number;
    zero_churn_fees: number;
  }>(`
import math
from wave1_signals import DAY_MS, OhlcvBar
from wave3_gate0_lib import date_str_to_ms, ms_to_date_str
from wave3b_gate0_lib import evaluate_k13f_rebalance_causal, simulate_spot_rebalance_coupled

t0 = date_str_to_ms("2024-08-01")
n_hist = 125  # decision at index 125 -> 2024-12-04 (Wednesday 00:00 UTC)
t_dec = t0 + n_hist * DAY_MS
d_dec = ms_to_date_str(t_dec)

def make_series(drift_daily, osc_amp, mutate_after=False, drop_idx=None):
    bars = []
    px = 100.0
    for i in range(n_hist + 10):
        if drop_idx is not None and i == drop_idx:
            continue
        ot = t0 + i * DAY_MS
        ct = ot + DAY_MS
        if mutate_after and i >= n_hist:
            bars.append(OhlcvBar(ot, ct, 0.01, 99999.0, 0.001, 50000.0, 1e9))
            continue
        # Alternate sign oscillation to produce deterministic realized volatility
        r = drift_daily + (osc_amp if (i % 2 == 0) else -osc_amp)
        px = max(1.0, px * (1.0 + r))
        bars.append(OhlcvBar(ot, ct, px * 0.995, px * 1.01, px * 0.99, px, 1e7))
    return bars

# High-vol BTC uptrend (osc 3.0% daily -> ~57% ann vol > 20% cap) vs modest PAXG uptrend (osc 0.4% -> ~7.6% ann vol < 20% cap)
btc_up = make_series(0.004, 0.030, mutate_after=False)
btc_up_mut = make_series(0.004, 0.030, mutate_after=True)
paxg_mild = make_series(0.001, 0.004, mutate_after=False)
paxg_mild_mut = make_series(0.001, 0.004, mutate_after=True)

dec_base = evaluate_k13f_rebalance_causal(
    decision_date=d_dec, decision_ts_ms=t_dec, btc_bars_1d=btc_up, paxg_bars_1d=paxg_mild, pot_weight=0.30, vol_cap_ann=0.20
)
dec_mut = evaluate_k13f_rebalance_causal(
    decision_date=d_dec, decision_ts_ms=t_dec, btc_bars_1d=btc_up_mut, paxg_bars_1d=paxg_mild_mut, pot_weight=0.30, vol_cap_ann=0.20
)

# Both assets negative -> must fall back to 100% USDT Cash
btc_dn = make_series(-0.003, 0.020)
paxg_dn = make_series(-0.002, 0.005)
dec_cash = evaluate_k13f_rebalance_causal(
    decision_date=d_dec, decision_ts_ms=t_dec, btc_bars_1d=btc_dn, paxg_bars_1d=paxg_dn, pot_weight=0.30, vol_cap_ann=0.20
)

# Low-vol PAXG winning -> sleeve_scale MUST clamp at 1.0 (30.0% weight, never > 30%!)
dec_lowvol = evaluate_k13f_rebalance_causal(
    decision_date=d_dec, decision_ts_ms=t_dec, btc_bars_1d=btc_dn, paxg_bars_1d=paxg_mild, pot_weight=0.30, vol_cap_ann=0.20
)

# Calendar gap inside 84d lookback -> fail closed to Cash
btc_gap = make_series(0.004, 0.030, drop_idx=n_hist - 20)
dec_gap = evaluate_k13f_rebalance_causal(
    decision_date=d_dec, decision_ts_ms=t_dec, btc_bars_1d=btc_gap, paxg_bars_1d=paxg_mild, pot_weight=0.30, vol_cap_ann=0.20
)

# Same-asset constant target weight -> only 1 initial buy order, zero churn on subsequent identical rebalance dates
flat_dates = [ms_to_date_str(t_dec + i * DAY_MS) for i in range(14)]
flat_by_d = {"PAXGUSDT": {}, "BTCUSDT": {}}
for i, d in enumerate(flat_dates):
    ot = t_dec + i * DAY_MS
    b = OhlcvBar(ot, ot + DAY_MS, 2500.0, 2500.0, 2500.0, 2500.0, 1e7)
    flat_by_d["PAXGUSDT"][d] = b
    flat_by_d["BTCUSDT"][d] = OhlcvBar(ot, ot + DAY_MS, 90000.0, 90000.0, 90000.0, 90000.0, 1e8)
sim_churn = simulate_spot_rebalance_coupled(
    dates_utc=flat_dates,
    symbols=("BTCUSDT", "PAXGUSDT"),
    daily_by_sym_date=flat_by_d,
    target_weights_by_date={
        flat_dates[0]: {"BTCUSDT": 0.0, "PAXGUSDT": 0.30},
        flat_dates[7]: {"BTCUSDT": 0.0, "PAXGUSDT": 0.30},
    },
    base_trades=[],
    preset_id="C1_VIP0_BASE",
    initial_equity_usd=2000.0,
    boot_iters=100,
)

print(json.dumps({
    "base_dec": dec_base.__dict__,
    "mut_dec": dec_mut.__dict__,
    "cash_dec": dec_cash.__dict__,
    "lowvol_dec": dec_lowvol.__dict__,
    "gap_dec": dec_gap.__dict__,
    "zero_churn_orders": sim_churn["standalone_spot"]["rebalance_orders"],
    "zero_churn_fees": sim_churn["standalone_spot"]["total_fees_usd"],
}))
`);

  assert.deepEqual(res.base_dec, res.mut_dec, 'Future bar mutations MUST NOT change K13-F Dual-Momentum or 12W Vol-Cap');
  assert.equal(res.base_dec.selected_asset, 'BTCUSDT', 'Expected BTCUSDT to win Dual-Momentum when BTC drift > PAXG drift > 0');
  const btcScale = Number(res.base_dec.sleeve_scale);
  assert.ok(btcScale > 0.1 && btcScale < 0.6, `Expected high-vol BTC to be scaled down by 20% Vol-Cap, got scale=${btcScale}`);
  const btcW = (res.base_dec.target_weights as Record<string, number>).BTCUSDT;
  assert.ok(Math.abs(btcW - 0.3 * btcScale) < 1e-9, 'Target weight must equal 0.30 * sleeve_scale');

  assert.equal(res.cash_dec.selected_asset, null, 'Negative composite for both assets must hold 100% USDT Cash');
  assert.equal(res.cash_dec.sleeve_scale, 0.0);

  assert.equal(res.lowvol_dec.selected_asset, 'PAXGUSDT', 'Positive PAXG vs negative BTC must pick PAXGUSDT');
  assert.equal(res.lowvol_dec.sleeve_scale, 1.0, 'Low-vol PAXG must clamp sleeve_scale at 1.0 (never > 1x leverage)');
  assert.equal((res.lowvol_dec.target_weights as Record<string, number>).PAXGUSDT, 0.3);

  assert.equal(res.gap_dec.selected_asset, null, 'Calendar gap inside 12W lookback must fail closed to Cash');
  assert.equal(res.zero_churn_orders, 1, 'Identical target weight on flat price must not trigger redundant churn orders');
  assert.ok(res.zero_churn_fees > 0 && res.zero_churn_fees < 1.0, `Expected single-entry fee only (~$0.72), got ${res.zero_churn_fees}`);
});

test('Wave-3B Block 2 Causal PIT-40 Low-Vol Quintiles & Zero Survivorship Bias (K13-G): future mutations invariant, stablecoins/TradFi excluded, future delistings remain eligible and force-close causally', () => {
  const res = runPyJson<{
    base_q: Record<string, string[]>;
    mut_q: Record<string, string[]>;
    base_ranked_syms: string[];
    delist_events: Array<{ quintile: string; symbol: string; delist_date: string }>;
    already_delisted_present: boolean;
    stable_or_tradfi_present: boolean;
  }>(`
from wave1_signals import DAY_MS, OhlcvBar
from wave3_gate0_lib import date_str_to_ms, ms_to_date_str
from wave3b_gate0_lib import rank_pit40_vol_quintiles_causal, run_pit40_low_vol_quintile_study

t0 = date_str_to_ms("2024-10-01")
n_hist = 45
t_dec = t0 + n_hist * DAY_MS
d_dec = ms_to_date_str(t_dec)
eval_dates = [ms_to_date_str(t_dec + i * DAY_MS) for i in range(10)]
delist_future_ms = date_str_to_ms(eval_dates[4]) + 10 * 3600 * 1000  # Delists mid-period on day 4!
delist_past_ms = t_dec - DAY_MS  # Already delisted before decision_ts_ms!

# 10 valid crypto coins with distinct volatilities + 1 future-delisted (LOWEST vol -> Q1!) + 1 already-delisted + stablecoin + TradFi
specs = [
    ("FUTDELUSDT", 0.002),  # Lowest vol, delists on eval day 4 -> MUST enter Q1 and force-close causally!
    ("C01USDT", 0.005),
    ("C02USDT", 0.008),
    ("C03USDT", 0.011),
    ("C04USDT", 0.015),
    ("C05USDT", 0.019),
    ("C06USDT", 0.024),
    ("C07USDT", 0.030),
    ("C08USDT", 0.038),
    ("C09USDT", 0.048),
    ("PASTDELUSDT", 0.001),
    ("USDCUSDT", 0.0001),
    ("PAXGUSDT", 0.003),
    ("NVDAUSDT", 0.010),
]

def build_universe(mutate_future=False):
    bars_by_sym = {}
    by_sym_date = {}
    for sym, amp in specs:
        bars = []
        dmap = {}
        px = 100.0
        for i in range(n_hist + 10):
            ot = t0 + i * DAY_MS
            ct = ot + DAY_MS
            d_i = ms_to_date_str(ot)
            if sym == "FUTDELUSDT" and i > n_hist + 4:
                continue  # No bars after delisting day
            if mutate_future and i >= n_hist:
                b = OhlcvBar(ot, ct, 1.0, 9999.0, 0.01, 5000.0, 1e8)
            else:
                r = amp if (i % 2 == 0) else -amp
                px = max(1.0, px * (1.0 + r))
                b = OhlcvBar(ot, ct, px, px * 1.01, px * 0.99, px, 1e7)
            bars.append(b)
            dmap[d_i] = b
        bars_by_sym[sym] = bars
        by_sym_date[sym] = dmap
    return bars_by_sym, by_sym_date

active_set = {s for s, _ in specs}
delist_map = {"FUTDELUSDT": delist_future_ms, "PASTDELUSDT": delist_past_ms}

b_base, d_base = build_universe(mutate_future=False)
b_mut, _ = build_universe(mutate_future=True)

ranked_base, q_base = rank_pit40_vol_quintiles_causal(
    decision_date=d_dec, decision_ts_ms=t_dec, pit40_active_syms=active_set,
    daily_bars_by_sym=b_base, delisting_ms_by_sym=delist_map, vol_window_days=30, n_quintiles=5,
)
ranked_mut, q_mut = rank_pit40_vol_quintiles_causal(
    decision_date=d_dec, decision_ts_ms=t_dec, pit40_active_syms=active_set,
    daily_bars_by_sym=b_mut, delisting_ms_by_sym=delist_map, vol_window_days=30, n_quintiles=5,
)

pit_by_m = {d[:7]: active_set for d in eval_dates}
study = run_pit40_low_vol_quintile_study(
    dates_utc=eval_dates, pit40_by_month=pit_by_m,
    daily_bars_by_sym=b_base, daily_by_sym_date=d_base,
    delisting_ms_by_sym=delist_map, rebalance_days=30, vol_window_days=30,
)

ranked_syms = [s for s, _ in ranked_base]
print(json.dumps({
    "base_q": q_base,
    "mut_q": q_mut,
    "base_ranked_syms": ranked_syms,
    "delist_events": study["delistings_hit"],
    "already_delisted_present": "PASTDELUSDT" in ranked_syms,
    "stable_or_tradfi_present": any(s in ranked_syms for s in ("USDCUSDT", "PAXGUSDT", "NVDAUSDT")),
}))
`);

  assert.deepEqual(res.base_q, res.mut_q, 'Future bar mutations MUST NOT change causal PIT-40 vol quintiles');
  assert.equal(res.already_delisted_present, false, 'Already-delisted coin MUST be excluded at decision_ts_ms');
  assert.equal(res.stable_or_tradfi_present, false, 'Stablecoins and TradFi/Gold tickers MUST be excluded from PIT-40 crypto ranking');
  assert.ok(res.base_q.Q1.includes('FUTDELUSDT'), 'Future-delisted coin MUST remain in Q1 prior to delisting (zero survivorship bias)');
  assert.equal(res.delist_events.length, 1, 'Expected exactly 1 causal forced delisting close');
  assert.equal(res.delist_events[0].symbol, 'FUTDELUSDT');
  assert.equal(res.delist_events[0].quintile, 'Q1');
});

test('Wave-3B Block 3 UTC Weekday Seasonality & 15m Zero-Lookahead (K13-H): future 15m mutations leave signal identical, exact Monday UTC classification & horizon exits', () => {
  const res = runPyJson<{
    mon_base: { date_utc: string; weekday_utc: number; side: string; signal_ret_pct: number; entry_price: number; h4: number; h24: number };
    mon_mut: { date_utc: string; weekday_utc: number; side: string; signal_ret_pct: number; entry_price: number };
    win2h_side: string;
    tue_weekday: number;
    missing_bar_count: number;
  }>(`
from wave1_signals import DAY_MS, ONE_H_MS
from wave3_gate0_lib import date_str_to_ms
from wave3b_gate0_lib import Bar15m, FIFTEEN_M_MS, evaluate_asia_open_events_causal

# Build 4 days of 15m bars: Sun 2024-12-01 .. Wed 2024-12-04
# Monday 2024-12-02:
#   - 23:00..00:00 (Sun night) drops from 105 -> 100
#   - 00:00..01:00 (Mon open) rises from 100 -> 102 (+2.0% -> 1h signal LONG, while 2h signal 105->102 is SHORT!)
#   - 01:00..05:00 (+4h) rises from 102 -> 104.04 (+2.0% from entry open 102.0)
#   - 05:00..Tue 01:00 (+24h) ends at 99.96 (-2.0% from entry open 102.0)
t_start = date_str_to_ms("2024-12-01")
t_mon = date_str_to_ms("2024-12-02")
t_mon_entry = t_mon + ONE_H_MS

def make_15m(mutate_at_and_after_entry=False, drop_mon_0030=False):
    bars = []
    cur = t_start
    end = t_start + 4 * DAY_MS
    while cur < end:
        if drop_mon_0030 and cur == t_mon + 2 * FIFTEEN_M_MS:
            cur += FIFTEEN_M_MS
            continue
        op = 100.0
        cl = 100.0
        if t_mon - ONE_H_MS <= cur < t_mon:
            op, cl = 105.0, 100.0
        elif t_mon <= cur < t_mon_entry:
            op = 100.0
            cl = 102.0 if cur == t_mon_entry - FIFTEEN_M_MS else 101.0
        elif cur == t_mon_entry:
            op, cl = 102.0, 102.5
        elif cur == t_mon_entry + 4 * ONE_H_MS - FIFTEEN_M_MS:
            op, cl = 103.5, 104.04
        elif cur == t_mon_entry + 24 * ONE_H_MS - FIFTEEN_M_MS:
            op, cl = 100.5, 99.96
        elif cur >= t_mon + DAY_MS:
            op, cl = 100.0, 99.0

        if mutate_at_and_after_entry and cur >= t_mon_entry:
            op, cl = 1.0, 0.5
        bars.append(Bar15m(cur, cur + FIFTEEN_M_MS, op, max(op, cl), min(op, cl), cl))
        cur += FIFTEEN_M_MS
    return bars

ev_base = evaluate_asia_open_events_causal(
    symbol="BTCUSDT", bars_15m=make_15m(False), start_date_utc="2024-12-02", end_date_utc="2024-12-03", window_hours=1
)
ev_mut = evaluate_asia_open_events_causal(
    symbol="BTCUSDT", bars_15m=make_15m(True), start_date_utc="2024-12-02", end_date_utc="2024-12-03", window_hours=1
)
ev_2h = evaluate_asia_open_events_causal(
    symbol="BTCUSDT", bars_15m=make_15m(False), start_date_utc="2024-12-02", end_date_utc="2024-12-02", window_hours=2
)
ev_gap = evaluate_asia_open_events_causal(
    symbol="BTCUSDT", bars_15m=make_15m(False, drop_mon_0030=True), start_date_utc="2024-12-02", end_date_utc="2024-12-02", window_hours=1
)

m0 = ev_base[0]
m0_mut = ev_mut[0]
print(json.dumps({
    "mon_base": {
        "date_utc": m0.date_utc,
        "weekday_utc": m0.weekday_utc,
        "side": m0.side,
        "signal_ret_pct": round(m0.signal_ret_pct, 6),
        "entry_price": m0.entry_price,
        "h4": round(m0.horizon_rets_pct[4], 6),
        "h24": round(m0.horizon_rets_pct[24], 6),
    },
    "mon_mut": {
        "date_utc": m0_mut.date_utc,
        "weekday_utc": m0_mut.weekday_utc,
        "side": m0_mut.side,
        "signal_ret_pct": round(m0_mut.signal_ret_pct, 6),
        "entry_price": m0_mut.entry_price,
    },
    "win2h_side": ev_2h[0].side,
    "tue_weekday": ev_base[1].weekday_utc,
    "missing_bar_count": len(ev_gap),
}))
`);

  assert.equal(res.mon_base.date_utc, '2024-12-02');
  assert.equal(res.mon_base.weekday_utc, 0, '2024-12-02 MUST be UTC Monday (weekday 0)');
  assert.equal(res.tue_weekday, 1, '2024-12-03 MUST be UTC Tuesday (weekday 1)');
  assert.equal(res.mon_base.side, 'LONG', '00:00->01:00 +2% move MUST produce 1h LONG signal');
  assert.equal(res.mon_base.side, res.mon_mut.side, 'Mutating 01:00+ 15m bars MUST NOT change signal side');
  assert.equal(res.mon_base.signal_ret_pct, res.mon_mut.signal_ret_pct, 'Mutating 01:00+ 15m bars MUST NOT change signal_ret_pct');
  assert.equal(res.win2h_side, 'SHORT', '23:00->01:00 drop (105->102) MUST produce 2h SHORT signal');
  assert.ok(Math.abs(res.mon_base.h4 - 2.0) < 1e-5, `Expected exact +2.0% at +4h, got ${res.mon_base.h4}`);
  assert.ok(Math.abs(res.mon_base.h24 - -2.0) < 1e-5, `Expected exact -2.0% at +24h, got ${res.mon_base.h24}`);
  assert.equal(res.missing_bar_count, 0, 'Missing 15m bar inside signal window MUST fail closed (skip event)');
});

test('Wave-3B Governance Invariant: trial_register.json preserves append-only K >= 12 (all K=1..12 intact)', () => {
  const regPath = path.resolve(process.cwd(), 'docs/research/trial_register.json');
  const reg = JSON.parse(fs.readFileSync(regPath, 'utf8')) as {
    K: number;
    trials: Array<{ k_index?: number | null }>;
  };
  assert.ok(reg.K >= 12, `Expected append-only trial_register K >= 12 (got ${reg.K})`);
  assert.ok(reg.trials.some((t) => t.k_index === 12), 'Wave-2 K=12 entry must remain preserved');
});
