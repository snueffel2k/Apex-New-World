import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DEFAULT_RUNTIME_CONFIG } from '../src/server/config/runtimeConfig.ts';
import { APEX_V7_UNIVERSE } from '../src/shared/universe.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import { BybitV5Client } from '../src/server/execution/bybitV5Client.ts';
import {
  checkDualSleevePortfolioSlots,
  ExecutionEngineV7,
  resolveTickSize,
} from '../src/server/execution/executionEngineV7.ts';
import { ReconcilerWatchdog } from '../src/server/execution/reconcilerWatchdog.ts';
import {
  computeCppiMultiplier,
  computeDynamicRiskPct,
  computeInverseVolMultiplier,
  evaluateAdverseFundingVeto,
  roundToTick,
} from '../src/server/execution/safetyKernel.ts';
import { computeCausalMarketVolRatio } from '../src/server/quant/breadthEngine.ts';
import { FOUR_HOUR_MS, ONE_HOUR_MS, scanPureSensorV7 } from '../src/server/quant/pureSensorV7.ts';
import { scanXsecLeaderV7 } from '../src/server/quant/xsecLeaderSensor.ts';
import { BybitV5DigitalTwin } from '../src/server/verification/bybitV5DigitalTwin.ts';
import {
  buildCausal4hBarsFrom1h,
  runFullStackReplay,
} from '../src/server/verification/fullStackReplay.ts';
import { FormalInvariantOracle } from '../src/server/verification/invariantOracle.ts';
import type {
  BreadthSnapshot,
  OhlcvBar,
  OrderRecord,
  PositionRecord,
  PureSignalV7,
  RuntimeConfig,
  SignalDirection,
  SleeveId,
} from '../src/shared/types.ts';

function buildTrendSeries1h(params: {
  count: number;
  startTsMs: number;
  basePrice: number;
  hourlyReturn: number;
  wickFrac?: number;
  volume?: number;
}): OhlcvBar[] {
  const wickFrac = params.wickFrac ?? 0.004;
  const vol = params.volume ?? 100_000;
  const bars: OhlcvBar[] = [];
  let p = params.basePrice;
  for (let i = 0; i < params.count; i++) {
    const open = p;
    // Tiny deterministic oscillation keeps ATR well-defined without flipping SuperTrend
    const jitter = (i % 2 === 0 ? 1 : -1) * wickFrac * 0.15;
    const close = Math.max(0.5, open * (1 + params.hourlyReturn + jitter));
    const high = Math.max(open, close) * (1 + wickFrac);
    const low = Math.max(0.25, Math.min(open, close) * (1 - wickFrac));
    bars.push({
      open_time: params.startTsMs + i * ONE_HOUR_MS,
      open: Number(open.toFixed(6)),
      high: Number(high.toFixed(6)),
      low: Number(low.toFixed(6)),
      close: Number(close.toFixed(6)),
      volume: vol,
    });
    p = close;
  }
  return bars;
}

function buildHiddenBullSeries1h(params: {
  count: number;
  startTsMs: number;
  basePrice: number;
  phaseOffset?: number;
  volume?: number;
}): OhlcvBar[] {
  const bars: OhlcvBar[] = [];
  const phase = params.phaseOffset ?? 0;
  const volume = params.volume ?? 150_000;
  let p = params.basePrice;

  for (let i = 0; i < params.count; i++) {
    const cyc = (i + phase) % 72;
    let r = 0.0045;
    if (cyc >= 14 && cyc <= 15) {
      r = -0.003; // Shallow Dip 1
    } else if (cyc >= 24 && cyc <= 26) {
      r = -0.0075; // Sharper Dip 2 on higher price low -> Hidden Bullish Divergence
    } else if (cyc === 27 || cyc === 28) {
      r = 0.009; // 2B pivot confirmation with WT1 >= +24
    } else if (cyc >= 54 && cyc <= 57) {
      r = -0.017; // Natural post-rally pullback for Chandelier exit
    }

    const open = p;
    const close = Math.max(5, open * (1 + r));
    const high = Math.max(open, close) * 1.003;
    const low = Math.min(open, close) * 0.997;

    bars.push({
      open_time: params.startTsMs + i * ONE_HOUR_MS,
      open: Number(open.toFixed(4)),
      high: Number(high.toFixed(4)),
      low: Number(low.toFixed(4)),
      close: Number(close.toFixed(4)),
      volume,
    });
    p = close;
  }
  return bars;
}

function makeSyntheticBreadth(params: {
  timestampMs: number;
  all40BullShare: number;
  all40TotalCount?: number;
}): BreadthSnapshot {
  const total = params.all40TotalCount ?? 40;
  const bullCount = Math.round(total * params.all40BullShare);
  const maj10Total = Math.min(10, total);
  const maj10Bull = Math.round(maj10Total * params.all40BullShare);
  return {
    timestampMs: params.timestampMs,
    mode: 'ALL40_40PCT',
    all40BullCount: bullCount,
    all40TotalCount: total,
    all40BullShare: params.all40BullShare,
    maj10BullCount: maj10Bull,
    maj10TotalCount: maj10Total,
    maj10BullShare: params.all40BullShare,
    longAlignedAll40: params.all40BullShare,
    shortAlignedAll40: 1 - params.all40BullShare,
    longAlignedMaj10: params.all40BullShare,
    shortAlignedMaj10: 1 - params.all40BullShare,
    passesLongAll40: total >= 32 && params.all40BullShare >= 0.4,
    passesShortAll40: total >= 32 && 1 - params.all40BullShare >= 0.4,
    passesLongMaj10: maj10Total >= 8 && params.all40BullShare >= 0.5,
    passesShortMaj10: maj10Total >= 8 && 1 - params.all40BullShare >= 0.5,
    marketVolRatio24v30d: 1.0,
    inverseVolMultiplier: 1.0,
    symbols: [],
  };
}

function makeManualSignal(params: {
  symbol: string;
  sleeve: SleeveId;
  action: SignalDirection;
  entryPrice: number;
  slPrice: number;
  entryTsMs: number;
  trailROverride?: number;
  activationROverride?: number;
  limitTtlMsOverride?: number;
  timeStopHoursOverride?: number;
}): PureSignalV7 {
  const slDistPct = (Math.abs(params.entryPrice - params.slPrice) / params.entryPrice) * 100;
  const setupName =
    params.sleeve === 'S4B_XSEC'
      ? params.action === 'LONG'
        ? 'S4B-LONG'
        : 'S4B-SHORT'
      : params.action === 'LONG'
        ? 'H-BULL'
        : 'H-BEAR';
  return {
    id: `${params.symbol}_${params.entryTsMs}_${setupName}`,
    sleeve: params.sleeve,
    symbol: params.symbol,
    action: params.action,
    setupName,
    entryTsMs: params.entryTsMs,
    signalBarIndex: 250,
    pivotBarIndex: 246,
    entryPrice: params.entryPrice,
    swing16SlPrice: params.slPrice,
    slDistPct: Number(slDistPct.toFixed(4)),
    rawSlPrice: params.slPrice,
    atr14: Math.abs(params.entryPrice - params.slPrice) * 0.4,
    wt1: params.action === 'LONG' ? 31 : -31,
    wt2: params.action === 'LONG' ? 27 : -27,
    htfTrend: params.action === 'LONG' ? 'BULL' : 'BEAR',
    htfAdx: 26,
    adx14: 24,
    divBars: params.sleeve === 'S4B_XSEC' ? 0 : 10,
    londonBlocked: false,
    volume30dUsd: 1_200_000_000,
    passesE1Pure: true,
    rejectReasons: [],
    ...(params.sleeve === 'S4B_XSEC' ? { xsecScore: params.action === 'LONG' ? 12.5 : -12.5 } : {}),
    ...(params.trailROverride !== undefined ? { trailROverride: params.trailROverride } : {}),
    ...(params.activationROverride !== undefined
      ? { activationROverride: params.activationROverride }
      : {}),
    ...(params.limitTtlMsOverride !== undefined
      ? { limitTtlMsOverride: params.limitTtlMsOverride }
      : {}),
    ...(params.timeStopHoursOverride !== undefined
      ? { timeStopHoursOverride: params.timeStopHoursOverride }
      : {}),
  };
}

// ============================================================================
// T1: S4B_XSEC 00:00 UTC Sensor + GUARD-2 Rule #2 (s4bMaxSlPct) + Zero Lookahead
// ============================================================================
test('T1 (S4B_XSEC Sensor + GUARD-2 Rule #2): fires only at 00:00 UTC, ranks 40 coins deterministically, enforces quorum & s4bMaxSlPct, and guarantees zero lookahead', () => {
  const startTsMs = Date.UTC(2026, 7, 1, 0, 0, 0);
  const totalBars = 300; // 12.5 days of 1h bars
  const targetEntryTsMs = Date.UTC(2026, 7, 11, 0, 0, 0); // 00:00 UTC close
  const alignedBarOpenMs = targetEntryTsMs - ONE_HOUR_MS; // 23:00 UTC bar open

  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const bars4hBySymbol = new Map<string, OhlcvBar[]>();

  // Assign strictly descending drift from index 0 (strongest bull) to index 39 (strongest bear)
  APEX_V7_UNIVERSE.forEach((sym, idx) => {
    const hourlyReturn = (19.5 - idx) * 0.00012; // idx=0: +0.00234/h, idx=39: -0.00234/h
    const bars1h = buildTrendSeries1h({
      count: totalBars,
      startTsMs,
      basePrice: 100 + idx * 2,
      hourlyReturn,
      wickFrac: 0.004,
      volume: 100_000 + idx * 1_000,
    });
    bars1hBySymbol.set(sym, bars1h);
    bars4hBySymbol.set(sym, buildCausal4hBarsFrom1h(bars1h));
  });

  // 1. Fires ONLY at 00:00 UTC close — must return [] at all 01:00..23:00 UTC closes
  for (let utcHour = 1; utcHour <= 23; utcHour++) {
    const nonRebalanceEntryTs = targetEntryTsMs + utcHour * ONE_HOUR_MS;
    const nonRebalanceBarOpen = nonRebalanceEntryTs - ONE_HOUR_MS;
    const res = scanXsecLeaderV7({
      bars1hBySymbol,
      bars4hBySymbol,
      breadth: makeSyntheticBreadth({ timestampMs: nonRebalanceEntryTs, all40BullShare: 0.5 }),
      targetBarOpenTimeMs: nonRebalanceBarOpen,
    });
    assert.deepEqual(res, [], `S4B must return [] at ${String(utcHour).padStart(2, '0')}:00 UTC`);
  }

  // 2. Deterministic Top-2 LONG when breadth >= 0.45 (and > 0.55 so no SHORTs)
  const bullOnlySignals = scanXsecLeaderV7({
    bars1hBySymbol,
    bars4hBySymbol,
    breadth: makeSyntheticBreadth({ timestampMs: targetEntryTsMs, all40BullShare: 0.7 }),
    targetBarOpenTimeMs: alignedBarOpenMs,
    options: { allowLong: true },
  });
  assert.equal(bullOnlySignals.length, 2);
  assert.deepEqual(
    bullOnlySignals.map((s) => `${s.symbol}:${s.action}`),
    [`${APEX_V7_UNIVERSE[0]}:LONG`, `${APEX_V7_UNIVERSE[1]}:LONG`]
  );
  for (const sig of bullOnlySignals) {
    assert.equal(sig.sleeve, 'S4B_XSEC');
    assert.equal(sig.setupName, 'S4B-LONG');
    assert.equal(sig.passesE1Pure, true);
    assert.equal(sig.htfTrend, 'BULL');
    assert.equal(sig.entryTsMs, targetEntryTsMs);
    assert.equal(sig.limitTtlMsOverride, 120 * 60_000);
    assert.equal(sig.timeStopHoursOverride, 120);
    assert.equal(sig.trailROverride, 1.6);
    assert.equal(sig.activationROverride, 0.6);
    assert.ok(sig.slDistPct <= 4.5, `Expected normal-vol SL <= 4.5%, got ${sig.slDistPct}%`);
  }

  // 3. Deterministic Bottom-2 SHORT when breadth <= 0.55 (and < 0.45 so no LONGs)
  const bearOnlySignals = scanXsecLeaderV7({
    bars1hBySymbol,
    bars4hBySymbol,
    breadth: makeSyntheticBreadth({ timestampMs: targetEntryTsMs, all40BullShare: 0.25 }),
    targetBarOpenTimeMs: alignedBarOpenMs,
  });
  assert.equal(bearOnlySignals.length, 2);
  assert.deepEqual(
    bearOnlySignals.map((s) => `${s.symbol}:${s.action}`),
    [`${APEX_V7_UNIVERSE[39]}:SHORT`, `${APEX_V7_UNIVERSE[38]}:SHORT`]
  );
  for (const sig of bearOnlySignals) {
    assert.equal(sig.sleeve, 'S4B_XSEC');
    assert.equal(sig.setupName, 'S4B-SHORT');
    assert.equal(sig.passesE1Pure, true);
    assert.equal(sig.htfTrend, 'BEAR');
  }

  // 4. Neutral overlap [0.45, 0.55] emits BOTH Top-2 LONG and Bottom-2 SHORT (with explicit allowLong: true)
  const dualSignals = scanXsecLeaderV7({
    bars1hBySymbol,
    bars4hBySymbol,
    breadth: makeSyntheticBreadth({ timestampMs: targetEntryTsMs, all40BullShare: 0.5 }),
    targetBarOpenTimeMs: alignedBarOpenMs,
    options: { allowLong: true },
  });
  assert.equal(dualSignals.length, 4);
  assert.deepEqual(
    dualSignals.map((s) => `${s.symbol}:${s.action}`),
    [
      `${APEX_V7_UNIVERSE[0]}:LONG`,
      `${APEX_V7_UNIVERSE[1]}:LONG`,
      `${APEX_V7_UNIVERSE[39]}:SHORT`,
      `${APEX_V7_UNIVERSE[38]}:SHORT`,
    ]
  );

  // 5. Quorum enforcement (< 32 symbols rejected fail-closed)
  const lowBreadthQuorum = scanXsecLeaderV7({
    bars1hBySymbol,
    bars4hBySymbol,
    breadth: makeSyntheticBreadth({
      timestampMs: targetEntryTsMs,
      all40BullShare: 0.7,
      all40TotalCount: 31,
    }),
    targetBarOpenTimeMs: alignedBarOpenMs,
    options: { allowLong: true },
  });
  assert.deepEqual(lowBreadthQuorum, [], 'Must reject when breadth quorum < 32');

  const partialBars1h = new Map(Array.from(bars1hBySymbol.entries()).slice(0, 31));
  const partialBars4h = new Map(Array.from(bars4hBySymbol.entries()).slice(0, 31));
  const lowScoredQuorum = scanXsecLeaderV7({
    bars1hBySymbol: partialBars1h,
    bars4hBySymbol: partialBars4h,
    breadth: makeSyntheticBreadth({
      timestampMs: targetEntryTsMs,
      all40BullShare: 0.7,
      all40TotalCount: 40,
    }),
    targetBarOpenTimeMs: alignedBarOpenMs,
    options: { allowLong: true },
  });
  assert.deepEqual(lowScoredQuorum, [], 'Must reject when scored symbols < 32');

  // 6. GUARD-2 Rule #2: high-volatility leader with 2.5*ATR14 SL > 4.5% rejected with GUARD2_S4B_WIDE_SL_*, allowed when s4bMaxSlPct=0
  const wideSlBars1h = new Map(bars1hBySymbol);
  const wideSlBars4h = new Map(bars4hBySymbol);
  const volatileLeader1h = buildTrendSeries1h({
    count: totalBars,
    startTsMs,
    basePrice: 100,
    hourlyReturn: 0.008, // Massive momentum so it still ranks #1 even with wide ATR14
    wickFrac: 0.015, // ~3% bar range -> 2.5 * ATR14 SL > 6.0% > 4.5%
  });
  wideSlBars1h.set(APEX_V7_UNIVERSE[0], volatileLeader1h);
  wideSlBars4h.set(APEX_V7_UNIVERSE[0], buildCausal4hBarsFrom1h(volatileLeader1h));

  const guardedSignals = scanXsecLeaderV7({
    bars1hBySymbol: wideSlBars1h,
    bars4hBySymbol: wideSlBars4h,
    breadth: makeSyntheticBreadth({ timestampMs: targetEntryTsMs, all40BullShare: 0.7 }),
    targetBarOpenTimeMs: alignedBarOpenMs,
    options: { s4bMaxSlPct: 4.5, includeRejected: true, allowLong: true },
  });
  const btcGuarded = guardedSignals.find((s) => s.symbol === APEX_V7_UNIVERSE[0]);
  assert.ok(btcGuarded, 'High-vol leader must rank in Top-2 to test GUARD-2 Rule #2');
  assert.ok(btcGuarded.slDistPct > 4.5, `Expected slDistPct > 4.5%, got ${btcGuarded.slDistPct}%`);
  assert.equal(btcGuarded.passesE1Pure, false);
  assert.ok(
    btcGuarded.rejectReasons.some((r) => /^GUARD2_S4B_WIDE_SL_\d+\.\d{2}PCT$/.test(r)),
    `Expected GUARD2_S4B_WIDE_SL_* reject reason, got: ${JSON.stringify(btcGuarded.rejectReasons)}`
  );

  const unguardedSignals = scanXsecLeaderV7({
    bars1hBySymbol: wideSlBars1h,
    bars4hBySymbol: wideSlBars4h,
    breadth: makeSyntheticBreadth({ timestampMs: targetEntryTsMs, all40BullShare: 0.7 }),
    targetBarOpenTimeMs: alignedBarOpenMs,
    options: { s4bMaxSlPct: 0, includeRejected: true, allowLong: true },
  });
  const btcUnguarded = unguardedSignals.find((s) => s.symbol === APEX_V7_UNIVERSE[0]);
  assert.ok(btcUnguarded);
  assert.equal(btcUnguarded.passesE1Pure, true);
  assert.deepEqual(btcUnguarded.rejectReasons, []);

  // 7. Zero lookahead: violently mutating all future 1h/4h bars after alignedBarOpenMs leaves output bit-for-bit identical
  const mutated1h = new Map<string, OhlcvBar[]>();
  const mutated4h = new Map<string, OhlcvBar[]>();
  for (const [sym, bars] of bars1hBySymbol.entries()) {
    mutated1h.set(
      sym,
      bars.map((b) =>
        b.open_time > alignedBarOpenMs
          ? {
              ...b,
              open: b.open * 4.5,
              high: b.high * 5.0,
              low: b.low * 0.2,
              close: b.close * 3.5,
              volume: b.volume * 99,
            }
          : { ...b }
      )
    );
  }
  for (const [sym, bars] of bars4hBySymbol.entries()) {
    mutated4h.set(
      sym,
      bars.map((b) =>
        b.open_time + FOUR_HOUR_MS > targetEntryTsMs
          ? {
              ...b,
              open: b.open * 0.1,
              high: b.high * 9.0,
              low: b.low * 0.05,
              close: b.close * 0.15,
              volume: b.volume * 50,
            }
          : { ...b }
      )
    );
  }

  const afterMutation = scanXsecLeaderV7({
    bars1hBySymbol: mutated1h,
    bars4hBySymbol: mutated4h,
    breadth: makeSyntheticBreadth({ timestampMs: targetEntryTsMs, all40BullShare: 0.5 }),
    targetBarOpenTimeMs: alignedBarOpenMs,
    options: { allowLong: true },
  });
  assert.deepEqual(afterMutation, dualSignals, 'Future 1h/4h bars must NEVER alter S4B output!');
});

// ============================================================================
// T2: Inverse-Vol + CPPI Dynamic Risk Math
// ============================================================================
test('T2 (Inverse-Vol + CPPI Dynamic Risk): clamps vol spike to 0.60x, calm vol to 1.30x, <48h fallback to 1.0x, and enforces CPPI OFF vs STD + clampRiskPct', () => {
  const startTsMs = Date.UTC(2026, 6, 1, 0, 0, 0);

  function buildVolUniverse(
    barCount: number,
    baselineHourlyAbsMove: number,
    recent24hAbsMove: number
  ): Map<string, OhlcvBar[]> {
    const map = new Map<string, OhlcvBar[]>();
    // 16 symbols (>= VOL_MIN_SYMBOLS_PER_HOUR = 10)
    for (let s = 0; s < 16; s++) {
      const sym = APEX_V7_UNIVERSE[s];
      const bars: OhlcvBar[] = [];
      let p = 100 + s * 5;
      for (let i = 0; i < barCount; i++) {
        const isRecent24h = i >= barCount - 24;
        const step = isRecent24h ? recent24hAbsMove : baselineHourlyAbsMove;
        const dir = i % 2 === 0 ? 1 : -1;
        const open = p;
        const close = open * Math.exp(dir * step);
        bars.push({
          open_time: startTsMs + i * ONE_HOUR_MS,
          open,
          high: Math.max(open, close) * 1.001,
          low: Math.min(open, close) * 0.999,
          close,
          volume: 50_000,
        });
        p = close;
      }
      map.set(sym, bars);
    }
    return map;
  }

  // 1. < 48h sample history fallback -> ratio=1.0, mult=1.0
  const shortHistory = buildVolUniverse(60, 0.005, 0.03); // 60 - 24 = 36 sampleHours < 48
  const shortRes = computeCausalMarketVolRatio(shortHistory);
  assert.ok(shortRes.sampleHours < 48);
  assert.equal(shortRes.marketVolRatio24v30d, 1.0);
  assert.equal(shortRes.inverseVolMultiplier, 1.0);

  // 2. Vol spike (> 1.6x median) -> clamps inverseVolMultiplier to 0.60
  const spikeHistory = buildVolUniverse(200, 0.005, 0.015); // ~3.0x vol spike
  const spikeRes = computeCausalMarketVolRatio(spikeHistory);
  assert.ok(spikeRes.sampleHours >= 48);
  assert.ok(
    spikeRes.marketVolRatio24v30d > 1.6,
    `Expected vol ratio > 1.6 on spike, got ${spikeRes.marketVolRatio24v30d}`
  );
  assert.equal(spikeRes.inverseVolMultiplier, 0.6);

  // 3. Calm vol -> clamps inverseVolMultiplier to 1.30
  const calmHistory = buildVolUniverse(200, 0.02, 0.005); // ~0.25x calm vol
  const calmRes = computeCausalMarketVolRatio(calmHistory);
  assert.ok(
    calmRes.marketVolRatio24v30d < 0.7,
    `Expected vol ratio < 0.7 in calm regime, got ${calmRes.marketVolRatio24v30d}`
  );
  assert.equal(calmRes.inverseVolMultiplier, 1.3);

  // 4. Causality check on targetBarOpenTimeMs
  const targetOpenMs = startTsMs + 150 * ONE_HOUR_MS;
  const causalBefore = computeCausalMarketVolRatio(spikeHistory, targetOpenMs);
  const mutatedVol = new Map<string, OhlcvBar[]>();
  for (const [sym, bars] of spikeHistory.entries()) {
    mutatedVol.set(
      sym,
      bars.map((b) =>
        b.open_time > targetOpenMs ? { ...b, close: b.close * (b.open_time % 2 === 0 ? 3 : 0.3) } : b
      )
    );
  }
  const causalAfter = computeCausalMarketVolRatio(mutatedVol, targetOpenMs);
  assert.deepEqual(causalAfter, causalBefore);

  // 5. computeInverseVolMultiplier & computeCppiMultiplier boundaries
  assert.equal(computeInverseVolMultiplier(2.0, true), 0.6);
  assert.equal(computeInverseVolMultiplier(0.5, true), 1.3);
  assert.equal(computeInverseVolMultiplier(2.0, false), 1.0);
  assert.equal(computeInverseVolMultiplier(undefined, true), 1.0);

  assert.equal(computeCppiMultiplier(0, 'OFF'), 1.0);
  assert.equal(computeCppiMultiplier(12, 'OFF'), 1.0);
  assert.equal(computeCppiMultiplier(18, 'OFF'), 1.0);
  assert.equal(computeCppiMultiplier(0, 'STD'), 1.0);
  assert.equal(computeCppiMultiplier(9.99, 'STD'), 1.0);
  assert.equal(computeCppiMultiplier(10.0, 'STD'), 0.6);
  assert.equal(computeCppiMultiplier(14.99, 'STD'), 0.6);
  assert.equal(computeCppiMultiplier(15.0, 'STD'), 0.35);
  assert.equal(computeCppiMultiplier(24.0, 'STD'), 0.35);

  // 6. computeDynamicRiskPct combining InvVol + CPPI + clampRiskPct
  const offMode = computeDynamicRiskPct({
    baseRiskPct: 0.75,
    volRatio24v30d: 2.0, // 0.6x
    inverseVolEnabled: true,
    drawdownPct: 16.0,
    cppiMode: 'OFF',
  });
  assert.equal(offMode.inverseVolMultiplier, 0.6);
  assert.equal(offMode.cppiMultiplier, 1.0);
  assert.equal(offMode.combinedMultiplier, 0.6);
  assert.equal(offMode.effectiveRiskPct, 0.45);

  const stdDd10 = computeDynamicRiskPct({
    baseRiskPct: 0.75,
    volRatio24v30d: 2.0, // 0.6x
    inverseVolEnabled: true,
    drawdownPct: 10.0, // 0.6x
    cppiMode: 'STD',
  });
  assert.equal(stdDd10.inverseVolMultiplier, 0.6);
  assert.equal(stdDd10.cppiMultiplier, 0.6);
  assert.equal(stdDd10.combinedMultiplier, 0.36);
  assert.equal(stdDd10.effectiveRiskPct, 0.27);

  const stdDd15 = computeDynamicRiskPct({
    baseRiskPct: 0.75,
    volRatio24v30d: 2.0, // 0.6x
    inverseVolEnabled: true,
    drawdownPct: 15.0, // 0.35x
    cppiMode: 'STD',
  });
  assert.equal(stdDd15.cppiMultiplier, 0.35);
  assert.equal(stdDd15.combinedMultiplier, 0.21);
  assert.equal(stdDd15.effectiveRiskPct, 0.1575);

  // Lower clamp floor (0.1%) and upper clamp ceiling (2.5%)
  const clampedLow = computeDynamicRiskPct({
    baseRiskPct: 0.2,
    volRatio24v30d: 3.0, // 0.6x
    inverseVolEnabled: true,
    drawdownPct: 16.0, // 0.35x -> raw 0.042% -> clamped to 0.1%
    cppiMode: 'STD',
  });
  assert.equal(clampedLow.effectiveRiskPct, 0.1);

  const clampedHigh = computeDynamicRiskPct({
    baseRiskPct: 2.2,
    maxRiskPct: 2.5,
    volRatio24v30d: 0.5, // 1.3x -> raw 2.86% -> clamped to 2.5%
    inverseVolEnabled: true,
    drawdownPct: 0,
    cppiMode: 'OFF',
  });
  assert.equal(clampedHigh.effectiveRiskPct, 2.5);
});

// ============================================================================
// T3: GUARD-2 Rule #1 Adverse Funding Veto (Unit + Live DigitalTwin Tickers)
// ============================================================================
test('T3 (GUARD-2 Rule #1 Adverse Funding Veto): unit thresholds, DigitalTwin fundingRate parsing, E1_PURE LONG veto + SQLite persistence, and S4B_XSEC exemption', async () => {
  // 1. Unit tests for evaluateAdverseFundingVeto (threshold=2.0bp, baseline=1.0bp)
  const longBlocked = evaluateAdverseFundingVeto({
    side: 'LONG',
    fundingRateDecimal: 0.0003, // +3.0bp -> adverse = +2.0bp >= 2.0bp
    thresholdBps: 2.0,
  });
  assert.equal(longBlocked.blocked, true);
  assert.equal(longBlocked.fundingRateBps, 3.0);
  assert.equal(longBlocked.adverseFundingBps, 2.0);
  assert.equal(longBlocked.reason, 'GUARD2_ADVERSE_FUNDING_VETO_2.00BP');

  const longOk25 = evaluateAdverseFundingVeto({
    side: 'LONG',
    fundingRateDecimal: 0.00025, // +2.5bp -> adverse = +1.5bp < 2.0bp
    thresholdBps: 2.0,
  });
  assert.equal(longOk25.blocked, false);

  const longOkNeg = evaluateAdverseFundingVeto({
    side: 'LONG',
    fundingRateDecimal: -0.0002, // -2.0bp -> adverse = -3.0bp (favorable)
    thresholdBps: 2.0,
  });
  assert.equal(longOkNeg.blocked, false);

  const shortBlocked = evaluateAdverseFundingVeto({
    side: 'SHORT',
    fundingRateDecimal: -0.0001, // -1.0bp -> adverse = -(-1 - 1) = +2.0bp >= 2.0bp
    thresholdBps: 2.0,
  });
  assert.equal(shortBlocked.blocked, true);
  assert.equal(shortBlocked.adverseFundingBps, 2.0);
  assert.equal(shortBlocked.reason, 'GUARD2_ADVERSE_FUNDING_VETO_2.00BP');

  const shortOkPos = evaluateAdverseFundingVeto({
    side: 'SHORT',
    fundingRateDecimal: 0.0003, // +3.0bp -> favorable for SHORT
    thresholdBps: 2.0,
  });
  assert.equal(shortOkPos.blocked, false);

  const disabledVeto = evaluateAdverseFundingVeto({
    side: 'LONG',
    fundingRateDecimal: 0.001, // +10bp
    thresholdBps: 0,
  });
  assert.equal(disabledVeto.blocked, false);

  // 2. End-to-end through BybitV5DigitalTwin + BybitV5Client.getTickerBbo() + ExecutionEngineV7.runHourlyScanCycle()
  const target00UtcMs = Date.UTC(2026, 7, 15, 0, 0, 0); // Saturday 00:00 UTC (no London block, no US macro)
  const twin = new BybitV5DigitalTwin({
    initialEquityUsd: 10_000,
    nowMs: target00UtcMs + 5_000,
  });

  // Verify positive, negative, and zero fundingRate parsing via BybitV5Client.getTickerBbo()
  twin.setPriceQuote('BTCUSDT', 90_000);
  twin.setFundingRate('BTCUSDT', 0.0004);
  twin.setPriceQuote('ETHUSDT', 3_000);
  twin.setFundingRate('ETHUSDT', -0.00025);
  twin.setPriceQuote('SOLUSDT', 180);
  twin.setFundingRate('SOLUSDT', 0);

  const client = new BybitV5Client({
    apiKey: twin.apiKey,
    apiSecret: twin.apiSecret,
    environment: 'DEMO',
    transport: twin.createTransport(),
    nowFn: () => twin.nowMs,
    retryDelayMs: 0,
  });

  const posBbo = await client.getTickerBbo('BTCUSDT');
  const negBbo = await client.getTickerBbo('ETHUSDT');
  const zeroBbo = await client.getTickerBbo('SOLUSDT');
  assert.equal(posBbo?.fundingRate, 0.0004);
  assert.equal(negBbo?.fundingRate, -0.00025);
  assert.equal(zeroBbo?.fundingRate, 0);

  // Align a genuine hidden-bull E1_PURE LONG signal on SOLUSDT to land EXACTLY on target00UtcMs (00:00 UTC)
  const probeStart = Date.UTC(2026, 6, 1, 0, 0, 0);
  const probe1h = buildHiddenBullSeries1h({
    count: 800,
    startTsMs: probeStart,
    basePrice: 180,
    phaseOffset: 0,
  });
  const probe4h = buildCausal4hBarsFrom1h(probe1h);
  const probeSignals = scanPureSensorV7({
    symbol: 'SOLUSDT',
    ltfBars: probe1h,
    htfBars: probe4h,
    options: { includeRejected: false },
  });
  const chosenSig = probeSignals.find((s) => s.action === 'LONG' && s.signalBarIndex >= 550);
  assert.ok(chosenSig, 'Deterministic hidden-bull probe must yield a passing LONG signal');

  const alignedSolCount = chosenSig.signalBarIndex + 1;
  const solAlignedStartMs = target00UtcMs - alignedSolCount * ONE_HOUR_MS;
  const solBars1h = buildHiddenBullSeries1h({
    count: alignedSolCount,
    startTsMs: solAlignedStartMs,
    basePrice: 180,
    phaseOffset: 0,
  });
  const solBars4h = buildCausal4hBarsFrom1h(solBars1h);

  // Build full 40-symbol universe aligned to target00UtcMs:
  // - SOLUSDT fires E1_PURE LONG at 00:00 UTC
  // - ETHUSDT & AVAXUSDT are Top-2 S4B_XSEC LONG leaders (low ATR, narrow SL <= 4.5%, strong 4h BULL)
  // - All 40 symbols have Twin fundingRate = +0.0004 (+4.0bp -> adverse +3.0bp for LONG!)
  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const bars4hBySymbol = new Map<string, OhlcvBar[]>();
  const commonCount = Math.max(550, alignedSolCount);
  const commonStartMs = target00UtcMs - commonCount * ONE_HOUR_MS;

  APEX_V7_UNIVERSE.forEach((sym, idx) => {
    let b1h: OhlcvBar[];
    let b4h: OhlcvBar[];
    if (sym === 'SOLUSDT') {
      b1h = solBars1h;
      b4h = solBars4h;
    } else if (sym === 'ETHUSDT' || sym === 'AVAXUSDT') {
      // Top-2 momentum leaders with low wickFrac so slDistPct <= 4.5% and strictly outranking SOLUSDT
      b1h = buildTrendSeries1h({
        count: commonCount,
        startTsMs: commonStartMs,
        basePrice: sym === 'ETHUSDT' ? 3_000 : 40,
        hourlyReturn: sym === 'ETHUSDT' ? 0.0048 : 0.0046,
        wickFrac: 0.003,
      });
      b4h = buildCausal4hBarsFrom1h(b1h);
    } else {
      b1h = buildTrendSeries1h({
        count: commonCount,
        startTsMs: commonStartMs,
        basePrice: 50 + idx * 3,
        hourlyReturn: 0.0003 + (idx % 5) * 0.00005,
        wickFrac: 0.004,
      });
      b4h = buildCausal4hBarsFrom1h(b1h);
    }
    bars1hBySymbol.set(sym, b1h);
    bars4hBySymbol.set(sym, b4h);
    twin.setPriceQuote(sym, b1h[b1h.length - 1].close);
    twin.setFundingRate(sym, 0.0004); // +4.0bp across ALL symbols (triggers E1 veto, must NOT block S4B!)
  });

  const store = new SqliteStoreV7(':memory:');
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    allowDevLiveTrading: true,
    liveExecutionPermitted: true,
    bybitEnvironment: 'DEMO',
    s4bEnabled: true,
    s4bAllowLong: true,
    e1MaxPitRank: 0,
    e1AdverseFundingVetoBps: 2.0,
    s4bMaxSlPct: 4.5,
  };
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
  const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });
  const oracle = new FormalInvariantOracle();

  try {
    // Do NOT pass fundingRateBySymbol -> forces live /v5/market/tickers call to DigitalTwin!
    const scanRes = await engine.runHourlyScanCycle({
      nowMs: target00UtcMs + 5_000,
      symbols: APEX_V7_UNIVERSE,
      bars1hBySymbol,
      bars4hBySymbol,
      executeEntries: true,
      postOnlyVerifyDelayMs: 0,
      klineRollRetryDelayMs: 0,
    });

    const e1VetoOutcome = scanRes.outcomes.find(
      (o) => o.symbol === 'SOLUSDT' && o.sleeve === 'E1_PURE'
    );
    assert.ok(e1VetoOutcome, 'Expected E1_PURE outcome for SOLUSDT');
    assert.equal(e1VetoOutcome.placed, false);
    assert.match(e1VetoOutcome.reason, /^GUARD2_ADVERSE_FUNDING_VETO_3\.00BP$/);

    // Confirm E1_PURE vetoed signal is persisted as REJECTED in SQLite with fundingRateBps=4
    const rejectedInDb = store.getRecentSignals(100, 'REJECTED');
    const persistedVetoSig = rejectedInDb.find(
      (s) => s.symbol === 'SOLUSDT' && (s.sleeve ?? 'E1_PURE') === 'E1_PURE' && s.entryTsMs === target00UtcMs
    );
    assert.ok(persistedVetoSig, 'Vetoed E1_PURE signal must be persisted as REJECTED in SQLite');
    assert.equal(persistedVetoSig.passesE1Pure, false);
    assert.equal(persistedVetoSig.fundingRateBps, 4);
    assert.ok(
      persistedVetoSig.rejectReasons.some((r) => r.startsWith('GUARD2_ADVERSE_FUNDING_VETO_')),
      `Expected GUARD2_ADVERSE_FUNDING_VETO_* in DB rejectReasons, got ${JSON.stringify(persistedVetoSig.rejectReasons)}`
    );

    // Confirm S4B_XSEC LONG orders were NOT blocked by +4.0bp Twin funding and placed cleanly!
    const s4bPlaced = scanRes.ordersPlaced.filter((o) => o.sleeve === 'S4B_XSEC');
    assert.equal(
      s4bPlaced.length,
      2,
      `Expected Top-2 S4B_XSEC LONG orders (ETHUSDT & AVAXUSDT) to bypass GUARD-2 E1 funding veto, got outcomes: ${JSON.stringify(scanRes.outcomes)}`
    );
    assert.deepEqual(
      s4bPlaced.map((o) => o.symbol).sort(),
      ['AVAXUSDT', 'ETHUSDT']
    );
    assert.ok(s4bPlaced.every((o) => o.side === 'LONG'));
    assert.equal(
      scanRes.ordersPlaced.some((o) => o.sleeve === 'E1_PURE'),
      false,
      'No E1_PURE order should be placed when adverse funding veto triggers'
    );
    assert.equal(
      scanRes.ordersPlaced.some((o) => o.symbol === 'SOLUSDT'),
      false,
      'Vetoed E1_PURE SOLUSDT must NOT place an order'
    );

    twin.nowMs = target00UtcMs + 15_000;
    await watchdog.reconcileOnce({ nowMs: twin.nowMs });
    const violations = oracle.assertPostReconcileInvariants({
      twin,
      store,
      watchdog,
      config,
      initialEquityUsd: 10_000,
    });
    assert.deepEqual(violations, []);
  } finally {
    store.close();
  }
});

// ============================================================================
// T4: Dual-Sleeve Portfolio Slots + FormalInvariantOracle INV_03
// ============================================================================
test('T4 (Dual-Sleeve Slots + FormalInvariantOracle INV_03): enforces 5-slot global, globalMaxSameDir=3, E1 3/2, S4B 2/2, cross-sleeve symbol lock, s4bEnabled=false solo 3/2, and INV_03 oracle catches breaches', async () => {
  const dualCfg = {
    s4bEnabled: true,
    maxOpenSlots: 5,
    maxSameDir: 3,
    e1MaxSlots: 3,
    e1MaxSameDir: 2,
    s4bMaxSlots: 2,
    s4bMaxSameDir: 2,
  };

  // 1. E1 sleeve same-dir (2/2) and sleeve total (3/3)
  const e1TwoLongs = [
    { symbol: 'BTCUSDT', side: 'LONG' as const, sleeve: 'E1_PURE' as const },
    { symbol: 'ETHUSDT', side: 'LONG' as const, sleeve: 'E1_PURE' as const },
  ];
  const e1ThirdLong = checkDualSleevePortfolioSlots({
    openPositions: e1TwoLongs,
    pendingOrders: [],
    symbol: 'SOLUSDT',
    side: 'LONG',
    sleeve: 'E1_PURE',
    config: dualCfg,
  });
  assert.equal(e1ThirdLong.allowed, false);
  assert.match(e1ThirdLong.reason ?? '', /E1_PURE max same-direction LONG/);

  const e1Full3 = [
    ...e1TwoLongs,
    { symbol: 'SOLUSDT', side: 'SHORT' as const, sleeve: 'E1_PURE' as const },
  ];
  const e1FourthShort = checkDualSleevePortfolioSlots({
    openPositions: e1Full3,
    pendingOrders: [],
    symbol: 'AVAXUSDT',
    side: 'SHORT',
    sleeve: 'E1_PURE',
    config: dualCfg,
  });
  assert.equal(e1FourthShort.allowed, false);
  assert.match(e1FourthShort.reason ?? '', /E1_PURE max sleeve slots reached \(3\/3\)/);

  // 2. Mandatory globalMaxSameDir=3 across sleeves: 2 E1 LONG + 1 S4B LONG -> 2nd S4B LONG BLOCKED!
  const threeGlobalLongs = [
    { symbol: 'BTCUSDT', side: 'LONG' as const, sleeve: 'E1_PURE' as const },
    { symbol: 'ETHUSDT', side: 'LONG' as const, sleeve: 'E1_PURE' as const },
    { symbol: 'SOLUSDT', side: 'LONG' as const, sleeve: 'S4B_XSEC' as const },
  ];
  const fourthGlobalLong = checkDualSleevePortfolioSlots({
    openPositions: threeGlobalLongs,
    pendingOrders: [],
    symbol: 'AVAXUSDT',
    side: 'LONG',
    sleeve: 'S4B_XSEC',
    config: dualCfg,
  });
  assert.equal(fourthGlobalLong.allowed, false);
  assert.match(fourthGlobalLong.reason ?? '', /max same-direction LONG slots reached \(3\/3\)/);

  // Meanwhile, 2nd S4B as SHORT is allowed (total 4/5, LONGs 3/3, SHORTs 1/3, S4B 2/2)
  const s4bShortAllowed = checkDualSleevePortfolioSlots({
    openPositions: threeGlobalLongs,
    pendingOrders: [],
    symbol: 'AVAXUSDT',
    side: 'SHORT',
    sleeve: 'S4B_XSEC',
    config: dualCfg,
  });
  assert.equal(s4bShortAllowed.allowed, true);

  // 3. S4B sleeve max slots (2/2) blocks 3rd S4B even when global slots < 5
  const s4bFull2 = [
    { symbol: 'SOLUSDT', side: 'LONG' as const, sleeve: 'S4B_XSEC' as const },
    { symbol: 'AVAXUSDT', side: 'SHORT' as const, sleeve: 'S4B_XSEC' as const },
  ];
  const s4bThird = checkDualSleevePortfolioSlots({
    openPositions: s4bFull2,
    pendingOrders: [],
    symbol: 'LINKUSDT',
    side: 'SHORT',
    sleeve: 'S4B_XSEC',
    config: dualCfg,
  });
  assert.equal(s4bThird.allowed, false);
  assert.match(s4bThird.reason ?? '', /S4B_XSEC max sleeve slots reached \(2\/2\)/);

  // 4. Global maxOpenSlots = 5 blocks 6th order
  const fiveSlots = [
    { symbol: 'BTCUSDT', side: 'LONG' as const, sleeve: 'E1_PURE' as const },
    { symbol: 'ETHUSDT', side: 'LONG' as const, sleeve: 'E1_PURE' as const },
    { symbol: 'XRPUSDT', side: 'SHORT' as const, sleeve: 'E1_PURE' as const },
    { symbol: 'SOLUSDT', side: 'LONG' as const, sleeve: 'S4B_XSEC' as const },
    { symbol: 'AVAXUSDT', side: 'SHORT' as const, sleeve: 'S4B_XSEC' as const },
  ];
  const sixthSlot = checkDualSleevePortfolioSlots({
    openPositions: fiveSlots,
    pendingOrders: [],
    symbol: 'DOGEUSDT',
    side: 'SHORT',
    sleeve: 'S4B_XSEC',
    config: dualCfg,
  });
  assert.equal(sixthSlot.allowed, false);
  assert.match(sixthSlot.reason ?? '', /max open slots reached \(5\/5\)/);

  // 5. Cross-sleeve same-symbol block
  const crossSleeveSameSym = checkDualSleevePortfolioSlots({
    openPositions: [{ symbol: 'BTCUSDT', side: 'LONG', sleeve: 'E1_PURE' }],
    pendingOrders: [{ symbol: 'ETHUSDT', side: 'SHORT', sleeve: 'S4B_XSEC' }],
    symbol: 'BTCUSDT',
    side: 'SHORT',
    sleeve: 'S4B_XSEC',
    config: dualCfg,
  });
  assert.equal(crossSleeveSameSym.allowed, false);
  assert.match(crossSleeveSameSym.reason ?? '', /already has an open position or pending limit order/);

  const crossSleevePendingBlock = checkDualSleevePortfolioSlots({
    openPositions: [{ symbol: 'BTCUSDT', side: 'LONG', sleeve: 'E1_PURE' }],
    pendingOrders: [{ symbol: 'ETHUSDT', side: 'SHORT', sleeve: 'S4B_XSEC' }],
    symbol: 'ETHUSDT',
    side: 'LONG',
    sleeve: 'E1_PURE',
    config: dualCfg,
  });
  assert.equal(crossSleevePendingBlock.allowed, false);

  // 6. s4bEnabled=false reverts strictly to v7.0 solo 3/2 and blocks all S4B slots
  const soloCfg = { ...dualCfg, s4bEnabled: false };
  const s4bDisabled = checkDualSleevePortfolioSlots({
    openPositions: [],
    pendingOrders: [],
    symbol: 'BTCUSDT',
    side: 'LONG',
    sleeve: 'S4B_XSEC',
    config: soloCfg,
  });
  assert.equal(s4bDisabled.allowed, false);
  assert.match(s4bDisabled.reason ?? '', /S4B_XSEC max sleeve slots reached \(0\/0\)/);

  const soloSameDir3 = checkDualSleevePortfolioSlots({
    openPositions: [
      { symbol: 'BTCUSDT', side: 'LONG', sleeve: 'E1_PURE' },
      { symbol: 'ETHUSDT', side: 'LONG', sleeve: 'E1_PURE' },
    ],
    pendingOrders: [],
    symbol: 'SOLUSDT',
    side: 'LONG',
    sleeve: 'E1_PURE',
    config: soloCfg,
  });
  assert.equal(soloSameDir3.allowed, false);
  assert.match(soloSameDir3.reason ?? '', /max same-direction LONG slots reached \(2\/2\)/);

  const soloTotal4 = checkDualSleevePortfolioSlots({
    openPositions: e1Full3,
    pendingOrders: [],
    symbol: 'AVAXUSDT',
    side: 'SHORT',
    sleeve: 'E1_PURE',
    config: soloCfg,
  });
  assert.equal(soloTotal4.allowed, false);
  assert.match(soloTotal4.reason ?? '', /max open slots reached \(3\/3\)/);

  // 7. FormalInvariantOracle INV_03 catches intentional 4 same-dir positions AND intentional 3 S4B slots
  const t0 = Date.UTC(2026, 7, 15, 0, 0, 5);
  const twin = new BybitV5DigitalTwin({ initialEquityUsd: 10_000, nowMs: t0 });
  const store = new SqliteStoreV7(':memory:');
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    allowDevLiveTrading: true,
    liveExecutionPermitted: true,
    bybitEnvironment: 'DEMO',
    s4bEnabled: true,
    maxOpenSlots: 5,
    maxSameDir: 3,
    e1MaxSlots: 3,
    e1MaxSameDir: 2,
    s4bMaxSlots: 2,
    s4bMaxSameDir: 2,
  };
  const client = new BybitV5Client({
    apiKey: twin.apiKey,
    apiSecret: twin.apiSecret,
    environment: 'DEMO',
    transport: twin.createTransport(),
    nowFn: () => twin.nowMs,
    retryDelayMs: 0,
  });
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
  const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });

  const seedOpenPos = (
    sym: string,
    side: SignalDirection,
    sleeve: SleeveId,
    price: number,
    sl: number
  ) => {
    twin.setPriceQuote(sym, price);
    twin.positions.set(sym, {
      symbol: sym,
      side: side === 'LONG' ? 'Buy' : 'Sell',
      size: 1,
      avgPrice: price,
      markPrice: price,
      leverage: 5,
      tradeMode: 1,
      stopLoss: sl,
      slTriggerBy: 'MarkPrice',
      trailingStop: Math.abs(price - sl) * 1.4,
      activePrice: null,
      trailingActivated: false,
      extremeLastPrice: price,
      openFeeRemainingUsd: 0.05,
      accumulatedFundingUsd: 0,
      cumRealisedPnl: -0.05,
      positionIdx: 0,
      openedAtMs: t0,
    });
    const pos: PositionRecord = {
      id: `pos_v7-${sym}`,
      orderLinkId: `v7-${sym}`,
      signalId: `${sym}_${t0}_SIG`,
      sleeve,
      symbol: sym,
      side,
      qty: 1,
      entryPrice: price,
      slPrice: sl,
      trailingStopDist: Math.abs(price - sl) * (sleeve === 'S4B_XSEC' ? 1.6 : 1.4),
      activationPrice: side === 'LONG' ? price * 1.01 : price * 0.99,
      trailR: sleeve === 'S4B_XSEC' ? 1.6 : 1.4,
      activationR: sleeve === 'S4B_XSEC' ? 0.6 : 0.4,
      timeStopHours: sleeve === 'S4B_XSEC' ? 120 : 140,
      riskUsd: Math.abs(price - sl),
      slDistPct: (Math.abs(price - sl) / price) * 100,
      leverage: 5,
      marginMode: 'ISOLATED_MARGIN',
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
      status: 'OPEN',
      openedAtMs: t0,
      closedAtMs: null,
      exitPrice: null,
      realisedPnlUsd: null,
      feesUsd: 0,
      fundingUsd: 0,
      trueR: null,
      closeReason: null,
      hardwareStopVerified: true,
    };
    store.insertPosition(pos);
  };

  try {
    // Valid 5-slot Dual-Sleeve portfolio (3 LONG, 2 SHORT; 3 E1, 2 S4B) -> 0 violations
    seedOpenPos('BTCUSDT', 'LONG', 'E1_PURE', 90_000, 88_200);
    seedOpenPos('ETHUSDT', 'LONG', 'E1_PURE', 3_000, 2_940);
    seedOpenPos('XRPUSDT', 'SHORT', 'E1_PURE', 2.5, 2.55);
    seedOpenPos('SOLUSDT', 'LONG', 'S4B_XSEC', 180, 174.6);
    seedOpenPos('AVAXUSDT', 'SHORT', 'S4B_XSEC', 40, 41.2);

    const cleanOracle = new FormalInvariantOracle();
    assert.deepEqual(
      cleanOracle.assertPostReconcileInvariants({
        twin,
        store,
        watchdog,
        config,
        initialEquityUsd: 10_000,
      }),
      []
    );

    // Breach A: intentional 4 same-direction LONG positions on Twin (breaches globalMaxSameDir=3)
    const twinBreach4Long = new BybitV5DigitalTwin({ initialEquityUsd: 10_000, nowMs: t0 });
    const store4Long = new SqliteStoreV7(':memory:');
    try {
      const mkPos = (sym: string, sleeve: SleeveId) => {
        twinBreach4Long.setPriceQuote(sym, 100);
        twinBreach4Long.positions.set(sym, {
          symbol: sym,
          side: 'Buy',
          size: 1,
          avgPrice: 100,
          markPrice: 100,
          leverage: 5,
          tradeMode: 1,
          stopLoss: 97,
          slTriggerBy: 'MarkPrice',
          trailingStop: 4.2,
          activePrice: null,
          trailingActivated: false,
          extremeLastPrice: 100,
          openFeeRemainingUsd: 0.02,
          accumulatedFundingUsd: 0,
          cumRealisedPnl: -0.02,
          positionIdx: 0,
          openedAtMs: t0,
        });
        store4Long.insertPosition({
          id: `pos_v7-${sym}`,
          orderLinkId: `v7-${sym}`,
          signalId: `${sym}_${t0}_SIG`,
          sleeve,
          symbol: sym,
          side: 'LONG',
          qty: 1,
          entryPrice: 100,
          slPrice: 97,
          trailingStopDist: 4.2,
          activationPrice: 101.2,
          riskUsd: 3,
          slDistPct: 3,
          leverage: 5,
          marginMode: 'ISOLATED_MARGIN',
          mode: 'AUTO_LIVE',
          bybitEnv: 'DEMO',
          status: 'OPEN',
          openedAtMs: t0,
          closedAtMs: null,
          exitPrice: null,
          realisedPnlUsd: null,
          feesUsd: 0,
          fundingUsd: 0,
          trueR: null,
          closeReason: null,
          hardwareStopVerified: true,
        });
      };
      mkPos('BTCUSDT', 'E1_PURE');
      mkPos('ETHUSDT', 'E1_PURE');
      mkPos('SOLUSDT', 'S4B_XSEC');
      mkPos('AVAXUSDT', 'S4B_XSEC'); // 4th LONG!

      const oracle4Long = new FormalInvariantOracle();
      const v4Long = oracle4Long.assertPostReconcileInvariants({
        twin: twinBreach4Long,
        store: store4Long,
        watchdog,
        config,
        initialEquityUsd: 10_000,
      });
      assert.ok(
        v4Long.some(
          (v) =>
            v.code === 'INV_03_SLOT_OR_DIRECTION_OVERFLOW' &&
            v.message.includes('LONG slots (4) exceeded effectiveMaxSameDir (3)')
        ),
        `Expected INV_03 globalMaxSameDir=3 breach, got: ${JSON.stringify(v4Long)}`
      );
    } finally {
      store4Long.close();
    }

    // Breach B: intentional 3 S4B_XSEC slots in DB (breaches s4bMaxSlots=2)
    seedOpenPos('LINKUSDT', 'SHORT', 'S4B_XSEC', 18, 18.6);
    const oracle3S4b = new FormalInvariantOracle();
    const v3S4b = oracle3S4b.assertPostReconcileInvariants({
      twin,
      store,
      watchdog,
      config,
      initialEquityUsd: 10_000,
    });
    assert.ok(
      v3S4b.some(
        (v) =>
          v.code === 'INV_03_SLOT_OR_DIRECTION_OVERFLOW' &&
          v.message.includes('Sleeve S4B_XSEC DB active slots (3) exceeded cap (2)')
      ),
      `Expected INV_03 S4B sleeve cap breach, got: ${JSON.stringify(v3S4b)}`
    );
  } finally {
    store.close();
  }
});

// ============================================================================
// T5: Per-Sleeve Lifecycle (45m vs 120m TTL, 1.4R/0.4R vs 1.6R/0.6R Chandelier,
//     140h vs 120h Time-Stop) + SQLite Migration & getSleevePerfStats Isolation
// ============================================================================
test('T5 (Per-Sleeve Lifecycle + SQLite Migration & getSleevePerfStats): enforces 45m/120m TTL, 1.4R/1.6R Chandelier, 140h/120h Time-Stop on DigitalTwin and isolates sleeve/env stats', async () => {
  const t0 = Date.UTC(2026, 7, 15, 0, 0, 5);
  const twin = new BybitV5DigitalTwin({
    initialEquityUsd: 10_000,
    nowMs: t0,
    closedPnlSettlementDelayMs: 0,
    postOnlyQueueCrossBps: 3,
  });
  twin.setPriceQuote('BTCUSDT', 90_000);
  twin.setPriceQuote('ETHUSDT', 3_000);
  twin.setPriceQuote('SOLUSDT', 180);
  twin.setPriceQuote('AVAXUSDT', 40);

  const store = new SqliteStoreV7(':memory:');
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    allowDevLiveTrading: true,
    liveExecutionPermitted: true,
    bybitEnvironment: 'DEMO',
    entryOrderType: 'POST_ONLY',
    chandelierMode: 'BYBIT_LASTPRICE_TICK',
    s4bEnabled: true,
    inverseVolEnabled: false,
    cppiMode: 'OFF',
  };
  const client = new BybitV5Client({
    apiKey: twin.apiKey,
    apiSecret: twin.apiSecret,
    environment: 'DEMO',
    transport: twin.createTransport(),
    nowFn: () => twin.nowMs,
    retryDelayMs: 0,
  });
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
  const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });
  const oracle = new FormalInvariantOracle();

  try {
    // --- Part A: Per-Sleeve Limit TTL (E1 45m vs S4B 120m) ---
    const e1TtlPlace = await engine.placeOneShotPostOnlyEntry({
      signal: makeManualSignal({
        symbol: 'BTCUSDT',
        sleeve: 'E1_PURE',
        action: 'LONG',
        entryPrice: 89_000, // Resting below market 90_000 so it stays unfilled
        slPrice: 87_220,
        entryTsMs: t0 - 5_000,
      }),
      equityUsd: 10_000,
      nowMs: t0,
      postOnlyVerifyDelayMs: 0,
    });
    assert.equal(e1TtlPlace.placed, true, e1TtlPlace.reason);
    assert.equal(e1TtlPlace.order?.limitTtlMs, 45 * 60_000);

    const s4bTtlPlace = await engine.placeOneShotPostOnlyEntry({
      signal: makeManualSignal({
        symbol: 'ETHUSDT',
        sleeve: 'S4B_XSEC',
        action: 'LONG',
        entryPrice: 2_950, // Resting below market 3_000 so it stays unfilled
        slPrice: 2_861.5,
        entryTsMs: t0 - 5_000,
        limitTtlMsOverride: 120 * 60_000,
        timeStopHoursOverride: 120,
        trailROverride: 1.6,
        activationROverride: 0.6,
      }),
      equityUsd: 10_000,
      nowMs: t0,
      postOnlyVerifyDelayMs: 0,
    });
    assert.equal(s4bTtlPlace.placed, true, s4bTtlPlace.reason);
    assert.equal(s4bTtlPlace.order?.limitTtlMs, 120 * 60_000);

    // At +46m: E1 MUST expire (LIMIT_TTL_45M_EXPIRED), S4B MUST stay alive!
    twin.nowMs = t0 + 46 * 60_000;
    const rec46m = await watchdog.reconcileOnce({ nowMs: twin.nowMs });
    assert.ok(rec46m.expiredOrderIds.includes(e1TtlPlace.order!.orderLinkId));
    assert.equal(rec46m.expiredOrderIds.includes(s4bTtlPlace.order!.orderLinkId), false);
    const e1OrderAfter46 = store.getOrderByLinkId(e1TtlPlace.order!.orderLinkId);
    const s4bOrderAfter46 = store.getOrderByLinkId(s4bTtlPlace.order!.orderLinkId);
    assert.equal(e1OrderAfter46?.status, 'EXPIRED');
    assert.equal(e1OrderAfter46?.cancelReason, 'LIMIT_TTL_45M_EXPIRED');
    assert.equal(s4bOrderAfter46?.status, 'PENDING_LIMIT');

    // At +60m: S4B MUST STILL be alive!
    twin.nowMs = t0 + 60 * 60_000;
    await watchdog.reconcileOnce({ nowMs: twin.nowMs });
    assert.equal(store.getOrderByLinkId(s4bTtlPlace.order!.orderLinkId)?.status, 'PENDING_LIMIT');

    // At +121m: S4B MUST expire (LIMIT_TTL_120M_EXPIRED) and cancel on Twin!
    twin.nowMs = t0 + 121 * 60_000;
    const rec121m = await watchdog.reconcileOnce({ nowMs: twin.nowMs });
    assert.ok(rec121m.expiredOrderIds.includes(s4bTtlPlace.order!.orderLinkId));
    const s4bOrderAfter121 = store.getOrderByLinkId(s4bTtlPlace.order!.orderLinkId);
    assert.equal(s4bOrderAfter121?.status, 'EXPIRED');
    assert.equal(s4bOrderAfter121?.cancelReason, 'LIMIT_TTL_120M_EXPIRED');
    const twinS4bOrd = twin.orders.get(twin.orderIdByLinkId.get(s4bTtlPlace.order!.orderLinkId)!);
    assert.equal(twinS4bOrd?.orderStatus, 'Cancelled');

    // --- Part B: Per-Sleeve Chandelier (1.4R/0.4R vs 1.6R/0.6R) & Time-Stop (140h vs 120h) ---
    const tFillBase = t0 + 125 * 60_000;
    twin.nowMs = tFillBase;

    const e1PosPlace = await engine.placeOneShotPostOnlyEntry({
      signal: makeManualSignal({
        symbol: 'SOLUSDT',
        sleeve: 'E1_PURE',
        action: 'LONG',
        entryPrice: 180.0,
        slPrice: 176.4, // slDist = 3.6 (2.0%)
        entryTsMs: tFillBase - 5_000,
      }),
      equityUsd: 10_000,
      nowMs: tFillBase,
      postOnlyVerifyDelayMs: 0,
    });
    assert.equal(e1PosPlace.placed, true, e1PosPlace.reason);

    const s4bPosPlace = await engine.placeOneShotPostOnlyEntry({
      signal: makeManualSignal({
        symbol: 'AVAXUSDT',
        sleeve: 'S4B_XSEC',
        action: 'LONG',
        entryPrice: 40.0,
        slPrice: 38.8, // slDist = 1.2 (3.0%)
        entryTsMs: tFillBase - 5_000,
        limitTtlMsOverride: 120 * 60_000,
        timeStopHoursOverride: 120,
        trailROverride: 1.6,
        activationROverride: 0.6,
      }),
      equityUsd: 10_000,
      nowMs: tFillBase,
      postOnlyVerifyDelayMs: 0,
    });
    assert.equal(s4bPosPlace.placed, true, s4bPosPlace.reason);

    // Cross both orders on DigitalTwin to trigger Maker fills
    twin.nowMs = tFillBase + 10_000;
    twin.stepPriceTick('SOLUSDT', 179.8, 179.8);
    twin.stepPriceTick('AVAXUSDT', 39.9, 39.9);
    // Bring quotes back to entry prices so activePrice is strictly above LastPrice
    twin.setPriceQuote('SOLUSDT', 180.0, 180.0);
    twin.setPriceQuote('AVAXUSDT', 40.0, 40.0);

    const tAdopted = tFillBase + 20_000;
    twin.nowMs = tAdopted;
    const recAdopt = await watchdog.reconcileOnce({ nowMs: tAdopted });
    assert.equal(recAdopt.warnings.length, 0);
    assert.equal(recAdopt.filledOrderIds.length, 2);

    const twinSol = twin.positions.get('SOLUSDT');
    const twinAvax = twin.positions.get('AVAXUSDT');
    assert.ok(twinSol && twinAvax, 'Both positions must be open on DigitalTwin');

    const solSpec = await engine.resolveInstrumentSpec('SOLUSDT');
    const avaxSpec = await engine.resolveInstrumentSpec('AVAXUSDT');
    const solTick = resolveTickSize(solSpec, 180.0);
    const avaxTick = resolveTickSize(avaxSpec, 40.0);

    // ExecutionEngineV7 deliberately preserves structural Swing16/ATR SL distance (180-176.4=3.6, 40-38.8=1.2) on BBO clamp
    const expectedE1SlDist = Math.abs(180.0 - 176.4);
    const expectedS4bSlDist = Math.abs(40.0 - 38.8);
    const expectedE1Trail = roundToTick(1.4 * expectedE1SlDist, solTick);
    const expectedE1Act = roundToTick(e1PosPlace.order!.limitPrice + 0.4 * expectedE1SlDist, solTick);
    const expectedS4bTrail = roundToTick(1.6 * expectedS4bSlDist, avaxTick);
    const expectedS4bAct = roundToTick(s4bPosPlace.order!.limitPrice + 0.6 * expectedS4bSlDist, avaxTick);

    assert.ok(
      Math.abs(twinSol.trailingStop - expectedE1Trail) <= solTick + 1e-6,
      `E1 SOL trailingStop=${twinSol.trailingStop} expected=${expectedE1Trail} (1.4R)`
    );
    assert.ok(
      twinSol.activePrice !== null && Math.abs(twinSol.activePrice - expectedE1Act) <= solTick + 1e-6,
      `E1 SOL activePrice=${twinSol.activePrice} expected=${expectedE1Act} (+0.4R)`
    );
    assert.ok(
      Math.abs(twinAvax.trailingStop - expectedS4bTrail) <= avaxTick + 1e-6,
      `S4B AVAX trailingStop=${twinAvax.trailingStop} expected=${expectedS4bTrail} (1.6R)`
    );
    assert.ok(
      twinAvax.activePrice !== null &&
        Math.abs(twinAvax.activePrice - expectedS4bAct) <= avaxTick + 1e-6,
      `S4B AVAX activePrice=${twinAvax.activePrice} expected=${expectedS4bAct} (+0.6R)`
    );

    // Advance to +120h + 10s -> S4B AVAX MUST close with TIME_STOP_120H, E1 SOL MUST stay OPEN!
    twin.nowMs = tAdopted + 120 * ONE_HOUR_MS + 10_000;
    const rec120h = await watchdog.reconcileOnce({ nowMs: twin.nowMs });
    assert.equal(rec120h.closedPositionIds.length, 1);
    const closedAt120 = store.getClosedPositions(10, 'AUTO_LIVE', 'DEMO');
    const avaxClosed = closedAt120.find((p) => p.symbol === 'AVAXUSDT');
    assert.ok(avaxClosed, 'S4B AVAXUSDT must close at 120h');
    assert.equal(avaxClosed.sleeve, 'S4B_XSEC');
    assert.equal(avaxClosed.closeReason, 'TIME_STOP_120H');
    assert.equal(twin.positions.has('AVAXUSDT'), false);
    assert.equal(twin.positions.has('SOLUSDT'), true, 'E1 SOLUSDT must remain OPEN at 120h');
    assert.equal(store.getOpenPositions('AUTO_LIVE', 'DEMO').length, 1);

    // Advance to +140h + 10s -> E1 SOL MUST now close with TIME_STOP_140H!
    twin.nowMs = tAdopted + 140 * ONE_HOUR_MS + 10_000;
    const rec140h = await watchdog.reconcileOnce({ nowMs: twin.nowMs });
    assert.equal(rec140h.closedPositionIds.length, 1);
    const solClosed = store
      .getClosedPositions(10, 'AUTO_LIVE', 'DEMO')
      .find((p) => p.symbol === 'SOLUSDT');
    assert.ok(solClosed, 'E1 SOLUSDT must close at 140h');
    assert.equal(solClosed.sleeve, 'E1_PURE');
    assert.equal(solClosed.closeReason, 'TIME_STOP_140H');
    assert.equal(twin.positions.size, 0);

    // Exact $0.00 conservation & 0 invariant violations across full lifecycle
    const violations = oracle.assertPostReconcileInvariants({
      twin,
      store,
      watchdog,
      config,
      initialEquityUsd: 10_000,
      checkExactPnlConservation: true,
    });
    assert.deepEqual(violations, []);

    // --- Part C: getSleevePerfStats Separation + Strict DEMO vs MAINNET vs SHADOW Isolation ---
    // Seed distinct rows in MAINNET and SHADOW into the same SQLite store to verify strict isolation
    const insertCustomClosed = (p: {
      id: string;
      sleeve: SleeveId;
      mode: 'AUTO_LIVE' | 'SHADOW';
      bybitEnv: 'DEMO' | 'MAINNET' | 'ALL';
      trueR: number;
      pnl: number;
    }) => {
      const ord: OrderRecord = {
        id: `ord_${p.id}`,
        orderLinkId: `v7-${p.id}`,
        bybitOrderId: `by_${p.id}`,
        signalId: `sig_${p.id}`,
        sleeve: p.sleeve,
        symbol: 'LINKUSDT',
        side: 'LONG',
        qty: 10,
        limitPrice: 15,
        slPrice: 14.5,
        trailingStopDist: 0.7,
        activationPrice: 15.2,
        riskUsd: 5,
        slDistPct: 3.33,
        mode: p.mode,
        bybitEnv: p.bybitEnv,
        status: 'FILLED',
        createdAtMs: t0,
        updatedAtMs: t0,
        filledAtMs: t0,
        fillPrice: 15,
        cancelReason: null,
      };
      store.insertOrder(ord);
      store.insertPosition({
        id: `pos_${p.id}`,
        orderLinkId: `v7-${p.id}`,
        signalId: `sig_${p.id}`,
        sleeve: p.sleeve,
        symbol: 'LINKUSDT',
        side: 'LONG',
        qty: 10,
        entryPrice: 15,
        slPrice: 14.5,
        trailingStopDist: 0.7,
        activationPrice: 15.2,
        riskUsd: 5,
        slDistPct: 3.33,
        leverage: 5,
        marginMode: 'ISOLATED_MARGIN',
        mode: p.mode,
        bybitEnv: p.bybitEnv,
        status: 'CLOSED',
        openedAtMs: t0,
        closedAtMs: t0 + ONE_HOUR_MS,
        exitPrice: 16,
        realisedPnlUsd: p.pnl,
        feesUsd: 0.1,
        fundingUsd: 0,
        trueR: p.trueR,
        closeReason: 'TIME_STOP_120H',
        hardwareStopVerified: true,
      });
    };

    insertCustomClosed({
      id: 'mn_e1_win',
      sleeve: 'E1_PURE',
      mode: 'AUTO_LIVE',
      bybitEnv: 'MAINNET',
      trueR: 2.5,
      pnl: 250,
    });
    insertCustomClosed({
      id: 'mn_s4b_loss',
      sleeve: 'S4B_XSEC',
      mode: 'AUTO_LIVE',
      bybitEnv: 'MAINNET',
      trueR: -1.0,
      pnl: -100,
    });
    insertCustomClosed({
      id: 'sh_s4b_win',
      sleeve: 'S4B_XSEC',
      mode: 'SHADOW',
      bybitEnv: 'ALL',
      trueR: 3.0,
      pnl: 300,
    });

    const demoStats = store.getSleevePerfStats('AUTO_LIVE', 'DEMO');
    assert.equal(demoStats.E1_PURE.closedCount, 1);
    assert.equal(demoStats.E1_PURE.filledOrdersCount, 1);
    assert.equal(demoStats.E1_PURE.expiredOrdersCount, 1);
    assert.equal(demoStats.E1_PURE.fillRatePct, 50.0);
    assert.equal(demoStats.S4B_XSEC.closedCount, 1);
    assert.equal(demoStats.S4B_XSEC.filledOrdersCount, 1);
    assert.equal(demoStats.S4B_XSEC.expiredOrdersCount, 1);
    assert.equal(demoStats.S4B_XSEC.fillRatePct, 50.0);

    const mainnetStats = store.getSleevePerfStats('AUTO_LIVE', 'MAINNET');
    assert.equal(mainnetStats.E1_PURE.closedCount, 1);
    assert.equal(mainnetStats.E1_PURE.winCount, 1);
    assert.equal(mainnetStats.E1_PURE.winRatePct, 100.0);
    assert.equal(mainnetStats.E1_PURE.totalTrueR, 2.5);
    assert.equal(mainnetStats.E1_PURE.realisedPnlUsd, 250);
    assert.equal(mainnetStats.S4B_XSEC.closedCount, 1);
    assert.equal(mainnetStats.S4B_XSEC.winCount, 0);
    assert.equal(mainnetStats.S4B_XSEC.winRatePct, 0);
    assert.equal(mainnetStats.S4B_XSEC.totalTrueR, -1.0);
    assert.equal(mainnetStats.S4B_XSEC.realisedPnlUsd, -100);

    const shadowStats = store.getSleevePerfStats('SHADOW');
    assert.equal(shadowStats.E1_PURE.closedCount, 0);
    assert.equal(shadowStats.S4B_XSEC.closedCount, 1);
    assert.equal(shadowStats.S4B_XSEC.totalTrueR, 3.0);
    assert.equal(shadowStats.S4B_XSEC.realisedPnlUsd, 300);
  } finally {
    store.close();
  }

  // --- Part D: Idempotent SQLite v7.0 -> v7.1 Schema Migration ---
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-v71-migrate-'));
  const legacyDbPath = path.join(tmpDir, 'legacy_v70.sqlite');
  try {
    const legacyDb = new DatabaseSync(legacyDbPath);
    legacyDb.exec(`
      CREATE TABLE orders (
        id TEXT PRIMARY KEY,
        order_link_id TEXT NOT NULL UNIQUE,
        bybit_order_id TEXT,
        signal_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        qty REAL NOT NULL,
        limit_price REAL NOT NULL,
        sl_price REAL NOT NULL,
        trailing_stop_dist REAL NOT NULL,
        activation_price REAL NOT NULL,
        risk_usd REAL NOT NULL,
        sl_dist_pct REAL NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        filled_at_ms INTEGER,
        fill_price REAL,
        cancel_reason TEXT
      );
      CREATE TABLE positions (
        id TEXT PRIMARY KEY,
        order_link_id TEXT NOT NULL UNIQUE,
        signal_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        qty REAL NOT NULL,
        entry_price REAL NOT NULL,
        sl_price REAL NOT NULL,
        trailing_stop_dist REAL NOT NULL,
        activation_price REAL NOT NULL,
        risk_usd REAL NOT NULL,
        sl_dist_pct REAL NOT NULL,
        leverage REAL NOT NULL,
        margin_mode TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        opened_at_ms INTEGER NOT NULL,
        closed_at_ms INTEGER,
        exit_price REAL,
        realised_pnl_usd REAL,
        fees_usd REAL NOT NULL DEFAULT 0,
        funding_usd REAL NOT NULL DEFAULT 0,
        true_r REAL,
        close_reason TEXT,
        hardware_stop_verified INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO orders VALUES (
        'ord_leg', 'v7-leg', 'by1', 'sig_leg', 'BTCUSDT', 'LONG', 0.01, 90000, 88200,
        2520, 90720, 18, 2.0, 'SHADOW', 'PENDING_LIMIT', 1764000000000, 1764000000000, NULL, NULL, NULL
      );
      INSERT INTO positions VALUES (
        'pos_leg', 'v7-leg-p', 'sig_leg_p', 'ETHUSDT', 'LONG', 0.5, 3000, 2940,
        84, 3024, 30, 2.0, 5, 'ISOLATED_MARGIN', 'SHADOW', 'OPEN', 1764000000000,
        NULL, NULL, NULL, 0, 0, NULL, NULL, 1
      );
    `);
    legacyDb.close();

    const migrated = new SqliteStoreV7(legacyDbPath);
    try {
      const migratedOrder = migrated.getOrderByLinkId('v7-leg');
      assert.equal(migratedOrder?.sleeve, 'E1_PURE');
      assert.equal(migratedOrder?.limitTtlMs, 45 * 60_000);
      assert.equal(migratedOrder?.timeStopHours, 140);
      assert.equal(migratedOrder?.trailR, 1.4);
      assert.equal(migratedOrder?.activationR, 0.4);

      const migratedPos = migrated.getOpenPositions('SHADOW')[0];
      assert.equal(migratedPos?.sleeve, 'E1_PURE');
      assert.equal(migratedPos?.timeStopHours, 140);
      assert.equal(migratedPos?.trailR, 1.4);
      assert.equal(migratedPos?.activationR, 0.4);

      const migStats = migrated.getSleevePerfStats('SHADOW');
      assert.equal(migStats.E1_PURE.openCount, 1);
      assert.equal(migStats.E1_PURE.pendingCount, 1);
      assert.equal(migStats.S4B_XSEC.openCount, 0);
    } finally {
      migrated.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// T6: Full-Stack Dual-Sleeve Time-Machine Replay (40 symbols, E1 + S4B + GUARD-2 + InvVol + CPPI)
// ============================================================================
test('T6 (Full-Stack Dual-Sleeve Replay): 40-symbol multi-day replay with E1 + S4B + InvVol + CPPI=STD + GUARD-2 completes with 0 invariant violations, <$0.05 drift, and both sleeves active', async () => {
  const baseOpenMs = Date.UTC(2026, 7, 1, 0, 0, 0);
  const totalBars = 792; // 33 days (576h warmup >= EMA480 + 9 days replay across multiple 00:00 UTC rebalances)
  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const fundingBySymbol = new Map<string, Map<number, number>>();

  const startMs = baseOpenMs + 600 * ONE_HOUR_MS; // Aug 26 00:00 UTC
  const endMs = baseOpenMs + (totalBars - 2) * ONE_HOUR_MS;

  APEX_V7_UNIVERSE.forEach((sym, idx) => {
    let bars: OhlcvBar[];
    if (idx < 10) {
      // MAJ10 symbols generate genuine E1_PURE Hidden Bullish Divergences + Chandelier pullbacks
      bars = buildHiddenBullSeries1h({
        count: totalBars,
        startTsMs: baseOpenMs,
        basePrice: 100 + idx * 15,
        phaseOffset: idx * 5,
        volume: 150_000 + idx * 10_000,
      });
    } else if (idx >= 36 && idx <= 39) {
      // Dedicated S4B momentum leaders with controlled volatility (SL <= 4.5%) and 0.45% wicks so limit (close - 0.2*ATR) fills cleanly
      bars = buildTrendSeries1h({
        count: totalBars,
        startTsMs: baseOpenMs,
        basePrice: 40 + (idx - 35) * 12,
        hourlyReturn: 0.0022 + (idx - 36) * 0.00015,
        wickFrac: 0.0045,
        volume: 200_000,
      });
    } else {
      // Moderate steady uptrend keeps ALL40 breadth >= 0.70
      bars = buildTrendSeries1h({
        count: totalBars,
        startTsMs: baseOpenMs,
        basePrice: 25 + idx * 4,
        hourlyReturn: 0.0004 + (idx % 6) * 0.00005,
        wickFrac: 0.004,
        volume: 100_000,
      });
    }
    bars1hBySymbol.set(sym, bars);

    // Deterministic 8h funding schedule (normal +1bp, with one +4bp spike on BTCUSDT to exercise GUARD-2 live!)
    const fMap = new Map<number, number>();
    for (let ts = startMs; ts <= endMs; ts += 8 * ONE_HOUR_MS) {
      const spike = sym === 'BTCUSDT' && ts === startMs + 24 * ONE_HOUR_MS;
      fMap.set(ts, spike ? 0.0004 : 0.0001);
    }
    fundingBySymbol.set(sym, fMap);
  });

  const res = await runFullStackReplay({
    symbols: APEX_V7_UNIVERSE,
    bars1hBySymbol,
    fundingBySymbol,
    startMs,
    endMs,
    initialEquityUsd: 10_000,
    lastPriceWickBps: 15,
    passBarsDirectlyToScan: true,
    configOverrides: {
      executionMode: 'AUTO_LIVE',
      entryOrderType: 'POST_ONLY',
      chandelierMode: 'BYBIT_LASTPRICE_TICK',
      breadthMode: 'ALL40_40PCT',
      riskPct: 0.75,
      s4bRiskPct: 0.75,
      s4bEnabled: true,
      s4bAllowLong: true,
      e1MaxPitRank: 0,
      maxOpenSlots: 5,
      maxSameDir: 3,
      e1MaxSlots: 3,
      e1MaxSameDir: 2,
      s4bMaxSlots: 2,
      s4bMaxSameDir: 2,
      inverseVolEnabled: true,
      cppiMode: 'STD',
      e1AdverseFundingVetoBps: 2.0,
      s4bMaxSlPct: 4.5,
    },
    twinOptions: {
      closedPnlSettlementDelayMs: 1_000,
      postOnlyQueueCrossBps: 3,
      exitStopSlippageBps: 3,
    },
  });

  assert.deepEqual(
    res.violations,
    [],
    `Expected 0 invariant violations across INV_01..INV_10, got: ${JSON.stringify(res.violations)}`
  );
  assert.ok(
    res.walletDbDriftUsd < 0.05,
    `Expected wallet/DB conservation drift < $0.05, got $${res.walletDbDriftUsd.toFixed(4)}`
  );
  assert.ok(res.sleeveStats, 'Expected sleeveStats to be populated in FullStackReplayResult');
  assert.ok(
    res.sleeveStats.E1_PURE.closedCount >= 1,
    `Expected >= 1 E1_PURE closed trade in Dual-Sleeve replay, got ${res.sleeveStats.E1_PURE.closedCount}`
  );
  assert.ok(
    res.sleeveStats.S4B_XSEC.closedCount >= 1,
    `Expected >= 1 S4B_XSEC closed trade in Dual-Sleeve replay, got ${res.sleeveStats.S4B_XSEC.closedCount}`
  );
  assert.equal(
    res.totalTrades,
    res.sleeveStats.E1_PURE.closedCount + res.sleeveStats.S4B_XSEC.closedCount
  );
});
