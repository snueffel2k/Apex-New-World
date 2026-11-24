import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_RUNTIME_CONFIG } from '../src/server/config/runtimeConfig.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import {
  BybitV5Client,
  type BybitHttpRequest,
  type BybitTransport,
} from '../src/server/execution/bybitV5Client.ts';
import {
  checkPortfolioSlots,
  ExecutionEngineV7,
  rankCandidates,
} from '../src/server/execution/executionEngineV7.ts';
import {
  computeNextHourlyScanDelayMs,
  ReconcilerWatchdog,
  sendNtfyNotification,
} from '../src/server/execution/reconcilerWatchdog.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import type {
  BreadthSnapshot,
  BybitInstrumentSpec,
  OhlcvBar,
  PureSignalV7,
  RuntimeConfig,
} from '../src/shared/types.ts';

function makeSignal(overrides: Partial<PureSignalV7> = {}): PureSignalV7 {
  return {
    id: 'BTCUSDT_1764000000000_H-BULL',
    symbol: 'BTCUSDT',
    action: 'LONG',
    setupName: 'H-BULL',
    entryTsMs: 1_764_000_000_000,
    signalBarIndex: 100,
    pivotBarIndex: 98,
    entryPrice: 90_000,
    swing16SlPrice: 88_200, // 2.0% SL -> slAbsDist = 1800
    slDistPct: 2.0,
    rawSlPrice: 88_200,
    atr14: 600,
    wt1: 30.5,
    wt2: 28.0,
    htfTrend: 'BULL',
    htfAdx: 26.0,
    adx14: 24.0,
    divBars: 12,
    londonBlocked: false,
    volume30dUsd: 5_000_000_000,
    passesE1Pure: true,
    rejectReasons: [],
    ...overrides,
  };
}

function makeBreadth(longShare = 0.65, shortShare = 0.35): BreadthSnapshot {
  return {
    timestampMs: 1_764_000_000_000,
    mode: 'ALL40_40PCT',
    all40BullCount: Math.round(longShare * 40),
    all40TotalCount: 40,
    all40BullShare: longShare,
    maj10BullCount: Math.round(longShare * 10),
    maj10TotalCount: 10,
    maj10BullShare: longShare,
    longAlignedAll40: longShare,
    shortAlignedAll40: shortShare,
    longAlignedMaj10: longShare,
    shortAlignedMaj10: shortShare,
    passesLongAll40: longShare >= 0.4,
    passesShortAll40: shortShare >= 0.4,
    passesLongMaj10: longShare >= 0.5,
    passesShortMaj10: shortShare >= 0.5,
    symbols: [],
  };
}

interface MockBybitState {
  openOrders: Array<Record<string, unknown>>;
  positions: Array<Record<string, unknown>>;
  tradingStopCalls: Array<Record<string, unknown>>;
  cancelOrderCalls: Array<Record<string, unknown>>;
  createOrderCalls: Array<Record<string, unknown>>;
  failNextTradingStop: boolean;
  equityUsd: number;
}

function createMockBybitTransport(state: MockBybitState): BybitTransport {
  return async (req: BybitHttpRequest) => {
    const url = new URL(req.url);
    const endpoint = url.pathname;
    const body = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};

    const jsonOk = (result: Record<string, unknown>) => ({
      statusCode: 200,
      body: JSON.stringify({ retCode: 0, retMsg: 'OK', result }),
    });

    if (endpoint === '/v5/account/info') {
      return jsonOk({ marginMode: 'ISOLATED_MARGIN', unifiedMarginStatus: 6 });
    }
    if (endpoint === '/v5/position/set-leverage') {
      return jsonOk({});
    }
    if (endpoint === '/v5/account/wallet-balance') {
      return jsonOk({
        list: [{ totalEquity: String(state.equityUsd), totalAvailableBalance: String(state.equityUsd) }],
      });
    }
    if (endpoint === '/v5/market/instruments-info') {
      const sym = url.searchParams.get('symbol') ?? 'BTCUSDT';
      return jsonOk({
        list: [
          {
            symbol: sym,
            lotSizeFilter: { minOrderQty: '0.001', qtyStep: '0.001', minNotionalValue: '5.5' },
            priceFilter: { tickSize: '0.1' },
            leverageFilter: { maxLeverage: '10' },
          },
        ],
      });
    }
    if (endpoint === '/v5/order/realtime') {
      return jsonOk({ list: state.openOrders });
    }
    if (endpoint === '/v5/position/list') {
      return jsonOk({ list: state.positions });
    }
    if (endpoint === '/v5/order/create') {
      state.createOrderCalls.push(body);
      const orderId = `bybit_ord_${state.createOrderCalls.length}`;
      if (body.orderType === 'Limit') {
        state.openOrders.push({
          orderId,
          orderLinkId: body.orderLinkId,
          symbol: body.symbol,
          side: body.side,
          orderType: 'Limit',
          price: body.price,
          qty: body.qty,
          leavesQty: body.qty,
          cumExecQty: '0',
          avgPrice: '0',
          orderStatus: 'New',
          timeInForce: body.timeInForce,
          createdTime: String(Date.now()),
          updatedTime: String(Date.now()),
        });
      } else if (body.reduceOnly === true) {
        state.positions = state.positions.filter((p) => p.symbol !== body.symbol);
      }
      return jsonOk({ orderId, orderLinkId: body.orderLinkId });
    }
    if (endpoint === '/v5/order/cancel') {
      state.cancelOrderCalls.push(body);
      state.openOrders = state.openOrders.filter(
        (o) => o.orderLinkId !== body.orderLinkId && o.orderId !== body.orderId
      );
      return jsonOk({ orderId: body.orderId ?? '', orderLinkId: body.orderLinkId ?? '' });
    }
    if (endpoint === '/v5/position/trading-stop') {
      state.tradingStopCalls.push(body);
      if (state.failNextTradingStop) {
        state.failNextTradingStop = false;
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 10001,
            retMsg: 'Transient trading-stop failure',
            result: {},
          }),
        };
      }
      const pos = state.positions.find((p) => p.symbol === body.symbol);
      if (pos) {
        pos.stopLoss = body.stopLoss;
        pos.trailingStop = body.trailingStop;
        pos.activePrice = body.activePrice;
      }
      return jsonOk({});
    }

    return {
      statusCode: 404,
      body: JSON.stringify({ retCode: -1, retMsg: `Unhandled mock endpoint ${endpoint}`, result: {} }),
    };
  };
}

test('Deterministic ranker sorts by breadth share -> |wt1| -> 30d USD volume, and 3-slot guard enforces max 3 open / max 2 same-dir', () => {
  const breadth = makeBreadth(0.7, 0.45); // LONG aligned 0.70, SHORT aligned 0.45

  const sShort = makeSignal({
    id: 'SOLUSDT_1_H-BEAR',
    symbol: 'SOLUSDT',
    action: 'SHORT',
    setupName: 'H-BEAR',
    wt1: -45,
    volume30dUsd: 9_000_000_000,
  });
  const sLongLowWt1 = makeSignal({
    id: 'ETHUSDT_1_H-BULL',
    symbol: 'ETHUSDT',
    action: 'LONG',
    wt1: 26,
    volume30dUsd: 8_000_000_000,
  });
  const sLongHighWt1LowVol = makeSignal({
    id: 'AVAXUSDT_1_H-BULL',
    symbol: 'AVAXUSDT',
    action: 'LONG',
    wt1: 35,
    volume30dUsd: 1_000_000_000,
  });
  const sLongHighWt1HighVol = makeSignal({
    id: 'BTCUSDT_1_H-BULL',
    symbol: 'BTCUSDT',
    action: 'LONG',
    wt1: 35,
    volume30dUsd: 10_000_000_000,
  });

  const ranked = rankCandidates(
    [sShort, sLongLowWt1, sLongHighWt1LowVol, sLongHighWt1HighVol],
    breadth
  );
  assert.deepEqual(
    ranked.map((r) => r.signal.symbol),
    ['BTCUSDT', 'AVAXUSDT', 'ETHUSDT', 'SOLUSDT']
  );

  // Portfolio guard: 2 LONGs open -> 3rd LONG blocked, 1st SHORT allowed, 4th total blocked
  const openPos = [
    { symbol: 'BTCUSDT', side: 'LONG' as const },
    { symbol: 'AVAXUSDT', side: 'LONG' as const },
  ];
  assert.equal(checkPortfolioSlots(openPos, [], 'ETHUSDT', 'LONG', 3, 2).allowed, false);
  assert.equal(checkPortfolioSlots(openPos, [], 'BTCUSDT', 'SHORT', 3, 2).allowed, false);
  assert.equal(checkPortfolioSlots(openPos, [], 'SOLUSDT', 'SHORT', 3, 2).allowed, true);

  const pending = [{ symbol: 'SOLUSDT', side: 'SHORT' as const }];
  assert.equal(checkPortfolioSlots(openPos, pending, 'XRPUSDT', 'SHORT', 3, 2).allowed, false);
});

test('ReconcilerWatchdog cancels stale POST_ONLY_LIMIT orders after 45 minutes', async () => {
  const store = new SqliteStoreV7(':memory:');
  const state: MockBybitState = {
    openOrders: [],
    positions: [],
    tradingStopCalls: [],
    cancelOrderCalls: [],
    createOrderCalls: [],
    failNextTradingStop: false,
    equityUsd: 10_000,
  };
  const client = new BybitV5Client({
    apiKey: 'k',
    apiSecret: 's',
    transport: createMockBybitTransport(state),
    retryDelayMs: 0,
  });
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    allowDevLiveTrading: true,
  };
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
  const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });

  const t0 = 1_764_000_000_000;
  const sig = makeSignal({ entryTsMs: t0 });
  const placed = await engine.placeOneShotPostOnlyEntry({
    signal: sig,
    equityUsd: 10_000,
    nowMs: t0,
  });
  assert.equal(placed.placed, true);
  assert.equal(state.openOrders.length, 1);

  // At +44m, order must remain pending
  const r44 = await watchdog.reconcileOnce({ nowMs: t0 + 44 * 60_000 });
  assert.equal(r44.expiredOrderIds.length, 0);
  assert.equal(store.getPendingOrders().length, 1);

  // At +45m, order must be cancelled on Bybit and marked EXPIRED
  const r45 = await watchdog.reconcileOnce({ nowMs: t0 + 45 * 60_000 });
  assert.equal(r45.expiredOrderIds.length, 1);
  assert.equal(state.cancelOrderCalls.length, 1);
  assert.equal(state.openOrders.length, 0);
  assert.equal(store.getPendingOrders().length, 0);
  assert.equal(store.getOrderByLinkId(placed.order!.orderLinkId)?.status, 'EXPIRED');
  store.close();
});

test('Full AUTO_LIVE lifecycle: Signal -> PostOnly Limit -> Fill -> Atomic Hardware Chandelier (1.4R) with retry/self-heal & 140h time-stop', async () => {
  const store = new SqliteStoreV7(':memory:');
  const state: MockBybitState = {
    openOrders: [],
    positions: [],
    tradingStopCalls: [],
    cancelOrderCalls: [],
    createOrderCalls: [],
    failNextTradingStop: true, // First trading-stop call MUST fail to test self-heal!
    equityUsd: 10_000,
  };
  const client = new BybitV5Client({
    apiKey: 'k',
    apiSecret: 's',
    transport: createMockBybitTransport(state),
    retryDelayMs: 0,
  });
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    allowDevLiveTrading: true,
    riskPct: 1.0,
  };
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
  const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });

  const t0 = 1_764_000_000_000;
  const sig = makeSignal({
    entryTsMs: t0,
    entryPrice: 90_000,
    swing16SlPrice: 88_200, // slAbsDist = 1800
    slDistPct: 2.0,
  });

  const placed = await engine.placeOneShotPostOnlyEntry({
    signal: sig,
    equityUsd: 10_000,
    nowMs: t0,
  });
  assert.equal(placed.placed, true);
  assert.equal(placed.order?.riskUsd, 100);
  assert.equal(state.createOrderCalls[0].timeInForce, 'PostOnly');

  // Simulate Bybit fill: remove from openOrders and add open position without stopLoss/trailingStop
  const filledOrder = state.openOrders.pop()!;
  state.positions.push({
    symbol: 'BTCUSDT',
    side: 'Buy',
    size: String(filledOrder.qty),
    avgPrice: '90000',
    markPrice: '90100',
    leverage: '10',
    tradeMode: 1,
    stopLoss: '0',
    trailingStop: '0',
    unrealisedPnl: '5',
    cumRealisedPnl: '0',
    positionIdx: 0,
  });

  // Reconcile 1: detects fill, calls trading-stop -> fails -> hardwareStopVerified stays false
  const rec1 = await watchdog.reconcileOnce({ nowMs: t0 + 60_000 });
  assert.equal(rec1.filledOrderIds.length, 1);
  assert.equal(rec1.hardwareStopsAttached.length, 0);
  assert.equal(state.tradingStopCalls.length, 1);
  assert.equal(store.getOpenPositions()[0].hardwareStopVerified, false);

  // Reconcile 2: self-heals missing stopLoss/trailingStop via single atomic /v5/position/trading-stop
  const rec2 = await watchdog.reconcileOnce({ nowMs: t0 + 90_000 });
  assert.equal(rec2.hardwareStopsHealed.length, 1);
  assert.equal(state.tradingStopCalls.length, 2);
  const tsCall = state.tradingStopCalls[1];
  assert.equal(tsCall.stopLoss, '88200'); // 90000 - 1800
  assert.equal(tsCall.activePrice, '90720'); // 90000 + 0.4 * 1800
  assert.equal(tsCall.trailingStop, '2520'); // 1.4 * 1800
  assert.equal(tsCall.slTriggerBy, 'MarkPrice');
  assert.equal(store.getOpenPositions()[0].hardwareStopVerified, true);

  // Reconcile 3 at +140h: triggers 140h time-stop reduceOnly market close & computes true_r
  state.positions[0].markPrice = '91800'; // +1800 = +1R gross
  const rec3 = await watchdog.reconcileOnce({ nowMs: t0 + 60_000 + 140 * ONE_HOUR_MS });
  assert.equal(rec3.closedPositionIds.length, 1);
  assert.equal(state.createOrderCalls.length, 2);
  assert.equal(state.createOrderCalls[1].orderType, 'Market');
  assert.equal(state.createOrderCalls[1].reduceOnly, true);

  const closed = store.getClosedPositions(10)[0];
  assert.equal(closed.closeReason, 'TIME_STOP_140H');
  assert.ok(closed.trueR !== null && closed.trueR > 0.9 && closed.trueR < 1.05);
  store.close();
});

test('SHADOW mode simulates PostOnly limit fill, 1.4R chandelier trailing exit, and true_r accounting', async () => {
  const store = new SqliteStoreV7(':memory:');
  const client = new BybitV5Client({ retryDelayMs: 0 });
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'SHADOW',
    riskPct: 1.0,
    shadowEquityUsd: 10_000,
  };
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
  const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });

  const t0 = 1_764_000_000_000;
  const sig = makeSignal({
    entryTsMs: t0,
    entryPrice: 90_000,
    swing16SlPrice: 88_200, // slAbsDist = 1800, activation = 90720, trail = 2520
    slDistPct: 2.0,
  });

  const specMap = new Map<string, BybitInstrumentSpec>([
    ['BTCUSDT', { symbol: 'BTCUSDT', minQty: 0.001, qtyStep: 0.001, tickSize: 0.1, minNotionalUsd: 5.5 }],
  ]);

  const placed = await engine.placeOneShotPostOnlyEntry({
    signal: sig,
    equityUsd: 10_000,
    nowMs: t0,
    instrumentOverrides: specMap,
  });
  assert.equal(placed.placed, true);

  const bars: OhlcvBar[] = [
    // Bar 1: touches limitPrice 90000 -> fills
    { open_time: t0, open: 90_200, high: 90_300, low: 89_950, close: 90_100, volume: 100 },
    // Bar 2: rallies to 94520 -> activates chandelier (peak=94520, trail=94520-2520=92000)
    { open_time: t0 + ONE_HOUR_MS, open: 90_100, high: 94_520, low: 92_100, close: 94_000, volume: 120 },
    // Bar 3: pulls back to 91900 -> triggers 1.4R chandelier at 92000
    { open_time: t0 + 2 * ONE_HOUR_MS, open: 94_000, high: 94_100, low: 91_900, close: 92_100, volume: 90 },
  ];
  const barsMap = new Map<string, readonly OhlcvBar[]>([['BTCUSDT', bars]]);

  // Step 1: Fill on bar 1 (within 45m limit TTL)
  const rec1 = await watchdog.reconcileOnce({
    nowMs: t0 + 30 * 60_000,
    bars1hBySymbol: barsMap,
  });
  assert.equal(rec1.filledOrderIds.length, 1);
  assert.equal(store.getOpenPositions().length, 1);

  // Step 2: Trailing chandelier exit on bar 3
  const rec2 = await watchdog.reconcileOnce({
    nowMs: t0 + 3 * ONE_HOUR_MS,
    bars1hBySymbol: barsMap,
  });
  assert.equal(rec2.closedPositionIds.length, 1);
  const closed = store.getClosedPositions(10)[0];
  assert.equal(closed.closeReason, 'TRAILING_CHANDELIER_1_4R');
  assert.equal(closed.exitPrice, 92_000);
  assert.ok(closed.trueR !== null && closed.trueR > 1.0);
  store.close();
});

test('Hourly scan delay helper targets XX:00:05 UTC and ntfy is a safe no-op when topic is empty', async () => {
  const at59m50s = Date.UTC(2026, 10, 24, 12, 59, 50, 0);
  assert.equal(computeNextHourlyScanDelayMs(at59m50s), 15_000);

  const sent = await sendNtfyNotification({ topic: '', title: 'Test', message: 'No-op' });
  assert.equal(sent, false);
});
