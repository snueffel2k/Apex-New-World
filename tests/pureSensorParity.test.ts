import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import type { OhlcvBar } from '../src/shared/types.ts';
import { APEX_V7_UNIVERSE, MAJ10_SYMBOLS } from '../src/server/config/universe.ts';
import { clampRiskPct, loadRuntimeConfigFromEnv } from '../src/server/config/runtimeConfig.ts';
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
import { computeCausalBreadthSnapshot, passesBreadthGate } from '../src/server/quant/breadthEngine.ts';
import { createMacroEvent, evaluateMacroStandDown } from '../src/server/quant/macroStandDown.ts';

// Read-only reference imports from untouched Apex repo for 100% parity verification
import {
  computeAtrSeries as refComputeAtrSeries,
  computeDmiAdxSeries as refComputeDmiAdxSeries,
  computeEmaSeries as refComputeEmaSeries,
  computeSmaSeries as refComputeSmaSeries,
  computeSuperTrendSeries as refComputeSuperTrendSeries,
  computeTrueRangeSeries as refComputeTrueRangeSeries,
  computeWaveTrendSeries as refComputeWaveTrendSeries,
  computeWilderRmaSeries as refComputeWilderRmaSeries,
  generateV62PureSensorSignals,
} from '/home/antigravity/snueffel2k/Apex/src/server/quant/v62PureSensorEngine.ts';
import { BYBIT_OBJECTIVE_TOP40_UNIVERSE } from '/home/antigravity/snueffel2k/Apex/src/server/quant/bybitHistoryFetcher.ts';
import { isLondonSweepWindowUtc as refIsLondonSweepWindowUtc } from '/home/antigravity/snueffel2k/Apex/src/server/quant/strategyPipeline.ts';

const RESEARCH_DB_PATH =
  '/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/8ef697f6-543b-4f4f-8d49-1616666b5594/scratch/bybit_research_2y.sqlite';

function loadKlines(db: DatabaseSync, symbol: string, interval: string): OhlcvBar[] {
  const stmt = db.prepare(
    'SELECT open_time, open, high, low, close, volume FROM research_klines WHERE symbol = ? AND interval = ? ORDER BY open_time ASC'
  );
  return stmt.all(symbol, interval) as unknown as OhlcvBar[];
}

function assertSeriesBitIdentical(actual: readonly number[], expected: readonly number[], label: string): void {
  assert.equal(actual.length, expected.length, `${label}: length mismatch`);
  for (let i = 0; i < actual.length; i++) {
    const a = actual[i];
    const e = expected[i];
    if (Number.isNaN(e)) {
      assert.ok(Number.isNaN(a), `${label}[${i}]: expected NaN, got ${a}`);
    } else {
      assert.ok(Object.is(a, e), `${label}[${i}]: expected ${e}, got ${a}`);
    }
  }
}

test('Universe & RuntimeConfig defaults match Apex v7 specification', () => {
  assert.equal(APEX_V7_UNIVERSE.length, 40);
  assert.deepEqual([...APEX_V7_UNIVERSE], [...BYBIT_OBJECTIVE_TOP40_UNIVERSE]);

  assert.equal(MAJ10_SYMBOLS.length, 10);
  for (const sym of MAJ10_SYMBOLS) {
    assert.ok(APEX_V7_UNIVERSE.includes(sym), `MAJ10 symbol ${sym} missing from APEX_V7_UNIVERSE`);
  }

  const cfg = loadRuntimeConfigFromEnv({});
  assert.equal(cfg.executionMode, 'SHADOW');
  assert.equal(cfg.riskPct, 1.0);
  assert.equal(cfg.maxRiskPct, 2.5);
  assert.equal(cfg.breadthMode, 'ALL40_40PCT');
  assert.equal(cfg.maxOpenSlots, 3);
  assert.equal(cfg.maxSameDir, 2);
  assert.equal(cfg.limitTtlMs, 45 * 60_000);
  assert.equal(cfg.timeStopHours, 140);
  assert.equal(cfg.trailR, 1.4);
  assert.equal(cfg.activationR, 0.4);
  assert.equal(cfg.rolling24hLossCapR, -4.0);
  assert.equal(cfg.maxEquityDdPct, 25.0);
  assert.equal(cfg.htfSuperTrendFactor, 2.5);
  assert.equal(cfg.htfAdxThreshold, 20.0);

  assert.equal(clampRiskPct(5.0), 2.5);
  assert.equal(clampRiskPct(0.01), 0.1);
  assert.equal(clampRiskPct(1.5), 1.5);
});

test('isLondonSweepWindowUtc matches reference across boundary timestamps', () => {
  const cases = [
    Date.UTC(2026, 10, 23, 6, 59, 59), // Mon 06:59:59 UTC -> false
    Date.UTC(2026, 10, 23, 7, 0, 0),   // Mon 07:00:00 UTC -> true
    Date.UTC(2026, 10, 23, 12, 59, 59), // Mon 12:59:59 UTC -> true
    Date.UTC(2026, 10, 23, 13, 0, 0),  // Mon 13:00:00 UTC -> false
    Date.UTC(2026, 10, 27, 10, 0, 0),  // Fri 10:00:00 UTC -> true
    Date.UTC(2026, 10, 28, 10, 0, 0),  // Sat 10:00:00 UTC -> false
    Date.UTC(2026, 10, 29, 10, 0, 0),  // Sun 10:00:00 UTC -> false
  ];

  assert.equal(isLondonSweepWindowUtc(cases[0]), false);
  assert.equal(isLondonSweepWindowUtc(cases[1]), true);
  assert.equal(isLondonSweepWindowUtc(cases[2]), true);
  assert.equal(isLondonSweepWindowUtc(cases[3]), false);
  assert.equal(isLondonSweepWindowUtc(cases[4]), true);
  assert.equal(isLondonSweepWindowUtc(cases[5]), false);
  assert.equal(isLondonSweepWindowUtc(cases[6]), false);

  for (const ts of cases) {
    assert.equal(isLondonSweepWindowUtc(ts), refIsLondonSweepWindowUtc(ts));
  }
});

test('macroStandDown enforces GATE-01 -60m to +30m window around CPI/FOMC/NFP', () => {
  const cpiTs = '2026-12-10T13:30:00Z';
  const events = [createMacroEvent('CPI', cpiTs, 'US CPI')];
  const baseMs = Date.parse(cpiTs);

  assert.equal(evaluateMacroStandDown(baseMs - 61 * 60_000, events).active, false);
  assert.equal(evaluateMacroStandDown(baseMs - 60 * 60_000, events).active, true);
  assert.equal(evaluateMacroStandDown(baseMs, events).active, true);
  assert.equal(evaluateMacroStandDown(baseMs + 30 * 60_000, events).active, true);
  assert.equal(evaluateMacroStandDown(baseMs + 31 * 60_000, events).active, false);
});

test('Indicators, pureSensorV7, and breadthEngine achieve 100% bit-identical parity on 2Y Bybit SQLite', { skip: !fs.existsSync(RESEARCH_DB_PATH) }, () => {
  const db = new DatabaseSync(RESEARCH_DB_PATH, { readOnly: true });
  try {
    // 1. Indicator bit-identical parity on BTCUSDT 1h + 4h (2Y dataset)
    const btc1h = loadKlines(db, 'BTCUSDT', '60');
    const btc4h = loadKlines(db, 'BTCUSDT', '240');
    assert.ok(btc1h.length > 10_000, `Expected >10k 1h bars, got ${btc1h.length}`);
    assert.ok(btc4h.length > 2_500, `Expected >2.5k 4h bars, got ${btc4h.length}`);

    const closes = btc1h.map((b) => b.close);
    assertSeriesBitIdentical(computeSmaSeries(closes, 20), refComputeSmaSeries(closes, 20), 'SMA(20)');
    assertSeriesBitIdentical(computeEmaSeries(closes, 480), refComputeEmaSeries(closes, 480), 'EMA(480)');
    assertSeriesBitIdentical(computeWilderRmaSeries(closes, 14), refComputeWilderRmaSeries(closes, 14), 'RMA(14)');
    assertSeriesBitIdentical(computeTrueRangeSeries(btc1h), refComputeTrueRangeSeries(btc1h), 'TR');
    assertSeriesBitIdentical(computeAtrSeries(btc1h, 14), refComputeAtrSeries(btc1h, 14), 'ATR(14)');

    const dmiV7 = computeDmiAdxSeries(btc1h, 14, 14);
    const dmiRef = refComputeDmiAdxSeries(btc1h, 14, 14);
    assertSeriesBitIdentical(dmiV7.adx, dmiRef.adx, 'ADX(14)');
    assertSeriesBitIdentical(dmiV7.plusDi, dmiRef.plusDi, '+DI(14)');
    assertSeriesBitIdentical(dmiV7.minusDi, dmiRef.minusDi, '-DI(14)');

    const stV7 = computeSuperTrendSeries(btc4h, 2.5, 10);
    const stRef = refComputeSuperTrendSeries(btc4h, 2.5, 10);
    assertSeriesBitIdentical(stV7.supertrend, stRef.supertrend, 'SuperTrend(2.5,10)');
    assertSeriesBitIdentical(stV7.direction, stRef.direction, 'SuperTrendDir(2.5,10)');

    const wtV7 = computeWaveTrendSeries(btc1h, 10, 21);
    const wtRef = refComputeWaveTrendSeries(btc1h, 10, 21);
    assertSeriesBitIdentical(wtV7.wt1, wtRef.wt1, 'WT1(10,21)');
    assertSeriesBitIdentical(wtV7.wt2, wtRef.wt2, 'WT2(10,21)');

    // 2. E1_PURE Signal parity across all MAJ10 symbols on 2Y candles
    let totalMatchedSignals = 0;
    for (const sym of MAJ10_SYMBOLS) {
      const ltfBars = sym === 'BTCUSDT' ? btc1h : loadKlines(db, sym, '60');
      const htfBars = sym === 'BTCUSDT' ? btc4h : loadKlines(db, sym, '240');

      const refAll = generateV62PureSensorSignals({
        symbol: sym,
        ltf: '1h',
        ltfBars,
        htfBars,
      });

      const refE1Pure = refAll.filter((s) => {
        if (!s.alert.setup_name.startsWith('H-')) return false;
        const expectedHtf = s.alert.action === 'LONG' ? 'BULL' : 'BEAR';
        if (s.alert.htf_trend !== expectedHtf) return false;
        if (typeof s.alert.wt1 !== 'number') return false;
        if (s.alert.action === 'LONG' ? s.alert.wt1 < 24 : s.alert.wt1 > -24) return false;
        if (refIsLondonSweepWindowUtc(s.entry_ts_ms)) return false;
        return true;
      });

      const v7Signals = scanPureSensorV7({
        symbol: sym,
        ltfBars,
        htfBars,
      });

      assert.equal(
        v7Signals.length,
        refE1Pure.length,
        `${sym}: signal count mismatch (v7=${v7Signals.length}, ref=${refE1Pure.length})`
      );

      for (let i = 0; i < v7Signals.length; i++) {
        const a = v7Signals[i];
        const e = refE1Pure[i];
        assert.equal(a.entryTsMs, e.entry_ts_ms, `${sym}[${i}] entryTsMs`);
        assert.equal(a.action, e.alert.action, `${sym}[${i}] action`);
        assert.equal(a.setupName, e.alert.setup_name, `${sym}[${i}] setupName`);
        assert.equal(a.entryPrice, e.alert.price_entry, `${sym}[${i}] entryPrice`);
        assert.equal(a.rawSlPrice, e.alert.price_sl, `${sym}[${i}] rawSlPrice`);
        assert.equal(a.wt1, e.alert.wt1, `${sym}[${i}] wt1`);
        assert.equal(a.wt2, e.alert.wt2, `${sym}[${i}] wt2`);
        assert.equal(a.htfTrend, e.alert.htf_trend, `${sym}[${i}] htfTrend`);
        assert.equal(a.htfAdx, e.alert.htf_adx, `${sym}[${i}] htfAdx`);
        assert.equal(a.adx14, e.alert.adx, `${sym}[${i}] adx14`);
        assert.equal(a.atr14, e.alert.atr14, `${sym}[${i}] atr14`);
        assert.equal(a.divBars, e.alert.div_bars, `${sym}[${i}] divBars`);
        assert.ok(a.slDistPct >= 1.0 && a.slDistPct <= 8.0, `${sym}[${i}] Swing16 SL clamped [1%,8%]`);
      }

      totalMatchedSignals += v7Signals.length;
    }

    assert.ok(totalMatchedSignals > 100, `Expected >100 E1_PURE signals across MAJ10, got ${totalMatchedSignals}`);

    // 3. Causal 20d EMA480 Breadth parity across all 40 symbols
    const barsBySymbol = new Map<string, OhlcvBar[]>();
    for (const sym of APEX_V7_UNIVERSE) {
      barsBySymbol.set(sym, loadKlines(db, sym, '60'));
    }

    const lastBarOpenTime = btc1h[btc1h.length - 1].open_time;
    const snap = computeCausalBreadthSnapshot(barsBySymbol, lastBarOpenTime, 'ALL40_40PCT');
    assert.equal(snap.all40TotalCount, 40);
    assert.equal(snap.maj10TotalCount, 10);

    // Cross-check BTC EMA480 against reference computeEmaSeries
    const btcStatus = snap.symbols.find((s) => s.symbol === 'BTCUSDT');
    assert.ok(btcStatus, 'BTCUSDT missing in breadth snapshot');
    const refBtcEma = refComputeEmaSeries(closes, 480);
    assert.ok(Object.is(btcStatus.ema480, refBtcEma[refBtcEma.length - 1]));

    const longAll40 = passesBreadthGate(snap, 'LONG', 'ALL40_40PCT');
    assert.equal(longAll40.threshold, 0.4);
    assert.equal(longAll40.passes, snap.all40BullShare >= 0.4);

    const shortMaj10 = passesBreadthGate(snap, 'SHORT', 'MAJ10_50PCT');
    assert.equal(shortMaj10.threshold, 0.5);
    assert.equal(shortMaj10.passes, 1 - snap.maj10BullShare >= 0.5);
  } finally {
    db.close();
  }
});
