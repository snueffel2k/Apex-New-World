import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

const RESEARCH_DIR = path.resolve(process.cwd(), 'scripts/research');

function runPyJson<T>(script: string): T {
  const out = execFileSync('python3', ['-c', script], {
    env: { ...process.env, PYTHONPATH: RESEARCH_DIR },
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return JSON.parse(out.trim()) as T;
}

test('K13-K15 Zero-Lookahead Invariant: mutating future 1D bars (and same-day H/L/C) does not alter decisions for K13-F, K13-A, or K13-COMBO', () => {
  const res = runPyJson<{
    k13f_base: { selected: string | null; w_btc: number; w_paxg: number; scale: number };
    k13f_mut: { selected: string | null; w_btc: number; w_paxg: number; scale: number };
    k13f_gap_selected: string | null;
    k13a_base: string;
    k13a_mut: string;
    combo_base_day_eq: number;
    combo_mut_day_eq: number;
    combo_base_orders: number;
    combo_mut_orders: number;
  }>(`
import json, datetime
from wave1_signals import OhlcvBar, DAY_MS
from wave3_gate0_lib import date_str_to_ms, evaluate_donchian_decision_causal
from k13_k15_lockbox_lib import evaluate_k13f_rebalance_causal_v2, simulate_k13_spot_portfolio

t0 = date_str_to_ms("2024-06-01")

def build_series(start_px, drift_a, drift_b, mutate_from_idx=None, drop_idx=None):
    bars = []
    by_d = {}
    px = start_px
    for i in range(160):
        if drop_idx is not None and i == drop_idx:
            continue
        ot = t0 + i * DAY_MS
        op = px
        ret = drift_a if (i % 2 == 0) else drift_b
        cl = op * (1.0 + ret)
        hi = max(op, cl) * 1.001
        lo = min(op, cl) * 0.999
        if mutate_from_idx is not None and i == mutate_from_idx:
            # Keep open[i] identical (execution price at 00:00 UTC), nuke H/L/C intraday
            hi, lo, cl = op * 1.001, op * 0.20, op * 0.25
        elif mutate_from_idx is not None and i > mutate_from_idx:
            op, hi, lo, cl = 1.0, 1.1, 0.5, 0.6
        b = OhlcvBar(ot, ot + DAY_MS, op, hi, lo, cl, 1e8)
        bars.append(b)
        d = datetime.datetime.fromtimestamp(ot / 1000.0, tz=datetime.timezone.utc).strftime("%Y-%m-%d")
        by_d[d] = b
        px = cl if (mutate_from_idx is None or i < mutate_from_idx) else op
    return bars, by_d

decision_date = "2024-10-02"  # Wednesday
dec_ts = date_str_to_ms(decision_date)
dec_idx = (dec_ts - t0) // DAY_MS

btc_base, btc_d_base = build_series(50000.0, 0.008, 0.004)
eth_base, eth_d_base = build_series(2500.0, 0.007, 0.003)
paxg_base, paxg_d_base = build_series(2300.0, 0.002, 0.001)

btc_mut, btc_d_mut = build_series(50000.0, 0.008, 0.004, mutate_from_idx=dec_idx)
eth_mut, eth_d_mut = build_series(2500.0, 0.007, 0.003, mutate_from_idx=dec_idx)
paxg_mut, paxg_d_mut = build_series(2300.0, 0.002, 0.001, mutate_from_idx=dec_idx)

btc_gap, _ = build_series(50000.0, 0.008, 0.004, drop_idx=dec_idx - 10)

d_f_base = evaluate_k13f_rebalance_causal_v2(
    decision_date=decision_date, decision_ts_ms=dec_ts, btc_bars_1d=btc_base, paxg_bars_1d=paxg_base
)
d_f_mut = evaluate_k13f_rebalance_causal_v2(
    decision_date=decision_date, decision_ts_ms=dec_ts, btc_bars_1d=btc_mut, paxg_bars_1d=paxg_mut
)
d_f_gap = evaluate_k13f_rebalance_causal_v2(
    decision_date=decision_date, decision_ts_ms=dec_ts, btc_bars_1d=btc_gap, paxg_bars_1d=paxg_base
)

act_a_base, _ = evaluate_donchian_decision_causal(decision_ts_ms=dec_ts, is_long=False, bars_1d=btc_base)
act_a_mut, _ = evaluate_donchian_decision_causal(decision_ts_ms=dec_ts, is_long=False, bars_1d=btc_mut)

dates_eval = sorted(d for d in btc_d_base.keys() if "2024-09-10" <= d < decision_date)
r_combo_base = simulate_k13_spot_portfolio(
    strategy="K13_COMBO",
    dates_utc=dates_eval,
    daily_bars_by_sym={"BTCUSDT": btc_base, "ETHUSDT": eth_base, "PAXGUSDT": paxg_base},
    daily_by_sym_date={"BTCUSDT": btc_d_base, "ETHUSDT": eth_d_base, "PAXGUSDT": paxg_d_base},
    base_trades=[],
    initial_equity_usd=700.0,
    boot_iters=100,
)
r_combo_mut = simulate_k13_spot_portfolio(
    strategy="K13_COMBO",
    dates_utc=dates_eval,
    daily_bars_by_sym={"BTCUSDT": btc_mut, "ETHUSDT": eth_mut, "PAXGUSDT": paxg_mut},
    daily_by_sym_date={"BTCUSDT": btc_d_mut, "ETHUSDT": eth_d_mut, "PAXGUSDT": paxg_d_mut},
    base_trades=[],
    initial_equity_usd=700.0,
    boot_iters=100,
)

print(json.dumps({
    "k13f_base": {
        "selected": d_f_base.selected_asset,
        "w_btc": round(d_f_base.target_weights["BTCUSDT"], 8),
        "w_paxg": round(d_f_base.target_weights["PAXGUSDT"], 8),
        "scale": round(d_f_base.sleeve_scale, 8),
    },
    "k13f_mut": {
        "selected": d_f_mut.selected_asset,
        "w_btc": round(d_f_mut.target_weights["BTCUSDT"], 8),
        "w_paxg": round(d_f_mut.target_weights["PAXGUSDT"], 8),
        "scale": round(d_f_mut.sleeve_scale, 8),
    },
    "k13f_gap_selected": d_f_gap.selected_asset,
    "k13a_base": act_a_base,
    "k13a_mut": act_a_mut,
    "combo_base_day_eq": r_combo_base["coupled"]["final_equity_usd"],
    "combo_mut_day_eq": r_combo_mut["coupled"]["final_equity_usd"],
    "combo_base_orders": r_combo_base["tax_and_ops"]["total_spot_orders"],
    "combo_mut_orders": r_combo_mut["tax_and_ops"]["total_spot_orders"],
}))
`);

  assert.equal(res.k13f_base.selected, 'BTCUSDT');
  assert.deepEqual(res.k13f_base, res.k13f_mut, 'Mutating decision-day H/L/C and future bars MUST NOT alter K13-F');
  assert.equal(res.k13f_gap_selected, null, 'Missing bar inside 12W lookback MUST fail closed to USDT');
  assert.equal(res.k13a_base, 'ENTER_LONG');
  assert.equal(res.k13a_base, res.k13a_mut, 'Mutating decision-day H/L/C and future bars MUST NOT alter K13-A');
  assert.equal(res.combo_base_day_eq, res.combo_mut_day_eq, 'Mutating future bars MUST NOT alter K13-COMBO equity');
  assert.equal(res.combo_base_orders, res.combo_mut_orders, 'Mutating future bars MUST NOT alter K13-COMBO orders');
});

test('K13-K15 UTA 5-Slot Free-Margin Guard at $700: zero blocks at 30% pot with 5 simultaneous Isolated Perp slots, deterministic cap at 80% pot', () => {
  const res = runPyJson<{
    normal_30: {
      accepted_base: number;
      rej_base_margin: number;
      spot_uta_caps: number;
      spot_uta_blocks: number;
      spot_lot_drops: number;
      min_free_usdt_usd: number;
      min_free_after_5slot_reserve_usd: number;
      conservation_ok: boolean;
      buy_orders: number;
    };
    stress_80: {
      accepted_base: number;
      rej_base_margin: number;
      spot_uta_caps: number;
      min_free_usdt_usd: number;
      conservation_ok: boolean;
    };
  }>(`
import json, datetime
from wave1_signals import OhlcvBar, DAY_MS
from wave2_signals import BasePerpEvent
from wave3_gate0_lib import date_str_to_ms
from k13_k15_lockbox_lib import simulate_k13_spot_portfolio

t0 = date_str_to_ms("2024-06-01")
bars = {s: [] for s in ("BTCUSDT", "ETHUSDT", "PAXGUSDT")}
by_d = {s: {} for s in ("BTCUSDT", "ETHUSDT", "PAXGUSDT")}
px_map = {"BTCUSDT": 60000.0, "ETHUSDT": 3000.0, "PAXGUSDT": 2400.0}
for i in range(130):
    ot = t0 + i * DAY_MS
    d = datetime.datetime.fromtimestamp(ot / 1000.0, tz=datetime.timezone.utc).strftime("%Y-%m-%d")
    for s, (r0, r1) in (("BTCUSDT", (0.008, 0.003)), ("ETHUSDT", (0.007, 0.003)), ("PAXGUSDT", (0.002, 0.001))):
        op = px_map[s]
        cl = op * (1.0 + (r0 if i % 2 == 0 else r1))
        b = OhlcvBar(ot, ot + DAY_MS, op, cl * 1.001, op * 0.999, cl, 1e8)
        bars[s].append(b)
        by_d[s][d] = b
        px_map[s] = cl

dates_eval = sorted(d for d in by_d["BTCUSDT"].keys() if d >= "2024-09-25")
open_ms = date_str_to_ms("2024-09-25") + 3600_000
close_ms = date_str_to_ms("2024-10-03") + 3600_000
five_perps = [
    BasePerpEvent(
        trade_id=f"P{k}",
        sleeve="E1_PURE" if k < 3 else "S4B_XSEC",
        symbol=f"ALT{k}USDT",
        side="LONG" if k < 2 else "SHORT",
        opened_at_ms=open_ms + k * 60_000,
        closed_at_ms=close_ms,
        sl_dist_pct=1.0,  # worst-case 10x cap -> 5.075% equity margin per slot (25.375% total!)
        leverage=10.0,
        port_r=0.2,
    )
    for k in range(5)
]

r30 = simulate_k13_spot_portfolio(
    strategy="K13_COMBO",
    dates_utc=dates_eval,
    daily_bars_by_sym=bars,
    daily_by_sym_date=by_d,
    base_trades=five_perps,
    pot_weight=0.30,
    initial_equity_usd=700.0,
    enforce_five_slot_reserve=True,
    boot_iters=100,
)
r80 = simulate_k13_spot_portfolio(
    strategy="K13_A",
    dates_utc=dates_eval,
    daily_bars_by_sym=bars,
    daily_by_sym_date=by_d,
    base_trades=five_perps,
    pot_weight=0.80,
    initial_equity_usd=700.0,
    enforce_five_slot_reserve=True,
    boot_iters=100,
)

print(json.dumps({
    "normal_30": {
        "accepted_base": r30["uta_margin"]["accepted_base"],
        "rej_base_margin": r30["uta_margin"]["rej_base_margin"],
        "spot_uta_caps": r30["uta_margin"]["spot_uta_caps"],
        "spot_uta_blocks": r30["uta_margin"]["spot_uta_blocks"],
        "spot_lot_drops": r30["uta_margin"]["spot_lot_drops"],
        "min_free_usdt_usd": r30["uta_margin"]["min_free_usdt_usd"],
        "min_free_after_5slot_reserve_usd": r30["uta_margin"]["min_free_after_5slot_reserve_usd"],
        "conservation_ok": r30["conservation"]["ok"],
        "buy_orders": r30["tax_and_ops"]["buy_orders"],
    },
    "stress_80": {
        "accepted_base": r80["uta_margin"]["accepted_base"],
        "rej_base_margin": r80["uta_margin"]["rej_base_margin"],
        "spot_uta_caps": r80["uta_margin"]["spot_uta_caps"],
        "min_free_usdt_usd": r80["uta_margin"]["min_free_usdt_usd"],
        "conservation_ok": r80["conservation"]["ok"],
    },
}))
`);

  assert.ok(res.normal_30.buy_orders >= 3, `Expected >= 3 spot buys in K13-COMBO, got ${res.normal_30.buy_orders}`);
  assert.equal(res.normal_30.accepted_base, 5, 'All 5 simultaneous worst-case Perp slots MUST be accepted at $700 with 30% K13-COMBO');
  assert.equal(res.normal_30.rej_base_margin, 0, 'Zero Perp margin rejections at 30% pot');
  assert.equal(res.normal_30.spot_uta_caps, 0, 'Zero Spot UTA caps at 30% pot');
  assert.equal(res.normal_30.spot_uta_blocks, 0, 'Zero Spot UTA blocks at 30% pot');
  assert.equal(res.normal_30.spot_lot_drops, 0, 'Zero $5 lot drops for K13-COMBO at $700 ($52.50 > $5)');
  assert.ok(res.normal_30.min_free_usdt_usd > 250, `Expected >$250 free USDT at $700, got ${res.normal_30.min_free_usdt_usd}`);
  assert.ok(res.normal_30.min_free_after_5slot_reserve_usd > 250, `5-slot reserve headroom must exceed $250, got ${res.normal_30.min_free_after_5slot_reserve_usd}`);
  assert.equal(res.normal_30.conservation_ok, true);

  assert.ok(res.stress_80.spot_uta_caps >= 1, '80% Spot pot MUST be capped by 5-slot UTA reserve guard');
  assert.equal(res.stress_80.accepted_base, 5, 'Because Spot was capped by 5-slot reserve, all 5 worst-case Perps MUST still pass');
  assert.equal(res.stress_80.rej_base_margin, 0, 'Zero Perp rejections even under 80% Spot target thanks to 5-slot reserve guard');
  assert.ok(res.stress_80.min_free_usdt_usd >= 0, 'Free USDT must stay non-negative');
  assert.equal(res.stress_80.conservation_ok, true);
});

test('K13-COMBO Exact 50/50 Sub-Book Separation, Equity Conservation (<1e-6), and SAFE-04 Separation', () => {
  const res = runPyJson<{
    k13a_sl_exits: number;
    k13f_rebalance_exits: number;
    k13f_held_days: number;
    k13a_held_days: number;
    k13f_btc_still_held_after_sl: boolean;
    max_joint_drift: number;
    max_so_drift: number;
    safe04_perp_24h_rej: number;
    accepted_base: number;
    ks_triggered: boolean;
  }>(`
import json, datetime
from wave1_signals import OhlcvBar, DAY_MS
from wave2_signals import BasePerpEvent
from wave3_gate0_lib import date_str_to_ms
from k13_k15_lockbox_lib import simulate_k13_spot_portfolio

t0 = date_str_to_ms("2024-06-01")
bars = {s: [] for s in ("BTCUSDT", "ETHUSDT", "PAXGUSDT")}
by_d = {s: {} for s in ("BTCUSDT", "ETHUSDT", "PAXGUSDT")}
px_btc, px_eth, px_paxg = 50000.0, 2500.0, 2300.0

for i in range(135):
    ot = t0 + i * DAY_MS
    d = datetime.datetime.fromtimestamp(ot / 1000.0, tz=datetime.timezone.utc).strftime("%Y-%m-%d")
    if i < 118:
        op_b = px_btc
        cl_b = op_b * (1.008 if i % 2 == 0 else 1.004)
        hi_b, lo_b = cl_b * 1.001, op_b * 0.999
    elif i == 118:
        # Sharp intrabar flash-wick -12% on BTC (triggers K13-A 2.5*ATR20 SL, closes back up -1%!)
        # K13-F MUST stay untouched in BTCUSDT!
        op_b, cl_b = px_btc, px_btc * 0.99
        hi_b, lo_b = op_b * 1.001, op_b * 0.88
    else:
        op_b, cl_b = px_btc, px_btc * 0.996
        hi_b, lo_b = op_b * 1.001, cl_b * 0.999

    op_e = px_eth
    cl_e = op_e * ((1.007 if i % 2 == 0 else 1.003) if i < 118 else 0.998)
    op_g = px_paxg
    cl_g = op_g * ((1.002 if i % 2 == 0 else 1.001) if i < 118 else 1.006)

    for s, (op, hi, lo, cl) in (
        ("BTCUSDT", (op_b, hi_b, lo_b, cl_b)),
        ("ETHUSDT", (op_e, max(op_e, cl_e) * 1.001, min(op_e, cl_e) * 0.999, cl_e)),
        ("PAXGUSDT", (op_g, max(op_g, cl_g) * 1.001, min(op_g, cl_g) * 0.999, cl_g)),
    ):
        b = OhlcvBar(ot, ot + DAY_MS, op, hi, lo, cl, 1e8)
        bars[s].append(b)
        by_d[s][d] = b
    px_btc, px_eth, px_paxg = cl_b, cl_e, cl_g

dates_eval = sorted(d for d in by_d["BTCUSDT"].keys() if d >= "2024-09-20")
wick_date = sorted(by_d["BTCUSDT"].keys())[118]
next_ms = date_str_to_ms(wick_date) + DAY_MS + 3600_000
perp_after = [
    BasePerpEvent(
        trade_id="P_AFTER",
        sleeve="E1_PURE",
        symbol="SOLUSDT",
        side="LONG",
        opened_at_ms=next_ms,
        closed_at_ms=next_ms + 2 * DAY_MS,
        sl_dist_pct=2.5,
        leverage=10.0,
        port_r=1.0,
    )
]

r = simulate_k13_spot_portfolio(
    strategy="K13_COMBO",
    dates_utc=dates_eval,
    daily_bars_by_sym=bars,
    daily_by_sym_date=by_d,
    base_trades=perp_after,
    pot_weight=0.30,
    initial_equity_usd=700.0,
    enforce_five_slot_reserve=True,
    boot_iters=100,
)

sub = r["asset_attribution"]["by_sub_sleeve"]
k13f_btc_eps = [ep for ep in r["episodes"] if ep["sub_sleeve"] == "K13_F" and ep["symbol"] == "BTCUSDT"]
print(json.dumps({
    "k13a_sl_exits": r["standalone_spot"]["sl_exits"],
    "k13f_rebalance_exits": r["standalone_spot"]["rebalance_exits"],
    "k13f_held_days": sub["K13_F"]["days_held"],
    "k13a_held_days": sub["K13_A"]["days_held"],
    "k13f_btc_still_held_after_sl": any(ep["exit_date"] > wick_date for ep in k13f_btc_eps),
    "max_joint_drift": r["conservation"]["max_joint_drift_usd"],
    "max_so_drift": r["conservation"]["max_standalone_drift_usd"],
    "safe04_perp_24h_rej": r["uta_margin"]["rej_base_safe04_24h"],
    "accepted_base": r["uta_margin"]["accepted_base"],
    "ks_triggered": r["coupled"]["kill_switch_triggered"],
}))
`);

  assert.ok(res.k13a_sl_exits >= 1, `K13-A MUST trigger catastrophe SL on flash-wick (got ${res.k13a_sl_exits})`);
  assert.equal(res.k13f_btc_still_held_after_sl, true, 'K13-F BTC position MUST remain open strictly independently after K13-A BTC catastrophe SL');
  assert.ok(res.k13f_held_days > 10, `K13-F sub-book MUST stay held independently (got ${res.k13f_held_days})`);
  assert.ok(res.max_joint_drift < 1e-6, `Joint equity conservation drift must be < 1e-6 (got ${res.max_joint_drift})`);
  assert.ok(res.max_so_drift < 1e-6, `Standalone equity conservation drift must be < 1e-6 (got ${res.max_so_drift})`);
  assert.equal(res.safe04_perp_24h_rej, 0, 'Spot intrabar loss MUST NOT trigger Perp-only -4.0R 24h SAFE-04 cap');
  assert.equal(res.accepted_base, 1, 'Perp trade after Spot flash-wick must still be accepted');
  assert.equal(res.ks_triggered, false);
});

test('K13-K15 Lockbox Governance Invariant: trial_register.json is booked cleanly at K = 15 with K=13, K=14, K=15 unlocked and honest DSR(K=15)', async () => {
  const fs = await import('node:fs');
  const regPath = path.resolve(process.cwd(), 'docs/research/trial_register.json');
  const reg = JSON.parse(fs.readFileSync(regPath, 'utf8')) as {
    K: number;
    trials: Array<{
      trial_id: string;
      k_index?: number | null;
      holdout_unlocked?: boolean;
      spec_sha256?: string;
      dsr?: number | null;
      metrics?: Record<string, unknown>;
    }>;
  };
  assert.equal(reg.K, 15, `Expected trial_register K === 15 after Lockbox Unseal (got ${reg.K})`);
  const numericKs = reg.trials
    .map((t) => t.k_index)
    .filter((k): k is number => typeof k === 'number');
  assert.equal(Math.max(...numericKs), 15, 'max(k_index) must match header K === 15');

  const expectedIds: Record<number, string> = {
    13: 'K13_LOCKBOX_K13F_BTC_GOLD_DUAL_MOMENTUM_VOLCAP',
    14: 'K14_LOCKBOX_K13A_MAJORS_1D_DONCHIAN_TREND',
    15: 'K15_LOCKBOX_K13COMBO_50_50_DUAL_SPOT',
  };
  for (const [kStr, expectedId] of Object.entries(expectedIds)) {
    const k = Number(kStr);
    const entry = reg.trials.find((t) => t.k_index === k);
    assert.ok(entry, `Missing trial entry for K=${k}`);
    assert.equal(entry.trial_id, expectedId);
    assert.equal(entry.holdout_unlocked, true, `K=${k} must mark holdout_unlocked=true`);
    assert.ok(typeof entry.spec_sha256 === 'string' && entry.spec_sha256.length === 64, `K=${k} must have valid SHA-256`);
    assert.ok(typeof entry.dsr === 'number' && entry.dsr > 0 && entry.dsr < 1, `K=${k} must record honest DSR(K=15)`);
  }
});

