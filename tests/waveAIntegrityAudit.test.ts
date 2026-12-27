import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApexV7Server } from '../server.ts';
import {
  DEFAULT_RUNTIME_CONFIG,
  loadRuntimeConfigFromEnv,
  mergeRuntimeConfigOverrides,
} from '../src/server/config/runtimeConfig.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import { BybitV5Client, type BybitHttpResponse, type BybitTransport } from '../src/server/execution/bybitV5Client.ts';
import { ExecutionEngineV7 } from '../src/server/execution/executionEngineV7.ts';
import { ReconcilerWatchdog } from '../src/server/execution/reconcilerWatchdog.ts';
import { computeOneShotSizing, computeZeroLiqLeverage } from '../src/server/execution/safetyKernel.ts';
import { computeStopSlippageBps } from '../src/server/quant/attributionEngine.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import { buildVersionedManifest, instrumentsMapFromManifest } from '../src/server/research/pitUniverse.ts';
import { parseSafetyNumericInput } from '../src/shared/numericInput.ts';
import type { OhlcvBar, PositionRecord, RuntimeConfig } from '../src/shared/types.ts';
import { BYBIT_INSTRUMENT_MIN_SPECS } from '../src/shared/universe.ts';

function jsonRes(body: unknown, statusCode = 200): BybitHttpResponse {
  return { statusCode, body: JSON.stringify(body) };
}

function makeHourlyBars(startMs: number, count: number, closePrice: number): OhlcvBar[] {
  const bars: OhlcvBar[] = [];
  for (let i = 0; i < count; i++) {
    bars.push({
      open_time: startMs + i * ONE_HOUR_MS,
      open: closePrice,
      high: closePrice * 1.005,
      low: closePrice * 0.995,
      close: closePrice,
      volume: 10_000,
    });
  }
  return bars;
}

// ============================================================================
// [P0-01] INV_09 Cross-Env runtime_config_overrides Isolation (DEMO -> MAINNET)
// ============================================================================
test('Wave A P0-01: DEMO AUTO_LIVE overrides and legacy unscoped overrides NEVER boot MAINNET into AUTO_LIVE', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-wavea-p001-'));
  const dbPath = path.join(tmpDir, 'apex_v7.sqlite');
  try {
    // 1. Scoped DEMO AUTO_LIVE override MUST NOT leak into MAINNET
    const seedStore = new SqliteStoreV7(dbPath);
    seedStore.saveRuntimeConfigOverrides(
      { executionMode: 'AUTO_LIVE', riskPct: 0.75, entryOrderType: 'POST_ONLY' },
      'DEMO'
    );
    assert.equal(seedStore.getRuntimeConfigOverrides('DEMO')?.executionMode, 'AUTO_LIVE');
    assert.equal(seedStore.getRuntimeConfigOverrides('MAINNET'), null);
    assert.equal(seedStore.getRuntimeConfigOverrides('TESTNET'), null);
    seedStore.close();

    const mainnetSrv1 = await createApexV7Server({
      dbPath,
      enableFrontend: false,
      env: {
        NODE_ENV: 'production',
        BYBIT_ENV: 'MAINNET',
        EXECUTION_MODE: 'SHADOW',
      },
    });
    try {
      assert.equal(mainnetSrv1.getConfig().bybitEnvironment, 'MAINNET');
      assert.equal(mainnetSrv1.getConfig().executionMode, 'SHADOW');
      assert.equal(mainnetSrv1.getConfig().riskPct, 0.5);
    } finally {
      await mainnetSrv1.shutdown();
    }

    // 2. Legacy unscoped runtime_config_overrides (e.g. pre-Wave-A live VPS DEMO DB)
    // MUST still be rejected fail-closed on MAINNET, while preserving backward compatibility on DEMO!
    const legacyStore = new SqliteStoreV7(dbPath);
    legacyStore.setKv('runtime_config_overrides', {
      executionMode: 'AUTO_LIVE',
      riskPct: 0.9,
      entryOrderType: 'POST_ONLY',
    });
    assert.equal(legacyStore.getRuntimeConfigOverrides('MAINNET'), null);
    legacyStore.close();

    const mainnetSrv2 = await createApexV7Server({
      dbPath,
      enableFrontend: false,
      env: {
        NODE_ENV: 'production',
        BYBIT_ENV: 'MAINNET',
        EXECUTION_MODE: 'SHADOW',
      },
    });
    try {
      assert.equal(mainnetSrv2.getConfig().executionMode, 'SHADOW');
      assert.equal(mainnetSrv2.getConfig().riskPct, 0.5);
    } finally {
      await mainnetSrv2.shutdown();
    }

    // 3. DEMO with explicit runtime_config_overrides:DEMO still boots cleanly into DEMO AUTO_LIVE
    const demoSrv = await createApexV7Server({
      dbPath,
      enableFrontend: false,
      env: {
        NODE_ENV: 'production',
        BYBIT_ENV: 'DEMO',
        EXECUTION_MODE: 'SHADOW',
      },
    });
    try {
      assert.equal(demoSrv.getConfig().bybitEnvironment, 'DEMO');
      assert.equal(demoSrv.getConfig().executionMode, 'AUTO_LIVE');
      assert.equal(demoSrv.getConfig().riskPct, 0.75);
    } finally {
      await demoSrv.shutdown();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// [P0-02] SqliteStoreV7.runInTransaction Commit Failure Must Not Corrupt txDepth
// ============================================================================
test('Wave A P0-02: runInTransaction recovers cleanly when COMMIT throws (no txDepth = -1 lockout)', () => {
  const store = new SqliteStoreV7(':memory:');
  try {
    const rawDb = (store as unknown as { db: { exec: (sql: string) => void } }).db;
    const origExec = rawDb.exec.bind(rawDb);
    let failNextCommit = true;
    rawDb.exec = (sql: string) => {
      if (failNextCommit && sql.trim() === 'COMMIT;') {
        failNextCommit = false;
        throw new Error('SQLITE_BUSY: simulated commit failure');
      }
      return origExec(sql);
    };

    assert.throws(
      () => {
        store.runInTransaction(() => {
          store.setKv('commit_fail_key', 'rolled_back');
        });
      },
      /simulated commit failure/
    );
    assert.equal(store.getKv('commit_fail_key'), null);

    // Subsequent transaction MUST succeed cleanly (before P0-02 fix this threw `SAVEPOINT sp_apex_-1` syntax error!)
    store.runInTransaction(() => {
      store.setKv('after_commit_failure_ok', 42);
    });
    assert.equal(store.getKv<number>('after_commit_failure_ok'), 42);
  } finally {
    store.close();
  }
});

// ============================================================================
// [P0-03] reconcilePlacementIntents Computes slDistPct in Percentage Points (* 100)
// ============================================================================
test('Wave A P0-03: reconcilePlacementIntents stores slDistPct in percentage points so Zero-Liq leverage is safe', async () => {
  const store = new SqliteStoreV7(':memory:');
  const t0 = Date.UTC(2026, 11, 20, 12, 0, 5);
  try {
    const linkId = 'v7-d_SOLUSDT_1797768000000_H-BULL_r1';
    store.upsertPlacementIntent({
      orderLinkId: linkId,
      symbol: 'SOLUSDT',
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
      createdAtMs: t0 - 10_000,
    });

    const transport: BybitTransport = async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/v5/order/realtime') {
        return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
      }
      if (url.pathname === '/v5/order/history') {
        return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
      }
      if (url.pathname === '/v5/position/list') {
        // Wide 10% SL (entry=100, stopLoss=90) -> must produce slDistPct = 10.0 (maxSafeLev = 6x), NEVER 0.10 (10x)!
        return jsonRes({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              {
                symbol: 'SOLUSDT',
                side: 'Buy',
                size: '2',
                avgPrice: '100',
                markPrice: '100.5',
                leverage: '6',
                tradeMode: 1,
                stopLoss: '90',
                trailingStop: '0',
                unrealisedPnl: '1.0',
                cumRealisedPnl: '0',
                positionIdx: 0,
              },
            ],
          },
        });
      }
      if (url.pathname === '/v5/account/wallet-balance') {
        return jsonRes({
          retCode: 0,
          retMsg: 'OK',
          result: { list: [{ coin: [{ coin: 'USDT', equity: '700', availableToWithdraw: '650', walletBalance: '700' }] }] },
        });
      }
      if (url.pathname === '/v5/account/info') {
        return jsonRes({ retCode: 0, retMsg: 'OK', result: { marginMode: 'ISOLATED_MARGIN', unifiedMarginStatus: 3 } });
      }
      if (url.pathname === '/v5/market/instruments-info') {
        return jsonRes({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              {
                symbol: 'SOLUSDT',
                status: 'Trading',
                priceFilter: { tickSize: '0.01' },
                lotSizeFilter: { qtyStep: '0.1', minOrderQty: '0.1', minNotionalValue: '5' },
                leverageFilter: { maxLeverage: '10' },
                fundingInterval: 480,
              },
            ],
          },
        });
      }
      if (url.pathname === '/v5/market/mark-price-kline') {
        return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
      }
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
    };

    const config: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'AUTO_LIVE',
      allowDevLiveTrading: true,
      bybitEnvironment: 'DEMO',
    };
    const client = new BybitV5Client({
      apiKey: 'test-key',
      apiSecret: 'test-secret',
      environment: 'DEMO',
      transport,
      retryDelayMs: 0,
    });
    const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
    const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });

    await watchdog.reconcileOnce({ nowMs: t0 });
    const recoveredOrder = store.getOrderByLinkId(linkId);
    assert.ok(recoveredOrder, 'Expected orphan placement intent to be recovered into orders');
    assert.equal(recoveredOrder.slDistPct, 10, 'slDistPct must be in percentage points (10.0), not fraction (0.10)');
    assert.equal(computeZeroLiqLeverage(recoveredOrder.slDistPct, 10), 6);
  } finally {
    store.close();
  }
});

// ============================================================================
// [P0-04] instrumentsMapFromManifest Preserves deliveryTimeMs for NEW-01 Veto
// ============================================================================
test('Wave A P0-04: instrumentsMapFromManifest preserves deliveryTimeMs so NEW-01 delisting veto stays active', () => {
  const t0 = Date.UTC(2026, 6, 1, 0, 0, 0);
  const delistMs = t0 + 24 * ONE_HOUR_MS;
  const { manifest } = buildVersionedManifest({
    snapshotIdPrefix: 'wavea_test',
    startMs: t0,
    endMs: t0 + 30 * 24 * ONE_HOUR_MS,
    universe: ['BTCUSDT', 'DELISTUSDT'],
    instruments: [
      {
        ...BYBIT_INSTRUMENT_MIN_SPECS.BTCUSDT,
        symbol: 'BTCUSDT',
      },
      {
        ...BYBIT_INSTRUMENT_MIN_SPECS.SOLUSDT,
        symbol: 'DELISTUSDT',
        deliveryTimeMs: delistMs,
      },
    ],
  });

  const specMap = instrumentsMapFromManifest(manifest);
  assert.equal(specMap.get('BTCUSDT')?.deliveryTimeMs, undefined);
  assert.equal(specMap.get('DELISTUSDT')?.deliveryTimeMs, delistMs);
});

// ============================================================================
// [Live-Proven P1 #1] Fallback Accounting Uses Active Stop + Auto-Backfill Heals Drift to $0.00
// ============================================================================
test('Wave A Live P1: fallback hardware exit uses active stop (not stale 1h close), excludes slippage, and auto-backfills exact Bybit closed-pnl', async () => {
  const store = new SqliteStoreV7(':memory:');
  const t0 = Date.UTC(2026, 11, 22, 21, 45, 0);
  try {
    // Reproduces exact 2026-12-22 SUIUSDT SHORT close where closed-pnl lagged 110s (> 65s grace)
    // while stale 1h close was 0.5678 vs active stop 0.5782 and real Bybit exit 0.5785!
    const orderLinkId = 'v7-d_SUIUSDT_1797904800000_H-BEAR_r1';
    store.insertOrder({
      id: `ord_${orderLinkId}`,
      orderLinkId,
      bybitOrderId: 'entry-order-1',
      signalId: 'SUIUSDT_1797904800000_H-BEAR',
      sleeve: 'E1_PURE',
      symbol: 'SUIUSDT',
      side: 'SHORT',
      qty: 100,
      limitPrice: 0.56,
      slPrice: 0.5782,
      trailingStopDist: 0.025,
      activationPrice: 0.5527,
      riskUsd: 1.82,
      slDistPct: 3.25,
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
      status: 'FILLED',
      createdAtMs: t0 - 3_600_000,
      updatedAtMs: t0 - 3_595_000,
      filledAtMs: t0 - 3_595_000,
      fillPrice: 0.56,
      cancelReason: null,
    });
    const pos: PositionRecord = {
      id: `pos_${orderLinkId}`,
      orderLinkId,
      signalId: 'SUIUSDT_1797904800000_H-BEAR',
      sleeve: 'E1_PURE',
      symbol: 'SUIUSDT',
      side: 'SHORT',
      qty: 100,
      entryPrice: 0.56,
      slPrice: 0.5782,
      lastActiveStopPrice: 0.5782,
      trailingStopDist: 0.025,
      activationPrice: 0.5527,
      riskUsd: 1.82,
      slDistPct: 3.25,
      leverage: 10,
      marginMode: 'ISOLATED_MARGIN',
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
      status: 'OPEN',
      openedAtMs: t0 - 3_595_000,
      closedAtMs: null,
      exitPrice: null,
      realisedPnlUsd: null,
      feesUsd: 0,
      fundingUsd: 0,
      trueR: null,
      closeReason: null,
      hardwareStopVerified: true,
    };
    store.insertPosition(pos);

    let closedPnlIndexed = false;
    const transport: BybitTransport = async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/v5/position/list') {
        return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
      }
      if (url.pathname === '/v5/order/realtime') {
        return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
      }
      if (url.pathname === '/v5/position/closed-pnl') {
        if (!closedPnlIndexed) {
          return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
        }
        return jsonRes({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              {
                symbol: 'SUIUSDT',
                orderId: 'bybit-close-sui-1',
                side: 'Buy',
                qty: '100',
                closedSize: '100',
                avgEntryPrice: '0.56',
                avgExitPrice: '0.5785',
                closedPnl: '-1.91',
                openFee: '0.0112',
                closeFee: '0.0318',
                leverage: '10',
                createdTime: String(t0),
                updatedTime: String(t0 + 2_000),
                execType: 'Trade',
              },
            ],
          },
        });
      }
      if (url.pathname === '/v5/account/transaction-log') {
        return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
      }
      if (url.pathname === '/v5/account/wallet-balance') {
        return jsonRes({
          retCode: 0,
          retMsg: 'OK',
          result: { list: [{ coin: [{ coin: 'USDT', equity: '698.09', availableToWithdraw: '698.09', walletBalance: '698.09' }] }] },
        });
      }
      if (url.pathname === '/v5/account/info') {
        return jsonRes({ retCode: 0, retMsg: 'OK', result: { marginMode: 'ISOLATED_MARGIN', unifiedMarginStatus: 3 } });
      }
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
    };

    const config: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'AUTO_LIVE',
      allowDevLiveTrading: true,
      bybitEnvironment: 'DEMO',
    };
    const client = new BybitV5Client({
      apiKey: 'k',
      apiSecret: 's',
      environment: 'DEMO',
      transport,
      retryDelayMs: 0,
    });
    const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
    const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });
    const staleBars = new Map<string, OhlcvBar[]>([
      ['SUIUSDT', makeHourlyBars(t0 - 10 * ONE_HOUR_MS, 10, 0.5678)],
    ]);

    // Tick 1 (+10s): inside 65s grace -> remains OPEN
    await watchdog.reconcileOnce({ nowMs: t0 + 10_000, closedPnlRetryDelayMs: 0, bars1hBySymbol: staleBars });
    assert.equal(store.getOpenPositions('AUTO_LIVE', 'DEMO').length, 1);

    // Tick 2 (+80s, > 65s grace): books conservative fallback using active stop 0.5782 (NOT stale 0.5678!)
    await watchdog.reconcileOnce({ nowMs: t0 + 80_000, closedPnlRetryDelayMs: 0, bars1hBySymbol: staleBars });
    const fallbackClosed = store.getClosedPositions(5, 'AUTO_LIVE', 'DEMO')[0];
    assert.ok(fallbackClosed);
    assert.equal(fallbackClosed.closeReason, 'BYBIT_HARDWARE_EXIT_FALLBACK');
    assert.equal(fallbackClosed.exitPrice, 0.5782);
    assert.equal(fallbackClosed.stopSlippageBps, null, 'Fallback exit must NOT pollute Gate #2 stopSlippageBps');
    assert.equal(watchdog.getRuntimeDiagnostics().accountingFallbackCount, 1);
    assert.equal(watchdog.getRuntimeDiagnostics().accountingMatchedCount, 0);

    // Tick 3 (+115s): Bybit finished indexing closed-pnl; even if mode switched to SHADOW, backfill heals exact PnL!
    closedPnlIndexed = true;
    config.executionMode = 'SHADOW';
    await watchdog.reconcileOnce({ nowMs: t0 + 115_000, closedPnlRetryDelayMs: 0, bars1hBySymbol: staleBars });

    const healed = store.getClosedPositions(5, 'AUTO_LIVE', 'DEMO')[0];
    assert.equal(healed.closeReason, 'BYBIT_HARDWARE_EXIT');
    assert.equal(healed.exitPrice, 0.5785);
    assert.equal(healed.realisedPnlUsd, -1.91);
    assert.equal(healed.feesUsd, 0.043);
    assert.equal(healed.stopSlippageBps, computeStopSlippageBps('SHORT', 0.5782, 0.5785, 'BYBIT_HARDWARE_EXIT'));
    assert.deepEqual(store.getAccountingCounts('AUTO_LIVE', 'DEMO'), { matched: 1, fallback: 0 });
    config.executionMode = 'AUTO_LIVE';
    assert.equal(watchdog.getRuntimeDiagnostics().accountingFallbackCount, 0);
    assert.equal(watchdog.getRuntimeDiagnostics().accountingMatchedCount, 1);
  } finally {
    store.close();
  }
});

// ============================================================================
// [Live-Proven P1 #2] XRPUSDT Invariant maxIntrabarUnrealizedR + /api/state BAR_1H_MARK Stop
// ============================================================================
test('Wave A Live P1: mutated pre-PR1A sl_price keeps invariant MFE R and /api/state exposes BAR_1H_MARK ratcheted Chandelier stop', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-wavea-xrp-'));
  const dbPath = path.join(tmpDir, 'apex_v7.sqlite');
  const t0 = Date.UTC(2026, 11, 25, 1, 0, 35);

  const transport: BybitTransport = async (req) => {
    const url = new URL(req.url);
    if (url.pathname === '/v5/position/list') {
      return jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: {
          list: [
            {
              symbol: 'XRPUSDT',
              side: 'Buy',
              size: '119.5',
              avgPrice: '0.8107',
              markPrice: '0.8253', // +0.0146 / 0.0292 = exact +0.5000R (NOT +0.0146 / 0.0193 = +0.7565R!)
              leverage: '10',
              tradeMode: 0,
              stopLoss: '0.7914',
              trailingStop: '0',
              unrealisedPnl: '1.7447',
              cumRealisedPnl: '0',
              positionIdx: 0,
            },
          ],
        },
      });
    }
    if (url.pathname === '/v5/order/realtime') {
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
    }
    if (url.pathname === '/v5/account/wallet-balance') {
      return jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: { list: [{ coin: [{ coin: 'USDT', equity: '702.24', availableToWithdraw: '692.0', walletBalance: '700.50' }] }] },
      });
    }
    if (url.pathname === '/v5/account/info') {
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { marginMode: 'ISOLATED_MARGIN', unifiedMarginStatus: 3 } });
    }
    if (url.pathname === '/v5/market/mark-price-kline') {
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
    }
    return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
  };

  const client = new BybitV5Client({
    apiKey: 'demo-key',
    apiSecret: 'demo-secret',
    environment: 'DEMO',
    transport,
    retryDelayMs: 0,
  });

  const srv = await createApexV7Server({
    dbPath,
    client,
    enableFrontend: false,
    env: {
      NODE_ENV: 'production',
      BYBIT_ENV: 'DEMO',
      EXECUTION_MODE: 'AUTO_LIVE',
      CHANDELIER_MODE: 'BAR_1H_MARK',
      BYBIT_API_KEY: 'demo-key',
      BYBIT_API_SECRET: 'demo-secret',
    },
  });

  try {
    // Seed exact live XRPUSDT position where pre-PR1A mutated slPrice from 0.7815 -> 0.7914
    srv.store.insertPosition({
      id: 'pos_v7-d_XRPUSDT_1798160400000_H-BULL_r1',
      orderLinkId: 'v7-d_XRPUSDT_1798160400000_H-BULL_r1',
      signalId: 'XRPUSDT_1798160400000_H-BULL',
      sleeve: 'E1_PURE',
      symbol: 'XRPUSDT',
      side: 'LONG',
      qty: 119.5,
      entryPrice: 0.8107,
      slPrice: 0.7914,
      lastActiveStopPrice: 0.7914,
      trailingStopDist: 0.041,
      activationPrice: 0.8224,
      riskUsd: 3.4894, // 119.5 * 0.0292 (original SL 0.7815)
      slDistPct: 3.60182558,
      leverage: 10,
      marginMode: 'ISOLATED_MARGIN',
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
      status: 'OPEN',
      openedAtMs: t0,
      closedAtMs: null,
      exitPrice: null,
      realisedPnlUsd: null,
      feesUsd: 0,
      fundingUsd: 0,
      trueR: null,
      closeReason: null,
      hardwareStopVerified: true,
    });

    await srv.watchdog.reconcileOnce({ nowMs: t0 + 30 * 60_000 });
    const updatedPos = srv.store.getOpenPositions('AUTO_LIVE', 'DEMO')[0];
    assert.equal(updatedPos.maxIntrabarUnrealizedR, 0.5);

    const server = await srv.start(0);
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const stateRes = await fetch(`http://127.0.0.1:${port}/api/state`);
    assert.equal(stateRes.status, 200);
    const body = (await stateRes.json()) as {
      openPositions: Array<{
        symbol: string;
        liveTrailingStopPrice: number | null;
        liveTrailingStopStatus: string | null;
      }>;
    };
    assert.equal(body.openPositions.length, 1);
    assert.equal(body.openPositions[0].symbol, 'XRPUSDT');
    assert.equal(body.openPositions[0].liveTrailingStopPrice, 0.7914);
    assert.equal(body.openPositions[0].liveTrailingStopStatus, 'ACTIVE');
  } finally {
    await srv.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// [Live-Proven P1 #3-#6] Legacy Boot Override, Shadow Peak Sync, Margin Buffer & Blank UI Input
// ============================================================================
test('Wave A Live P1: boot merge preserves .env per-sleeve order types, shadow peak self-heals, margin buffer covers 15bps notional, and blank UI input returns NaN', async () => {
  // 1. Legacy SQLite override (with entryOrderType='POST_ONLY' and no per-sleeve fields) must NOT wipe .env S4B_ENTRY_ORDER_TYPE=IOC_LIMIT on boot
  const envCfg = loadRuntimeConfigFromEnv({
    ENTRY_ORDER_TYPE: 'POST_ONLY',
    S4B_ENTRY_ORDER_TYPE: 'IOC_LIMIT',
  });
  const bootMerged = mergeRuntimeConfigOverrides(
    envCfg,
    { executionMode: 'AUTO_LIVE', entryOrderType: 'POST_ONLY', riskPct: 0.5 },
    { preserveBaseSleeveEntryOrderTypes: true }
  );
  assert.equal(bootMerged.s4bEntryOrderType, 'IOC_LIMIT');
  assert.equal(bootMerged.e1EntryOrderType, undefined);

  // 2. Stale peak_equity_usd_shadow=10000 with shadow_equity_usd=700 and 0 SHADOW trades auto-heals to 700
  const store = new SqliteStoreV7(':memory:');
  try {
    store.setKv('shadow_equity_usd', 700);
    store.setKv('peak_equity_usd_shadow', 10_000);
    const client = new BybitV5Client({
      transport: async () => jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } }),
      retryDelayMs: 0,
    });
    const engine = new ExecutionEngineV7({
      store,
      client,
      getConfig: () => ({ ...DEFAULT_RUNTIME_CONFIG, executionMode: 'SHADOW', shadowEquityUsd: 700 }),
    });
    const resolved = (engine as unknown as { resolveShadowEquityUsd: (c: RuntimeConfig) => number }).resolveShadowEquityUsd(
      { ...DEFAULT_RUNTIME_CONFIG, executionMode: 'SHADOW', shadowEquityUsd: 700 }
    );
    assert.equal(resolved, 700);
    assert.equal(store.getPeakEquityUsd('SHADOW'), 700);
  } finally {
    store.close();
  }

  // 3. safetyKernel isolated margin buffer: notional/leverage + 0.15% of notional (covers Bybit ~11bps RT taker fee reserve!)
  const sized = computeOneShotSizing({
    equityUsd: 700,
    riskPct: 0.5,
    entryPrice: 100,
    slPrice: 97, // 3% SL -> leverage = floor(100 / 4.5) = 10x
    instrument: {
      symbol: 'SOLUSDT',
      tickSize: 0.01,
      qtyStep: 0.1,
      minQty: 0.1,
      minNotionalUsd: 5,
      maxLeverage: 10,
      fundingIntervalMin: 480,
    },
  });
  assert.equal(sized.ok, true);
  if (sized.ok) {
    const notional = sized.qty * 100;
    const expected = Number((notional / sized.leverage + notional * 0.0015).toFixed(4));
    assert.equal(sized.requiredMarginUsd, expected);
    assert.ok(sized.requiredMarginUsd > Number(((notional / sized.leverage) * 1.005).toFixed(4)));
  }

  // 4. SafetySettingsTab blank input guard: "" and "  " MUST return NaN (never 0!), while "0" returns 0
  assert.equal(Number.isNaN(parseSafetyNumericInput('')), true);
  assert.equal(Number.isNaN(parseSafetyNumericInput('   ')), true);
  assert.equal(parseSafetyNumericInput('0'), 0);
  assert.equal(parseSafetyNumericInput('15'), 15);
  assert.equal(parseSafetyNumericInput(' 4.5 '), 4.5);
});
