import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApexV7Server } from '../server.ts';
import {
  DEFAULT_RUNTIME_CONFIG,
  loadRuntimeConfigFromEnv,
} from '../src/server/config/runtimeConfig.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import {
  BybitV5Client,
  type BybitTransport,
} from '../src/server/execution/bybitV5Client.ts';
import { ExecutionEngineV7 } from '../src/server/execution/executionEngineV7.ts';
import { ReconcilerWatchdog } from '../src/server/execution/reconcilerWatchdog.ts';
import {
  computeOneShotSizing,
  evaluateSafe04,
} from '../src/server/execution/safetyKernel.ts';
import { buildCausal4hBarsFrom1h } from '../src/server/quant/barSynthesis.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import type {
  ApiStateResponse,
  BybitInstrumentSpec,
  OhlcvBar,
  PureSignalV7,
  RuntimeConfig,
} from '../src/shared/types.ts';
import { APEX_V7_UNIVERSE } from '../src/shared/universe.ts';

interface WalletMockState {
  totalEquity?: string;
  totalWalletBalance?: string;
  totalAvailableBalance?: string;
  usdtEquity?: string;
  usdtWalletBalance?: string;
  usdtAvailableToWithdraw?: string;
  usdtTotalPositionIM?: string;
  usdtTotalOrderIM?: string;
  usdtLocked?: string;
  usdtBonus?: string;
}

function buildTrendSeries1h(params: {
  count: number;
  startTsMs: number;
  basePrice: number;
  hourlyReturn: number;
  wickFrac?: number;
}): OhlcvBar[] {
  const bars: OhlcvBar[] = [];
  const wick = params.wickFrac ?? 0.003;
  let price = params.basePrice;
  for (let i = 0; i < params.count; i++) {
    const open = price;
    const close = Number((open * (1 + params.hourlyReturn)).toFixed(6));
    const high = Number((Math.max(open, close) * (1 + wick)).toFixed(6));
    const low = Number((Math.min(open, close) * (1 - wick)).toFixed(6));
    bars.push({
      open_time: params.startTsMs + i * ONE_HOUR_MS,
      open,
      high,
      low,
      close,
      volume: 100_000,
    });
    price = close;
  }
  return bars;
}

function buildS4bScanFixture(): {
  scanNowMs: number;
  bars1hBySymbol: Map<string, OhlcvBar[]>;
  bars4hBySymbol: Map<string, OhlcvBar[]>;
} {
  const startTsMs = Date.UTC(2026, 7, 1, 0, 0, 0);
  const targetEntryTsMs = Date.UTC(2026, 7, 25, 0, 0, 0); // > 480h for EMA480 breadth, 00:00 UTC
  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const bars4hBySymbol = new Map<string, OhlcvBar[]>();

  // Bottom symbols are clear downtrends; top 10 mild uptrend -> bear breadth <= 0.55 so S4B SHORT triggers cleanly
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

  return {
    scanNowMs: targetEntryTsMs + 10_000,
    bars1hBySymbol,
    bars4hBySymbol,
  };
}

function createUtaMockTransport(
  getWalletState: () => WalletMockState,
  options?: {
    onCreateOrder?: (body: Record<string, unknown>) => void;
    bid1?: number;
    ask1?: number;
  }
): BybitTransport {
  return async (req) => {
    const url = new URL(req.url);

    if (url.pathname === '/v5/account/wallet-balance') {
      const w = getWalletState();
      const accountObj: Record<string, unknown> = {
        totalWalletBalance: w.totalWalletBalance ?? w.totalEquity ?? '1000.00',
        totalAvailableBalance: w.totalAvailableBalance ?? '950.00',
        coin: [
          {
            coin: 'USDT',
            equity: w.usdtEquity ?? '1000.00',
            walletBalance: w.usdtWalletBalance ?? w.usdtEquity ?? '1000.00',
            availableToWithdraw: w.usdtAvailableToWithdraw ?? '',
            totalPositionIM: w.usdtTotalPositionIM ?? '0',
            totalOrderIM: w.usdtTotalOrderIM ?? '0',
            locked: w.usdtLocked ?? '0',
            bonus: w.usdtBonus ?? '0',
          },
        ],
      };
      if (w.totalEquity !== undefined) {
        accountObj.totalEquity = w.totalEquity;
      }
      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: { list: [accountObj] },
        }),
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

    if (url.pathname === '/v5/position/list') {
      if (url.searchParams.get('symbol')) {
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 0,
            retMsg: 'OK',
            result: { list: [{ positionIdx: 0, size: '0' }] },
          }),
        };
      }
      return {
        statusCode: 200,
        body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }),
      };
    }

    if (url.pathname === '/v5/order/realtime') {
      return {
        statusCode: 200,
        body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }),
      };
    }

    if (url.pathname === '/v5/market/tickers') {
      const sym = url.searchParams.get('symbol');
      const bid1 = options?.bid1 ?? 100.0;
      const ask1 = options?.ask1 ?? 100.05;
      const syms = sym ? [sym] : APEX_V7_UNIVERSE;
      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: syms.map((s) => ({
              symbol: s,
              bid1Price: String(bid1),
              ask1Price: String(ask1),
              lastPrice: String(bid1),
              markPrice: String(bid1),
              fundingRate: '0.0001',
              fundingIntervalHour: '8',
              turnover24h: '500000000',
            })),
          },
        }),
      };
    }

    if (url.pathname === '/v5/position/switch-isolated') {
      return {
        statusCode: 200,
        body: JSON.stringify({ retCode: 110026, retMsg: 'already isolated', result: {} }),
      };
    }

    if (url.pathname === '/v5/position/set-leverage') {
      return {
        statusCode: 200,
        body: JSON.stringify({ retCode: 110043, retMsg: 'leverage not modified', result: {} }),
      };
    }

    if (url.pathname === '/v5/order/create') {
      const parsedBody = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
      options?.onCreateOrder?.(parsedBody);
      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: {
            orderId: 'mock-ord-1',
            orderLinkId: String(parsedBody.orderLinkId ?? 'v7-mock'),
          },
        }),
      };
    }

    return {
      statusCode: 200,
      body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }),
    };
  };
}

function makeSignal(overrides: Partial<PureSignalV7> = {}): PureSignalV7 {
  return {
    id: overrides.id ?? 'SOLUSDT-LONG-1764000000000',
    sleeve: overrides.sleeve ?? 'E1_PURE',
    symbol: overrides.symbol ?? 'SOLUSDT',
    action: overrides.action ?? 'LONG',
    setupName: overrides.setupName ?? 'H-BULL',
    entryTsMs: overrides.entryTsMs ?? 1_764_000_000_000,
    signalBarIndex: overrides.signalBarIndex ?? 100,
    pivotBarIndex: overrides.pivotBarIndex ?? 98,
    entryPrice: overrides.entryPrice ?? 100,
    swing16SlPrice: overrides.swing16SlPrice ?? 98,
    slDistPct: overrides.slDistPct ?? 2.0,
    rawSlPrice: overrides.rawSlPrice ?? 98,
    atr14: overrides.atr14 ?? 1.5,
    wt1: overrides.wt1 ?? 30,
    wt2: overrides.wt2 ?? 26,
    htfTrend: overrides.htfTrend ?? 'BULL',
    htfAdx: overrides.htfAdx ?? 25,
    adx14: overrides.adx14 ?? 24,
    divBars: overrides.divBars ?? 12,
    londonBlocked: overrides.londonBlocked ?? false,
    volume30dUsd: overrides.volume30dUsd ?? 500_000_000,
    passesE1Pure: overrides.passesE1Pure ?? true,
    rejectReasons: overrides.rejectReasons ?? [],
    ...overrides,
  };
}

const SOL_SPEC: BybitInstrumentSpec = {
  symbol: 'SOLUSDT',
  minQty: 0.1,
  qtyStep: 0.1,
  tickSize: 0.01,
  minNotionalUsd: 5,
  maxLeverage: 20,
};

// ============================================================================
// Case 1: USE_UTA_TOTAL_EQUITY=false (Default) — 100% legacy coin[USDT].equity
// ============================================================================
test('[P1-LF-03 Case 1] USE_UTA_TOTAL_EQUITY defaults to false, parses fail-closed, and preserves legacy coin[USDT].equity behavior', async () => {
  const defaultCfg = loadRuntimeConfigFromEnv({});
  assert.equal(defaultCfg.useUtaTotalEquity, false);
  assert.equal(DEFAULT_RUNTIME_CONFIG.useUtaTotalEquity, false);

  const optInCfg = loadRuntimeConfigFromEnv({ USE_UTA_TOTAL_EQUITY: 'true' });
  assert.equal(optInCfg.useUtaTotalEquity, true);

  assert.throws(
    () => loadRuntimeConfigFromEnv({ USE_UTA_TOTAL_EQUITY: 'invalid_bool' }),
    /Invalid boolean env value/
  );

  const walletState: WalletMockState = {
    totalEquity: '1000.00',
    totalWalletBalance: '1000.00',
    totalAvailableBalance: '950.00',
    usdtEquity: '700.00',
    usdtWalletBalance: '700.00',
    usdtAvailableToWithdraw: '',
    usdtTotalPositionIM: '50.00',
    usdtTotalOrderIM: '0.00',
  };
  const client = new BybitV5Client({
    apiKey: 'k',
    apiSecret: 's',
    retryDelayMs: 0,
    useUtaTotalEquity: false,
    transport: createUtaMockTransport(() => walletState),
  });

  const wb = await client.getWalletBalance('USDT');
  assert.equal(wb.equitySource, 'USDT_COIN_EQUITY');
  assert.equal(wb.totalEquityUsd, 700);
  assert.equal(wb.walletBalanceUsd, 700);
  assert.equal(wb.availableBalanceUsd, 650);
  assert.equal(wb.marginSchemaVerified, true);
});

// ============================================================================
// Case 2: USE_UTA_TOTAL_EQUITY=true + simulated 30% Spot buy (USDT -30%, XAUT +30%)
//         - NO SAFE-04/kill-switch trigger
//         - Constant 0.50% Perp sizing
//         - Reduced USDT-only freeUsdt enforcement (Spot NEVER treated as Perp margin)
// ============================================================================
test('[P1-LF-03 Case 2] USE_UTA_TOTAL_EQUITY=true keeps 0.50% sizing and HWM constant on 30% Spot buy while enforcing USDT-only free margin', async () => {
  const store = new SqliteStoreV7(':memory:');
  let walletState: WalletMockState = {
    totalEquity: '1000.00',
    totalWalletBalance: '1000.00',
    totalAvailableBalance: '1000.00',
    usdtEquity: '1000.00',
    usdtWalletBalance: '1000.00',
    usdtAvailableToWithdraw: '',
    usdtTotalPositionIM: '0.00',
    usdtTotalOrderIM: '0.00',
  };

  const placedOrders: Array<Record<string, unknown>> = [];
  const client = new BybitV5Client({
    apiKey: 'k',
    apiSecret: 's',
    retryDelayMs: 0,
    useUtaTotalEquity: true,
    transport: createUtaMockTransport(() => walletState, {
      onCreateOrder: (body) => placedOrders.push(body),
    }),
  });

  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    bybitEnvironment: 'DEMO',
    allowDevLiveTrading: true,
    useUtaTotalEquity: true,
    riskPct: 0.5,
    maxEquityDdPct: 25.0,
  };
  const engine = new ExecutionEngineV7({ store, client, getConfig: () => config });
  const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });

  try {
    // Step A: Baseline before K13-F Spot purchase ($1,000 USDT, 0% Spot)
    const wbBefore = await client.getWalletBalance('USDT', { useUtaTotalEquity: true });
    assert.equal(wbBefore.equitySource, 'UTA_TOTAL_EQUITY');
    assert.equal(wbBefore.totalEquityUsd, 1000);
    assert.equal(wbBefore.availableBalanceUsd, 1000);

    const sizingBefore = computeOneShotSizing({
      equityUsd: wbBefore.totalEquityUsd,
      availableBalanceUsd: wbBefore.availableBalanceUsd,
      riskPct: 0.5,
      entryPrice: 100,
      slPrice: 98,
      instrument: SOL_SPEC,
    });
    assert.equal(sizingBefore.ok, true);
    assert.equal(sizingBefore.riskUsd, 5); // 0.50% of $1,000

    await watchdog.reconcileOnce({ nowMs: 1_764_000_000_000 });
    assert.equal(store.getPeakEquityUsd('AUTO_LIVE', 'DEMO'), 1000);
    assert.equal(store.getKillSwitchState('AUTO_LIVE', 'DEMO').halted, false);

    // Step B: Simulate K13-F 30% XAUT Spot purchase ($300 USDT -> $300 XAUT Spot, +$50 Perp IM)
    // Note: totalAvailableBalance = $950 includes Spot collateral, which MUST BE IGNORED for Perp free margin!
    walletState = {
      totalEquity: '1000.00',
      totalWalletBalance: '1000.00',
      totalAvailableBalance: '950.00', // includes $300 XAUT collateral!
      usdtEquity: '700.00',
      usdtWalletBalance: '700.00',
      usdtAvailableToWithdraw: '', // Bybit UTA 2025+ empty deprecated field -> wallet - IM
      usdtTotalPositionIM: '50.00',
      usdtTotalOrderIM: '0.00',
    };

    const wbAfterSpot = await client.getWalletBalance('USDT', { useUtaTotalEquity: true });
    assert.equal(wbAfterSpot.equitySource, 'UTA_TOTAL_EQUITY');
    assert.equal(wbAfterSpot.totalEquityUsd, 1000); // Portfolio equity unchanged!
    assert.equal(wbAfterSpot.walletBalanceUsd, 700); // USDT-only wallet balance!
    assert.equal(wbAfterSpot.availableBalanceUsd, 650); // Strictly USDT-only ($700 - $50), NEVER $950!
    assert.equal(wbAfterSpot.marginSchemaVerified, true);

    // Also verify missing coin margin fields NEVER fall back to account.totalAvailableBalance ($950)
    const wbMissingMarginFields = await new BybitV5Client({
      apiKey: 'k',
      apiSecret: 's',
      retryDelayMs: 0,
      useUtaTotalEquity: true,
      transport: createUtaMockTransport(() => ({
        totalEquity: '1000.00',
        totalAvailableBalance: '950.00',
        usdtEquity: '700.00',
        usdtWalletBalance: '700.00',
        usdtAvailableToWithdraw: '',
        usdtTotalPositionIM: '',
        usdtTotalOrderIM: '',
      })),
    }).getWalletBalance('USDT', { useUtaTotalEquity: true });
    assert.equal(wbMissingMarginFields.availableBalanceUsd, 700); // Strictly USDT wallet, NEVER $950
    assert.equal(wbMissingMarginFields.marginSchemaVerified, false);

    // Watchdog 30s tick after 30% Spot purchase: NO kill-switch, HWM stays $1,000, snapshot tracks USDT-only free margin
    const rec = await watchdog.reconcileOnce({ nowMs: 1_764_000_030_000 });
    assert.equal(store.getKillSwitchState('AUTO_LIVE', 'DEMO').halted, false);
    assert.equal(store.getPeakEquityUsd('AUTO_LIVE', 'DEMO'), 1000);
    assert.equal(rec.warnings.length, 0);
    const snap = watchdog.getCachedLiveSnapshot(60_000, 1_764_000_030_000);
    assert.ok(snap);
    assert.equal(snap.totalEquityUsd, 1000);
    assert.equal(snap.availableBalanceUsd, 650);
    assert.equal(snap.equitySource, 'UTA_TOTAL_EQUITY');

    // Constant 0.50% Perp sizing after 30% Spot purchase (same qty & riskUsd = $5.00)
    const sizingAfterSpot = computeOneShotSizing({
      equityUsd: wbAfterSpot.totalEquityUsd,
      availableBalanceUsd: wbAfterSpot.availableBalanceUsd,
      riskPct: 0.5,
      entryPrice: 100,
      slPrice: 98,
      instrument: SOL_SPEC,
    });
    assert.equal(sizingAfterSpot.ok, true);
    assert.equal(sizingAfterSpot.riskUsd, sizingBefore.riskUsd);
    assert.equal(sizingAfterSpot.qty, sizingBefore.qty);

    // Reduced free USDT margin enforcement: when only $10 free USDT remains (even though totalEquity is $1,000
    // with $300 XAUT Spot + $690 locked IM), Perp sizing MUST reject because requiredMargin > $10 USDT!
    const lowFreeUsdtSizing = computeOneShotSizing({
      equityUsd: 1000,
      availableBalanceUsd: 10, // strictly USDT-only free margin
      riskPct: 0.5,
      entryPrice: 100,
      slPrice: 98,
      instrument: { ...SOL_SPEC, maxLeverage: 5 }, // required margin for $250 notional at 5x is ~$50.38 > $10!
    });
    assert.equal(lowFreeUsdtSizing.ok, false);
    assert.match(lowFreeUsdtSizing.reason ?? '', /Insufficient free margin/i);

    const lowMarginRes = await engine.placeOneShotEntry({
      signal: makeSignal({ id: 'SOLUSDT-LOW-USDT-MARGIN' }),
      equityUsd: 1000,
      availableBalanceUsd: 0.5, // insufficient free USDT margin, even though totalEquity=$1,000
      nowMs: 1_764_000_060_000,
      config,
      entryOrderType: 'IOC_LIMIT',
      instrumentOverrides: new Map([['SOLUSDT', SOL_SPEC]]),
    });
    assert.equal(lowMarginRes.placed, false);
    assert.equal(placedOrders.length, 0);
  } finally {
    store.close();
  }
});

// ============================================================================
// SAFE-04 (-4.0R / 24h) Isolation on a -7% Spot Crash Day
// ============================================================================
test('[P1-LF-03 SAFE-04] -7% Spot day does NOT trigger -4.0R / 24h Perp circuit breaker', () => {
  const nowMs = 1_764_000_000_000;
  // Portfolio: $1,000 start (70% USDT = $700, 30% Spot = $300).
  // Spot drops -7% -> Spot value = $279, total UTA equity = $979 (-2.1% portfolio equity).
  const equityAfterSpotCrash = 979;
  const baseUnitRiskUsd = equityAfterSpotCrash * 0.005; // $4.895

  // 1) Zero Perp closed losses -> rolling24hR stays 0.0000R (Spot unrealized/realized PnL excluded from numerator)
  const zeroPerpRes = evaluateSafe04({
    closedTrades24h: [],
    nowMs,
    peakEquityUsd: 1000,
    currentEquityUsd: equityAfterSpotCrash,
    baseUnitRiskUsd,
    rolling24hLossCapR: -4.0,
    maxEquityDdPct: 25.0,
  });
  assert.equal(zeroPerpRes.rolling24hR, 0);
  assert.equal(zeroPerpRes.safeModeHalted, false);
  assert.equal(zeroPerpRes.drawdownPct, 2.1);

  // 2) Moderate real Perp loss (-3.0R = -$15 on $1,000 base):
  //    Under USE_UTA_TOTAL_EQUITY ($979 -> 1R=$4.895): -15 / 4.895 = -3.0644R > -4.0R (no false trigger!)
  const withPerpLossUta = evaluateSafe04({
    closedTrades24h: [{ trueR: -3.0, closedAtMs: nowMs - 3600_000, realisedPnlUsd: -15 }],
    nowMs,
    peakEquityUsd: 1000,
    currentEquityUsd: equityAfterSpotCrash,
    baseUnitRiskUsd,
    rolling24hLossCapR: -4.0,
    maxEquityDdPct: 25.0,
  });
  assert.equal(withPerpLossUta.safeModeHalted, false);
  assert.ok(withPerpLossUta.rolling24hR > -3.1 && withPerpLossUta.rolling24hR < -3.0);

  // Contrast: under legacy coin[USDT].equity ($700 -> 1R=$3.50), the exact same -$15 Perp loss
  // would falsely divide by shrunk USDT-only 1R and trip -4.2857R <= -4.0R!
  const withPerpLossLegacyUsdt = evaluateSafe04({
    closedTrades24h: [{ trueR: -3.0, closedAtMs: nowMs - 3600_000, realisedPnlUsd: -15 }],
    nowMs,
    peakEquityUsd: 1000,
    currentEquityUsd: 700,
    baseUnitRiskUsd: 700 * 0.005,
    rolling24hLossCapR: -4.0,
    maxEquityDdPct: 25.0,
  });
  assert.equal(withPerpLossLegacyUsdt.safeModeHalted, true);
});

// ============================================================================
// Case 3: USE_UTA_TOTAL_EQUITY=true + genuine -25.1% loss in totalEquity -> Kill-Switch
// ============================================================================
test('[P1-LF-03 Case 3] USE_UTA_TOTAL_EQUITY=true reliably triggers 25% kill-switch on genuine -25.1% totalEquity drawdown', async () => {
  // 3a) ReconcilerWatchdog (30s intrabar kill-switch)
  const storeWatchdog = new SqliteStoreV7(':memory:');
  let walletState: WalletMockState = {
    totalEquity: '1000.00',
    usdtEquity: '700.00',
    usdtWalletBalance: '700.00',
    usdtTotalPositionIM: '0.00',
  };
  const client = new BybitV5Client({
    apiKey: 'k',
    apiSecret: 's',
    retryDelayMs: 0,
    useUtaTotalEquity: true,
    transport: createUtaMockTransport(() => walletState),
  });
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    bybitEnvironment: 'DEMO',
    allowDevLiveTrading: true,
    useUtaTotalEquity: true,
    maxEquityDdPct: 25.0,
    e1MaxPitRank: 0,
    pitUniverseRotationEnabled: false,
    s4bEnabled: true,
    s4bAllowLong: false,
  };

  try {
    const engine = new ExecutionEngineV7({ store: storeWatchdog, client, getConfig: () => config });
    const watchdog = new ReconcilerWatchdog({ store: storeWatchdog, client, engine, getConfig: () => config });

    await watchdog.reconcileOnce({ nowMs: 1_764_000_000_000 });
    assert.equal(storeWatchdog.getPeakEquityUsd('AUTO_LIVE', 'DEMO'), 1000);
    assert.equal(storeWatchdog.getKillSwitchState('AUTO_LIVE', 'DEMO').halted, false);

    // Genuine -25.1% portfolio loss ($1,000 -> $749)
    walletState = {
      totalEquity: '749.00',
      usdtEquity: '520.00',
      usdtWalletBalance: '520.00',
      usdtTotalPositionIM: '0.00',
    };
    const rec = await watchdog.reconcileOnce({ nowMs: 1_764_000_030_000 });
    assert.equal(storeWatchdog.getKillSwitchState('AUTO_LIVE', 'DEMO').halted, true);
    assert.ok(
      rec.warnings.some((w) => /SAFE-04 Intrabar Watchdog.*25\.10%.*equitySource=UTA_TOTAL_EQUITY/.test(w)),
      `Expected watchdog kill-switch warning with 25.10% and equitySource=UTA_TOTAL_EQUITY, got: ${JSON.stringify(rec.warnings)}`
    );
  } finally {
    storeWatchdog.close();
  }

  // 3b) ExecutionEngineV7 hourly scan SAFE-04 kill-switch path (with genuine S4B candidates)
  const storeEngine = new SqliteStoreV7(':memory:');
  try {
    const fixture = buildS4bScanFixture();
    storeEngine.setPeakEquityUsd(1000, 'AUTO_LIVE', 'DEMO');
    const engine = new ExecutionEngineV7({ store: storeEngine, client, getConfig: () => config });
    const scanRes = await engine.runHourlyScanCycle({
      nowMs: fixture.scanNowMs,
      bars1hBySymbol: fixture.bars1hBySymbol,
      bars4hBySymbol: fixture.bars4hBySymbol,
      executeEntries: true,
    });
    assert.ok(scanRes.rankedCandidates.length > 0, 'Fixture must produce at least 1 ranked candidate');
    assert.equal(scanRes.ordersPlaced.length, 0);
    assert.equal(storeEngine.getKillSwitchState('AUTO_LIVE', 'DEMO').halted, true);
    assert.ok(
      scanRes.warnings.some((w) => /SAFE-04: Equity drawdown 25\.10%/.test(w)),
      `Expected SAFE-04 25.10% warning, got: ${JSON.stringify(scanRes.warnings)}`
    );
  } finally {
    storeEngine.close();
  }
});

// ============================================================================
// Case 4: USE_UTA_TOTAL_EQUITY=true + missing / empty / "0" / "-50" / "NaN" totalEquity -> Fail-Closed
// ============================================================================
test('[P1-LF-03 Case 4] USE_UTA_TOTAL_EQUITY=true fails closed on missing/empty/zero/NaN totalEquity without silent fallback or HWM corruption', async () => {
  const malformedValues: Array<string | undefined> = [undefined, '', '   ', '0', '-50', 'NaN'];

  for (const rawVal of malformedValues) {
    const client = new BybitV5Client({
      apiKey: 'k',
      apiSecret: 's',
      retryDelayMs: 0,
      useUtaTotalEquity: true,
      transport: createUtaMockTransport(() => ({
        totalEquity: rawVal,
        usdtEquity: '700.00', // MUST NOT silently fall back to this!
        usdtWalletBalance: '700.00',
        usdtTotalPositionIM: '0.00',
      })),
    });

    await assert.rejects(
      () => client.getWalletBalance('USDT', { useUtaTotalEquity: true }),
      /USE_UTA_TOTAL_EQUITY fail-closed/
    );
  }

  // Verify Watchdog AND ExecutionEngine both fail closed and preserve HWM = $1,000 without false kill-switch
  const store = new SqliteStoreV7(':memory:');
  const badClient = new BybitV5Client({
    apiKey: 'k',
    apiSecret: 's',
    retryDelayMs: 0,
    useUtaTotalEquity: true,
    transport: createUtaMockTransport(() => ({
      totalEquity: '', // missing/empty totalEquity
      usdtEquity: '700.00',
      usdtWalletBalance: '700.00',
      usdtTotalPositionIM: '0.00',
    })),
  });
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    bybitEnvironment: 'DEMO',
    allowDevLiveTrading: true,
    useUtaTotalEquity: true,
    e1MaxPitRank: 0,
    pitUniverseRotationEnabled: false,
    s4bEnabled: true,
    s4bAllowLong: false,
  };

  try {
    store.setPeakEquityUsd(1000, 'AUTO_LIVE', 'DEMO');
    const engine = new ExecutionEngineV7({ store, client: badClient, getConfig: () => config });
    const watchdog = new ReconcilerWatchdog({ store, client: badClient, engine, getConfig: () => config });

    // Watchdog skips wallet equity update fail-closed, preserves HWM=$1,000, does NOT trip kill-switch
    const rec = await watchdog.reconcileOnce({ nowMs: 1_764_000_030_000 });
    assert.ok(rec.warnings.some((w) => /fail-closed.*HWM preserved/i.test(w)));
    assert.equal(store.getPeakEquityUsd('AUTO_LIVE', 'DEMO'), 1000);
    assert.equal(store.getKillSwitchState('AUTO_LIVE', 'DEMO').halted, false);
    const snap = watchdog.getCachedLiveSnapshot(60_000, 1_764_000_030_000);
    assert.ok(snap);
    assert.equal(snap.availableBalanceUsd, 0);
    assert.equal(snap.walletMarginSchemaVerified, false);

    // ExecutionEngine aborts hourly scan fail-closed, places 0 orders, preserves HWM=$1,000
    const fixture = buildS4bScanFixture();
    const scanRes = await engine.runHourlyScanCycle({
      nowMs: fixture.scanNowMs,
      bars1hBySymbol: fixture.bars1hBySymbol,
      bars4hBySymbol: fixture.bars4hBySymbol,
      executeEntries: true,
    });
    assert.ok(scanRes.rankedCandidates.length > 0, 'Fixture must reach AUTO_LIVE pre-check');
    assert.equal(scanRes.ordersPlaced.length, 0);
    assert.ok(
      scanRes.warnings.some((w) => /USE_UTA_TOTAL_EQUITY fail-closed/.test(w)),
      `Expected fail-closed warning, got: ${JSON.stringify(scanRes.warnings)}`
    );
    assert.equal(store.getPeakEquityUsd('AUTO_LIVE', 'DEMO'), 1000);
    assert.equal(store.getKillSwitchState('AUTO_LIVE', 'DEMO').halted, false);
  } finally {
    store.close();
  }
});

// ============================================================================
// Telemetry check: /api/state exposes equitySource & UTA totalEquity clearly
// ============================================================================
test('[P1-LF-03 Telemetry] /api/state reports safety.equitySource and diagnostics.equitySource accurately', async () => {
  const client = new BybitV5Client({
    apiKey: 'k',
    apiSecret: 's',
    retryDelayMs: 0,
    useUtaTotalEquity: true,
    transport: createUtaMockTransport(() => ({
      totalEquity: '1000.00',
      totalAvailableBalance: '950.00',
      usdtEquity: '700.00',
      usdtWalletBalance: '700.00',
      usdtAvailableToWithdraw: '',
      usdtTotalPositionIM: '50.00',
    })),
  });

  const server = await createApexV7Server({
    dbPath: ':memory:',
    client,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    env: {
      EXECUTION_MODE: 'AUTO_LIVE',
      BYBIT_ENV: 'DEMO',
      ALLOW_DEV_LIVE_TRADING: 'true',
      USE_UTA_TOTAL_EQUITY: 'true',
    },
  });

  const httpServer = await server.start(0);
  try {
    const addr = httpServer.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/state`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as ApiStateResponse;
    assert.equal(body.ok, true);
    assert.equal(body.config.useUtaTotalEquity, true);
    assert.equal(body.safety.equitySource, 'UTA_TOTAL_EQUITY');
    assert.equal(body.diagnostics?.equitySource, 'UTA_TOTAL_EQUITY');
    assert.equal(body.safety.currentEquityUsd, 1000); // UTA totalEquity, NOT $700 USDT-only
  } finally {
    await server.shutdown();
  }
});
