import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  DAY_MS,
  evaluateK13fSignal,
  HOUR_MS,
  K13F_FROZEN_SPEC,
  selectK13fTargetFromMetrics,
  type DailySpotCandle,
} from '../../src/sidecars/k13f/index.ts';

const ROOT_DIR = process.cwd();
const ATLAS_CSV_PATH = path.join(ROOT_DIR, 'docs/research/atlas/atlas_daily_streams.csv');

function parseAtlasCsv(csvText: string): Array<Record<string, string>> {
  const lines = csvText.trim().split(/\r?\n/);
  const headers = lines[0].split(',');
  const rows: Array<Record<string, string>> = [];
  for (let i = 1; i < lines.length; i++) {
    const vals = lines[i].split(',');
    const row: Record<string, string> = {};
    for (let j = 0; j < headers.length; j++) {
      row[headers[j]] = vals[j];
    }
    rows.push(row);
  }
  return rows;
}

function buildSyntheticCandlesFromStart(params: {
  startDateIso: string;
  closes: readonly number[];
}): DailySpotCandle[] {
  const startMs = Date.parse(`${params.startDateIso}T00:00:00.000Z`);
  return params.closes.map((close, idx) => {
    const openTimeMs = startMs + idx * DAY_MS;
    const prevClose = idx > 0 ? params.closes[idx - 1] : close;
    return {
      openTimeMs,
      closeTimeMs: openTimeMs + DAY_MS,
      open: prevClose,
      high: Math.max(prevClose, close) * 1.01,
      low: Math.min(prevClose, close) * 0.99,
      close,
      volume: 1000,
    };
  });
}

test('K13-F Atlas 6Y Parity: 0 deviations on asset choice & target weight across ALL 308 Wednesdays', () => {
  assert.ok(fs.existsSync(ATLAS_CSV_PATH), 'docs/research/atlas/atlas_daily_streams.csv must exist');
  const rows = parseAtlasCsv(fs.readFileSync(ATLAS_CSV_PATH, 'utf8'));

  const era0Rows = rows.filter((r) => r.era === 'ERA0_MED180');
  const m48Rows = rows.filter((r) => r.era === 'ERA1' || r.era === 'ERA2');
  assert.equal(era0Rows.length, 699);
  assert.equal(m48Rows.length, 1462);

  let totalWednesdaysChecked = 0;
  let totalAssetMismatches = 0;
  let totalTargetWeightMismatches = 0;
  let maxReconstructedMomErr = 0;
  let maxReconstructedRvErr = 0;
  let postWarmupWednesdaysChecked = 0;

  for (const block of [era0Rows, m48Rows]) {
    // Reconstruct causal daily closes from block daily returns:
    // close[0] = 1.0 represents Close_{day(-1)}, close[i+1] = close[i] * (1 + ret[i]) is Close_{day(i)}.
    // At 00:00 UTC of day(i), the strictly closed candles available are day(-1)..day(i-1) => close[0..i].
    const day0Ms = Date.parse(`${block[0].date}T00:00:00.000Z`);
    const btcCandles: DailySpotCandle[] = [];
    const goldCandles: DailySpotCandle[] = [];

    let btcPx = 10_000;
    let goldPx = 2_000;
    btcCandles.push({
      openTimeMs: day0Ms - DAY_MS,
      closeTimeMs: day0Ms,
      open: btcPx,
      high: btcPx,
      low: btcPx,
      close: btcPx,
      volume: 1,
    });
    goldCandles.push({
      openTimeMs: day0Ms - DAY_MS,
      closeTimeMs: day0Ms,
      open: goldPx,
      high: goldPx,
      low: goldPx,
      close: goldPx,
      volume: 1,
    });

    for (let i = 0; i < block.length; i++) {
      const r = block[i];
      const dayStartMs = Date.parse(`${r.date}T00:00:00.000Z`);
      const isReb = Number(r.k13f_is_rebalance_day) === 1;

      if (isReb) {
        totalWednesdaysChecked += 1;

        const csvBtcMom = Number(r.k13f_btc_mom);
        const csvGoldMom = Number(r.k13f_gold_mom);
        const csvBtcRv = Number(r.k13f_btc_rv12w);
        const csvGoldRv = Number(r.k13f_gold_rv12w);
        const csvWBtc = Number(r.k13f_weight_btc);
        const csvWGold = Number(r.k13f_weight_gold);
        const csvTurnover = Number(r.k13f_turnover_pct);

        // 1. Exact asset & target weight verification from canonical CSV causal inputs
        const sel = selectK13fTargetFromMetrics({
          btcSymbol: 'BTCUSDT',
          goldSymbol: 'XAUTUSDT',
          btcMom: csvBtcMom,
          goldMom: csvGoldMom,
          btcRv12wAnn: csvBtcRv,
          goldRv12wAnn: csvGoldRv,
        });

        const refAsset = csvWBtc > 0 ? 'BTC' : csvWGold > 0 ? 'GOLD' : 'CASH';
        if (sel.targetAsset !== refAsset) {
          totalAssetMismatches += 1;
        }

        // Canonical formula target weight vs post-rebalance weight in CSV:
        // - When turnover > 0: executed weight differs only by 12bp C1 fee + lot rounding (< 0.0006)
        // - When turnover === 0: $5 dust filter skipped micro-delta (at $2000 eq => <= 0.0025)
        const refWeight = csvWBtc + csvWGold;
        const expectedTol = csvTurnover > 0 ? 0.0006 : 0.0026;
        if (Math.abs(sel.targetWeight - refWeight) > expectedTol) {
          totalTargetWeightMismatches += 1;
        }

        // 2. End-to-end candle engine check once >= 100 closed candles exist within the era block
        if (btcCandles.length >= K13F_FROZEN_SPEC.minClosedDailyCandles) {
          postWarmupWednesdaysChecked += 1;
          const decisionTsMs = dayStartMs + 2 * 60_000; // Wednesday 00:02 UTC
          const sig = evaluateK13fSignal({
            btcSymbol: 'BTCUSDT',
            goldSymbol: 'XAUTUSDT',
            btcCandles,
            goldCandles,
            nowMs: decisionTsMs,
            rebalanceDate: r.date,
          });
          assert.equal(sig.ok, true, `Signal must succeed on ${r.date}`);
          if (sig.ok) {
            maxReconstructedMomErr = Math.max(
              maxReconstructedMomErr,
              Math.abs(sig.btc.momentum - csvBtcMom),
              Math.abs(sig.gold.momentum - csvGoldMom)
            );
            maxReconstructedRvErr = Math.max(
              maxReconstructedRvErr,
              Math.abs(sig.btc.rv12wAnn - csvBtcRv),
              Math.abs(sig.gold.rv12wAnn - csvGoldRv)
            );
            assert.equal(
              sig.targetAsset,
              refAsset,
              `End-to-end reconstructed signal asset mismatch on ${r.date}`
            );
            // Exact formula parity against CSV mom/rv selection (< 1e-5 given 6-dp CSV return quantization)
            assert.ok(
              Math.abs(sig.targetWeight - sel.targetWeight) < 1e-5,
              `Target weight drift on ${r.date}: got ${sig.targetWeight} vs ${sel.targetWeight}`
            );
          }
        }
      }

      // Advance candles after 00:00 UTC decision (strictly causal!)
      const nextBtc = btcPx * (1 + Number(r.k13f_btc_ret));
      const nextGold = goldPx * (1 + Number(r.k13f_gold_ret));
      btcCandles.push({
        openTimeMs: dayStartMs,
        closeTimeMs: dayStartMs + DAY_MS,
        open: btcPx,
        high: Math.max(btcPx, nextBtc),
        low: Math.min(btcPx, nextBtc),
        close: nextBtc,
        volume: 1,
      });
      goldCandles.push({
        openTimeMs: dayStartMs,
        closeTimeMs: dayStartMs + DAY_MS,
        open: goldPx,
        high: Math.max(goldPx, nextGold),
        low: Math.min(goldPx, nextGold),
        close: nextGold,
        volume: 1,
      });
      btcPx = nextBtc;
      goldPx = nextGold;
    }
  }

  assert.equal(totalWednesdaysChecked, 308, 'Must verify all 308 Wednesdays across 6 years');
  assert.equal(totalAssetMismatches, 0, 'Must have 0 asset choice mismatches across all 308 Wednesdays');
  assert.equal(
    totalTargetWeightMismatches,
    0,
    'Must have 0 target weight mismatches across all 308 Wednesdays'
  );
  assert.ok(postWarmupWednesdaysChecked >= 270);
  // Reconstructed from 6-dp rounded CSV returns: cumulative rounding is < 1e-5
  assert.ok(
    maxReconstructedMomErr < 1.5e-5,
    `Reconstructed mom error too large: ${maxReconstructedMomErr}`
  );
  assert.ok(
    maxReconstructedRvErr < 5e-6,
    `Reconstructed rv12w error too large: ${maxReconstructedRvErr}`
  );
});

test('K13-F Exact Python Unseal Runner Parity (< 1e-12) against k13_k15_lockbox_lib.py', () => {
  // Deterministic multi-regime 260-day synthetic closes testing:
  // BTC bull (vol-cap bound), GOLD bull (vol-cap uncapped), Dual-negative CASH, and exact tie-break
  const n = 260;
  const btcCloses: number[] = [];
  const goldCloses: number[] = [];
  let b = 40_000;
  let g = 2_300;
  for (let i = 0; i < n; i++) {
    const btcRet =
      i < 130
        ? 0.004 + 0.028 * Math.sin(i * 0.7) // strong BTC uptrend, high vol (>20%)
        : i < 190
          ? -0.006 + 0.022 * Math.cos(i * 0.5) // BTC downtrend
          : -0.003 + 0.015 * Math.sin(i * 0.9); // both bearish
    const goldRet =
      i < 130
        ? 0.0005 + 0.005 * Math.cos(i * 0.4)
        : i < 190
          ? 0.003 + 0.006 * Math.sin(i * 0.6) // Gold winner, low vol (<20% => full 30%)
          : -0.002 + 0.005 * Math.cos(i * 0.8); // both bearish => CASH
    b *= 1 + btcRet;
    g *= 1 + goldRet;
    btcCloses.push(Number(b.toFixed(6)));
    goldCloses.push(Number(g.toFixed(6)));
  }

  const startDateIso = '2025-01-01';
  const btcCandles = buildSyntheticCandlesFromStart({ startDateIso, closes: btcCloses });
  const goldCandles = buildSyntheticCandlesFromStart({ startDateIso, closes: goldCloses });

  // Evaluate every Wednesday from day 105 to day 259 in BOTH TS and canonical Python lib
  const checkDates: Array<{ date: string; tsMs: number }> = [];
  for (let i = 105; i < n; i++) {
    const closeMs = btcCandles[i].closeTimeMs;
    const d = new Date(closeMs);
    if (d.getUTCDay() === 3) {
      checkDates.push({ date: d.toISOString().slice(0, 10), tsMs: closeMs });
    }
  }
  assert.ok(checkDates.length >= 20);

  const pyScript = `
import json, sys
sys.path.insert(0, "scripts/research")
from wave1_signals import OhlcvBar, DAY_MS
from k13_k15_lockbox_lib import evaluate_k13f_rebalance_causal_v2

payload = json.loads(sys.stdin.read())
btc_bars = [OhlcvBar(open_time_ms=c["openTimeMs"], close_time_ms=c["closeTimeMs"], open=c["open"], high=c["high"], low=c["low"], close=c["close"], turnover=0.0) for c in payload["btc"]]
gold_bars = [OhlcvBar(open_time_ms=c["openTimeMs"], close_time_ms=c["closeTimeMs"], open=c["open"], high=c["high"], low=c["low"], close=c["close"], turnover=0.0) for c in payload["gold"]]

out = []
for item in payload["checks"]:
    dec = evaluate_k13f_rebalance_causal_v2(
        decision_date=item["date"],
        decision_ts_ms=item["tsMs"],
        btc_bars_1d=btc_bars,
        paxg_bars_1d=gold_bars,
        pot_weight=0.30,
        vol_cap_ann=0.20,
        vol_return_mode="simple",
    )
    out.append({
        "date": item["date"],
        "selected": "BTC" if dec.selected_asset == "BTCUSDT" else ("GOLD" if dec.selected_asset == "PAXGUSDT" else "CASH"),
        "btc_score": dec.btc_score,
        "gold_score": dec.paxg_score,
        "btc_rv": dec.btc_rv_12w,
        "gold_rv": dec.paxg_rv_12w,
        "scale": dec.sleeve_scale,
        "target_weight": dec.target_weights["BTCUSDT"] + dec.target_weights["PAXGUSDT"],
    })
print(json.dumps(out))
`;

  const pyRaw = execFileSync('python3', ['-c', pyScript], {
    cwd: ROOT_DIR,
    input: JSON.stringify({ btc: btcCandles, gold: goldCandles, checks: checkDates }),
    encoding: 'utf8',
  });
  const pyResults = JSON.parse(pyRaw) as Array<{
    date: string;
    selected: 'BTC' | 'GOLD' | 'CASH';
    btc_score: number;
    gold_score: number;
    btc_rv: number;
    gold_rv: number;
    scale: number;
    target_weight: number;
  }>;

  const seenAssets = new Set<string>();
  for (let i = 0; i < checkDates.length; i++) {
    const chk = checkDates[i];
    const py = pyResults[i];
    // Include an unclosed future candle after chk.tsMs to ALSO prove Zero-Lookahead drop!
    const tsSig = evaluateK13fSignal({
      btcSymbol: 'BTCUSDT',
      goldSymbol: 'XAUTUSDT',
      btcCandles,
      goldCandles,
      nowMs: chk.tsMs + 2 * 60_000, // 00:02 UTC -> future bars have closeTimeMs > nowMs and MUST be dropped
      rebalanceDate: chk.date,
    });
    assert.equal(tsSig.ok, true, `TS signal failed on ${chk.date}`);
    if (!tsSig.ok) continue;

    seenAssets.add(tsSig.targetAsset);
    assert.equal(tsSig.targetAsset, py.selected, `Asset mismatch on ${chk.date}`);
    assert.ok(Math.abs(tsSig.btc.momentum - py.btc_score) < 1e-12, `BTC mom diff on ${chk.date}`);
    assert.ok(Math.abs(tsSig.gold.momentum - py.gold_score) < 1e-12, `GOLD mom diff on ${chk.date}`);
    assert.ok(Math.abs(tsSig.btc.rv12wAnn - py.btc_rv) < 1e-12, `BTC rv diff on ${chk.date}`);
    assert.ok(Math.abs(tsSig.gold.rv12wAnn - py.gold_rv) < 1e-12, `GOLD rv diff on ${chk.date}`);
    assert.ok(Math.abs(tsSig.sleeveScale - py.scale) < 1e-12, `Scale diff on ${chk.date}`);
    assert.ok(Math.abs(tsSig.targetWeight - py.target_weight) < 1e-12, `Target weight diff on ${chk.date}`);
  }

  assert.ok(seenAssets.has('BTC') && seenAssets.has('GOLD') && seenAssets.has('CASH'));
});

test('K13-F Stale-/Open-Candle & Gap Guard: fail-closed on stale, open-only, gapped, misaligned, or mismatched candles', () => {
  const closes = Array.from({ length: 110 }, (_, i) => 50_000 * (1 + i * 0.002));
  const btc = buildSyntheticCandlesFromStart({ startDateIso: '2026-06-01', closes });
  const gold = buildSyntheticCandlesFromStart({
    startDateIso: '2026-06-01',
    closes: closes.map((c) => c / 15),
  });
  const latestCloseMs = btc[btc.length - 1].closeTimeMs;

  // 1. Valid fresh feed (2 minutes after close) + still-open candle appended -> open candle dropped cleanly
  const openBtc: DailySpotCandle = {
    openTimeMs: latestCloseMs,
    closeTimeMs: latestCloseMs + DAY_MS,
    open: 999_999,
    high: 999_999,
    low: 1,
    close: 1, // catastrophic fake open close MUST NOT influence signal!
    volume: 1,
  };
  const validWithOpen = evaluateK13fSignal({
    btcSymbol: 'BTCUSDT',
    goldSymbol: 'XAUTUSDT',
    btcCandles: [...btc, openBtc],
    goldCandles: gold,
    nowMs: latestCloseMs + 2 * 60_000,
  });
  const validWithoutOpen = evaluateK13fSignal({
    btcSymbol: 'BTCUSDT',
    goldSymbol: 'XAUTUSDT',
    btcCandles: btc,
    goldCandles: gold,
    nowMs: latestCloseMs + 2 * 60_000,
  });
  assert.equal(validWithOpen.ok, true);
  assert.equal(validWithoutOpen.ok, true);
  if (validWithOpen.ok && validWithoutOpen.ok) {
    assert.equal(validWithOpen.btc.momentum, validWithoutOpen.btc.momentum);
    assert.equal(validWithOpen.targetWeight, validWithoutOpen.targetWeight);
  }

  // 2. Stale candle (> 26h old) -> fail-closed STALE_CANDLE
  const stale = evaluateK13fSignal({
    btcSymbol: 'BTCUSDT',
    goldSymbol: 'XAUTUSDT',
    btcCandles: btc,
    goldCandles: gold,
    nowMs: latestCloseMs + 26 * HOUR_MS + 60_000,
  });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.blockReason, 'STALE_CANDLE');

  // 3. Calendar gap inside 84d lookback window -> fail-closed CANDLE_GAP_DETECTED
  const gappedBtc = [...btc.slice(0, 70), ...btc.slice(71)];
  const gapped = evaluateK13fSignal({
    btcSymbol: 'BTCUSDT',
    goldSymbol: 'XAUTUSDT',
    btcCandles: gappedBtc,
    goldCandles: gold,
    nowMs: latestCloseMs + 2 * 60_000,
  });
  assert.equal(gapped.ok, false);
  if (!gapped.ok) assert.equal(gapped.blockReason, 'CANDLE_GAP_DETECTED');

  // 4. Insufficient closed candles (< 100) -> fail-closed INSUFFICIENT_CLOSED_CANDLES
  const shortRes = evaluateK13fSignal({
    btcSymbol: 'BTCUSDT',
    goldSymbol: 'XAUTUSDT',
    btcCandles: btc.slice(-90),
    goldCandles: gold.slice(-90),
    nowMs: latestCloseMs + 2 * 60_000,
  });
  assert.equal(shortRes.ok, false);
  if (!shortRes.ok) assert.equal(shortRes.blockReason, 'INSUFFICIENT_CLOSED_CANDLES');

  // 5. Symbol timestamp mismatch (Gold lags BTC by 1 day) -> fail-closed SYMBOL_TIMESTAMP_MISMATCH
  const mismatch = evaluateK13fSignal({
    btcSymbol: 'BTCUSDT',
    goldSymbol: 'XAUTUSDT',
    btcCandles: btc,
    goldCandles: gold.slice(0, -1),
    nowMs: latestCloseMs + 2 * 60_000,
  });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.blockReason, 'SYMBOL_TIMESTAMP_MISMATCH');

  // 6. Exact momentum tie-break -> BTC wins when btcMom === goldMom > 0
  const tie = selectK13fTargetFromMetrics({
    btcSymbol: 'BTCUSDT',
    goldSymbol: 'XAUTUSDT',
    btcMom: 0.15,
    goldMom: 0.15,
    btcRv12wAnn: 0.4,
    goldRv12wAnn: 0.15,
  });
  assert.equal(tie.targetAsset, 'BTC');
  assert.ok(Math.abs(tie.targetWeight - 0.15) < 1e-12); // 0.30 * (0.20 / 0.40)
});
