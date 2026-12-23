import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { computeP0AComparison } from '../../phase3/lib/metrics.ts';
import type { DailyEquityPoint, P0ADailyDump } from '../../phase3/lib/types.ts';
import {
  DAY_MS,
  ONE_HOUR_MS,
  assertPitFreshAndCandlesCurrent,
  assertTrueFourWayUsdConservation,
  classifyContractExitReason,
  fetchAllFundingWithCursor,
  resolveExplicitSleeveRiskPct,
  type FundingSettlementItem,
} from '../lib/p5Guards.ts';
import {
  buildP0ADailyExport,
  createGuardedPitUniverseResolver,
  evaluateLegacyControlParity,
  loadPitMarketDataFromReadOnlyDb,
  type P0ATradeRecord,
} from '../lib/p0aEngine.ts';

// ============================================================================
// Test 1: P5.1 True 4-Way USD Conservation (positive & negative funding + drift)
// ============================================================================
test('P5.1: exact trade with negative & positive funding passes; 0.01 USD drift throws fatal error', () => {
  // Trade A: LONG with negative funding (paid) and exit slippage
  // entry=100, unslippedExit=110, actualExit=109.90, qty=2 -> gross=20, exitSlip=0.20, fees=0.22 => feeSlip=0.42
  // funding=-0.08 => realised = (109.90 - 100)*2 - 0.22 - 0.08 = 19.80 - 0.30 = 19.50
  const resNeg = assertTrueFourWayUsdConservation({
    grossUsd: 20.0,
    feeSlipUsd: 0.42,
    fundingUsd: -0.08,
    realisedPnlUsd: 19.5,
    cashflow: {
      side: 'LONG',
      qty: 2,
      entryPrice: 100,
      exitPrice: 109.9,
      unslippedExitPrice: 110,
      feesUsd: 0.22,
    },
  });
  assert.ok(resNeg.driftUsd <= 1e-6);

  // Trade B: SHORT with positive funding (received)
  // entry=50, exit=45, qty=4 -> gross=20, fees=0.15, funding=+0.35 => realised = 20 - 0.15 + 0.35 = 20.20
  const resPos = assertTrueFourWayUsdConservation({
    grossUsd: 20.0,
    feeSlipUsd: 0.15,
    fundingUsd: 0.35,
    realisedPnlUsd: 20.2,
    cashflow: {
      side: 'SHORT',
      qty: 4,
      entryPrice: 50,
      exitPrice: 45,
      feesUsd: 0.15,
    },
  });
  assert.ok(resPos.driftUsd <= 1e-6);

  // Injected 0.01 USD drift MUST throw fail-closed
  assert.throws(
    () =>
      assertTrueFourWayUsdConservation({
        grossUsd: 20.0,
        feeSlipUsd: 0.15,
        fundingUsd: 0.35,
        realisedPnlUsd: 20.21, // +0.01 USD drift
      }),
    /P5_1_USD_CONSERVATION_VIOLATION/
  );
});

// ============================================================================
// Test 2: P5.2 Uncapped Cursor-Paginated Funding Fetch (135 rows + fail-closed)
// ============================================================================
test('P5.2: 135 funding settlements across 50-item pages sum cleanly & dedupe; missing cursor on full page throws', async () => {
  const baseTs = Date.UTC(2024, 5, 1, 0, 0, 0);
  const allRows: FundingSettlementItem[] = [];
  for (let i = 0; i < 135; i++) {
    allRows.push({
      id: `fund-${String(i).padStart(4, '0')}`,
      symbol: 'BTCUSDT',
      funding: i % 2 === 0 ? -0.1 : 0.05,
      transactionTime: baseTs + i * 8 * ONE_HOUR_MS,
    });
  }
  const expectedSum = allRows.reduce((s, r) => s + r.funding, 0);

  // Simulate 3 pages (50, 50 + 1 boundary overlap duplicate, 35)
  const pages: Array<{ list: FundingSettlementItem[]; nextPageCursor: string }> = [
    { list: allRows.slice(0, 50), nextPageCursor: 'cursor-p2' },
    { list: [allRows[49], ...allRows.slice(50, 100)], nextPageCursor: 'cursor-p3' },
    { list: allRows.slice(100, 135), nextPageCursor: '' },
  ];

  let callIdx = 0;
  const res = await fetchAllFundingWithCursor({
    symbol: 'BTCUSDT',
    pageLimit: 50,
    fetchPage: async () => {
      const p = pages[callIdx];
      callIdx += 1;
      return p;
    },
  });

  assert.equal(res.pagesFetched, 3);
  assert.equal(res.items.length, 135);
  assert.equal(res.duplicatesRemoved, 1);
  assert.ok(Math.abs(res.totalFundingUsd - expectedSum) <= 1e-12);

  // Full 50-item page with empty nextPageCursor MUST fail closed
  await assert.rejects(
    () =>
      fetchAllFundingWithCursor({
        symbol: 'BTCUSDT',
        pageLimit: 50,
        fetchPage: async () => ({
          list: allRows.slice(0, 50),
          nextPageCursor: '',
        }),
      }),
    /P5_2_FUNDING_TRUNCATION_ERROR/
  );

  // Conflicting duplicate ID payload MUST fail closed
  await assert.rejects(
    () =>
      fetchAllFundingWithCursor({
        symbol: 'BTCUSDT',
        pageLimit: 50,
        fetchPage: async () => ({
          list: [
            allRows[0],
            { ...allRows[0], funding: allRows[0].funding + 1.0 },
          ],
          nextPageCursor: '',
        }),
      }),
    /P5_2_DUPLICATE_SETTLEMENT_CONFLICT/
  );
});

// ============================================================================
// Test 3: P5.3 Deterministic Contract Delisting Exit Classification
// ============================================================================
test('P5.3: execType=Settle and hard data-end yield CONTRACT_DELISTED; normal stop yields BYBIT_HARDWARE_EXIT', () => {
  const exitTs = Date.UTC(2024, 7, 15, 8, 0, 0);

  assert.equal(
    classifyContractExitReason({
      execType: 'Settle',
      exitTsMs: exitTs,
    }),
    'CONTRACT_DELISTED'
  );

  assert.equal(
    classifyContractExitReason({
      execType: 'Trade',
      exitTsMs: exitTs,
      isAtHardContractDataEnd: true,
    }),
    'CONTRACT_DELISTED'
  );

  assert.equal(
    classifyContractExitReason({
      execType: 'Trade',
      deliveryTimeMs: exitTs,
      exitTsMs: exitTs,
    }),
    'CONTRACT_DELISTED'
  );

  assert.equal(
    classifyContractExitReason({
      execType: 'Trade',
      deliveryTimeMs: null,
      exitTsMs: exitTs,
      isAtHardContractDataEnd: false,
    }),
    'BYBIT_HARDWARE_EXIT'
  );
});

// ============================================================================
// Test 4: P5.4 PIT Snapshot Recency & Stale-Candle-Freeze Guard
// ============================================================================
test('P5.4: stale passBarsDirectlyToScan candle and stale PIT month snapshot throw; fresh state passes', () => {
  const pitFebMs = Date.UTC(2024, 1, 1, 0, 0, 0); // 2024-02-01T00:00:00Z
  const pitJanMs = Date.UTC(2024, 0, 1, 0, 0, 0); // 2024-01-01T00:00:00Z
  const asOfMs = Date.UTC(2024, 1, 10, 12, 0, 5); // 2024-02-10T12:00:05Z
  const freshBarOpenMs = Date.UTC(2024, 1, 10, 11, 0, 0); // 11:00..12:00 closed
  const staleBarOpenMs = Date.UTC(2024, 1, 10, 10, 0, 0); // 1h stale!

  // Fresh PIT snapshot + fresh 1h bar passes
  assert.doesNotThrow(() =>
    assertPitFreshAndCandlesCurrent({
      asOfMs,
      pitSnapshotAsOfMs: pitFebMs,
      passBarsDirectlyToScan: true,
      latestClosed1hBarOpenMs: freshBarOpenMs,
      symbol: 'BTCUSDT',
    })
  );

  // Stale 1h bar under passBarsDirectlyToScan: true throws fail-closed
  assert.throws(
    () =>
      assertPitFreshAndCandlesCurrent({
        asOfMs,
        pitSnapshotAsOfMs: pitFebMs,
        passBarsDirectlyToScan: true,
        latestClosed1hBarOpenMs: staleBarOpenMs,
        symbol: 'BTCUSDT',
      }),
    /P5_4_STALE_CANDLE_FREEZE/
  );

  // Stale PIT month snapshot (Jan snapshot used in Feb) throws fail-closed
  assert.throws(
    () =>
      assertPitFreshAndCandlesCurrent({
        asOfMs,
        pitSnapshotAsOfMs: pitJanMs,
        passBarsDirectlyToScan: true,
        latestClosed1hBarOpenMs: freshBarOpenMs,
        symbol: 'BTCUSDT',
      }),
    /P5_4_STALE_PIT_SNAPSHOT/
  );
});

// ============================================================================
// Test 5: H3 Fail-Closed Risk-Config Guard (No Silent 0.0075 Fallback)
// ============================================================================
test('H3: missing s4bRiskPct throws fail-closed; explicit 0.005/0.005 and 0.00593/0.005 resolve independently', () => {
  assert.throws(
    () => resolveExplicitSleeveRiskPct({ e1RiskPct: 0.005 }),
    /H3_MISSING_OR_INVALID_S4B_RISK_PCT/
  );
  assert.throws(
    () => resolveExplicitSleeveRiskPct({ e1RiskPct: 0.005, s4bRiskPct: null }),
    /H3_MISSING_OR_INVALID_S4B_RISK_PCT/
  );
  assert.throws(
    () => resolveExplicitSleeveRiskPct({ s4bRiskPct: 0.005 }),
    /H3_MISSING_OR_INVALID_E1_RISK_PCT/
  );

  const eqRisk = resolveExplicitSleeveRiskPct({ e1RiskPct: 0.005, s4bRiskPct: 0.005 });
  assert.equal(eqRisk.e1RiskFraction, 0.005);
  assert.equal(eqRisk.s4bRiskFraction, 0.005);
  assert.equal(eqRisk.e1RiskPctConfig, 0.5);
  assert.equal(eqRisk.s4bRiskPctConfig, 0.5);

  const volPar = resolveExplicitSleeveRiskPct({ e1RiskPct: 0.00593, s4bRiskPct: 0.005 });
  assert.equal(volPar.e1RiskFraction, 0.00593);
  assert.equal(volPar.s4bRiskFraction, 0.005);
  assert.equal(volPar.e1RiskPctConfig, 0.593);
  assert.equal(volPar.s4bRiskPctConfig, 0.5);
});

// ============================================================================
// Test 6: Phase-3 Export Contract Compatibility (`research/phase3/lib/metrics.ts`)
// ============================================================================
test('Phase-3 export contract: buildP0ADailyExport validates 1:1 with computeP0AComparison including netted_conflict_count', () => {
  const startMs = Date.UTC(2023, 0, 1, 0, 0, 0);
  const endMs = Date.UTC(2024, 10, 30, 0, 0, 0);

  const syntheticTrades: P0ATradeRecord[] = [
    {
      positionId: 'pos-1',
      symbol: 'BTCUSDT',
      sleeve: 'E1_PURE',
      direction: 'LONG',
      entryTsMs: Date.UTC(2023, 0, 2, 1, 0, 0),
      exitTsMs: Date.UTC(2023, 0, 3, 5, 0, 0),
      era: 'Era 1',
      entryPrice: 16500,
      exitPrice: 17000,
      qty: 0.1,
      riskUsd: 7.5,
      targetRiskUsd: 7.5,
      grossUsd: 50,
      feeSlipCostUsd: 0.5,
      fundingUsd: 0,
      cashflowRealisedPnlUsd: 49.5,
      watchdogRealisedPnlUsd: 49.5,
      cashflowConservationDriftUsd: 0,
      watchdogDriftUsd: 0,
      grossR: 6.6667,
      feeSlipR: -0.0667,
      fundingR: 0,
      netPortfolioR: 6.6,
      netTradeR: 6.6,
      rawCloseReason: 'BYBIT_HARDWARE_EXIT',
      classifiedExitReason: 'BYBIT_HARDWARE_EXIT',
    },
    {
      positionId: 'pos-2',
      symbol: 'ETHUSDT',
      sleeve: 'S4B_SHORT',
      direction: 'SHORT',
      entryTsMs: Date.UTC(2023, 0, 5, 0, 0, 0),
      exitTsMs: Date.UTC(2023, 0, 6, 12, 0, 0),
      era: 'Era 1',
      entryPrice: 1250,
      exitPrice: 1270,
      qty: 0.5,
      riskUsd: 7.5,
      targetRiskUsd: 7.5,
      grossUsd: -10,
      feeSlipCostUsd: 0.2,
      fundingUsd: 0.1,
      cashflowRealisedPnlUsd: -10.1,
      watchdogRealisedPnlUsd: -10.1,
      cashflowConservationDriftUsd: 0,
      watchdogDriftUsd: 0,
      grossR: -1.3333,
      feeSlipR: -0.0267,
      fundingR: 0.0133,
      netPortfolioR: -1.3467,
      netTradeR: -1.3467,
      rawCloseReason: 'BYBIT_HARDWARE_EXIT',
      classifiedExitReason: 'BYBIT_HARDWARE_EXIT',
    },
  ];

  const exported = buildP0ADailyExport({
    variant: 'H3_EQUAL_RISK',
    presetKey: 'C1_VIP0_BASE',
    initialEquityUsd: 1500,
    finalEquityUsd: 1539.4,
    intrabarMaxDdPct: 1.2,
    e1RiskPct: 0.005,
    s4bRiskPct: 0.005,
    startMs,
    endMs,
    trades: syntheticTrades,
  });

  // Round-trip through JSON exactly like `run_s2_discovery.ts --p0a-daily-c1`
  const parsed = JSON.parse(JSON.stringify(exported)) as P0ADailyDump;
  assert.ok(Array.isArray(parsed.days));
  assert.equal(parsed.days.length, 700);
  assert.equal(parsed.days[0].dayKey, '2023-01-01');

  // Build synthetic S2 daily series overlapping BTCUSDT on 2023-01-02 and 2023-01-03 (2 conflict days)
  const s2DailySeries: DailyEquityPoint[] = parsed.days.map((d, idx) => ({
    dayKey: d.dayKey,
    dayStartMs: startMs + idx * DAY_MS,
    equityUsd: 1500 + idx * 5,
    dailyReturn: idx % 2 === 0 ? 0.004 : -0.001,
    dailyPortfolioR: idx % 2 === 0 ? 0.8 : -0.2,
    activeSymbols:
      d.dayKey === '2023-01-02' || d.dayKey === '2023-01-03' ? ['BTCUSDT'] : ['SOLUSDT'],
  }));

  const comparison = computeP0AComparison(s2DailySeries, parsed);
  assert.ok(comparison !== null);
  assert.equal(comparison.overlap_days, 700);
  assert.equal(comparison.netted_conflict_count, 2);
  assert.ok(Number.isFinite(comparison.daily_correlation));
  assert.ok(Number.isFinite(comparison.sharpe_lift));
  assert.equal(comparison.combo_window_start, '2023-01-01');
  assert.equal(comparison.combo_window_end, '2024-11-30');
});

// ============================================================================
// Test 7: In-Memory `node:sqlite` PIT Schema Loader & P5.4 Resolver
// ============================================================================
test('In-memory node:sqlite PIT loader builds causal schedule, excludes non-crypto, and guards freshness', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE pit_instruments (
        symbol TEXT PRIMARY KEY,
        contract_type TEXT NOT NULL,
        quote_coin TEXT NOT NULL,
        status TEXT NOT NULL,
        launch_time_ms INTEGER,
        delivery_time_ms INTEGER,
        funding_interval_min INTEGER NOT NULL DEFAULT 480,
        min_qty REAL NOT NULL,
        qty_step REAL NOT NULL,
        tick_size REAL NOT NULL,
        min_notional_usd REAL NOT NULL,
        max_leverage REAL NOT NULL,
        is_pre_listing INTEGER NOT NULL DEFAULT 0,
        first_closed_1d_ms INTEGER,
        first_closed_1h_ms INTEGER,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE pit_klines (
        symbol TEXT NOT NULL,
        interval TEXT NOT NULL,
        open_time INTEGER NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume REAL NOT NULL,
        turnover REAL NOT NULL,
        PRIMARY KEY (symbol, interval, open_time)
      );
      CREATE TABLE pit_funding (
        symbol TEXT NOT NULL,
        ts_ms INTEGER NOT NULL,
        funding_rate REAL NOT NULL,
        derived_interval_min INTEGER,
        PRIMARY KEY (symbol, ts_ms)
      );
    `);

    const startMs = Date.UTC(2024, 0, 1, 0, 0, 0);
    const endMs = Date.UTC(2024, 0, 2, 0, 0, 0);
    const matureFirstMs = startMs - 200 * DAY_MS;

    const insertInst = db.prepare(`
      INSERT INTO pit_instruments (
        symbol, contract_type, quote_coin, status, launch_time_ms, delivery_time_ms,
        funding_interval_min, min_qty, qty_step, tick_size, min_notional_usd,
        max_leverage, is_pre_listing, first_closed_1d_ms, first_closed_1h_ms, updated_at_ms
      ) VALUES (?, 'LinearPerpetual', 'USDT', 'Trading', ?, NULL, 480, 0.001, 0.001, 0.1, 5, 50, 0, ?, ?, ?)
    `);
    insertInst.run('BTCUSDT', matureFirstMs, matureFirstMs, matureFirstMs, startMs);
    insertInst.run('USDCUSDT', matureFirstMs, matureFirstMs, matureFirstMs, startMs); // excluded non-crypto
    insertInst.run('SPXUSDT', matureFirstMs, matureFirstMs, matureFirstMs, startMs); // retained crypto memecoin

    const insertKline = db.prepare(`
      INSERT INTO pit_klines (symbol, interval, open_time, open, high, low, close, volume, turnover)
      VALUES (?, ?, ?, 100, 101, 99, 100, 1000, ?)
    `);

    for (const [sym, turnover] of [
      ['BTCUSDT', 5_000_000_000],
      ['USDCUSDT', 9_000_000_000],
      ['SPXUSDT', 20_000_000],
    ] as const) {
      // Closed 1D bar before startMs
      insertKline.run(sym, '1D', startMs - 2 * DAY_MS, turnover);
      // 1h bars on 2024-01-01
      for (let h = 0; h < 6; h++) {
        insertKline.run(sym, '1h', startMs + h * ONE_HOUR_MS, turnover / 24);
      }
    }

    const loaded = loadPitMarketDataFromReadOnlyDb(db, startMs, endMs);
    assert.deepEqual(loaded.symbols, ['BTCUSDT', 'SPXUSDT']);
    // Plain-JS-Object V8 IC-Safety: bars must be monomorphic plain JS objects with numeric turnover
    const firstBar = loaded.bars1hBySymbol.get('BTCUSDT')?.[0] as unknown as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(firstBar), Object.prototype);
    assert.equal(typeof firstBar.turnover, 'number');
    assert.ok(Number.isFinite(firstBar.turnover));
    assert.ok(!loaded.symbols.includes('USDCUSDT'));

    const resolver = createGuardedPitUniverseResolver({
      schedule: loaded.pitSchedule,
      bars1hBySymbol: loaded.bars1hBySymbol,
      enforceCandleFreshness: true,
    });

    // At 2024-01-01T04:00:05Z, latest closed 1h bar is 03:00 -> both BTCUSDT and SPXUSDT are fresh
    assert.deepEqual(resolver(startMs + 4 * ONE_HOUR_MS + 5_000), ['BTCUSDT', 'SPXUSDT']);

    // Querying an unscheduled month (2024-02) MUST fail closed (P5.4)
    assert.throws(
      () => resolver(Date.UTC(2024, 1, 5, 0, 0, 5)),
      /P5_4_STALE_PIT_SNAPSHOT/
    );
  } finally {
    db.close();
  }
});

// ============================================================================
// Test 8: Legacy Control Parity Gate
// ============================================================================
test('LEGACY_CONTROL parity gate passes within tolerance and fails closed on drift > 1 trade or > 0.5R', () => {
  const passC1 = evaluateLegacyControlParity('C1_VIP0_BASE', {
    n_trades: 1152,
    net_trade_r: 125.8225,
    final_eq_usd: 1387.4825,
  });
  assert.equal(passC1.passed, true);

  const failTrades = evaluateLegacyControlParity('C1_VIP0_BASE', {
    n_trades: 1154,
    net_trade_r: 125.8225,
    final_eq_usd: 1387.4825,
  });
  assert.equal(failTrades.passed, false);

  const failNetR = evaluateLegacyControlParity('C2_POST_CASCADE', {
    n_trades: 1151,
    net_trade_r: 65.9,
    final_eq_usd: 930.0,
  });
  assert.equal(failNetR.passed, false);
});
