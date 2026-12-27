import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadRuntimeConfigFromEnv } from '../src/server/config/runtimeConfig.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import type { BybitV5Client } from '../src/server/execution/bybitV5Client.ts';
import {
  computeAltcoinGate1Metrics,
  createPhantomFromSignal,
} from '../src/server/quant/attributionEngine.ts';
import {
  buildCausal4hBarsFrom1h,
  isDeltaSpliceContiguous,
} from '../src/server/quant/barSynthesis.ts';
import {
  computeCausalBreadthSnapshot,
  computeCausalMarketVolRatio,
} from '../src/server/quant/breadthEngine.ts';
import {
  createMacroEvent,
  DEFAULT_MACRO_EVENTS_UTC,
  evaluateMacroStandDown,
  loadMacroEventsFromEnv,
} from '../src/server/quant/macroStandDown.ts';
import {
  BearPennantRadarService,
  detectBearPennantSetupsOn4h,
} from '../src/server/radar/bearPennantRadar.ts';
import {
  analyzeSetupWithGemini,
  renderPennantChartPngBuffer,
} from '../src/server/radar/geminiDevilsAdvocate.ts';
import type {
  BreadthSnapshot,
  OhlcvBar,
  PositionRecord,
  PureSignalV7,
  RadarSetupRecord,
} from '../src/shared/types.ts';
import { APEX_V7_UNIVERSE } from '../src/shared/universe.ts';

const HOUR_MS = 3_600_000;
const FOUR_H_MS = 4 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;

function makeBar(openTime: number, close: number, spread = 1, volume = 1000): OhlcvBar {
  return {
    open_time: openTime,
    open: close,
    high: close + spread,
    low: Math.max(0.01, close - spread),
    close,
    volume,
  };
}

function makeSampleSignal(overrides: Partial<PureSignalV7> = {}): PureSignalV7 {
  return {
    id: overrides.id ?? 'sig-wavec-1',
    sleeve: overrides.sleeve ?? 'E1_PURE',
    symbol: overrides.symbol ?? 'BTCUSDT',
    action: overrides.action ?? 'LONG',
    setupName: overrides.setupName ?? 'H-BULL',
    entryTsMs: overrides.entryTsMs ?? Date.UTC(2026, 11, 20, 12, 0, 0),
    signalBarIndex: overrides.signalBarIndex ?? 100,
    pivotBarIndex: overrides.pivotBarIndex ?? 96,
    entryPrice: overrides.entryPrice ?? 100,
    swing16SlPrice: overrides.swing16SlPrice ?? 97,
    slDistPct: overrides.slDistPct ?? 3.0,
    rawSlPrice: overrides.rawSlPrice ?? 97,
    atr14: overrides.atr14 ?? 2.0,
    wt1: overrides.wt1 ?? -50,
    wt2: overrides.wt2 ?? -55,
    htfTrend: overrides.htfTrend ?? 'BULL',
    htfAdx: overrides.htfAdx ?? 25,
    adx14: overrides.adx14 ?? 25,
    divBars: overrides.divBars ?? 4,
    londonBlocked: overrides.londonBlocked ?? false,
    volume30dUsd: overrides.volume30dUsd ?? 50_000_000,
    passesE1Pure: overrides.passesE1Pure ?? true,
    rejectReasons: overrides.rejectReasons ?? [],
  };
}

function makeSampleRadarSetup(overrides: Partial<RadarSetupRecord> = {}): RadarSetupRecord {
  const t0 = Date.UTC(2026, 11, 1, 0, 0, 0);
  const candles4h = Array.from({ length: 12 }, (_, idx) => ({
    openTime: t0 + idx * FOUR_H_MS,
    open: 100 - idx * 0.5,
    high: 101 - idx * 0.5,
    low: 98.5 - idx * 0.5,
    close: 99.5 - idx * 0.5,
    volume: 1000 + idx * 50,
  }));
  return {
    id: overrides.id ?? 'radar-wavec-1',
    symbol: overrides.symbol ?? 'ETHUSDT',
    timeframe: '4h',
    side: 'SHORT',
    signalTsMs: overrides.signalTsMs ?? t0 + 12 * FOUR_H_MS,
    createdAtMs: overrides.createdAtMs ?? t0 + 12 * FOUR_H_MS,
    updatedAtMs: overrides.updatedAtMs ?? t0 + 12 * FOUR_H_MS,
    grade: overrides.grade ?? 'A',
    score: overrides.score ?? 4,
    retestLimitPrice: overrides.retestLimitPrice ?? 95,
    frontRunLimitPrice: overrides.frontRunLimitPrice ?? 94.5,
    slPrice: overrides.slPrice ?? 99,
    slDistPct: overrides.slDistPct ?? 4.21,
    tp1Price: overrides.tp1Price ?? 87,
    tp2RefPrice: overrides.tp2RefPrice ?? 83,
    runawayPrice: overrides.runawayPrice ?? 87,
    upperInvalidatePrice: overrides.upperInvalidatePrice ?? 97.5,
    expiryTsMs: overrides.expiryTsMs ?? t0 + 18 * FOUR_H_MS,
    atr14: overrides.atr14 ?? 2.0,
    status: overrides.status ?? 'ACTIVE',
    statusReason: overrides.statusReason ?? null,
    shadowEntryPrice: overrides.shadowEntryPrice ?? null,
    shadowEntryTsMs: overrides.shadowEntryTsMs ?? null,
    shadowTp1Hit: overrides.shadowTp1Hit ?? false,
    shadowStopPrice: overrides.shadowStopPrice ?? null,
    shadowExitPrice: overrides.shadowExitPrice ?? null,
    shadowExitTsMs: overrides.shadowExitTsMs ?? null,
    shadowNetR: overrides.shadowNetR ?? null,
    userDecision: overrides.userDecision ?? 'UNDECIDED',
    userNote: overrides.userNote ?? null,
    userDecidedAtMs: overrides.userDecidedAtMs ?? null,
    factors: overrides.factors ?? {
      btcBear: true,
      coinBelowDailySma20: true,
      tier12: true,
      strongPole: true,
      tightSl: true,
      tier: 1,
      poleAtr: 5.0,
      convergeRatio: 0.4,
      volDry: 0.7,
      rvol: 1.8,
      clv: 0.15,
      fundingBp: 1.0,
      crowdedFundingWarn: false,
      apexOverlap: false,
      strictContained: true,
    },
    geometry: overrides.geometry ?? {
      poleHighTime: t0,
      poleHighPrice: 112,
      l1: { openTime: t0 + 2 * FOUR_H_MS, price: 92 },
      h1: { openTime: t0 + 4 * FOUR_H_MS, price: 100 },
      l2: { openTime: t0 + 6 * FOUR_H_MS, price: 93.5 },
      h2: { openTime: t0 + 8 * FOUR_H_MS, price: 98 },
      breakdownTime: t0 + 11 * FOUR_H_MS,
      breakdownClose: 93.8,
      upperLineAtBrk: 97.5,
      lowerLineAtBrk: 95.0,
      dailySupportLevels: [90, 85],
      candles4h,
    },
    aiReview: overrides.aiReview ?? null,
  };
}

// ============================================================================
// [Wave C-1] SQLite Index Hygiene, Partial Phantom Indexes & SHADOW Composite Index Usage
// ============================================================================
test('Wave C: SQLite drops 6 redundant legacy indexes, adds partial phantom indexes, and uses composite indexes for SHADOW queries without TEMP B-TREE', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-wavec-idx-'));
  const dbPath = path.join(tmpDir, 'test.sqlite');
  try {
    const store = new SqliteStoreV7(dbPath);
    const nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);

    for (let i = 0; i < 30; i++) {
      store.insertOrder({
        id: `sh-ord-${i}`,
        orderLinkId: `v7-sh_${i}`,
        bybitOrderId: null,
        signalId: `sig-${i}`,
        sleeve: i % 2 === 0 ? 'E1_PURE' : 'S4B_XSEC',
        symbol: 'BTCUSDT',
        side: 'LONG',
        qty: 0.01,
        limitPrice: 90_000,
        slPrice: 88_000,
        trailingStopDist: 2800,
        activationPrice: 90_800,
        riskUsd: 10,
        slDistPct: 2.22,
        mode: 'SHADOW',
        bybitEnv: 'ALL',
        status: i % 3 === 0 ? 'PENDING_LIMIT' : 'FILLED',
        createdAtMs: nowMs - i * HOUR_MS,
        updatedAtMs: nowMs - i * HOUR_MS,
        filledAtMs: i % 3 === 0 ? null : nowMs - i * HOUR_MS + 60_000,
        fillPrice: i % 3 === 0 ? null : 90_000,
        cancelReason: null,
      });
      store.insertPosition({
        id: `sh-pos-${i}`,
        orderLinkId: `v7-sh_pos_${i}`,
        signalId: `sig-${i}`,
        sleeve: 'E1_PURE',
        symbol: 'ETHUSDT',
        side: 'SHORT',
        qty: 0.1,
        entryPrice: 3_000,
        slPrice: 3_090,
        trailingStopDist: 126,
        activationPrice: 2_964,
        riskUsd: 9,
        slDistPct: 3.0,
        leverage: 5,
        marginMode: 'ISOLATED_MARGIN',
        mode: 'SHADOW',
        bybitEnv: 'ALL',
        status: i < 2 ? 'OPEN' : 'CLOSED',
        openedAtMs: nowMs - (i + 5) * HOUR_MS,
        closedAtMs: i < 2 ? null : nowMs - i * HOUR_MS,
        exitPrice: i < 2 ? null : 2_950,
        realisedPnlUsd: i < 2 ? null : 5,
        feesUsd: 0.2,
        fundingUsd: 0,
        trueR: i < 2 ? null : 0.55,
        closeReason: i < 2 ? null : 'CHANDELIER_TRAIL',
        hardwareStopVerified: true,
      });
      store.insertPhantomTradesBatch([
        {
          id: `sh-ph-${i}`,
          signalId: `sig-${i}`,
          sleeve: i % 2 === 0 ? 'E1_PURE' : 'S4B_XSEC',
          symbol: 'SOLUSDT',
          side: 'LONG',
          gateKey: 'E1_BREADTH_20D',
          gateDetail: 'BREADTH_GATE',
          singleGate: true,
          entryPrice: 150,
          slPrice: 145,
          trailR: 1.4,
          activationR: 0.4,
          limitTtlMs: 45 * 60_000,
          timeStopHours: 140,
          signalTsMs: nowMs - i * HOUR_MS,
          mode: 'SHADOW',
          bybitEnv: 'ALL',
          status: i < 5 ? 'OPEN' : 'CLOSED',
          openedAtMs: nowMs - i * HOUR_MS,
          closedAtMs: i < 5 ? null : nowMs - i * HOUR_MS + 2 * HOUR_MS,
          lastBarOpenMs: nowMs - HOUR_MS,
          extremePrice: 155,
          trailingActive: false,
          currentStop: 145,
          exitPrice: i < 5 ? null : 155,
          trueR: i < 5 ? null : 1.0,
          closeReason: i < 5 ? null : 'CHANDELIER_TRAIL',
          createdAtMs: nowMs - i * HOUR_MS,
          updatedAtMs: nowMs - i * HOUR_MS,
        },
      ]);
    }

    assert.equal(store.getPendingOrders('SHADOW').length, 10);
    assert.equal(store.getOpenPositions('SHADOW').length, 2);
    assert.equal(store.getClosedPositions(10, 'SHADOW').length, 10);
    assert.equal(store.getActivePhantomTrades('SHADOW').length, 5);
    store.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec('ANALYZE;');
    const indexes = (
      raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);

    const forbiddenRedundant = [
      'idx_signals_entry_ts',
      'idx_orders_mode_status',
      'idx_orders_mode_env_status',
      'idx_positions_mode_status',
      'idx_positions_mode_env_status',
      'idx_phantom_mode_env_status',
    ];
    for (const idx of forbiddenRedundant) {
      assert.ok(!indexes.includes(idx), `Redundant index ${idx} should be dropped`);
    }
    assert.ok(indexes.includes('idx_phantom_active_mode_env_signal_ts'));
    assert.ok(indexes.includes('idx_phantom_settled_prune'));

    // Verify SHADOW queries (bound with bybit_env = 'ALL') hit composite/partial indexes with 0 TEMP B-TREE
    const hotShadowQueries = [
      "SELECT * FROM orders WHERE mode = 'SHADOW' AND bybit_env = 'ALL' AND status = 'PENDING_LIMIT' ORDER BY created_at_ms ASC",
      "SELECT * FROM positions WHERE mode = 'SHADOW' AND bybit_env = 'ALL' AND status = 'CLOSED' ORDER BY closed_at_ms DESC LIMIT 20",
      "SELECT * FROM phantom_trades WHERE status IN ('PENDING', 'OPEN') AND mode = 'SHADOW' AND bybit_env = 'ALL' ORDER BY signal_ts_ms ASC LIMIT 100",
    ];
    for (const sql of hotShadowQueries) {
      const plan = (
        raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join(' | ');
      assert.ok(
        plan.includes('USING INDEX'),
        `Expected USING INDEX for SHADOW query, got plan: ${plan}`
      );
      assert.ok(
        !plan.includes('USE TEMP B-TREE'),
        `Expected zero USE TEMP B-TREE for SHADOW query, got plan: ${plan}`
      );
    }
    raw.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// [Wave C-2] Legacy phantom_gate_rollups Migration & Per-Sleeve Retention Across 180d Prune
// ============================================================================
test('Wave C: legacy phantom_gate_rollups auto-migrates to per-sleeve PK and getMissedFillStatsBySleeve preserves pruned history per sleeve', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-wavec-rollup-'));
  const dbPath = path.join(tmpDir, 'legacy.sqlite');
  try {
    // Build legacy schema without `sleeve` column in phantom_gate_rollups
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE phantom_gate_rollups (
        mode TEXT NOT NULL,
        bybit_env TEXT NOT NULL DEFAULT 'ALL',
        gate_key TEXT NOT NULL,
        total_intercepted INTEGER NOT NULL DEFAULT 0,
        expired_count INTEGER NOT NULL DEFAULT 0,
        closed_count INTEGER NOT NULL DEFAULT 0,
        win_count INTEGER NOT NULL DEFAULT 0,
        sum_true_r REAL NOT NULL DEFAULT 0,
        pos_r REAL NOT NULL DEFAULT 0,
        neg_r REAL NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (mode, bybit_env, gate_key)
      );
      INSERT INTO phantom_gate_rollups VALUES
        ('AUTO_LIVE', 'DEMO', 'EXEC_POSTONLY_EXPIRED', 3, 0, 3, 2, 1.5, 2.5, 1.0, 1700000000000),
        ('AUTO_LIVE', 'DEMO', 'S4B_GUARD2_MAX_SL', 4, 1, 3, 1, -0.5, 1.5, 2.0, 1700000000000);
    `);
    legacy.close();

    const store = new SqliteStoreV7(dbPath);
    const nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
    const oldTs = nowMs - 200 * DAY_MS;
    const recentTs = nowMs - 5 * DAY_MS;

    // Seed old pruned phantoms for both E1_PURE and S4B_XSEC + 1 recent E1_PURE
    store.insertPhantomTradesBatch([
      {
        id: 'old-e1-miss',
        signalId: 's1',
        sleeve: 'E1_PURE',
        symbol: 'BTCUSDT',
        side: 'LONG',
        gateKey: 'EXEC_POSTONLY_EXPIRED',
        gateDetail: 'LIMIT_TTL_45M_EXPIRED',
        singleGate: true,
        entryPrice: 100,
        slPrice: 97,
        trailR: 1.4,
        activationR: 0.4,
        limitTtlMs: 45 * 60_000,
        timeStopHours: 140,
        signalTsMs: oldTs,
        mode: 'AUTO_LIVE',
        bybitEnv: 'DEMO',
        status: 'CLOSED',
        openedAtMs: oldTs,
        closedAtMs: oldTs + HOUR_MS,
        lastBarOpenMs: oldTs,
        extremePrice: 106,
        trailingActive: true,
        currentStop: 101,
        exitPrice: 106,
        trueR: 2.0,
        closeReason: 'CHANDELIER_TRAIL',
        createdAtMs: oldTs,
        updatedAtMs: oldTs + HOUR_MS,
      },
      {
        id: 'old-s4b-miss',
        signalId: 's2',
        sleeve: 'S4B_XSEC',
        symbol: 'DOGEUSDT',
        side: 'SHORT',
        gateKey: 'EXEC_POSTONLY_REJECTED',
        gateDetail: 'POST_ONLY_REJECTED',
        singleGate: true,
        entryPrice: 0.2,
        slPrice: 0.208,
        trailR: 1.6,
        activationR: 0.6,
        limitTtlMs: 120 * 60_000,
        timeStopHours: 120,
        signalTsMs: oldTs,
        mode: 'AUTO_LIVE',
        bybitEnv: 'DEMO',
        status: 'CLOSED',
        openedAtMs: oldTs,
        closedAtMs: oldTs + HOUR_MS,
        lastBarOpenMs: oldTs,
        extremePrice: 0.2,
        trailingActive: false,
        currentStop: 0.208,
        exitPrice: 0.208,
        trueR: -1.0,
        closeReason: 'HARDWARE_SL',
        createdAtMs: oldTs,
        updatedAtMs: oldTs + HOUR_MS,
      },
      {
        id: 'recent-e1-miss',
        signalId: 's3',
        sleeve: 'E1_PURE',
        symbol: 'ETHUSDT',
        side: 'LONG',
        gateKey: 'EXEC_POSTONLY_EXPIRED',
        gateDetail: 'LIMIT_TTL_45M_EXPIRED',
        singleGate: true,
        entryPrice: 3000,
        slPrice: 2910,
        trailR: 1.4,
        activationR: 0.4,
        limitTtlMs: 45 * 60_000,
        timeStopHours: 140,
        signalTsMs: recentTs,
        mode: 'AUTO_LIVE',
        bybitEnv: 'DEMO',
        status: 'CLOSED',
        openedAtMs: recentTs,
        closedAtMs: recentTs + HOUR_MS,
        lastBarOpenMs: recentTs,
        extremePrice: 3000,
        trailingActive: false,
        currentStop: 2910,
        exitPrice: 2910,
        trueR: -1.0,
        closeReason: 'HARDWARE_SL',
        createdAtMs: recentTs,
        updatedAtMs: recentTs + HOUR_MS,
      },
    ]);

    const pruned = store.pruneOldPhantomTrades(nowMs - 180 * DAY_MS, nowMs);
    assert.equal(pruned, 2, 'Both 200d-old phantoms must be folded into rollups and deleted');

    const bySleeve = store.getMissedFillStatsBySleeve('AUTO_LIVE', 'DEMO');
    // E1_PURE = legacy rollup (3 closed, 2 wins, +1.5R) + pruned old-e1-miss (1, 1, +2.0R) + recent-e1-miss (1, 0, -1.0R)
    assert.equal(bySleeve.E1_PURE.closedCount, 5);
    assert.equal(bySleeve.E1_PURE.winCount, 3);
    assert.ok(Math.abs(bySleeve.E1_PURE.sumTrueR - 2.5) < 1e-9);
    // S4B_XSEC = pruned old-s4b-miss (1 closed, 0 wins, -1.0R)
    assert.equal(bySleeve.S4B_XSEC.closedCount, 1);
    assert.equal(bySleeve.S4B_XSEC.winCount, 0);
    assert.ok(Math.abs(bySleeve.S4B_XSEC.sumTrueR - -1.0) < 1e-9);

    // Confirm legacy S4B_GUARD2_MAX_SL row migrated to sleeve='S4B_XSEC'
    store.close();
    const verify = new DatabaseSync(dbPath);
    const s4bRow = verify
      .prepare("SELECT sleeve FROM phantom_gate_rollups WHERE gate_key = 'S4B_GUARD2_MAX_SL'")
      .get() as { sleeve: string };
    assert.equal(s4bRow.sleeve, 'S4B_XSEC');
    verify.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// [Wave C-3] 1-GB-VPS Breadth Compaction & Terminal Radar Pruning
// ============================================================================
test('Wave C: compactHistoricalBreadthSnapshots strips old symbols while preserving aggregates & latest row, and pruneOldClosedRadarSetups preserves active setups', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-wavec-compact-'));
  const dbPath = path.join(tmpDir, 'compact.sqlite');
  try {
    const store = new SqliteStoreV7(dbPath);
    const nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);

    const makeBreadth = (tsMs: number, bullShare: number): BreadthSnapshot => ({
      timestampMs: tsMs,
      mode: 'ALL40_40PCT',
      all40BullCount: Math.round(40 * bullShare),
      all40TotalCount: 40,
      all40BullShare: bullShare,
      maj10BullCount: 6,
      maj10TotalCount: 10,
      maj10BullShare: 0.6,
      longAlignedAll40: bullShare,
      shortAlignedAll40: 1 - bullShare,
      longAlignedMaj10: 0.6,
      shortAlignedMaj10: 0.4,
      passesLongAll40: true,
      passesShortAll40: true,
      passesLongMaj10: true,
      passesShortMaj10: false,
      marketVolRatio24v30d: 1.15,
      inverseVolMultiplier: 0.87,
      symbols: [
        { symbol: 'BTCUSDT', isMaj10: true, close: 90_000, ema480: 85_000, aboveEma480: true, barOpenTimeMs: tsMs - HOUR_MS },
        { symbol: 'ETHUSDT', isMaj10: true, close: 3_000, ema480: 2_900, aboveEma480: true, barOpenTimeMs: tsMs - HOUR_MS },
      ],
    });

    store.saveBreadthSnapshot(makeBreadth(nowMs - 10 * DAY_MS, 0.55));
    store.saveBreadthSnapshot(makeBreadth(nowMs - 3 * DAY_MS, 0.62));
    store.saveBreadthSnapshot(makeBreadth(nowMs - 12 * HOUR_MS, 0.70));
    store.saveBreadthSnapshot(makeBreadth(nowMs - HOUR_MS, 0.75));

    // Seed radar setups: 2 active/open (>180d), 2 terminal (>180d), 1 terminal (10d)
    const oldTs = nowMs - 200 * DAY_MS;
    store.insertRadarSetupIfAbsent(makeSampleRadarSetup({ id: 'rad-active-old', status: 'ACTIVE', updatedAtMs: oldTs }));
    store.insertRadarSetupIfAbsent(makeSampleRadarSetup({ id: 'rad-filled-old', status: 'FILLED_SHADOW', updatedAtMs: oldTs }));
    store.insertRadarSetupIfAbsent(makeSampleRadarSetup({ id: 'rad-expired-old', status: 'EXPIRED_24H', updatedAtMs: oldTs }));
    store.insertRadarSetupIfAbsent(makeSampleRadarSetup({ id: 'rad-closed-old', status: 'CLOSED_SHADOW', updatedAtMs: oldTs }));
    store.insertRadarSetupIfAbsent(
      makeSampleRadarSetup({ id: 'rad-closed-recent', status: 'CLOSED_SHADOW', updatedAtMs: nowMs - 10 * DAY_MS })
    );

    const summary = store.pruneHistoricalTables(nowMs, {
      breadthRetentionDays: 30,
      breadthCompactHours: 48,
      signalsRetentionDays: 90,
      radarRetentionDays: 180,
    });

    assert.equal(summary.breadthDeleted, 0);
    assert.equal(summary.breadthCompacted, 2, '10d and 3d snapshots should have symbols stripped');
    assert.equal(summary.radarDeleted, 2, 'Only 2 terminal radar setups > 180d should be pruned');

    // Idempotency: second compaction pass compacts 0 rows; even if cutoff is far in future, latest row keeps symbols
    assert.equal(store.compactHistoricalBreadthSnapshots(nowMs - 48 * HOUR_MS), 0);
    store.compactHistoricalBreadthSnapshots(nowMs + 10 * DAY_MS);
    assert.equal(store.getLatestBreadthSnapshot()?.symbols.length, 2, 'Latest breadth row must never lose symbols');

    // Verify surviving radar setups
    const survivingIds = new Set(store.listRadarSetups(50).map((s) => s.id));
    assert.ok(survivingIds.has('rad-active-old'));
    assert.ok(survivingIds.has('rad-filled-old'));
    assert.ok(survivingIds.has('rad-closed-recent'));
    assert.ok(!survivingIds.has('rad-expired-old'));
    assert.ok(!survivingIds.has('rad-closed-old'));
    store.close();

    // Inspect persisted breadth rows directly to verify symbols stripping & preserved aggregate fields
    const raw = new DatabaseSync(dbPath);
    const rows = raw
      .prepare('SELECT timestamp_ms, snapshot_json FROM breadth ORDER BY timestamp_ms ASC')
      .all() as Array<{ timestamp_ms: number; snapshot_json: string }>;
    assert.equal(rows.length, 4);
    const byTs = new Map(rows.map((r) => [Number(r.timestamp_ms), JSON.parse(r.snapshot_json) as BreadthSnapshot]));
    assert.equal(byTs.get(nowMs - 10 * DAY_MS)?.symbols.length, 0);
    assert.equal(byTs.get(nowMs - 10 * DAY_MS)?.all40BullShare, 0.55);
    assert.equal(byTs.get(nowMs - 10 * DAY_MS)?.marketVolRatio24v30d, 1.15);
    assert.equal(byTs.get(nowMs - 3 * DAY_MS)?.symbols.length, 0);
    assert.equal(byTs.get(nowMs - HOUR_MS)?.symbols.length, 2);
    raw.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// [Wave C-4] barSynthesis: Internal Delta Gap, Duplicate Dedup, Alignment & NaN Fail-Closed
// ============================================================================
test('Wave C: barSynthesis rejects internal delta gaps, deduplicates timestamps, enforces 1h alignment, and drops NaN buckets', () => {
  const t0 = Date.UTC(2026, 11, 20, 0, 0, 0);
  const existing = [makeBar(t0, 100), makeBar(t0 + HOUR_MS, 101)];

  // Internal gap inside delta (missing t0 + 3h) must be rejected even though delta[0] seamlessly joins existing
  const deltaWithInternalGap = [makeBar(t0 + 2 * HOUR_MS, 102), makeBar(t0 + 4 * HOUR_MS, 104)];
  assert.equal(isDeltaSpliceContiguous(existing, deltaWithInternalGap, HOUR_MS), false);

  const contiguousDelta = [makeBar(t0 + 2 * HOUR_MS, 102), makeBar(t0 + 3 * HOUR_MS, 103)];
  assert.equal(isDeltaSpliceContiguous(existing, contiguousDelta, HOUR_MS), true);

  // buildCausal4hBarsFrom1h:
  // Bucket 0 (t0): 4 unique aligned bars + 1 duplicate of hour 2 -> valid 4h bar (deduplicated)
  // Bucket 1 (t0 + 4h): only 3 unique bars + 1 duplicate -> MUST be dropped (not miscounted as 4!)
  // Bucket 2 (t0 + 8h): 3 aligned + 1 unaligned (+1800s) -> MUST be dropped
  // Bucket 3 (t0 + 12h): 4 aligned, 1 has NaN high -> MUST be dropped fail-closed
  const bars1h: OhlcvBar[] = [
    // Bucket 0 (valid + duplicate)
    makeBar(t0, 100, 1, 10),
    makeBar(t0 + HOUR_MS, 102, 1, 20),
    makeBar(t0 + 2 * HOUR_MS, 104, 1, 30),
    makeBar(t0 + 2 * HOUR_MS, 105, 1, 35), // overwrite duplicate
    makeBar(t0 + 3 * HOUR_MS, 106, 1, 40),
    // Bucket 1 (3 unique + 1 duplicate -> incomplete!)
    makeBar(t0 + 4 * HOUR_MS, 100, 1, 10),
    makeBar(t0 + 5 * HOUR_MS, 101, 1, 10),
    makeBar(t0 + 5 * HOUR_MS, 101.5, 1, 10),
    makeBar(t0 + 6 * HOUR_MS, 102, 1, 10),
    // Bucket 2 (unaligned timestamp)
    makeBar(t0 + 8 * HOUR_MS, 100, 1, 10),
    makeBar(t0 + 9 * HOUR_MS, 101, 1, 10),
    makeBar(t0 + 10 * HOUR_MS + 1_800_000, 102, 1, 10),
    makeBar(t0 + 11 * HOUR_MS, 103, 1, 10),
    // Bucket 3 (NaN high)
    makeBar(t0 + 12 * HOUR_MS, 100, 1, 10),
    { open_time: t0 + 13 * HOUR_MS, open: 101, high: Number.NaN, low: 100, close: 101, volume: 10 },
    makeBar(t0 + 14 * HOUR_MS, 102, 1, 10),
    makeBar(t0 + 15 * HOUR_MS, 103, 1, 10),
  ];

  const bars4h = buildCausal4hBarsFrom1h(bars1h);
  assert.equal(bars4h.length, 1, 'Only bucket 0 should produce a valid 4h bar');
  assert.equal(bars4h[0].open_time, t0);
  assert.equal(bars4h[0].open, 100);
  assert.equal(bars4h[0].close, 106);
  assert.equal(bars4h[0].volume, 10 + 20 + 35 + 40, 'Duplicate timestamp must overwrite instead of double-counting volume');
});

// ============================================================================
// [Wave C-5] breadthEngine: 24h Staleness Exclusion & Timestamp-Aligned Vol Ratio
// ============================================================================
test('Wave C: breadthEngine excludes symbols >24h stale from breadth & aligns marketVolRatio by exact open_time across maintenance gaps', () => {
  const anchorMs = Date.UTC(2026, 11, 27, 12, 0, 0);
  const startMs = anchorMs - 550 * HOUR_MS;
  const barsBySymbol = new Map<string, OhlcvBar[]>();

  // 33 fresh bullish symbols (close rises monotonically -> above EMA480)
  for (let s = 0; s < 33; s++) {
    const sym = APEX_V7_UNIVERSE[s];
    const bars: OhlcvBar[] = [];
    for (let i = 0; i <= 550; i++) {
      // Simulate a 3-hour maintenance gap 100 hours ago on symbol #0 to test timestamp alignment
      if (s === 0 && i >= 450 && i <= 452) continue;
      const close = 100 * Math.pow(1.0005, i) * (i % 2 === 0 ? 1.005 : 0.995);
      bars.push(makeBar(startMs + i * HOUR_MS, close, 0.2, 1000));
    }
    barsBySymbol.set(sym, bars);
  }

  // Symbol #33 is 30 hours stale (delisted/frozen) and bearish -> MUST be excluded from breadth & vol!
  const staleSym = APEX_V7_UNIVERSE[33];
  const staleBars: OhlcvBar[] = [];
  for (let i = 0; i <= 520; i++) {
    const close = 200 - i * 0.25; // strongly below EMA480
    staleBars.push(makeBar(startMs + i * HOUR_MS, close, 0.2, 1000));
  }
  barsBySymbol.set(staleSym, staleBars);

  const snap = computeCausalBreadthSnapshot(barsBySymbol, anchorMs);
  assert.equal(snap.all40TotalCount, 33, 'Stale symbol (>24h behind anchor) must be excluded fail-closed');
  assert.equal(snap.all40BullCount, 33);
  assert.equal(snap.all40BullShare, 1.0);
  assert.ok(!snap.symbols.some((x) => x.symbol === staleSym));

  const vol = computeCausalMarketVolRatio(barsBySymbol, anchorMs);
  assert.ok(vol.sampleHours >= 48, `Expected >= 48 sample hours, got ${vol.sampleHours}`);
  assert.ok(
    Number.isFinite(vol.marketVolRatio24v30d) &&
      vol.marketVolRatio24v30d > 0.8 &&
      vol.marketVolRatio24v30d < 1.25,
    `Expected steady timestamp-aligned vol ratio near 1.0, got ${vol.marketVolRatio24v30d}`
  );
});

// ============================================================================
// [Wave C-6] macroStandDown: 8th 2027 FOMC Meeting & Explicit Timezone Parsing
// ============================================================================
test('Wave C: macroStandDown includes 8 FOMC meetings in 2027 (incl. Dec 15) and rejects timezone-naive ISO timestamps', () => {
  const fomc2027 = DEFAULT_MACRO_EVENTS_UTC.filter(
    (e) => e.type === 'FOMC' && new Date(e.timestampMs).getUTCFullYear() === 2027
  );
  assert.equal(fomc2027.length, 8, 'Federal Reserve calendar must contain all 8 FOMC meetings in 2027');
  assert.ok(fomc2027.some((e) => e.id === 'FOMC_2027_12_15'));

  const dec15Check = evaluateMacroStandDown(Date.UTC(2027, 11, 15, 18, 30, 0));
  assert.equal(dec15Check.active, true);
  assert.equal(dec15Check.currentEvent?.id, 'FOMC_2027_12_15');

  // Timezone-naive ISO strings MUST throw fail-closed in createMacroEvent
  assert.throws(
    () => createMacroEvent('CPI', '2027-01-13T13:30:00'),
    /must include Z or explicit offset/
  );
  const utcEvt = createMacroEvent('CPI', '2027-01-13T13:30:00Z');
  const offsetEvt = createMacroEvent('CPI', '2027-01-13T08:30:00-05:00');
  assert.equal(utcEvt.timestampMs, offsetEvt.timestampMs);

  // loadMacroEventsFromEnv drops timezone-naive entries and merges explicit UTC entries with defaults
  const loaded = loadMacroEventsFromEnv(
    JSON.stringify([
      { id: 'CUSTOM_NAIVE_BAD', type: 'CPI', timestamp: '2027-02-11T13:30:00', label: 'Naive bad' },
      { id: 'CUSTOM_UTC_OK', type: 'FOMC', timestamp: '2027-03-18T18:00:00Z', label: 'Explicit UTC ok' },
    ])
  );
  assert.equal(loaded.length, DEFAULT_MACRO_EVENTS_UTC.length + 1);
  assert.equal(loaded.some((e) => e.id === 'CUSTOM_NAIVE_BAD'), false);
  assert.equal(loaded.some((e) => e.id === 'CUSTOM_UTC_OK' && e.label === 'Explicit UTC ok'), true);
});

// ============================================================================
// [Wave C-7] attributionEngine: INV_09 Fail-Closed AUTO_LIVE Phantom & Gate #1 Fallback Exclusion
// ============================================================================
test('Wave C: createPhantomFromSignal fails closed on AUTO_LIVE without bybitEnv and Gate #1 excludes *_FALLBACK closes', () => {
  const cfg = loadRuntimeConfigFromEnv({
    APEX_EXECUTION_MODE: 'AUTO_LIVE',
    BYBIT_ENV: 'DEMO',
  });
  const sig = makeSampleSignal();

  const nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
  assert.throws(
    () =>
      createPhantomFromSignal({
        signal: sig,
        reasons: ['BREADTH_GATE'],
        mode: 'AUTO_LIVE',
        bybitEnv: undefined,
        config: cfg,
        nowMs,
      }),
    /INV_09 fail-closed/
  );
  const makePos = (id: string, closeReason: string, exitTriggerMarkPrice: number, exitPrice: number): PositionRecord => ({
    id,
    orderLinkId: `v7-d_${id}`,
    signalId: `sig-${id}`,
    sleeve: 'E1_PURE',
    symbol: 'AVAXUSDT', // alt (non-BTC/ETH/SOL) so it enters Gate #1 altRtCostSamples
    side: 'LONG',
    qty: 1,
    entryPrice: 100,
    slPrice: 97,
    trailingStopDist: 4.2,
    activationPrice: 101.2,
    riskUsd: 3,
    slDistPct: 3.0,
    leverage: 3,
    marginMode: 'ISOLATED_MARGIN',
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    status: 'CLOSED',
    openedAtMs: nowMs - 4 * HOUR_MS,
    closedAtMs: nowMs - HOUR_MS,
    exitPrice,
    realisedPnlUsd: -3.1,
    feesUsd: 0.08,
    fundingUsd: 0,
    trueR: -1.03,
    closeReason,
    hardwareStopVerified: true,
    lastActiveStopPrice: exitTriggerMarkPrice,
    exitTriggerMarkPrice,
    stopSlippageBps: 10,
  });

  const gate1 = computeAltcoinGate1Metrics(
    [
      makePos('p-real', 'HARDWARE_SL', 97.0, 96.9),
      makePos('p-fb1', 'EXCHANGE_FLAT_NO_CLOSED_PNL_FALLBACK', 97.0, 95.0),
      makePos('p-fb2', 'SETTLEMENT_GRACE_FALLBACK', 97.0, 94.0),
    ],
    [
      { orderLinkId: 'v7-d_p-real', symbol: 'AVAXUSDT', side: 'LONG', sleeve: 'E1_PURE', limitPrice: 100, fillPrice: 100 },
      { orderLinkId: 'v7-d_p-fb1', symbol: 'AVAXUSDT', side: 'LONG', sleeve: 'E1_PURE', limitPrice: 100, fillPrice: 100 },
      { orderLinkId: 'v7-d_p-fb2', symbol: 'AVAXUSDT', side: 'LONG', sleeve: 'E1_PURE', limitPrice: 100, fillPrice: 100 },
    ]
  );

  assert.equal(
    gate1.roundTripCostSampleSize,
    1,
    'Fallback close reasons must be excluded from Gate #1 round-trip cost samples'
  );
  assert.equal(
    gate1.stopSlippageSampleSize,
    1,
    'Fallback close reasons must be excluded from Gate #1 stop slippage samples'
  );
});

// ============================================================================
// [Wave C-8] BearPennantRadar Post-ATR 12% Max-SL Cap, UTC Day Rollover, Bounded Canvas & No Thought Fallback
// ============================================================================
test('Wave C: BearPennantRadar enforces 12% Max-SL cap AFTER ATR floor and refreshes daily cache across UTC midnight', async () => {
  // 1) Keep pennant bars (68..84) 100% identical and vary ONLY pole bar TR (55..67) so ATR(14) at bar 84
  // crosses the 12% / 1.25 (= 9.6% of entry) threshold while structural SL stays tight (~6% <= 12%).
  const startMs = Date.UTC(2026, 5, 1, 0, 0, 0);
  const buildPattern = (poleExtraHigh: number): { bars4h: OhlcvBar[]; nowMs: number } => {
    const bars: OhlcvBar[] = [];
    for (let i = 0; i < 55; i++) {
      const p = 110 + Math.sin(i * 0.4) * 1.2;
      bars.push({
        open_time: startMs + i * FOUR_H_MS,
        open: p,
        high: p + 1.0,
        low: p - 1.0,
        close: p + 0.1,
        volume: 1000,
      });
    }
    const polePath = [112, 110, 108, 105, 102, 100, 98, 96.5, 95, 94.5, 94, 93.6, 93.2];
    for (let k = 0; k < polePath.length; k++) {
      const i = 55 + k;
      const p = polePath[k];
      bars.push({
        open_time: startMs + i * FOUR_H_MS,
        open: p + 0.8,
        high: p + 1.2 + poleExtraHigh,
        low: p - 0.8,
        close: p,
        volume: 1400,
      });
    }
    const pennantSpecs: Array<[number, number, number, number]> = [
      [93.0, 93.8, 92.0, 93.2], // 68: L1 = 92.0
      [93.2, 95.2, 92.8, 94.8], // 69
      [94.8, 97.2, 94.0, 96.8], // 70
      [96.8, 99.0, 96.2, 98.6], // 71
      [98.6, 100.0, 97.8, 98.8], // 72: H1 = 100.0
      [98.8, 99.1, 96.8, 97.2], // 73
      [97.2, 97.6, 95.2, 95.6], // 74
      [95.6, 96.0, 94.2, 94.6], // 75
      [94.6, 95.4, 93.6, 95.0], // 76: L2 = 93.6
      [95.0, 96.4, 94.4, 96.2], // 77
      [96.2, 97.2, 95.2, 96.8], // 78
      [96.8, 97.9, 96.0, 97.6], // 79
      [97.6, 98.4, 96.4, 97.0], // 80: H2 = 98.4
      [97.0, 97.4, 95.8, 96.2], // 81
      [96.2, 96.6, 95.5, 95.8], // 82
      [95.8, 96.2, 95.2, 95.5], // 83
    ];
    for (let k = 0; k < pennantSpecs.length; k++) {
      const i = 68 + k;
      const [o, h, l, c] = pennantSpecs[k];
      bars.push({
        open_time: startMs + i * FOUR_H_MS,
        open: o,
        high: h,
        low: l,
        close: c,
        volume: i >= 79 ? 500 : 900,
      });
    }
    // Breakdown bar at idx 84
    bars.push({
      open_time: startMs + 84 * FOUR_H_MS,
      open: 95.4,
      high: 95.6,
      low: 93.4,
      close: 93.6,
      volume: 2400,
    });
    return { bars4h: bars, nowMs: startMs + 85 * FOUR_H_MS };
  };

  const dailyBars = Array.from({ length: 60 }, (_, idx) =>
    makeBar(startMs - 50 * DAY_MS + idx * DAY_MS, 140 - idx * 0.6, 1, 1000)
  );

  // Just below the post-ATR 12% cap (ATR floor dominates over ~6% structural SL, yielding ~10–12% SL -> ACCEPTED)
  const nearCap = buildPattern(38);
  const detectedNearCap = detectBearPennantSetupsOn4h({
    symbol: 'ETHUSDT',
    bars4h: nearCap.bars4h,
    dailyBars,
    btcDailyBars: dailyBars,
    tier: 1,
    fundingBp: 0.5,
    apexOverlap: false,
    nowMs: nearCap.nowMs,
    lookbackClosedBars: 1,
  });
  assert.equal(detectedNearCap.length, 1, 'Setup just below post-ATR 12% cap must still detect');
  assert.ok(
    detectedNearCap[0].slDistPct > 9.0 && detectedNearCap[0].slDistPct <= 12.0,
    `Expected ATR-floor dominated slDistPct in (9%, 12%], got ${detectedNearCap[0].slDistPct}%`
  );

  // Just above the post-ATR 12% cap (identical pennant pivots & ~6.7% structural SL, but 1.25*ATR14 > 12% -> REJECTED!)
  const overCap = buildPattern(55);
  const detectedOverCap = detectBearPennantSetupsOn4h({
    symbol: 'ETHUSDT',
    bars4h: overCap.bars4h,
    dailyBars,
    btcDailyBars: dailyBars,
    tier: 1,
    fundingBp: 0.5,
    apexOverlap: false,
    nowMs: overCap.nowMs,
    lookbackClosedBars: 1,
  });
  assert.equal(
    detectedOverCap.length,
    0,
    'Setup where 1.25*ATR14 exceeds 12% Max-SL cap must be rejected even when structural SL <= 12%'
  );

  // 2) UTC Day Rollover cache invalidation test (20:05 UTC -> 23:55 UTC cache hit -> 00:05 UTC next day: only 4h < 6h TTL, must re-fetch 'D')
  const store = new SqliteStoreV7(':memory:');
  const cfg = loadRuntimeConfigFromEnv({ APEX_EXECUTION_MODE: 'SHADOW' });
  let clockMs = Date.UTC(2026, 11, 26, 20, 5, 0);
  let dailyFetches = 0;

  const mockClient = {
    getKlines: async (_sym: string, interval: string) => {
      if (interval === 'D') {
        dailyFetches += 1;
        return dailyBars;
      }
      return [];
    },
    getTickerBbo: async () => ({ bid1: 100, ask1: 100.1, lastPrice: 100, fundingRate: 0.0001 }),
  } as unknown as BybitV5Client;

  const radar = new BearPennantRadarService({
    store,
    client: mockClient,
    getConfig: () => cfg,
    nowFn: () => clockMs,
    onAlert: async () => true,
  });

  // First scheduled 4h scan at 20:05 UTC fetches all 40 daily series
  await radar.runScanCycle();
  const fetchesAfterDay1 = dailyFetches;
  assert.equal(fetchesAfterDay1, APEX_V7_UNIVERSE.length);

  // Same UTC day at 23:55 UTC (3h50m < 6h TTL, lookback scan without force4hScan) -> cache MUST hit (0 new daily fetches)
  clockMs = Date.UTC(2026, 11, 26, 23, 55, 0);
  await radar.runScanCycle({ lookbackDays: 1 });
  assert.equal(dailyFetches, fetchesAfterDay1, 'Same UTC day within 6h must hit daily cache');

  // Next scheduled 4h bucket at 00:05 UTC next day (only 4h00m < 6h TTL, yet crossed UTC midnight) -> MUST refresh daily cache!
  clockMs = Date.UTC(2026, 11, 27, 0, 5, 0);
  await radar.runScanCycle();
  assert.equal(
    dailyFetches,
    fetchesAfterDay1 + APEX_V7_UNIVERSE.length,
    'Crossing 00:00 UTC midnight must invalidate daily cache even when < 6h elapsed'
  );
  store.close();
});

test('Wave C: geminiDevilsAdvocate guards TinyCanvas against NaN/extreme coordinates and rejects thought-only Gemini responses', async () => {
  const extremeSetup = makeSampleRadarSetup({
    geometry: {
      ...makeSampleRadarSetup().geometry,
      h1: { openTime: Date.UTC(2026, 11, 1, 16, 0, 0), price: Number.NaN },
      upperLineAtBrk: 1e12,
      l1: { openTime: Date.UTC(2026, 11, 1, 8, 0, 0), price: -1e12 },
    },
  });

  const tStart = Date.now();
  const png = renderPennantChartPngBuffer(extremeSetup);
  const elapsedMs = Date.now() - tStart;
  assert.ok(png.length > 64 && png[0] === 137 && png[1] === 80 && png[2] === 78 && png[3] === 71);
  assert.ok(elapsedMs < 1_000, `Expected bounded TinyCanvas render < 1000ms, took ${elapsedMs}ms`);

  // Thought-only response MUST fail closed instead of parsing draft thought JSON as final answer
  const validSetup = makeSampleRadarSetup();
  await assert.rejects(
    () =>
      analyzeSetupWithGemini(validSetup, {
        apiKey: 'AIzaSyTestKeyLongEnough12345',
        model: 'gemini-3.6-pro',
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        thought: true,
                        text: JSON.stringify({
                          visualCleanliness: 'CLEAN',
                          visualSummary: 'Draft thought only',
                          nearbySupportHazard: false,
                          supportDetail: 'None',
                          top3Risks: ['R1', 'R2', 'R3'],
                          devilVerdict: 'Draft',
                        }),
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )) as typeof fetch,
      }),
    /thought-only/
  );
});
