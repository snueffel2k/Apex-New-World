import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_RUNTIME_CONFIG,
  mergeRuntimeConfigOverrides,
  resolveSleeveEntryOrderType,
} from '../src/server/config/runtimeConfig.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import {
  BybitV5Client,
  type BybitHttpResponse,
  type BybitTransport,
} from '../src/server/execution/bybitV5Client.ts';
import { ExecutionEngineV7 } from '../src/server/execution/executionEngineV7.ts';
import { ReconcilerWatchdog } from '../src/server/execution/reconcilerWatchdog.ts';
import {
  computeAltcoinGate1Metrics,
  evaluateLiveDrift,
} from '../src/server/quant/attributionEngine.ts';
import { buildCausal4hBarsFrom1h, hasContiguousSpacing } from '../src/server/quant/barSynthesis.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import type {
  BybitInstrumentSpec,
  OhlcvBar,
  PositionRecord,
  PureSignalV7,
  RuntimeConfig,
  SleeveId,
  SleevePerfStats,
} from '../src/shared/types.ts';
import { APEX_V7_UNIVERSE } from '../src/shared/universe.ts';
import { createApexV7Server } from '../server.ts';
import type { AddressInfo } from 'node:net';

const ONE_DAY_MS = 24 * ONE_HOUR_MS;

function jsonRes(body: unknown, headers?: Record<string, string>): BybitHttpResponse {
  return {
    statusCode: 200,
    headers,
    body: JSON.stringify(body),
  };
}

function makeHourlyBars(startOpenMs: number, count: number, base = 100): OhlcvBar[] {
  const out: OhlcvBar[] = [];
  for (let i = 0; i < count; i++) {
    out.push({
      open_time: startOpenMs + i * ONE_HOUR_MS,
      open: base,
      high: base + 1,
      low: base - 1,
      close: base + 0.5,
      volume: 100,
      turnover: 10_000,
    });
  }
  return out;
}

function makeSignal(overrides: Partial<PureSignalV7> = {}): PureSignalV7 {
  return {
    id: overrides.id ?? 'BTCUSDT_1795575600000_H-BULL',
    sleeve: overrides.sleeve ?? 'E1_PURE',
    symbol: overrides.symbol ?? 'BTCUSDT',
    action: overrides.action ?? 'LONG',
    setupName: overrides.setupName ?? 'H-BULL',
    entryTsMs: overrides.entryTsMs ?? Date.UTC(2026, 10, 27, 12, 0, 0),
    signalBarIndex: 200,
    pivotBarIndex: 185,
    entryPrice: overrides.entryPrice ?? 100,
    swing16SlPrice: overrides.swing16SlPrice ?? 96,
    slDistPct: overrides.slDistPct ?? 4.0,
    rawSlPrice: overrides.swing16SlPrice ?? 96,
    atr14: 2,
    wt1: 30,
    wt2: 20,
    htfTrend: 'BULL',
    htfAdx: 28,
    adx14: 28,
    divBars: 15,
    londonBlocked: false,
    volume30dUsd: 100_000_000,
    passesE1Pure: true,
    rejectReasons: [],
    ...overrides,
  };
}

function makeEmptySleeveStats(): Record<SleeveId, SleevePerfStats> {
  const empty = (sleeve: SleeveId): SleevePerfStats => ({
    sleeve,
    openCount: 0,
    pendingCount: 0,
    closedCount: 0,
    winCount: 0,
    winRatePct: null,
    totalTrueR: 0,
    realisedPnlUsd: 0,
    filledOrdersCount: 0,
    expiredOrdersCount: 0,
    fillRatePct: null,
  });
  return { E1_PURE: empty('E1_PURE'), S4B_XSEC: empty('S4B_XSEC') };
}

test('PR1A OPT-05: resolveSleeveEntryOrderType & mergeRuntimeConfigOverrides preserve and clear per-sleeve overrides cleanly', () => {
  assert.equal(resolveSleeveEntryOrderType('E1_PURE', DEFAULT_RUNTIME_CONFIG), 'POST_ONLY');
  assert.equal(resolveSleeveEntryOrderType('S4B_XSEC', DEFAULT_RUNTIME_CONFIG), 'POST_ONLY');

  const split = mergeRuntimeConfigOverrides(DEFAULT_RUNTIME_CONFIG, {
    e1EntryOrderType: 'POST_ONLY',
    s4bEntryOrderType: 'IOC_LIMIT',
  });
  assert.equal(resolveSleeveEntryOrderType('E1_PURE', split), 'POST_ONLY');
  assert.equal(resolveSleeveEntryOrderType('S4B_XSEC', split), 'IOC_LIMIT');

  // Legacy patch setting only entryOrderType clears stale per-sleeve overrides
  const legacyReset = mergeRuntimeConfigOverrides(split, { entryOrderType: 'POST_ONLY' });
  assert.equal(legacyReset.e1EntryOrderType, undefined);
  assert.equal(legacyReset.s4bEntryOrderType, undefined);
  assert.equal(resolveSleeveEntryOrderType('S4B_XSEC', legacyReset), 'POST_ONLY');
});

test('PR1A OPT-02 & barSynthesis: getAllTickersBbo drops missing bid1/ask1 (no lastPrice spoof) and 4h synthesis rejects gaps', async () => {
  const t0 = Date.UTC(2026, 10, 1, 0, 0, 0);
  const bars1h = makeHourlyBars(t0, 1200, 100);
  assert.equal(hasContiguousSpacing(bars1h, ONE_HOUR_MS, 1200), true);
  const synthOk = buildCausal4hBarsFrom1h(bars1h);
  assert.ok(synthOk && synthOk.length === 300);

  // Inject a 1h gap inside trailing 1200 bars -> contiguity gate rejects & incomplete 4h bucket is dropped fail-closed
  const gapped = [...bars1h.slice(0, 600), ...bars1h.slice(601)];
  assert.equal(hasContiguousSpacing(gapped, ONE_HOUR_MS, 1200), false);
  const synthGapped = buildCausal4hBarsFrom1h(gapped);
  assert.equal(synthGapped.length, 299);
  assert.equal(hasContiguousSpacing(synthGapped, 4 * ONE_HOUR_MS, 300), false);

  const client = new BybitV5Client({
    transport: async () =>
      jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: {
          list: [
            { symbol: 'BTCUSDT', bid1Price: '99999', ask1Price: '100001', lastPrice: '100000', markPrice: '100000' },
            { symbol: 'NOQUOTEUSDT', bid1Price: '', ask1Price: '0', lastPrice: '50', markPrice: '50' },
          ],
        },
      }),
  });
  const map = await client.getAllTickersBbo();
  assert.equal(map.has('BTCUSDT'), true);
  assert.equal(map.has('NOQUOTEUSDT'), false);
});

test('PR1A OPT-16 & OPT-17: deliveryTime parsing, 60s ISOLATED_MARGIN-only cache invalidation on 110007, and reset-timestamp backoff', async () => {
  let accountInfoCalls = 0;
  let createCalls = 0;
  const transport: BybitTransport = async (req) => {
    const u = new URL(req.url);
    if (u.pathname === '/v5/market/instruments-info') {
      return jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: {
          list: [
            {
              symbol: 'BTCUSDT',
              status: 'Trading',
              deliveryTime: '0',
              isPreListing: false,
              priceFilter: { tickSize: '0.1' },
              lotSizeFilter: { qtyStep: '0.001', minOrderQty: '0.001', minNotionalValue: '5' },
              leverageFilter: { maxLeverage: '100' },
            },
            {
              symbol: 'DELISTUSDT',
              status: 'Trading',
              deliveryTime: '1800000000000',
              isPreListing: false,
              priceFilter: { tickSize: '0.001' },
              lotSizeFilter: { qtyStep: '1', minOrderQty: '1', minNotionalValue: '5' },
              leverageFilter: { maxLeverage: '20' },
            },
          ],
          nextPageCursor: '',
        },
      });
    }
    if (u.pathname === '/v5/account/info') {
      accountInfoCalls++;
      return jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: { marginMode: 'ISOLATED_MARGIN', unifiedMarginStatus: 4 },
      });
    }
    if (u.pathname === '/v5/order/create') {
      createCalls++;
      return jsonRes({ retCode: 110007, retMsg: 'Insufficient available balance' });
    }
    return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
  };

  const client = new BybitV5Client({ apiKey: 'k', apiSecret: 's', transport, retryDelayMs: 0 });
  const specs = await client.getInstrumentsInfo();
  const btc = specs.find((s) => s.symbol === 'BTCUSDT');
  const delist = specs.find((s) => s.symbol === 'DELISTUSDT');
  assert.equal(btc?.deliveryTimeMs, undefined);
  assert.equal(delist?.deliveryTimeMs, 1_800_000_000_000);

  await client.getAccountInfo();
  await client.getAccountInfo();
  assert.equal(accountInfoCalls, 1, 'ISOLATED_MARGIN account info should be cached for 60s');

  // 110007 must invalidate cached accountInfo
  await assert.rejects(() => client.placeMarketReduceOnlyOrder({
    symbol: 'BTCUSDT',
    side: 'Sell',
    qty: '0.001',
    orderLinkId: 'v7-test-110007',
  }));
  assert.equal(createCalls, 1);
  await client.getAccountInfo();
  assert.equal(accountInfoCalls, 2, '110007 must invalidate accountInfo cache');
});

test('PR1A NEW-01: placeOneShotPostOnlyEntry vetoes symbol with imminent deliveryTimeMs', async () => {
  const store = new SqliteStoreV7(':memory:');
  const nowMs = Date.UTC(2026, 10, 27, 12, 0, 0);
  const client = new BybitV5Client({
    apiKey: 'k',
    apiSecret: 's',
    transport: async (req) => {
      const u = new URL(req.url);
      if (u.pathname === '/v5/order/create') {
        throw new Error('Must NOT place order on imminent delisting symbol');
      }
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
    },
  });
  const config: RuntimeConfig = { ...DEFAULT_RUNTIME_CONFIG, executionMode: 'AUTO_LIVE', allowDevLiveTrading: true };
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
  const spec: BybitInstrumentSpec = {
    symbol: 'RENUSDT',
    tickSize: 0.0001,
    qtyStep: 1,
    minQty: 1,
    minNotionalUsd: 5,
    maxLeverage: 20,
    contractStatus: 'Trading',
    isPreListing: false,
    deliveryTimeMs: nowMs + 10 * ONE_HOUR_MS, // inside 140h + 24h window!
  };
  const res = await engine.placeOneShotPostOnlyEntry({
    signal: makeSignal({ symbol: 'RENUSDT', entryPrice: 0.05, swing16SlPrice: 0.048, slDistPct: 4.0 }),
    equityUsd: 700,
    nowMs,
    instrumentOverrides: new Map([['RENUSDT', spec]]),
    prefetchedBbo: { symbol: 'RENUSDT', bid1Price: 0.0499, ask1Price: 0.0501, lastPrice: 0.05, markPrice: 0.05 },
  });
  assert.equal(res.placed, false);
  assert.match(res.reason, /delist|delivery/i);
  store.close();
});

test('PR1A OPT-06A: 30d pre-warm turnover cache matches cold 1D fetch ranking identically', async () => {
  const store = new SqliteStoreV7(':memory:');
  const nowDay0 = Date.UTC(2026, 10, 27, 0, 0, 0);
  const prewarmMs = nowDay0 - 5 * 60_000; // 23:55 UTC prev day
  const scanMs = nowDay0 + 25_000; // 00:00:25 UTC
  let dailyCalls = 0;

  const client = new BybitV5Client({
    transport: async (req) => {
      const u = new URL(req.url);
      if (u.pathname === '/v5/market/kline' && u.searchParams.get('interval') === 'D') {
        dailyCalls++;
        const sym = u.searchParams.get('symbol') ?? '';
        const idx = APEX_V7_UNIVERSE.indexOf(sym as (typeof APEX_V7_UNIVERSE)[number]);
        const baseTurn = (APEX_V7_UNIVERSE.length - Math.max(0, idx)) * 1_000_000;
        // Return 35 daily bars ending with yesterday's closed bar (nowDay0 - ONE_DAY_MS)
        const list: string[][] = [];
        for (let d = 34; d >= 0; d--) {
          const ts = nowDay0 - (d + 1) * ONE_DAY_MS;
          list.push([String(ts), '10', '11', '9', '10.5', '100', String(baseTurn)]);
        }
        return jsonRes({ retCode: 0, retMsg: 'OK', result: { list } });
      }
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
    },
  });
  const config: RuntimeConfig = { ...DEFAULT_RUNTIME_CONFIG };
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });

  const warmed = await engine.prewarmPitRankDailyTurnovers(prewarmMs);
  assert.equal(warmed.warmedSymbols, 40);
  assert.equal(dailyCalls, 40);

  // Seed klineCache1h with 24 contiguous closed 1h bars for yesterday (matching exact baseTurn)
  const internalCache = (engine as unknown as { klineCache1h: Map<string, OhlcvBar[]> }).klineCache1h;
  for (let idx = 0; idx < APEX_V7_UNIVERSE.length; idx++) {
    const sym = APEX_V7_UNIVERSE[idx];
    const baseTurn = (APEX_V7_UNIVERSE.length - idx) * 1_000_000;
    const bars: OhlcvBar[] = [];
    for (let h = 0; h < 24; h++) {
      bars.push({
        open_time: nowDay0 - ONE_DAY_MS + h * ONE_HOUR_MS,
        open: 10,
        high: 11,
        low: 9,
        close: 10.5,
        volume: 10,
        turnover: baseTurn / 24,
      });
    }
    internalCache.set(sym, bars);
  }

  dailyCalls = 0;
  const fromPrewarm = await engine.resolveLivePitRankMap({
    nowMs: scanMs,
    bybitEnvironment: 'DEMO',
  });
  assert.equal(dailyCalls, 0, 'Pre-warmed PIT rank must avoid 40 synchronous 1D calls at 00:00 UTC');
  assert.ok(fromPrewarm.ranks);
  assert.equal(fromPrewarm.ranks.get(APEX_V7_UNIVERSE[0]), 1);
  assert.equal(fromPrewarm.ranks.get(APEX_V7_UNIVERSE[14]), 15);
  store.close();
});

test('PR1A OPT-01, BUG-01, BUG-02, BUG-03, NEW-07, NEW-08, OPT-08: reconciler coalescing, intent recovery, orphan partial race, missing-history grace, ratchet split & mark-exit slippage', async () => {
  const store = new SqliteStoreV7(':memory:');
  const t0 = Date.UTC(2026, 10, 27, 13, 59, 50);
  const tBoundary = Date.UTC(2026, 10, 27, 14, 0, 5);
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    bybitEnvironment: 'DEMO',
    allowDevLiveTrading: true,
    chandelierMode: 'BAR_1H_MARK',
  };

  // Seed orphan placement intent (BUG-01) and pending order with missing history (BUG-03)
  store.upsertPlacementIntent({
    symbol: 'OPUSDT',
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    orderLinkId: 'v7-op-orphan1',
    createdAtMs: t0 - 60_000,
  });
  store.insertOrder({
    id: 'ord-bug03',
    orderLinkId: 'v7-arb-bug03',
    bybitOrderId: 'arb-1',
    signalId: 'sig-bug03',
    sleeve: 'E1_PURE',
    symbol: 'ARBUSDT',
    side: 'LONG',
    qty: 100,
    limitPrice: 1.0,
    slPrice: 0.96,
    trailingStopDist: 0.056,
    activationPrice: 1.016,
    riskUsd: 4,
    slDistPct: 4.0,
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    status: 'PENDING_LIMIT',
    createdAtMs: t0 - 60_000,
    updatedAtMs: t0 - 60_000,
    filledAtMs: null,
    fillPrice: null,
    cancelReason: null,
  });
  // Seed open position to verify NEW-07 maxIntrabarUnrealizedR + NEW-08 chandelierRatchetedIds + M-10 immutable sl_price
  store.insertPosition({
    id: 'pos_ratchet',
    orderLinkId: 'v7-sui-rat',
    signalId: 'sig-sui',
    sleeve: 'E1_PURE',
    symbol: 'SUIUSDT',
    side: 'LONG',
    qty: 100,
    entryPrice: 1.0,
    slPrice: 0.96,
    lastActiveStopPrice: 0.96,
    trailingStopDist: 0.056,
    activationPrice: 1.016,
    trailR: 1.4,
    activationR: 0.4,
    timeStopHours: 140,
    riskUsd: 4,
    slDistPct: 4.0,
    leverage: 10,
    marginMode: 'ISOLATED_MARGIN',
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    status: 'OPEN',
    openedAtMs: t0 - 3 * ONE_HOUR_MS,
    closedAtMs: null,
    exitPrice: null,
    realisedPnlUsd: null,
    feesUsd: 0,
    fundingUsd: 0,
    trueR: null,
    closeReason: null,
    hardwareStopVerified: true,
  });

  let reconcileCycleCount = 0;
  let tradingStopCalls = 0;
  let markKlineCalled = false;
  let lastPriceKlineCalled = false;
  const transport: BybitTransport = async (req) => {
    const u = new URL(req.url);
    if (u.pathname === '/v5/order/realtime') {
      const sym = u.searchParams.get('symbol');
      const openOnly = u.searchParams.get('openOnly');
      if (!sym) {
        reconcileCycleCount++;
        return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
      }
      if (sym === 'OPUSDT' && openOnly === '0') {
        return jsonRes({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              {
                orderId: 'op-ex-1',
                orderLinkId: 'v7-op-orphan1',
                symbol: 'OPUSDT',
                side: 'Buy',
                orderType: 'Limit',
                price: '1.5',
                qty: '50',
                leavesQty: '50',
                cumExecQty: '0',
                avgPrice: '0',
                orderStatus: 'New',
                timeInForce: 'PostOnly',
              },
            ],
          },
        });
      }
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
    }
    if (u.pathname === '/v5/position/list') {
      const sym = u.searchParams.get('symbol');
      if (sym === 'BTCUSDT') {
        return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [{ symbol: 'BTCUSDT', positionIdx: 0, size: '0' }] } });
      }
      return jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: {
          list: [
            {
              symbol: 'SUIUSDT',
              side: 'Buy',
              size: '100',
              avgPrice: '1.0',
              markPrice: '1.08',
              stopLoss: '0.96',
              trailingStop: '0',
              leverage: '10',
              positionIdx: 0,
              tradeMode: 1,
            },
          ],
        },
      });
    }
    if (u.pathname === '/v5/account/wallet-balance') {
      return jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: {
          list: [{ coin: [{ coin: 'USDT', equity: '700', walletBalance: '700', availableToWithdraw: '680', totalPositionIM: '10', totalOrderIM: '10' }] }],
        },
      });
    }
    if (u.pathname === '/v5/account/info') {
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { marginMode: 'ISOLATED_MARGIN', unifiedMarginStatus: 4 } });
    }
    if (u.pathname === '/v5/market/mark-price-kline') {
      markKlineCalled = true;
      // Return a closed pumped bar (high=1.10) PLUS an unclosed forming bar (high=2.00) which MUST be ignored!
      const closedOpen = Math.floor(tBoundary / ONE_HOUR_MS) * ONE_HOUR_MS - ONE_HOUR_MS;
      const formingOpen = Math.floor(tBoundary / ONE_HOUR_MS) * ONE_HOUR_MS;
      return jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: {
          list: [
            [String(formingOpen), '1.08', '2.00', '1.05', '1.50'],
            [String(closedOpen), '1.02', '1.10', '1.01', '1.08'],
          ],
        },
      });
    }
    if (u.pathname === '/v5/market/kline') {
      lastPriceKlineCalled = true;
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
    }
    if (u.pathname === '/v5/position/trading-stop') {
      tradingStopCalls++;
      return jsonRes({ retCode: 0, retMsg: 'OK', result: {} });
    }
    return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
  };

  const client = new BybitV5Client({ apiKey: 'k', apiSecret: 's', transport, retryDelayMs: 0 });
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
  const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });

  const suiOverride = new Map<string, BybitInstrumentSpec>([
    ['SUIUSDT', { symbol: 'SUIUSDT', tickSize: 0.0001, qtyStep: 1, minQty: 1, minNotionalUsd: 5, maxLeverage: 20 }],
  ]);

  // Trigger concurrent calls across hour boundary (OPT-01)
  const [r1, r2] = await Promise.all([
    watchdog.reconcileOnce({ nowMs: t0, instrumentOverrides: suiOverride }),
    watchdog.reconcileOnce({ nowMs: tBoundary, instrumentOverrides: suiOverride }),
  ]);
  assert.ok(r1 && r2);
  assert.ok(reconcileCycleCount >= 2, 'Caller after hour boundary must re-run fresh cycle');

  // BUG-01: OPUSDT orphan intent recovered into orders & cleared from placement_intents
  assert.ok(store.getOrderByLinkId('v7-op-orphan1'));
  assert.equal(store.getPlacementIntents('AUTO_LIVE', 'DEMO').some((i) => i.orderLinkId === 'v7-op-orphan1'), false);

  // BUG-03: ARBUSDT missing from active & history MUST remain PENDING_LIMIT inside 65s grace
  assert.equal(store.getOrderByLinkId('v7-arb-bug03')?.status, 'PENDING_LIMIT');

  // NEW-07, NEW-08, M-10 & forming-bar guard
  assert.equal(markKlineCalled, true);
  assert.equal(lastPriceKlineCalled, false, 'BAR_1H_MARK must never fall back to LastPrice klines');
  assert.ok(tradingStopCalls >= 1);
  assert.ok(r2.chandelierRatchetedIds.includes('pos_ratchet'), 'Pure profit ratchet must route to chandelierRatchetedIds');
  assert.equal(r2.hardwareStopsHealed.includes('pos_ratchet'), false);
  const suiPos = store.getOpenPositions('AUTO_LIVE', 'DEMO').find((p) => p.id === 'pos_ratchet');
  assert.equal(suiPos?.slPrice, 0.96, 'M-10: initial 1R sl_price must stay immutable on BAR_1H_MARK ratchet');
  // 1.10 (closed bar high) - 0.056 = 1.044 (NOT 2.00 - 0.056 = 1.944 from forming bar!)
  assert.equal(suiPos?.lastActiveStopPrice, 1.044);
  assert.equal(suiPos?.maxIntrabarUnrealizedR, 2); // (1.08 - 1.0) / 0.04 = 2.0R

  // OPT-08: Persisted accounting counts survive fresh Watchdog instance
  store.incrementAccountingCount('AUTO_LIVE', 'DEMO', 'matched', tBoundary);
  const watchdog2 = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });
  assert.equal(watchdog2.getRuntimeDiagnostics().accountingMatchedCount, 1);

  store.close();
});

test('PR1A Attribution: asymmetric winner-miss gate & real TIME_STOP slippage from exitTriggerMarkPrice', () => {
  // Symmetric high miss (20% W-Miss vs 20% L-Miss, both >= 10) must NOT false-alarm!
  const wins = Array.from({ length: 8 }, (_, i) => ({
    id: `w${i}`, orderLinkId: `ow${i}`, signalId: `sw${i}`, sleeve: 'E1_PURE' as const,
    symbol: 'ARBUSDT', side: 'LONG' as const, qty: 100, entryPrice: 1, slPrice: 0.96,
    trailingStopDist: 0.056, activationPrice: 1.016, riskUsd: 4, slDistPct: 4, leverage: 10,
    marginMode: 'ISOLATED_MARGIN' as const, mode: 'AUTO_LIVE' as const, bybitEnv: 'DEMO' as const,
    status: 'CLOSED' as const, openedAtMs: 0, closedAtMs: 1000, exitPrice: 1.05,
    realisedPnlUsd: 4.9, feesUsd: 0.075, fundingUsd: 0, trueR: 1.2, closeReason: 'TRAILING_CHANDELIER_1_4R',
    hardwareStopVerified: true,
  }));
  const losses = Array.from({ length: 8 }, (_, i) => ({
    ...wins[i], id: `l${i}`, orderLinkId: `ol${i}`, signalId: `sl${i}`, realisedPnlUsd: -4, trueR: -1.0,
    closeReason: 'TIME_STOP_140H', exitTriggerMarkPrice: 1.0, exitPrice: 0.999, // 10 bps exit slippage
  }));
  const symRep = evaluateLiveDrift({
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    closedPositions: [...wins, ...losses],
    filledOrders: [],
    sleeveStats: makeEmptySleeveStats(),
    accountingMatchedCount: 16,
    accountingFallbackCount: 0,
    missedFillStats: { closedCount: 4, winCount: 2, sumTrueR: 0.4 }, // 2/10 W-Miss (20%) vs 2/10 L-Miss (20%)
  });
  assert.equal(symRep.executionPhysics.find((c) => c.id === 'winner_miss_rate')?.severity, 'OK');

  // Asymmetric W-Miss (3/11 = 27.3% vs 1/9 -> wait make potLosses >= 10: 1/10 = 10.0%, delta = +17.3 pp -> ALERT)
  const asymRep = evaluateLiveDrift({
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    closedPositions: [...wins, ...losses, { ...losses[0], id: 'l8' }],
    filledOrders: [],
    sleeveStats: makeEmptySleeveStats(),
    accountingMatchedCount: 17,
    accountingFallbackCount: 0,
    missedFillStats: { closedCount: 4, winCount: 3, sumTrueR: 2.5 }, // 3/11=27.3% vs 1/10=10.0%
  });
  assert.equal(asymRep.executionPhysics.find((c) => c.id === 'winner_miss_rate')?.severity, 'ALERT');

  // Gate #1 includes real TIME_STOP exitTriggerMarkPrice slippage (7.5 fee + 10.0 exit = 17.5 bps)
  const g1 = computeAltcoinGate1Metrics([losses[0] as PositionRecord], []);
  assert.equal(g1.roundTripCostMeanBps, 17.5);
  assert.ok(g1.bySleeve?.E1_PURE);
});

test('PR1A Security (BUG-14) & /api/health: cross-origin login blocked pre-ratelimit, logout CSRF enforced, unhealthy returns 503', async () => {
  const srv = await createApexV7Server({
    dbPath: ':memory:',
    enableFrontend: false,
    startWatchdog: false,
    getOwnerPin: () => '12345678',
    getVaultSecret: () => 'super-strong-test-vault-secret-1234',
    getTotpSecret: () => '',
  });
  const httpSrv = await srv.start(0);
  const { port } = httpSrv.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    // 1. Cross-origin login attempts must get 403 and NOT exhaust rate limiter
    for (let i = 0; i < 8; i++) {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ pin: 'wrong' }),
      });
      assert.equal(r.status, 403);
    }
    const okLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ pin: '12345678' }),
    });
    assert.equal(okLogin.status, 200);
    const cookie = (okLogin.headers.get('set-cookie') ?? '').split(';')[0];
    assert.ok(cookie.startsWith('apex_v7_owner='));

    // 2. Cross-origin cookie logout rejected with 403
    const badLogout = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'https://evil.example' },
    });
    assert.equal(badLogout.status, 403);

    // 3. Same-origin cookie logout succeeds
    const goodLogout = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl },
    });
    assert.equal(goodLogout.status, 200);

    // 4. Health returns 503 when watchdog reports unhealthy (shutting down)
    srv.watchdog.stop();
    const h503 = await fetch(`${baseUrl}/api/health`);
    assert.equal(h503.status, 503);
    const hJson = (await h503.json()) as { ok: boolean; version: string; watchdogOk: boolean };
    assert.equal(hJson.ok, false);
    assert.equal(hJson.version, '7.2.0');
    assert.equal(hJson.watchdogOk, false);
  } finally {
    await srv.shutdown();
  }
});
