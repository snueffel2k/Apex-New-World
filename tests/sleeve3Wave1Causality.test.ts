import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

test('H-S3-1 (K=8) Zero-Lookahead & Causal Gating: future bar/funding/delisting mutations leave signal bit-for-bit identical', () => {
  const res = runPyJson<{
    base: unknown[];
    mutated: unknown[];
    blocked_bear: unknown[];
    blocked_maj10: unknown[];
    blocked_funding: unknown[];
    blocked_m15: unknown[];
    blocked_delisted_now: unknown[];
  }>(`
from dataclasses import asdict
from wave1_signals import (
    FOUR_H_MS, OhlcvBar, FundingSeries, evaluate_hs3_1_at_close
)

t0 = 1_735_689_600_000  # 2025-01-01T00:00:00Z
n_hist = 100
t_sig = t0 + n_hist * FOUR_H_MS

def make_bars(base_px, drift_per_bar, compress_last=False, breakout_at_sig=False, mutate_future=False):
    bars = []
    px = base_px
    for i in range(n_hist + 10):
        open_t = t0 + i * FOUR_H_MS
        close_t = open_t + FOUR_H_MS
        if mutate_future and i >= n_hist:
            bars.append(OhlcvBar(open_t, close_t, px * 50, px * 100, px * 0.01, px * 80, 1e9))
            continue
        rng = px * (0.004 if (compress_last and n_hist - 8 <= i < n_hist - 1) else 0.03)
        op = px
        cl = px * (1.0 + drift_per_bar)
        hi = max(op, cl) + rng
        lo = min(op, cl) - rng
        if breakout_at_sig and i == n_hist - 1:
            prev_max = max(b.high for b in bars[-18:])
            cl = prev_max * 1.02
            hi = cl * 1.01
            lo = min(op, cl) * 0.995
        bars.append(OhlcvBar(open_t, close_t, op, hi, lo, cl, 1e6))
        px = cl
    return bars

syms = ["BTCUSDT"] + [f"ALT{k}USDT" for k in range(1, 12)]

def build_universe(mutate_future=False):
    bars_map = {"BTCUSDT": make_bars(50000.0, 0.0005, mutate_future=mutate_future)}
    fund_map = {}
    for k in range(1, 12):
        sym = f"ALT{k}USDT"
        is_leader = (k == 1)
        bars_map[sym] = make_bars(
            100.0,
            0.0035 if is_leader else 0.0006,
            compress_last=is_leader,
            breakout_at_sig=is_leader,
            mutate_future=mutate_future,
        )
        fts = [t_sig - 8 * 3600_000, t_sig]
        frates = [0.0002, 0.0003]  # +3 bps <= +5 bps
        fivs = [480, 480]
        if mutate_future:
            fts.append(t_sig + 3600_000)
            frates.append(0.05)  # +500 bps future spike!
            fivs.append(60)      # future M-15 fast funding!
        fund_map[sym] = FundingSeries(tuple(fts), tuple(frates), tuple(fivs))
    return bars_map, fund_map

b_base, f_base = build_universe(mutate_future=False)
b_mut, f_mut = build_universe(mutate_future=True)
reg_bull = {"all40_bull_share": 0.65, "maj10_bull_share": 0.60}

# Future delisting (> t_sig) must NOT leak backward into t_sig
delist_future = {"ALT1USDT": t_sig + FOUR_H_MS}
sig_base = [asdict(s) for s in evaluate_hs3_1_at_close(t_sig, syms, b_base, reg_bull, f_base, {})]
sig_mut = [asdict(s) for s in evaluate_hs3_1_at_close(t_sig, syms, b_mut, reg_bull, f_mut, delist_future)]

# Gate checks
sig_bear = [asdict(s) for s in evaluate_hs3_1_at_close(t_sig, syms, b_base, {"all40_bull_share": 0.55, "maj10_bull_share": 0.70}, f_base, {})]
sig_maj10 = [asdict(s) for s in evaluate_hs3_1_at_close(t_sig, syms, b_base, {"all40_bull_share": 0.70, "maj10_bull_share": 0.50}, f_base, {})]

f_hot = dict(f_base)
f_hot["ALT1USDT"] = FundingSeries((t_sig,), (0.00051,), (480,))  # +5.1 bps > +5.0 bps
sig_hot = [asdict(s) for s in evaluate_hs3_1_at_close(t_sig, syms, b_base, reg_bull, f_hot, {})]

f_m15 = dict(f_base)
f_m15["ALT1USDT"] = FundingSeries((t_sig,), (0.0001,), (120,))  # <= 120m M-15 veto
sig_m15 = [asdict(s) for s in evaluate_hs3_1_at_close(t_sig, syms, b_base, reg_bull, f_m15, {})]

sig_delist_now = [asdict(s) for s in evaluate_hs3_1_at_close(t_sig, syms, b_base, reg_bull, f_base, {"ALT1USDT": t_sig})]

print(json.dumps({
    "base": sig_base,
    "mutated": sig_mut,
    "blocked_bear": sig_bear,
    "blocked_maj10": sig_maj10,
    "blocked_funding": sig_hot,
    "blocked_m15": sig_m15,
    "blocked_delisted_now": sig_delist_now,
}))
`);

  assert.equal(res.base.length, 1, 'Expected exactly 1 valid H-S3-1 leader signal');
  assert.deepEqual(res.mutated, res.base, 'Future bar/funding/delisting mutations MUST NOT alter causal signal');
  assert.equal(res.blocked_bear.length, 0, 'all40BullShare <= 0.55 must block H-S3-1');
  assert.equal(res.blocked_maj10.length, 0, 'maj10BullShare <= 0.50 must block H-S3-1');
  assert.equal(res.blocked_funding.length, 0, 'Overheated funding > +5 bps must block H-S3-1');
  assert.equal(res.blocked_m15.length, 0, 'M-15 funding interval <= 120m must block H-S3-1');
  assert.equal(res.blocked_delisted_now.length, 0, 'Contract delisted at/before t_sig must block H-S3-1');
});

test('H-S3-2 (K=9) Zero-Lookahead & Anti-Delisting-Knife Gates: future OI/Basis/Ratio mutations leave signal identical', () => {
  const res = runPyJson<{
    base: unknown[];
    mutated: unknown[];
    blocked_bear: unknown[];
    blocked_knife_30d: unknown[];
    blocked_red_bar: unknown[];
    blocked_crowded_dip: unknown[];
    allowed_capitulating_ratio: unknown[];
  }>(`
from dataclasses import asdict
from wave1_signals import (
    FOUR_H_MS, OhlcvBar, Micro4hBar, FundingSeries, evaluate_hs3_2_at_close
)

t0 = 1_735_689_600_000
n_hist = 190
t_sig = t0 + n_hist * FOUR_H_MS

def make_series(ret30d_factor=0.95, green_bar=True, acct_now=0.60, acct_prev=0.62, mutate_future=False):
    bars = []
    micro = []
    for i in range(n_hist + 10):
        open_t = t0 + i * FOUR_H_MS
        close_t = open_t + FOUR_H_MS
        if mutate_future and i >= n_hist:
            bars.append(OhlcvBar(open_t, close_t, 1.0, 9999.0, 0.01, 5000.0, 1e9))
            micro.append(Micro4hBar(open_t, close_t, 9999999.0, 500.0, 0.99))
            continue
        px = 100.0 if i < 10 else 100.0 * ret30d_factor
        op = px * (0.99 if (i == n_hist - 1 and green_bar) else 1.01)
        cl = px
        hi = max(op, cl) * 1.015
        lo = min(op, cl) * 0.985
        bars.append(OhlcvBar(open_t, close_t, op, hi, lo, cl, 1e6))

        oi = 1000.0
        prem = 1.0
        ar = 0.62
        if i == n_hist - 7:
            oi = 1000.0
            ar = acct_prev
        if i == n_hist - 1:
            oi = 880.0   # -12% 24h OI washout <= -8%
            prem = -8.5  # -8.5 bps <= -5 bps
            ar = acct_now
        micro.append(Micro4hBar(open_t, close_t, oi, prem, ar))
    return {"SOLUSDT": bars}, {"SOLUSDT": micro}, {"SOLUSDT": FundingSeries((t_sig,), (-0.0001,), (480,))}

b0, m0, f0 = make_series(mutate_future=False)
b1, m1, f1 = make_series(mutate_future=True)
reg_ok = {"all40_bull_share": 0.50}

s_base = [asdict(s) for s in evaluate_hs3_2_at_close(t_sig, ["SOLUSDT"], b0, m0, reg_ok, f0, {})]
s_mut = [asdict(s) for s in evaluate_hs3_2_at_close(t_sig, ["SOLUSDT"], b1, m1, reg_ok, f1, {"SOLUSDT": t_sig + FOUR_H_MS})]
s_bear = [asdict(s) for s in evaluate_hs3_2_at_close(t_sig, ["SOLUSDT"], b0, m0, {"all40_bull_share": 0.40}, f0, {})]

bk, mk, fk = make_series(ret30d_factor=0.70)  # -30% 30d drop (falling knife)
s_knife = [asdict(s) for s in evaluate_hs3_2_at_close(t_sig, ["SOLUSDT"], bk, mk, reg_ok, fk, {})]

br, mr, fr = make_series(green_bar=False)
s_red = [asdict(s) for s in evaluate_hs3_2_at_close(t_sig, ["SOLUSDT"], br, mr, reg_ok, fr, {})]

bc, mc, fc = make_series(acct_now=0.74, acct_prev=0.68)  # crowded & rising dip-buying
s_crowd = [asdict(s) for s in evaluate_hs3_2_at_close(t_sig, ["SOLUSDT"], bc, mc, reg_ok, fc, {})]

bcap, mcap, fcap = make_series(acct_now=0.70, acct_prev=0.75)  # >0.65 but 24h delta <= 0 (capitulating)
s_cap = [asdict(s) for s in evaluate_hs3_2_at_close(t_sig, ["SOLUSDT"], bcap, mcap, reg_ok, fcap, {})]

print(json.dumps({
    "base": s_base,
    "mutated": s_mut,
    "blocked_bear": s_bear,
    "blocked_knife_30d": s_knife,
    "blocked_red_bar": s_red,
    "blocked_crowded_dip": s_crowd,
    "allowed_capitulating_ratio": s_cap,
}))
`);

  assert.equal(res.base.length, 1, 'Expected 1 valid H-S3-2 leverage washout signal');
  assert.deepEqual(res.mutated, res.base, 'Future bar/OI/basis/ratio mutations MUST NOT alter causal signal');
  assert.equal(res.blocked_bear.length, 0, 'all40BullShare <= 0.40 must block H-S3-2');
  assert.equal(res.blocked_knife_30d.length, 0, '30d return <= -25% anti-delisting-knife floor must block H-S3-2');
  assert.equal(res.blocked_red_bar.length, 0, 'Red 4h candle (close <= open) must block H-S3-2');
  assert.equal(res.blocked_crowded_dip.length, 0, 'Crowded & rising retail buy_ratio must block H-S3-2');
  assert.equal(res.allowed_capitulating_ratio.length, 1, 'Falling retail buy_ratio (24h delta <= 0) must pass anti-crowding');
});

test('H-S3-3 (K=10) Zero-Lookahead & 15m Adverse-First / Q2bp / $700 Lot-Step / Delisting Execution Invariants', () => {
  const res = runPyJson<{
    h3_base: unknown[];
    h3_mut: unknown[];
    h3_non00: unknown[];
    q2bp_no_fill: string;
    q2bp_adverse_stopout: { status: string; exit_reason: string; leverage: number };
    btc_700_drop: { status: string; reason: string };
    pair_delist: { status: string; exit_reason: string };
  }>(`
from dataclasses import asdict
from wave1_signals import (
    DAY_MS, FOUR_H_MS, FIFTEEN_M_MS, EIGHT_H_MS,
    OhlcvBar, FundingSeries, InstrumentSpec, SignalCandidate,
    evaluate_hs3_3_at_close, simulate_single_leg_trade, simulate_pair_trade
)

t_sig = 1_735_689_600_000  # 2025-01-01T00:00:00Z (exact 00:00 UTC)
syms = [f"COIN{k}USDT" for k in range(12)]
bars_map = {s: [OhlcvBar(t_sig - FOUR_H_MS, t_sig, 10.0, 10.5, 9.5, 10.0, 1e6)] for s in syms}

def make_fund(mutate_future=False):
    fm = {}
    for k, s in enumerate(syms):
        rate = 0.0004 if k == 0 else (-0.0002 if k == 11 else 0.0001)  # spread = +6.0 bps/8h >= 3.5
        ts = [t_sig - j * EIGHT_H_MS for j in range(8, -1, -1)]
        rs = [rate] * 9
        ivs = [480] * 9
        if mutate_future:
            ts.append(t_sig + EIGHT_H_MS)
            rs.append(-0.05 if k == 0 else 0.05)  # flip funding completely in future
            ivs.append(60)
        fm[s] = FundingSeries(tuple(ts), tuple(rs), tuple(ivs))
    return fm

h3_base = [asdict(s) for s in evaluate_hs3_3_at_close(t_sig, syms, bars_map, make_fund(False), {})]
h3_mut = [asdict(s) for s in evaluate_hs3_3_at_close(t_sig, syms, bars_map, make_fund(True), {"COIN0USDT": t_sig + DAY_MS})]
h3_non00 = [asdict(s) for s in evaluate_hs3_3_at_close(t_sig + FOUR_H_MS, syms, bars_map, make_fund(False), {})]

# Q2bp no-fill check: touching exact limit (0bp cross) MUST NOT fill POST_ONLY
sig1 = SignalCandidate("H_S3_1_BULL_RS_COMP", "SOLUSDT", "LONG", t_sig, 100.0, 4.0, 96.0, 0.1)
spec_sol = InstrumentSpec("SOLUSDT", 0.1, 0.1, 0.01, 5.0, 10.0, 0)
bars_no_cross = [OhlcvBar(t_sig + i * FIFTEEN_M_MS, t_sig + (i + 1) * FIFTEEN_M_MS, 101.0, 105.0, 100.0, 102.0) for i in range(6)]
r_nofill = simulate_single_leg_trade(sig1, bars_no_cross, spec_sol, None, entry_mode="POST_ONLY", equity_usd=2000.0)

# Adverse-first on fill bar: touches limit-2bp AND sl_price AND +20% high in same 15m candle -> MUST stop out!
bars_adverse = [OhlcvBar(t_sig, t_sig + FIFTEEN_M_MS, 100.5, 120.0, 95.0, 118.0)]
r_adv = simulate_single_leg_trade(sig1, bars_adverse, spec_sol, None, entry_mode="POST_ONLY", equity_usd=2000.0)

# $700 BTCUSDT lot-step check: 0.5% risk = $3.50, 5% SL -> $70 notional < 0.001 BTC ($95) -> LOT_DROP
sig_btc = SignalCandidate("H_S3_1_BULL_RS_COMP", "BTCUSDT", "LONG", t_sig, 95000.0, 5.0, 90250.0, 0.1)
spec_btc = InstrumentSpec("BTCUSDT", 0.001, 0.001, 0.1, 5.0, 10.0, 0)
bars_btc = [OhlcvBar(t_sig, t_sig + FIFTEEN_M_MS, 95000.0, 96000.0, 94000.0, 95500.0)]
r_btc_drop = simulate_single_leg_trade(sig_btc, bars_btc, spec_btc, None, entry_mode="IOC_LIMIT", equity_usd=700.0)

# Atomic pair delisting check: short leg delists after 2 bars -> closes entire pair with CONTRACT_DELISTED
sig_p = SignalCandidate("H_S3_3_XSEC_CARRY", "COIN0USDT", "PAIR_SHORT_LONG", t_sig, 10.0, 10.0, 11.5, 6.0, {}, "COIN11USDT", 20.0)
sp_s = InstrumentSpec("COIN0USDT", 0.1, 0.1, 0.001, 5.0, 10.0, delivery_time_ms=t_sig + 2 * FIFTEEN_M_MS)
sp_l = InstrumentSpec("COIN11USDT", 0.1, 0.1, 0.001, 5.0, 10.0, delivery_time_ms=0)
sb = [OhlcvBar(t_sig + i * FIFTEEN_M_MS, t_sig + (i + 1) * FIFTEEN_M_MS, 10.0, 10.1, 9.9, 10.0) for i in range(6)]
lb = [OhlcvBar(t_sig + i * FIFTEEN_M_MS, t_sig + (i + 1) * FIFTEEN_M_MS, 20.0, 20.1, 19.9, 20.0) for i in range(6)]
r_pdel = simulate_pair_trade(sig_p, sb, lb, sp_s, sp_l, None, None, entry_mode="IOC_LIMIT", equity_usd=2000.0)

print(json.dumps({
    "h3_base": h3_base,
    "h3_mut": h3_mut,
    "h3_non00": h3_non00,
    "q2bp_no_fill": r_nofill["status"],
    "q2bp_adverse_stopout": {
        "status": r_adv["status"],
        "exit_reason": r_adv["exit_reason"],
        "leverage": r_adv["leverage"],
    },
    "btc_700_drop": {"status": r_btc_drop["status"], "reason": r_btc_drop["reason"]},
    "pair_delist": {"status": r_pdel["status"], "exit_reason": r_pdel["exit_reason"]},
}))
`);

  assert.equal(res.h3_base.length, 1);
  assert.deepEqual(res.h3_mut, res.h3_base, 'Future funding mutations MUST NOT alter H-S3-3 signal');
  assert.equal(res.h3_non00.length, 0, 'H-S3-3 must fire strictly at 00:00 UTC');
  assert.equal(res.q2bp_no_fill, 'EXPIRED', '0bp touch without 2bp queue cross must not fill POST_ONLY');
  assert.equal(res.q2bp_adverse_stopout.status, 'FILLED');
  assert.equal(res.q2bp_adverse_stopout.exit_reason, 'STOP_LOSS', 'Adverse-first SL must win on fill bar');
  assert.ok(res.q2bp_adverse_stopout.leverage <= 10, 'M-20 zero-liq leverage cap respected');
  assert.equal(res.btc_700_drop.status, 'LOT_DROP', '$700 BTCUSDT 5% SL must fail min_qty');
  assert.equal(res.pair_delist.exit_reason, 'CONTRACT_DELISTED', 'Mid-hold delisting on one leg must close whole pair');
});

test('H-S3-3 Atomic 2-Slot SUBORDINATE_5 Regression: blocks whole pair when base already holds 3 same-direction positions at entry time', () => {
  const res = runPyJson<{ accepted: number; rej_same_dir: number; rej_inv03: number }>(`
import csv, os, tempfile
from run_wave1_discovery import filter_pair_trades_atomic_subordinate

t0 = 1_735_689_600_000
with tempfile.TemporaryDirectory() as tmp:
    base_csv = os.path.join(tmp, "base.csv")
    with open(base_csv, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["trade_id", "sleeve", "symbol", "side", "opened_at_ms", "closed_at_ms", "portfolio_r"])
        # 3 SHORT base positions open across [t0 - 1h, t0 + 10h)
        w.writerow(["b1", "S4B_XSEC", "AAAUSDT", "SHORT", t0 - 3600_000, t0 + 36000_000, "1.0"])
        w.writerow(["b2", "S4B_XSEC", "BBBUSDT", "SHORT", t0 - 3600_000, t0 + 36000_000, "1.0"])
        w.writerow(["b3", "E1_PURE",  "CCCUSDT", "SHORT", t0 - 3600_000, t0 + 36000_000, "1.0"])
    pair_trades = [
        # Opens at t0: SHORT leg would push SHORT count to 4 > max_same_dir=3 -> entire pair MUST be rejected atomically!
        {"symbol": "DDDUSDT", "pair_long_symbol": "EEEUSDT", "opened_at_ms": t0, "closed_at_ms": t0 + 7200_000},
        # Opens at t0 + 1h on AAAUSDT (INV_03 collision on one leg) -> entire pair MUST be rejected!
        {"symbol": "AAAUSDT", "pair_long_symbol": "FFFUSDT", "opened_at_ms": t0 + 3600_000, "closed_at_ms": t0 + 7200_000},
        # Clean pair opening after base closes -> MUST be accepted!
        {"symbol": "DDDUSDT", "pair_long_symbol": "EEEUSDT", "opened_at_ms": t0 + 40000_000, "closed_at_ms": t0 + 80000_000},
    ]
    acc, meta = filter_pair_trades_atomic_subordinate(pair_trades, base_csv, max_open_slots=5, max_same_dir=3)
    print(json.dumps({
        "accepted": len(acc),
        "rej_same_dir": meta["atomic_rej_same_dir"],
        "rej_inv03": meta["atomic_rej_inv03"],
    }))
`);
  assert.equal(res.accepted, 1, 'Only the non-colliding pair after base exits should be accepted');
  assert.equal(res.rej_same_dir, 1, 'Entry-time max_same_dir overflow must reject whole pair atomically');
  assert.equal(res.rej_inv03, 1, 'Single-leg INV_03 overlap must reject whole pair atomically');
});
