import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApexV7Server } from '../server.ts';
import {
  evaluateSizingFeasibility,
  mergeRuntimeConfigOverrides,
  openPreflightDbReadOnly,
} from '../scripts/verify-preflight.ts';
import { DEFAULT_RUNTIME_CONFIG } from '../src/server/config/runtimeConfig.ts';
import {
  APEX_V7_UNIVERSE,
  BYBIT_INSTRUMENT_MIN_SPECS,
} from '../src/server/config/universe.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import {
  BybitApiError,
  BybitV5Client,
  type BybitTickerBbo,
  type BybitTransport,
} from '../src/server/execution/bybitV5Client.ts';
import {
  buildScopedOrderLinkId,
  ExecutionEngineV7,
} from '../src/server/execution/executionEngineV7.ts';
import { ReconcilerWatchdog } from '../src/server/execution/reconcilerWatchdog.ts';
import { FOUR_HOUR_MS, ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import { BybitV5DigitalTwin } from '../src/server/verification/bybitV5DigitalTwin.ts';
import type {
  BybitInstrumentSpec,
  OhlcvBar,
  PureSignalV7,
  RuntimeConfig,
} from '../src/shared/types.ts';

function makeSignal(overrides: Partial<PureSignalV7> = {}): PureSignalV7 {
  const entryPrice = overrides.entryPrice ?? 90_000;
  const swing16SlPrice = overrides.swing16SlPrice ?? 88_200;
  return {
    id: overrides.id ?? 'BTCUSDT-LONG-1764000000000',
    sleeve: overrides.sleeve ?? 'E1_PURE',
    symbol: overrides.symbol ?? 'BTCUSDT',
    action: overrides.action ?? 'LONG',
    setupName: overrides.setupName ?? 'H-BULL',
    entryTsMs: overrides.entryTsMs ?? 1_764_000_000_000,
    signalBarIndex: overrides.signalBarIndex ?? 100,
    pivotBarIndex: overrides.pivotBarIndex ?? 98,
    entryPrice,
    swing16SlPrice,
    slDistPct: overrides.slDistPct ?? 2.0,
    rawSlPrice: overrides.rawSlPrice ?? swing16SlPrice,
    atr14: overrides.atr14 ?? 500,
    wt1: overrides.wt1 ?? 32,
    wt2: overrides.wt2 ?? 28,
    htfTrend: overrides.htfTrend ?? 'BULL',
    htfAdx: overrides.htfAdx ?? 26,
    adx14: overrides.adx14 ?? 25,
    divBars: overrides.divBars ?? 12,
    londonBlocked: overrides.londonBlocked ?? false,
    volume30dUsd: overrides.volume30dUsd ?? 500_000_000,
    passesE1Pure: overrides.passesE1Pure ?? true,
    rejectReasons: overrides.rejectReasons ?? [],
    ...overrides,
  };
}

function makeBars(count: number, intervalMs: number, startOpenMs: number, price = 100): OhlcvBar[] {
  const bars: OhlcvBar[] = [];
  for (let i = 0; i < count; i++) {
    bars.push({
      open_time: startOpenMs + i * intervalMs,
      open: price,
      high: price * 1.005,
      low: price * 0.995,
      close: price,
      volume: 10_000,
    });
  }
  return bars;
}

// ============================================================================
// [P1-LF-01] Cross-Mode & Cross-Env orderLinkId Isolation (INV_09)
// ============================================================================
test('[P1-LF-01] Same signalId places independently in SHADOW, DEMO, TESTNET, and MAINNET with scoped orderLinkIds', async () => {
  const store = new SqliteStoreV7(':memory:');
  const twin = new BybitV5DigitalTwin({ initialEquityUsd: 10_000, nowMs: 1_764_000_000_000 });
  twin.setPriceQuote('BTCUSDT', 90_000);
  const client = new BybitV5Client({
    apiKey: 'twin-key',
    apiSecret: 'twin-secret',
    transport: twin.createTransport(),
    retryDelayMs: 0,
  });

  const signal = makeSignal({ id: 'BTCUSDT-LONG-1764000000000' });
  let activeConfig: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'SHADOW',
    bybitEnvironment: 'DEMO',
    allowDevLiveTrading: true,
    entryOrderType: 'POST_ONLY',
  };
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => activeConfig });

  try {
    const shRes = await engine.placeOneShotEntry({
      signal,
      equityUsd: 10_000,
      nowMs: 1_764_000_000_000,
      config: activeConfig,
      postOnlyVerifyDelayMs: 0,
    });
    assert.equal(shRes.placed, true);
    assert.ok(shRes.order!.orderLinkId.startsWith('v7-sh_'));

    // Duplicate in same SHADOW mode MUST be rejected
    const shDup = await engine.placeOneShotEntry({
      signal,
      equityUsd: 10_000,
      nowMs: 1_764_000_000_000,
      config: activeConfig,
      postOnlyVerifyDelayMs: 0,
    });
    assert.equal(shDup.placed, false);

    // Same signal in AUTO_LIVE DEMO, TESTNET, MAINNET MUST each get distinct scoped prefixes (d_/t_/m_) and succeed
    for (const [env, prefix] of [
      ['DEMO', 'v7-d_'],
      ['TESTNET', 'v7-t_'],
      ['MAINNET', 'v7-m_'],
    ] as const) {
      activeConfig = {
        ...activeConfig,
        executionMode: 'AUTO_LIVE',
        bybitEnvironment: env,
      };
      const res = await engine.placeOneShotEntry({
        signal,
        equityUsd: 10_000,
        nowMs: 1_764_000_000_000,
        config: activeConfig,
        postOnlyVerifyDelayMs: 0,
      });
      assert.equal(res.placed, true, `Expected placement to succeed in AUTO_LIVE ${env}: ${res.reason}`);
      assert.ok(
        res.order!.orderLinkId.startsWith(prefix),
        `Expected ${env} orderLinkId to start with ${prefix}, got ${res.order!.orderLinkId}`
      );
      assert.equal(res.order!.orderLinkId, buildScopedOrderLinkId(signal.id, 'AUTO_LIVE', env));

      // Duplicate in same (AUTO_LIVE, env) MUST be rejected
      const dup = await engine.placeOneShotEntry({
        signal,
        equityUsd: 10_000,
        nowMs: 1_764_000_000_000,
        config: activeConfig,
        postOnlyVerifyDelayMs: 0,
      });
      assert.equal(dup.placed, false);
    }
  } finally {
    store.close();
  }
});

// ============================================================================
// [P1-LF-02] recomputeCappedSizing deferred margin check, minNotional re-check, & maxLeverage deduction
// ============================================================================
test('[P1-LF-02] recomputeCappedSizing checks margin AFTER qty cap, enforces minNotional, and deducts exact maxLeverage margin', async () => {
  const store = new SqliteStoreV7(':memory:');
  const nowMs = 1_764_000_000_000;
  // Mock BBO drifted toward SL (entry=100 -> bid/ask=98.2, SL=97.0): raw.qty at 98.2 would require >$100 margin
  // whereas capped qty (= baseSignalSizing.qty at 100) only requires ~$50 margin!
  const transport: BybitTransport = async (req) => {
    const url = new URL(req.url);
    const jsonOk = (result: unknown) => ({
      statusCode: 200,
      body: JSON.stringify({ retCode: 0, retMsg: 'OK', result }),
    });
    if (url.pathname === '/v5/market/tickers') {
      return jsonOk({
        list: [
          {
            symbol: 'SOLUSDT',
            bid1Price: '99.1',
            ask1Price: '99.2',
            lastPrice: '99.15',
            markPrice: '99.15',
          },
        ],
      });
    }
    if (url.pathname === '/v5/account/info') {
      return jsonOk({ marginMode: 'ISOLATED_MARGIN', unifiedMarginStatus: 6 });
    }
    if (url.pathname === '/v5/position/set-leverage') return jsonOk({});
    if (url.pathname === '/v5/order/create') {
      const body = JSON.parse(req.body ?? '{}') as Record<string, string>;
      return jsonOk({ orderId: 'ord-1', orderLinkId: body.orderLinkId });
    }
    if (url.pathname === '/v5/order/realtime') return jsonOk({ list: [] });
    return jsonOk({});
  };

  const client = new BybitV5Client({ apiKey: 'k', apiSecret: 's', transport, retryDelayMs: 0 });
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    bybitEnvironment: 'DEMO',
    allowDevLiveTrading: true,
    entryOrderType: 'POST_ONLY',
    riskPct: 1.5,
  };
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });

  try {
    // 1) Adverse drift toward SL (30% < 40% cap): baseSignalSizing at 100 with SL=97 (3% SL, risk=$15 on $1000 eq) -> qty = 5.0
    // At candidatePrice 99.1 (slDist=2.1), raw.qty = 15/2.1 = 7.1 -> raw notional = $703.6 -> at maxLev=5 -> raw margin = $141.4 > $120!
    // Capped qty = min(7.1, 5.0) = 5.0 -> capped notional = $495.5 -> capped margin at maxLev=5 = $99.59 <= $120 -> MUST SUCCEED!
    const specMax5: BybitInstrumentSpec = {
      symbol: 'SOLUSDT',
      minQty: 0.1,
      qtyStep: 0.1,
      tickSize: 0.01,
      minNotionalUsd: 5.5,
      maxLeverage: 5,
    };
    const overrides = new Map([['SOLUSDT', specMax5]]);
    const resOk = await engine.placeOneShotEntry({
      signal: makeSignal({
        id: 'SOLUSDT-LONG-CAP-1',
        symbol: 'SOLUSDT',
        entryPrice: 100,
        swing16SlPrice: 97,
        slDistPct: 3.0,
      }),
      equityUsd: 1_000,
      availableBalanceUsd: 120,
      nowMs,
      config,
      entryOrderType: 'POST_ONLY',
      instrumentOverrides: overrides,
      postOnlyVerifyDelayMs: 0,
    });
    assert.equal(resOk.placed, true, `Expected capped margin ($99.59) to fit within $120: ${resOk.reason}`);
    assert.equal(resOk.order!.qty, 5.0);
    assert.ok(
      typeof resOk.requiredMarginUsd === 'number' &&
        resOk.requiredMarginUsd > 95 &&
        resOk.requiredMarginUsd < 105,
      `Expected exact requiredMarginUsd (~$99.6 at maxLeverage=5), got ${resOk.requiredMarginUsd}`
    );

    // 2) Capped notional drops below minNotionalUsd ($100) after BBO clamp -> MUST reject cleanly
    const specTight: BybitInstrumentSpec = {
      symbol: 'SOLUSDT',
      minQty: 0.01,
      qtyStep: 0.01,
      tickSize: 0.01,
      minNotionalUsd: 100, // base notional (100 * 1.00 = $100 >= $100) drops below $100 at price 99.1 ($99.10 < $100)
      maxLeverage: 5,
    };
    const resMinNotional = await engine.placeOneShotEntry({
      signal: makeSignal({
        id: 'SOLUSDT-LONG-MIN-NOTIONAL',
        symbol: 'SOLUSDT',
        entryPrice: 100,
        swing16SlPrice: 97,
        slDistPct: 3.0,
      }),
      equityUsd: 200, // 1.5% risk = $3.00 -> qty = 1.00 -> base notional = $100 >= $100, drifted notional = 1.00 * 99.1 = $99.10 < $100!
      availableBalanceUsd: 200,
      nowMs: nowMs + 1000,
      config: { ...config, executionMode: 'AUTO_LIVE', bybitEnvironment: 'TESTNET' },
      entryOrderType: 'POST_ONLY',
      instrumentOverrides: new Map([['SOLUSDT', specTight]]),
      postOnlyVerifyDelayMs: 0,
    });
    assert.equal(resMinNotional.placed, false);
    assert.match(resMinNotional.reason, /Capped notional.*below minNotionalUsd/);
  } finally {
    store.close();
  }
});

// ============================================================================
// [P1-LF-03] Multi-Coin UTA Equity Overstatement Fix
// ============================================================================
test('[P1-LF-03] getWalletBalance prefers USDT coinEntry equity/walletBalance over inflated multi-coin account totals', async () => {
  const client = new BybitV5Client({
    apiKey: 'k',
    apiSecret: 's',
    retryDelayMs: 0,
    transport: async () => ({
      statusCode: 200,
      body: JSON.stringify({
        retCode: 0,
        retMsg: 'OK',
        result: {
          list: [
            {
              totalEquity: '5700.00', // $5,000 BTC spot + $700 USDT!
              totalWalletBalance: '5700.00',
              totalAvailableBalance: '5600.00',
              coin: [
                {
                  coin: 'USDT',
                  equity: '700.00',
                  walletBalance: '700.00',
                  availableToWithdraw: '',
                  totalPositionIM: '80.00',
                  totalOrderIM: '20.00',
                  locked: '0',
                  bonus: '0',
                },
              ],
            },
          ],
        },
      }),
    }),
  });

  const wb = await client.getWalletBalance('USDT');
  assert.equal(wb.totalEquityUsd, 700);
  assert.equal(wb.walletBalanceUsd, 700);
  assert.equal(wb.availableBalanceUsd, 600);
  assert.equal(wb.marginSchemaVerified, true);
});

// ============================================================================
// [P1-LF-04] Legacy bybit_env = 'ALL' Fail-Closed & Query Isolation (INV_09)
// ============================================================================
test('[P1-LF-04] SqliteStoreV7 rejects unscoped AUTO_LIVE writes fail-closed and excludes legacy bybit_env=ALL from all AUTO_LIVE reads', () => {
  const store = new SqliteStoreV7(':memory:');
  const nowMs = 1_764_000_000_000;

  try {
    // 1. Fail-closed on insertOrder, insertPosition, insertPhantomTradesBatch
    assert.throws(
      () =>
        store.insertOrder({
          id: 'o-bad',
          orderLinkId: 'v7-bad-all',
          bybitOrderId: null,
          signalId: 'sig-1',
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
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
          filledAtMs: null,
          fillPrice: null,
          cancelReason: null,
        }),
      /INV_09 fail-closed/
    );

    assert.throws(
      () =>
        store.insertPosition({
          id: 'p-bad',
          orderLinkId: 'v7-bad-pos',
          signalId: 'sig-1',
          symbol: 'BTCUSDT',
          side: 'LONG',
          qty: 0.01,
          entryPrice: 90_000,
          slPrice: 88_200,
          trailingStopDist: 2520,
          activationPrice: 90_720,
          riskUsd: 18,
          slDistPct: 2.0,
          leverage: 10,
          marginMode: 'ISOLATED_MARGIN',
          mode: 'AUTO_LIVE',
          status: 'OPEN',
          openedAtMs: nowMs,
          closedAtMs: null,
          exitPrice: null,
          realisedPnlUsd: null,
          feesUsd: 0,
          fundingUsd: 0,
          trueR: null,
          closeReason: null,
          hardwareStopVerified: true,
        }),
      /INV_09 fail-closed/
    );

    // 2. Inject raw legacy SQL rows with mode='AUTO_LIVE' and bybit_env='ALL'
    store.db
      .prepare(
        `INSERT INTO orders (
          id, order_link_id, bybit_order_id, signal_id, sleeve, symbol, side,
          qty, limit_price, sl_price, trailing_stop_dist, activation_price,
          risk_usd, sl_dist_pct, mode, bybit_env, status, created_at_ms, updated_at_ms, filled_at_ms, fill_price
        ) VALUES ('ord-leg-1', 'v7-leg-1', NULL, 'sig-leg', 'E1_PURE', 'BTCUSDT', 'LONG', 0.01, 90000, 88200, 2520, 90720, 18, 2.0, 'AUTO_LIVE', 'ALL', 'PENDING_LIMIT', ?, ?, NULL, NULL),
                 ('ord-leg-2', 'v7-leg-2', NULL, 'sig-leg2', 'E1_PURE', 'ETHUSDT', 'LONG', 0.1, 3000, 2940, 84, 3024, 6, 2.0, 'AUTO_LIVE', 'ALL', 'FILLED', ?, ?, ?, 3000)`
      )
      .run(nowMs, nowMs, nowMs, nowMs, nowMs);

    store.db
      .prepare(
        `INSERT INTO positions (
          id, order_link_id, signal_id, sleeve, symbol, side, qty, entry_price, sl_price,
          trailing_stop_dist, activation_price, risk_usd, sl_dist_pct, leverage, margin_mode,
          mode, bybit_env, status, opened_at_ms, closed_at_ms, exit_price, realised_pnl_usd, true_r
        ) VALUES ('pos-leg-1', 'v7-leg-p1', 'sig-leg', 'E1_PURE', 'BTCUSDT', 'LONG', 0.01, 90000, 88200, 2520, 90720, 18, 2.0, 10, 'ISOLATED_MARGIN', 'AUTO_LIVE', 'ALL', 'OPEN', ?, NULL, NULL, NULL, NULL),
                 ('pos-leg-2', 'v7-leg-p2', 'sig-leg2', 'E1_PURE', 'ETHUSDT', 'LONG', 0.1, 3000, 2940, 84, 3024, 6, 2.0, 10, 'ISOLATED_MARGIN', 'AUTO_LIVE', 'ALL', 'CLOSED', ?, ?, 3100, 10, 1.5)`
      )
      .run(nowMs, nowMs, nowMs + 1000);

    store.db
      .prepare(
        `INSERT INTO phantom_trades (
          id, signal_id, sleeve, symbol, side, gate_key, gate_detail, single_gate,
          entry_price, sl_price, signal_ts_ms, mode, bybit_env, status, current_stop, created_at_ms, updated_at_ms
        ) VALUES ('ph-leg-1', 'sig-leg', 'E1_PURE', 'BTCUSDT', 'LONG', 'BREADTH_GATE', 'test', 1, 90000, 88200, ?, 'AUTO_LIVE', 'ALL', 'PENDING', 88200, ?, ?)`
      )
      .run(nowMs, nowMs, nowMs);

    // None of the 12 AUTO_LIVE queries may return legacy 'ALL' rows!
    assert.equal(store.getOrderBySignalId('sig-leg', 'AUTO_LIVE', 'MAINNET'), null);
    assert.equal(store.getPendingOrders('AUTO_LIVE', 'MAINNET').length, 0);
    assert.equal(store.getRecentOrders(50, 'AUTO_LIVE', 'MAINNET').length, 0);
    assert.equal(store.getOpenPositions('AUTO_LIVE', 'MAINNET').length, 0);
    assert.equal(store.getClosedPositions(50, 'AUTO_LIVE', 'MAINNET').length, 0);
    assert.equal(store.getClosedPositionsSince(0, 'AUTO_LIVE', 'MAINNET').length, 0);
    assert.deepEqual(store.getOrderOutcomesStats('AUTO_LIVE', 'MAINNET'), {
      filled: 0,
      expired: 0,
      cancelled: 0,
    });
    assert.equal(store.getSleevePerfStats('AUTO_LIVE', 'MAINNET').E1_PURE.openCount, 0);
    assert.equal(store.getActivePhantomTrades('AUTO_LIVE', 'MAINNET').length, 0);
    assert.equal(store.getRecentPhantomTrades(50, 'AUTO_LIVE', 'MAINNET').length, 0);
    assert.equal(store.getPhantomGateAggregates('AUTO_LIVE', 'MAINNET').length, 0);
    assert.equal(store.getFilledOrdersForAttribution(50, 'AUTO_LIVE', 'MAINNET').length, 0);

    // Audit counter detects all 5 legacy rows
    assert.deepEqual(store.countUnscopedAutoLiveRows(), {
      orders: 2,
      positions: 2,
      phantoms: 1,
    });
  } finally {
    store.close();
  }
});

// ============================================================================
// [P1-LF-05] POST /api/config Isolated Margin Gate (409) & Peak-Equity-Wipe Fix
// ============================================================================
test('[P1-LF-05] POST /api/config blocks AUTO_LIVE on Cross Margin (409) and preserves freshly seeded peak equity on unlock', async () => {
  let marginMode = 'REGULAR_MARGIN';
  const client = new BybitV5Client({
    apiKey: 'k',
    apiSecret: 's',
    retryDelayMs: 0,
    transport: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/v5/account/info') {
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 0,
            retMsg: 'OK',
            result: { marginMode, unifiedMarginStatus: 6 },
          }),
        };
      }
      if (url.pathname === '/v5/account/wallet-balance') {
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 0,
            retMsg: 'OK',
            result: {
              list: [
                {
                  totalEquity: '700',
                  coin: [{ coin: 'USDT', equity: '700', walletBalance: '700', totalPositionIM: '0' }],
                },
              ],
            },
          }),
        };
      }
      return {
        statusCode: 200,
        body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }),
      };
    },
  });

  const srv = await createApexV7Server({
    dbPath: ':memory:',
    client,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    getOwnerPin: () => '123456',
    getVaultSecret: () => 'super-secret-vault-key-1234567890',
    env: { NODE_ENV: 'production', BYBIT_ENV: 'DEMO', EXECUTION_MODE: 'SHADOW' },
  });
  const httpSrv = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}`;

  try {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '123456' }),
    });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
    const authHeaders = {
      'Content-Type': 'application/json',
      Cookie: cookie,
      Origin: baseUrl,
    };

    // 1. Cross Margin -> 409 blocked!
    const blocked = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ executionMode: 'AUTO_LIVE' }),
    });
    assert.equal(blocked.status, 409);
    const blockedJson = (await blocked.json()) as { ok: boolean; error?: string };
    assert.equal(blockedJson.ok, false);
    assert.match(blockedJson.error ?? '', /ISOLATED_MARGIN/);
    assert.equal(srv.getConfig().executionMode, 'SHADOW');

    // 2. Switch to ISOLATED_MARGIN + unlock kill-switch in same request -> peak equity seeded at $700 and NOT wiped to null!
    marginMode = 'ISOLATED_MARGIN';
    srv.store.setKillSwitchState(true, 'prior halt', Date.now(), {
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
    });
    const allowed = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        executionMode: 'AUTO_LIVE',
        resetPeakEquity: true,
        safeModeHalted: false,
      }),
    });
    assert.equal(allowed.status, 200);
    assert.equal(srv.store.getPeakEquityUsd('AUTO_LIVE', 'DEMO'), 700);
    assert.equal(srv.store.getKillSwitchState('AUTO_LIVE', 'DEMO').halted, false);
  } finally {
    await srv.shutdown();
  }
});

// ============================================================================
// [P1-CE-01] TRUST_PROXY=true + [P1-LF-06] Graceful SIGTERM Drain
// ============================================================================
test('[P1-CE-01] & [P1-LF-06] TRUST_PROXY=true boots cleanly and shutdown() drains in-flight reconcile before store.close()', async () => {
  let resolveReconcile!: () => void;
  let reconcileEntered!: () => void;
  const enteredPromise = new Promise<void>((r) => {
    reconcileEntered = r;
  });
  let completedBeforeClose = false;

  const client = new BybitV5Client({
    apiKey: 'k',
    apiSecret: 's',
    retryDelayMs: 0,
    transport: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/v5/order/realtime') {
        reconcileEntered();
        await new Promise<void>((r) => {
          resolveReconcile = r;
        });
      }
      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list:
              url.pathname === '/v5/account/wallet-balance'
                ? [{ totalEquity: '700', coin: [{ coin: 'USDT', equity: '700', walletBalance: '700', totalPositionIM: '0' }] }]
                : [],
            marginMode: 'ISOLATED_MARGIN',
          },
        }),
      };
    },
  });

  const srv = await createApexV7Server({
    dbPath: ':memory:',
    client,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    env: {
      NODE_ENV: 'production',
      BYBIT_ENV: 'DEMO',
      EXECUTION_MODE: 'AUTO_LIVE',
      TRUST_PROXY: 'true',
    },
  });
  assert.equal(srv.app.get('trust proxy'), true);

  const httpSrv = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}`;

  // [P1-CE-01] Request with X-Forwarded-For MUST succeed with 200 (no proxy-addr crash!)
  const health = await fetch(`${baseUrl}/api/health`, {
    headers: { 'X-Forwarded-For': '203.0.113.10' },
  });
  assert.equal(health.status, 200);

  // [P1-LF-06] Start an in-flight reconcile, invoke shutdown(), then release the exchange call
  const recPromise = srv.watchdog.reconcileOnce().then((res) => {
    // Must still have open SQLite during reconcile completion!
    srv.store.getKv('last_scan_at_ms');
    completedBeforeClose = true;
    return res;
  });
  await enteredPromise;

  const shutdownPromise = srv.shutdown();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(completedBeforeClose, false, 'shutdown must wait for in-flight reconcile');

  resolveReconcile();
  await Promise.all([recPromise, shutdownPromise]);
  assert.equal(completedBeforeClose, true, 'in-flight reconcile must finish before store.close()');
});

// ============================================================================
// [P1-CE-02] universe.ts 40-Coin tickSize & maxLeverage + Boot warmInstrumentSpecs
// ============================================================================
test('[P1-CE-02] All 40 APEX_V7_UNIVERSE fallback specs have tickSize & maxLeverage and warmInstrumentSpecs caches batch specs', async () => {
  for (const sym of APEX_V7_UNIVERSE) {
    const spec = BYBIT_INSTRUMENT_MIN_SPECS[sym];
    assert.ok(spec, `Missing BYBIT_INSTRUMENT_MIN_SPECS for ${sym}`);
    assert.ok(typeof spec.tickSize === 'number' && spec.tickSize > 0, `Missing tickSize for ${sym}`);
    assert.ok(
      typeof spec.maxLeverage === 'number' && spec.maxLeverage >= 10,
      `Missing maxLeverage for ${sym}`
    );
  }

  let infoCalls = 0;
  const client = new BybitV5Client({
    retryDelayMs: 0,
    transport: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/v5/market/instruments-info') {
        infoCalls++;
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 0,
            retMsg: 'OK',
            result: {
              list: [
                {
                  symbol: 'BTCUSDT',
                  lotSizeFilter: { minOrderQty: '0.001', qtyStep: '0.001', minNotionalValue: '5' },
                  priceFilter: { tickSize: '0.1' },
                  leverageFilter: { maxLeverage: '100' },
                },
                {
                  symbol: '1000PEPEUSDT',
                  lotSizeFilter: { minOrderQty: '100', qtyStep: '100', minNotionalValue: '5' },
                  priceFilter: { tickSize: '0.000001' },
                  leverageFilter: { maxLeverage: '50' },
                },
              ],
            },
          }),
        };
      }
      return { statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: {} }) };
    },
  });

  const store = new SqliteStoreV7(':memory:');
  try {
    const engine = new ExecutionEngineV7({ store, client, getConfig: () => DEFAULT_RUNTIME_CONFIG });
    const count = await engine.warmInstrumentSpecs();
    assert.equal(count, 2);
    assert.equal(infoCalls, 1);

    const pepe = await engine.resolveInstrumentSpec('1000PEPEUSDT');
    assert.equal(pepe.tickSize, 0.000001);
    assert.equal(pepe.maxLeverage, 50);
    assert.equal(infoCalls, 1, 'resolveInstrumentSpec must hit warmed cache with 0 extra HTTP calls');
  } finally {
    store.close();
  }
});

// ============================================================================
// [P1-CE-03] cancelOrder 110001 Idempotency
// ============================================================================
test('[P1-CE-03] cancelOrder treats 110001 idempotently only after openOnly=0 confirms order is not active', async () => {
  let stillOpenOnExchange = false;
  let cancelCalls = 0;
  let realtimeChecks = 0;

  const client = new BybitV5Client({
    apiKey: 'k',
    apiSecret: 's',
    retryDelayMs: 0,
    transport: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/v5/order/cancel') {
        cancelCalls++;
        if (cancelCalls === 1) {
          throw new Error('ECONNRESET socket hang up');
        }
        return {
          statusCode: 200,
          body: JSON.stringify({ retCode: 110001, retMsg: 'order not exists', result: {} }),
        };
      }
      if (url.pathname === '/v5/order/realtime') {
        realtimeChecks++;
        assert.equal(url.searchParams.get('openOnly'), '0');
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 0,
            retMsg: 'OK',
            result: {
              list: stillOpenOnExchange
                ? [{ orderId: 'o1', orderLinkId: 'v7-d_sig1', symbol: 'BTCUSDT', orderStatus: 'New' }]
                : [],
            },
          }),
        };
      }
      return { statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: {} }) };
    },
  });

  // 1) Socket drop -> retry -> 110001 -> openOnly=0 confirms order gone -> idempotent resolve!
  const res = await client.cancelOrder({ symbol: 'BTCUSDT', orderId: 'o1', orderLinkId: 'v7-d_sig1' });
  assert.equal(res.orderId, 'o1');
  assert.equal(cancelCalls, 2);
  assert.equal(realtimeChecks, 1);

  // 2) If openOnly=0 still shows order active -> MUST rethrow BybitApiError (fail-closed)!
  stillOpenOnExchange = true;
  await assert.rejects(
    () => client.cancelOrder({ symbol: 'BTCUSDT', orderId: 'o1', orderLinkId: 'v7-d_sig1' }),
    (err: unknown) => err instanceof BybitApiError && err.retCode === 110001
  );
});

// ============================================================================
// [P1-CE-04] Fail-Closed checkOneWayPositionMode + Per-Symbol Caching
// ============================================================================
test('[P1-CE-04] checkOneWayPositionMode caches positive checks per symbol and fails closed in watchdog on API error', async () => {
  let posListCalls = 0;
  let failPosList = false;
  let now = 1_764_000_000_000;

  const client = new BybitV5Client({
    apiKey: 'k',
    apiSecret: 's',
    retryDelayMs: 0,
    maxRetries: 0,
    nowFn: () => now,
    transport: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/v5/position/list' && url.searchParams.get('symbol')) {
        posListCalls++;
        if (failPosList) {
          return {
            statusCode: 200,
            body: JSON.stringify({ retCode: 10001, retMsg: 'position mode check error', result: {} }),
          };
        }
        return {
          statusCode: 200,
          body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [{ positionIdx: 0 }] } }),
        };
      }
      if (url.pathname === '/v5/account/info') {
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 0,
            retMsg: 'OK',
            result: { marginMode: 'ISOLATED_MARGIN', unifiedMarginStatus: 6 },
          }),
        };
      }
      if (url.pathname === '/v5/account/wallet-balance') {
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 0,
            retMsg: 'OK',
            result: { list: [{ totalEquity: '700', coin: [{ coin: 'USDT', equity: '700', walletBalance: '700', totalPositionIM: '0' }] }] },
          }),
        };
      }
      return { statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }) };
    },
  });

  // Positive check is cached per symbol for 5 minutes
  const c1 = await client.checkOneWayPositionMode('BTCUSDT');
  const c2 = await client.checkOneWayPositionMode('BTCUSDT');
  assert.equal(c1.oneWayMode, true);
  assert.equal(c2.oneWayMode, true);
  assert.equal(posListCalls, 1);

  // Advance past TTL and inject error -> refreshLiveSnapshot MUST fail-closed (oneWayModeVerified=false)!
  now += 6 * 60_000;
  failPosList = true;
  const store = new SqliteStoreV7(':memory:');
  try {
    const config: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'AUTO_LIVE',
      bybitEnvironment: 'DEMO',
      allowDevLiveTrading: true,
    };
    const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
    const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });
    const snap = await watchdog.refreshLiveSnapshot(true, now);
    assert.ok(snap);
    assert.equal(snap.oneWayModeVerified, false);
    assert.equal(snap.foreignBotDetected, true);
    assert.match(snap.foreignBotDetails ?? '', /fail-closed/i);
  } finally {
    store.close();
  }
});

// ============================================================================
// [P1-GAP-03] Intrabar SAFE-04 25% Equity DD Check in 30s Watchdog
// ============================================================================
test('[P1-GAP-03] ReconcilerWatchdog immediately latches scoped SAFE-04 25%-DD kill-switch intrabar', async () => {
  const store = new SqliteStoreV7(':memory:');
  const twin = new BybitV5DigitalTwin({ initialEquityUsd: 1_000, nowMs: 1_764_000_000_000 });
  const client = new BybitV5Client({
    apiKey: 'twin-key',
    apiSecret: 'twin-secret',
    transport: twin.createTransport(),
    retryDelayMs: 0,
  });
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    bybitEnvironment: 'DEMO',
    allowDevLiveTrading: true,
    maxEquityDdPct: 25.0,
  };
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
  const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });

  try {
    // 1. Reconcile at $1,000 -> seeds peak equity = $1,000, kill-switch clear
    await watchdog.reconcileOnce({ nowMs: twin.nowMs });
    assert.equal(store.getPeakEquityUsd('AUTO_LIVE', 'DEMO'), 1_000);
    assert.equal(store.getKillSwitchState('AUTO_LIVE', 'DEMO').halted, false);

    // 2. Intrabar equity drops to $740 (26% DD >= 25%) -> 30s reconcile MUST latch scoped DEMO kill-switch immediately!
    twin.walletBalanceUsd = 740;
    const rec = await watchdog.reconcileOnce({ nowMs: twin.nowMs + 30_000 });
    assert.ok(rec.warnings.some((w) => /SAFE-04 Intrabar Watchdog.*26\.00%/.test(w)));
    assert.equal(store.getKillSwitchState('AUTO_LIVE', 'DEMO').halted, true);
    // Scoped isolation (INV_09): SHADOW and MAINNET must remain unhalted!
    assert.equal(store.getKillSwitchState('SHADOW').halted, false);
    assert.equal(store.getKillSwitchState('AUTO_LIVE', 'MAINNET').halted, false);
  } finally {
    store.close();
  }
});

// ============================================================================
// [P1-EL-01] Kline-Cache Off-by-One (-720 Calls/Tag) & GUARD-2 BBO Reuse
// ============================================================================
test('[P1-EL-01] 4h kline cache skips redundant fetches on intermediate hours and entry reuses GUARD-2 prefetchedBbo', async () => {
  const store = new SqliteStoreV7(':memory:');
  const base00 = Date.UTC(2026, 5, 1, 0, 0, 0);
  const bars4h = makeBars(150, FOUR_HOUR_MS, base00 - 149 * FOUR_HOUR_MS, 100);
  let kline4hCalls = 0;

  const client = new BybitV5Client({
    retryDelayMs: 0,
    transport: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/v5/market/kline' && url.searchParams.get('interval') === '240') {
        kline4hCalls++;
        const list = [...bars4h]
          .reverse()
          .map((b) => [
            String(b.open_time),
            String(b.open),
            String(b.high),
            String(b.low),
            String(b.close),
            String(b.volume),
          ]);
        return { statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list } }) };
      }
      return { statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }) };
    },
  });

  try {
    const engine = new ExecutionEngineV7({ store, client, getConfig: () => DEFAULT_RUNTIME_CONFIG });

    // Cold fetch at 04:00:05 UTC (latest closed 4h bar is 00:00..04:00)
    const r0 = await engine.fetchConvergedClosedKlines('BTCUSDT', '240', base00 + FOUR_HOUR_MS + 5_000);
    assert.equal(r0.length, 150);
    assert.equal(kline4hCalls, 1);

    // Intermediate hours 05:00:05, 06:00:05, 07:00:05 UTC -> NO new 4h bar has closed -> 0 API calls!
    for (const h of [5, 6, 7]) {
      await engine.fetchConvergedClosedKlines('BTCUSDT', '240', base00 + h * ONE_HOUR_MS + 5_000);
    }
    assert.equal(kline4hCalls, 1, 'Intermediate hours must hit 4h cache with 0 API calls (-720 calls/day)');

    // At 08:00:05 UTC, 04:00..08:00 bar has closed -> triggers delta fetch (+1 call)
    bars4h.push({
      open_time: base00 + FOUR_HOUR_MS,
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 10_000,
    });
    const r8 = await engine.fetchConvergedClosedKlines('BTCUSDT', '240', base00 + 2 * FOUR_HOUR_MS + 5_000);
    assert.equal(kline4hCalls, 2);
    assert.equal(r8[r8.length - 1].open_time, base00 + FOUR_HOUR_MS);

    // BBO reuse check in placeOneShotEntry
    let tickerCalls = 0;
    const bboClient = new BybitV5Client({
      apiKey: 'k',
      apiSecret: 's',
      retryDelayMs: 0,
      transport: async (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/v5/market/tickers') {
          tickerCalls++;
          return {
            statusCode: 200,
            body: JSON.stringify({
              retCode: 0,
              retMsg: 'OK',
              result: { list: [{ symbol: 'BTCUSDT', bid1Price: '90000', ask1Price: '90010', lastPrice: '90005', markPrice: '90005' }] },
            }),
          };
        }
        if (url.pathname === '/v5/account/info') {
          return { statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { marginMode: 'ISOLATED_MARGIN', unifiedMarginStatus: 6 } }) };
        }
        if (url.pathname === '/v5/order/create') {
          const body = JSON.parse(req.body ?? '{}') as Record<string, string>;
          return { statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { orderId: 'o-bbo', orderLinkId: body.orderLinkId } }) };
        }
        return { statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }) };
      },
    });
    const liveCfg: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'AUTO_LIVE',
      bybitEnvironment: 'DEMO',
      allowDevLiveTrading: true,
      entryOrderType: 'POST_ONLY',
    };
    const bboEngine = new ExecutionEngineV7({ store, client: bboClient, getConfig: () => liveCfg });
    const prefetchedBbo: BybitTickerBbo = {
      symbol: 'BTCUSDT',
      bid1Price: 90_000,
      ask1Price: 90_010,
      lastPrice: 90_005,
      markPrice: 90_005,
      fundingRate: 0.0001,
    };
    const placed = await bboEngine.placeOneShotEntry({
      signal: makeSignal({ id: 'BTCUSDT-PREFETCH-BBO' }),
      equityUsd: 10_000,
      nowMs: base00,
      config: liveCfg,
      prefetchedBbo,
      postOnlyVerifyDelayMs: 0,
    });
    assert.equal(placed.placed, true);
    assert.equal(tickerCalls, 0, 'POST_ONLY attempt 0 must reuse prefetchedBbo with 0 extra ticker calls');
  } finally {
    store.close();
  }
});

// ============================================================================
// [P1-EL-04] SQLite Pruning (breadth >30d, signals >90d) & EXPLAIN QUERY PLAN (0 USE TEMP B-TREE)
// ============================================================================
test('[P1-EL-04] SqliteStoreV7 prunes old breadth/signals while keeping latest breadth, and hot queries have zero USE TEMP B-TREE after ANALYZE', () => {
  const store = new SqliteStoreV7(':memory:');
  const nowMs = Date.UTC(2026, 11, 1, 0, 0, 0);
  const dayMs = 24 * ONE_HOUR_MS;

  try {
    // Seed breadth (>30d old and recent)
    for (let d = 40; d >= 0; d -= 5) {
      store.saveBreadthSnapshot({
        timestampMs: nowMs - d * dayMs,
        mode: 'ALL40_40PCT',
        all40BullCount: 22,
        all40TotalCount: 40,
        all40BullShare: 0.55,
        maj10BullCount: 6,
        maj10TotalCount: 10,
        maj10BullShare: 0.6,
        longAlignedAll40: 0.55,
        shortAlignedAll40: 0.45,
        longAlignedMaj10: 0.6,
        shortAlignedMaj10: 0.4,
        passesLongAll40: true,
        passesShortAll40: true,
        passesLongMaj10: true,
        passesShortMaj10: false,
        symbols: [],
      });
    }

    // Seed signals (>90d old and recent)
    for (let d = 120; d >= 0; d -= 20) {
      const ts = nowMs - d * dayMs;
      store.upsertSignal(
        makeSignal({
          id: `SIG-${d}`,
          entryTsMs: ts,
          passesE1Pure: d % 40 === 0,
        }),
        ts
      );
    }

    const pruned = store.pruneHistoricalTables(nowMs, {
      breadthRetentionDays: 30,
      signalsRetentionDays: 90,
    });
    assert.equal(pruned.breadthDeleted, 2, 'Expected 40d and 35d breadth snapshots pruned');
    assert.equal(pruned.signalsDeleted, 2, 'Expected 120d and 100d signals pruned');
    assert.ok(store.getLatestBreadthSnapshot(), 'Latest breadth snapshot must always be preserved');

    // Even if ALL breadth snapshots are >30d old, latest snapshot must be preserved!
    const prunedAllOld = store.pruneOldBreadthSnapshots(nowMs + 100 * dayMs);
    assert.ok(prunedAllOld >= 1);
    assert.ok(store.getLatestBreadthSnapshot(), 'Latest breadth snapshot must survive even when all rows are old');

    // Seed sample orders, positions, phantoms, run ANALYZE, and assert 0 USE TEMP B-TREE on hot queries
    for (let i = 0; i < 25; i++) {
      store.insertOrder({
        id: `ord-${i}`,
        orderLinkId: `v7-d_sig-${i}`,
        bybitOrderId: `by-${i}`,
        signalId: `SIG-${i % 5}`,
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
        bybitEnv: 'DEMO',
        status: i % 2 === 0 ? 'PENDING_LIMIT' : 'FILLED',
        createdAtMs: nowMs - i * 1000,
        updatedAtMs: nowMs - i * 1000,
        filledAtMs: i % 2 === 1 ? nowMs - i * 500 : null,
        fillPrice: i % 2 === 1 ? 90_000 : null,
        cancelReason: null,
      });
      store.insertPosition({
        id: `pos-${i}`,
        orderLinkId: `v7-d_pos-${i}`,
        signalId: `SIG-${i % 5}`,
        sleeve: 'E1_PURE',
        symbol: 'BTCUSDT',
        side: 'LONG',
        qty: 0.01,
        entryPrice: 90_000,
        slPrice: 88_200,
        trailingStopDist: 2520,
        activationPrice: 90_720,
        riskUsd: 18,
        slDistPct: 2.0,
        leverage: 10,
        marginMode: 'ISOLATED_MARGIN',
        mode: 'AUTO_LIVE',
        bybitEnv: 'DEMO',
        status: i % 2 === 0 ? 'OPEN' : 'CLOSED',
        openedAtMs: nowMs - i * 2000,
        closedAtMs: i % 2 === 1 ? nowMs - i * 1000 : null,
        exitPrice: i % 2 === 1 ? 91_000 : null,
        realisedPnlUsd: i % 2 === 1 ? 10 : null,
        feesUsd: 0.5,
        fundingUsd: 0,
        trueR: i % 2 === 1 ? 0.5 : null,
        closeReason: i % 2 === 1 ? 'BYBIT_HARDWARE_EXIT' : null,
        hardwareStopVerified: true,
      });
    }

    store.db.exec('ANALYZE;');

    const hotQueries: Array<{ name: string; sql: string; args: unknown[] }> = [
      {
        name: 'getRecentSignals(PASSED)',
        sql: 'SELECT payload_json FROM signals WHERE passes_e1_pure = 1 ORDER BY entry_ts_ms DESC, created_at_ms DESC LIMIT ?',
        args: [50],
      },
      {
        name: 'getOrderBySignalId',
        sql: 'SELECT * FROM orders WHERE signal_id = ? AND mode = ? AND bybit_env = ? ORDER BY created_at_ms DESC LIMIT 1',
        args: ['SIG-0', 'AUTO_LIVE', 'DEMO'],
      },
      {
        name: 'getPendingOrders',
        sql: "SELECT * FROM orders WHERE status = 'PENDING_LIMIT' AND mode = ? AND bybit_env = ? ORDER BY created_at_ms ASC",
        args: ['AUTO_LIVE', 'DEMO'],
      },
      {
        name: 'getRecentOrders',
        sql: 'SELECT * FROM orders WHERE mode = ? AND bybit_env = ? ORDER BY created_at_ms DESC LIMIT ?',
        args: ['AUTO_LIVE', 'DEMO', 50],
      },
      {
        name: 'getClosedPositions',
        sql: "SELECT * FROM positions WHERE status = 'CLOSED' AND mode = ? AND bybit_env = ? ORDER BY closed_at_ms DESC LIMIT ?",
        args: ['AUTO_LIVE', 'DEMO', 100],
      },
      {
        name: 'getOpenPositions',
        sql: "SELECT * FROM positions WHERE status = 'OPEN' AND mode = ? AND bybit_env = ? ORDER BY opened_at_ms ASC",
        args: ['AUTO_LIVE', 'DEMO'],
      },
    ];

    for (const q of hotQueries) {
      const plan = store.db
        .prepare(`EXPLAIN QUERY PLAN ${q.sql}`)
        .all(...(q.args as never[])) as Array<{ detail: string }>;
      const details = plan.map((r) => r.detail).join(' | ');
      assert.equal(
        /USE TEMP B-TREE/i.test(details),
        false,
        `Query ${q.name} used TEMP B-TREE after ANALYZE: ${details}`
      );
    }
  } finally {
    store.close();
  }
});

// ============================================================================
// [P1-GAP-02] /api/market/klines/:symbol Allowlist, 8s Cache + Coalescing, 60 req/min Rate Limit
// ============================================================================
test('[P1-GAP-02] /api/market/klines/:symbol enforces universe allowlist, 8s cache + in-flight coalescing, and 60 req/min rate limit', async () => {
  let upstreamCalls = 0;
  const client = new BybitV5Client({
    retryDelayMs: 0,
    transport: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/v5/market/kline') {
        upstreamCalls++;
        await new Promise((r) => setTimeout(r, 20));
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 0,
            retMsg: 'OK',
            result: {
              list: [['1764000000000', '90000', '90500', '89800', '90200', '1234']],
            },
          }),
        };
      }
      return { statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }) };
    },
  });

  const srv = await createApexV7Server({
    dbPath: ':memory:',
    client,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
  });
  const httpSrv = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}`;

  try {
    // 1. Non-universe symbol rejected with 400 (uses 1 of 60 rate-limit slots)
    const nonUni = await fetch(`${baseUrl}/api/market/klines/SHIBUSDT?interval=60&limit=50`);
    assert.equal(nonUni.status, 400);

    // 2. 5 concurrent requests for same universe symbol coalesce into 1 upstream Bybit call!
    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${baseUrl}/api/market/klines/BTCUSDT?interval=60&limit=50`)
      )
    );
    for (const r of concurrent) {
      assert.equal(r.status, 200);
    }
    assert.equal(upstreamCalls, 1, 'Concurrent identical requests must coalesce into 1 upstream call');

    // 3. Subsequent cached calls within 8s still hit cache (0 extra upstream calls) until 60 req/min cap triggers 429!
    // Already used 1 + 5 = 6 requests; send 54 more (total 60) -> all 200; 61st -> 429!
    for (let i = 0; i < 54; i++) {
      const r = await fetch(`${baseUrl}/api/market/klines/BTCUSDT?interval=60&limit=50`);
      assert.equal(r.status, 200);
    }
    assert.equal(upstreamCalls, 1, 'Cached requests within 8s must make 0 additional upstream calls');

    const throttled = await fetch(`${baseUrl}/api/market/klines/BTCUSDT?interval=60&limit=50`);
    assert.equal(throttled.status, 429);
    assert.ok(Number(throttled.headers.get('retry-after')) >= 1);
  } finally {
    await srv.shutdown();
  }
});

// ============================================================================
// [P1-GAP-06] verify-preflight.ts Read-Only WAL Safety, Config Overrides & $700 Sizing Check
// ============================================================================
test('[P1-GAP-06] openPreflightDbReadOnly reads WAL DB strictly read-only, merges overrides, and evaluates $700 40-coin sizing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-preflight-test-'));
  const dbPath = path.join(tmpDir, 'apex_v7.sqlite');
  const writer = new SqliteStoreV7(dbPath);
  try {
    writer.saveRuntimeConfigOverrides({
      executionMode: 'AUTO_LIVE',
      riskPct: 0.75,
      s4bRiskPct: 0.75,
      cppiMode: 'STD',
    });

    const ro = openPreflightDbReadOnly(dbPath);
    try {
      assert.equal(ro.store.readOnly, true);
      const overrides = ro.store.getRuntimeConfigOverrides();
      const merged = mergeRuntimeConfigOverrides(DEFAULT_RUNTIME_CONFIG, overrides);
      assert.equal(merged.executionMode, 'AUTO_LIVE');
      assert.equal(merged.cppiMode, 'STD');
      assert.equal(merged.riskPct, 0.75);
      // Confirm read-only handle refuses writes
      assert.throws(() => ro.store.setKv('should_fail', 1));
    } finally {
      ro.cleanup();
    }

    // $700 sizing feasibility across all 40 coins
    const specs = new Map<string, BybitInstrumentSpec>(
      APEX_V7_UNIVERSE.map((sym) => [sym, BYBIT_INSTRUMENT_MIN_SPECS[sym]])
    );
    const tickers = new Map<string, BybitTickerBbo>(
      APEX_V7_UNIVERSE.map((sym) => {
        const px =
          sym === 'BTCUSDT'
            ? 85_000
            : sym === 'ETHUSDT'
              ? 3_000
              : sym === 'SUIUSDT'
                ? 3
                : sym === '1000PEPEUSDT'
                  ? 0.01
                  : 20;
        return [sym, { symbol: sym, bid1Price: px, ask1Price: px, lastPrice: px, markPrice: px }];
      })
    );
    const feas = evaluateSizingFeasibility({
      equityUsd: 700,
      riskPct: 0.75,
      maxRiskPct: 2.0,
      slDistPct: 3.0,
      specsBySymbol: specs,
      tickersBySymbol: tickers,
    });
    assert.equal(feas.checkedCount, 40);
    assert.equal(feas.passCount, 40);
    assert.equal(feas.blocked.length, 0);
  } finally {
    writer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// [P1-EL-02] 1-GB-VPS Packaging, .dockerignore/.gitignore, docker-compose & deploy.sh Guards
// ============================================================================
test('[P1-EL-02] Production dependencies exclude pure frontend libs, backups are ignored, and deploy/compose guards are set', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  for (const feDep of ['react', 'react-dom', 'lucide-react', 'lightweight-charts']) {
    assert.equal(pkg.dependencies[feDep], undefined, `${feDep} must not be in runtime dependencies`);
    assert.ok(pkg.devDependencies[feDep], `${feDep} must remain in devDependencies for vite build`);
  }

  const dockerignore = fs.readFileSync(path.join(root, '.dockerignore'), 'utf8');
  const gitignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
  assert.match(dockerignore, /data\/backups\//);
  assert.match(gitignore, /data\/backups\//);

  const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /stop_grace_period:\s*30s/);

  const deploySh = fs.readFileSync(path.join(root, 'scripts', 'deploy.sh'), 'utf8');
  assert.match(deploySh, /apex-v7:prev/);
  assert.equal(/BACKUP_DIR="\$\{APP_DIR\}\/data\/backups"/.test(deploySh), false);
});
