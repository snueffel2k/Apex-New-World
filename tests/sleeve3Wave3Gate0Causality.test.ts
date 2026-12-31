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

test('Wave-3 Block A Zero-Lookahead & Price-Neutral OI: mutating future bars leaves K13-B/K13-C features identical; contract OI avoids price-inflation false triggers', () => {
  const res = runPyJson<{
    base_pt: Record<string, unknown>;
    mutated_pt: Record<string, unknown>;
    price_only_oi_chg: number | null;
    price_only_k13c: boolean;
    gap_oi_chg: number | null;
    gap_z_ratio: number | null;
    fwd_ret_pct: number;
    fwd_funding_bps: number;
  }>(`
from wave1_signals import DAY_MS, ONE_H_MS, FundingSeries
from wave3_gate0_lib import DailyMicroBar, compute_k13_micro_features_causal, measure_long_horizon_event, ms_to_date_str

t0 = 1_730_419_200_000  # 2024-11-01T00:00:00Z

def build_bars(mutate_after_idx=None, price_only_pump=False, drop_idx=None):
    bars = []
    px = 100.0
    oi = 1000.0
    for i in range(45):
        if drop_idx is not None and i == drop_idx:
            continue
        ot = t0 + i * DAY_MS
        ct = ot + DAY_MS
        if mutate_after_idx is not None and i > mutate_after_idx:
            bars.append(DailyMicroBar("TESTUSDT", ms_to_date_str(ot), ot, ct, 1.0, 9999.0, 0.01, 5000.0, 1e9, 1e9, 1e12, 999.0, 0.99))
            continue
        px_i = px * (1.0 + 0.01 * i)
        if price_only_pump and i >= 28:
            px_i = px * 1.60  # +60% price jump, flat contract OI!
            oi_i = oi
        else:
            oi_i = oi * (1.0 + (0.04 * (i - 27) if i >= 28 else 0.0))
        prem_i = -3.0 if i >= 28 else 1.5
        # Make acct_buy_ratio drop sharply on day 35 so z_ratio < -1.5
        ar_i = 0.70 + 0.01 * (i % 3)
        if i == 35:
            ar_i = 0.45
        bars.append(DailyMicroBar(
            symbol="TESTUSDT",
            date_utc=ms_to_date_str(ot),
            open_time_ms=ot,
            close_time_ms=ct,
            open=px_i * 0.99,
            high=px_i * 1.03,
            low=px_i * 0.97,
            close=px_i,
            turnover_usd=1e7,
            oi_close=oi_i,
            oi_notional_usd=oi_i * px_i,
            premium_avg_bps=prem_i,
            acct_buy_ratio_avg=ar_i,
        ))
    return bars

bars_base = build_bars()
bars_mut = build_bars(mutate_after_idx=35)
pt_base = compute_k13_micro_features_causal(bars_base)[35]
pt_mut = compute_k13_micro_features_causal(bars_mut)[35]

bars_px = build_bars(price_only_pump=True)
pt_px = compute_k13_micro_features_causal(bars_px)[35]

bars_gap = build_bars(drop_idx=32)
pt_gap = compute_k13_micro_features_causal(bars_gap)[-10]

# Forward horizon check: entry at bar 35 close_time_ms; funding settlement AT entry_ts_ms must be EXCLUDED!
entry_ts = bars_base[35].close_time_ms
fser = FundingSeries(
    ts_ms=(entry_ts, entry_ts + 8 * ONE_H_MS, entry_ts + 16 * ONE_H_MS),
    rates=(0.01, 0.0002, 0.0003),  # 100 bps AT entry_ts MUST NOT be counted; only +2bp + +3bp after entry!
    intervals_min=(480, 480, 480),
)
fwd1 = measure_long_horizon_event(bars=bars_base, signal_bar_idx=35, horizon_days=1, funding=fser, delivery_time_ms=0)

print(json.dumps({
    "base_pt": pt_base.__dict__,
    "mutated_pt": pt_mut.__dict__,
    "price_only_oi_chg": pt_px.oi_7d_chg_pct,
    "price_only_k13c": pt_px.k13c_raw,
    "gap_oi_chg": pt_gap.oi_7d_chg_pct,
    "gap_z_ratio": pt_gap.z_ratio_30d,
    "fwd_ret_pct": round(fwd1["ret_pct"], 6),
    "fwd_funding_bps": round(fwd1["funding_bps"], 6),
}))
`);

  assert.deepEqual(res.base_pt, res.mutated_pt, 'Future bar mutations MUST NOT change causal K13-B/K13-C features');
  assert.equal(res.base_pt.k13b_raw, true, 'Expected K13-B trigger when z_ratio < -1.5 and close > EMA20');
  assert.equal(res.base_pt.k13c_raw, true, 'Expected K13-C trigger when contract OI > +15%, prem_7d < 0, ret_7d > 0');
  assert.equal(res.price_only_oi_chg, 0, 'Contract OI 7d change must stay 0% when only price rises');
  assert.equal(res.price_only_k13c, false, 'K13-C must NOT false-trigger from USD notional price inflation alone');
  assert.equal(res.gap_oi_chg, null, 'Calendar gap inside 7d window must fail-closed to None');
  assert.equal(res.gap_z_ratio, null, 'Calendar gap inside 30d window must fail-closed to None');
  assert.ok(
    Math.abs(res.fwd_funding_bps - -5.0) < 1e-6,
    `Expected strictly post-entry funding -5.0 bps (excluding entry_ts settlement), got ${res.fwd_funding_bps}`
  );
});

test('Wave-3 Block B Zero-Lookahead (K13-A Donchian-40/20): mutating decision-day and future bars leaves Donchian channel & action identical', () => {
  const res = runPyJson<{
    enter_base: [string, Record<string, number | null>];
    enter_mut: [string, Record<string, number | null>];
    exit_action: string;
    hold_action: string;
  }>(`
from wave1_signals import DAY_MS, OhlcvBar
from wave3_gate0_lib import evaluate_donchian_decision_causal

t0 = 1_730_419_200_000
n_hist = 45
t_dec = t0 + n_hist * DAY_MS

def make_bars(breakout=True, breakdown=False, mutate_future=False):
    bars = []
    for i in range(n_hist + 10):
        ot = t0 + i * DAY_MS
        ct = ot + DAY_MS
        if mutate_future and i >= n_hist:
            bars.append(OhlcvBar(ot, ct, 1.0, 1.0, 1.0, 1.0, 0.0))
            continue
        hi = 105.0
        lo = 95.0
        cl = 100.0
        if i == n_hist - 1:
            if breakout:
                cl = 108.0
                hi = 109.0
            elif breakdown:
                cl = 92.0
                lo = 91.0
        bars.append(OhlcvBar(ot, ct, 100.0, hi, lo, cl, 1e6))
    return bars

b_enter = make_bars(breakout=True, mutate_future=False)
b_enter_mut = make_bars(breakout=True, mutate_future=True)
b_exit = make_bars(breakout=False, breakdown=True)
b_hold = make_bars(breakout=False, breakdown=False)

print(json.dumps({
    "enter_base": evaluate_donchian_decision_causal(decision_ts_ms=t_dec, is_long=False, bars_1d=b_enter, entry_n=40, exit_m=20),
    "enter_mut": evaluate_donchian_decision_causal(decision_ts_ms=t_dec, is_long=False, bars_1d=b_enter_mut, entry_n=40, exit_m=20),
    "exit_action": evaluate_donchian_decision_causal(decision_ts_ms=t_dec, is_long=True, bars_1d=b_exit, entry_n=40, exit_m=20)[0],
    "hold_action": evaluate_donchian_decision_causal(decision_ts_ms=t_dec, is_long=False, bars_1d=b_hold, entry_n=40, exit_m=20)[0],
}))
`);

  assert.equal(res.enter_base[0], 'ENTER_LONG');
  assert.deepEqual(res.enter_base, res.enter_mut, 'Future 1D bar mutation MUST NOT affect Donchian-40/20 decision');
  assert.equal(res.enter_base[1].upper, 105.0, 'Donchian-40 upper channel must use strictly prior 40 closed bars [idx-40..idx-1]');
  assert.equal(res.exit_action, 'EXIT_FLAT');
  assert.equal(res.hold_action, 'HOLD');
});

test('Wave-3 Block C2 Causality (H-S3-3 Same-Coin Cash-&-Carry): excludes entry settlement, enforces PIT-40 & M-15 exit, applies 2x lockup', () => {
  const res = runPyJson<{
    total_episodes: number;
    gross_bps: number;
    net_bps: number;
    exit_reason: string;
    pit_excluded_episodes: number;
  }>(`
from wave1_signals import DAY_MS, ONE_H_MS, FundingSeries
from wave3_gate0_lib import simulate_same_coin_cash_and_carry_episodes

t0 = 1_733_011_200_000  # 2024-12-01T00:00:00Z
# Settlements every 8h:
#   i=0 (t0): +6 bps -> SINGLE_8H triggers entry at t0 (MUST NOT count i=0!)
#   i=1 (+8h): +5 bps -> counted (+5 bp)
#   i=2 (+16h): +4 bps -> counted (+4 bp)
#   i=3 (+24h): +2 bps with interval=60m (M-15 squeeze!) -> counted (+2 bp) and exits immediately with M15_SQUEEZE!
#   i=4 (+32h): +4 bps (< 5 bp threshold) -> MUST NOT be counted after exit and must not re-enter!
fs = FundingSeries(
    ts_ms=(t0, t0 + 8*ONE_H_MS, t0 + 16*ONE_H_MS, t0 + 24*ONE_H_MS, t0 + 32*ONE_H_MS),
    rates=(0.0006, 0.0005, 0.0004, 0.0002, 0.0004),
    intervals_min=(480, 480, 480, 60, 480),
)
r_in = simulate_same_coin_cash_and_carry_episodes(
    funding_by_sym={"SOLUSDT": fs},
    pit40_by_ym={"2024-12": {"SOLUSDT"}},
    delivery_ms_by_sym={},
    start_ms=t0,
    end_ms=t0 + 5*DAY_MS,
    entry_threshold_bps_8h=5.0,
    exit_threshold_bps_8h=0.0,
    trigger_mode="SINGLE_8H",
    rt_fee_bps=27.5,
)
r_out = simulate_same_coin_cash_and_carry_episodes(
    funding_by_sym={"SOLUSDT": fs},
    pit40_by_ym={"2024-12": {"BTCUSDT"}},  # SOLUSDT NOT in PIT-40!
    delivery_ms_by_sym={},
    start_ms=t0,
    end_ms=t0 + 5*DAY_MS,
    entry_threshold_bps_8h=5.0,
    exit_threshold_bps_8h=0.0,
    trigger_mode="SINGLE_8H",
    rt_fee_bps=27.5,
)
ep = r_in["episodes"][0]
print(json.dumps({
    "total_episodes": r_in["total_episodes"],
    "gross_bps": ep["gross_carry_bps"],
    "net_bps": ep["net_carry_bps"],
    "exit_reason": ep["exit_reason"],
    "pit_excluded_episodes": r_out["total_episodes"],
}))
`);

  assert.equal(res.total_episodes, 1);
  assert.equal(res.gross_bps, 11.0, 'Must sum strictly future settlements (+5 + +4 + +2 = +11 bp), excluding entry +6 bp');
  assert.equal(res.net_bps, -16.5, 'Net carry must equal 11.0 - 27.5 = -16.5 bps');
  assert.equal(res.exit_reason, 'M15_SQUEEZE', 'M-15 <=120m interval must trigger fail-closed episode exit');
  assert.equal(res.pit_excluded_episodes, 0, 'Non-PIT-40 symbols must never enter carry episodes');
});

test('Wave-3 Block D Causality (D2 SAFE-04 Risk Scaling & D3 Drought Anatomy): kill-switch & zero-lookahead drought partition hold', () => {
  const res = runPyJson<{
    d2_abs4r_rej: number;
    d2_fix2pct_rej: number;
    d3_base_a: number;
    d3_mut_a: number;
    d3_sum_pct: number;
  }>(`
from wave1_signals import DAY_MS, ONE_H_MS, OhlcvBar
from wave3_gate0_lib import (
    ScaledTradeRecord,
    classify_drought_market_anatomy_causal,
    ms_to_date_str,
    simulate_risk_scaling_on_trades,
)

# D2: At 0.75% risk/trade, three -1.0R losses in 12h = -3.0R = -2.25% equity ->
#     ABS_4R (-4.0R) still allows a 4th trade, whereas FIXED_2PCT_EQ (-2.0% equity) blocks it!
t0 = 1_735_689_600_000  # 2025-01-01
trades = [
    ScaledTradeRecord("t1", "ERA2", "E1", "BTCUSDT", "LONG", t0 + 1*ONE_H_MS, t0 + 2*ONE_H_MS, 90000.0, 2.0, 10, -1.0, -10.0),
    ScaledTradeRecord("t2", "ERA2", "E1", "ETHUSDT", "LONG", t0 + 3*ONE_H_MS, t0 + 4*ONE_H_MS, 3000.0, 2.0, 10, -1.0, -10.0),
    ScaledTradeRecord("t3", "ERA2", "E1", "SOLUSDT", "LONG", t0 + 5*ONE_H_MS, t0 + 6*ONE_H_MS, 200.0, 2.0, 10, -1.0, -10.0),
    ScaledTradeRecord("t4", "ERA2", "E1", "XRPUSDT", "LONG", t0 + 7*ONE_H_MS, t0 + 8*ONE_H_MS, 2.0, 2.0, 10, 1.0, 10.0),
]
r_abs = simulate_risk_scaling_on_trades(trades=trades, dates_utc=["2025-01-01"], specs_by_sym={}, risk_pct=0.75, safe04_mode="ABS_4R", boot_iters=50)
r_fix = simulate_risk_scaling_on_trades(trades=trades, dates_utc=["2025-01-01"], specs_by_sym={}, risk_pct=0.75, safe04_mode="FIXED_2PCT_EQ", boot_iters=50)

# D3: Zero-lookahead check — mutating day D and future bars leaves day D anatomy identical
d_start_ms = 1_727_740_800_000  # 2024-10-01
def make_daily(mutate_from=None):
    out = []
    for i in range(95):
        ot = d_start_ms + i * DAY_MS
        ct = ot + DAY_MS
        px = 60000.0 + i * 200.0
        if mutate_from is not None and i >= mutate_from:
            px = 1000.0  # huge crash starting ON decision day
        out.append(OhlcvBar(ot, ct, px, px + 50, px - 50, px, 1e9))
    return out

era2_dates = [ms_to_date_str(d_start_ms + i * DAY_MS) for i in range(61, 71)]  # 10 days starting at index 61
reg_map = {d: {"btc_rv_7d_ann_pct": "45.0", "regime_bucket": "BULL_HIGH_BREADTH", "all40_bull_share": "0.60"} for d in era2_dates}
# Check single decision day era2_dates[0] (index 61): mutating bar index 61 onward MUST NOT change index 61 classification!
a_base = classify_drought_market_anatomy_causal(
    btc_bars_1d=make_daily(), eth_bars_1d=make_daily(), regime_by_date=reg_map,
    era2_dates=era2_dates, drought_windows=[("d0", era2_dates[0], era2_dates[0]), ("all", era2_dates[0], era2_dates[-1])],
)
a_mut = classify_drought_market_anatomy_causal(
    btc_bars_1d=make_daily(mutate_from=61), eth_bars_1d=make_daily(mutate_from=61), regime_by_date=reg_map,
    era2_dates=era2_dates, drought_windows=[("d0", era2_dates[0], era2_dates[0])],
)
w_all = a_base["windows"][1]
print(json.dumps({
    "d2_abs4r_rej": r_abs["rej_safe04_24h"],
    "d2_fix2pct_rej": r_fix["rej_safe04_24h"],
    "d3_base_a": a_base["windows"][0]["pct_a_clear_uptrend"],
    "d3_mut_a": a_mut["windows"][0]["pct_a_clear_uptrend"],
    "d3_sum_pct": round(w_all["pct_a_clear_uptrend"] + w_all["pct_b_low_vol_chop"] + w_all["pct_c_bear_whipsaw"], 1),
}))
`);

  assert.equal(res.d2_abs4r_rej, 0, 'ABS_4R (-4.0R) allows 4th trade after -3.0R');
  assert.equal(res.d2_fix2pct_rej, 1, 'FIXED_2PCT_EQ (-2.0% equity) must block 4th trade after -2.25% at 0.75% risk');
  assert.equal(res.d3_base_a, 100.0);
  assert.equal(res.d3_mut_a, 100.0, 'Mutating decision-day bar >= D 00:00 UTC must NOT alter causal anatomy of day D');
  assert.equal(res.d3_sum_pct, 100.0, 'Drought 3-way partition (a)+(b)+(c) must sum to exactly 100.0%');
});

test('Wave-3 Governance Integrity: docs/research/trial_register.json preserves append-only K >= 12 with all K=1..12 records intact', () => {
  const reg = JSON.parse(fs.readFileSync(path.resolve('docs/research/trial_register.json'), 'utf8')) as {
    K: number;
    trials: Array<{ k_index?: number | null; trial_id: string }>;
  };
  assert.ok(reg.K >= 12, `Expected append-only trial_register K >= 12 (got ${reg.K})`);
  for (let k = 1; k <= 12; k += 1) {
    assert.ok(
      reg.trials.some((t) => t.k_index === k),
      `Append-only trial_register must preserve historical entry k_index=${k}`
    );
  }
});

test('Wave-3 Block B Adverse-First Catastrophe SL & Block D1 GUARD-2 Funding Veto Boundaries', async () => {
  const { evaluateAdverseFundingVeto } = await import('../src/server/execution/safetyKernel.ts');

  // Block D1: exact GUARD-2 boundary (baseline = 1.0bp, adverse = funding_8h - 1.0bp)
  const passBelow2 = evaluateAdverseFundingVeto({
    side: 'LONG',
    fundingRateDecimal: 0.000299, // +2.99bp -> adverse = +1.99bp < 2.0bp
    thresholdBps: 2.0,
    fundingIntervalMin: 480,
  });
  assert.equal(passBelow2.blocked, false);

  const blockAt2 = evaluateAdverseFundingVeto({
    side: 'LONG',
    fundingRateDecimal: 0.0003, // +3.00bp -> adverse = +2.00bp >= 2.0bp
    thresholdBps: 2.0,
    fundingIntervalMin: 480,
  });
  assert.equal(blockAt2.blocked, true);
  assert.equal(blockAt2.adverseFundingBps, 2.0);

  const passAt4Thresh = evaluateAdverseFundingVeto({
    side: 'LONG',
    fundingRateDecimal: 0.000499, // +4.99bp -> adverse = +3.99bp < 4.0bp
    thresholdBps: 4.0,
    fundingIntervalMin: 480,
  });
  assert.equal(passAt4Thresh.blocked, false);

  // Block B: Adverse-first catastrophe SL triggers on intrabar low <= sl_price even when close recovers above entry!
  const res = runPyJson<{ sl_exits: number; exit_reason: string; exit_price: number }>(`
from wave1_signals import DAY_MS, OhlcvBar
from wave3_gate0_lib import ms_to_date_str, simulate_k13a_spot_coupled

t0 = 1_727_740_800_000  # 2024-10-01
bars = []
by_date = {}
for i in range(50):
    ot = t0 + i * DAY_MS
    ct = ot + DAY_MS
    d = ms_to_date_str(ot)
    # 40 bars flat at 100 (hi=102, lo=98, ATR20 ~ 4.0 -> 2.5*ATR20 ~ 10.0)
    if i < 40:
        b = OhlcvBar(ot, ct, 100.0, 102.0, 98.0, 100.0, 1e8)
    elif i == 40:
        # Breakout close > 102 -> triggers ENTER_LONG at decision day i=41 open=105!
        b = OhlcvBar(ot, ct, 100.0, 106.0, 99.0, 105.0, 1e8)
    elif i == 41:
        # Entry day: intrabar crash low=80 (way below sl_price ~95), but closes at 110!
        b = OhlcvBar(ot, ct, 105.0, 112.0, 80.0, 110.0, 1e8)
    else:
        b = OhlcvBar(ot, ct, 110.0, 112.0, 108.0, 110.0, 1e8)
    bars.append(b)
    by_date[d] = b

dates = [ms_to_date_str(t0 + i * DAY_MS) for i in range(41, 45)]
sim = simulate_k13a_spot_coupled(
    dates_utc=dates,
    daily_bars_by_sym={"BTCUSDT": bars, "ETHUSDT": bars},
    daily_by_sym_date={"BTCUSDT": by_date, "ETHUSDT": by_date},
    base_trades=[],
    symbols=("BTCUSDT",),
    weight_per_asset=0.15,
    entry_n=40,
    exit_m=20,
    use_catastrophe_sl=True,
    sl_atr_mult=2.5,
    mode="DONCHIAN",
    boot_iters=50,
)
rt = sim["roundtrips"][0]
print(json.dumps({
    "sl_exits": sim["standalone_spot"]["sl_exits"],
    "exit_reason": rt["exit_reason"],
    "exit_price": rt["exit_price"],
}))
`);
  assert.equal(res.sl_exits, 1, 'Intrabar low breach must trigger catastrophe SL even if close recovers');
  assert.equal(res.exit_reason, 'CATASTROPHE_SL');
  assert.ok(res.exit_price < 105.0 && res.exit_price > 85.0, `Expected SL exit near ~94-95, got ${res.exit_price}`);
});

