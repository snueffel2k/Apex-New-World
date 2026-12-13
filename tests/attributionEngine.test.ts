import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_RUNTIME_CONFIG } from '../src/server/config/runtimeConfig.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import {
  buildGateScorecard,
  classifyGateReason,
  computeStopSlippageBps,
  createMissedFillPhantomFromOrder,
  createMissedFillPhantomFromSignal,
  createPhantomFromSignal,
  evaluateLiveDrift,
  formatWeeklyQuantReportText,
  selectPrimaryGate,
  stepPhantomTrade,
} from '../src/server/quant/attributionEngine.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import type { OhlcvBar, PositionRecord, PureSignalV7, SleevePerfStats } from '../src/shared/types.ts';

function makeSignal(overrides: Partial<PureSignalV7> = {}): PureSignalV7 {
  return {
    id: 'BTCUSDT_1740000000000_H-BULL',
    sleeve: 'E1_PURE',
    symbol: 'BTCUSDT',
    action: 'LONG',
    setupName: 'H-BULL',
    entryTsMs: 1_740_000_000_000,
    signalBarIndex: 100,
    pivotBarIndex: 98,
    entryPrice: 100,
    swing16SlPrice: 98,
    slDistPct: 2.0,
    rawSlPrice: 98,
    atr14: 1.0,
    wt1: 30,
    wt2: 28,
    htfTrend: 'BULL',
    htfAdx: 25,
    adx14: 22,
    divBars: 10,
    londonBlocked: false,
    volume30dUsd: 1_000_000_000,
    passesE1Pure: false,
    rejectReasons: ['LONDON_SWEEP_WINDOW'],
    ...overrides,
  };
}

function makeClosedPos(
  id: string,
  sleeve: 'E1_PURE' | 'S4B_XSEC',
  trueR: number,
  fundingUsd = -0.05
): PositionRecord {
  return {
    id,
    orderLinkId: `v7-${id}`,
    signalId: `sig-${id}`,
    sleeve,
    symbol: 'BTCUSDT',
    side: 'LONG',
    qty: 1,
    entryPrice: 100,
    slPrice: 98,
    trailingStopDist: 2.8,
    activationPrice: 100.8,
    trailR: sleeve === 'S4B_XSEC' ? 1.6 : 1.4,
    activationR: sleeve === 'S4B_XSEC' ? 0.6 : 0.4,
    timeStopHours: sleeve === 'S4B_XSEC' ? 120 : 140,
    riskUsd: 10,
    slDistPct: 2,
    leverage: 10,
    marginMode: 'ISOLATED_MARGIN',
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    status: 'CLOSED',
    openedAtMs: 1_740_000_000_000,
    closedAtMs: 1_740_010_000_000,
    exitPrice: 100 + trueR * 2,
    realisedPnlUsd: trueR * 10,
    feesUsd: 0.08,
    fundingUsd,
    trueR,
    closeReason: trueR > 0 ? 'CHANDELIER_1.4R' : 'STOP_LOSS',
    hardwareStopVerified: true,
  };
}

function makeSleeveStats(filled: number, expired: number): Record<'E1_PURE' | 'S4B_XSEC', SleevePerfStats> {
  const rate = filled + expired > 0 ? Number(((filled / (filled + expired)) * 100).toFixed(1)) : null;
  const base = (sleeve: 'E1_PURE' | 'S4B_XSEC'): SleevePerfStats => ({
    sleeve,
    openCount: 0,
    pendingCount: 0,
    closedCount: 0,
    winCount: 0,
    winRatePct: null,
    totalTrueR: 0,
    realisedPnlUsd: 0,
    filledOrdersCount: sleeve === 'E1_PURE' ? filled : 0,
    expiredOrdersCount: sleeve === 'E1_PURE' ? expired : 0,
    fillRatePct: sleeve === 'E1_PURE' ? rate : null,
  });
  return { E1_PURE: base('E1_PURE'), S4B_XSEC: base('S4B_XSEC') };
}

test('Feature 3: Gate classification & pipeline precedence are deterministic', () => {
  assert.equal(classifyGateReason('E1_PURE', 'HTF_TREND_BEAR_NEQ_BULL'), 'E1_HTF_TREND');
  assert.equal(classifyGateReason('S4B_XSEC', 'HTF_TREND_NEUTRAL_NEQ_LONG'), 'S4B_HTF_TREND');
  assert.equal(classifyGateReason('E1_PURE', 'GUARD2_ADVERSE_FUNDING_VETO_2.50BP'), 'E1_GUARD2_FUNDING');
  assert.equal(classifyGateReason('S4B_XSEC', 'GUARD2_S4B_WIDE_SL_5.20PCT'), 'S4B_GUARD2_MAX_SL');
  assert.equal(
    classifyGateReason('E1_PURE', 'PORTFOLIO_GUARD: BTCUSDT already has an open position'),
    'PORTFOLIO_SYMBOL_LOCK'
  );
  assert.equal(
    classifyGateReason('E1_PURE', 'PORTFOLIO_GUARD: max same-direction LONG slots reached (3/3)'),
    'PORTFOLIO_SAME_DIR'
  );

  const primary = selectPrimaryGate('E1_PURE', ['LONDON_SWEEP_WINDOW', 'HTF_TREND_BEAR_NEQ_BULL']);
  assert.equal(primary.gateKey, 'E1_HTF_TREND');
  assert.equal(primary.singleGate, false);
});

test('Feature 3: Phantom simulator enforces 2bp PostOnly queue-cross, same-bar SL anti-mirage, Chandelier and Time-Stop', () => {
  const t0 = Date.UTC(2026, 2, 1, 0, 0, 0);
  const sig = makeSignal({ entryTsMs: t0, entryPrice: 100, swing16SlPrice: 98 });
  const ph = createPhantomFromSignal({
    signal: sig,
    reasons: ['LONDON_SWEEP_WINDOW'],
    mode: 'SHADOW',
    config: DEFAULT_RUNTIME_CONFIG,
    nowMs: t0,
  });
  assert.ok(ph);

  // 1. Bar touches 99.99 (only 1 bp below 100 -> must NOT fill; requires <= 99.98 = 2 bp cross!)
  const barMiss: OhlcvBar = { open_time: t0, open: 100.1, high: 100.5, low: 99.99, close: 100.2, volume: 100 };
  const afterMiss = stepPhantomTrade(ph, [barMiss], t0 + ONE_HOUR_MS);
  assert.equal(afterMiss.updated.status, 'EXPIRED');
  assert.equal(afterMiss.updated.trueR, 0);

  // 2. Bar fills (low=99.95 <= 99.98) AND crashes through SL=98 on same bar -> anti-mirage immediate STOP_LOSS!
  const barCrash: OhlcvBar = { open_time: t0, open: 100.1, high: 100.2, low: 97.5, close: 98.5, volume: 100 };
  const afterCrash = stepPhantomTrade(ph, [barCrash], t0 + ONE_HOUR_MS);
  assert.equal(afterCrash.updated.status, 'CLOSED');
  assert.equal(afterCrash.updated.closeReason, 'STOP_LOSS');
  assert.ok((afterCrash.updated.trueR ?? 0) < -1.0);

  // 3. Incremental multi-step fill -> rally -> Chandelier profit lock (+1.4R trail from peak)
  const barFill: OhlcvBar = { open_time: t0, open: 100.1, high: 100.4, low: 99.9, close: 100.2, volume: 100 };
  const step1 = stepPhantomTrade(ph, [barFill], t0 + ONE_HOUR_MS);
  assert.equal(step1.updated.status, 'OPEN');

  const barRally: OhlcvBar = { open_time: t0 + ONE_HOUR_MS, open: 100.2, high: 106.0, low: 100.1, close: 105.5, volume: 100 };
  const step2 = stepPhantomTrade(step1.updated, [barFill, barRally], t0 + 2 * ONE_HOUR_MS);
  assert.equal(step2.updated.status, 'OPEN');
  assert.equal(step2.updated.trailingActive, true);
  // Peak 106 - 1.4*2 = 103.2
  assert.ok(Math.abs(step2.updated.currentStop - 103.2) < 1e-6);

  const barPullback: OhlcvBar = { open_time: t0 + 2 * ONE_HOUR_MS, open: 105.0, high: 105.2, low: 102.5, close: 103.0, volume: 100 };
  const step3 = stepPhantomTrade(step2.updated, [barFill, barRally, barPullback], t0 + 3 * ONE_HOUR_MS);
  assert.equal(step3.updated.status, 'CLOSED');
  assert.equal(step3.updated.closeReason, 'CHANDELIER_1.4R');
  assert.ok((step3.updated.trueR ?? 0) > 1.5);
});

test('Feature 3: SQLite phantom_trades enforces mode/env isolation and 180d rollup pruning without losing R history', () => {
  const store = new SqliteStoreV7(':memory:');
  try {
    const oldTs = Date.UTC(2025, 0, 10, 0, 0, 0);
    const nowTs = Date.UTC(2026, 0, 10, 0, 0, 0);
    const makeClosedPhantom = (idx: number, mode: 'SHADOW' | 'AUTO_LIVE', env: 'ALL' | 'DEMO' | 'MAINNET', trueR: number) => ({
      ...createPhantomFromSignal({
        signal: makeSignal({ id: `sig_${mode}_${env}_${idx}`, entryTsMs: oldTs + idx * ONE_HOUR_MS }),
        reasons: ['GUARD2_ADVERSE_FUNDING_VETO_2.40BP'],
        mode,
        bybitEnv: env === 'ALL' ? undefined : env,
        config: DEFAULT_RUNTIME_CONFIG,
        nowMs: oldTs,
      })!,
      status: 'CLOSED' as const,
      openedAtMs: oldTs + ONE_HOUR_MS,
      closedAtMs: oldTs + 5 * ONE_HOUR_MS,
      exitPrice: 98,
      trueR,
      closeReason: 'STOP_LOSS',
      updatedAtMs: oldTs + 5 * ONE_HOUR_MS,
    });

    store.insertPhantomTradesBatch([
      makeClosedPhantom(1, 'AUTO_LIVE', 'DEMO', -1.0),
      makeClosedPhantom(2, 'AUTO_LIVE', 'DEMO', -0.5),
      makeClosedPhantom(3, 'AUTO_LIVE', 'MAINNET', +2.0),
      makeClosedPhantom(4, 'SHADOW', 'ALL', -1.0),
    ]);

    // Check strict env isolation before prune
    const demoBefore = buildGateScorecard(store.getPhantomGateAggregates('AUTO_LIVE', 'DEMO'));
    assert.equal(demoBefore.length, 1);
    assert.equal(demoBefore[0].closedCount, 2);
    assert.equal(demoBefore[0].savedR, 1.5);

    const mainnetBefore = buildGateScorecard(store.getPhantomGateAggregates('AUTO_LIVE', 'MAINNET'));
    assert.equal(mainnetBefore[0].closedCount, 1);
    assert.equal(mainnetBefore[0].savedR, -2.0);

    // Prune raw rows older than 180d -> folded into phantom_gate_rollups
    const pruned = store.pruneOldPhantomTrades(nowTs - 180 * 24 * ONE_HOUR_MS, nowTs);
    assert.equal(pruned, 4);
    assert.equal(store.getRecentPhantomTrades(50, 'AUTO_LIVE', 'DEMO').length, 0);

    // Gate scorecard totals MUST remain 100% conserved after pruning!
    const demoAfter = buildGateScorecard(store.getPhantomGateAggregates('AUTO_LIVE', 'DEMO'));
    assert.equal(demoAfter.length, 1);
    assert.equal(demoAfter[0].closedCount, 2);
    assert.equal(demoAfter[0].savedR, 1.5);
  } finally {
    store.close();
  }
});

test('Feature 3: 2-Tier Drift Monitor prevents small-N false alarms while catching execution-physics drift immediately', () => {
  // 1. Small N = 15 with -0.35R avg -> MUST still be IN_BAND (p05 at N=15 is -0.452R!)
  const smallDrawdown = Array.from({ length: 15 }, (_, i) => makeClosedPos(`e1_${i}`, 'E1_PURE', -0.35, -0.02));
  const rep1 = evaluateLiveDrift({
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    closedPositions: smallDrawdown,
    filledOrders: Array.from({ length: 15 }, () => ({ side: 'LONG' as const, sleeve: 'E1_PURE' as const, limitPrice: 100, fillPrice: 100 })),
    sleeveStats: makeSleeveStats(14, 1),
    accountingMatchedCount: 15,
    accountingFallbackCount: 0,
  });
  const e1Rep1 = rep1.sleeves.find((s) => s.scope === 'E1_PURE')!;
  assert.equal(e1Rep1.status, 'IN_BAND');
  assert.equal(rep1.overallStatus, 'OK');

  // 2. N = 20 with severe -0.60R -> WATCH (NOT DRIFT_ALERT because N < 50!)
  const smallSevere = Array.from({ length: 20 }, (_, i) => makeClosedPos(`e1s_${i}`, 'E1_PURE', -0.6, -0.02));
  const rep2 = evaluateLiveDrift({
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    closedPositions: smallSevere,
    filledOrders: Array.from({ length: 20 }, () => ({ side: 'LONG' as const, sleeve: 'E1_PURE' as const, limitPrice: 100, fillPrice: 100 })),
    sleeveStats: makeSleeveStats(19, 1),
    accountingMatchedCount: 20,
    accountingFallbackCount: 0,
  });
  assert.equal(rep2.sleeves.find((s) => s.scope === 'E1_PURE')!.status, 'WATCH');

  // 3. N = 60 with -0.30R (below p05=-0.190R) -> DRIFT_ALERT!
  const largeDrift = Array.from({ length: 60 }, (_, i) => makeClosedPos(`e1l_${i}`, 'E1_PURE', -0.3, -0.02));
  const rep3 = evaluateLiveDrift({
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    closedPositions: largeDrift,
    filledOrders: Array.from({ length: 15 }, () => ({ side: 'LONG' as const, sleeve: 'E1_PURE' as const, limitPrice: 100, fillPrice: 100.12 })), // +12 bp slippage -> Tier 1 ALERT!
    sleeveStats: makeSleeveStats(6, 6), // 50% fill rate -> Tier 1 ALERT!
    accountingMatchedCount: 4,
    accountingFallbackCount: 2, // 66.7% match -> Tier 1 ALERT!
  });
  assert.equal(rep3.sleeves.find((s) => s.scope === 'E1_PURE')!.status, 'DRIFT_ALERT');
  assert.equal(rep3.executionPhysics.find((c) => c.id === 'fill_rate')!.severity, 'ALERT');
  assert.equal(rep3.executionPhysics.find((c) => c.id === 'entry_slippage')!.severity, 'ALERT');
  assert.equal(rep3.executionPhysics.find((c) => c.id === 'accounting_match')!.severity, 'ALERT');
  assert.equal(rep3.overallStatus, 'ALERT');

  const text = formatWeeklyQuantReportText({ driftReport: rep3, gateScorecard: [] });
  assert.ok(text.includes('DRIFT_ALERT'));
  assert.ok(text.includes('Execution-Physik'));
});

test('Track 1 Regression: Missed-fill phantoms, winner_miss_rate, computeStopSlippageBps & stop_slippage check', () => {
  const t0 = Date.UTC(2026, 11, 1, 10, 0, 0);
  // 1. INV_09 guard: AUTO_LIVE missed-fill phantom without explicit bybitEnv must return null
  const invalidLive = createMissedFillPhantomFromOrder({
    order: {
      signalId: 'BTCUSDT_1_H-BULL',
      orderLinkId: 'v7-d_BTCUSDT_1',
      sleeve: 'E1_PURE',
      symbol: 'BTCUSDT',
      side: 'LONG',
      limitPrice: 100,
      slPrice: 98,
      createdAtMs: t0 + 25_000,
      mode: 'AUTO_LIVE',
      bybitEnv: 'ALL',
    },
    gateKey: 'EXEC_POSTONLY_EXPIRED',
    detail: 'LIMIT_TTL_45M_EXPIRED',
    nowMs: t0 + 46 * 60_000,
  });
  assert.equal(invalidLive, null);

  // 2. Missed-fill order starts OPEN at signal/order hour and steps causally to CLOSED on 1h bars
  const missedExpired = createMissedFillPhantomFromOrder({
    order: {
      signalId: 'BTCUSDT_1_H-BULL',
      orderLinkId: 'v7-d_BTCUSDT_1',
      sleeve: 'E1_PURE',
      symbol: 'BTCUSDT',
      side: 'LONG',
      limitPrice: 100,
      slPrice: 98,
      trailR: 1.4,
      activationR: 0.4,
      limitTtlMs: 45 * 60_000,
      timeStopHours: 140,
      createdAtMs: t0 + 25_000,
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
    },
    bybitEnv: 'DEMO',
    gateKey: 'EXEC_POSTONLY_EXPIRED',
    detail: 'LIMIT_TTL_45M_EXPIRED',
    nowMs: t0 + 46 * 60_000,
  });
  assert.ok(missedExpired);
  assert.equal(missedExpired.status, 'OPEN');
  assert.equal(missedExpired.openedAtMs, t0);
  assert.equal(missedExpired.lastBarOpenMs, null);
  assert.equal(missedExpired.bybitEnv, 'DEMO');

  const bars: OhlcvBar[] = [
    { open_time: t0, open: 100.1, high: 103.5, low: 99.5, close: 103.0, volume: 100 }, // peak 103.5 -> trail = 100.7
    { open_time: t0 + ONE_HOUR_MS, open: 103.0, high: 103.1, low: 100.2, close: 100.4, volume: 100 }, // hits 100.7 trail!
  ];
  const stepped = stepPhantomTrade(missedExpired, bars, t0 + 2 * ONE_HOUR_MS + 10_000);
  assert.equal(stepped.changed, true);
  assert.equal(stepped.updated.status, 'CLOSED');
  assert.ok((stepped.updated.trueR ?? 0) > 0.25);

  const missedRejected = createMissedFillPhantomFromSignal({
    signal: makeSignal({ entryTsMs: t0 }),
    mode: 'SHADOW',
    gateKey: 'EXEC_POSTONLY_REJECTED',
    detail: 'POST_ONLY_REJECTED_AFTER_3_ATTEMPTS',
    config: DEFAULT_RUNTIME_CONFIG,
    nowMs: t0 + 25_000,
  });
  assert.ok(missedRejected);
  assert.equal(missedRejected.status, 'OPEN');
  assert.equal(missedRejected.bybitEnv, 'ALL');

  assert.equal(classifyGateReason('E1_PURE', 'LIMIT_TTL_45M_EXPIRED'), 'EXEC_POSTONLY_EXPIRED');
  assert.equal(classifyGateReason('E1_PURE', 'POST_ONLY_REJECTED_AFTER_3_ATTEMPTS'), 'EXEC_POSTONLY_REJECTED');

  // 3. Winner-Miss Rate thresholds: <= 12% OK, > 12% WARN, > 15% ALERT
  const tenWins = Array.from({ length: 10 }, (_, i) => makeClosedPos(`w_${i}`, 'E1_PURE', 1.2, -0.01));
  const twelveWins = Array.from({ length: 12 }, (_, i) => makeClosedPos(`w2_${i}`, 'E1_PURE', 1.2, -0.01));
  const eightWins = Array.from({ length: 8 }, (_, i) => makeClosedPos(`w3_${i}`, 'E1_PURE', 1.2, -0.01));

  const missOk = evaluateLiveDrift({
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    closedPositions: tenWins,
    filledOrders: [],
    sleeveStats: makeSleeveStats(10, 1),
    accountingMatchedCount: 10,
    accountingFallbackCount: 0,
    missedFillStats: { closedCount: 1, winCount: 1, sumTrueR: 1.0 }, // 1 / 11 = 9.1% -> OK
  });
  assert.equal(missOk.executionPhysics.find((c) => c.id === 'winner_miss_rate')?.severity, 'OK');

  const missWarn = evaluateLiveDrift({
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    closedPositions: twelveWins,
    filledOrders: [],
    sleeveStats: makeSleeveStats(12, 2),
    accountingMatchedCount: 12,
    accountingFallbackCount: 0,
    missedFillStats: { closedCount: 2, winCount: 2, sumTrueR: 2.0 }, // 2 / 14 = 14.3% -> WARN
  });
  assert.equal(missWarn.executionPhysics.find((c) => c.id === 'winner_miss_rate')?.severity, 'WARN');

  const missAlert = evaluateLiveDrift({
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    closedPositions: eightWins,
    filledOrders: [],
    sleeveStats: makeSleeveStats(8, 2),
    accountingMatchedCount: 8,
    accountingFallbackCount: 0,
    missedFillStats: { closedCount: 2, winCount: 2, sumTrueR: 2.0 }, // 2 / 10 = 20.0% -> ALERT
  });
  assert.equal(missAlert.executionPhysics.find((c) => c.id === 'winner_miss_rate')?.severity, 'ALERT');

  // 4. Stop-slippage calculation & Tier-1 Median/P95 thresholds
  assert.equal(computeStopSlippageBps('LONG', 100, 99.8, 'STOP_LOSS'), 20);
  assert.equal(computeStopSlippageBps('LONG', 100, 100.1, 'CHANDELIER_1_4R'), -10);
  assert.equal(computeStopSlippageBps('SHORT', 100, 100.2, 'STOP_LOSS'), 20);
  assert.equal(computeStopSlippageBps('LONG', 100, 95, 'TIME_STOP_140H'), null);

  const shadowRep = evaluateLiveDrift({
    mode: 'SHADOW',
    closedPositions: tenWins,
    filledOrders: [],
    sleeveStats: makeSleeveStats(10, 0),
    accountingMatchedCount: 0,
    accountingFallbackCount: 0,
  });
  assert.equal(shadowRep.executionPhysics.find((c) => c.id === 'stop_slippage')?.severity, 'OK');
  assert.equal(shadowRep.executionPhysics.find((c) => c.id === 'stop_slippage')?.actualFormatted, 'N/A (Shadow)');

  const withStopSlips = (slips: number[]) =>
    slips.map((s, i) => ({ ...makeClosedPos(`sl_${i}`, 'E1_PURE', -1.0, -0.01), stopSlippageBps: s }));

  const slipOk = evaluateLiveDrift({
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    closedPositions: withStopSlips([2, 4, 5, 6, 8]),
    filledOrders: [],
    sleeveStats: makeSleeveStats(5, 0),
    accountingMatchedCount: 5,
    accountingFallbackCount: 0,
  });
  assert.equal(slipOk.executionPhysics.find((c) => c.id === 'stop_slippage')?.severity, 'OK');

  const slipMedAlert = evaluateLiveDrift({
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    closedPositions: withStopSlips([5, 8, 12, 14, 15]), // Med 12 > 10 -> ALERT
    filledOrders: [],
    sleeveStats: makeSleeveStats(5, 0),
    accountingMatchedCount: 5,
    accountingFallbackCount: 0,
  });
  assert.equal(slipMedAlert.executionPhysics.find((c) => c.id === 'stop_slippage')?.severity, 'ALERT');

  const slipP95Alert = evaluateLiveDrift({
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    closedPositions: withStopSlips([1, 2, 3, 4, 40]), // Med 3, P95 40 > 35 -> ALERT
    filledOrders: [],
    sleeveStats: makeSleeveStats(5, 0),
    accountingMatchedCount: 5,
    accountingFallbackCount: 0,
  });
  assert.equal(slipP95Alert.executionPhysics.find((c) => c.id === 'stop_slippage')?.severity, 'ALERT');
});

test('Sleeve-split live telemetry: getMissedFillStatsBySleeve env isolation & per-sleeve Winner-Miss / Stop-Slippage', () => {
  const store = new SqliteStoreV7(':memory:');
  const baseTs = Date.UTC(2026, 11, 1, 12, 0, 0);

  try {
    const mkMissed = (
      id: string,
      sleeve: 'E1_PURE' | 'S4B_XSEC',
      mode: 'AUTO_LIVE' | 'SHADOW',
      bybitEnv: 'DEMO' | 'ALL',
      trueR: number
    ) => ({
      ...createMissedFillPhantomFromOrder({
        order: {
          signalId: `sig-${id}`,
          orderLinkId: `v7-${id}`,
          sleeve,
          symbol: sleeve === 'E1_PURE' ? 'BTCUSDT' : 'SOLUSDT',
          side: 'LONG',
          limitPrice: 100,
          slPrice: 98,
          trailR: sleeve === 'S4B_XSEC' ? 1.6 : 1.4,
          activationR: sleeve === 'S4B_XSEC' ? 0.6 : 0.4,
          limitTtlMs: (sleeve === 'S4B_XSEC' ? 120 : 45) * 60_000,
          timeStopHours: sleeve === 'S4B_XSEC' ? 120 : 140,
          createdAtMs: baseTs + 25_000,
          mode,
          bybitEnv,
        },
        bybitEnv: bybitEnv === 'ALL' ? undefined : bybitEnv,
        gateKey: 'EXEC_POSTONLY_EXPIRED',
        detail: 'LIMIT_TTL_EXPIRED',
        nowMs: baseTs + 46 * 60_000,
      })!,
      id,
      status: 'CLOSED' as const,
      openedAtMs: baseTs,
      closedAtMs: baseTs + 4 * ONE_HOUR_MS,
      lastBarOpenMs: baseTs + 3 * ONE_HOUR_MS,
      extremePrice: trueR > 0 ? 105 : 100,
      trailingActive: trueR > 0,
      currentStop: trueR > 0 ? 102.2 : 98,
      fillPrice: 100,
      exitPrice: trueR > 0 ? 102.2 : 98,
      trueR,
      closeReason: trueR > 0 ? 'CHANDELIER' : 'STOP_LOSS',
      updatedAtMs: baseTs + 4 * ONE_HOUR_MS,
    });

    store.insertPhantomTradesBatch([
      // AUTO_LIVE DEMO: E1_PURE has 2 missed wins / 3 closed; S4B_XSEC has 1 missed win / 2 closed
      mkMissed('ph-e1-w1', 'E1_PURE', 'AUTO_LIVE', 'DEMO', 1.5),
      mkMissed('ph-e1-w2', 'E1_PURE', 'AUTO_LIVE', 'DEMO', 0.8),
      mkMissed('ph-e1-l1', 'E1_PURE', 'AUTO_LIVE', 'DEMO', -1.0),
      mkMissed('ph-s4b-w1', 'S4B_XSEC', 'AUTO_LIVE', 'DEMO', 2.0),
      mkMissed('ph-s4b-l1', 'S4B_XSEC', 'AUTO_LIVE', 'DEMO', -1.0),
      // SHADOW row must NEVER leak into AUTO_LIVE DEMO
      mkMissed('ph-shadow-leak', 'S4B_XSEC', 'SHADOW', 'ALL', 5.0),
    ]);

    const bySleeve = store.getMissedFillStatsBySleeve('AUTO_LIVE', 'DEMO');
    assert.deepEqual(bySleeve.E1_PURE, { closedCount: 3, winCount: 2, sumTrueR: 1.3 });
    assert.deepEqual(bySleeve.S4B_XSEC, { closedCount: 2, winCount: 1, sumTrueR: 1.0 });

    const closedPositions: PositionRecord[] = [
      // E1_PURE: 4 live wins (missed 2 -> W-Miss = 2/6 = 33.3%), 1 live loss (missed 1 -> L-Miss = 1/2 = 50%), slips [2, 4, 8, 12, 20] -> Med 8, P95 20
      { ...makeClosedPos('e1-1', 'E1_PURE', 1.2), stopSlippageBps: 2 },
      { ...makeClosedPos('e1-2', 'E1_PURE', 1.1), stopSlippageBps: 4 },
      { ...makeClosedPos('e1-3', 'E1_PURE', 0.9), stopSlippageBps: 8 },
      { ...makeClosedPos('e1-4', 'E1_PURE', 2.1), stopSlippageBps: 12 },
      { ...makeClosedPos('e1-5', 'E1_PURE', -1.0), stopSlippageBps: 20 },
      // S4B_XSEC: 9 live wins (missed 1 -> W-Miss = 1/10 = 10.0%), 1 live loss (missed 1 -> L-Miss = 1/2 = 50%), slips [-1, 3, 5] -> Med 3, P95 5
      { ...makeClosedPos('s4b-1', 'S4B_XSEC', 1.0), stopSlippageBps: -1 },
      { ...makeClosedPos('s4b-2', 'S4B_XSEC', 1.4), stopSlippageBps: 3 },
      { ...makeClosedPos('s4b-3', 'S4B_XSEC', -1.0), stopSlippageBps: 5 },
      { ...makeClosedPos('s4b-4', 'S4B_XSEC', 0.7), stopSlippageBps: null },
      { ...makeClosedPos('s4b-5', 'S4B_XSEC', 1.8), stopSlippageBps: null },
      { ...makeClosedPos('s4b-6', 'S4B_XSEC', 0.5), stopSlippageBps: null },
      { ...makeClosedPos('s4b-7', 'S4B_XSEC', 2.2), stopSlippageBps: null },
      { ...makeClosedPos('s4b-8', 'S4B_XSEC', 0.6), stopSlippageBps: null },
      { ...makeClosedPos('s4b-9', 'S4B_XSEC', 1.1), stopSlippageBps: null },
      { ...makeClosedPos('s4b-10', 'S4B_XSEC', 1.3), stopSlippageBps: null },
    ];

    const driftReport = evaluateLiveDrift({
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
      closedPositions,
      filledOrders: [],
      sleeveStats: makeSleeveStats(15, 2),
      accountingMatchedCount: 15,
      accountingFallbackCount: 0,
      missedFillStatsBySleeve: bySleeve,
    });

    const allRow = driftReport.sleeves.find((s) => s.scope === 'ALL')!;
    const e1Row = driftReport.sleeves.find((s) => s.scope === 'E1_PURE')!;
    const s4bRow = driftReport.sleeves.find((s) => s.scope === 'S4B_XSEC')!;

    // Global ALL: 3 missed wins / 16 potential wins = 18.8% -> ALERT
    assert.equal(allRow.missedWinsCount, 3);
    assert.equal(allRow.potentialWinsCount, 16);
    assert.equal(allRow.winnerMissRatePct, 18.8);
    assert.equal(driftReport.executionPhysics.find((c) => c.id === 'winner_miss_rate')?.severity, 'ALERT');

    // E1_PURE split
    assert.equal(e1Row.missedWinsCount, 2);
    assert.equal(e1Row.potentialWinsCount, 6);
    assert.equal(e1Row.winnerMissRatePct, 33.3);
    assert.equal(e1Row.loserMissRatePct, 50);
    assert.equal(e1Row.stopSlippageSampleSize, 5);
    assert.equal(e1Row.stopSlippageMedianBps, 8);
    assert.equal(e1Row.stopSlippageP95Bps, 20);

    // S4B_XSEC split
    assert.equal(s4bRow.missedWinsCount, 1);
    assert.equal(s4bRow.potentialWinsCount, 10);
    assert.equal(s4bRow.winnerMissRatePct, 10);
    assert.equal(s4bRow.stopSlippageSampleSize, 3);
    assert.equal(s4bRow.stopSlippageMedianBps, 3);
    assert.equal(s4bRow.stopSlippageP95Bps, 5);

    const text = formatWeeklyQuantReportText({ driftReport, gateScorecard: [] });
    assert.ok(text.includes('W-Miss 33.3% (2/6)'));
    assert.ok(text.includes('Stop-Slip Med +8.0/P95 +20.0bp (N=5)'));
    assert.ok(text.includes('W-Miss 10.0% (1/10)'));
  } finally {
    store.close();
  }
});

