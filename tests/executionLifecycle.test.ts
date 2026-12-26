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
  clampPostOnlyLimitToBbo,
  ExecutionEngineV7,
  rankCandidates,
} from '../src/server/execution/executionEngineV7.ts';
import {
  computeNextHourlyScanDelayMs,
  ReconcilerWatchdog,
  sendNtfyNotification,
} from '../src/server/execution/reconcilerWatchdog.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import { BybitV5DigitalTwin } from '../src/server/verification/bybitV5DigitalTwin.ts';
import { FormalInvariantOracle } from '../src/server/verification/invariantOracle.ts';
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
  closedPnl: Array<Record<string, unknown>>;
  fundingSettlements: Array<Record<string, unknown>>;
  tradingStopCalls: Array<Record<string, unknown>>;
  cancelOrderCalls: Array<Record<string, unknown>>;
  createOrderCalls: Array<Record<string, unknown>>;
  failNextTradingStop: boolean;
  failNextCancelOrder: boolean;
  simulateTimeout110072: boolean;
  equityUsd: number;
}

function createMockBybitState(overrides: Partial<MockBybitState> = {}): MockBybitState {
  return {
    openOrders: [],
    positions: [],
    closedPnl: [],
    fundingSettlements: [],
    tradingStopCalls: [],
    cancelOrderCalls: [],
    createOrderCalls: [],
    failNextTradingStop: false,
    failNextCancelOrder: false,
    simulateTimeout110072: false,
    equityUsd: 10_000,
    ...overrides,
  };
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
    if (endpoint === '/v5/market/kline') {
      return jsonOk({ list: [] });
    }
    if (endpoint === '/v5/order/realtime') {
      return jsonOk({ list: state.openOrders });
    }
    if (endpoint === '/v5/position/list') {
      return jsonOk({ list: state.positions });
    }
    if (endpoint === '/v5/position/closed-pnl') {
      return jsonOk({ list: state.closedPnl });
    }
    if (endpoint === '/v5/account/transaction-log') {
      return jsonOk({ list: state.fundingSettlements });
    }
    if (endpoint === '/v5/order/create') {
      state.createOrderCalls.push(body);
      const orderId = `bybit_ord_${state.createOrderCalls.length}`;
      if (state.simulateTimeout110072 && body.orderType === 'Limit') {
        const existing = state.openOrders.find((o) => o.orderLinkId === body.orderLinkId);
        if (existing) {
          return {
            statusCode: 200,
            body: JSON.stringify({
              retCode: 110072,
              retMsg: 'OrderLinkedID is duplicate',
              result: {},
            }),
          };
        }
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
        throw new Error('socket hang up timeout');
      }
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
      if (state.failNextCancelOrder) {
        state.failNextCancelOrder = false;
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 110001,
            retMsg: 'Order does not exist / already filled',
            result: {},
          }),
        };
      }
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
        if (body.activePrice !== undefined) pos.activePrice = body.activePrice;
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

test('ReconcilerWatchdog cancels stale POST_ONLY_LIMIT orders after 45 minutes and does NOT mark EXPIRED if cancel fails (P0-1)', async () => {
  const store = new SqliteStoreV7(':memory:');
  const state = createMockBybitState({ failNextCancelOrder: true });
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

  // At +45m first attempt: cancelOrder fails -> MUST NOT mark EXPIRED!
  const r45Fail = await watchdog.reconcileOnce({ nowMs: t0 + 45 * 60_000 });
  assert.equal(r45Fail.expiredOrderIds.length, 0);
  assert.equal(store.getPendingOrders().length, 1);

  // Next tick: cancelOrder succeeds -> marked EXPIRED cleanly
  const r45Ok = await watchdog.reconcileOnce({ nowMs: t0 + 45 * 60_000 + 30_000 });
  assert.equal(r45Ok.expiredOrderIds.length, 1);
  assert.equal(state.openOrders.length, 0);
  assert.equal(store.getPendingOrders().length, 0);
  assert.equal(store.getOrderByLinkId(placed.order!.orderLinkId)?.status, 'EXPIRED');
  store.close();
});

test('P0-1 & P0-2: Order filled at 44:50 or partially filled at 45m TTL adopts live position + attaches Chandelier instead of orphaning', async () => {
  const store = new SqliteStoreV7(':memory:');
  const state = createMockBybitState();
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

  // Simulate partial fill (50% filled, 50% still resting in openOrders) at +45m10s
  state.openOrders[0].cumExecQty = '0.025';
  state.openOrders[0].leavesQty = '0.030';
  state.openOrders[0].orderStatus = 'PartiallyFilled';
  state.positions.push({
    symbol: 'BTCUSDT',
    side: 'Buy',
    size: '0.025',
    avgPrice: '90000',
    markPrice: '90100',
    leverage: '10',
    tradeMode: 1,
    stopLoss: '0',
    trailingStop: '0',
    unrealisedPnl: '2.5',
    cumRealisedPnl: '0',
    positionIdx: 0,
  });

  const rec = await watchdog.reconcileOnce({ nowMs: t0 + 45 * 60_000 + 10_000 });
  assert.equal(rec.expiredOrderIds.length, 0);
  assert.equal(rec.filledOrderIds.length, 1);
  assert.equal(rec.hardwareStopsAttached.length, 1);

  const adopted = store.getOpenPositions('AUTO_LIVE');
  assert.equal(adopted.length, 1);
  assert.equal(adopted[0].qty, 0.025);
  assert.equal(adopted[0].hardwareStopVerified, true);
  store.close();
});

test('Full AUTO_LIVE lifecycle: Signal -> PostOnly Limit -> Fill -> Chandelier self-heal (P0-4 activePrice/currentSl) -> Real /v5/position/closed-pnl & funding (P0-3)', async () => {
  const store = new SqliteStoreV7(':memory:');
  const state = createMockBybitState({ failNextTradingStop: true });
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
    chandelierMode: 'BYBIT_LASTPRICE_TICK',
    riskPct: 1.0,
  };
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
  const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });

  const t0 = 1_764_000_000_000;
  const sig = makeSignal({
    entryTsMs: t0,
    entryPrice: 90_000,
    swing16SlPrice: 88_200, // slAbsDist = 1800, activation = 90720
    slDistPct: 2.0,
  });

  const placed = await engine.placeOneShotPostOnlyEntry({
    signal: sig,
    equityUsd: 10_000,
    nowMs: t0,
  });
  assert.equal(placed.placed, true);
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
  assert.equal(store.getOpenPositions('AUTO_LIVE')[0].hardwareStopVerified, false);

  // P0-4: Simulate markPrice ALREADY above activePrice (91200 > 90720) AND tighter manual SL (89000 > 88200)
  state.positions[0].markPrice = '91200';
  state.positions[0].stopLoss = '89000';
  const rec2 = await watchdog.reconcileOnce({ nowMs: t0 + 90_000 });
  assert.equal(rec2.hardwareStopsHealed.length, 1);
  assert.equal(state.tradingStopCalls.length, 2);
  const tsCall = state.tradingStopCalls[1];
  assert.equal(tsCall.stopLoss, '89000'); // Preserved tighter SL (never widened back to 88200!)
  assert.equal(tsCall.activePrice, undefined); // Omitted because markPrice 91200 >= 90720!
  assert.equal(tsCall.trailingStop, '2520');
  assert.equal(store.getOpenPositions('AUTO_LIVE')[0].hardwareStopVerified, true);

  // P1-4: Switch mode to SHADOW while live position is open -> Reconciler MUST STILL manage it!
  config.executionMode = 'SHADOW';

  // Simulate hardware trailing exit on Bybit with real /v5/position/closed-pnl + funding settlement
  state.positions = [];
  state.closedPnl.push({
    symbol: 'BTCUSDT',
    orderId: 'close-1',
    side: 'Sell',
    qty: String(filledOrder.qty),
    closedSize: String(filledOrder.qty),
    avgEntryPrice: '90000',
    avgExitPrice: '94500',
    closedPnl: '245.50',
    openFee: '1.0',
    closeFee: '2.5',
    leverage: '10',
    createdTime: String(t0 + 180_000),
    updatedTime: String(t0 + 180_000),
  });
  state.fundingSettlements.push({
    id: 'fund-1',
    symbol: 'BTCUSDT',
    funding: '-0.85',
    transactionTime: String(t0 + 120_000),
  });

  const rec3 = await watchdog.reconcileOnce({ nowMs: t0 + 190_000 });
  assert.equal(rec3.closedPositionIds.length, 1);

  const closed = store.getClosedPositions(10, 'AUTO_LIVE')[0];
  assert.equal(closed.closeReason, 'BYBIT_HARDWARE_EXIT');
  assert.equal(closed.exitPrice, 94500);
  assert.equal(closed.realisedPnlUsd, 245.5);
  assert.equal(closed.feesUsd, 3.5);
  assert.equal(closed.fundingUsd, -0.85);
  store.close();
});

test('P1-3: placeOneShotPostOnlyEntry recovers from socket timeout + 110072 duplicate orderLinkId', async () => {
  const store = new SqliteStoreV7(':memory:');
  const state = createMockBybitState({ simulateTimeout110072: true });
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

  const placed = await engine.placeOneShotPostOnlyEntry({
    signal: makeSignal(),
    equityUsd: 10_000,
    nowMs: 1_764_000_000_000,
  });
  assert.equal(placed.placed, true);
  assert.ok(placed.order?.bybitOrderId);
  assert.equal(store.getPendingOrders('AUTO_LIVE').length, 1);
  store.close();
});

test('P1-6: SHADOW mode enforces strict zero same-candle lookback (trailing update applies from t+1 only)', async () => {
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
    // Bar 1 (forming at t0 + 30m): touches limitPrice 90000 -> fills within 45m TTL AND drops below SL inside bar 1 (must NOT evaluate fill bar for exit)
    { open_time: t0, open: 90_200, high: 90_300, low: 89_950, close: 90_100, volume: 100 },
    // Bar 2: rallies to 94520 (trail candidate = 92000) AND drops to 91500 inside same bar -> MUST NOT exit on bar 2 at 92000!
    { open_time: t0 + ONE_HOUR_MS, open: 90_100, high: 94_520, low: 91_500, close: 94_000, volume: 120 },
    // Bar 3: pulls back to 91900 -> triggers 1.4R chandelier at 92000 carried over from bar 2
    { open_time: t0 + 2 * ONE_HOUR_MS, open: 94_000, high: 94_100, low: 91_900, close: 92_100, volume: 90 },
  ];
  const barsMap = new Map<string, readonly OhlcvBar[]>([['BTCUSDT', bars]]);

  // Step 1: Fill on forming Bar 1 at +30m (strictly within 45m TTL!)
  const rec1 = await watchdog.reconcileOnce({
    nowMs: t0 + 30 * 60_000,
    bars1hBySymbol: barsMap,
  });
  assert.equal(rec1.filledOrderIds.length, 1);
  assert.equal(rec1.expiredOrderIds.length, 0);
  assert.equal(store.getOpenPositions('SHADOW').length, 1);

  // Step 2: After bar 2 closes -> position MUST STILL BE OPEN (no same-candle lookback!)
  const recBar2 = await watchdog.reconcileOnce({
    nowMs: t0 + 2 * ONE_HOUR_MS,
    bars1hBySymbol: barsMap,
  });
  assert.equal(recBar2.closedPositionIds.length, 0);
  assert.equal(store.getOpenPositions('SHADOW').length, 1);

  // Step 3: Trailing chandelier exit on bar 3
  const rec2 = await watchdog.reconcileOnce({
    nowMs: t0 + 3 * ONE_HOUR_MS,
    bars1hBySymbol: barsMap,
  });
  assert.equal(rec2.closedPositionIds.length, 1);
  const closed = store.getClosedPositions(10, 'SHADOW')[0];
  assert.equal(closed.closeReason, 'TRAILING_CHANDELIER_1_4R');
  assert.equal(closed.exitPrice, 92_000);
  assert.ok(closed.trueR !== null && closed.trueR > 1.0);
  store.close();
});

test('P0-3 & P0-7: AUTO_LIVE TIME_STOP_140H calls reduceOnly market order + closed-pnl/funding, and invalid BYBIT_ENV throws', async () => {
  const { resolveBybitEnvironment } = await import('../src/server/config/runtimeConfig.ts');
  assert.throws(() => resolveBybitEnvironment({ BYBIT_ENV: 'INVALID_ENV' }), /Invalid BYBIT_ENV/);
  assert.equal(resolveBybitEnvironment({ BYBIT_ENV: 'testnet' }), 'TESTNET');
  assert.equal(resolveBybitEnvironment({ BYBIT_ENV: 'demo' }), 'DEMO');
  assert.equal(resolveBybitEnvironment({}), 'TESTNET');

  const store = new SqliteStoreV7(':memory:');
  const state = createMockBybitState();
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
  const sig = makeSignal({ entryTsMs: t0 });
  const placed = await engine.placeOneShotPostOnlyEntry({
    signal: sig,
    equityUsd: 10_000,
    nowMs: t0,
  });
  assert.equal(placed.placed, true);

  const filledOrder = state.openOrders.pop()!;
  state.positions.push({
    symbol: 'BTCUSDT',
    side: 'Buy',
    size: String(filledOrder.qty),
    avgPrice: '90000',
    markPrice: '90500',
    leverage: '10',
    tradeMode: 1,
    stopLoss: '88200',
    trailingStop: '2520',
    activePrice: '90720',
    unrealisedPnl: '27.5',
    cumRealisedPnl: '0',
    positionIdx: 0,
  });

  await watchdog.reconcileOnce({ nowMs: t0 + 60_000 });
  assert.equal(store.getOpenPositions('AUTO_LIVE').length, 1);

  const closeTs = t0 + 60_000 + 140 * ONE_HOUR_MS + 1000;
  state.closedPnl.push({
    symbol: 'BTCUSDT',
    orderId: 'time-stop-close',
    side: 'Sell',
    qty: String(filledOrder.qty),
    closedSize: String(filledOrder.qty),
    avgEntryPrice: '90000',
    avgExitPrice: '91000',
    closedPnl: '52.2',
    openFee: '1.1',
    closeFee: '1.7',
    leverage: '10',
    createdTime: String(closeTs),
    updatedTime: String(closeTs),
  });
  state.fundingSettlements.push({
    id: 'fund-ts-1',
    symbol: 'BTCUSDT',
    funding: '-0.40',
    transactionTime: String(t0 + 24 * ONE_HOUR_MS),
  });

  const recClose = await watchdog.reconcileOnce({ nowMs: closeTs });
  assert.equal(recClose.closedPositionIds.length, 1);
  const marketCloseOrder = state.createOrderCalls.find(
    (c) => c.orderType === 'Market' && c.reduceOnly === true
  );
  assert.ok(marketCloseOrder, 'Expected reduceOnly Market close order on TIME_STOP_140H');
  assert.equal(marketCloseOrder.qty, String(filledOrder.qty));

  const closed = store.getClosedPositions(10, 'AUTO_LIVE')[0];
  assert.equal(closed.closeReason, 'TIME_STOP_140H');
  assert.equal(closed.exitPrice, 91_000);
  assert.equal(closed.realisedPnlUsd, 52.2);
  assert.equal(closed.feesUsd, 2.8);
  assert.equal(closed.fundingUsd, -0.4);
  store.close();
});

test('P0-4, P1-1, P1-2: attachHardwareChandelier catches INV-02 without throwing, scan updates last_scan_at_ms on empty scans, and scanInFlight coalesces concurrent scans', async () => {
  const store = new SqliteStoreV7(':memory:');
  const client = new BybitV5Client({
    apiKey: 'k',
    apiSecret: 's',
    transport: createMockBybitTransport(createMockBybitState()),
  });
  const config: RuntimeConfig = { ...DEFAULT_RUNTIME_CONFIG };
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });

  // Empty scan still updates last_scan_at_ms (P1-1)
  const nowMs = Date.UTC(2026, 10, 24, 15, 0, 5);
  const [scanA, scanB] = await Promise.all([
    engine.runHourlyScanCycle({ nowMs, symbols: ['BTCUSDT'] }),
    engine.runHourlyScanCycle({ nowMs, symbols: ['BTCUSDT'] }),
  ]);
  assert.strictEqual(scanA, scanB, 'Concurrent scans must coalesce via scanInFlightPromise');
  assert.equal(store.getKv<number>('last_scan_at_ms'), nowMs);

  // attachHardwareChandelier returns { ok: false, error } instead of throwing uncaught on INV-02 violation
  const { attachHardwareChandelier } = await import('../src/server/execution/executionEngineV7.ts');
  const inv02Res = await attachHardwareChandelier({
    client,
    symbol: 'BTCUSDT',
    side: 'LONG',
    entryPrice: 90_000,
    slPrice: 88_200,
    markPrice: 88_000, // Already below SL -> INV-02 markPrice guard!
    tickSize: 0.1,
  });
  assert.equal(inv02Res.ok, false);
  assert.match(inv02Res.error ?? '', /INV-02 violation/);
  store.close();
});

test('Hourly scan delay helper targets XX:00:25 UTC post-burst by default and supports clamped custom delaySec', async () => {
  const at59m50s = Date.UTC(2026, 10, 24, 12, 59, 50, 0);
  assert.equal(computeNextHourlyScanDelayMs(at59m50s), 35_000);
  assert.equal(computeNextHourlyScanDelayMs(at59m50s, 5), 15_000);
  assert.equal(computeNextHourlyScanDelayMs(at59m50s, 1), 15_000);
  assert.equal(computeNextHourlyScanDelayMs(at59m50s, 999), 310_000);

  const sent = await sendNtfyNotification({ topic: '', title: 'Test', message: 'No-op' });
  assert.equal(sent, false);
});

test('BBO Maker-Clamp improves entry without chasing, enforces Drift Guard, and retries volatile EC_PostOnlyWillTakeLiquidity', async () => {
  // 1. SHORT: price ticked UP (better short entry!) -> clamps to ask1Price instead of crossing book
  const shortBetter = clampPostOnlyLimitToBbo({
    signalLimitPrice: 92.87,
    slPrice: 96.11,
    side: 'SHORT',
    tickSize: 0.01,
    bid1Price: 92.95,
    ask1Price: 92.96,
  });
  assert.equal(shortBetter.ok, true);
  if (shortBetter.ok) {
    assert.equal(shortBetter.limitPrice, 92.96);
    assert.equal(shortBetter.clampedToBbo, true);
  }

  // 2. SHORT: price already dropped away -> stays at signalLimitPrice (ZERO chasing!)
  const shortNoChase = clampPostOnlyLimitToBbo({
    signalLimitPrice: 92.87,
    slPrice: 96.11,
    side: 'SHORT',
    tickSize: 0.01,
    bid1Price: 92.4,
    ask1Price: 92.41,
  });
  assert.equal(shortNoChase.ok, true);
  if (shortNoChase.ok) {
    assert.equal(shortNoChase.limitPrice, 92.87);
    assert.equal(shortNoChase.clampedToBbo, false);
  }

  // 3. LONG: price dipped (better long entry!) -> clamps to bid1Price
  const longBetter = clampPostOnlyLimitToBbo({
    signalLimitPrice: 100.0,
    slPrice: 96.0,
    side: 'LONG',
    tickSize: 0.01,
    bid1Price: 99.85,
    ask1Price: 99.86,
  });
  assert.equal(longBetter.ok, true);
  if (longBetter.ok) {
    assert.equal(longBetter.limitPrice, 99.85);
    assert.equal(longBetter.clampedToBbo, true);
  }

  // 4. Drift Guard: price moved > 50% toward SL -> aborts instead of entering next to stop
  const tooCloseToSl = clampPostOnlyLimitToBbo({
    signalLimitPrice: 92.87,
    slPrice: 96.11, // dist = 3.24 -> 50% drift = 94.49
    side: 'SHORT',
    tickSize: 0.01,
    bid1Price: 94.9,
    ask1Price: 94.91,
  });
  assert.equal(tooCloseToSl.ok, false);
  if (!tooCloseToSl.ok) {
    assert.match(tooCloseToSl.reason, /ENTRY_DRIFT_TOWARD_SL/);
  }

  // 5. Full AUTO_LIVE volatile market test: attempt 0 gets EC_PostOnlyWillTakeLiquidity, attempt 1 succeeds with +1 tick buffer
  const store = new SqliteStoreV7(':memory:');
  const createPrices: string[] = [];
  let tickerCall = 0;
  let createAttempt = 0;
  const orderStatuses = new Map<string, { orderId: string; status: string; rejectReason?: string }>();

  const transport: BybitTransport = async (req) => {
    const url = new URL(req.url);
    const body = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
    const jsonOk = (result: Record<string, unknown>) => ({
      statusCode: 200,
      body: JSON.stringify({ retCode: 0, retMsg: 'OK', result }),
    });

    if (url.pathname === '/v5/account/info') {
      return jsonOk({ marginMode: 'ISOLATED_MARGIN', unifiedMarginStatus: 6 });
    }
    if (url.pathname === '/v5/position/set-leverage') return jsonOk({});
    if (url.pathname === '/v5/market/instruments-info') {
      return jsonOk({
        list: [
          {
            symbol: 'AAVEUSDT',
            lotSizeFilter: { minOrderQty: '0.01', qtyStep: '0.01', minNotionalValue: '5' },
            priceFilter: { tickSize: '0.01' },
            leverageFilter: { maxLeverage: '10' },
          },
        ],
      });
    }
    if (url.pathname === '/v5/market/tickers') {
      tickerCall++;
      // Price moves up slightly between attempt 0 and attempt 1
      const bid = tickerCall === 1 ? '92.95' : '93.02';
      const ask = tickerCall === 1 ? '92.96' : '93.03';
      return jsonOk({
        list: [{ symbol: 'AAVEUSDT', bid1Price: bid, ask1Price: ask, lastPrice: ask, markPrice: ask }],
      });
    }
    if (url.pathname === '/v5/order/create') {
      createAttempt++;
      const orderId = `ord_${createAttempt}`;
      const linkId = String(body.orderLinkId);
      createPrices.push(String(body.price));
      if (createAttempt === 1) {
        orderStatuses.set(linkId, {
          orderId,
          status: 'Cancelled',
          rejectReason: 'EC_PostOnlyWillTakeLiquidity',
        });
      } else {
        orderStatuses.set(linkId, { orderId, status: 'New' });
      }
      return jsonOk({ orderId, orderLinkId: linkId });
    }
    if (url.pathname === '/v5/order/realtime') {
      const linkId = url.searchParams.get('orderLinkId') ?? '';
      const entry = orderStatuses.get(linkId);
      return jsonOk({
        list: entry
          ? [
              {
                orderId: entry.orderId,
                orderLinkId: linkId,
                symbol: 'AAVEUSDT',
                side: 'Sell',
                orderType: 'Limit',
                price: createPrices[createPrices.length - 1],
                qty: '1.85',
                leavesQty: entry.status === 'New' ? '1.85' : '0',
                cumExecQty: '0',
                avgPrice: '0',
                orderStatus: entry.status,
                rejectReason: entry.rejectReason ?? '',
                timeInForce: 'PostOnly',
                createdTime: String(Date.now()),
                updatedTime: String(Date.now()),
              },
            ]
          : [],
      });
    }
    return jsonOk({ list: [] });
  };

  const client = new BybitV5Client({ apiKey: 'k', apiSecret: 's', transport, retryDelayMs: 0 });
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    allowDevLiveTrading: true,
    riskPct: 2.0,
  };
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });

  const sig = makeSignal({
    id: 'AAVEUSDT_1795575600000_H-BEAR',
    symbol: 'AAVEUSDT',
    action: 'SHORT',
    setupName: 'H-BEAR',
    entryPrice: 92.87,
    swing16SlPrice: 96.11,
    slDistPct: 3.49,
  });

  const outcome = await engine.placeOneShotPostOnlyEntry({
    signal: sig,
    equityUsd: 300,
    nowMs: 1_795_575_605_000,
    postOnlyVerifyDelayMs: 0,
  });
  assert.equal(outcome.placed, true);
  assert.deepEqual(createPrices, ['92.96', '93.03']); // Attempt 0: ask 92.96; Attempt 1: ask 93.03 (extraMakerTicks=0 under OPT-05)
  assert.equal(outcome.order?.limitPrice, 93.03);

  // Deduplication prevents re-placing the same signal even though retry used _r1 orderLinkId
  const dup = await engine.placeOneShotPostOnlyEntry({
    signal: sig,
    equityUsd: 300,
    nowMs: 1_795_575_660_000,
    postOnlyVerifyDelayMs: 0,
  });
  assert.equal(dup.placed, false);
  store.close();
});

test('P0-01 Regression: Concurrent reconcileAutoLive + placeOneShotPostOnlyEntry prevents stale-snapshot CANCELLED and reverse instant-fill false foreignBotDetected', async () => {
  const t0 = Date.UTC(2026, 10, 27, 14, 0, 5);
  const twin = new BybitV5DigitalTwin({
    initialEquityUsd: 10_000,
    nowMs: t0,
    postOnlyQueueCrossBps: 3,
  });
  twin.setPriceQuote('BTCUSDT', 90_000, 90_000);
  twin.setPriceQuote('ETHUSDT', 3_000, 3_000);

  const store = new SqliteStoreV7(':memory:');
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    allowDevLiveTrading: true,
    bybitEnvironment: 'DEMO',
    entryOrderType: 'POST_ONLY',
    riskPct: 1.0,
  };

  // Instrument transport with controllable barriers to deterministically trigger BOTH race directions!
  const baseTransport = twin.createTransport();
  const gates: {
    holdBulkOpenOrders?: () => void;
    bulkOpenOrdersStarted?: () => void;
    holdPostIocVerify?: () => void;
    postIocCreateDone?: () => void;
  } = {};
  let interceptBulkOpenOrdersOnce = false;
  let interceptIocVerifyOnce = false;

  const racingTransport: BybitTransport = async (req: BybitHttpRequest) => {
    const url = new URL(req.url);
    // Barrier A (Forward race): pause reconcileAutoLive's bulk GET /v5/order/realtime AFTER fetching []
    if (
      interceptBulkOpenOrdersOnce &&
      url.pathname === '/v5/order/realtime' &&
      !url.searchParams.get('orderLinkId') &&
      url.searchParams.get('orderFilter') === 'Order'
    ) {
      interceptBulkOpenOrdersOnce = false;
      const res = await baseTransport(req); // Returns [] BEFORE placeOneShotPostOnlyEntry runs!
      gates.bulkOpenOrdersStarted?.();
      await new Promise<void>((resolve) => {
        gates.holdBulkOpenOrders = resolve;
      });
      return res;
    }

    // Barrier B (Reverse race): pause placeOneShotEntry(IOC_LIMIT) AFTER /v5/order/create filled on Twin,
    // right before insertOrderAndClearIntent commits to SQLite!
    if (
      interceptIocVerifyOnce &&
      url.pathname === '/v5/order/realtime' &&
      url.searchParams.get('openOnly') === '1' &&
      url.searchParams.get('symbol') === 'ETHUSDT'
    ) {
      interceptIocVerifyOnce = false;
      gates.postIocCreateDone?.();
      await new Promise<void>((resolve) => {
        gates.holdPostIocVerify = resolve;
      });
    }

    return baseTransport(req);
  };

  const client = new BybitV5Client({
    apiKey: twin.apiKey,
    apiSecret: twin.apiSecret,
    environment: 'DEMO',
    transport: racingTransport,
    nowFn: () => twin.nowMs,
    retryDelayMs: 0,
  });
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
  const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });
  const oracle = new FormalInvariantOracle();

  try {
    // --- Direction A: Forward stale-snapshot race ---
    interceptBulkOpenOrdersOnce = true;
    const bulkStarted = new Promise<void>((resolve) => {
      gates.bulkOpenOrdersStarted = resolve;
    });
    const reconcilePromise = watchdog.reconcileOnce({ nowMs: t0 });
    await bulkStarted;

    // While reconcileAutoLive is mid-flight with a stale [] openOrders snapshot, place BTCUSDT POST_ONLY!
    const placedBtc = await engine.placeOneShotPostOnlyEntry({
      signal: makeSignal({
        id: `BTCUSDT_${t0 - 5_000}_H-BULL`,
        symbol: 'BTCUSDT',
        entryPrice: 90_000,
        swing16SlPrice: 88_200,
        slDistPct: 2.0,
        entryTsMs: t0 - 5_000,
      }),
      equityUsd: 10_000,
      nowMs: t0,
      postOnlyVerifyDelayMs: 0,
    });
    assert.equal(placedBtc.placed, true);
    assert.equal(store.getPendingOrders('AUTO_LIVE', 'DEMO').length, 1);

    // Release reconcileAutoLive with its stale [] bulk snapshot -> MUST NOT cancel the live BTC order!
    gates.holdBulkOpenOrders?.();
    await reconcilePromise;

    assert.equal(
      store.getOrderByLinkId(placedBtc.order!.orderLinkId)?.status,
      'PENDING_LIMIT',
      'Stale bulk snapshot must NEVER cancel a concurrently placed live POST_ONLY order!'
    );
    assert.equal(watchdog.getCachedLiveSnapshot(60_000, t0)?.foreignBotDetected, false);
    assert.deepEqual(
      oracle.assertPostReconcileInvariants({ twin, store, watchdog, config, initialEquityUsd: 10_000 }),
      []
    );

    // --- Direction B: Reverse instant-fill placement-intent barrier race ---
    interceptIocVerifyOnce = true;
    const iocFilledOnTwin = new Promise<void>((resolve) => {
      gates.postIocCreateDone = resolve;
    });
    const ethPlacePromise = engine.placeOneShotEntry({
      signal: makeSignal({
        id: `ETHUSDT_${t0 - 5_000}_H-BULL`,
        symbol: 'ETHUSDT',
        entryPrice: 3_000,
        swing16SlPrice: 2_940,
        slDistPct: 2.0,
        entryTsMs: t0 - 5_000,
      }),
      equityUsd: 10_000,
      nowMs: t0 + 1_000,
      entryOrderType: 'IOC_LIMIT',
      postOnlyVerifyDelayMs: 0,
    });

    await iocFilledOnTwin;
    // At this exact instant: ETHUSDT is ALREADY OPEN on Bybit Twin, but NOT YET in SQLite `orders`!
    assert.equal(twin.positions.has('ETHUSDT'), true, 'ETHUSDT filled immediately on Twin');
    assert.equal(
      store.getPlacementIntents('AUTO_LIVE', 'DEMO').some((i) => i.symbol === 'ETHUSDT'),
      true,
      'Placement intent barrier must be persisted in SQLite prior to insertOrder'
    );

    // Run reconcileAutoLive right inside this race window -> MUST NOT false-flag foreignBotDetected!
    twin.nowMs = t0 + 2_000;
    await watchdog.reconcileOnce({ nowMs: twin.nowMs });
    assert.equal(
      watchdog.getCachedLiveSnapshot(60_000, twin.nowMs)?.foreignBotDetected,
      false,
      'Instant-fill reverse race must NOT self-lock AUTO_LIVE with foreignBotDetected=true!'
    );

    // Release placeOneShotEntry -> commits order & clears intent atomically
    gates.holdPostIocVerify?.();
    const placedEth = await ethPlacePromise;
    assert.equal(placedEth.placed, true);
    assert.equal(store.getPlacementIntents('AUTO_LIVE', 'DEMO').length, 0);

    // Subsequent reconcile cleanly adopts ETHUSDT position with hardware stop and 0 violations
    twin.nowMs = t0 + 5_000;
    await watchdog.reconcileOnce({ nowMs: twin.nowMs });
    assert.equal(store.getOpenPositions('AUTO_LIVE', 'DEMO').length, 1);
    assert.equal(store.getOpenPositions('AUTO_LIVE', 'DEMO')[0].symbol, 'ETHUSDT');
    assert.deepEqual(
      oracle.assertPostReconcileInvariants({ twin, store, watchdog, config, initialEquityUsd: 10_000 }),
      []
    );
  } finally {
    store.close();
  }
});

test('P0-02 Regression: Filled+closed order with 120s closed-pnl lag books fallback accounting (never CANCELLED), and HTTP 500 keeps PENDING_LIMIT safely', async () => {
  // --- Path A: closedPnlSettlementDelayMs = 120_000 (> 65s grace) ---
  {
    const t0 = Date.UTC(2026, 10, 27, 16, 0, 5);
    const twin = new BybitV5DigitalTwin({
      initialEquityUsd: 10_000,
      nowMs: t0,
      closedPnlSettlementDelayMs: 120_000,
      postOnlyQueueCrossBps: 2,
    });
    twin.setPriceQuote('BTCUSDT', 90_000, 90_000);

    const store = new SqliteStoreV7(':memory:');
    const config: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'AUTO_LIVE',
      allowDevLiveTrading: true,
      bybitEnvironment: 'DEMO',
      entryOrderType: 'POST_ONLY',
      riskPct: 1.0,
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

    try {
      const placed = await engine.placeOneShotPostOnlyEntry({
        signal: makeSignal({
          id: `BTCUSDT_${t0 - 5_000}_H-BULL`,
          symbol: 'BTCUSDT',
          entryPrice: 90_000,
          swing16SlPrice: 88_200,
          slDistPct: 2.0,
          entryTsMs: t0 - 5_000,
        }),
        equityUsd: 10_000,
        nowMs: t0,
        postOnlyVerifyDelayMs: 0,
      });
      assert.equal(placed.placed, true);

      // Order fills at +5s AND immediately stops out at SL 88,200 at +10s BEFORE reconciler sees livePos!
      twin.nowMs = t0 + 5_000;
      twin.stepPriceTick('BTCUSDT', 89_950, 89_950);
      assert.equal(twin.positions.has('BTCUSDT'), true);
      twin.nowMs = t0 + 10_000;
      twin.stepPriceTick('BTCUSDT', 88_150, 88_150);
      assert.equal(twin.positions.has('BTCUSDT'), false, 'Position stopped out before reconcile');

      // Reconcile 1 (+15s): inside 65s grace -> waits, stays PENDING_LIMIT (NOT CANCELLED!)
      twin.nowMs = t0 + 15_000;
      await watchdog.reconcileOnce({ nowMs: twin.nowMs });
      assert.equal(store.getOrderByLinkId(placed.order!.orderLinkId)?.status, 'PENDING_LIMIT');

      // Reconcile 2 (+85s, > 65s grace, while closed-pnl is still delayed until +130s):
      // MUST book filled+closed position with conservative fallback accounting (NEVER CANCELLED)!
      twin.nowMs = t0 + 85_000;
      const recFallback = await watchdog.reconcileOnce({ nowMs: twin.nowMs });
      assert.equal(recFallback.filledOrderIds.length, 1);
      assert.equal(recFallback.closedPositionIds.length, 1);
      assert.equal(store.getOrderByLinkId(placed.order!.orderLinkId)?.status, 'FILLED');

      const closed = store.getClosedPositions(10, 'AUTO_LIVE', 'DEMO');
      assert.equal(closed.length, 1);
      assert.equal(closed[0].closeReason, 'BYBIT_HARDWARE_EXIT_FALLBACK');
      assert.ok(
        (closed[0].trueR ?? 0) <= -0.95,
        `Expected conservative loss counted for SAFE-04 (-1R), got ${closed[0].trueR}R`
      );
      assert.equal(watchdog.getRuntimeDiagnostics().accountingFallbackCount, 1);
    } finally {
      store.close();
    }
  }

  // --- Path B: Transient HTTP 500 on /v5/order/realtime (history) and /v5/position/closed-pnl ---
  {
    const t0 = Date.UTC(2026, 10, 27, 17, 0, 5);
    const twin = new BybitV5DigitalTwin({
      initialEquityUsd: 10_000,
      nowMs: t0,
      closedPnlSettlementDelayMs: 0,
      postOnlyQueueCrossBps: 2,
    });
    twin.setPriceQuote('ETHUSDT', 3_000, 3_000);

    const store = new SqliteStoreV7(':memory:');
    const config: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'AUTO_LIVE',
      allowDevLiveTrading: true,
      bybitEnvironment: 'DEMO',
      entryOrderType: 'POST_ONLY',
      riskPct: 1.0,
    };

    // Inject targeted HTTP 500 ONLY on openOnly=1 history call, then on /v5/position/closed-pnl
    const baseTransport = twin.createTransport();
    let failHistory500 = false;
    let failClosedPnl500 = false;
    const faultTransport: BybitTransport = async (req: BybitHttpRequest) => {
      const url = new URL(req.url);
      if (failHistory500 && url.pathname === '/v5/order/realtime' && url.searchParams.get('openOnly') === '1') {
        return { statusCode: 500, body: 'Internal Server Error' };
      }
      if (failClosedPnl500 && url.pathname === '/v5/position/closed-pnl') {
        return { statusCode: 500, body: 'Internal Server Error' };
      }
      return baseTransport(req);
    };

    const client = new BybitV5Client({
      apiKey: twin.apiKey,
      apiSecret: twin.apiSecret,
      environment: 'DEMO',
      transport: faultTransport,
      nowFn: () => twin.nowMs,
      maxRetries: 1,
      retryDelayMs: 0,
    });
    const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
    const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });
    const oracle = new FormalInvariantOracle();

    try {
      const placed = await engine.placeOneShotPostOnlyEntry({
        signal: makeSignal({
          id: `ETHUSDT_${t0 - 5_000}_H-BULL`,
          symbol: 'ETHUSDT',
          entryPrice: 3_000,
          swing16SlPrice: 2_940,
          slDistPct: 2.0,
          entryTsMs: t0 - 5_000,
        }),
        equityUsd: 10_000,
        nowMs: t0,
        postOnlyVerifyDelayMs: 0,
      });
      assert.equal(placed.placed, true);

      // Fill and immediately stop out before reconcile
      twin.nowMs = t0 + 5_000;
      twin.stepPriceTick('ETHUSDT', 2_998, 2_998);
      twin.nowMs = t0 + 10_000;
      twin.stepPriceTick('ETHUSDT', 2_935, 2_935);
      assert.equal(twin.positions.has('ETHUSDT'), false);

      // Tick 1: persistent HTTP 500 on openOnly=1 history fetch -> MUST keep PENDING_LIMIT (never CANCELLED!)
      failHistory500 = true;
      twin.nowMs = t0 + 15_000;
      await watchdog.reconcileOnce({ nowMs: twin.nowMs });
      failHistory500 = false;
      assert.equal(store.getOrderByLinkId(placed.order!.orderLinkId)?.status, 'PENDING_LIMIT');

      // Tick 2: persistent HTTP 500 on closed-pnl fetch -> MUST keep PENDING_LIMIT (never CANCELLED!)
      failClosedPnl500 = true;
      twin.nowMs = t0 + 20_000;
      await watchdog.reconcileOnce({ nowMs: twin.nowMs });
      failClosedPnl500 = false;
      assert.equal(store.getOrderByLinkId(placed.order!.orderLinkId)?.status, 'PENDING_LIMIT');

      // Tick 3: API recovers -> exact exchange closed-pnl booked with $0.00 drift!
      twin.nowMs = t0 + 25_000;
      const recOk = await watchdog.reconcileOnce({ nowMs: twin.nowMs });
      assert.equal(recOk.closedPositionIds.length, 1);
      assert.equal(store.getOrderByLinkId(placed.order!.orderLinkId)?.status, 'FILLED');
      assert.equal(watchdog.getRuntimeDiagnostics().accountingMatchedCount, 1);
      assert.deepEqual(
        oracle.assertPostReconcileInvariants({
          twin,
          store,
          watchdog,
          config,
          initialEquityUsd: 10_000,
          checkExactPnlConservation: true,
        }),
        []
      );
    } finally {
      store.close();
    }
  }
});

test('P0-03 Regression: 50%/50% Partial ReduceOnly Close keeps SQLite OPEN, retries after >=15s with unique attempt suffix, and settles exact PnL ($0 drift)', async () => {
  const bar0Open = Date.UTC(2026, 10, 27, 13, 0, 0);
  const t0 = Date.UTC(2026, 10, 27, 14, 0, 5);

  for (const scenario of ['TIME_STOP', 'BAR_1H_CHANDELIER'] as const) {
    const twin = new BybitV5DigitalTwin({
      initialEquityUsd: 10_000,
      nowMs: t0,
      closedPnlSettlementDelayMs: 0,
    });
    twin.setPriceQuote('BTCUSDT', 90_000, 90_000);
    // First Market reduceOnly closes only 50%; retry closes the remaining 100%!
    twin.setReduceOnlyPartialFill(0.5, 1);

    const store = new SqliteStoreV7(':memory:');
    const config: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'AUTO_LIVE',
      allowDevLiveTrading: true,
      bybitEnvironment: 'DEMO',
      entryOrderType: 'IOC_LIMIT',
      chandelierMode: scenario === 'BAR_1H_CHANDELIER' ? 'BAR_1H_MARK' : 'BYBIT_LASTPRICE_TICK',
      riskPct: 1.0,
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
      const placed = await engine.placeOneShotEntry({
        signal: makeSignal({
          id: `BTCUSDT_${bar0Open + ONE_HOUR_MS}_H-BULL`,
          symbol: 'BTCUSDT',
          entryPrice: 90_000,
          swing16SlPrice: 88_200,
          slDistPct: 2.0,
          entryTsMs: bar0Open + ONE_HOUR_MS,
        }),
        equityUsd: 10_000,
        nowMs: t0,
        postOnlyVerifyDelayMs: 0,
      });
      assert.equal(placed.placed, true);

      twin.nowMs = t0 + 10_000;
      await watchdog.reconcileOnce({ nowMs: twin.nowMs });
      const initialSize = twin.positions.get('BTCUSDT')!.size;
      assert.ok(initialSize > 0);

      let bars1hMap: Map<string, readonly OhlcvBar[]> | undefined;
      if (scenario === 'BAR_1H_CHANDELIER') {
        const closedBars: OhlcvBar[] = [
          { open_time: bar0Open, open: 89_900, high: 90_100, low: 89_800, close: 90_000, volume: 100 },
          { open_time: bar0Open + ONE_HOUR_MS, open: 90_000, high: 95_400, low: 90_000, close: 92_000, volume: 300 },
        ];
        twin.setKlines('BTCUSDT', '60', closedBars);
        twin.setPriceQuote('BTCUSDT', 92_000, 92_000);
        twin.nowMs = bar0Open + 2 * ONE_HOUR_MS + 5_000;
        bars1hMap = new Map([['BTCUSDT', closedBars]]);
      } else {
        twin.setPriceQuote('BTCUSDT', 91_500, 91_500);
        twin.nowMs = t0 + 10_000 + 140 * ONE_HOUR_MS + 5_000;
      }

      // Tick 1: Attempt 1 closes 50% -> residual 50% remains OPEN on Bybit -> SQLite MUST STAY OPEN!
      const rec1 = await watchdog.reconcileOnce({ nowMs: twin.nowMs, bars1hBySymbol: bars1hMap });
      assert.equal(rec1.closedPositionIds.length, 0, `${scenario}: must NOT close SQLite on 50% partial fill!`);
      assert.equal(store.getOpenPositions('AUTO_LIVE', 'DEMO').length, 1);
      const residualSize = twin.positions.get('BTCUSDT')?.size ?? 0;
      assert.ok(
        residualSize > 0 && residualSize < initialSize,
        `${scenario}: expected ~50% residual open on Twin, got ${residualSize}/${initialSize}`
      );
      assert.equal(watchdog.getRuntimeDiagnostics().pendingExitAccountingCount, 1);
      // Cache is intentionally invalidated after reduceOnly mutation (INV_02 fail-closed); verify via fresh snapshot!
      assert.equal(
        (await watchdog.refreshLiveSnapshot(true, twin.nowMs))?.foreignBotDetected,
        false
      );
      assert.deepEqual(
        oracle.assertPostReconcileInvariants({ twin, store, watchdog, config, initialEquityUsd: 10_000 }),
        []
      );

      // Tick 2 (+5s, within 15s cooldown): must NOT clear pendingExitSinceByPos or false-flag foreignBot!
      twin.nowMs += 5_000;
      await watchdog.reconcileOnce({ nowMs: twin.nowMs, bars1hBySymbol: bars1hMap });
      assert.equal(store.getOpenPositions('AUTO_LIVE', 'DEMO').length, 1);
      assert.equal(watchdog.getRuntimeDiagnostics().pendingExitAccountingCount, 1);
      assert.equal(
        (await watchdog.refreshLiveSnapshot(false, twin.nowMs))?.foreignBotDetected,
        false
      );

      // Tick 3 (+15s since Attempt 1): Attempt 2 sends unique _a2 reduceOnly for remaining 50% -> flat & exact PnL!
      twin.nowMs += 11_000;
      const rec3 = await watchdog.reconcileOnce({ nowMs: twin.nowMs, bars1hBySymbol: bars1hMap });
      assert.equal(rec3.closedPositionIds.length, 1, `${scenario}: retry must close remaining 50% and settle SQLite`);
      assert.equal(twin.positions.has('BTCUSDT'), false);
      assert.equal(store.getOpenPositions('AUTO_LIVE', 'DEMO').length, 0);

      // Verify two distinct reduceOnly orders were placed (unique attempt suffixes, no 110072 duplicate no-op!)
      const reduceOnlyOrders = Array.from(twin.orders.values()).filter((o) => o.reduceOnly && o.stopOrderType === '');
      assert.equal(reduceOnlyOrders.length, 2, `${scenario}: expected 2 distinct reduceOnly close orders`);
      assert.notEqual(reduceOnlyOrders[0].orderLinkId, reduceOnlyOrders[1].orderLinkId);

      assert.deepEqual(
        oracle.assertPostReconcileInvariants({
          twin,
          store,
          watchdog,
          config,
          initialEquityUsd: 10_000,
          checkExactPnlConservation: true,
        }),
        []
      );
    } finally {
      store.close();
    }
  }
});

test('Track 1 Regression: TTL expiry creates OPEN EXEC_POSTONLY_EXPIRED phantom and reconcile tracks lastActiveStopPrice & stopSlippageBps without INV_01 drift', async () => {
  const t0 = Date.UTC(2026, 11, 2, 10, 0, 5);
  const twin = new BybitV5DigitalTwin({
    initialEquityUsd: 10_000,
    nowMs: t0,
    postOnlyQueueCrossBps: 2,
    exitStopSlippageBps: 15,
    closedPnlSettlementDelayMs: 500,
  });
  twin.setPriceQuote('BTCUSDT', 90_050, 90_050);
  twin.setPriceQuote('ETHUSDT', 3_050, 3_050);

  const store = new SqliteStoreV7(':memory:');
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    allowDevLiveTrading: true,
    bybitEnvironment: 'DEMO',
    entryOrderType: 'POST_ONLY',
    chandelierMode: 'BYBIT_LASTPRICE_TICK',
    riskPct: 1.0,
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
    // Place BTCUSDT (will fill) and ETHUSDT (will expire without filling)
    const btcSig = makeSignal({
      id: 'BTCUSDT_track1_fill',
      symbol: 'BTCUSDT',
      entryPrice: 90_000,
      swing16SlPrice: 88_200,
      entryTsMs: t0 - 5_000,
    });
    const ethSig = makeSignal({
      id: 'ETHUSDT_track1_expire',
      symbol: 'ETHUSDT',
      entryPrice: 2_900,
      swing16SlPrice: 2_842,
      entryTsMs: t0 - 5_000,
    });

    const p1 = await engine.placeOneShotPostOnlyEntry({
      signal: btcSig,
      equityUsd: 10_000,
      nowMs: t0,
      postOnlyVerifyDelayMs: 0,
    });
    const p2 = await engine.placeOneShotPostOnlyEntry({
      signal: ethSig,
      equityUsd: 10_000,
      nowMs: t0,
      postOnlyVerifyDelayMs: 0,
    });
    assert.equal(p1.placed, true);
    assert.equal(p2.placed, true);

    // Fill BTCUSDT at 89_950; ETHUSDT stays unfilled
    twin.nowMs = t0 + 60_000;
    twin.stepPriceTick('BTCUSDT', 89_950, 89_950);
    await watchdog.reconcileOnce({ nowMs: twin.nowMs });

    const openPos = store.getOpenPositions('AUTO_LIVE', 'DEMO');
    assert.equal(openPos.length, 1);
    const origSlPrice = openPos[0].slPrice;
    assert.equal(openPos[0].lastActiveStopPrice, origSlPrice);
    assert.deepEqual(
      oracle.assertPostReconcileInvariants({ twin, store, watchdog, config, initialEquityUsd: 10_000 }),
      []
    );

    // Advance +46m -> ETHUSDT expires -> EXEC_POSTONLY_EXPIRED phantom created as OPEN in DEMO scope
    twin.nowMs = t0 + 46 * 60_000;
    const recExp = await watchdog.reconcileOnce({ nowMs: twin.nowMs });
    assert.equal(recExp.expiredOrderIds.length, 1);
    const activePhantoms = store.getActivePhantomTrades('AUTO_LIVE', 'DEMO');
    assert.equal(activePhantoms.length, 1);
    assert.equal(activePhantoms[0].gateKey, 'EXEC_POSTONLY_EXPIRED');
    assert.equal(activePhantoms[0].status, 'OPEN');
    assert.equal(activePhantoms[0].bybitEnv, 'DEMO');

    // Push BTCUSDT past activation (+0.4R) -> TrailingStop activates on Twin -> then higher to 92_500
    twin.nowMs += 60_000;
    twin.stepPriceTick('BTCUSDT', 91_200, 91_200);
    twin.nowMs += 30_000;
    twin.stepPriceTick('BTCUSDT', 92_500, 92_500);
    await watchdog.reconcileOnce({ nowMs: twin.nowMs });

    const posAfterTrail = store.getOpenPositions('AUTO_LIVE', 'DEMO')[0];
    assert.equal(posAfterTrail.slPrice, origSlPrice, 'INV_01: slPrice must NEVER be overwritten by trailing tracking');
    assert.ok(
      (posAfterTrail.lastActiveStopPrice ?? 0) > origSlPrice,
      `Expected lastActiveStopPrice (${posAfterTrail.lastActiveStopPrice}) > origSlPrice (${origSlPrice})`
    );
    assert.deepEqual(
      oracle.assertPostReconcileInvariants({ twin, store, watchdog, config, initialEquityUsd: 10_000 }),
      []
    );

    // Drop BTCUSDT through trailing stop -> Twin closes with 15 bp slippage -> SQLite records stopSlippageBps
    const triggerRef = posAfterTrail.lastActiveStopPrice!;
    twin.nowMs += 60_000;
    twin.stepPriceTick('BTCUSDT', triggerRef - 20, triggerRef - 20);
    twin.nowMs += 2_000;
    const recClose = await watchdog.reconcileOnce({ nowMs: twin.nowMs, closedPnlGraceMs: 0 });
    assert.equal(recClose.closedPositionIds.length, 1);

    const closedPos = store.getClosedPositions(10, 'AUTO_LIVE', 'DEMO')[0];
    assert.ok(closedPos);
    assert.ok(
      typeof closedPos.stopSlippageBps === 'number' && closedPos.stopSlippageBps >= 10,
      `Expected ~15 bps stopSlippageBps, got ${closedPos.stopSlippageBps}`
    );
    assert.deepEqual(
      oracle.assertPostReconcileInvariants({
        twin,
        store,
        watchdog,
        config,
        initialEquityUsd: 10_000,
        checkExactPnlConservation: true,
      }),
      []
    );
  } finally {
    store.close();
  }
});

test('[Phase 0B] BAR_1H_MARK uses /v5/market/mark-price-kline, refreshes stale pre-roll cache, and handles 10001 TOCTOU forced exit', async () => {
  const bar0Open = Date.UTC(2026, 10, 25, 12, 0, 0);
  const bar1Open = bar0Open + ONE_HOUR_MS; // 13:00
  const bar2Open = bar1Open + ONE_HOUR_MS; // 14:00 (fill hour)
  const bar3Open = bar2Open + ONE_HOUR_MS; // 15:00
  const fillTimeMs = bar2Open + 10_000;

  const twin = new BybitV5DigitalTwin({
    initialEquityUsd: 10_000,
    nowMs: fillTimeMs,
    closedPnlSettlementDelayMs: 0,
    marketSlippageBps: 0,
  });

  // Initial state: bar0 (12:00) present in mark klines, bar1 (13:00) not yet rolled (simulates pre-roll at 14:00:10)
  const markPreRoll: OhlcvBar[] = [
    { open_time: bar0Open, open: 89_800, high: 90_100, low: 89_700, close: 90_000, volume: 0 },
  ];
  const lastKlinesWild: OhlcvBar[] = [
    { open_time: bar0Open, open: 89_800, high: 90_100, low: 89_700, close: 90_000, volume: 100 },
    { open_time: bar1Open, open: 90_000, high: 99_500, low: 89_900, close: 90_000, volume: 200 },
    { open_time: bar2Open, open: 90_000, high: 99_500, low: 90_000, close: 93_000, volume: 250 },
  ];
  twin.setKlines('BTCUSDT', '60', lastKlinesWild);
  twin.setMarkPriceKlines('BTCUSDT', markPreRoll);
  twin.setPriceQuote('BTCUSDT', 90_000, 90_000);

  let triggerToctouTickOnStop = false;
  const baseTransport = twin.createTransport();
  const wrappedTransport: BybitTransport = async (req: BybitHttpRequest) => {
    if (triggerToctouTickOnStop && req.url.includes('/v5/position/trading-stop')) {
      triggerToctouTickOnStop = false;
      // Simulate millisecond race: mark drops below candidateChandelierSl (92_480) right before setTradingStop
      twin.stepPriceTick('BTCUSDT', 92_400, 92_400);
    }
    return baseTransport(req);
  };

  const store = new SqliteStoreV7(':memory:');
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    allowDevLiveTrading: true,
    liveExecutionPermitted: true,
    bybitEnvironment: 'DEMO',
    entryOrderType: 'IOC_LIMIT',
    chandelierMode: 'BAR_1H_MARK',
    riskPct: 1.0,
  };
  const client = new BybitV5Client({
    apiKey: twin.apiKey,
    apiSecret: twin.apiSecret,
    environment: 'DEMO',
    transport: wrappedTransport,
    nowFn: () => twin.nowMs,
    retryDelayMs: 0,
  });
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
  const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });
  const oracle = new FormalInvariantOracle();

  try {
    // 1. Place IOC_LIMIT entry at 90_000 (SL=88_200, slAbs=1800, 1.4R trailDist=2520)
    const placed = await engine.placeOneShotEntry({
      signal: makeSignal({
        id: `BTCUSDT_${bar2Open}_H-BULL`,
        symbol: 'BTCUSDT',
        entryPrice: 90_000,
        swing16SlPrice: 88_200,
        slDistPct: 2.0,
        entryTsMs: bar2Open,
      }),
      equityUsd: 10_000,
      nowMs: fillTimeMs,
      postOnlyVerifyDelayMs: 0,
    });
    assert.equal(placed.placed, true);

    // Populate markPriceBars1hCache with stale pre-roll bar0 (12:00 < expectedLatestClosedOpen 13:00)
    twin.nowMs = bar2Open + 15_000;
    await watchdog.reconcileOnce({ nowMs: twin.nowMs });

    // Now bar1 (13:00) & bar2 (14:00, mark high=93_500 vs wild LastPrice high=99_500) become closed at 15:00:30
    twin.setMarkPriceKlines('BTCUSDT', [
      ...markPreRoll,
      { open_time: bar1Open, open: 90_000, high: 90_200, low: 89_800, close: 90_000, volume: 0 },
      { open_time: bar2Open, open: 90_000, high: 93_500, low: 89_900, close: 93_000, volume: 0 },
    ]);
    twin.setPriceQuote('BTCUSDT', 93_000, 93_000);
    twin.nowMs = bar3Open + 30_000;

    // Must invalidate pre-roll cache, read mark-price-kline (high=93_500), and ratchet SL to 93_500 - 2_520 = 90_980 (NOT LastPrice 99_500!)
    const recMark = await watchdog.reconcileOnce({ nowMs: twin.nowMs });
    assert.equal(recMark.warnings.length, 0);
    const liveSlAfterMark = twin.positions.get('BTCUSDT')?.stopLoss ?? 0;
    assert.ok(
      Math.abs(liveSlAfterMark - 90_980) < 1e-6,
      `Expected BAR_1H_MARK SL from MarkPrice kline (90980), got ${liveSlAfterMark}`
    );

    // 2. Next hour (16:00:30): closed bar3 (15:00) has mark high = 95_000 -> candidate SL = 92_480.
    // Price starts at 92_600 (> 92_480) during position check, then drops to 92_400 on setTradingStop -> triggers Bybit 10001 TOCTOU!
    twin.setMarkPriceKlines('BTCUSDT', [
      ...markPreRoll,
      { open_time: bar1Open, open: 90_000, high: 90_200, low: 89_800, close: 90_000, volume: 0 },
      { open_time: bar2Open, open: 90_000, high: 93_500, low: 89_900, close: 93_000, volume: 0 },
      { open_time: bar3Open, open: 93_000, high: 95_000, low: 92_500, close: 92_600, volume: 0 },
    ]);
    twin.stepPriceTick('BTCUSDT', 92_600, 92_600);
    twin.nowMs = bar3Open + ONE_HOUR_MS + 30_000;
    triggerToctouTickOnStop = true;

    const recToctou = await watchdog.reconcileOnce({ nowMs: twin.nowMs, closedPnlGraceMs: 0 });
    assert.equal(
      recToctou.closedPositionIds.length,
      1,
      `Expected immediate forced exit on 10001 TOCTOU breach, closed=${JSON.stringify(recToctou)}`
    );
    assert.equal(twin.positions.has('BTCUSDT'), false);
    const closed = store.getClosedPositions(10, 'AUTO_LIVE', 'DEMO')[0];
    assert.ok(closed);
    assert.equal(closed.closeReason, 'TRAILING_CHANDELIER_1_4R');
    assert.deepEqual(
      oracle.assertPostReconcileInvariants({
        twin,
        store,
        watchdog,
        config,
        initialEquityUsd: 10_000,
        checkExactPnlConservation: true,
      }),
      []
    );
  } finally {
    store.close();
  }
});

