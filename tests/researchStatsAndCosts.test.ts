import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  aggregateFourWayR,
  assertFourWayRConservation,
  classifySymbolCostTier,
  decomposePosition4WayR,
  getLegCostRate,
  getRoundTripCostBps,
} from '../src/server/research/costModel.ts';
import {
  formatSummaryJsonBounded,
  loadTrialRegister,
  MAX_SUMMARY_JSON_LINES,
  writeHandoverArtifacts,
} from '../src/server/research/handoverWriter.ts';
import {
  computeDailyCorrelationMatrix,
  computeEventClusteredStats,
  computeNeweyWestHacT,
  computePsrDsr,
  runBlockBootstrapMeanR,
} from '../src/server/research/statsV2.ts';

test('Ticket 2 Paket 3: VIP-0 tiered cost matrix & 4-way R conservation (< 1e-9) across all presets and tiers', () => {
  assert.equal(classifySymbolCostTier('BTCUSDT'), 'BTC');
  assert.equal(classifySymbolCostTier('ETHUSDT'), 'ETH_SOL');
  assert.equal(classifySymbolCostTier('SOLUSDT'), 'ETH_SOL');
  assert.equal(classifySymbolCostTier('LINKUSDT'), 'ALT_TOP15_45');

  assert.equal(getRoundTripCostBps('PHASE1A_0BP_PARITY', 'BTCUSDT'), null);
  assert.equal(getLegCostRate('PHASE1A_0BP_PARITY', 'BTCUSDT'), null);
  assert.equal(getRoundTripCostBps('C1_VIP0_BASE', 'BTCUSDT'), 12.5);
  assert.equal(getLegCostRate('C1_VIP0_BASE', 'BTCUSDT'), 0.000625);
  assert.equal(getRoundTripCostBps('C1_VIP0_BASE', 'ETHUSDT'), 15.0);
  assert.equal(getLegCostRate('C1_VIP0_BASE', 'ETHUSDT'), 0.00075);
  assert.equal(getRoundTripCostBps('C1_VIP0_BASE', 'LINKUSDT'), 24.0);
  assert.equal(getLegCostRate('C1_VIP0_BASE', 'LINKUSDT'), 0.0012);
  assert.equal(getRoundTripCostBps('C1_VIP0_STRESS', 'BTCUSDT'), 15.0);
  assert.equal(getRoundTripCostBps('C1_VIP0_STRESS', 'SOLUSDT'), 20.0);
  assert.equal(getRoundTripCostBps('C1_VIP0_STRESS', 'AVAXUSDT'), 30.0);
  assert.equal(getRoundTripCostBps('C2_POST_CASCADE', 'BTCUSDT'), 16.0);
  assert.equal(getRoundTripCostBps('C2_POST_CASCADE', 'ETHUSDT'), 22.0);
  assert.equal(getRoundTripCostBps('C2_POST_CASCADE', 'LINKUSDT'), 40.0);

  const samplePos = {
    id: 'p1',
    symbol: 'LINKUSDT',
    side: 'LONG' as const,
    qty: 100,
    entryPrice: 10,
    exitPrice: 10.5,
    riskUsd: 25,
    feesUsd: 1.5,
    fundingUsd: -0.25,
    closeReason: 'STOP_LOSS',
  };

  for (const preset of [
    'PHASE1A_0BP_PARITY',
    'C1_VIP0_BASE',
    'C1_VIP0_STRESS',
    'C2_POST_CASCADE',
  ] as const) {
    const r = decomposePosition4WayR(samplePos, preset, { nativeFeesBooked: preset !== 'PHASE1A_0BP_PARITY' });
    assert.ok(Math.abs(r.gross_price_R + r.fee_slippage_R + r.funding_R - r.net_true_R) < 1e-9);
    const agg = aggregateFourWayR([r], preset);
    assert.ok(agg.maxConservationErr < 1e-9);
  }

  assert.throws(() =>
    assertFourWayRConservation({
      gross_price_R: 1.0,
      fee_slippage_R: -0.1,
      funding_R: 0,
      net_true_R: 0.95,
    })
  );
});

test('Ticket 2 Paket 4: Newey-West HAC, PSR/DSR deflation, seeded block bootstrap, event-clustered SE, and daily correlations', () => {
  // 1. Autocorrelated positive series -> HAC SE > naive SE (smaller t-stat)
  const acSeries: number[] = [];
  let prev = 0;
  for (let i = 0; i < 120; i++) {
    const shock = Math.sin(i * 0.7) * 0.01;
    prev = 0.002 + 0.65 * (prev - 0.002) + shock;
    acSeries.push(prev);
  }
  const hac = computeNeweyWestHacT(acSeries);
  assert.ok(hac.lag >= 1);
  assert.ok(Number.isFinite(hac.tStat));
  const hacLag0 = computeNeweyWestHacT(acSeries, 0);
  assert.ok(hac.se > hacLag0.se, 'Positive autocorrelation must increase Newey-West HAC SE vs lag 0');

  // 2. PSR/DSR: K=10 must deflate DSR relative to K=1
  const dailyRet = Array.from({ length: 200 }, (_, i) => 0.002 + Math.sin(i * 1.3) * 0.012);
  const dsrK1 = computePsrDsr(dailyRet, 1);
  const dsrK10 = computePsrDsr(dailyRet, 10);
  assert.equal(dsrK1.dsr, dsrK1.psrVsZero);
  assert.ok(dsrK10.dsr < dsrK1.dsr, 'DSR must strictly decrease as trial counter K rises');

  // 3. Seeded block bootstrap is deterministic
  const bootA = runBlockBootstrapMeanR([0.2, -0.5, 1.1, 0.3, -0.2, 0.8], {
    iterations: 200,
    blockSize: 2,
    seed: 99,
  });
  const bootB = runBlockBootstrapMeanR([0.2, -0.5, 1.1, 0.3, -0.2, 0.8], {
    iterations: 200,
    blockSize: 2,
    seed: 99,
  });
  assert.deepEqual(bootA, bootB);
  assert.ok(bootA.ci95Low <= bootA.bootMean && bootA.bootMean <= bootA.ci95High);

  // 4. Event-clustered SE: 3 simultaneous events x 4 correlated trades within 48h -> G=3, N_eff=3
  const baseTs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const trades = [
    ...[0, 1, 2, 3].map((h) => ({ entryTsMs: baseTs + h * 3_600_000, netR: 1.0 })),
    ...[0, 1, 2, 3].map((h) => ({ entryTsMs: baseTs + (100 + h) * 3_600_000, netR: -0.5 })),
    ...[0, 1, 2, 3].map((h) => ({ entryTsMs: baseTs + (200 + h) * 3_600_000, netR: 0.8 })),
  ];
  const cl = computeEventClusteredStats(trades, 48);
  assert.equal(cl.totalTrades, 12);
  assert.equal(cl.distinctEvents, 3);
  assert.equal(cl.nEff, 3);
  assert.ok(cl.clusteredSe > cl.naiveSe, 'Clustered SE must exceed naive SE for identical event outcomes');

  // 5. Correlation matrix
  const corr = computeDailyCorrelationMatrix({
    PORTFOLIO: [1, -1, 2, -2],
    E1_PURE: [1, -1, 2, -2],
    S4B_SHORT: [-1, 1, -2, 2],
  });
  assert.equal(corr.PORTFOLIO.E1_PURE, 1);
  assert.equal(corr.PORTFOLIO.S4B_SHORT, -1);
});

test('Ticket 2 Paket 4 & 5: trial_register.json initialized at K=0 and handoverWriter enforces <=150 JSON lines', () => {
  const reg = loadTrialRegister('artifacts/trial_register.json');
  assert.equal(reg.K, 0);
  assert.deepEqual(reg.trials, []);
  for (const key of [
    'trial_id',
    'sleeve',
    'created_at',
    'is_neighbor_check',
    'preset',
    'status',
    'metrics',
    'dsr',
  ]) {
    assert.ok(reg.entry_schema.includes(key), `Missing trial_register schema key: ${key}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-t2-hw-'));
  try {
    const res = writeHandoverArtifacts({
      runId: 'unit_test_run',
      artifactsDir: tmpDir,
      payload: {
        run_id: 'unit_test_run',
        generated_at_iso: '2026-12-18T00:00:00Z',
        mode: 'smoke',
        multiple_testing_K: 0,
        gates: { GATE_TEST: 'PASS' },
        metrics: { big: Array.from({ length: 200 }, (_, i) => i) },
      },
      briefingMarkdown: '# Test Briefing\n\nOK.',
    });
    assert.ok(res.summaryLineCount <= MAX_SUMMARY_JSON_LINES);
    assert.equal(fs.existsSync(res.summaryJsonPath), true);
    assert.equal(fs.existsSync(res.briefingMdPath), true);
    const jsonFormatted = formatSummaryJsonBounded({
      run_id: 'x',
      generated_at_iso: '2026-12-18T00:00:00Z',
      mode: 'smoke',
      multiple_testing_K: 0,
      gates: {},
      metrics: { a: Array.from({ length: 300 }, (_, i) => ({ i })) },
    });
    assert.ok(jsonFormatted.split('\n').length <= MAX_SUMMARY_JSON_LINES);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
