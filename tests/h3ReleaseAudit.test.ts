import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { createApexV7Server } from '../server.ts';
import {
  clampE1MaxPitRank,
  DEFAULT_RUNTIME_CONFIG,
  loadRuntimeConfigFromEnv,
  mergeRuntimeConfigOverrides,
  parseBooleanEnv,
} from '../src/server/config/runtimeConfig.ts';
import { mergeRuntimeConfigOverrides as preflightMergeOverrides } from '../scripts/verify-preflight.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import { BybitV5Client, type BybitTransport } from '../src/server/execution/bybitV5Client.ts';
import { ExecutionEngineV7 } from '../src/server/execution/executionEngineV7.ts';
import { ReconcilerWatchdog } from '../src/server/execution/reconcilerWatchdog.ts';
import { computeOneShotSizing } from '../src/server/execution/safetyKernel.ts';
import {
  computeStopSlippageBps,
  evaluateLiveDrift,
} from '../src/server/quant/attributionEngine.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import type {
  BybitInstrumentSpec,
  OhlcvBar,
  PositionRecord,
  RuntimeConfig,
  SleeveId,
  SleevePerfStats,
} from '../src/shared/types.ts';

function jsonRes(payload: unknown) {
  return { statusCode: 200, body: JSON.stringify(payload) };
}

function makeEmptySleeveStats(): Record<SleeveId, SleevePerfStats> {
  const mk = (sleeve: SleeveId): SleevePerfStats => ({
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
  return { E1_PURE: mk('E1_PURE'), S4B_XSEC: mk('S4B_XSEC') };
}

function makeBasePos(overrides: Partial<PositionRecord>): PositionRecord {
  return {
    id: 'pos_1',
    orderLinkId: 'v7-d_sig1',
    signalId: 'sig1',
    sleeve: 'E1_PURE',
    symbol: 'ARBUSDT',
    side: 'LONG',
    qty: 100,
    entryPrice: 1.0,
    slPrice: 0.96,
    trailingStopDist: 0.056,
    activationPrice: 1.016,
    trailR: 1.4,
    activationR: 0.4,
    timeStopHours: 140,
    riskUsd: 4.0,
    slDistPct: 4.0,
    leverage: 10,
    marginMode: 'ISOLATED_MARGIN',
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    status: 'CLOSED',
    openedAtMs: Date.UTC(2026, 11, 1, 0, 0, 0),
    closedAtMs: Date.UTC(2026, 11, 2, 0, 0, 0),
    exitPrice: 0.96,
    realisedPnlUsd: -4.0,
    feesUsd: 0.075,
    fundingUsd: 0,
    trueR: -1.0,
    closeReason: 'BYBIT_HARDWARE_EXIT',
    hardwareStopVerified: true,
    stopSlippageBps: 0,
    ...overrides,
  };
}

test('P0-03 Config Parity: H3 defaults, clampE1MaxPitRank, strict parseBooleanEnv, and unified mergeRuntimeConfigOverrides', () => {
  const cfg = loadRuntimeConfigFromEnv({});
  assert.equal(cfg.riskPct, 0.5);
  assert.equal(cfg.s4bRiskPct, 0.5);
  assert.equal(cfg.inverseVolEnabled, false);
  assert.equal(cfg.s4bAllowLong, false);
  assert.equal(cfg.e1MaxPitRank, 15);
  assert.equal(cfg.chandelierMode, 'BAR_1H_MARK');

  assert.equal(clampE1MaxPitRank(0.5), 1);
  assert.equal(clampE1MaxPitRank(99), 40);
  assert.equal(clampE1MaxPitRank(0), 0);
  assert.equal(clampE1MaxPitRank(-3), 0);
  assert.equal(clampE1MaxPitRank(Number.NaN), 0);

  assert.equal(parseBooleanEnv('off', true), false);
  assert.equal(parseBooleanEnv('on', false), true);
  assert.equal(parseBooleanEnv('OFF', true), false);
  assert.equal(parseBooleanEnv('ON', false), true);
  assert.equal(parseBooleanEnv(undefined, true), true);
  assert.equal(parseBooleanEnv('  ', false), false);
  assert.throws(() => parseBooleanEnv('flase', false), /Invalid boolean/);

  // Same function reference used across server, apiRoutes, and verify-preflight
  assert.equal(mergeRuntimeConfigOverrides, preflightMergeOverrides);

  const merged = mergeRuntimeConfigOverrides(DEFAULT_RUNTIME_CONFIG, {
    s4bAllowLong: true,
    e1MaxPitRank: 0.5,
  });
  assert.equal(merged.s4bAllowLong, true);
  assert.equal(merged.e1MaxPitRank, 1);
});

test('P0-02 BAR_1H_MARK Migration A: active TrailingStop at 97.4 (livePos.stopLoss=96.0) is preserved & disarmed with 0 INV_04', async () => {
  const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
  const openedAtMs = nowMs - 3 * ONE_HOUR_MS;
  const setTradingStopCalls: Array<Record<string, unknown>> = [];
  const cancelCalls: Array<Record<string, unknown>> = [];

  const transport: BybitTransport = async (req) => {
    const u = new URL(req.url);
    if (u.pathname === '/v5/order/realtime') {
      if (u.searchParams.get('orderFilter') === 'StopOrder') {
        return jsonRes({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              {
                symbol: 'SOLUSDT',
                orderId: 'trail-ord-1',
                orderLinkId: '',
                side: 'Sell',
                price: '0',
                qty: '1',
                orderStatus: 'Untriggered',
                stopOrderType: 'TrailingStop',
                triggerPrice: '97.4',
                reduceOnly: true,
              },
            ],
          },
        });
      }
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
    }
    if (u.pathname === '/v5/position/list') {
      return jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: {
          list: [
            {
              symbol: 'SOLUSDT',
              side: 'Buy',
              size: '1',
              avgPrice: '100',
              markPrice: '99.5',
              stopLoss: '96.0',
              trailingStop: '5.6',
              positionIdx: 0,
              tradeMode: 1,
              leverage: '10',
              unrealisedPnl: '-0.5',
            },
          ],
        },
      });
    }
    if (u.pathname === '/v5/account/wallet-balance') {
      return jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: { list: [{ coin: [{ coin: 'USDT', equity: '700', walletBalance: '700', availableToWithdraw: '690' }] }] },
      });
    }
    if (u.pathname === '/v5/account/info') {
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { marginMode: 'ISOLATED_MARGIN' } });
    }
    if (u.pathname === '/v5/position/trading-stop') {
      setTradingStopCalls.push(JSON.parse(req.body ?? '{}'));
      return jsonRes({ retCode: 0, retMsg: 'OK', result: {} });
    }
    if (u.pathname === '/v5/order/cancel') {
      cancelCalls.push(JSON.parse(req.body ?? '{}'));
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { orderId: 'x' } });
    }
    if (u.pathname === '/v5/order/create') {
      throw new Error('Unexpected market exit — should preserve SL at 97.4!');
    }
    return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-p002-a-'));
  const store = new SqliteStoreV7(path.join(tmpDir, 'apex.sqlite'));
  try {
    const cfg: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'AUTO_LIVE',
      bybitEnvironment: 'DEMO',
      liveExecutionPermitted: true,
      chandelierMode: 'BAR_1H_MARK',
    };
    const client = new BybitV5Client({ apiKey: 'k', apiSecret: 's', environment: 'DEMO', transport, retryDelayMs: 0 });
    const engine = new ExecutionEngineV7({ store, client, getConfig: () => cfg });
    const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => cfg });

    store.fillOrderAndInsertPosition({
      orderLinkId: 'v7-d_sol1',
      updatedAtMs: openedAtMs,
      filledAtMs: openedAtMs,
      fillPrice: 100,
      bybitOrderId: 'ord-sol-1',
      position: makeBasePos({
        id: 'pos_sol1',
        orderLinkId: 'v7-d_sol1',
        symbol: 'SOLUSDT',
        side: 'LONG',
        qty: 1,
        entryPrice: 100,
        slPrice: 96.0,
        trailingStopDist: 5.6,
        activationPrice: 101.6,
        status: 'OPEN',
        openedAtMs,
        closedAtMs: null,
        exitPrice: null,
        realisedPnlUsd: null,
        trueR: null,
        closeReason: null,
      }),
    });

    const markBars: OhlcvBar[] = [
      { open_time: openedAtMs, open: 100, high: 101.0, low: 99.0, close: 99.5, volume: 0 },
      { open_time: openedAtMs + ONE_HOUR_MS, open: 99.5, high: 100.8, low: 99.2, close: 99.5, volume: 0 },
    ];
    const spec: BybitInstrumentSpec = { symbol: 'SOLUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.1, minNotionalUsd: 5, maxLeverage: 25 };
    const res = await watchdog.reconcileOnce({
      nowMs,
      bars1hBySymbol: new Map([['SOLUSDT', markBars]]),
      instrumentOverrides: new Map([['SOLUSDT', spec]]),
    });

    assert.equal(setTradingStopCalls.length, 1);
    assert.ok(Number(setTradingStopCalls[0].stopLoss) >= 97.4, `Expected SL >= 97.4, got ${setTradingStopCalls[0].stopLoss}`);
    assert.equal(setTradingStopCalls[0].trailingStop, '0');
    assert.equal(res.closedPositionIds.length, 0);
    assert.equal(cancelCalls.length, 0);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-02 BAR_1H_MARK Migration B: untriggered UTA TrailingProfit (triggerPrice=104.0 > entry=100.0) is disarmed without false liquidation', async () => {
  const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
  const openedAtMs = nowMs - 3 * ONE_HOUR_MS;
  const setTradingStopCalls: Array<Record<string, unknown>> = [];
  const cancelCalls: Array<Record<string, unknown>> = [];
  let marketExitAttempted = false;

  const transport: BybitTransport = async (req) => {
    const u = new URL(req.url);
    if (u.pathname === '/v5/order/realtime') {
      if (u.searchParams.get('orderFilter') === 'StopOrder') {
        return jsonRes({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              {
                symbol: 'SOLUSDT',
                orderId: 'tp-ord-99',
                orderLinkId: '',
                side: 'Sell',
                price: '0',
                qty: '1',
                orderStatus: 'Untriggered',
                stopOrderType: 'TrailingProfit',
                triggerPrice: '104.0', // Activation price ABOVE entry! Must NEVER be treated as SL!
                reduceOnly: true,
              },
            ],
          },
        });
      }
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
    }
    if (u.pathname === '/v5/position/list') {
      return jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: {
          list: [
            {
              symbol: 'SOLUSDT',
              side: 'Buy',
              size: '1',
              avgPrice: '100',
              markPrice: '101.0',
              stopLoss: '96.0',
              trailingStop: '0', // UTA TrailingProfit has trailingStop === 0 on position!
              positionIdx: 0,
              tradeMode: 1,
              leverage: '10',
              unrealisedPnl: '1.0',
            },
          ],
        },
      });
    }
    if (u.pathname === '/v5/account/wallet-balance') {
      return jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: { list: [{ coin: [{ coin: 'USDT', equity: '700', walletBalance: '700', availableToWithdraw: '690' }] }] },
      });
    }
    if (u.pathname === '/v5/account/info') {
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { marginMode: 'ISOLATED_MARGIN' } });
    }
    if (u.pathname === '/v5/position/trading-stop') {
      setTradingStopCalls.push(JSON.parse(req.body ?? '{}'));
      // Simulate Bybit returning 34040 so fallback cancelOrder path for TrailingProfit is also exercised
      return jsonRes({ retCode: 34040, retMsg: 'not modified', result: {} });
    }
    if (u.pathname === '/v5/order/cancel') {
      cancelCalls.push(JSON.parse(req.body ?? '{}'));
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { orderId: 'tp-ord-99' } });
    }
    if (u.pathname === '/v5/order/create') {
      marketExitAttempted = true;
      throw new Error('FALSE LIQUIDATION: TrailingProfit.triggerPrice leaked into effectiveCurrentSl!');
    }
    return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-p002-b-'));
  const store = new SqliteStoreV7(path.join(tmpDir, 'apex.sqlite'));
  try {
    const cfg: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'AUTO_LIVE',
      bybitEnvironment: 'DEMO',
      liveExecutionPermitted: true,
      chandelierMode: 'BAR_1H_MARK',
    };
    const client = new BybitV5Client({ apiKey: 'k', apiSecret: 's', environment: 'DEMO', transport, retryDelayMs: 0 });
    const engine = new ExecutionEngineV7({ store, client, getConfig: () => cfg });
    const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => cfg });

    store.fillOrderAndInsertPosition({
      orderLinkId: 'v7-d_sol2',
      updatedAtMs: openedAtMs,
      filledAtMs: openedAtMs,
      fillPrice: 100,
      bybitOrderId: 'ord-sol-2',
      position: makeBasePos({
        id: 'pos_sol2',
        orderLinkId: 'v7-d_sol2',
        symbol: 'SOLUSDT',
        side: 'LONG',
        qty: 1,
        entryPrice: 100,
        slPrice: 96.0,
        trailingStopDist: 5.6,
        activationPrice: 101.6,
        status: 'OPEN',
        openedAtMs,
        closedAtMs: null,
        exitPrice: null,
        realisedPnlUsd: null,
        trueR: null,
        closeReason: null,
      }),
    });

    const markBars: OhlcvBar[] = [
      { open_time: openedAtMs, open: 100, high: 101.2, low: 99.5, close: 101.0, volume: 0 },
    ];
    const spec: BybitInstrumentSpec = { symbol: 'SOLUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.1, minNotionalUsd: 5, maxLeverage: 25 };
    const res = await watchdog.reconcileOnce({
      nowMs,
      bars1hBySymbol: new Map([['SOLUSDT', markBars]]),
      instrumentOverrides: new Map([['SOLUSDT', spec]]),
    });

    assert.equal(marketExitAttempted, false);
    assert.equal(res.closedPositionIds.length, 0);
    assert.equal(setTradingStopCalls.length, 1);
    assert.equal(Number(setTradingStopCalls[0].stopLoss), 96.0, 'SL must remain 96.0, NOT TrailingProfit triggerPrice 104.0');
    assert.equal(setTradingStopCalls[0].trailingStop, '0');
    assert.equal(cancelCalls.length, 1, 'Fallback cancelOrder must disarm TrailingProfit on 34040');
    assert.equal(cancelCalls[0].orderId, 'tp-ord-99');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-02 Peak-Equity Reset: resetting wallet from $1500 peak to $700 via POST /api/config clears SAFE-04 drawdown', async () => {
  const transport: BybitTransport = async (req) => {
    const u = new URL(req.url);
    if (u.pathname === '/v5/account/wallet-balance') {
      return jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: { list: [{ coin: [{ coin: 'USDT', equity: '700', walletBalance: '700', availableToWithdraw: '700' }] }] },
      });
    }
    if (u.pathname === '/v5/account/info') {
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { marginMode: 'ISOLATED_MARGIN' } });
    }
    return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
  };

  const client = new BybitV5Client({ apiKey: 'k', apiSecret: 's', environment: 'DEMO', transport, retryDelayMs: 0 });
  const srv = await createApexV7Server({
    dbPath: ':memory:',
    client,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    getOwnerPin: () => '12345678',
    getVaultSecret: () => 'test-vault-secret-peak-reset-32!!',
    env: {
      NODE_ENV: 'production',
      BYBIT_ENV: 'DEMO',
      EXECUTION_MODE: 'AUTO_LIVE',
    },
  });

  // Seed legacy high peak equity ($1500) before wallet reset to $700
  srv.store.setPeakEquityUsd(1500, 'AUTO_LIVE', 'DEMO');

  const httpSrv = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}`;
  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '12345678' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';

    const cfgRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ resetPeakEquity: true, safeModeHalted: false }),
    });
    assert.equal(cfgRes.status, 200);

    await srv.watchdog.reconcileOnce({ nowMs: Date.now() });

    const stateRes = await fetch(`${baseUrl}/api/state`);
    const state = (await stateRes.json()) as {
      safety: { peakEquityUsd: number; drawdownPct: number; safeModeHalted: boolean };
    };
    assert.equal(state.safety.peakEquityUsd, 700);
    assert.equal(state.safety.drawdownPct, 0);
    assert.equal(state.safety.safeModeHalted, false);
  } finally {
    await srv.shutdown();
  }
});

test('P1-03 $700 BTCUSDT Lot-Sizing: SL=2.0% under-risks <=0.5%; SL=4.5% rejects explicitly in warnings + counterfactual ledger', async () => {
  const btcSpec: BybitInstrumentSpec = {
    symbol: 'BTCUSDT',
    minQty: 0.001,
    qtyStep: 0.001,
    tickSize: 0.1,
    minNotionalUsd: 5,
    maxLeverage: 100,
  };

  const ok2Pct = computeOneShotSizing({
    equityUsd: 700,
    riskPct: 0.5,
    maxRiskPct: 2.5,
    entryPrice: 95_000,
    slPrice: 95_000 * 0.98,
    instrument: btcSpec,
    availableBalanceUsd: 700,
  });
  assert.equal(ok2Pct.ok, true);
  if (ok2Pct.ok) {
    assert.equal(ok2Pct.qty, 0.001);
    assert.ok(ok2Pct.riskUsd <= 3.5, 'Actual risk must never exceed 0.5% ($3.50)');
    assert.ok(Math.abs(ok2Pct.riskUsd / 700 - 0.002714) < 0.0002);
  }

  const rej45Pct = computeOneShotSizing({
    equityUsd: 700,
    riskPct: 0.5,
    maxRiskPct: 2.5,
    entryPrice: 95_000,
    slPrice: 95_000 * 0.955,
    instrument: btcSpec,
    availableBalanceUsd: 700,
  });
  assert.equal(rej45Pct.ok, false);
  if (!rej45Pct.ok) {
    assert.match(rej45Pct.reason, /minQty/i);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-p103-'));
  const store = new SqliteStoreV7(path.join(tmpDir, 'apex.sqlite'));
  try {
    const startTsMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const client = new BybitV5Client({ apiKey: '', apiSecret: '', environment: 'DEMO' });
    const engine = new ExecutionEngineV7({
      store,
      client,
      getConfig: () => ({
        ...DEFAULT_RUNTIME_CONFIG,
        executionMode: 'SHADOW',
        shadowEquityUsd: 700,
        e1MaxPitRank: 15,
        s4bEnabled: false,
      }),
    });
    const out = await engine.placeOneShotEntry({
      signal: {
        id: 'btc-wide-sl-test',
        sleeve: 'E1_PURE',
        symbol: 'BTCUSDT',
        action: 'LONG',
        setupName: 'H-BULL',
        entryTsMs: startTsMs + 480 * ONE_HOUR_MS,
        signalBarIndex: 479,
        pivotBarIndex: 475,
        entryPrice: 95_000,
        swing16SlPrice: 95_000 * 0.955,
        slDistPct: 4.5,
        rawSlPrice: 95_000 * 0.955,
        atr14: 1500,
        wt1: -40,
        wt2: -45,
        htfTrend: 'BULL',
        htfAdx: 25,
        adx14: 22,
        divBars: 10,
        londonBlocked: false,
        volume30dUsd: 1e10,
        passesE1Pure: true,
        rejectReasons: [],
      },
      equityUsd: 700,
      availableBalanceUsd: 700,
      nowMs: startTsMs + 480 * ONE_HOUR_MS + 5_000,
      instrumentOverrides: new Map([['BTCUSDT', btcSpec]]),
    });
    assert.equal(out.placed, false);
    assert.match(out.reason, /minQty/i);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-04 & P2-02 Attribution & Delisting: unbiased Altcoin RT-bps/stop-slippage without Major dilution, TIME_STOP & CONTRACT_DELISTED return null', async () => {
  assert.equal(computeStopSlippageBps('LONG', 100, 90, 'TIME_STOP_140H'), null);
  assert.equal(computeStopSlippageBps('LONG', 100, 50, 'CONTRACT_DELISTED'), null);

  const closedPositions: PositionRecord[] = [
    // Major BTCUSDT (1 bp stop slip) — must NOT dilute Altcoin Gate #1!
    makeBasePos({
      id: 'p_btc',
      orderLinkId: 'o_btc',
      symbol: 'BTCUSDT',
      qty: 0.01,
      entryPrice: 100_000,
      feesUsd: 0.75,
      stopSlippageBps: 1.0,
      closeReason: 'BYBIT_HARDWARE_EXIT',
    }),
    // Altcoin exit (19 bp stop slip, 7.5 bp fee, +2 bp entry slip = 28.5 bp RT)
    makeBasePos({
      id: 'p_arb',
      orderLinkId: 'o_arb',
      symbol: 'ARBUSDT',
      side: 'LONG',
      qty: 100,
      entryPrice: 1.0,
      feesUsd: 0.075,
      stopSlippageBps: 19.0,
      closeReason: 'BYBIT_HARDWARE_EXIT',
    }),
    // Altcoin TIME_STOP (no fake stop slippage, only 7.5 bp fee + 0 entry slip)
    makeBasePos({
      id: 'p_op_ts',
      orderLinkId: 'o_op_ts',
      symbol: 'OPUSDT',
      side: 'SHORT',
      qty: 100,
      entryPrice: 1.0,
      feesUsd: 0.075,
      stopSlippageBps: null,
      closeReason: 'TIME_STOP_140H',
    }),
    // Altcoin CONTRACT_DELISTED — excluded entirely from Gate #1
    makeBasePos({
      id: 'p_delist',
      orderLinkId: 'o_delist',
      symbol: 'RENUSDT',
      side: 'SHORT',
      qty: 100,
      entryPrice: 1.0,
      feesUsd: 0.075,
      stopSlippageBps: null,
      closeReason: 'CONTRACT_DELISTED',
    }),
  ];

  const report = evaluateLiveDrift({
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    closedPositions,
    filledOrders: [
      { orderLinkId: 'o_btc', symbol: 'BTCUSDT', side: 'LONG', sleeve: 'E1_PURE', limitPrice: 100_000, fillPrice: 100_000 },
      { orderLinkId: 'o_arb', symbol: 'ARBUSDT', side: 'LONG', sleeve: 'E1_PURE', limitPrice: 1.0, fillPrice: 1.0002 },
      { orderLinkId: 'o_op_ts', symbol: 'OPUSDT', side: 'SHORT', sleeve: 'E1_PURE', limitPrice: 1.0, fillPrice: 1.0 },
    ],
    sleeveStats: makeEmptySleeveStats(),
    accountingMatchedCount: 4,
    accountingFallbackCount: 0,
  });

  assert.ok(report.altcoinGate1);
  assert.equal(report.altcoinGate1.stopSlippageSampleSize, 1);
  assert.equal(report.altcoinGate1.stopSlippageMeanBps, 19.0);
  assert.equal(report.altcoinGate1.stopSlippageMedianBps, 19.0);
  assert.equal(report.altcoinGate1.stopSlippageP95Bps, 19.0);
  assert.equal(report.altcoinGate1.timeStopExcludedCount, 1);
  assert.equal(report.altcoinGate1.delistedExcludedCount, 1);
  assert.equal(report.altcoinGate1.roundTripCostSampleSize, 2);
  assert.equal(report.altcoinGate1.roundTripCostMeanBps, 18.0);
  assert.equal(report.altcoinGate1.roundTripCostMedianBps, 18.0);

  // Reconciler closed-pnl execType === 'Settle' -> CONTRACT_DELISTED & stopSlippageBps === null
  const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
  const transport: BybitTransport = async (req) => {
    const u = new URL(req.url);
    if (u.pathname === '/v5/position/closed-pnl') {
      return jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: {
          list: [
            {
              symbol: 'RENUSDT',
              orderId: 'settle-ord-1',
              side: 'Buy',
              qty: '100',
              orderPrice: '0.5',
              orderType: 'Market',
              execType: 'Settle',
              closedSize: '100',
              avgEntryPrice: '1.0',
              avgExitPrice: '0.5',
              closedPnl: '49.9',
              openFee: '0.02',
              closeFee: '0.055',
              updatedTime: String(nowMs),
            },
          ],
        },
      });
    }
    if (u.pathname === '/v5/account/wallet-balance') {
      return jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: { list: [{ coin: [{ coin: 'USDT', equity: '749.9', walletBalance: '749.9', availableToWithdraw: '749.9' }] }] },
      });
    }
    if (u.pathname === '/v5/account/info') {
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { marginMode: 'ISOLATED_MARGIN' } });
    }
    return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-p202-'));
  const store = new SqliteStoreV7(path.join(tmpDir, 'apex.sqlite'));
  try {
    const cfg: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'AUTO_LIVE',
      bybitEnvironment: 'DEMO',
      liveExecutionPermitted: true,
    };
    const client = new BybitV5Client({ apiKey: 'k', apiSecret: 's', environment: 'DEMO', transport, retryDelayMs: 0 });
    const engine = new ExecutionEngineV7({ store, client, getConfig: () => cfg });
    const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => cfg });

    store.fillOrderAndInsertPosition({
      orderLinkId: 'v7-d_ren1',
      updatedAtMs: nowMs - ONE_HOUR_MS,
      filledAtMs: nowMs - ONE_HOUR_MS,
      fillPrice: 1.0,
      bybitOrderId: 'ord-ren-1',
      position: makeBasePos({
        id: 'pos_ren1',
        orderLinkId: 'v7-d_ren1',
        symbol: 'RENUSDT',
        side: 'SHORT',
        qty: 100,
        entryPrice: 1.0,
        slPrice: 1.04,
        status: 'OPEN',
        openedAtMs: nowMs - ONE_HOUR_MS,
        closedAtMs: null,
        exitPrice: null,
        realisedPnlUsd: null,
        trueR: null,
        closeReason: null,
        stopSlippageBps: null,
      }),
    });

    await watchdog.reconcileOnce({ nowMs, closedPnlGraceMs: 0 });
    const closed = store.getClosedPositions(10, 'AUTO_LIVE', 'DEMO');
    assert.equal(closed.length, 1);
    assert.equal(closed[0].closeReason, 'CONTRACT_DELISTED');
    assert.equal(closed[0].stopSlippageBps, null);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P2-01 Funding Pagination: fetches 350 mixed rows across 7 pages, dedupes boundary duplicates, warns on truncation', async () => {
  const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const endMs = startMs + 3 * 24 * ONE_HOUR_MS;

  const transport7Pages: BybitTransport = async (req) => {
    const cursor = new URL(req.url).searchParams.get('cursor') ?? '0';
    const pageIdx = Number(cursor);
    const list: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 50; i++) {
      const globalIdx = pageIdx * 50 + i;
      const isSol = globalIdx % 2 === 0;
      list.push({
        id: `tx-${globalIdx}`,
        symbol: isSol ? 'SOLUSDT' : 'BTCUSDT',
        funding: isSol ? '-0.1' : '-9.9',
        transactionTime: String(startMs + globalIdx * 1000),
      });
    }
    if (pageIdx === 1) {
      list.push({
        id: 'tx-0',
        symbol: 'SOLUSDT',
        funding: '-0.1',
        transactionTime: String(startMs),
      });
    }
    const nextPageCursor = pageIdx < 6 ? String(pageIdx + 1) : '';
    return jsonRes({ retCode: 0, retMsg: 'OK', result: { list, nextPageCursor } });
  };

  const client = new BybitV5Client({ apiKey: 'k', apiSecret: 's', environment: 'DEMO', transport: transport7Pages, retryDelayMs: 0 });
  const rows = await client.getFundingSettlements('SOLUSDT', startMs, endMs);
  assert.equal(rows.length, 175);
  const total = Number(rows.reduce((s, r) => s + r.funding, 0).toFixed(4));
  assert.equal(total, -17.5);

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    const endlessTransport: BybitTransport = async (req) => {
      const page = Number(new URL(req.url).searchParams.get('cursor') ?? '0');
      return jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: { list: [], nextPageCursor: String(page + 1) },
      });
    };
    const endlessClient = new BybitV5Client({ apiKey: 'k', apiSecret: 's', environment: 'DEMO', transport: endlessTransport, retryDelayMs: 0 });
    await endlessClient.getFundingSettlements('SOLUSDT', startMs, endMs);
    assert.ok(warnings.some((w) => w.includes('truncated') && w.includes('50 pages')));
  } finally {
    console.warn = origWarn;
  }
});
