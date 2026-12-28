import test from 'node:test';
import assert from 'node:assert/strict';

import type { OhlcvBar } from '../src/shared/types.ts';
import { APEX_V7_UNIVERSE, MAJ10_SYMBOLS } from '../src/shared/universe.ts';
import {
  clampAdverseFundingVetoBps,
  clampHtfAdxThreshold,
  clampHtfSuperTrendFactor,
  clampRiskPct,
  clampS4bMaxSlPct,
  clampS4bRebalanceUtcHour,
  DEFAULT_RUNTIME_CONFIG,
  isLiveExecutionPermitted,
  loadRuntimeConfigFromEnv,
  normalizeCppiMode,
  resolveBybitEnvironment,
} from '../src/server/config/runtimeConfig.ts';
import {
  computeAtrSeries,
  computeDmiAdxSeries,
  computeEmaSeries,
  computeSmaSeries,
  computeSuperTrendSeries,
  computeTrueRangeSeries,
  computeWaveTrendSeries,
  computeWilderRmaSeries,
} from '../src/server/quant/indicators.ts';
import { isLondonSweepWindowUtc, scanPureSensorV7 } from '../src/server/quant/pureSensorV7.ts';
import {
  BREADTH_MIN_QUORUM_ALL40,
  BREADTH_MIN_QUORUM_MAJ10,
  computeCausalBreadthSnapshot,
  passesBreadthGate,
} from '../src/server/quant/breadthEngine.ts';
import {
  createMacroEvent,
  DEFAULT_MACRO_EVENTS_UTC,
  evaluateMacroStandDown,
  loadMacroEventsFromEnv,
} from '../src/server/quant/macroStandDown.ts';
import { ONE_HOUR_MS, FOUR_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';

function buildDeterministicBars(params: {
  count: number;
  startTsMs: number;
  intervalMs: number;
  basePrice: number;
  amplitude: number;
  phaseShift?: number;
  trendSlope?: number;
}): OhlcvBar[] {
  const bars: OhlcvBar[] = [];
  const phase = params.phaseShift ?? 0;
  const slope = params.trendSlope ?? 0;
  for (let i = 0; i < params.count; i++) {
    const wave =
      Math.sin((i + phase) * 0.28) * params.amplitude +
      Math.sin((i + phase) * 0.09) * (params.amplitude * 0.65);
    const drift = i * slope;
    const prevCenter =
      i === 0
        ? params.basePrice + wave
        : bars[i - 1].close;
    const close = Math.max(1, params.basePrice + drift + wave);
    const open = prevCenter;
    const spread = Math.max(0.2, params.amplitude * 0.22);
    const high = Math.max(open, close) + spread * (1 + Math.abs(Math.cos(i * 0.41)));
    const low = Math.max(0.5, Math.min(open, close) - spread * (1 + Math.abs(Math.sin(i * 0.37))));
    bars.push({
      open_time: params.startTsMs + i * params.intervalMs,
      open: Number(open.toFixed(4)),
      high: Number(high.toFixed(4)),
      low: Number(low.toFixed(4)),
      close: Number(close.toFixed(4)),
      volume: 1000 + (i % 17) * 125,
    });
  }
  return bars;
}

test('Universe & RuntimeConfig defaults, fail-closed BYBIT_ENV, and liveExecutionPermitted match Apex v7 specification', () => {
  assert.equal(APEX_V7_UNIVERSE.length, 40);
  assert.equal(new Set(APEX_V7_UNIVERSE).size, 40);

  assert.equal(MAJ10_SYMBOLS.length, 10);
  for (const sym of MAJ10_SYMBOLS) {
    assert.ok(APEX_V7_UNIVERSE.includes(sym), `MAJ10 symbol ${sym} missing from APEX_V7_UNIVERSE`);
  }

  // Verify DEFAULT_RUNTIME_CONFIG directly matches v7.2 H3_EQUAL_RISK Dual-Sleeve + GUARD-2 specification
  assert.equal(DEFAULT_RUNTIME_CONFIG.riskPct, 0.5);
  assert.equal(DEFAULT_RUNTIME_CONFIG.s4bRiskPct, 0.5);
  assert.equal(DEFAULT_RUNTIME_CONFIG.maxRiskPct, 2.5);
  assert.equal(DEFAULT_RUNTIME_CONFIG.maxOpenSlots, 5);
  assert.equal(DEFAULT_RUNTIME_CONFIG.maxSameDir, 3);
  assert.equal(DEFAULT_RUNTIME_CONFIG.e1MaxSlots, 3);
  assert.equal(DEFAULT_RUNTIME_CONFIG.e1MaxSameDir, 2);
  assert.equal(DEFAULT_RUNTIME_CONFIG.s4bMaxSlots, 2);
  assert.equal(DEFAULT_RUNTIME_CONFIG.s4bMaxSameDir, 2);
  assert.equal(DEFAULT_RUNTIME_CONFIG.s4bEnabled, true);
  assert.equal(DEFAULT_RUNTIME_CONFIG.s4bAllowLong, false);
  assert.equal(DEFAULT_RUNTIME_CONFIG.e1MaxPitRank, 15);
  assert.equal(DEFAULT_RUNTIME_CONFIG.chandelierMode, 'BAR_1H_MARK');
  assert.equal(DEFAULT_RUNTIME_CONFIG.s4bRebalanceUtcHour, 0);
  assert.equal(DEFAULT_RUNTIME_CONFIG.limitTtlMs, 45 * 60_000);
  assert.equal(DEFAULT_RUNTIME_CONFIG.s4bLimitTtlMs, 60 * 60_000);
  assert.equal(DEFAULT_RUNTIME_CONFIG.timeStopHours, 140);
  assert.equal(DEFAULT_RUNTIME_CONFIG.s4bTimeStopHours, 120);
  assert.equal(DEFAULT_RUNTIME_CONFIG.trailR, 1.4);
  assert.equal(DEFAULT_RUNTIME_CONFIG.activationR, 0.4);
  assert.equal(DEFAULT_RUNTIME_CONFIG.s4bTrailR, 1.6);
  assert.equal(DEFAULT_RUNTIME_CONFIG.s4bActivationR, 0.6);
  assert.equal(DEFAULT_RUNTIME_CONFIG.inverseVolEnabled, false);
  assert.equal(DEFAULT_RUNTIME_CONFIG.cppiMode, 'OFF');
  assert.equal(DEFAULT_RUNTIME_CONFIG.e1AdverseFundingVetoBps, 2.0);
  assert.equal(DEFAULT_RUNTIME_CONFIG.s4bMaxSlPct, 4.5);
  assert.equal(DEFAULT_RUNTIME_CONFIG.s4bRolloverEnabled, true);
  assert.equal(DEFAULT_RUNTIME_CONFIG.dynamicFundingSqueezeVetoEnabled, true);
  assert.equal(DEFAULT_RUNTIME_CONFIG.pitUniverseRotationEnabled, true);
  assert.equal(DEFAULT_RUNTIME_CONFIG.s4bPriorityAt00Utc, true);

  const cfg = loadRuntimeConfigFromEnv({});
  assert.equal(cfg.executionMode, 'SHADOW');
  assert.equal(cfg.liveExecutionPermitted, false);
  assert.equal(cfg.bybitEnvironment, 'TESTNET');
  assert.equal(cfg.riskPct, 0.5);
  assert.equal(cfg.s4bRiskPct, 0.5);
  assert.equal(cfg.maxRiskPct, 2.5);
  assert.equal(cfg.breadthMode, 'ALL40_40PCT');
  assert.equal(cfg.s4bEnabled, true);
  assert.equal(cfg.s4bAllowLong, false);
  assert.equal(cfg.e1MaxPitRank, 15);
  assert.equal(cfg.chandelierMode, 'BAR_1H_MARK');
  assert.equal(cfg.maxOpenSlots, 5);
  assert.equal(cfg.maxSameDir, 3);
  assert.equal(cfg.e1MaxSlots, 3);
  assert.equal(cfg.e1MaxSameDir, 2);
  assert.equal(cfg.s4bMaxSlots, 2);
  assert.equal(cfg.s4bMaxSameDir, 2);
  assert.equal(cfg.limitTtlMs, 45 * 60_000);
  assert.equal(cfg.s4bLimitTtlMs, 60 * 60_000);
  assert.equal(cfg.timeStopHours, 140);
  assert.equal(cfg.s4bTimeStopHours, 120);
  assert.equal(cfg.trailR, 1.4);
  assert.equal(cfg.activationR, 0.4);
  assert.equal(cfg.s4bTrailR, 1.6);
  assert.equal(cfg.s4bActivationR, 0.6);
  assert.equal(cfg.inverseVolEnabled, false);
  assert.equal(cfg.cppiMode, 'OFF');
  assert.equal(cfg.e1AdverseFundingVetoBps, 2.0);
  assert.equal(cfg.s4bMaxSlPct, 4.5);
  assert.equal(cfg.rolling24hLossCapR, -4.0);
  assert.equal(cfg.maxEquityDdPct, 25.0);
  assert.equal(cfg.htfSuperTrendFactor, 2.5);
  assert.equal(cfg.htfAdxThreshold, 20.0);
  assert.equal(cfg.s4bRolloverEnabled, true);
  assert.equal(cfg.dynamicFundingSqueezeVetoEnabled, true);
  assert.equal(cfg.pitUniverseRotationEnabled, true);
  assert.equal(cfg.s4bPriorityAt00Utc, true);

  // P0-7: Fail-closed on typo in BYBIT_ENV
  assert.throws(() => resolveBybitEnvironment({ BYBIT_ENV: 'BYBIT_DEMO' }), /Invalid BYBIT_ENV/);
  assert.throws(() => resolveBybitEnvironment({ BYBIT_ENV: 'DEV' }), /Invalid BYBIT_ENV/);
  assert.equal(resolveBybitEnvironment({ BYBIT_ENV: 'demo', BYBIT_TESTNET: 'false' }), 'DEMO');
  assert.equal(resolveBybitEnvironment({ BYBIT_ENV: 'MAINNET' }), 'MAINNET');
  assert.equal(resolveBybitEnvironment({ BYBIT_TESTNET: 'true' }), 'TESTNET');
  assert.equal(resolveBybitEnvironment({ BYBIT_TESTNET: 'false' }), 'MAINNET');

  // P0-8: liveExecutionPermitted requires NODE_ENV=production or ALLOW_DEV_LIVE_TRADING=true
  assert.equal(isLiveExecutionPermitted({ NODE_ENV: 'development', ALLOW_DEV_LIVE_TRADING: 'false' }), false);
  assert.equal(isLiveExecutionPermitted({ NODE_ENV: 'production', ALLOW_DEV_LIVE_TRADING: 'false' }), true);
  assert.equal(isLiveExecutionPermitted({ NODE_ENV: 'development', ALLOW_DEV_LIVE_TRADING: 'true' }), true);

  const devBlocked = loadRuntimeConfigFromEnv({
    NODE_ENV: 'development',
    EXECUTION_MODE: 'AUTO_LIVE',
    ALLOW_DEV_LIVE_TRADING: 'false',
  });
  assert.equal(devBlocked.executionMode, 'SHADOW');

  const prodAllowed = loadRuntimeConfigFromEnv({
    NODE_ENV: 'production',
    EXECUTION_MODE: 'AUTO_LIVE',
    ALLOW_DEV_LIVE_TRADING: 'false',
    BYBIT_ENV: 'DEMO',
    S4B_ENABLED: 'false',
    S4B_RISK_PCT: '1.1',
    INVERSE_VOL_ENABLED: 'false',
    CPPI_MODE: 'STD',
    E1_ADVERSE_FUNDING_VETO_BPS: '3.5',
    S4B_MAX_SL_PCT: '5.0',
  });
  assert.equal(prodAllowed.executionMode, 'AUTO_LIVE');
  assert.equal(prodAllowed.liveExecutionPermitted, true);
  assert.equal(prodAllowed.bybitEnvironment, 'DEMO');
  assert.equal(prodAllowed.s4bEnabled, false);
  assert.equal(prodAllowed.s4bRiskPct, 1.1);
  assert.equal(prodAllowed.inverseVolEnabled, false);
  assert.equal(prodAllowed.cppiMode, 'STD');
  assert.equal(prodAllowed.e1AdverseFundingVetoBps, 3.5);
  assert.equal(prodAllowed.s4bMaxSlPct, 5.0);

  assert.equal(clampRiskPct(5.0), 2.5);
  assert.equal(clampRiskPct(0.01), 0.1);
  assert.equal(clampRiskPct(1.5), 1.5);
  assert.equal(clampHtfSuperTrendFactor(99), 10);
  assert.equal(clampHtfSuperTrendFactor(-1), 2.5);
  assert.equal(clampHtfAdxThreshold(100), 60);
  assert.equal(clampAdverseFundingVetoBps(0), 0);
  assert.equal(clampAdverseFundingVetoBps(0.1), 0.5);
  assert.equal(clampAdverseFundingVetoBps(50), 25.0);
  assert.equal(clampS4bMaxSlPct(0), 0);
  assert.equal(clampS4bMaxSlPct(1.0), 2.0);
  assert.equal(clampS4bMaxSlPct(12.0), 8.0);
  assert.equal(clampS4bRebalanceUtcHour(25), 23);
  assert.equal(clampS4bRebalanceUtcHour(-3), 0);
  assert.equal(normalizeCppiMode('std'), 'STD');
  assert.equal(normalizeCppiMode('invalid'), 'OFF');
});

test('isLondonSweepWindowUtc matches exact Mon-Fri 07:00-12:59 UTC boundaries', () => {
  const cases: Array<[number, boolean]> = [
    [Date.UTC(2026, 10, 23, 6, 59, 59), false], // Mon 06:59:59 UTC
    [Date.UTC(2026, 10, 23, 7, 0, 0), true],    // Mon 07:00:00 UTC
    [Date.UTC(2026, 10, 23, 12, 59, 59), true], // Mon 12:59:59 UTC
    [Date.UTC(2026, 10, 23, 13, 0, 0), false],  // Mon 13:00:00 UTC
    [Date.UTC(2026, 10, 27, 10, 0, 0), true],  // Fri 10:00:00 UTC
    [Date.UTC(2026, 10, 28, 10, 0, 0), false], // Sat 10:00:00 UTC
    [Date.UTC(2026, 10, 29, 10, 0, 0), false], // Sun 10:00:00 UTC
  ];

  for (const [ts, expected] of cases) {
    assert.equal(isLondonSweepWindowUtc(ts), expected);
  }
});

test('macroStandDown enforces GATE-01 -60m/+30m window, covers full 2027 calendar, and supports MACRO_EVENTS_JSON', () => {
  const cpiTs = '2026-12-10T13:30:00Z';
  const events = [createMacroEvent('CPI', cpiTs, 'US CPI')];
  const baseMs = Date.parse(cpiTs);

  assert.equal(evaluateMacroStandDown(baseMs - 61 * 60_000, events).active, false);
  assert.equal(evaluateMacroStandDown(baseMs - 60 * 60_000, events).active, true);
  assert.equal(evaluateMacroStandDown(baseMs, events).active, true);
  assert.equal(evaluateMacroStandDown(baseMs + 30 * 60_000, events).active, true);
  assert.equal(evaluateMacroStandDown(baseMs + 31 * 60_000, events).active, false);

  // Full 2027 calendar present beyond Jan 2027
  assert.ok(DEFAULT_MACRO_EVENTS_UTC.length >= 30);
  const nov2027Fomc = evaluateMacroStandDown(Date.UTC(2027, 10, 17, 19, 0, 0), DEFAULT_MACRO_EVENTS_UTC);
  assert.equal(nov2027Fomc.active, true);
  assert.equal(nov2027Fomc.currentEvent?.type, 'FOMC');

  // Schedule expiration detection
  const expiredCheck = evaluateMacroStandDown(Date.UTC(2028, 5, 1, 0, 0, 0), DEFAULT_MACRO_EVENTS_UTC);
  assert.equal(expiredCheck.scheduleExpired, true);

  // Env JSON override
  const envEvents = loadMacroEventsFromEnv(
    JSON.stringify([{ type: 'CPI', isoUtc: '2028-01-12T13:30:00Z', label: '2028 CPI' }])
  );
  assert.ok(envEvents.some((e) => e.label === '2028 CPI'));
});

test('Indicators, pureSensorV7, and breadthEngine produce deterministic causal values and enforce minimum quorum', () => {
  // 1. Exact textbook series checks on small known sequences
  const sma = computeSmaSeries([1, 2, 3, 4, 5], 3);
  assert.ok(Number.isNaN(sma[0]) && Number.isNaN(sma[1]));
  assert.deepEqual(sma.slice(2), [2, 3, 4]);

  const ema = computeEmaSeries([10, 11, 12, 13], 3);
  assert.equal(ema[2], 11); // SMA seed of [10, 11, 12]
  assert.equal(ema[3], 12); // alpha=0.5 -> 0.5*13 + 0.5*11

  const rma = computeWilderRmaSeries([10, 11, 12, 15], 3);
  assert.equal(rma[2], 11);
  assert.ok(Math.abs(rma[3] - (11 * 2 + 15) / 3) < 1e-12);

  // 2. Deterministic synthetic 1000-bar 1h & 250-bar 4h series (no external DB needed)
  const startMs = Date.UTC(2026, 7, 1, 0, 0, 0);
  const bars1h = buildDeterministicBars({
    count: 1000,
    startTsMs: startMs,
    intervalMs: ONE_HOUR_MS,
    basePrice: 50_000,
    amplitude: 900,
    trendSlope: 6,
  });
  const bars4h = buildDeterministicBars({
    count: 250,
    startTsMs: startMs,
    intervalMs: FOUR_HOUR_MS,
    basePrice: 50_000,
    amplitude: 1200,
    trendSlope: 24,
  });

  const tr = computeTrueRangeSeries(bars1h);
  const atr14 = computeAtrSeries(bars1h, 14);
  const dmi = computeDmiAdxSeries(bars1h, 14, 14);
  const st = computeSuperTrendSeries(bars4h, 2.5, 10);
  const wt = computeWaveTrendSeries(bars1h, 10, 21);

  assert.equal(tr.length, 1000);
  assert.ok(Number.isFinite(atr14[999]) && atr14[999] > 0);
  assert.ok(Number.isFinite(dmi.adx[999]) && dmi.adx[999] >= 0 && dmi.adx[999] <= 100);
  assert.ok(st.direction[249] === -1 || st.direction[249] === 1);
  assert.ok(Number.isFinite(wt.wt1[999]) && Number.isFinite(wt.wt2[999]));

  // Causality check: appending an unclosed/future bar cannot change earlier signal values
  const signalsBase = scanPureSensorV7({
    symbol: 'BTCUSDT',
    ltfBars: bars1h.slice(0, 900),
    htfBars: bars4h.slice(0, 225),
    options: { includeRejected: true },
  });
  const signalsExtended = scanPureSensorV7({
    symbol: 'BTCUSDT',
    ltfBars: bars1h,
    htfBars: bars4h,
    options: { includeRejected: true },
  });
  assert.ok(signalsBase.length > 0);
  for (let i = 0; i < signalsBase.length; i++) {
    assert.deepEqual(signalsExtended[i], signalsBase[i], `Signal[${i}] mutated by future bars!`);
  }
  for (const sig of signalsExtended) {
    assert.ok(sig.slDistPct >= 1.0 && sig.slDistPct <= 8.0);
    if (sig.passesE1Pure) {
      assert.equal(sig.londonBlocked, false);
      assert.equal(sig.htfTrend, sig.action === 'LONG' ? 'BULL' : 'BEAR');
    }
  }

  // 3. Breadth Engine quorum enforcement (P2-2)
  const partialMap = new Map<string, OhlcvBar[]>();
  partialMap.set('BTCUSDT', bars1h);
  partialMap.set('ETHUSDT', bars1h);
  const belowQuorum = computeCausalBreadthSnapshot(partialMap, undefined, 'ALL40_40PCT');
  assert.equal(belowQuorum.all40TotalCount, 2);
  assert.equal(belowQuorum.passesLongAll40, false, 'Fail-closed when < 32 ALL40 symbols available');
  assert.equal(belowQuorum.passesShortAll40, false);
  assert.equal(belowQuorum.passesLongMaj10, false, 'Fail-closed when < 8 MAJ10 symbols available');
  assert.equal(passesBreadthGate(belowQuorum, 'LONG', 'ALL40_40PCT').passes, false);

  const fullMap = new Map<string, OhlcvBar[]>();
  APEX_V7_UNIVERSE.forEach((sym, idx) => {
    const bull = idx < 25; // 25/40 = 62.5% bull
    fullMap.set(
      sym,
      buildDeterministicBars({
        count: 600,
        startTsMs: startMs,
        intervalMs: ONE_HOUR_MS,
        basePrice: 100 + idx,
        amplitude: 2,
        trendSlope: bull ? 0.15 : -0.1,
      })
    );
  });
  const fullSnap = computeCausalBreadthSnapshot(fullMap, undefined, 'ALL40_40PCT');
  assert.equal(fullSnap.all40TotalCount, 40);
  assert.equal(fullSnap.maj10TotalCount, 10);
  assert.ok(fullSnap.all40TotalCount >= BREADTH_MIN_QUORUM_ALL40);
  assert.ok(fullSnap.maj10TotalCount >= BREADTH_MIN_QUORUM_MAJ10);
  assert.equal(fullSnap.passesLongAll40, fullSnap.all40BullShare >= 0.4);
  assert.equal(fullSnap.passesShortAll40, 1 - fullSnap.all40BullShare >= 0.4);
});
