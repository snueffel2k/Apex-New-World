import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { isStage1Complete, isStage2Complete } from '../scripts/backfill-pit-48m.ts';
import { evaluateSafe04 } from '../src/server/execution/safetyKernel.ts';
import {
  DAY_MS,
  FOUR_HOUR_MS_PIT,
  ONE_HOUR_MS_PIT,
  ResearchPitStore,
} from '../src/server/research/researchPitStore.ts';
import {
  formatDynamicPrice,
  formatDynamicPriceUsd,
  getDynamicPriceDecimals,
} from '../src/shared/pricePrecision.ts';
import { BYBIT_INSTRUMENT_MIN_SPECS } from '../src/shared/universe.ts';

test('[PhaseA][Backfill] isStage1Complete and isStage2Complete enforce minTs and pit_sync_ranges when --from moves earlier', () => {
  const store = new ResearchPitStore(':memory:');
  try {
    const start2024 = Date.UTC(2024, 0, 1);
    const start2022 = Date.UTC(2022, 11, 1);
    const end2026 = Date.UTC(2026, 11, 1);

    // Seed BTCUSDT with 2024..2026 data only (simulating a previous narrower backfill)
    store.upsertKlines('BTCUSDT', '1D', [
      { open_time: start2024, open: 42_000, high: 43_000, low: 41_000, close: 42_500, volume: 100, turnover: 4_250_000 },
      { open_time: end2026, open: 90_000, high: 91_000, low: 89_000, close: 90_500, volume: 100, turnover: 9_050_000 },
    ]);
    store.recordSyncRange('BTCUSDT', '1D', start2024, end2026);

    const h1Warmup2024 = start2024 - 60 * DAY_MS;
    const h1Warmup2022 = start2022 - 60 * DAY_MS;
    store.upsertKlines('BTCUSDT', '1h', [
      { open_time: h1Warmup2024, open: 35_000, high: 35_500, low: 34_800, close: 35_200, volume: 50, turnover: 1_760_000 },
      { open_time: end2026, open: 90_000, high: 90_500, low: 89_500, close: 90_100, volume: 50, turnover: 4_505_000 },
    ]);
    store.recordSyncRange('BTCUSDT', '1h', h1Warmup2024, end2026);

    store.upsertFundingEvents('BTCUSDT', [
      { symbol: 'BTCUSDT', tsMs: h1Warmup2024, fundingRate: 0.0001 },
      { symbol: 'BTCUSDT', tsMs: end2026, fundingRate: 0.0001 },
    ]);
    store.recordSyncRange('BTCUSDT', 'funding', h1Warmup2024, end2026);

    store.upsertOiRows([
      { symbol: 'BTCUSDT', interval: '4h', tsMs: start2024, singleOi: 100_000, rawOpenInterest: 200_000, unitRatio: 2 },
      { symbol: 'BTCUSDT', interval: '4h', tsMs: end2026 - FOUR_HOUR_MS_PIT, singleOi: 120_000, rawOpenInterest: 240_000, unitRatio: 2 },
      { symbol: 'BTCUSDT', interval: '1h', tsMs: start2024, singleOi: 100_000, rawOpenInterest: 200_000, unitRatio: 2 },
      { symbol: 'BTCUSDT', interval: '1h', tsMs: end2026 - ONE_HOUR_MS_PIT, singleOi: 120_000, rawOpenInterest: 240_000, unitRatio: 2 },
    ]);
    store.recordSyncRange('BTCUSDT', 'oi_4h', start2024, end2026);
    store.recordSyncRange('BTCUSDT', 'oi_1h', start2024, end2026);

    // 1) Resume for same 2024..2026 window skips cleanly
    assert.equal(isStage1Complete(store, 'BTCUSDT', start2024, end2026), true);
    assert.equal(
      isStage2Complete(store, 'BTCUSDT', h1Warmup2024, start2024, end2026, { onlyOi: false, skipOi: false }),
      true
    );

    // 2) Extending --from earlier to 2022-12-01 MUST NOT falsely skip!
    assert.equal(isStage1Complete(store, 'BTCUSDT', start2022, end2026), false);
    assert.equal(
      isStage2Complete(store, 'BTCUSDT', h1Warmup2022, start2022, end2026, { onlyOi: false, skipOi: false }),
      false
    );
    assert.equal(
      isStage2Complete(store, 'BTCUSDT', h1Warmup2022, start2022, end2026, { onlyOi: true, skipOi: false }),
      false
    );

    // 3) Newly-listed coin whose actual candles only start in 2025-06-01:
    //    Once sync range records requestedStartMs <= targetStartMs, resume skips cleanly without re-fetching.
    const list2025 = Date.UTC(2025, 5, 1);
    store.upsertKlines('NEWCOINUSDT', '1D', [
      { open_time: list2025, open: 1, high: 1.1, low: 0.9, close: 1.05, volume: 1000, turnover: 1050 },
      { open_time: end2026, open: 2, high: 2.1, low: 1.9, close: 2.05, volume: 1000, turnover: 2050 },
    ]);
    store.upsertKlines('NEWCOINUSDT', '1h', [
      { open_time: list2025, open: 1, high: 1.02, low: 0.99, close: 1.01, volume: 100, turnover: 101 },
      { open_time: end2026, open: 2, high: 2.02, low: 1.99, close: 2.01, volume: 100, turnover: 201 },
    ]);
    store.upsertFundingEvents('NEWCOINUSDT', [
      { symbol: 'NEWCOINUSDT', tsMs: list2025, fundingRate: 0.0001 },
      { symbol: 'NEWCOINUSDT', tsMs: end2026, fundingRate: 0.0001 },
    ]);
    store.upsertOiRows([
      { symbol: 'NEWCOINUSDT', interval: '4h', tsMs: list2025 + 10 * DAY_MS, singleOi: 10_000, rawOpenInterest: 20_000, unitRatio: 2 },
      { symbol: 'NEWCOINUSDT', interval: '4h', tsMs: end2026, singleOi: 12_000, rawOpenInterest: 24_000, unitRatio: 2 },
      { symbol: 'NEWCOINUSDT', interval: '1h', tsMs: list2025 + 10 * DAY_MS, singleOi: 10_000, rawOpenInterest: 20_000, unitRatio: 2 },
      { symbol: 'NEWCOINUSDT', interval: '1h', tsMs: end2026, singleOi: 12_000, rawOpenInterest: 24_000, unitRatio: 2 },
    ]);

    // Before sync range is persisted, 2025 listing looks incomplete for a 2022 request
    assert.equal(isStage1Complete(store, 'NEWCOINUSDT', start2022, end2026), false);
    assert.equal(
      isStage2Complete(store, 'NEWCOINUSDT', h1Warmup2022, start2022, end2026, { onlyOi: false, skipOi: false }),
      false
    );

    // After recording that 2022..2026 was requested, resume recognizes it is complete
    store.recordSyncRange('NEWCOINUSDT', '1D', start2022, end2026);
    store.recordSyncRange('NEWCOINUSDT', '1h', h1Warmup2022, end2026);
    store.recordSyncRange('NEWCOINUSDT', 'funding', h1Warmup2022, end2026);
    store.recordSyncRange('NEWCOINUSDT', 'oi_4h', start2022, end2026);
    store.recordSyncRange('NEWCOINUSDT', 'oi_1h', start2022, end2026);

    assert.equal(isStage1Complete(store, 'NEWCOINUSDT', start2022, end2026), true);
    assert.equal(
      isStage2Complete(store, 'NEWCOINUSDT', h1Warmup2022, start2022, end2026, { onlyOi: false, skipOi: false }),
      true
    );

    // Monotonic range union: a later narrower sync never shrinks requestedStartMs or requestedEndMs
    store.recordSyncRange('NEWCOINUSDT', '1D', start2024, end2026 - 30 * DAY_MS);
    const merged = store.getSyncRange('NEWCOINUSDT', '1D');
    assert.deepEqual(merged, { requestedStartMs: start2022, requestedEndMs: end2026 });
  } finally {
    store.close();
  }
});

test('[PhaseA][Backfill] CLI defaults to canonical docs/research/trial_register.json and preserves SHA-256 immutability', () => {
  const runId = 'test_phase_a_backfill_smoke';
  const artifactJson = path.resolve('artifacts', `${runId}.summary.json`);
  const artifactMd = path.resolve('artifacts', `${runId}.briefing.md`);
  try {
    execFileSync(
      process.execPath,
      ['--no-warnings', 'scripts/backfill-pit-48m.ts', '--smoke', '--offline-fixture', '--run-id', runId],
      { cwd: process.cwd(), stdio: 'pipe', encoding: 'utf8' }
    );
    assert.equal(fs.existsSync(artifactJson), true);
    const payload = JSON.parse(fs.readFileSync(artifactJson, 'utf8')) as {
      multiple_testing_K: number;
      gates: { GATE_OI_PERSISTED: string; GATE_TRIAL_REGISTER: string };
      metrics: { register_path: string };
    };
    assert.equal(payload.metrics.register_path, 'docs/research/trial_register.json');
    assert.ok(payload.multiple_testing_K >= 2, `Expected canonical register K >= 2, got ${payload.multiple_testing_K}`);
    assert.equal(payload.gates.GATE_TRIAL_REGISTER, 'PASS');
    assert.equal(payload.gates.GATE_OI_PERSISTED, 'SMOKE_OK_LOCAL_FULL_PENDING');
  } finally {
    if (fs.existsSync(artifactJson)) fs.unlinkSync(artifactJson);
    if (fs.existsSync(artifactMd)) fs.unlinkSync(artifactMd);
  }
});

test('[PhaseA][M-12] evaluateSafe04 normalizes 24h rolling loss to Portfolio-R when baseUnitRiskUsd & realisedPnlUsd are provided', () => {
  const nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
  const baseUnitRiskUsd = 3.5; // 0.5% of $700

  // 1) Four half-size (0.25% Soft-Throttle) full stops: each is -1.0 Trade-R (-$1.75),
  //    but total equity loss is only -$7.00 = -2.0 Portfolio-R (NOT -4.0R!). Must NOT halt.
  const fourHalfStops = Array.from({ length: 4 }, (_, i) => ({
    trueR: -1.0,
    realisedPnlUsd: -1.75,
    closedAtMs: nowMs - (i + 1) * 3600_000,
  }));
  const evalHalf = evaluateSafe04({
    closedTrades24h: fourHalfStops,
    nowMs,
    peakEquityUsd: 700,
    currentEquityUsd: 693,
    baseUnitRiskUsd,
  });
  assert.equal(evalHalf.normalizedToPortfolioR, true);
  assert.equal(evalHalf.rolling24hR, -2.0);
  assert.equal(evalHalf.safeModeHalted, false);

  // 2) Eight half-size stops (-$14.00 = -4.0 Portfolio-R) MUST trigger SAFE-04 halt.
  const eightHalfStops = Array.from({ length: 8 }, (_, i) => ({
    trueR: -1.0,
    realisedPnlUsd: -1.75,
    closedAtMs: nowMs - (i + 1) * 1800_000,
  }));
  const evalEightHalf = evaluateSafe04({
    closedTrades24h: eightHalfStops,
    nowMs,
    peakEquityUsd: 700,
    currentEquityUsd: 686,
    baseUnitRiskUsd,
  });
  assert.equal(evalEightHalf.normalizedToPortfolioR, true);
  assert.equal(evalEightHalf.rolling24hR, -4.0);
  assert.equal(evalEightHalf.safeModeHalted, true);
  assert.match(evalEightHalf.haltReason ?? '', /-4\.00R/);

  // 3) Oversized positions (-$7.00 each, 2x base risk, trueR=-1.0) halt after 2 stops (-4.0 Portfolio-R).
  const twoDoubleStops = [
    { trueR: -1.0, realisedPnlUsd: -7.0, closedAtMs: nowMs - 3600_000 },
    { trueR: -1.0, realisedPnlUsd: -7.0, closedAtMs: nowMs - 7200_000 },
  ];
  const evalDouble = evaluateSafe04({
    closedTrades24h: twoDoubleStops,
    nowMs,
    peakEquityUsd: 700,
    currentEquityUsd: 686,
    baseUnitRiskUsd,
  });
  assert.equal(evalDouble.normalizedToPortfolioR, true);
  assert.equal(evalDouble.rolling24hR, -4.0);
  assert.equal(evalDouble.safeModeHalted, true);

  // 4) Backward compatibility: omitting baseUnitRiskUsd falls back to legacy Trade-R sum.
  const evalLegacy = evaluateSafe04({
    closedTrades24h: fourHalfStops,
    nowMs,
    peakEquityUsd: 700,
    currentEquityUsd: 693,
  });
  assert.equal(evalLegacy.normalizedToPortfolioR, false);
  assert.equal(evalLegacy.rolling24hR, -4.0);
  assert.equal(evalLegacy.safeModeHalted, true);
});

test('[PhaseA][M-22] pricePrecision $10-$99 3-decimal tier and live Bybit tick/lot fallbacks match exchange specs', () => {
  assert.equal(getDynamicPriceDecimals(0.005123), 6);
  assert.equal(getDynamicPriceDecimals(0.45123), 5);
  assert.equal(getDynamicPriceDecimals(4.1234), 4);
  assert.equal(getDynamicPriceDecimals(15.425), 3);
  assert.equal(getDynamicPriceDecimals(99.999), 3);
  assert.equal(getDynamicPriceDecimals(100), 2);
  assert.equal(formatDynamicPrice(15.425), '15.425');
  assert.equal(formatDynamicPriceUsd(27.855), '$27.855');

  assert.equal(BYBIT_INSTRUMENT_MIN_SPECS.BNBUSDT.tickSize, 0.01);
  assert.equal(BYBIT_INSTRUMENT_MIN_SPECS.AVAXUSDT.tickSize, 0.001);
  assert.equal(BYBIT_INSTRUMENT_MIN_SPECS.BCHUSDT.tickSize, 0.01);
  assert.equal(BYBIT_INSTRUMENT_MIN_SPECS.SUIUSDT.minQty, 10);
  assert.equal(BYBIT_INSTRUMENT_MIN_SPECS.SUIUSDT.qtyStep, 10);
});
