import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BybitInstrumentSpec, OhlcvBar, PureSignalV7 } from '../src/shared/types.ts';
import { computeOneShotSizing, computeZeroLiqLeverage } from '../src/server/execution/safetyKernel.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import { buildCausal4hBarsFrom1h } from '../src/server/quant/barSynthesis.ts';
import { computeCausalBreadthSnapshot } from '../src/server/quant/breadthEngine.ts';
import { scanXsecLeaderV7 } from '../src/server/quant/xsecLeaderSensor.ts';
import { runFullStackReplay } from '../src/server/verification/fullStackReplay.ts';
import {
  applyS4bStopVariant,
  checkWickRecoveryAfterShortStop,
  computeHighestHigh1h,
  detectOpenBearishFvg1h,
  precomputeCausalSignals,
  runFastV80Replay,
  type LoadedPitDataset,
  type S4bStopVariantSpec,
} from '../scripts/research/s4bStopStructureLib.ts';

function mkBars(ohlcs: ReadonlyArray<[number, number, number, number]>, startMs = 1_700_000_000_000): OhlcvBar[] {
  return ohlcs.map(([open, high, low, close], i) => ({
    open_time: startMs + i * ONE_HOUR_MS,
    open,
    high,
    low,
    close,
    volume: 1000,
  }));
}

function mkBaseS4bSignal(overrides: Partial<PureSignalV7> = {}): PureSignalV7 {
  return {
    id: 'XRPUSDT_1700000000000_S4B-SHORT',
    sleeve: 'S4B_XSEC',
    symbol: 'XRPUSDT',
    action: 'SHORT',
    setupName: 'S4B-SHORT',
    entryTsMs: 1_700_000_000_000 + 25 * ONE_HOUR_MS,
    signalBarIndex: 24,
    pivotBarIndex: 24,
    entryPrice: 100,
    swing16SlPrice: 102,
    slDistPct: 2.0,
    rawSlPrice: 101.8,
    atr14: 0.8,
    wt1: -2.5,
    wt2: 0,
    htfTrend: 'BEAR',
    htfAdx: 28,
    adx14: 26,
    divBars: 0,
    londonBlocked: false,
    volume30dUsd: 100_000_000,
    passesE1Pure: true,
    rejectReasons: [],
    ...overrides,
  };
}

test('S4B Stop Structure: strict Zero-Lookahead across V1, V2, V3', () => {
  const baseBars = mkBars(
    Array.from({ length: 40 }, (_, i) => {
      if (i === 18) return [103.5, 104.0, 103.0, 103.2];
      if (i === 19) return [103.2, 103.3, 100.5, 100.8];
      if (i === 20) return [100.8, 101.5, 100.0, 100.3];
      return [100.2, 100.6, 99.7, 100.0];
    })
  );
  // Mutate future bars strictly after endBarIdx = 24 with massive spikes
  const mutatedBars = baseBars.map((b, i) =>
    i > 24 ? { ...b, open: 500, high: 999, low: 1, close: 950 } : { ...b }
  );
  const sig = mkBaseS4bSignal();

  const specs: S4bStopVariantSpec[] = [
    { id: 'BASE', family: 'BASE', label: 'BASE', chandelier: { kind: 'MULT_R', trailR: 1.6 } },
    { id: 'V1', family: 'V1', label: 'V1', floorPct: 2.5, chandelier: { kind: 'MULT_R_PLUS_ATR', trailR: 1.6, atrMult: 0.25 } },
    { id: 'V2', family: 'V2', label: 'V2', swingLookbackHours: 24, swingAtrBuf: 0.5, chandelier: { kind: 'MULT_R', trailR: 1.8 } },
    { id: 'V3', family: 'V3', label: 'V3', fvgLookbackHours: 24, fvgSelection: 'youngest', fvgMitigation: 'wick', fvgAtrBuf: 0.25, chandelier: { kind: 'MULT_R', trailR: 1.6 } },
  ];

  for (const sp of specs) {
    const rA = applyS4bStopVariant(sig, baseBars, 24, sp);
    const rB = applyS4bStopVariant(sig, mutatedBars, 24, sp);
    assert.deepEqual(rA, rB, `Lookahead detected for ${sp.id}`);
  }
  assert.deepEqual(computeHighestHigh1h(baseBars, 24, 12), computeHighestHigh1h(mutatedBars, 24, 12));
  assert.deepEqual(
    detectOpenBearishFvg1h(baseBars, 24, 24, 100, 'youngest', 'wick'),
    detectOpenBearishFvg1h(mutatedBars, 24, 24, 100, 'youngest', 'wick')
  );
});

test('S4B V3: exact bearish 1h FVG detection (Low[i-2] > High[i]), mitigation, window, selection & fallback', () => {
  // Construct 30 bars ending at index 29 (window for 24h is [6 .. 29])
  const ohlcs: Array<[number, number, number, number]> = Array.from({ length: 30 }, () => [99.5, 100.0, 99.0, 99.5]);

  // Gap #0 OUTSIDE 24h lookback: triple (3,4,5) -> i-2 = 3 < 6, must be ignored!
  ohlcs[3] = [102.0, 102.5, 101.8, 102.0];
  ohlcs[4] = [101.9, 102.0, 100.2, 100.3];
  ohlcs[5] = [100.3, 100.5, 99.5, 99.8];

  // Gap #1 (older, higher) INSIDE lookback: triple (10,11,12), Low[10]=103.0 > High[12]=101.0 -> gapTop=103.0
  ohlcs[10] = [103.5, 104.0, 103.0, 103.2];
  ohlcs[11] = [103.1, 103.1, 100.5, 100.7];
  ohlcs[12] = [100.7, 101.0, 99.5, 99.9];

  // Gap #2 (newer, lower, still > entry 100) INSIDE lookback: triple (20,21,22), Low[20]=102.0 > High[22]=100.8 -> gapTop=102.0
  ohlcs[20] = [102.5, 102.8, 102.0, 102.2];
  ohlcs[21] = [102.1, 102.2, 100.0, 100.2];
  ohlcs[22] = [100.2, 100.8, 99.5, 99.7];

  // Non-gap touching triple (25,26,27): Low[25]=101.5 === High[27]=101.5 -> NOT a gap!
  ohlcs[25] = [101.8, 101.9, 101.5, 101.6];
  ohlcs[26] = [101.6, 101.7, 100.0, 100.1];
  ohlcs[27] = [100.1, 101.5, 99.2, 99.6];

  const bars = mkBars(ohlcs);

  // With entry=100, both Gap #1 (103.0) and Gap #2 (102.0) are open
  const youngest = detectOpenBearishFvg1h(bars, 29, 24, 100, 'youngest', 'wick');
  assert.equal(youngest.found, true);
  assert.equal(youngest.openGapCount, 2);
  assert.equal(youngest.gapTop, 102.0);
  assert.equal(youngest.iIdx, 22);

  // Flip Gap #2 to be higher (103.8, high=104.2): under wick-mitigation bar 20 (high=104.2) fills Gap #1 (103.0)
  ohlcs[20] = [104.0, 104.2, 103.8, 103.9];
  const bars2 = mkBars(ohlcs);
  const y2Wick = detectOpenBearishFvg1h(bars2, 29, 24, 100, 'youngest', 'wick');
  assert.equal(y2Wick.openGapCount, 1);
  assert.equal(y2Wick.gapTop, 103.8);

  // Under close-mitigation (if bar 20 closed below 103.0, e.g. 102.9? keep bar 20 low=103.8 -> bar 19 high=103.1 -> adjust bar 18/19/20)
  const ohlcsClose = ohlcs.map((row) => [...row] as [number, number, number, number]);
  ohlcsClose[20] = [103.9, 104.2, 103.8, 102.5]; // close 102.5 <= 103.0, though wick 104.2 > 103.0
  ohlcsClose[11] = [103.1, 103.1, 100.5, 100.7]; // Gap #1 close stays <= 103.0
  const y2Close = detectOpenBearishFvg1h(mkBars(ohlcsClose), 29, 24, 100, 'youngest', 'close');
  const n2Close = detectOpenBearishFvg1h(mkBars(ohlcsClose), 29, 24, 100, 'nearest', 'close');
  assert.equal(y2Close.openGapCount, 2);
  assert.equal(y2Close.gapTop, 103.8);
  assert.equal(n2Close.gapTop, 103.0);

  // Entry above gapTop -> must NOT match gaps <= entry
  const tooHighEntry = detectOpenBearishFvg1h(bars2, 29, 24, 103.8, 'youngest', 'wick');
  assert.equal(tooHighEntry.found, false);

  // Wick mitigation at bar 24 fills Gap #2 (high=103.85 >= 103.8), close stays below (100.0)
  ohlcs[24] = [100.0, 103.85, 99.5, 100.0];
  const barsWickMit = mkBars(ohlcs);
  const wickRes = detectOpenBearishFvg1h(barsWickMit, 29, 24, 100, 'youngest', 'wick');
  assert.equal(wickRes.found, false, 'Wick reaching 103.85 must mitigate both 103.8 and 103.0 gaps');

  const closeRes = detectOpenBearishFvg1h(barsWickMit, 29, 24, 100, 'youngest', 'close');
  assert.equal(closeRes.found, true, 'Close-mitigation must keep gap when only wick pierced');
  assert.equal(closeRes.gapTop, 103.8);

  // No-gap fallback to base_atr_sl_price
  const flatBars = mkBars(Array.from({ length: 30 }, () => [100, 101, 99, 100]));
  const sig = mkBaseS4bSignal({ entryPrice: 100, swing16SlPrice: 102, atr14: 0.8 });
  const v3Fallback = applyS4bStopVariant(sig, flatBars, 29, {
    id: 'V3_TEST',
    family: 'V3',
    label: 'V3',
    fvgLookbackHours: 24,
    fvgSelection: 'youngest',
    fvgMitigation: 'wick',
    fvgAtrBuf: 0.5,
    chandelier: { kind: 'MULT_R', trailR: 1.6 },
  });
  assert.equal(v3Fallback.gapFound, false);
  assert.equal(v3Fallback.skippedGuard2, false);
  assert.equal(v3Fallback.finalSlPrice, 102);
  assert.equal(v3Fallback.widenedByVariant, false);
});

test('S4B V1/V2/V3: GUARD-2 > 4.5% SKIPS trade (never clamps SL to 4.5%)', () => {
  const sig = mkBaseS4bSignal({ entryPrice: 100, swing16SlPrice: 102, atr14: 1.0 });

  // V2 swing high at 104.3 + 0.5 * 1.0 = 104.8 (4.8% > 4.5%) -> MUST SKIP
  const barsV2 = mkBars(
    Array.from({ length: 25 }, (_, i) => (i === 20 ? [103.0, 104.3, 102.0, 102.5] : [100, 101, 99, 100]))
  );
  const rV2 = applyS4bStopVariant(sig, barsV2, 24, {
    id: 'V2_SKIP',
    family: 'V2',
    label: 'V2',
    swingLookbackHours: 12,
    swingAtrBuf: 0.5,
    chandelier: { kind: 'MULT_R', trailR: 1.6 },
    guard2MaxSlPct: 4.5,
  });
  assert.equal(rV2.skippedGuard2, true);
  assert.ok(rV2.finalSlDistPct > 4.5, `Expected un-clamped SL > 4.5%, got ${rV2.finalSlDistPct}`);
  assert.ok(Math.abs(rV2.finalSlPrice - 104.8) < 1e-9);

  // V3 gap_top at 104.4 + 0.25 * 1.0 = 104.65 (4.65% > 4.5%) -> MUST SKIP
  const ohlcsV3: Array<[number, number, number, number]> = Array.from({ length: 25 }, () => [100, 100.5, 99.5, 100]);
  ohlcsV3[18] = [104.8, 105.0, 104.4, 104.5];
  ohlcsV3[19] = [104.5, 104.5, 100.5, 100.6];
  ohlcsV3[20] = [100.6, 101.0, 99.8, 100.0];
  const rV3 = applyS4bStopVariant(sig, mkBars(ohlcsV3), 24, {
    id: 'V3_SKIP',
    family: 'V3',
    label: 'V3',
    fvgLookbackHours: 24,
    fvgSelection: 'youngest',
    fvgMitigation: 'wick',
    fvgAtrBuf: 0.25,
    chandelier: { kind: 'MULT_R', trailR: 1.6 },
    guard2MaxSlPct: 4.5,
  });
  assert.equal(rV3.gapFound, true);
  assert.equal(rV3.skippedGuard2, true);
  assert.ok(Math.abs(rV3.finalSlPrice - 104.65) < 1e-9);

  // V1 floor 2.5% preserves already wider 3.2% SL and scales 1.6R+0.25*ATR chandelier
  const sigWide = mkBaseS4bSignal({ entryPrice: 100, swing16SlPrice: 103.2, atr14: 0.8 });
  const rV1Wide = applyS4bStopVariant(sigWide, barsV2, 24, {
    id: 'V1_WIDE',
    family: 'V1',
    label: 'V1',
    floorPct: 2.5,
    chandelier: { kind: 'MULT_R_PLUS_ATR', trailR: 1.6, atrMult: 0.25 },
  });
  assert.equal(rV1Wide.skippedGuard2, false);
  assert.equal(rV1Wide.finalSlPrice, 103.2);
  assert.equal(rV1Wide.widenedByVariant, false);
  assert.ok(Math.abs(rV1Wide.trailingStopDist - (1.6 * 3.2 + 0.25 * 0.8)) < 1e-9);

  // V1 floor 3.0% widens 2.0% SL to 3.0%
  const rV1Floor = applyS4bStopVariant(sig, barsV2, 24, {
    id: 'V1_F3',
    family: 'V1',
    label: 'V1',
    floorPct: 3.0,
    chandelier: { kind: 'MULT_R', trailR: 1.8 },
  });
  assert.equal(rV1Floor.finalSlPrice, 103.0);
  assert.equal(rV1Floor.widenedByVariant, true);
  assert.ok(Math.abs(rV1Floor.activationPrice - (100 - 0.6 * 3.0)) < 1e-9);
  assert.ok(Math.abs(rV1Floor.trailingStopDist - 1.8 * 3.0) < 1e-9);
});

test('S4B 1R sizing invariance: doubling SL halves qty, keeps riskUsd = 0.50%, shifts +0.6R trigger 2x', () => {
  const inst: BybitInstrumentSpec = {
    symbol: 'XRPUSDT',
    minQty: 0.1,
    qtyStep: 0.1,
    tickSize: 0.0001,
    minNotionalUsd: 5.5,
    maxLeverage: 10,
  };
  const sNarrow = computeOneShotSizing({
    equityUsd: 2000,
    riskPct: 0.5,
    entryPrice: 100,
    slPrice: 102, // 2%
    instrument: inst,
  });
  const sWide = computeOneShotSizing({
    equityUsd: 2000,
    riskPct: 0.5,
    entryPrice: 100,
    slPrice: 104, // 4% (2x wider)
    instrument: inst,
  });
  assert.equal(sNarrow.ok, true);
  assert.equal(sWide.ok, true);
  if (sNarrow.ok && sWide.ok) {
    assert.ok(Math.abs(sNarrow.riskUsd - 10.0) < 0.05);
    assert.ok(Math.abs(sWide.riskUsd - 10.0) < 0.05);
    assert.ok(Math.abs(sNarrow.qty / sWide.qty - 2.0) < 1e-6);
    assert.ok(Math.abs(sNarrow.notionalUsd / sWide.notionalUsd - 2.0) < 1e-6);
  }
  assert.equal(computeZeroLiqLeverage(2.0, 10), 10);
  assert.equal(computeZeroLiqLeverage(4.0, 10), 10);
  assert.equal(computeZeroLiqLeverage(6.0, 10), 9);

  // Verify +0.6R activation & 1.6R trail distance double proportionally
  const bars = mkBars(Array.from({ length: 25 }, () => [100, 101, 99, 100]));
  const baseRes = applyS4bStopVariant(
    mkBaseS4bSignal({ entryPrice: 100, swing16SlPrice: 102 }),
    bars,
    24,
    { id: 'BASE', family: 'BASE', label: 'BASE', chandelier: { kind: 'MULT_R', trailR: 1.6 } }
  );
  const floorRes = applyS4bStopVariant(
    mkBaseS4bSignal({ entryPrice: 100, swing16SlPrice: 102 }),
    bars,
    24,
    { id: 'V1_F4', family: 'V1', label: 'V1', floorPct: 4.0, chandelier: { kind: 'MULT_R', trailR: 1.6 } }
  );
  assert.ok(Math.abs((100 - floorRes.activationPrice) - 2 * (100 - baseRes.activationPrice)) < 1e-9);
  assert.ok(Math.abs(floorRes.trailingStopDist - 2 * baseRes.trailingStopDist) < 1e-9);
});

test('S4B Wick-Recovery diagnostic strictly checks next 48 closed 1h bars after exit bar', () => {
  const ohlcs: Array<[number, number, number, number]> = Array.from({ length: 60 }, () => [102, 102.5, 99.0, 101]);
  // Exit bar 5 had a huge low (95.0) — MUST NOT count because it's the exit bar itself!
  ohlcs[5] = [100, 102.5, 95.0, 102.0];
  // Bar 53 (= exitBar + 48) hits 96.9 -> (100 - 96.9) / 2 = 1.55R >= 1.5R -> MUST count!
  ohlcs[53] = [99.0, 99.5, 96.9, 97.5];
  const barsHit = mkBars(ohlcs);
  const rHit = checkWickRecoveryAfterShortStop(barsHit, 100, 102, 5, 48, 1.5);
  assert.equal(rHit.reached, true);
  assert.ok(rHit.maxFavorableR >= 1.5);
  assert.equal(rHit.barsChecked, 48);

  // Move hit to bar 54 (= exitBar + 49, outside 48h window) -> MUST return false!
  ohlcs[53] = [102, 102.5, 99.0, 101];
  ohlcs[54] = [99.0, 99.5, 96.0, 97.0];
  const rMiss = checkWickRecoveryAfterShortStop(mkBars(ohlcs), 100, 102, 5, 48, 1.5);
  assert.equal(rMiss.reached, false);
  assert.equal(rMiss.barsChecked, 48);
});

test('S4B Baseline Parity: runFastV80Replay BASE matches production runFullStackReplay on synthetic 36-symbol downtrend', async () => {
  const startMs = Date.UTC(2025, 0, 1, 0, 0, 0);
  const warmupHours = 720; // 30d warmup for 20d breadth EMA480 + 168h S4B lookback
  const simHours = 96; // 4 days (includes 4 x 00:00 UTC rebalance scans)
  const totalHours = warmupHours + simHours;
  const simStartMs = startMs + warmupHours * ONE_HOUR_MS;
  const simEndMs = simStartMs + (simHours - 1) * ONE_HOUR_MS;

  const symbols = Array.from({ length: 36 }, (_, i) => `COIN${String(i).padStart(2, '0')}USDT`);
  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const barIdxByTsBySymbol = new Map<string, Map<number, number>>();
  const bars4hBySymbol = new Map<string, OhlcvBar[]>();
  const fundingBySymbol = new Map<string, Map<number, number>>();
  const fundingIntervalPointsBySymbol = new Map<string, Array<{ tsMs: number; intervalMin: number }>>();
  const instruments = new Map<string, BybitInstrumentSpec>();

  for (let s = 0; s < symbols.length; s++) {
    const sym = symbols[s];
    const slope = s < 2 ? -0.0022 - s * 0.0002 : -0.0006 - (s % 5) * 0.0001;
    const bars: OhlcvBar[] = [];
    const idxMap = new Map<number, number>();
    let px = 100 + s;
    for (let h = 0; h < totalHours; h++) {
      const openTime = startMs + h * ONE_HOUR_MS;
      const open = px;
      // Gentle deterministic pullback wick every 00:00 UTC hour so POST_ONLY SHORT limit fills reliably
      const isRebalHour = h >= warmupHours && new Date(openTime).getUTCHours() === 0;
      const close = open * (1 + slope);
      const high = isRebalHour ? Math.max(open, close) * 1.008 : Math.max(open, close) * 1.002;
      const low = Math.min(open, close) * 0.996;
      bars.push({ open_time: openTime, open, high, low, close, volume: 10_000 });
      idxMap.set(openTime, h);
      px = close;
    }
    bars1hBySymbol.set(sym, bars);
    barIdxByTsBySymbol.set(sym, idxMap);
    bars4hBySymbol.set(sym, buildCausal4hBarsFrom1h(bars));
    fundingBySymbol.set(sym, new Map<number, number>());
    fundingIntervalPointsBySymbol.set(sym, []);
    instruments.set(sym, {
      symbol: sym,
      minQty: 0.01,
      qtyStep: 0.01,
      tickSize: 0.001,
      minNotionalUsd: 5.5,
      maxLeverage: 10,
      fundingIntervalMin: 480,
      contractStatus: 'Trading',
      isPreListing: false,
    });
  }

  // Verify BASE stop transform is an identity on a real scanXsecLeaderV7 signal
  const breadthSnap = computeCausalBreadthSnapshot(bars1hBySymbol, simStartMs, 'ALL40_40PCT', symbols);
  const realS4b = scanXsecLeaderV7({
    bars1hBySymbol,
    bars4hBySymbol,
    breadth: breadthSnap,
    targetBarOpenTimeMs: simStartMs - ONE_HOUR_MS,
    options: { universeSymbols: symbols, allowLong: false, includeRejected: false, s4bMaxSlPct: 4.5 },
  });
  assert.ok(realS4b.length > 0, 'Synthetic downtrend must emit >= 1 real S4B_XSEC signal');
  const baseSpec: S4bStopVariantSpec = {
    id: 'BASE',
    family: 'BASE',
    label: 'BASE',
    chandelier: { kind: 'MULT_R', trailR: 1.6 },
    guard2MaxSlPct: 4.5,
  };
  for (const sig of realS4b) {
    const tr = applyS4bStopVariant(sig, bars1hBySymbol.get(sig.symbol)!, warmupHours - 1, baseSpec);
    assert.equal(tr.skippedGuard2, false);
    assert.equal(tr.finalSlPrice, sig.swing16SlPrice);
    assert.equal(tr.widenedByVariant, false);
  }

  // Compare runFastV80Replay vs production runFullStackReplay (S4B-only, exact same C1_VIP0_BASE & $2,000)
  const fsRes = await runFullStackReplay({
    symbols,
    pitUniverseResolver: () => symbols,
    pitRankResolver: () => new Map(symbols.map((sym, i) => [sym, i + 1])),
    bars1hBySymbol,
    bars4hBySymbol,
    fundingBySymbol,
    instruments,
    startMs: simStartMs,
    endMs: simEndMs,
    initialEquityUsd: 2000,
    slippagePreset: 'C1_VIP0_BASE',
    passBarsDirectlyToScan: true,
    exitOnlyWick: true,
    configOverrides: {
      executionMode: 'AUTO_LIVE',
      allowDevLiveTrading: true,
      liveExecutionPermitted: true,
      bybitEnvironment: 'DEMO',
      entryOrderType: 'POST_ONLY',
      chandelierMode: 'BAR_1H_MARK',
      riskPct: 0.5,
      s4bRiskPct: 0.5,
      breadthMode: 'ALL40_40PCT',
      s4bEnabled: true,
      s4bAllowLong: false,
      e1MaxPitRank: 15,
      maxOpenSlots: 2,
      maxSameDir: 2,
      e1MaxSlots: 0,
      e1MaxSameDir: 0,
      s4bMaxSlots: 2,
      s4bMaxSameDir: 2,
      s4bMaxSlPct: 4.5,
      s4bTrailR: 1.6,
      s4bActivationR: 0.6,
      s4bTimeStopHours: 120,
      s4bLimitTtlMs: 3_600_000,
      inverseVolEnabled: false,
      cppiMode: 'OFF',
      s4bRolloverEnabled: true,
      dynamicFundingSqueezeVetoEnabled: true,
      s4bPriorityAt00Utc: true,
      wt1Threshold: 999, // disable E1 cleanly for isolated S4B parity
    },
  });

  const ds: LoadedPitDataset = {
    tag: '48M',
    symbols,
    bars1hBySymbol,
    barIdxByTsBySymbol,
    bars4hBySymbol,
    fundingBySymbol,
    fundingIntervalPointsBySymbol,
    deliveryTimeBySymbol: new Map(),
    instruments,
    pitSchedule: {
      scheduleHash: 'synthetic-parity',
      allSymbols: symbols,
      months: [
        { monthKey: '2025-01', asOfMs: Date.UTC(2025, 0, 1), symbols, added: [], removed: [], rankBySymbol: Object.fromEntries(symbols.map((sym, i) => [sym, i + 1])) },
        { monthKey: '2025-02', asOfMs: Date.UTC(2025, 1, 1), symbols, added: [], removed: [], rankBySymbol: Object.fromEntries(symbols.map((sym, i) => [sym, i + 1])) },
      ],
      byMonthKey: new Map([
        ['2025-01', symbols],
        ['2025-02', symbols],
      ]),
      rankByMonthKey: new Map([
        ['2025-01', new Map(symbols.map((sym, i) => [sym, i + 1]))],
        ['2025-02', new Map(symbols.map((sym, i) => [sym, i + 1]))],
      ]),
    } as unknown as LoadedPitDataset['pitSchedule'],
    startMs: simStartMs,
    endMs: simEndMs,
  };
  const bundle = precomputeCausalSignals(ds);
  const fastRes = runFastV80Replay({
    bundle,
    variant: baseSpec,
    presetId: 'C1_VIP0_BASE',
    initialEquityUsd: 2000,
    mode: 'S4B_STANDALONE',
  });

  assert.ok(fsRes.closedPositions.length > 0, 'FullStack replay must close >= 1 S4B trade');
  assert.equal(fastRes.trades.length, fsRes.closedPositions.length, 'Trade count must match FullStack 1:1');
  const fsSumR = fsRes.closedPositions.reduce((a, p) => a + (p.trueR ?? 0), 0);
  const fastSumR = fastRes.trades.reduce((a, t) => a + t.trueR, 0);
  assert.ok(
    Math.abs(fastSumR - fsSumR) < 0.02,
    `Total trueR parity drift too high: fast=${fastSumR.toFixed(4)} vs fullStack=${fsSumR.toFixed(4)}`
  );
  assert.equal(fsRes.violations.length, 0, 'Oracle violations must remain 0');
});
