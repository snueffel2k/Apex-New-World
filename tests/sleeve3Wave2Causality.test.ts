import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { computeEmaSeries } from '../src/server/quant/indicators.ts';

const RESEARCH_DIR = path.resolve(process.cwd(), 'scripts/research');

function runPyJson<T>(pyCode: string): T {
  const full = `import json, sys\nsys.path.insert(0, ${JSON.stringify(RESEARCH_DIR)})\n${pyCode}`;
  const stdout = execFileSync('python3', ['-B', '-c', full], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  return JSON.parse(stdout) as T;
}

test('Wave-2 Indicator Parity: Python compute_ema_series matches TypeScript indicators.ts computeEmaSeries bit-for-bit', () => {
  const series = [
    100, 102, 101.5, 105, 104, 108, 112, 110, 107, 109, 115, 118, 116, 120, 122, 119, 125, 128,
  ];
  const tsEma5 = computeEmaSeries(series, 5);
  const pyRes = runPyJson<{ ema5: Array<number | null> }>(`
from wave2_signals import compute_ema_series
vals = ${JSON.stringify(series)}
print(json.dumps({"ema5": compute_ema_series(vals, 5)}))
`);
  assert.equal(pyRes.ema5.length, tsEma5.length);
  for (let i = 0; i < tsEma5.length; i++) {
    if (Number.isNaN(tsEma5[i])) {
      assert.equal(pyRes.ema5[i], null, `Index ${i} expected null before seed`);
    } else {
      assert.ok(pyRes.ema5[i] !== null);
      assert.ok(
        Math.abs((pyRes.ema5[i] as number) - tsEma5[i]) < 1e-12,
        `EMA mismatch at ${i}: py=${pyRes.ema5[i]} ts=${tsEma5[i]}`
      );
    }
  }
});

test('H-S3-4 (K=11) Zero-Lookahead & Hysteresis: future 1h BTC mutations leave decision identical; 0.45..0.55 band holds', () => {
  const res = runPyJson<{
    enter_base: [string, Record<string, number | null>];
    enter_mutated: [string, Record<string, number | null>];
    blocked_below_ema: string;
    hold_in_band_flat: string;
    hold_in_band_long: string;
    exit_below_45: string;
  }>(`
from wave1_signals import ONE_H_MS, OhlcvBar
from wave2_signals import evaluate_hs3_4_decision_causal

t0 = 1_735_689_600_000  # 2025-01-01T00:00:00Z
n_hist = 520
t_dec = t0 + n_hist * ONE_H_MS

def build_btc_1h(uptrend=True, mutate_future=False):
    bars = []
    px = 90000.0
    for i in range(n_hist + 48):
        ot = t0 + i * ONE_H_MS
        ct = ot + ONE_H_MS
        if mutate_future and i >= n_hist:
            bars.append(OhlcvBar(ot, ct, 1.0, 1.0, 1.0, 1.0, 0.0))  # massive crash strictly after t_dec!
            continue
        step = 15.0 if uptrend else -15.0
        cl = px + step
        bars.append(OhlcvBar(ot, ct, px, max(px, cl) + 20, min(px, cl) - 20, cl, 1e6))
        px = cl
    return bars

bars_up = build_btc_1h(uptrend=True, mutate_future=False)
bars_up_mut = build_btc_1h(uptrend=True, mutate_future=True)
bars_down = build_btc_1h(uptrend=False, mutate_future=False)

enter_base = evaluate_hs3_4_decision_causal(t_dec, False, 0.60, bars_up)
enter_mut = evaluate_hs3_4_decision_causal(t_dec, False, 0.60, bars_up_mut)
blocked_ema, _ = evaluate_hs3_4_decision_causal(t_dec, False, 0.60, bars_down)
hold_flat, _ = evaluate_hs3_4_decision_causal(t_dec, False, 0.50, bars_up)
hold_long, _ = evaluate_hs3_4_decision_causal(t_dec, True, 0.48, bars_up)
exit_low, _ = evaluate_hs3_4_decision_causal(t_dec, True, 0.44, bars_up)

print(json.dumps({
    "enter_base": [enter_base[0], enter_base[1]],
    "enter_mutated": [enter_mut[0], enter_mut[1]],
    "blocked_below_ema": blocked_ema,
    "hold_in_band_flat": hold_flat,
    "hold_in_band_long": hold_long,
    "exit_below_45": exit_low,
}))
`);

  assert.equal(res.enter_base[0], 'ENTER_LONG');
  assert.deepEqual(res.enter_mutated, res.enter_base, 'Future BTC bars MUST NOT alter causal H-S3-4 decision');
  assert.equal(res.blocked_below_ema, 'HOLD', 'BTC <= EMA480(1h) must block Spot entry even when breadth > 0.55');
  assert.equal(res.hold_in_band_flat, 'HOLD', 'Flat in [0.45, 0.55] hysteresis band must stay FLAT');
  assert.equal(res.hold_in_band_long, 'HOLD', 'Long in [0.45, 0.55] hysteresis band must stay LONG');
  assert.equal(res.exit_below_45, 'EXIT_FLAT', 'Long with breadth < 0.45 must exit to FLAT');
});

test('H-S3-4 (K=11) Daily-MtM Conservation, Exact 00:00 UTC Perp-Close Parity, UTA Free-Margin Gate & SAFE-04 Modes', () => {
  const res = runPyJson<{
    compound_err_usd: number;
    fee_c1_usd: number;
    fee_c2_usd: number;
    fee_real_usd: number;
    five_slots_30pct_blocks: number;
    five_slots_30pct_min_free_pct: number;
    starved_90pct_blocks: number;
    perp_only_4r_base_rej: number;
    shared_4r_base_rej: number;
    dd25_kill_triggered: boolean;
    dd25_base_blocked_after: number;
  }>(`
import datetime
from wave1_signals import DAY_MS, ONE_H_MS, OhlcvBar
from wave2_signals import BasePerpEvent, simulate_spot_overlay_coupled

t0 = int(datetime.datetime(2025, 1, 1, tzinfo=datetime.timezone.utc).timestamp() * 1000)
dates = [(datetime.date(2025, 1, 1) + datetime.timedelta(days=i)).isoformat() for i in range(15)]

# 1h BTC bars for EMA480 warmup (500 bars before t0 + 15*24 bars)
btc_1h = []
px0 = 100_000.0
for h in range(-500, 15 * 24):
    ot = t0 + h * ONE_H_MS
    px = px0 * (0.95 if h < -200 else 1.0)
    btc_1h.append(OhlcvBar(ot, ot + ONE_H_MS, px, px + 50, px - 50, px, 1e6))

btc_daily = {}
for i, d in enumerate(dates):
    ot = t0 + i * DAY_MS
    btc_daily[d] = OhlcvBar(ot, ot + DAY_MS, 100_000.0, 101_000.0, 99_000.0, 100_000.0, 1e7)

all40 = {d: (0.65 if 1 <= i <= 5 else 0.35) for i, d in enumerate(dates)}

# Include a Perp closing at EXACT 00:00:00 UTC (regression test for sod_eq conservation!)
exact_00_close_perp = [
    BasePerpEvent("p_00", "S4B_XSEC", "SOLUSDT", "SHORT", t0 + 1 * DAY_MS, t0 + 4 * DAY_MS, 2.0, 10, 2.5),
]

sim_c1 = simulate_spot_overlay_coupled(
    dates_utc=dates, btc_daily_by_date=btc_daily, btc_bars_1h=btc_1h, all40_by_date=all40,
    base_trades=exact_00_close_perp, preset_id="C1_VIP0_BASE", initial_equity_usd=700.0,
    overlay_mode="REGIME", boot_iters=50,
)
sim_c2 = simulate_spot_overlay_coupled(
    dates_utc=dates, btc_daily_by_date=btc_daily, btc_bars_1h=btc_1h, all40_by_date=all40,
    base_trades=exact_00_close_perp, preset_id="C2_POST_CASCADE", initial_equity_usd=700.0,
    overlay_mode="REGIME", boot_iters=50,
)
sim_rl = simulate_spot_overlay_coupled(
    dates_utc=dates, btc_daily_by_date=btc_daily, btc_bars_1h=btc_1h, all40_by_date=all40,
    base_trades=exact_00_close_perp, preset_id="C1_MAKER_TAKER_REALISTIC", initial_equity_usd=700.0,
    overlay_mode="REGIME", boot_iters=50,
)

# Verify exact daily compounding conservation (including exact 00:00:00 UTC perp close!)
eq_comp = 700.0
for r in sim_c1["daily_ret_dec"]:
    eq_comp *= (1.0 + r)
compound_err = abs(eq_comp - sim_c1["final_equity_usd"])

# UTA Free-Margin test: 5 simultaneous worst-case 1.0%-SL Perp slots (5 * 5.075% = 25.4% equity)
# Must PASS with 30% Spot (70% free USDT) and FAIL when 90% is tied up in Spot (only 10% free USDT)!
five_worst_perps = [
    BasePerpEvent(f"w{k}", "E1_PURE", f"SYM{k}USDT", "LONG", t0 + 2 * DAY_MS + k * 60_000, t0 + 4 * DAY_MS, 1.0, 10, 0.2)
    for k in range(5)
]
sim_30 = simulate_spot_overlay_coupled(
    dates_utc=dates, btc_daily_by_date=btc_daily, btc_bars_1h=btc_1h, all40_by_date=all40,
    base_trades=five_worst_perps, preset_id="C1_VIP0_BASE", initial_equity_usd=700.0,
    overlay_mode="REGIME", params={"spot_weight": 0.30}, boot_iters=50,
)
sim_90 = simulate_spot_overlay_coupled(
    dates_utc=dates, btc_daily_by_date=btc_daily, btc_bars_1h=btc_1h, all40_by_date=all40,
    base_trades=five_worst_perps, preset_id="C1_VIP0_BASE", initial_equity_usd=700.0,
    overlay_mode="REGIME", params={"spot_weight": 0.90}, boot_iters=50,
)

# Perp-only vs SHARED_4R test: Spot drops -10% on Day 5 (30% * -10% = -3.0% eq = -6.0R) and exits on Day 6 00:00 UTC.
# Base perp opens 2h later on Day 6: Perp-only SAFE-04 allows it, SHARED_4R blocks it!
btc_drop_daily = dict(btc_daily)
btc_drop_daily[dates[5]] = OhlcvBar(t0 + 5 * DAY_MS, t0 + 6 * DAY_MS, 100_000.0, 100_000.0, 90_000.0, 90_000.0, 1e7)
for j in range(6, 15):
    btc_drop_daily[dates[j]] = OhlcvBar(t0 + j * DAY_MS, t0 + (j + 1) * DAY_MS, 90_000.0, 91_000.0, 89_000.0, 90_000.0, 1e7)

perp_after_exit = [
    BasePerpEvent("s4b_bear_start", "S4B_XSEC", "ADAUSDT", "SHORT", t0 + 6 * DAY_MS + 2 * ONE_H_MS, t0 + 8 * DAY_MS, 3.0, 10, 1.5),
]
sim_perp_only = simulate_spot_overlay_coupled(
    dates_utc=dates, btc_daily_by_date=btc_drop_daily, btc_bars_1h=btc_1h, all40_by_date=all40,
    base_trades=perp_after_exit, preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0,
    overlay_mode="REGIME", shared_4r_cap=False, boot_iters=50,
)
sim_shared4 = simulate_spot_overlay_coupled(
    dates_utc=dates, btc_daily_by_date=btc_drop_daily, btc_bars_1h=btc_1h, all40_by_date=all40,
    base_trades=perp_after_exit, preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0,
    overlay_mode="REGIME", shared_4r_cap=True, boot_iters=50,
)

# Joint 25% DD Kill-Switch test: -85% intraday BTC flash crash while 30% Spot open (-25.5% equity) halts subsequent perps
btc_crash_daily = dict(btc_daily)
btc_crash_daily[dates[3]] = OhlcvBar(t0 + 3 * DAY_MS, t0 + 4 * DAY_MS, 100_000.0, 100_000.0, 14_000.0, 15_000.0, 1e7)
for j in range(4, 15):
    btc_crash_daily[dates[j]] = OhlcvBar(t0 + j * DAY_MS, t0 + (j + 1) * DAY_MS, 15_000.0, 16_000.0, 14_000.0, 15_000.0, 1e7)
perp_after_crash = [
    BasePerpEvent("p_post_ks", "E1_PURE", "ETHUSDT", "LONG", t0 + 5 * DAY_MS, t0 + 7 * DAY_MS, 2.0, 10, 2.0),
]
sim_ks = simulate_spot_overlay_coupled(
    dates_utc=dates, btc_daily_by_date=btc_crash_daily, btc_bars_1h=btc_1h, all40_by_date=all40,
    base_trades=perp_after_crash, preset_id="C1_VIP0_BASE", initial_equity_usd=2000.0,
    overlay_mode="REGIME", boot_iters=50,
)

print(json.dumps({
    "compound_err_usd": compound_err,
    "fee_c1_usd": sim_c1["spot_standalone"]["total_fees_usd"],
    "fee_c2_usd": sim_c2["spot_standalone"]["total_fees_usd"],
    "fee_real_usd": sim_rl["spot_standalone"]["total_fees_usd"],
    "five_slots_30pct_blocks": sim_30["uta_margin_audit"]["margin_blocks"],
    "five_slots_30pct_min_free_pct": sim_30["uta_margin_audit"]["min_free_usdt_pct_eq"],
    "starved_90pct_blocks": sim_90["uta_margin_audit"]["margin_blocks"],
    "perp_only_4r_base_rej": sim_perp_only["base_rejected_safe04_24h"],
    "shared_4r_base_rej": sim_shared4["base_rejected_safe04_24h"],
    "dd25_kill_triggered": sim_ks["kill_switch_triggered"],
    "dd25_base_blocked_after": sim_ks["base_rejected_safe04_dd"],
}))
`);

  assert.ok(res.compound_err_usd < 0.01, `Equity conservation drift ${res.compound_err_usd} must be < $0.01`);
  assert.ok(res.fee_real_usd < res.fee_c1_usd && res.fee_c1_usd < res.fee_c2_usd, 'Spot fee ordering REAL(20bp) < C1(24bp) < C2(40bp)');
  assert.equal(res.five_slots_30pct_blocks, 0, '30% Spot at $700 must leave enough UTA free USDT for 5 worst-case 1%-SL isolated perps');
  assert.ok(res.five_slots_30pct_min_free_pct > 40.0, `Expected >40% free USDT headroom, got ${res.five_slots_30pct_min_free_pct}%`);
  assert.ok(res.starved_90pct_blocks >= 3, '90% Spot allocation MUST trigger UTA free-margin blocks on 5 worst-case perps');
  assert.equal(res.perp_only_4r_base_rej, 0, 'Perp-only SAFE-04 -4R cap must NOT falsely block S4B after Spot regime exit');
  assert.equal(res.shared_4r_base_rej, 1, 'SHARED_4R stress mode must catch Spot exit exceeding -4R');
  assert.equal(res.dd25_kill_triggered, true, 'Joint 25% total-equity DD kill-switch must trigger on Spot drawdown');
  assert.equal(res.dd25_base_blocked_after, 1, 'Permanent 25% DD kill-switch must halt subsequent Perp trades');
});

test('H-S3-5 (K=12) Zero-Lookahead, Intraday-1D Isolation, Hygiene Vetos & $700 BTCUSDT Lot-Step Gate-0', () => {
  const res = runPyJson<{
    base: unknown[];
    mutated: unknown[];
    blocked_bear: unknown[];
    blocked_1d_downtrend: unknown[];
    blocked_funding_hot: unknown[];
    blocked_m15: unknown[];
    blocked_red_reclaim: unknown[];
    blocked_non_major: unknown[];
    btc_700_sl40_ok: boolean;
    btc_700_sl30_ok: boolean;
    btc_2000_sl50_ok: boolean;
    eth_700_sl50_ok: boolean;
    sol_700_sl50_ok: boolean;
    btc_700_hl_sl50_ok: boolean;
  }>(`
from dataclasses import asdict
from wave1_signals import DAY_MS, FOUR_H_MS, FundingSeries, InstrumentSpec, OhlcvBar, compute_one_shot_sizing
from wave2_signals import evaluate_hs3_5_at_close

t0 = 1_735_689_600_000  # 2025-01-01T00:00:00Z
n_days = 70
# Evaluate mid-day (12:00 UTC on day 65) so day 65's 1D bar is STILL OPEN (must NOT be read!)
t_sig = t0 + 65 * DAY_MS + 3 * FOUR_H_MS

def make_1d(uptrend=True, mutate_open_and_future=False):
    bars = []
    px = 80_000.0
    for d in range(n_days):
        ot = t0 + d * DAY_MS
        ct = ot + DAY_MS
        if mutate_open_and_future and ct > t_sig:
            # Day 65 (currently open!) and future days crash to $1 -> MUST NOT affect causal signal at t_sig!
            bars.append(OhlcvBar(ot, ct, 1.0, 1.0, 1.0, 1.0, 0.0))
            continue
        cl = px * (1.004 if uptrend else 0.996)
        bars.append(OhlcvBar(ot, ct, px, max(px, cl) * 1.01, min(px, cl) * 0.99, cl, 1e9))
        px = cl
    return bars

def make_4h(green_reclaim=True, mutate_future=False):
    bars = []
    n_4h_to_sig = (t_sig - t0) // FOUR_H_MS
    px = 95_000.0
    for i in range(n_4h_to_sig + 12):
        ot = t0 + i * FOUR_H_MS
        ct = ot + FOUR_H_MS
        if mutate_future and ct > t_sig:
            bars.append(OhlcvBar(ot, ct, 1.0, 1.0, 1.0, 1.0, 0.0))
            continue
        if i < n_4h_to_sig - 10:
            op, cl = px, px * 1.001
        elif i < n_4h_to_sig - 1:
            # Sharp 9-bar pullback driving Wilder RSI(14) well below 35
            op, cl = px, px * 0.985
        elif i == n_4h_to_sig - 1:
            # Reclaim bar closing at exact t_sig
            op = px
            cl = px * (1.012 if green_reclaim else 0.995)
        else:
            op, cl = px, px * 1.002
        bars.append(OhlcvBar(ot, ct, op, max(op, cl) * 1.003, min(op, cl) * 0.997, cl, 1e7))
        px = cl
    return bars

b1d_up = {"BTCUSDT": make_1d(True, False), "DOGEUSDT": make_1d(True, False)}
b1d_up_mut = {"BTCUSDT": make_1d(True, True), "DOGEUSDT": make_1d(True, True)}
b1d_down = {"BTCUSDT": make_1d(False, False)}

b4h_ok = {"BTCUSDT": make_4h(True, False), "DOGEUSDT": make_4h(True, False)}
b4h_ok_mut = {"BTCUSDT": make_4h(True, True), "DOGEUSDT": make_4h(True, True)}
b4h_red = {"BTCUSDT": make_4h(False, False)}

f_ok = {"BTCUSDT": FundingSeries((t_sig - 8 * 3600_000, t_sig), (0.0001, 0.0002), (480, 480))}
f_mut = {"BTCUSDT": FundingSeries((t_sig - 8 * 3600_000, t_sig, t_sig + 3600_000), (0.0001, 0.0002, 0.05), (480, 480, 60))}
f_hot = {"BTCUSDT": FundingSeries((t_sig,), (0.00031,), (480,))}
f_m15 = {"BTCUSDT": FundingSeries((t_sig,), (0.0001,), (120,))}

reg_ok = {"all40_bull_share": 0.50}
pit = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "DOGEUSDT"]

sig_base = [asdict(s) for s in evaluate_hs3_5_at_close(t_sig, pit, b4h_ok, b1d_up, reg_ok, f_ok, {})]
sig_mut = [asdict(s) for s in evaluate_hs3_5_at_close(t_sig, pit, b4h_ok_mut, b1d_up_mut, reg_ok, f_mut, {"BTCUSDT": t_sig + FOUR_H_MS})]
sig_bear = [asdict(s) for s in evaluate_hs3_5_at_close(t_sig, pit, b4h_ok, b1d_up, {"all40_bull_share": 0.40}, f_ok, {})]
sig_1d_down = [asdict(s) for s in evaluate_hs3_5_at_close(t_sig, pit, b4h_ok, b1d_down, reg_ok, f_ok, {})]
sig_hot = [asdict(s) for s in evaluate_hs3_5_at_close(t_sig, pit, b4h_ok, b1d_up, reg_ok, f_hot, {})]
sig_m15 = [asdict(s) for s in evaluate_hs3_5_at_close(t_sig, pit, b4h_ok, b1d_up, reg_ok, f_m15, {})]
sig_red = [asdict(s) for s in evaluate_hs3_5_at_close(t_sig, pit, b4h_red, b1d_up, reg_ok, f_ok, {})]
# Non-major DOGEUSDT must NEVER trigger even if identical bars
sig_non_major = [asdict(s) for s in evaluate_hs3_5_at_close(t_sig, ["DOGEUSDT"], b4h_ok, b1d_up, reg_ok, {"DOGEUSDT": f_ok["BTCUSDT"]}, {})]

# Gate-0 $700 vs $2,000 lot-step verification
sp_btc = InstrumentSpec("BTCUSDT", 0.001, 0.001, 0.1, 5.0, 10.0)
sp_eth = InstrumentSpec("ETHUSDT", 0.01, 0.01, 0.01, 5.0, 10.0)
sp_sol = InstrumentSpec("SOLUSDT", 0.1, 0.1, 0.01, 5.0, 10.0)
sp_btc_hl = InstrumentSpec("BTCUSDT", 0.00001, 0.00001, 0.1, 10.0, 10.0)

btc_700_sl40_ok = compute_one_shot_sizing(700.0, 0.5, 100_000.0, 4.0, sp_btc)[0]
btc_700_sl30_ok = compute_one_shot_sizing(700.0, 0.5, 100_000.0, 3.0, sp_btc)[0]
btc_2000_sl50_ok = compute_one_shot_sizing(2000.0, 0.5, 100_000.0, 5.0, sp_btc)[0]
eth_700_sl50_ok = compute_one_shot_sizing(700.0, 0.5, 3_500.0, 5.0, sp_eth)[0]
sol_700_sl50_ok = compute_one_shot_sizing(700.0, 0.5, 200.0, 5.0, sp_sol)[0]
btc_700_hl_sl50_ok = compute_one_shot_sizing(700.0, 0.5, 100_000.0, 5.0, sp_btc_hl)[0]

print(json.dumps({
    "base": sig_base,
    "mutated": sig_mut,
    "blocked_bear": sig_bear,
    "blocked_1d_downtrend": sig_1d_down,
    "blocked_funding_hot": sig_hot,
    "blocked_m15": sig_m15,
    "blocked_red_reclaim": sig_red,
    "blocked_non_major": sig_non_major,
    "btc_700_sl40_ok": btc_700_sl40_ok,
    "btc_700_sl30_ok": btc_700_sl30_ok,
    "btc_2000_sl50_ok": btc_2000_sl50_ok,
    "eth_700_sl50_ok": eth_700_sl50_ok,
    "sol_700_sl50_ok": sol_700_sl50_ok,
    "btc_700_hl_sl50_ok": btc_700_hl_sl50_ok,
}))
`);

  assert.equal(res.base.length, 1, 'Expected 1 valid BTCUSDT H-S3-5 pullback signal');
  assert.deepEqual(res.mutated, res.base, 'Open intraday 1D bar & future 4h/funding/delisting mutations MUST NOT alter signal');
  assert.equal(res.blocked_bear.length, 0, 'all40BullShare <= 0.40 must block H-S3-5');
  assert.equal(res.blocked_1d_downtrend.length, 0, '1D Close <= EMA50 must block H-S3-5');
  assert.equal(res.blocked_funding_hot.length, 0, 'Funding > +3.0 bps must block H-S3-5');
  assert.equal(res.blocked_m15.length, 0, 'M-15 funding interval <= 120m must block H-S3-5');
  assert.equal(res.blocked_red_reclaim.length, 0, 'Red 4h candle must block H-S3-5');
  assert.equal(res.blocked_non_major.length, 0, 'Non-major symbols (e.g. DOGEUSDT) must never trigger H-S3-5');

  // Gate-0 $700 lot-step assertions
  assert.equal(res.btc_700_sl40_ok, false, '$700 BTCUSDT @ $100k with 4.0% SL MUST fail minQty=0.001 (LOT_DROP)');
  assert.equal(res.btc_700_sl30_ok, true, '$700 BTCUSDT @ $100k with 3.0% SL passes minQty=0.001');
  assert.equal(res.btc_2000_sl50_ok, true, '$2000 BTCUSDT @ $100k with 5.0% SL passes cleanly');
  assert.equal(res.eth_700_sl50_ok, true, '$700 ETHUSDT @ $3500 with 5.0% SL passes cleanly');
  assert.equal(res.sol_700_sl50_ok, true, '$700 SOLUSDT @ $200 with 5.0% SL passes cleanly');
  assert.equal(res.btc_700_hl_sl50_ok, true, '$700 Hyperliquid BTCUSDT (0.00001) @ $100k with 5.0% SL passes cleanly');
});

test('Bug-zu-Test Regression: sliced-window BASE overlay scale-invariance ($2000 vs $700) & H-S3-5 SUBORDINATE_5 1-slot zero-displacement', () => {
  const res = runPyJson<{
    dd_2000: number;
    dd_700: number;
    sr_2000: number;
    sr_700: number;
    sub5_accepted_s3: number;
    sub5_rej_own_cap: number;
    sub5_base_displaced: number;
  }>(`
import datetime
from sleeve_evaluation_template import TradeInterval, simulate_coupled_portfolio
from wave1_signals import DAY_MS, ONE_H_MS, OhlcvBar
from wave2_signals import BasePerpEvent, simulate_spot_overlay_coupled

t0 = int(datetime.datetime(2025, 1, 1, tzinfo=datetime.timezone.utc).timestamp() * 1000)
dates = [(datetime.date(2025, 1, 1) + datetime.timedelta(days=i)).isoformat() for i in range(15)]
btc_daily = {
    d: OhlcvBar(t0 + i * DAY_MS, t0 + (i + 1) * DAY_MS, 100_000.0, 101_000.0, 99_000.0, 100_000.0, 1e7)
    for i, d in enumerate(dates)
}
all40 = {d: 0.40 for d in dates}

# Trades carry raw_realised_pnl_usd from a higher compounded $2,547 Era-1 balance,
# while sliced replay starts at $2,000 and $700. With use_exact_base_pnl_when_none=False,
# percentage MaxDD & Sharpe MUST be identical across $2,000 and $700!
sliced_perps = [
    BasePerpEvent("t1", "E1_PURE", "BTCUSDT", "LONG", t0 + 1 * DAY_MS, t0 + 2 * DAY_MS, 2.0, 10, -2.0, raw_realised_pnl_usd=-25.47),
    BasePerpEvent("t2", "S4B_XSEC", "SOLUSDT", "SHORT", t0 + 3 * DAY_MS, t0 + 4 * DAY_MS, 3.0, 10, 4.5, raw_realised_pnl_usd=57.30),
    BasePerpEvent("t3", "E1_PURE", "ETHUSDT", "LONG", t0 + 5 * DAY_MS, t0 + 6 * DAY_MS, 2.5, 10, -1.5, raw_realised_pnl_usd=-19.10),
]

r2k = simulate_spot_overlay_coupled(
    dates_utc=dates, btc_daily_by_date=btc_daily, btc_bars_1h=[], all40_by_date=all40,
    base_trades=sliced_perps, initial_equity_usd=2000.0, overlay_mode="NONE",
    use_exact_base_pnl_when_none=False, boot_iters=50,
)
r700 = simulate_spot_overlay_coupled(
    dates_utc=dates, btc_daily_by_date=btc_daily, btc_bars_1h=[], all40_by_date=all40,
    base_trades=sliced_perps, initial_equity_usd=700.0, overlay_mode="NONE",
    use_exact_base_pnl_when_none=False, boot_iters=50,
)

# SUBORDINATE_5 s3_max_slots=1 test: 2 concurrent H-S3-5 signals -> max 1 accepted, 0 base displaced
base_ti = [TradeInterval("b1", "E1_PURE", "XRPUSDT", "LONG", t0 + 2 * DAY_MS, t0 + 5 * DAY_MS, 1.0, 0.5, True)]
cand_ti = [
    TradeInterval("s1", "H_S3_5_MAJORS_PULLBACK", "BTCUSDT", "LONG", t0 + 1 * DAY_MS, t0 + 4 * DAY_MS, 1.2, 0.5, False),
    TradeInterval("s2", "H_S3_5_MAJORS_PULLBACK", "ETHUSDT", "LONG", t0 + 1 * DAY_MS + ONE_H_MS, t0 + 4 * DAY_MS, 1.5, 0.5, False),
]
sub5 = simulate_coupled_portfolio(
    base_ti, cand_ti, dates, all40,
    mode="SUBORDINATE_5", s3_max_slots=1, s3_max_same_dir=1, boot_iters=50,
)

print(json.dumps({
    "dd_2000": r2k["max_dd_pct"],
    "dd_700": r700["max_dd_pct"],
    "sr_2000": r2k["sharpe"],
    "sr_700": r700["sharpe"],
    "sub5_accepted_s3": sub5["accepted_s3_trades"],
    "sub5_rej_own_cap": sub5["rejected_s3_own_cap"],
    "sub5_base_displaced": sub5["base_displaced_total"],
}))
`);

  assert.equal(res.dd_2000, res.dd_700, 'Sliced-window BASE MaxDD must be scale-invariant between $2000 and $700');
  assert.equal(res.sr_2000, res.sr_700, 'Sliced-window BASE Sharpe must be scale-invariant between $2000 and $700');
  assert.equal(res.sub5_accepted_s3, 1, 'SUBORDINATE_5 with s3_max_slots=1 must accept at most 1 concurrent H-S3-5 trade');
  assert.equal(res.sub5_rej_own_cap, 1, 'Second concurrent H-S3-5 trade must be rejected by s3_own_cap');
  assert.equal(res.sub5_base_displaced, 0, 'SUBORDINATE_5 must cause 0 base v8.0-LEAN displacement');
});

