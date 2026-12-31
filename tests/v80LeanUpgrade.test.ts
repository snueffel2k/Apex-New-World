import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_RUNTIME_CONFIG, loadRuntimeConfigFromEnv } from '../src/server/config/runtimeConfig.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import { BybitV5Client, type BybitHttpRequest, type BybitHttpResponse } from '../src/server/execution/bybitV5Client.ts';
import { ExecutionEngineV7, rankCandidates } from '../src/server/execution/executionEngineV7.ts';
import { ReconcilerWatchdog } from '../src/server/execution/reconcilerWatchdog.ts';
import {
  checkForeignBotCollision,
  computeZeroLiqLeverage,
  evaluateDynamicFundingSqueezeVeto,
} from '../src/server/execution/safetyKernel.ts';
import { buildCausal4hBarsFrom1h } from '../src/server/quant/barSynthesis.ts';
import {
  DAY_MS,
  loadPersistedPitUniverseSnapshot,
  pitUniverseKvKey,
  refreshMonthlyLivePit40Universe,
  selectMonthlyPit40Universe,
  type LivePitCandidateMetrics,
} from '../src/server/quant/livePitUniverse.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import { S4B_DEFAULT_LIMIT_TTL_MS, scanXsecLeaderV7 } from '../src/server/quant/xsecLeaderSensor.ts';
import { isCryptoEligibleSymbol } from '../src/server/research/pitUniverse.ts';
import type {
  BreadthSnapshot,
  BybitInstrumentSpec,
  OhlcvBar,
  PositionRecord,
  PureSignalV7,
  RuntimeConfig,
} from '../src/shared/types.ts';
import { APEX_V7_UNIVERSE } from '../src/shared/universe.ts';

function makeSyntheticBreadth(params: {
  timestampMs: number;
  all40BullShare: number;
  all40TotalCount?: number;
}): BreadthSnapshot {
  const total = params.all40TotalCount ?? 40;
  const bull = Math.round(total * params.all40BullShare);
  return {
    timestampMs: params.timestampMs,
    mode: 'ALL40_40PCT',
    all40BullCount: bull,
    all40TotalCount: total,
    all40BullShare: params.all40BullShare,
    maj10BullCount: Math.round(10 * params.all40BullShare),
    maj10TotalCount: 10,
    maj10BullShare: params.all40BullShare,
    longAlignedAll40: params.all40BullShare,
    shortAlignedAll40: 1 - params.all40BullShare,
    longAlignedMaj10: params.all40BullShare,
    shortAlignedMaj10: 1 - params.all40BullShare,
    passesLongAll40: total >= 32 && params.all40BullShare >= 0.4,
    passesShortAll40: total >= 32 && 1 - params.all40BullShare >= 0.4,
    passesLongMaj10: params.all40BullShare >= 0.5,
    passesShortMaj10: 1 - params.all40BullShare >= 0.5,
    marketVolRatio24v30d: 1.0,
    inverseVolMultiplier: 1.0,
    symbols: [],
  };
}

function buildTrendSeries1h(params: {
  count: number;
  startTsMs: number;
  basePrice: number;
  hourlyReturn: number;
  wickFrac?: number;
}): OhlcvBar[] {
  const bars: OhlcvBar[] = [];
  const wick = params.wickFrac ?? 0.004;
  let price = params.basePrice;
  for (let i = 0; i < params.count; i++) {
    const open = price;
    const close = Math.max(0.001, open * (1 + params.hourlyReturn));
    const high = Math.max(open, close) * (1 + wick);
    const low = Math.min(open, close) * (1 - wick);
    bars.push({
      open_time: params.startTsMs + i * ONE_HOUR_MS,
      open: Number(open.toFixed(6)),
      high: Number(high.toFixed(6)),
      low: Number(low.toFixed(6)),
      close: Number(close.toFixed(6)),
      volume: 100_000,
      turnover: 100_000 * close,
    });
    price = close;
  }
  return bars;
}

function makeDailyBars(monthStartMs: number, days: number, dailyTurnoverUsd: number): OhlcvBar[] {
  const out: OhlcvBar[] = [];
  for (let i = days; i >= 1; i--) {
    const openTime = monthStartMs - i * DAY_MS;
    out.push({
      open_time: openTime,
      open: 10,
      high: 10.5,
      low: 9.5,
      close: 10,
      volume: dailyTurnoverUsd / 10,
      turnover: dailyTurnoverUsd,
    });
  }
  return out;
}

function makeSignal(overrides: Partial<PureSignalV7> & { symbol: string; action: 'LONG' | 'SHORT'; sleeve: 'E1_PURE' | 'S4B_XSEC' }): PureSignalV7 {
  const entryTsMs = overrides.entryTsMs ?? Date.UTC(2026, 8, 10, 0, 0, 0);
  const entryPrice = overrides.entryPrice ?? 100;
  const slPrice = overrides.swing16SlPrice ?? (overrides.action === 'LONG' ? 97 : 103);
  return {
    id: `${overrides.symbol}_${entryTsMs}_${overrides.sleeve}_${overrides.action}`,
    setupName: overrides.sleeve === 'S4B_XSEC' ? (overrides.action === 'LONG' ? 'S4B-LONG' : 'S4B-SHORT') : 'H-BEAR',
    entryTsMs,
    signalBarIndex: 250,
    pivotBarIndex: 248,
    entryPrice,
    swing16SlPrice: slPrice,
    slDistPct: 3.0,
    rawSlPrice: slPrice,
    atr14: 1.2,
    wt1: overrides.wt1 ?? (overrides.action === 'LONG' ? 32 : -32),
    wt2: 0,
    htfTrend: overrides.action === 'LONG' ? 'BULL' : 'BEAR',
    htfAdx: 28,
    adx14: 24,
    divBars: 0,
    londonBlocked: false,
    volume30dUsd: overrides.volume30dUsd ?? 1_000_000_000,
    passesE1Pure: true,
    rejectReasons: [],
    ...overrides,
  };
}

// ============================================================================
// T1: [M-18] Live Monthly Causal PIT-40 Selector, TradFi Exclusion, 40/50 Hysteresis, Fail-Closed Quorum & Open-Position Draining
// ============================================================================
test('v8.0-LEAN T1 (M-18): PIT-40 enforces 180d maturity, 2026 TradFi exclusion, 40/50 hysteresis, fail-closed quorum <36, and clean open-position draining without INV_02 self-lock', async () => {
  // 1. Expanded 2026 TradFi / equity / ETF / commodity / stablecoin exclusion while retaining SPXUSDT memecoin
  for (const tradFi of ['WMTUSDT', 'KOUSDT', 'PGUSDT', 'BACUSDT', 'SONYUSDT', 'TQQQUSDT', 'SQQQUSDT', 'IVVUSDT', 'XCUUSDT', 'RLUSDUSDT', 'USD1USDT', 'USDEUSDT', 'NVDAUSDT']) {
    assert.equal(isCryptoEligibleSymbol(tradFi), false, `${tradFi} must be excluded as non-crypto`);
  }
  assert.equal(isCryptoEligibleSymbol('SPXUSDT'), true, 'SPXUSDT memecoin must be retained');
  assert.equal(isCryptoEligibleSymbol('HYPEUSDT'), true);

  const monthStartMs = Date.UTC(2026, 9, 1, 0, 0, 0);
  const candidates: LivePitCandidateMetrics[] = [];

  // Build 55 mature crypto coins with strictly descending median turnover
  for (let i = 1; i <= 55; i++) {
    candidates.push({
      symbol: `COIN${String(i).padStart(2, '0')}USDT`,
      firstCandleOpenMs: monthStartMs - 200 * DAY_MS,
      latestCandleOpenMs: monthStartMs - DAY_MS,
      dailyTurnoversUsd: Array.from({ length: 180 }, () => (100 - i) * 1_000_000),
      contractStatus: 'Trading',
      isPreListing: false,
      deliveryTimeMs: null,
    });
  }
  // Add immature 179d high-turnover hype coin -> must be excluded!
  candidates.push({
    symbol: 'NEWCOINUSDT',
    firstCandleOpenMs: monthStartMs - 179 * DAY_MS,
    latestCandleOpenMs: monthStartMs - DAY_MS,
    dailyTurnoversUsd: Array.from({ length: 179 }, () => 999_000_000),
    contractStatus: 'Trading',
  });
  // Add TradFi stock perp with huge turnover -> must be excluded!
  candidates.push({
    symbol: 'WMTUSDT',
    firstCandleOpenMs: monthStartMs - 300 * DAY_MS,
    latestCandleOpenMs: monthStartMs - DAY_MS,
    dailyTurnoversUsd: Array.from({ length: 180 }, () => 999_000_000),
    contractStatus: 'Trading',
  });
  // Add delisting-scheduled coin -> must be excluded!
  candidates.push({
    symbol: 'DELISTMEUSDT',
    firstCandleOpenMs: monthStartMs - 300 * DAY_MS,
    latestCandleOpenMs: monthStartMs - DAY_MS,
    dailyTurnoversUsd: Array.from({ length: 180 }, () => 999_000_000),
    contractStatus: 'Trading',
    deliveryTimeMs: monthStartMs + 5 * DAY_MS,
  });

  // Previous universe contained COIN01..COIN38 + COIN45 (rank 45 -> retained by 40/50 hysteresis!) + COIN51 (rank 51 -> rotated out!)
  const prevUniverse = [
    ...Array.from({ length: 38 }, (_, i) => `COIN${String(i + 1).padStart(2, '0')}USDT`),
    'COIN45USDT',
    'COIN51USDT',
  ];

  const sel = selectMonthlyPit40Universe(candidates, { monthStartMs, prevUniverse });
  assert.equal(sel.ok, true);
  assert.equal(sel.symbols.length, 40);
  assert.ok(sel.symbols.includes('COIN45USDT'), 'Rank-45 incumbent must be retained by 40/50 hysteresis');
  assert.ok(!sel.symbols.includes('COIN51USDT'), 'Rank-51 incumbent must rotate out');
  assert.ok(sel.symbols.includes('COIN39USDT'), 'Top non-incumbent COIN39 must rotate in to fill slot #40');
  assert.ok(!sel.symbols.includes('NEWCOINUSDT'), '179d coin must be rejected (< 180d maturity)');
  assert.ok(!sel.symbols.includes('WMTUSDT'), 'TradFi stock perp must be excluded');
  assert.ok(!sel.symbols.includes('DELISTMEUSDT'), 'Scheduled delivery contract must be excluded');
  assert.deepEqual(sel.added, ['COIN39USDT']);
  assert.deepEqual(sel.removed, ['COIN51USDT']);

  // 2. Fail-closed quorum (< 36/40) preserves prior valid persisted snapshot in SQLite kv (INV_09 env-scoped)
  const store = new SqliteStoreV7(':memory:');
  try {
    const mockInstruments: BybitInstrumentSpec[] = Array.from({ length: 42 }, (_, i) => ({
      symbol: `PIT${String(i + 1).padStart(2, '0')}USDT`,
      minQty: 1,
      qtyStep: 1,
      tickSize: 0.01,
      minNotionalUsd: 5.5,
      maxLeverage: 10,
      contractStatus: 'Trading',
    }));

    const goodClient = {
      getInstrumentsInfo: async () => mockInstruments,
      getAllTickersBbo: async () =>
        new Map(
          mockInstruments.map((inst, idx) => [
            inst.symbol,
            {
              symbol: inst.symbol,
              bid1Price: 10,
              ask1Price: 10.01,
              lastPrice: 10,
              markPrice: 10,
              turnover24h: (100 - idx) * 1_000_000,
            },
          ])
        ),
      getKlines: async (sym: string) => {
        const idx = Number(sym.replace(/\D/g, '')) || 1;
        return makeDailyBars(monthStartMs, 195, (100 - idx) * 1_000_000);
      },
    };

    const r1 = await refreshMonthlyLivePit40Universe({
      client: goodClient,
      store,
      bybitEnvironment: 'DEMO',
      nowMs: monthStartMs + 10_000,
    });
    assert.equal(r1.refreshed, true);
    assert.equal(r1.snapshot?.symbols.length, 40);
    assert.equal(r1.snapshot?.monthKey, '2026-10');
    // Strict INV_09 isolation: MAINNET must NOT see DEMO snapshot!
    assert.equal(loadPersistedPitUniverseSnapshot(store, 'MAINNET'), null);
    assert.ok(store.getKv(pitUniverseKvKey('DEMO')));

    // Next month API outage returning only 10 coins (< 36 quorum) -> must fail closed & preserve 2026-10 snapshot!
    const brokenClient = {
      ...goodClient,
      getInstrumentsInfo: async () => mockInstruments.slice(0, 10),
    };
    const nextMonthMs = Date.UTC(2026, 10, 1, 0, 0, 10);
    const r2 = await refreshMonthlyLivePit40Universe({
      client: brokenClient,
      store,
      bybitEnvironment: 'DEMO',
      nowMs: nextMonthMs,
    });
    assert.equal(r2.refreshed, false);
    assert.match(r2.fallbackReason ?? '', /PIT_UNIVERSE_QUORUM_FAILED/);
    assert.equal(r2.snapshot?.monthKey, '2026-10', 'Prior valid PIT-40 snapshot must be preserved on quorum failure');

    // 3. Open position on a rotated-out symbol (`OLDCOINUSDT`) drains cleanly without INV_02 foreign-bot self-locking
    const openRotatedPos: PositionRecord = {
      id: 'pos_rotated_out',
      orderLinkId: 'v7-d_oldcoin_1',
      signalId: 'sig_oldcoin_1',
      sleeve: 'S4B_XSEC',
      symbol: 'OLDCOINUSDT',
      side: 'SHORT',
      qty: 10,
      entryPrice: 10,
      slPrice: 10.3,
      trailingStopDist: 0.48,
      activationPrice: 9.82,
      trailR: 1.6,
      activationR: 0.6,
      timeStopHours: 120,
      timeStopAnchorMs: monthStartMs - 10 * ONE_HOUR_MS,
      rolloverCount: 0,
      riskUsd: 3.0,
      slDistPct: 3.0,
      leverage: 10,
      marginMode: 'ISOLATED_MARGIN',
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
      status: 'OPEN',
      openedAtMs: monthStartMs - 10 * ONE_HOUR_MS,
      closedAtMs: null,
      exitPrice: null,
      realisedPnlUsd: null,
      feesUsd: 0,
      fundingUsd: 0,
      trueR: null,
      closeReason: null,
      hardwareStopVerified: true,
    };
    store.insertPosition(openRotatedPos);

    const knownSymbols = new Set(
      store.getOpenPositions('AUTO_LIVE', 'DEMO').map((p) => p.symbol)
    );
    const collision = checkForeignBotCollision(
      [],
      [
        {
          symbol: 'OLDCOINUSDT',
          side: 'Sell',
          size: 10,
          avgPrice: 10,
          markPrice: 9.9,
          leverage: 10,
          tradeMode: 1,
          stopLoss: 10.3,
          trailingStop: 0,
          unrealisedPnl: 1,
          cumRealisedPnl: 0,
          positionIdx: 0,
        },
      ],
      knownSymbols
    );
    assert.equal(collision.blockAutoLive, false, 'Rotated-out open position must NEVER trigger INV_02 foreign-bot lock');
  } finally {
    store.close();
  }
});

// ============================================================================
// T2: [OPT-03] Signal-Anchored Time-Stop + [NEW-04] S4B Same-Symbol Rollover
// ============================================================================
test('v8.0-LEAN T2 (OPT-03 + NEW-04): Time-Stop anchors to signalEntryTsMs and S4B rollover monotonically extends anchor without widening SL (INV_04) or duplicating orders (INV_03)', async () => {
  const store = new SqliteStoreV7(':memory:');
  try {
    const signalTsMs = Date.UTC(2026, 8, 10, 0, 0, 0);
    const fillTsMs = signalTsMs + 40 * 60_000; // Filled 40 minutes after 00:00 UTC signal!
    const config: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'SHADOW',
      bybitEnvironment: 'DEMO',
    };
    const dummyClient = new BybitV5Client({
      environment: 'DEMO',
      transport: async () => ({ statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }) }),
    });
    const engine = new ExecutionEngineV7({ store, client: dummyClient, getConfig: () => config });
    const watchdog = new ReconcilerWatchdog({ store, client: dummyClient, engine, getConfig: () => config });

    // Insert S4B order with explicit signalEntryTsMs (00:00 UTC), filled 40m later (00:40 UTC)
    store.insertOrder({
      id: 'ord_s4b_1',
      orderLinkId: 'v7-sh_s4b_1',
      bybitOrderId: null,
      signalId: 'sig_s4b_1',
      sleeve: 'S4B_XSEC',
      symbol: 'ETHUSDT',
      side: 'SHORT',
      qty: 1,
      limitPrice: 100,
      slPrice: 103,
      trailingStopDist: 4.8,
      activationPrice: 98.2,
      trailR: 1.6,
      activationR: 0.6,
      limitTtlMs: 60 * 60_000,
      timeStopHours: 120,
      riskUsd: 3,
      slDistPct: 3,
      mode: 'SHADOW',
      bybitEnv: 'ALL',
      status: 'PENDING_LIMIT',
      createdAtMs: signalTsMs + 10_000,
      updatedAtMs: signalTsMs + 10_000,
      filledAtMs: null,
      fillPrice: null,
      cancelReason: null,
      entryOrderType: 'POST_ONLY',
      signalEntryTsMs: signalTsMs,
    });

    store.fillOrderAndInsertPosition({
      orderLinkId: 'v7-sh_s4b_1',
      updatedAtMs: fillTsMs,
      filledAtMs: fillTsMs,
      fillPrice: 100,
      position: {
        id: 'pos_s4b_1',
        orderLinkId: 'v7-sh_s4b_1',
        signalId: 'sig_s4b_1',
        sleeve: 'S4B_XSEC',
        symbol: 'ETHUSDT',
        side: 'SHORT',
        qty: 1,
        entryPrice: 100,
        slPrice: 103,
        trailingStopDist: 4.8,
        activationPrice: 98.2,
        trailR: 1.6,
        activationR: 0.6,
        timeStopHours: 120,
        riskUsd: 3,
        slDistPct: 3,
        leverage: 10,
        marginMode: 'ISOLATED_MARGIN',
        mode: 'SHADOW',
        bybitEnv: 'ALL',
        status: 'OPEN',
        openedAtMs: fillTsMs,
        closedAtMs: null,
        exitPrice: null,
        realisedPnlUsd: null,
        feesUsd: 0,
        fundingUsd: 0,
        trueR: null,
        closeReason: null,
        hardwareStopVerified: true,
      },
    });

    const opened = store.getOpenPositions('SHADOW')[0];
    assert.equal(opened.openedAtMs, fillTsMs);
    assert.equal(opened.timeStopAnchorMs, signalTsMs, 'OPT-03: timeStopAnchorMs must initialize from order.signalEntryTsMs');
    assert.equal(opened.rolloverCount, 0);

    // 1. Rollover on Day +2 (48h later) monotonically extends timeStopAnchorMs without changing openedAtMs or slPrice
    const day2SignalTs = signalTsMs + 48 * ONE_HOUR_MS;
    const rolled = store.rolloverPositionTimeStopAnchor(opened.id, day2SignalTs);
    assert.ok(rolled);
    assert.equal(rolled.timeStopAnchorMs, day2SignalTs);
    assert.equal(rolled.rolloverCount, 1);
    assert.equal(rolled.openedAtMs, fillTsMs, 'INV_08: rollover must NEVER mutate openedAtMs');
    assert.equal(rolled.slPrice, 103, 'INV_04: rollover must NEVER widen slPrice');

    // Idempotent duplicate rollover for same timestamp -> returns null, rolloverCount unchanged
    const dupRoll = store.rolloverPositionTimeStopAnchor(opened.id, day2SignalTs);
    assert.equal(dupRoll, null);
    assert.equal(store.getOpenPositions('SHADOW')[0].rolloverCount, 1);

    // 2. At original signalTsMs + 120h (Day 5), position must STILL be OPEN because rollover extended anchor to Day 2 + 120h = Day 7!
    const flatBars = buildTrendSeries1h({
      count: 200,
      startTsMs: signalTsMs - 2 * ONE_HOUR_MS,
      basePrice: 100,
      hourlyReturn: 0,
      wickFrac: 0.002,
    });
    const barsMap = new Map<string, OhlcvBar[]>([['ETHUSDT', flatBars]]);
    await watchdog.reconcileOnce({ nowMs: signalTsMs + 120 * ONE_HOUR_MS, bars1hBySymbol: barsMap });
    assert.equal(store.getOpenPositions('SHADOW').length, 1, 'Rolled-over position must remain open past original 120h');

    // 3. At day2SignalTs + 120h (Day 7 exact signal boundary — BEFORE fillTsMs + 48h + 120h!), OPT-03 closes it via TIME_STOP_120H!
    await watchdog.reconcileOnce({ nowMs: day2SignalTs + 120 * ONE_HOUR_MS, bars1hBySymbol: barsMap });
    assert.equal(store.getOpenPositions('SHADOW').length, 0, 'OPT-03 must trigger TIME_STOP_120H strictly at timeStopAnchorMs + 120h');
    const closed = store.getClosedPositions(5, 'SHADOW')[0];
    assert.equal(closed.closeReason, 'TIME_STOP_120H');
    assert.equal(closed.rolloverCount, 1);
  } finally {
    store.close();
  }
});

// ============================================================================
// T3: [NEW-03] S4B 60m Limit-TTL Expiration
// ============================================================================
test('v8.0-LEAN T3 (NEW-03): S4B default limit TTL is 60m and expires unfilled orders at 60m', async () => {
  assert.equal(S4B_DEFAULT_LIMIT_TTL_MS, 60 * 60_000);
  assert.equal(DEFAULT_RUNTIME_CONFIG.s4bLimitTtlMs, 60 * 60_000);
  assert.equal(loadRuntimeConfigFromEnv({}).s4bLimitTtlMs, 60 * 60_000);

  const store = new SqliteStoreV7(':memory:');
  try {
    const t0 = Date.UTC(2026, 8, 10, 0, 0, 0);
    const config: RuntimeConfig = { ...DEFAULT_RUNTIME_CONFIG, executionMode: 'SHADOW' };
    const dummyClient = new BybitV5Client({
      environment: 'DEMO',
      transport: async () => ({ statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }) }),
    });
    const engine = new ExecutionEngineV7({ store, client: dummyClient, getConfig: () => config });
    const watchdog = new ReconcilerWatchdog({ store, client: dummyClient, engine, getConfig: () => config });

    store.insertOrder({
      id: 'ord_ttl_60m',
      orderLinkId: 'v7-sh_ttl_60m',
      bybitOrderId: null,
      signalId: 'sig_ttl_60m',
      sleeve: 'S4B_XSEC',
      symbol: 'SOLUSDT',
      side: 'SHORT',
      qty: 2,
      limitPrice: 105, // Above market so it never fills
      slPrice: 108,
      trailingStopDist: 4.8,
      activationPrice: 103.2,
      trailR: 1.6,
      activationR: 0.6,
      limitTtlMs: config.s4bLimitTtlMs,
      timeStopHours: 120,
      riskUsd: 6,
      slDistPct: 2.857,
      mode: 'SHADOW',
      bybitEnv: 'ALL',
      status: 'PENDING_LIMIT',
      createdAtMs: t0,
      updatedAtMs: t0,
      filledAtMs: null,
      fillPrice: null,
      cancelReason: null,
      entryOrderType: 'POST_ONLY',
      signalEntryTsMs: t0,
    });

    const bars = buildTrendSeries1h({ count: 5, startTsMs: t0, basePrice: 100, hourlyReturn: 0, wickFrac: 0.002 });
    const barsMap = new Map<string, OhlcvBar[]>([['SOLUSDT', bars]]);

    // At 59m: still pending
    await watchdog.reconcileOnce({ nowMs: t0 + 59 * 60_000, bars1hBySymbol: barsMap });
    assert.equal(store.getPendingOrders('SHADOW').length, 1);

    // At 61m: expired!
    await watchdog.reconcileOnce({ nowMs: t0 + 61 * 60_000, bars1hBySymbol: barsMap });
    assert.equal(store.getPendingOrders('SHADOW').length, 0);
    assert.equal(store.getOrderByLinkId('v7-sh_ttl_60m')?.status, 'EXPIRED');
  } finally {
    store.close();
  }
});

// ============================================================================
// T4: [NEW-02 / M-15] <= 120m Dynamic-Funding-Squeeze-Veto (Unit + End-to-End S4B & E1)
// ============================================================================
test('v8.0-LEAN T4 (NEW-02 / M-15): Dynamic funding squeeze veto blocks <=120m adverse squeezes on both sleeves while allowing normal 480m funding', async () => {
  // Unit tests
  const short1hSqueeze = evaluateDynamicFundingSqueezeVeto({
    side: 'SHORT',
    fundingRateDecimal: -0.0005, // -5bp/hour = -1.2%/day squeeze!
    fundingIntervalMin: 60,
  });
  assert.equal(short1hSqueeze.blocked, true);
  assert.match(short1hSqueeze.reason ?? '', /^DYNAMIC_FUNDING_SQUEEZE_VETO_60M_/);

  const short2hSqueeze = evaluateDynamicFundingSqueezeVeto({
    side: 'SHORT',
    fundingRateDecimal: -0.0002,
    fundingIntervalMin: 120,
  });
  assert.equal(short2hSqueeze.blocked, true);

  const short8hNormal = evaluateDynamicFundingSqueezeVeto({
    side: 'SHORT',
    fundingRateDecimal: -0.0005,
    fundingIntervalMin: 480,
  });
  assert.equal(short8hNormal.blocked, false, '480m normal interval must not trigger dynamic squeeze veto');

  const short1hPositive = evaluateDynamicFundingSqueezeVeto({
    side: 'SHORT',
    fundingRateDecimal: 0.0003,
    fundingIntervalMin: 60,
  });
  assert.equal(short1hPositive.blocked, false, 'Positive funding pays shorts and must not block SHORT');

  const long1hSqueeze = evaluateDynamicFundingSqueezeVeto({
    side: 'LONG',
    fundingRateDecimal: 0.0005,
    fundingIntervalMin: 60,
  });
  assert.equal(long1hSqueeze.blocked, true);

  const long1hMild = evaluateDynamicFundingSqueezeVeto({
    side: 'LONG',
    fundingRateDecimal: 0.0002,
    fundingIntervalMin: 60,
  });
  assert.equal(long1hMild.blocked, false);

  // Integration check in ExecutionEngineV7: S4B SHORT #1 (60m negative funding) is vetoed; S4B SHORT #2 (480m negative funding) is placed!
  const store = new SqliteStoreV7(':memory:');
  try {
    const startTsMs = Date.UTC(2026, 7, 1, 0, 0, 0);
    const targetEntryTsMs = Date.UTC(2026, 7, 25, 0, 0, 0); // > 480h for EMA480 breadth
    const bars1hBySymbol = new Map<string, OhlcvBar[]>();
    const bars4hBySymbol = new Map<string, OhlcvBar[]>();

    // Create 40 symbols: bottom 2 (idx 39 & 38) are clear downtrends; top 10 mild uptrend -> bear breadth <= 0.55
    APEX_V7_UNIVERSE.forEach((sym, idx) => {
      const hourlyReturn = idx < 10 ? 0.0002 : -0.0001 - (idx - 10) * 0.00004;
      const bars1h = buildTrendSeries1h({
        count: 600,
        startTsMs,
        basePrice: 100,
        hourlyReturn,
        wickFrac: 0.003,
      });
      bars1hBySymbol.set(sym, bars1h);
      bars4hBySymbol.set(sym, buildCausal4hBarsFrom1h(bars1h));
    });

    const worstSym = APEX_V7_UNIVERSE[39];
    const secondWorstSym = APEX_V7_UNIVERSE[38];

    const transport = async (req: BybitHttpRequest): Promise<BybitHttpResponse> => {
      if (req.url.includes('/v5/market/tickers')) {
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 0,
            retMsg: 'OK',
            result: {
              list: [
                {
                  symbol: worstSym,
                  bid1Price: '50',
                  ask1Price: '50.01',
                  lastPrice: '50',
                  markPrice: '50',
                  fundingRate: '-0.0008',
                  fundingIntervalHour: '1', // 60m dynamic squeeze -> MUST BLOCK S4B!
                },
                {
                  symbol: secondWorstSym,
                  bid1Price: '50',
                  ask1Price: '50.01',
                  lastPrice: '50',
                  markPrice: '50',
                  fundingRate: '-0.0008',
                  fundingIntervalHour: '8', // 480m normal -> MUST ALLOW S4B (GUARD-2 is E1-only)!
                },
              ],
            },
          }),
        };
      }
      return { statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }) };
    };

    const config: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'SHADOW',
      e1MaxPitRank: 0, // isolate S4B execution path
      s4bEnabled: true,
      s4bAllowLong: false,
      dynamicFundingSqueezeVetoEnabled: true,
      pitUniverseRotationEnabled: false,
    };
    const client = new BybitV5Client({ environment: 'DEMO', transport, retryDelayMs: 0 });
    const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });

    const res = await engine.runHourlyScanCycle({
      nowMs: targetEntryTsMs + 10_000,
      bars1hBySymbol,
      bars4hBySymbol,
      executeEntries: true,
    });

    const worstOutcome = res.outcomes.find((o) => o.symbol === worstSym && o.sleeve === 'S4B_XSEC');
    const secondOutcome = res.outcomes.find((o) => o.symbol === secondWorstSym && o.sleeve === 'S4B_XSEC');
    assert.ok(worstOutcome, `Expected S4B outcome for ${worstSym}`);
    assert.equal(worstOutcome.placed, false);
    assert.match(worstOutcome.reason, /^DYNAMIC_FUNDING_SQUEEZE_VETO_60M_/);
    assert.ok(secondOutcome, `Expected S4B outcome for ${secondWorstSym}`);
    assert.equal(secondOutcome.placed, true, '480m negative-funding S4B SHORT must NOT be blocked by M-15 or GUARD-2');
    assert.equal(secondOutcome.order?.signalEntryTsMs, targetEntryTsMs, 'OPT-03: placed order must persist signalEntryTsMs');
  } finally {
    store.close();
  }
});

// ============================================================================
// T5: [M-11] Absolute Negative Momentum Sign Invariant + [M-14] 00:00 UTC S4B Priority
// ============================================================================
test('v8.0-LEAN T5 (M-11 + M-14): S4B rejects non-negative SHORT scores and rankCandidates prioritizes S4B ahead of E1 with directional score sort', () => {
  // 1. M-11 in scanXsecLeaderV7: all 40 coins have positive returns -> bottom-2 still have score > 0 -> MUST be rejected!
  const startTsMs = Date.UTC(2026, 7, 1, 0, 0, 0);
  const targetEntryTsMs = Date.UTC(2026, 7, 11, 0, 0, 0);
  const alignedBarOpenMs = targetEntryTsMs - ONE_HOUR_MS;
  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const bars4hBySymbol = new Map<string, OhlcvBar[]>();

  APEX_V7_UNIVERSE.forEach((sym, idx) => {
    const hourlyReturn = 0.0005 + (40 - idx) * 0.00005; // strictly positive across all 40 coins!
    const bars1h = buildTrendSeries1h({
      count: 300,
      startTsMs,
      basePrice: 100,
      hourlyReturn,
      wickFrac: 0.003,
    });
    bars1hBySymbol.set(sym, bars1h);
    bars4hBySymbol.set(sym, buildCausal4hBarsFrom1h(bars1h));
  });

  const signals = scanXsecLeaderV7({
    bars1hBySymbol,
    bars4hBySymbol,
    breadth: makeSyntheticBreadth({ timestampMs: targetEntryTsMs, all40BullShare: 0.4 }),
    targetBarOpenTimeMs: alignedBarOpenMs,
  });
  assert.equal(signals.length, 2);
  for (const sig of signals) {
    assert.equal(sig.passesE1Pure, false, 'M-11: positive-score coin must NEVER pass as S4B SHORT');
    assert.ok(
      sig.rejectReasons.some((r) => r.startsWith('S4B_NON_NEGATIVE_SCORE_')),
      `Expected S4B_NON_NEGATIVE_SCORE reject reason, got ${sig.rejectReasons.join(',')}`
    );
  }

  // 2. M-14 & M-11 directional sort in rankCandidates
  const breadth = makeSyntheticBreadth({ timestampMs: targetEntryTsMs, all40BullShare: 0.35 });
  const e1Sig = makeSignal({ symbol: 'BTCUSDT', action: 'SHORT', sleeve: 'E1_PURE', wt1: -45 });
  const s4bStrongBear = makeSignal({ symbol: 'DOGEUSDT', action: 'SHORT', sleeve: 'S4B_XSEC', xsecScore: -4.2 });
  const s4bWeakBear = makeSignal({ symbol: 'ADAUSDT', action: 'SHORT', sleeve: 'S4B_XSEC', xsecScore: -1.5 });
  const s4bWrongSign = makeSignal({ symbol: 'SOLUSDT', action: 'SHORT', sleeve: 'S4B_XSEC', xsecScore: 8.0 });

  const ranked = rankCandidates([e1Sig, s4bWrongSign, s4bWeakBear, s4bStrongBear], breadth);
  assert.deepEqual(
    ranked.map((r) => `${r.signal.sleeve}:${r.signal.symbol}`),
    [
      'S4B_XSEC:DOGEUSDT', // -4.2 -> directional +4.2 (top!)
      'S4B_XSEC:ADAUSDT',  // -1.5 -> directional +1.5
      'S4B_XSEC:SOLUSDT',  // +8.0 -> directional -8.0 (bottom of S4B, NEVER ranked first by Math.abs!)
      'E1_PURE:BTCUSDT',   // M-14: E1 comes after S4B at 00:00 UTC!
    ]
  );

  // Explicit opt-out s4bFirst: false preserves legacy E1-first order
  const legacyOrder = rankCandidates([e1Sig, s4bStrongBear], breadth, breadth.mode, { s4bFirst: false });
  assert.equal(legacyOrder[0].signal.sleeve, 'E1_PURE');
});

// ============================================================================
// T6: [M-20] MMR Leverage Hardening + Governance Trial Register Integrity (append-only docs K>=12 vs artifacts K=0)
// ============================================================================
test('v8.0-LEAN T6 (M-20 + Governance): computeZeroLiqLeverage uses 55/slDistPct and trial registers preserve append-only K>=12 (docs) and K=0 (artifacts)', () => {
  assert.equal(computeZeroLiqLeverage(5.0), 10);
  assert.equal(computeZeroLiqLeverage(6.0), 9);
  assert.equal(computeZeroLiqLeverage(6.4), 8);
  assert.equal(computeZeroLiqLeverage(8.0), 6);
  assert.equal(computeZeroLiqLeverage(10.0), 5);
  assert.equal(computeZeroLiqLeverage(55.0), 1);

  const docsRegister = JSON.parse(
    fs.readFileSync(path.resolve('docs/research/trial_register.json'), 'utf8')
  ) as {
    K: number;
    trials: Array<{
      trial_id: string;
      k_index?: number | null;
      status: string;
      holdout_unlocked?: boolean;
    }>;
  };
  const maxKIndex = docsRegister.trials.reduce(
    (mx, t) => (typeof t.k_index === 'number' ? Math.max(mx, t.k_index) : mx),
    0
  );
  assert.ok(docsRegister.K >= 12, `Expected append-only docs trial_register K >= 12 (got ${docsRegister.K})`);
  assert.equal(docsRegister.K, maxKIndex, 'docs/research/trial_register.json header K must match max(k_index)');

  const v80Trial = docsRegister.trials.find((t) => t.trial_id === 'K3_V80_LEAN_B0_HARDENED_PIT40');
  assert.ok(v80Trial, 'Expected K3_V80_LEAN_B0_HARDENED_PIT40 in docs/research/trial_register.json');
  assert.equal(v80Trial.status, 'PROMOTED_V80_LEAN');

  for (const k of [8, 9, 10, 11, 12]) {
    const entry = docsRegister.trials.find((t) => t.k_index === k);
    assert.ok(entry, `Expected Wave-1/Wave-2 K=${k} entry in docs/research/trial_register.json`);
    assert.equal(entry.status, 'FAST_FAIL_ERA2');
    assert.equal(entry.holdout_unlocked, false);
  }

  const artifactsRegister = JSON.parse(
    fs.readFileSync(path.resolve('artifacts/trial_register.json'), 'utf8')
  ) as { K: number };
  assert.equal(artifactsRegister.K, 0, 'Canonical baseline artifacts/trial_register.json must remain untouched at K=0');
});

// ============================================================================
// T7: End-to-End ExecutionEngineV7 Rollover (NEW-04), E1 Isolation, & ActiveUniverse Diagnostics
// ============================================================================
test('v8.0-LEAN T7 (E2E): runHourlyScanCycle executes NEW-04 S4B rollover without duplicate order/phantom, blocks E1 rollover, and exposes activeUniverse diagnostics', async () => {
  const store = new SqliteStoreV7(':memory:');
  try {
    const startTsMs = Date.UTC(2026, 7, 1, 0, 0, 0);
    const targetEntryTsMs = Date.UTC(2026, 7, 25, 0, 0, 0);
    const prevSignalTsMs = targetEntryTsMs - 48 * ONE_HOUR_MS;
    const bars1hBySymbol = new Map<string, OhlcvBar[]>();
    const bars4hBySymbol = new Map<string, OhlcvBar[]>();

    APEX_V7_UNIVERSE.forEach((sym, idx) => {
      const hourlyReturn = idx < 10 ? 0.0002 : -0.0001 - (idx - 10) * 0.00004;
      const bars1h = buildTrendSeries1h({
        count: 600,
        startTsMs,
        basePrice: 100,
        hourlyReturn,
        wickFrac: 0.003,
      });
      bars1hBySymbol.set(sym, bars1h);
      bars4hBySymbol.set(sym, buildCausal4hBarsFrom1h(bars1h));
    });

    const worstSym = APEX_V7_UNIVERSE[39];      // Open S4B SHORT -> MUST roll over!
    const secondWorstSym = APEX_V7_UNIVERSE[38]; // Open E1 SHORT -> MUST NOT roll over (INV_03)!

    store.insertPosition({
      id: 'pos_existing_s4b',
      orderLinkId: 'v7-sh_existing_s4b',
      signalId: 'sig_existing_s4b',
      sleeve: 'S4B_XSEC',
      symbol: worstSym,
      side: 'SHORT',
      qty: 2,
      entryPrice: 50,
      slPrice: 52,
      trailingStopDist: 3.2,
      activationPrice: 48.8,
      trailR: 1.6,
      activationR: 0.6,
      timeStopHours: 120,
      timeStopAnchorMs: prevSignalTsMs,
      rolloverCount: 0,
      riskUsd: 4,
      slDistPct: 4,
      leverage: 10,
      marginMode: 'ISOLATED_MARGIN',
      mode: 'SHADOW',
      bybitEnv: 'ALL',
      status: 'OPEN',
      openedAtMs: prevSignalTsMs + 15 * 60_000,
      closedAtMs: null,
      exitPrice: null,
      realisedPnlUsd: null,
      feesUsd: 0,
      fundingUsd: 0,
      trueR: null,
      closeReason: null,
      hardwareStopVerified: true,
    });

    store.insertPosition({
      id: 'pos_existing_e1',
      orderLinkId: 'v7-sh_existing_e1',
      signalId: 'sig_existing_e1',
      sleeve: 'E1_PURE',
      symbol: secondWorstSym,
      side: 'SHORT',
      qty: 2,
      entryPrice: 50,
      slPrice: 52,
      trailingStopDist: 2.8,
      activationPrice: 49.2,
      trailR: 1.4,
      activationR: 0.4,
      timeStopHours: 140,
      timeStopAnchorMs: prevSignalTsMs,
      rolloverCount: 0,
      riskUsd: 4,
      slDistPct: 4,
      leverage: 10,
      marginMode: 'ISOLATED_MARGIN',
      mode: 'SHADOW',
      bybitEnv: 'ALL',
      status: 'OPEN',
      openedAtMs: prevSignalTsMs + 15 * 60_000,
      closedAtMs: null,
      exitPrice: null,
      realisedPnlUsd: null,
      feesUsd: 0,
      fundingUsd: 0,
      trueR: null,
      closeReason: null,
      hardwareStopVerified: true,
    });

    const config: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'SHADOW',
      bybitEnvironment: 'DEMO',
      e1MaxPitRank: 15,
      s4bEnabled: true,
      s4bAllowLong: false,
      s4bRolloverEnabled: true,
      dynamicFundingSqueezeVetoEnabled: false,
      pitUniverseRotationEnabled: true,
    };
    const dummyClient = new BybitV5Client({
      environment: 'DEMO',
      transport: async () => ({ statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }) }),
    });
    const engine = new ExecutionEngineV7({ store, client: dummyClient, getConfig: () => config });
    const watchdog = new ReconcilerWatchdog({ store, client: dummyClient, engine, getConfig: () => config });

    const res = await engine.runHourlyScanCycle({
      nowMs: targetEntryTsMs + 10_000,
      bars1hBySymbol,
      bars4hBySymbol,
      pitRankBySymbol: null, // Isolate S4B execution path cleanly
      executeEntries: true,
    });

    const rolloverOutcome = res.outcomes.find((o) => o.symbol === worstSym && o.sleeve === 'S4B_XSEC');
    const e1BlockedOutcome = res.outcomes.find((o) => o.symbol === secondWorstSym && o.sleeve === 'S4B_XSEC');

    assert.ok(rolloverOutcome);
    assert.equal(rolloverOutcome.placed, false, 'Rollover must NOT place a duplicate order (INV_03)');
    assert.match(rolloverOutcome.reason, /^S4B_ROLLOVER_EXTENDED:/);

    assert.ok(e1BlockedOutcome);
    assert.equal(e1BlockedOutcome.placed, false);
    assert.match(e1BlockedOutcome.reason, /PORTFOLIO_GUARD/, 'S4B signal must NOT roll over an E1_PURE open position');

    // Verify SQLite position state
    const updatedS4b = store.getOpenPositions('SHADOW').find((p) => p.id === 'pos_existing_s4b')!;
    assert.equal(updatedS4b.timeStopAnchorMs, targetEntryTsMs);
    assert.equal(updatedS4b.rolloverCount, 1);
    assert.equal(updatedS4b.openedAtMs, prevSignalTsMs + 15 * 60_000, 'openedAtMs must remain untouched');
    assert.equal(updatedS4b.slPrice, 52, 'SL must NEVER widen on rollover');

    const unchangedE1 = store.getOpenPositions('SHADOW').find((p) => p.id === 'pos_existing_e1')!;
    assert.equal(unchangedE1.timeStopAnchorMs, prevSignalTsMs);
    assert.equal(unchangedE1.rolloverCount, 0);

    // Zero duplicate orders placed & no false phantom recorded for rolled-over symbol
    assert.equal(store.getPendingOrders('SHADOW').length, 0);
    const activePhantoms = store.getActivePhantomTrades('SHADOW');
    assert.equal(
      activePhantoms.some((ph) => ph.symbol === worstSym),
      false,
      'Rolled-over S4B signal must NOT be logged as a blocked phantom trade'
    );

    // Verify activeUniverse diagnostics are exposed on watchdog.getRuntimeDiagnostics()
    const diag = watchdog.getRuntimeDiagnostics();
    assert.ok(diag.activeUniverse);
    assert.equal(diag.activeUniverse.mode, 'STATIC_40');
    assert.equal(diag.activeUniverse.count, 40);
  } finally {
    store.close();
  }
});

