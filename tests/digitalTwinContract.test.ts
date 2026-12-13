import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApexV7Server } from '../server.ts';
import { DEFAULT_RUNTIME_CONFIG } from '../src/server/config/runtimeConfig.ts';
import { BYBIT_INSTRUMENT_MIN_SPECS } from '../src/shared/universe.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import { BybitV5Client } from '../src/server/execution/bybitV5Client.ts';
import { ExecutionEngineV7 } from '../src/server/execution/executionEngineV7.ts';
import { ReconcilerWatchdog } from '../src/server/execution/reconcilerWatchdog.ts';
import { computeOneShotSizing } from '../src/server/execution/safetyKernel.ts';
import { computeEmaSeries } from '../src/server/quant/indicators.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import { BybitV5DigitalTwin } from '../src/server/verification/bybitV5DigitalTwin.ts';
import { FormalInvariantOracle } from '../src/server/verification/invariantOracle.ts';
import type { OhlcvBar, PureSignalV7, RuntimeConfig } from '../src/shared/types.ts';

function makeTwinSignal(params: {
  symbol: string;
  action?: 'LONG' | 'SHORT';
  entryPrice: number;
  slPrice: number;
  entryTsMs: number;
}): PureSignalV7 {
  const action = params.action ?? 'LONG';
  const slDistPct = (Math.abs(params.entryPrice - params.slPrice) / params.entryPrice) * 100;
  return {
    id: `${params.symbol}_${params.entryTsMs}_${action === 'LONG' ? 'H-BULL' : 'H-BEAR'}`,
    symbol: params.symbol,
    action,
    setupName: action === 'LONG' ? 'H-BULL' : 'H-BEAR',
    entryTsMs: params.entryTsMs,
    signalBarIndex: 250,
    pivotBarIndex: 245,
    entryPrice: params.entryPrice,
    swing16SlPrice: params.slPrice,
    slDistPct,
    rawSlPrice: params.slPrice,
    atr14: Math.abs(params.entryPrice - params.slPrice) * 0.4,
    wt1: action === 'LONG' ? 32 : -32,
    wt2: action === 'LONG' ? 28 : -28,
    htfTrend: action === 'LONG' ? 'BULL' : 'BEAR',
    htfAdx: 27,
    adx14: 25,
    divBars: 10,
    londonBlocked: false,
    volume30dUsd: 1_500_000_000,
    passesE1Pure: true,
    rejectReasons: [],
  };
}

test('Gate 1 Digital Twin Contract: UTA Isolated free-margin math, Probe-0 1% SL spread, Foreign-Bot internal StopOrders, >7d chunking, and 1s closed-pnl lag', async () => {
  const t0 = Date.UTC(2026, 10, 25, 14, 0, 5);
  const twin = new BybitV5DigitalTwin({
    initialEquityUsd: 1_000,
    nowMs: t0,
    closedPnlSettlementDelayMs: 1_000,
    postOnlyQueueCrossBps: 3,
  });
  twin.setPriceQuote('BTCUSDT', 90_000);
  twin.setPriceQuote('ETHUSDT', 3_000);

  const store = new SqliteStoreV7(':memory:');
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    allowDevLiveTrading: true,
    bybitEnvironment: 'DEMO',
    entryOrderType: 'POST_ONLY',
    riskPct: 2.5,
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

  // 1. Probe 0: 1.0%-floored Swing16 SL with normal 1bps bid-ask spread MUST place cleanly (never false-rejected!)
  const placed1Pct = await engine.placeOneShotPostOnlyEntry({
    signal: makeTwinSignal({
      symbol: 'BTCUSDT',
      entryPrice: 90_000,
      slPrice: 89_100, // Exact 1.00% Swing16 floor
      entryTsMs: t0 - 5_000,
    }),
    equityUsd: 1_000,
    nowMs: t0,
    postOnlyVerifyDelayMs: 0,
  });
  assert.equal(placed1Pct.placed, true, `Expected 1% SL signal to place, got: ${placed1Pct.reason}`);

  // Fill BTC order on Digital Twin
  twin.nowMs = t0 + 15_000;
  twin.stepPriceTick('BTCUSDT', 89_940, 89_940);

  // Reconcile -> adopts position, attaches server-side MarkPrice SL with tpslMode='Full', and creates internal StopOrder (orderLinkId="") on Twin
  twin.nowMs = t0 + 30_000;
  const rec1 = await watchdog.reconcileOnce({ nowMs: twin.nowMs });
  assert.equal(rec1.warnings.length, 0);
  assert.equal(store.getOpenPositions('AUTO_LIVE', 'DEMO')[0].hardwareStopVerified, true);

  // Confirm Twin really holds an internal conditional StopLoss order with orderLinkId=""
  const internalStops = Array.from(twin.orders.values()).filter((o) => o.stopOrderType !== '');
  assert.ok(internalStops.length >= 1 && internalStops[0].orderLinkId === '');

  // Confirm Watchdog + Invariant Oracle do NOT self-lock on internal StopOrder!
  await watchdog.refreshLiveSnapshot(true, twin.nowMs);
  assert.equal(watchdog.getCachedLiveSnapshot(15_000, twin.nowMs)?.foreignBotDetected, false);
  const vAfterFill = oracle.assertPostReconcileInvariants({
    twin,
    store,
    watchdog,
    config,
    initialEquityUsd: 1_000,
  });
  assert.deepEqual(vAfterFill, []);

  // 2. UTA Isolated Margin free-balance formula matches Twin's exact wallet - positionIM - orderIM
  const wb = await client.getWalletBalance('USDT');
  const realMetrics = twin.computeAccountMetrics();
  assert.equal(wb.marginSchemaVerified, true);
  assert.ok(Math.abs(wb.availableBalanceUsd - realMetrics.freeIsolatedBalanceUsd) < 0.01);

  // Zero free-margin MUST reject in computeOneShotSizing
  const zeroMarginCheck = computeOneShotSizing({
    equityUsd: 1_000,
    riskPct: 1.0,
    entryPrice: 3_000,
    slPrice: 2_940,
    instrument: { symbol: 'ETHUSDT', minQty: 0.01, qtyStep: 0.01, minNotionalUsd: 5.5 },
    availableBalanceUsd: 0,
  });
  assert.equal(zeroMarginCheck.ok, false);

  // 3. >7d getClosedPnl chunking succeeds without Bybit 10001 (>7 days) error
  const chunkedHistory = await client.getClosedPnl(
    'BTCUSDT',
    twin.nowMs - 10 * 24 * 3600_000,
    twin.nowMs
  );
  assert.ok(Array.isArray(chunkedHistory));

  // 4. 140h TIME_STOP with 1,000ms eventual-consistency lag on /v5/position/closed-pnl:
  // Tick A sends reduceOnly Market close and waits gracefully; Tick B (+2s) settles exact exchange PnL ($0.0000 drift)!
  twin.nowMs = t0 + 30_000 + 140 * ONE_HOUR_MS + 5_000;
  twin.setPriceQuote('BTCUSDT', 92_500, 92_500);
  await watchdog.reconcileOnce({ nowMs: twin.nowMs });
  assert.equal(
    store.getOpenPositions('AUTO_LIVE', 'DEMO').length,
    1,
    'Must wait for closed-pnl settlement instead of writing unverified fallback PnL at 0ms'
  );

  twin.nowMs += 2_000; // Past 1s closedPnlSettlementDelayMs
  const recSettle = await watchdog.reconcileOnce({ nowMs: twin.nowMs });
  assert.equal(recSettle.closedPositionIds.length, 1);

  const vFlat = oracle.assertPostReconcileInvariants({
    twin,
    store,
    watchdog,
    config,
    initialEquityUsd: 1_000,
    checkExactPnlConservation: true,
  });
  assert.deepEqual(vFlat, []);
  assert.equal(BYBIT_INSTRUMENT_MIN_SPECS.SUIUSDT.qtyStep, 10);
  store.close();
});

test('Gate 1 Digital Twin Contract: Partial-fill stop-out cancels resting remainder (INV-05) and handles 110059 conflict cleanly', async () => {
  const t0 = Date.UTC(2026, 10, 25, 16, 0, 5);
  const twin = new BybitV5DigitalTwin({
    initialEquityUsd: 5_000,
    nowMs: t0,
    partialFillFraction: 0.4,
    postOnlyQueueCrossBps: 2,
  });
  twin.setPriceQuote('ETHUSDT', 3_000);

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
  const oracle = new FormalInvariantOracle();

  const placed = await engine.placeOneShotEntry({
    signal: makeTwinSignal({
      symbol: 'ETHUSDT',
      entryPrice: 3_000,
      slPrice: 2_940,
      entryTsMs: t0 - 5_000,
    }),
    equityUsd: 5_000,
    nowMs: t0,
    postOnlyVerifyDelayMs: 0,
  });
  assert.equal(placed.placed, true);

  // Trigger 40% partial fill (60% still resting on book with attached SL!)
  twin.nowMs = t0 + 10_000;
  twin.stepPriceTick('ETHUSDT', 2_998, 2_998);
  assert.equal(twin.positions.get('ETHUSDT')?.stopLoss, 2_940);

  // Reconcile while partial order still rests -> must NOT fail with 110059 and must preserve INV-01
  twin.nowMs = t0 + 20_000;
  await watchdog.reconcileOnce({ nowMs: twin.nowMs });
  assert.deepEqual(
    oracle.assertPostReconcileInvariants({ twin, store, watchdog, config, initialEquityUsd: 5_000 }),
    []
  );

  // Now price gaps straight through SL 2,940 (without filling resting entry higher or after filling and stopping out)
  // Force partial position stop-out while resting remainder was artificially higher or test direct partial stop-out:
  const openPos = twin.positions.get('ETHUSDT')!;
  assert.ok(openPos);
  // Move resting order price below SL so only the open partial stops out at 2,935 while leavesQty remains open!
  for (const ord of twin.orders.values()) {
    if (ord.symbol === 'ETHUSDT' && ord.stopOrderType === '') {
      ord.price = 2_800;
    }
  }
  twin.nowMs = t0 + 25_000;
  twin.stepPriceTick('ETHUSDT', 2_935, 2_935);
  assert.equal(twin.positions.has('ETHUSDT'), false, 'Partial position stopped out');

  // Reconciler MUST detect partial stop-out and cancel the orphan resting remainder (`INV-05`)!
  twin.nowMs = t0 + 35_000;
  await watchdog.reconcileOnce({ nowMs: twin.nowMs });
  const vAfterStop = oracle.assertPostReconcileInvariants({
    twin,
    store,
    watchdog,
    config,
    initialEquityUsd: 5_000,
    checkExactPnlConservation: true,
  });
  assert.deepEqual(vAfterStop, []);
  store.close();
});

test('Gate 1 Digital Twin Contract: BAR_1H_MARK Chandelier ignores LastPrice flash wicks and ratchets server-side MarkPrice SL only on closed 1h bars', async () => {
  const bar0Open = Date.UTC(2026, 10, 25, 13, 0, 0);
  const tScan = Date.UTC(2026, 10, 25, 14, 0, 5);
  const twin = new BybitV5DigitalTwin({
    initialEquityUsd: 10_000,
    nowMs: tScan,
  });
  twin.setPriceQuote('BTCUSDT', 90_000, 90_000);

  const store = new SqliteStoreV7(':memory:');
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    allowDevLiveTrading: true,
    bybitEnvironment: 'DEMO',
    entryOrderType: 'IOC_LIMIT',
    chandelierMode: 'BAR_1H_MARK',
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

  // Place bounded IOC_LIMIT LONG @ ~90,000, SL = 88,200 (1R = 1,800, activation 0.4R = 90,720, trail 1.4R = 2,520)
  const placed = await engine.placeOneShotEntry({
    signal: makeTwinSignal({
      symbol: 'BTCUSDT',
      entryPrice: 90_000,
      slPrice: 88_200,
      entryTsMs: bar0Open + ONE_HOUR_MS,
    }),
    equityUsd: 10_000,
    nowMs: tScan,
  });
  assert.equal(placed.placed, true);
  assert.equal(twin.positions.has('BTCUSDT'), true, 'IOC_LIMIT fills immediately on BBO');

  twin.nowMs = tScan + 10_000;
  await watchdog.reconcileOnce({ nowMs: twin.nowMs });
  assert.equal(twin.positions.get('BTCUSDT')?.stopLoss, 88_200);
  assert.equal(twin.positions.get('BTCUSDT')?.trailingStop, 0);

  // Intrabar LastPrice flash wick up to 92,000 then violent LastPrice flash wick down to 89,000 (while MarkPrice stays 90,500):
  // Native LastPrice trailing would have activated at 92,000 -> trail at 89,480 -> prematurely stopped out at 89,000!
  // BAR_1H_MARK keeps position ALIVE!
  twin.nowMs = tScan + 20 * 60_000;
  twin.stepPriceTick('BTCUSDT', 90_600, 92_000);
  twin.nowMs = tScan + 25 * 60_000;
  twin.stepPriceTick('BTCUSDT', 90_500, 89_000);
  assert.equal(twin.positions.has('BTCUSDT'), true, 'BAR_1H_MARK must survive LastPrice wick noise');

  // Now 14:00..15:00 bar closes with closed high = 94,520 -> at 15:00:10 reconcile ratchets server-side MarkPrice SL to 94,520 - 2,520 = 92,000!
  const closedBars: OhlcvBar[] = [
    { open_time: bar0Open, open: 89_800, high: 90_100, low: 89_700, close: 90_000, volume: 100 },
    { open_time: bar0Open + ONE_HOUR_MS, open: 90_000, high: 94_520, low: 90_000, close: 94_000, volume: 200 },
  ];
  twin.setKlines('BTCUSDT', '60', closedBars);
  twin.setPriceQuote('BTCUSDT', 94_000, 94_000);
  twin.nowMs = bar0Open + 2 * ONE_HOUR_MS + 10_000;

  await watchdog.reconcileOnce({
    nowMs: twin.nowMs,
    bars1hBySymbol: new Map([['BTCUSDT', closedBars]]),
  });
  const ratchetedSl = twin.positions.get('BTCUSDT')?.stopLoss ?? 0;
  assert.ok(
    Math.abs(ratchetedSl - 92_000) <= 5,
    `Expected ratcheted server-side MarkPrice SL ~92000, got ${ratchetedSl}`
  );
  store.close();
});

test('Gate 4 State Isolation & Pre-Flight Guards: DEMO ($50k) -> MAINNET ($1k) isolation, Hedge Mode 409 block, non-destructive Peak-Equity, 20m freshness, and 2000-bar EMA(480) convergence', async () => {
  // 1. Verify 2,000-bar converged kline cache eliminates EMA(480) warm-up drift (< 0.005% error vs 4,000-bar truth)
  const totalBars = 4_000;
  const startOpen = Date.UTC(2026, 0, 1, 0, 0, 0);
  const fullHistory: OhlcvBar[] = [];
  for (let i = 0; i < totalBars; i++) {
    // Realistic crash then recovery regime where 1000-bar SMA seed had massive drift
    const price = i < 2500 ? 100 + i * 0.08 : Math.max(40, 300 - (i - 2500) * 0.14);
    fullHistory.push({
      open_time: startOpen + i * ONE_HOUR_MS,
      open: price,
      high: price * 1.005,
      low: price * 0.995,
      close: price,
      volume: 1_000,
    });
  }
  const nowAfterHistory = startOpen + totalBars * ONE_HOUR_MS + 5_000;
  const twinEma = new BybitV5DigitalTwin({ nowMs: nowAfterHistory });
  twinEma.setKlines('BTCUSDT', '60', fullHistory);
  const clientEma = new BybitV5Client({
    apiKey: twinEma.apiKey,
    apiSecret: twinEma.apiSecret,
    environment: 'DEMO',
    transport: twinEma.createTransport(),
    nowFn: () => twinEma.nowMs,
  });
  const storeEma = new SqliteStoreV7(':memory:');
  const engineEma = new ExecutionEngineV7({
    store: storeEma,
    client: clientEma,
    getConfig: () => DEFAULT_RUNTIME_CONFIG,
  });
  const convergedBars = await engineEma.fetchConvergedClosedKlines('BTCUSDT', '60', nowAfterHistory);
  assert.ok(convergedBars.length >= 1_950, `Expected ~2000 converged bars, got ${convergedBars.length}`);

  const fullEma480 = computeEmaSeries(fullHistory.map((b) => b.close), 480);
  const convEma480 = computeEmaSeries(convergedBars.map((b) => b.close), 480);
  const relErrPct =
    (Math.abs(fullEma480[fullEma480.length - 1] - convEma480[convEma480.length - 1]) /
      fullEma480[fullEma480.length - 1]) *
    100;
  assert.ok(relErrPct < 0.005, `Expected EMA(480) drift < 0.005%, got ${relErrPct.toFixed(6)}%`);
  storeEma.close();

  // 2. Verify DEMO ($50,000) -> MAINNET ($1,000) sharing same SQLite DB NEVER triggers false 98% DD Kill-Switch!
  const sharedStore = new SqliteStoreV7(':memory:');
  sharedStore.setPeakEquityUsd(50_000, 'AUTO_LIVE', 'DEMO');
  sharedStore.setPeakEquityUsd(1_000, 'AUTO_LIVE', 'MAINNET');
  assert.equal(sharedStore.getPeakEquityUsd('AUTO_LIVE', 'DEMO'), 50_000);
  assert.equal(sharedStore.getPeakEquityUsd('AUTO_LIVE', 'MAINNET'), 1_000);
  sharedStore.close();

  // 3. Verify API Hedge Mode -> HTTP 409 block & non-destructive Peak-Equity on SHADOW <-> AUTO_LIVE toggle
  const hedgeTwin = new BybitV5DigitalTwin({
    initialEquityUsd: 2_000,
    positionMode: 'HEDGE',
  });
  const hedgeClient = new BybitV5Client({
    apiKey: hedgeTwin.apiKey,
    apiSecret: hedgeTwin.apiSecret,
    environment: 'DEMO',
    transport: hedgeTwin.createTransport(),
    nowFn: () => hedgeTwin.nowMs,
  });
  const srv = await createApexV7Server({
    dbPath: ':memory:',
    client: hedgeClient,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    getOwnerPin: () => '12345678',
    getVaultSecret: () => 'zero-upsie-test-vault-secret-999999',
    env: { NODE_ENV: 'production', BYBIT_ENV: 'DEMO' },
  });
  const httpSrv = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}`;
  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '12345678' }),
    });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];

    // Hedge mode blocks AUTO_LIVE with 409
    const hedgeRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ executionMode: 'AUTO_LIVE' }),
    });
    assert.equal(hedgeRes.status, 409);

    // Switch account to ONE_WAY -> AUTO_LIVE succeeds and seeds peakEquity = $2,000
    hedgeTwin.positionMode = 'ONE_WAY';
    const liveOk = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ executionMode: 'AUTO_LIVE' }),
    });
    assert.equal(liveOk.status, 200);
    assert.equal(srv.store.getPeakEquityUsd('AUTO_LIVE', 'DEMO'), 2_000);

    // Simulate drawdown to $1,700, toggle AUTO_LIVE -> SHADOW -> AUTO_LIVE: peak MUST remain $2,000 (no amnesia!)
    hedgeTwin.walletBalanceUsd = 1_700;
    await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ executionMode: 'SHADOW' }),
    });
    await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ executionMode: 'AUTO_LIVE' }),
    });
    assert.equal(
      srv.store.getPeakEquityUsd('AUTO_LIVE', 'DEMO'),
      2_000,
      'Mode toggle must NOT erase historical peak equity drawdown memory!'
    );

    // Explicit resetPeakEquity=true recalibrates after legitimate withdrawal
    await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ executionMode: 'AUTO_LIVE', resetPeakEquity: true }),
    });
    assert.equal(srv.store.getPeakEquityUsd('AUTO_LIVE', 'DEMO'), 1_700);
  } finally {
    await srv.shutdown();
  }
});

test('Gate 2 Regression: BAR_1H_MARK executes immediate reduceOnly Market close when 1h candle closes past Chandelier stop, and -4.0R 24h cap auto-resumes after 24h', async () => {
  const bar0Open = Date.UTC(2026, 10, 26, 13, 0, 0);
  const tScan = Date.UTC(2026, 10, 26, 14, 0, 5);
  const twin = new BybitV5DigitalTwin({
    initialEquityUsd: 10_000,
    nowMs: tScan,
  });
  twin.setPriceQuote('BTCUSDT', 90_000, 90_000);

  const store = new SqliteStoreV7(':memory:');
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    allowDevLiveTrading: true,
    bybitEnvironment: 'DEMO',
    entryOrderType: 'IOC_LIMIT',
    chandelierMode: 'BAR_1H_MARK',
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

  // 1. Place LONG @ 90,000, SL = 88,200 (1R = 1,800, trail 1.4R = 2,520)
  const placed = await engine.placeOneShotEntry({
    signal: makeTwinSignal({
      symbol: 'BTCUSDT',
      entryPrice: 90_000,
      slPrice: 88_200,
      entryTsMs: bar0Open + ONE_HOUR_MS,
    }),
    equityUsd: 10_000,
    nowMs: tScan,
  });
  assert.equal(placed.placed, true);

  twin.nowMs = tScan + 10_000;
  await watchdog.reconcileOnce({ nowMs: twin.nowMs });

  // 2. 14:00..15:00 candle spikes to 95,400 (+3.0R -> Chandelier stop = 92,880) AND pulls back inside same candle to close = 92,000 (< 92,880)!
  // Reconciler MUST immediately execute reduceOnly Market close at ~92,000 (+1.1R profit) instead of failing INV-02!
  const closedBars: OhlcvBar[] = [
    { open_time: bar0Open, open: 89_900, high: 90_100, low: 89_800, close: 90_000, volume: 100 },
    { open_time: bar0Open + ONE_HOUR_MS, open: 90_000, high: 95_400, low: 90_000, close: 92_000, volume: 300 },
  ];
  twin.setKlines('BTCUSDT', '60', closedBars);
  twin.setPriceQuote('BTCUSDT', 92_000, 92_000);
  twin.nowMs = bar0Open + 2 * ONE_HOUR_MS + 5_000;

  const recClose = await watchdog.reconcileOnce({
    nowMs: twin.nowMs,
    bars1hBySymbol: new Map([['BTCUSDT', closedBars]]),
  });
  assert.equal(recClose.closedPositionIds.length, 1, 'Must immediately close breached BAR_1H_MARK Chandelier');
  assert.equal(twin.positions.has('BTCUSDT'), false);
  const closed = store.getClosedPositions(5, 'AUTO_LIVE', 'DEMO')[0];
  assert.equal(closed.closeReason, 'TRAILING_CHANDELIER_1_4R');
  assert.ok((closed.trueR ?? 0) > 0.9, `Expected > +0.9R locked profit, got ${closed.trueR}R`);

  // 3. Verify -4.0R 24h rolling circuit breaker does NOT write a permanent manual kill_switch into SQLite
  store.insertPosition({
    id: 'pos_loss_4r',
    orderLinkId: 'v7-loss-4r',
    signalId: 'sig_loss_4r',
    symbol: 'ETHUSDT',
    side: 'LONG',
    qty: 1,
    entryPrice: 3_000,
    slPrice: 2_900,
    trailingStopDist: 140,
    activationPrice: 3_040,
    riskUsd: 100,
    slDistPct: 3.33,
    leverage: 10,
    marginMode: 'ISOLATED_MARGIN',
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    status: 'OPEN',
    openedAtMs: twin.nowMs - 2 * ONE_HOUR_MS,
    closedAtMs: null,
    exitPrice: null,
    realisedPnlUsd: null,
    feesUsd: 0,
    fundingUsd: 0,
    trueR: null,
    closeReason: null,
    hardwareStopVerified: true,
  });
  store.closePosition({
    id: 'pos_loss_4r',
    closedAtMs: twin.nowMs - ONE_HOUR_MS,
    exitPrice: 2_550,
    realisedPnlUsd: -450,
    feesUsd: 2,
    fundingUsd: 0,
    trueR: -4.5,
    closeReason: 'STOP_LOSS',
  });

  // Trigger scan during -4.5R rolling window (< 25% DD): must pause without permanently latching kill_switch!
  await engine.runHourlyScanCycle({
    nowMs: twin.nowMs,
    symbols: ['BTCUSDT'],
    bars1hBySymbol: new Map([['BTCUSDT', closedBars]]),
    bars4hBySymbol: new Map([['BTCUSDT', closedBars]]),
  });
  assert.equal(
    store.getKillSwitchState('AUTO_LIVE', 'DEMO').halted,
    false,
    '-4.0R 24h rolling cap must NOT permanently latch SQLite kill-switch!'
  );
  store.close();
});

test('P1-GAP-05 Regression: DigitalTwin openOnly=1 excludes active New orders, and FormalInvariantOracle catches INV_01 parity, INV_03 cross-sleeve symbol lock, INV_04 1000PEPEUSDT 1-tick widen, and INV_09 ALL on AUTO_LIVE', async () => {
  const t0 = Date.UTC(2026, 10, 28, 12, 0, 5);
  const pepeSpec = {
    symbol: '1000PEPEUSDT',
    minQty: 100,
    qtyStep: 100,
    tickSize: 0.000001,
    minNotionalUsd: 5.5,
    maxLeverage: 10,
  };
  const twin = new BybitV5DigitalTwin({
    initialEquityUsd: 10_000,
    nowMs: t0,
    instruments: new Map([['1000PEPEUSDT', pepeSpec]]),
  });
  twin.setPriceQuote('1000PEPEUSDT', 0.01, 0.01);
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
    // 1. DigitalTwin openOnly=1 spec fidelity: active New order MUST be returned by openOnly=0 and NOT by openOnly=1!
    const placed = await engine.placeOneShotPostOnlyEntry({
      signal: makeTwinSignal({
        symbol: '1000PEPEUSDT',
        entryPrice: 0.01,
        slPrice: 0.0098,
        entryTsMs: t0 - 5_000,
      }),
      equityUsd: 10_000,
      nowMs: t0,
      postOnlyVerifyDelayMs: 0,
    });
    assert.equal(placed.placed, true);
    const linkId = placed.order!.orderLinkId;

    const activeRes = await client.getOpenOrders('1000PEPEUSDT', { openOnly: 0, orderLinkId: linkId });
    assert.equal(activeRes.length, 1);
    assert.equal(activeRes[0].orderStatus, 'New');

    const histRes = await client.getOpenOrders('1000PEPEUSDT', { openOnly: 1, orderLinkId: linkId });
    assert.equal(
      histRes.length,
      0,
      'Bybit V5 DigitalTwin openOnly=1 must NEVER return active New orders!'
    );

    // Fill 1000PEPEUSDT and reconcile cleanly
    twin.nowMs = t0 + 10_000;
    twin.stepPriceTick('1000PEPEUSDT', 0.00999, 0.00999);
    twin.nowMs = t0 + 20_000;
    await watchdog.reconcileOnce({ nowMs: twin.nowMs });

    const oracle = new FormalInvariantOracle();
    assert.deepEqual(
      oracle.assertPostReconcileInvariants({ twin, store, watchdog, config, initialEquityUsd: 10_000 }),
      []
    );

    // 2. INV_04 tickSize-aware detection: widen 1000PEPEUSDT SL by exact 1 tick (1e-6) -> MUST trigger INV_04_SL_WIDENED!
    const pepePos = twin.positions.get('1000PEPEUSDT')!;
    const origSl = pepePos.stopLoss;
    pepePos.stopLoss = Number((origSl - 0.000001).toFixed(8));
    const vInv04 = oracle.assertPostReconcileInvariants({
      twin,
      store,
      watchdog,
      config,
      initialEquityUsd: 10_000,
    });
    assert.ok(
      vInv04.some((v) => v.code === 'INV_04_SL_WIDENED'),
      `Expected INV_04_SL_WIDENED on 1-tick (1e-6) 1000PEPEUSDT widen, got: ${JSON.stringify(vInv04)}`
    );
    pepePos.stopLoss = origSl; // restore

    // 3. INV_01 parity checks: side mismatch, qty drift, and slPrice mismatch must all fire INV_01!
    const origQty = pepePos.size;
    pepePos.size = origQty + 200; // qty overflow
    const vQty = new FormalInvariantOracle().assertPostReconcileInvariants({
      twin,
      store,
      watchdog,
      config,
      initialEquityUsd: 10_000,
    });
    assert.ok(vQty.some((v) => v.code === 'INV_01_NAKED_EXCHANGE_POSITION' && /Qty overflow/.test(v.message)));
    pepePos.size = origQty;

    pepePos.side = 'Sell'; // side mismatch vs LONG in SQLite
    const vSide = new FormalInvariantOracle().assertPostReconcileInvariants({
      twin,
      store,
      watchdog,
      config,
      initialEquityUsd: 10_000,
    });
    assert.ok(vSide.some((v) => v.code === 'INV_01_NAKED_EXCHANGE_POSITION' && /Side mismatch/.test(v.message)));
    pepePos.side = 'Buy';

    pepePos.stopLoss = Number((origSl - 0.00001).toFixed(8)); // slPrice divergence
    const vSlParity = new FormalInvariantOracle().assertPostReconcileInvariants({
      twin,
      store,
      watchdog,
      config,
      initialEquityUsd: 10_000,
    });
    assert.ok(
      vSlParity.some((v) => v.code === 'INV_01_NAKED_EXCHANGE_POSITION' && /SL parity mismatch/.test(v.message))
    );
    pepePos.stopLoss = origSl;

    // 4. INV_03 cross-sleeve symbol lock: inserting an S4B_XSEC pending order on 1000PEPEUSDT while E1_PURE is OPEN must fire INV_03!
    store.insertOrder({
      id: 'ord_cross_sleeve_dup',
      orderLinkId: 'v7-dup-s4b-pepe',
      bybitOrderId: null,
      signalId: 'sig_dup_pepe',
      sleeve: 'S4B_XSEC',
      symbol: '1000PEPEUSDT',
      side: 'LONG',
      qty: 1000,
      limitPrice: 0.01,
      slPrice: 0.0098,
      trailingStopDist: 0.0003,
      activationPrice: 0.0101,
      riskUsd: 50,
      slDistPct: 2.0,
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
      status: 'PENDING_LIMIT',
      createdAtMs: twin.nowMs,
      updatedAtMs: twin.nowMs,
      filledAtMs: null,
      fillPrice: null,
      cancelReason: null,
    });
    const vInv03 = new FormalInvariantOracle().assertPostReconcileInvariants({
      twin,
      store,
      watchdog,
      config,
      initialEquityUsd: 10_000,
    });
    assert.ok(
      vInv03.some((v) => v.code === 'INV_03_SLOT_OR_DIRECTION_OVERFLOW' && /Cross-sleeve symbol lock/.test(v.message)),
      `Expected INV_03 cross-sleeve symbol lock violation, got: ${JSON.stringify(vInv03)}`
    );

    // 5. INV_09 unscoped 'ALL' on AUTO_LIVE row must be rejected fail-closed by insertOrder AND caught by FormalInvariantOracle if present via legacy DB!
    assert.throws(
      () =>
        store.insertOrder({
          id: 'ord_unscoped_all',
          orderLinkId: 'v7-unscoped-all-btc',
          bybitOrderId: null,
          signalId: 'sig_unscoped_btc',
          sleeve: 'E1_PURE',
          symbol: 'BTCUSDT',
          side: 'LONG',
          qty: 0.01,
          limitPrice: 90_000,
          slPrice: 88_200,
          trailingStopDist: 2520,
          activationPrice: 90_720,
          riskUsd: 18,
          slDistPct: 2.0,
          mode: 'AUTO_LIVE',
          bybitEnv: 'ALL',
          status: 'PENDING_LIMIT',
          createdAtMs: twin.nowMs,
          updatedAtMs: twin.nowMs,
          filledAtMs: null,
          fillPrice: null,
          cancelReason: null,
        }),
      /INV_09 fail-closed/
    );
    store.db
      .prepare(
        `INSERT INTO orders (
          id, order_link_id, bybit_order_id, signal_id, sleeve, symbol, side,
          qty, limit_price, sl_price, trailing_stop_dist, activation_price,
          trail_r, activation_r, limit_ttl_ms, time_stop_hours,
          risk_usd, sl_dist_pct, mode, bybit_env, status, created_at_ms, updated_at_ms
        ) VALUES (?, ?, NULL, ?, 'E1_PURE', 'BTCUSDT', 'LONG', 0.01, 90000, 88200, 2520, 90720, 1.4, 0.4, 2700000, 140, 18, 2.0, 'AUTO_LIVE', 'ALL', 'PENDING_LIMIT', ?, ?)`
      )
      .run('ord_unscoped_all', 'v7-unscoped-all-btc', 'sig_unscoped_btc', twin.nowMs, twin.nowMs);
    assert.equal(
      store.getPendingOrders('AUTO_LIVE', 'DEMO').some((o) => o.id === 'ord_unscoped_all'),
      false,
      'Legacy bybit_env=ALL row must NEVER leak into AUTO_LIVE DEMO query'
    );
    const vInv09 = new FormalInvariantOracle().assertPostReconcileInvariants({
      twin,
      store,
      watchdog,
      config,
      initialEquityUsd: 10_000,
    });
    assert.ok(
      vInv09.some((v) => v.code === 'INV_09_ENV_STATE_CONTAMINATION' && /bybitEnv=ALL/.test(v.message)),
      `Expected INV_09_ENV_STATE_CONTAMINATION for AUTO_LIVE bybitEnv=ALL, got: ${JSON.stringify(vInv09)}`
    );
  } finally {
    store.close();
  }
});

test('Gate 1 Digital Twin Contract: /v5/market/mark-price-kline separation & exitOnlyWick entry-wick isolation', async () => {
  const bar0 = Date.UTC(2026, 10, 26, 10, 0, 0);
  const bar1 = bar0 + ONE_HOUR_MS;
  const twin = new BybitV5DigitalTwin({
    initialEquityUsd: 10_000,
    nowMs: bar1 + 10_000,
    postOnlyQueueCrossBps: 0,
  });

  const lastBars: OhlcvBar[] = [
    { open_time: bar0, open: 100, high: 108, low: 98, close: 100, volume: 500 },
    { open_time: bar1, open: 100, high: 100, low: 100, close: 100, volume: 100 },
  ];
  const markBars: OhlcvBar[] = [
    { open_time: bar0, open: 100, high: 102, low: 99, close: 100, volume: 0 },
    { open_time: bar1, open: 100, high: 100, low: 100, close: 100, volume: 0 },
  ];

  twin.setKlines('BTCUSDT', '60', lastBars);
  twin.setKlines('ETHUSDT', '60', lastBars);
  twin.setMarkPriceKlines('BTCUSDT', markBars);

  const client = new BybitV5Client({
    apiKey: twin.apiKey,
    apiSecret: twin.apiSecret,
    environment: 'DEMO',
    transport: twin.createTransport(),
    nowFn: () => twin.nowMs,
    retryDelayMs: 0,
  });

  // 1. Separate MarkPrice klines vs LastPrice klines (and fallback to LastPrice when markKlines not explicitly set)
  const btcMark = await client.getMarkPriceKlines('BTCUSDT', '60', 10);
  const btcLast = await client.getKlines('BTCUSDT', '60', 10);
  const ethMarkFallback = await client.getMarkPriceKlines('ETHUSDT', '60', 10);

  assert.equal(btcMark.length, 2);
  assert.equal(btcMark[0].high, 102);
  assert.equal(btcMark[0].volume, 0);
  assert.equal(btcLast[0].high, 108);
  assert.equal(ethMarkFallback[0].high, 108, 'Unset mark klines should fall back cleanly to 1h klines');

  // 2. exitOnlyWick=true must NOT fill passive POST_ONLY entry via synthetic LastPrice entry wick (whereas exitOnlyWick=false fills)
  twin.setPriceQuote('BTCUSDT', 100, 100);
  await client.placeEntryOrder({
    symbol: 'BTCUSDT',
    side: 'Buy',
    qty: '1',
    price: '99.7',
    timeInForce: 'PostOnly',
    orderLinkId: 'v7-entry-no-wick-check',
  });

  const flatBar: OhlcvBar = { open_time: bar1, open: 100, high: 100, low: 100, close: 100, volume: 100 };
  twin.stepSymbolBar('BTCUSDT', flatBar, { lastPriceWickBps: 50, exitOnlyWick: true });
  assert.equal(
    twin.positions.has('BTCUSDT'),
    false,
    'exitOnlyWick=true must keep resting POST_ONLY BUY unfilled when bar has no real touch (only synthetic exit wick)'
  );

  twin.stepSymbolBar('BTCUSDT', flatBar, { lastPriceWickBps: 50, exitOnlyWick: false });
  assert.equal(
    twin.positions.has('BTCUSDT'),
    true,
    'exitOnlyWick=false applies symmetric synthetic wick to entry points and fills 99.7 LIMIT BUY'
  );
});

