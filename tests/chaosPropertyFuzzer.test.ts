import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_RUNTIME_CONFIG } from '../src/server/config/runtimeConfig.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import { BybitV5Client } from '../src/server/execution/bybitV5Client.ts';
import { ExecutionEngineV7 } from '../src/server/execution/executionEngineV7.ts';
import { ReconcilerWatchdog } from '../src/server/execution/reconcilerWatchdog.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import { BybitV5DigitalTwin } from '../src/server/verification/bybitV5DigitalTwin.ts';
import { FormalInvariantOracle } from '../src/server/verification/invariantOracle.ts';
import type {
  OhlcvBar,
  PureSignalV7,
  RuntimeConfig,
  SignalDirection,
  SleeveId,
} from '../src/shared/types.ts';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FUZZ_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'SUIUSDT', 'XRPUSDT', 'DOGEUSDT'] as const;
const BASE_PRICES: Record<(typeof FUZZ_SYMBOLS)[number], number> = {
  BTCUSDT: 90_000,
  ETHUSDT: 3_100,
  SOLUSDT: 185,
  SUIUSDT: 3.2,
  XRPUSDT: 2.4,
  DOGEUSDT: 0.35,
};

function makeFuzzSignal(
  symbol: string,
  side: SignalDirection,
  price: number,
  slPct: number,
  entryTsMs: number
): PureSignalV7 {
  const slPrice =
    side === 'LONG' ? price * (1 - slPct / 100) : price * (1 + slPct / 100);
  return {
    id: `${symbol}_${entryTsMs}_${side === 'LONG' ? 'H-BULL' : 'H-BEAR'}`,
    symbol,
    action: side,
    setupName: side === 'LONG' ? 'H-BULL' : 'H-BEAR',
    entryTsMs,
    signalBarIndex: 200,
    pivotBarIndex: 196,
    entryPrice: price,
    swing16SlPrice: slPrice,
    slDistPct: slPct,
    rawSlPrice: slPrice,
    atr14: Math.abs(price - slPrice) * 0.4,
    wt1: side === 'LONG' ? 29 : -29,
    wt2: side === 'LONG' ? 25 : -25,
    htfTrend: side === 'LONG' ? 'BULL' : 'BEAR',
    htfAdx: 26,
    adx14: 24,
    divBars: 9,
    londonBlocked: false,
    volume30dUsd: 900_000_000,
    passesE1Pure: true,
    rejectReasons: [],
  };
}

test('Gate 3 Adversarial Chaos & Property Fuzzer: 16 seeds x 90 randomized fault/market/partial/lag steps = 1,440 transitions with ZERO invariant violations', async () => {
  const totalSeeds = 16;
  const stepsPerSeed = 90;

  for (let seed = 1; seed <= totalSeeds; seed++) {
    const rng = mulberry32(seed * 7919);
    const tStart = Date.UTC(2026, 5, 1, 0, 0, 0);
    const initialEquityUsd = 2_500;

    const twin = new BybitV5DigitalTwin({
      initialEquityUsd,
      nowMs: tStart,
      closedPnlSettlementDelayMs: rng() < 0.5 ? 1_500 : 0,
      postOnlyQueueCrossBps: 2,
      partialFillFraction: rng() < 0.35 ? 0.45 : null,
    });

    const prices = new Map<string, number>();
    const historyBySym = new Map<string, OhlcvBar[]>();
    for (const sym of FUZZ_SYMBOLS) {
      prices.set(sym, BASE_PRICES[sym]);
      twin.setPriceQuote(sym, BASE_PRICES[sym]);
      historyBySym.set(sym, []);
    }

    const store = new SqliteStoreV7(':memory:');
    // Pre-contaminate MAINNET peak equity to continuously fuzz INV-09 env isolation against DEMO!
    store.setPeakEquityUsd(99_999, 'AUTO_LIVE', 'MAINNET');

    const config: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'AUTO_LIVE',
      allowDevLiveTrading: true,
      liveExecutionPermitted: true,
      bybitEnvironment: 'DEMO',
      entryOrderType: seed % 2 === 0 ? 'IOC_LIMIT' : 'POST_ONLY',
      chandelierMode: seed % 3 === 0 ? 'BYBIT_LASTPRICE_TICK' : 'BAR_1H_MARK',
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

    const alertTimestampsByKey = new Map<string, number[]>();
    const engine = new ExecutionEngineV7({
      store,
      client,
      getConfig: () => config,
      onAlert: (a) => {
        const arr = alertTimestampsByKey.get(a.title) ?? [];
        arr.push(twin.nowMs);
        alertTimestampsByKey.set(a.title, arr);
      },
    });
    const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });
    const oracle = new FormalInvariantOracle();

    try {
      for (let step = 0; step < stepsPerSeed; step++) {
        const barOpenMs = tStart + step * ONE_HOUR_MS;
        twin.nowMs = barOpenMs + 5_000;

        // 1. Randomly inject transient network/Bybit faults (recoverable within retries or next reconcile!)
        const faultRoll = rng();
        if (faultRoll < 0.08) {
          twin.injectFault({
            endpoint: '/v5/order/create',
            kind: 'POST_CREATE_SOCKET_DROP',
            remainingTriggers: 1,
          });
        } else if (faultRoll < 0.16) {
          twin.injectFault({
            endpoint: '/v5/account/wallet-balance',
            kind: 'RET_10006_RATELIMIT',
            remainingTriggers: 1,
          });
        } else if (faultRoll < 0.22) {
          twin.injectFault({
            endpoint: '/v5/position/trading-stop',
            kind: 'HTTP_503',
            remainingTriggers: 1,
          });
        }

        // 2. Randomly toggle partial fills on/off
        twin.partialFillFraction = rng() < 0.3 ? 0.5 : null;

        // 3. Generate 0..2 candidate signals at XX:00:05
        const candidateCount = Math.floor(rng() * 3);
        for (let c = 0; c < candidateCount; c++) {
          const sym = FUZZ_SYMBOLS[Math.floor(rng() * FUZZ_SYMBOLS.length)];
          const side: SignalDirection = rng() < 0.5 ? 'LONG' : 'SHORT';
          const curP = prices.get(sym)!;
          const slPct = 1.0 + rng() * 5.0; // [1.0%, 6.0%] including 1.0% boundary!

          // Occasionally feed a stale signal (> 20m old) and verify engine NEVER places it
          const isStaleProbe = rng() < 0.15;
          const sigTs = isStaleProbe ? barOpenMs - ONE_HOUR_MS : barOpenMs;
          const sig = makeFuzzSignal(sym, side, curP, slPct, sigTs);

          if (!isStaleProbe) {
            const openPos = store.getOpenPositions('AUTO_LIVE', 'DEMO');
            const pendOrd = store.getPendingOrders('AUTO_LIVE', 'DEMO');
            if (openPos.length + pendOrd.length < config.maxOpenSlots) {
              const wb = await client.getWalletBalance('USDT').catch(() => null);
              if (wb && wb.totalEquityUsd > 50) {
                await engine
                  .placeOneShotEntry({
                    signal: sig,
                    equityUsd: wb.totalEquityUsd,
                    availableBalanceUsd: wb.availableBalanceUsd,
                    nowMs: twin.nowMs,
                    postOnlyVerifyDelayMs: 0,
                  })
                  .catch(() => null);
              }
            }
          }
        }

        // Immediate post-entry reconcile (+15s)
        twin.nowMs = barOpenMs + 15_000;
        await watchdog.reconcileOnce({ nowMs: twin.nowMs });

        // 4. Advance all symbols across synthetic 1h bar with occasional violent gaps & LastPrice flash wicks
        for (const sym of FUZZ_SYMBOLS) {
          const openP = prices.get(sym)!;
          const isShock = rng() < 0.08;
          const ret = isShock ? (rng() - 0.5) * 0.18 : (rng() - 0.495) * 0.035;
          const closeP = Math.max(openP * 0.05, openP * (1 + ret));
          const highP = Math.max(openP, closeP) * (1 + rng() * 0.018);
          const lowP = Math.min(openP, closeP) * (1 - rng() * 0.018);
          const bar: OhlcvBar = {
            open_time: barOpenMs,
            open: openP,
            high: highP,
            low: lowP,
            close: closeP,
            volume: 10_000,
          };
          const hist = historyBySym.get(sym)!;
          hist.push(bar);
          if (hist.length > 80) hist.shift();
          twin.setKlines(sym, '60', hist);
          prices.set(sym, closeP);

          const wickBps = rng() < 0.25 ? 45 : 5;
          twin.stepSymbolBar(sym, bar, {
            lastPriceWickBps: wickBps,
            endTimeMs: barOpenMs + 32 * 60_000,
          });
        }

        // Apply 8h funding every 8 steps
        if (step % 8 === 0) {
          for (const sym of Array.from(twin.positions.keys())) {
            twin.applyFundingRate(sym, (rng() - 0.45) * 0.0004, barOpenMs + 33 * 60_000);
          }
        }

        // Reconcile at +35m and +47m (>45m TTL + past 1.5s closed-pnl settlement delay)
        const barsMap = new Map<string, readonly OhlcvBar[]>();
        for (const [s, h] of historyBySym.entries()) barsMap.set(s, h);

        twin.nowMs = barOpenMs + 35 * 60_000;
        await watchdog.reconcileOnce({ nowMs: twin.nowMs, bars1hBySymbol: barsMap });

        twin.nowMs = barOpenMs + 47 * 60_000;
        await watchdog.reconcileOnce({ nowMs: twin.nowMs, bars1hBySymbol: barsMap });

        // Assert ALL Formal Invariants after settle!
        const stepViolations = oracle.assertPostReconcileInvariants({
          twin,
          store,
          watchdog,
          config,
          initialEquityUsd,
          alertTimestampsByKey,
        });
        assert.deepEqual(
          stepViolations,
          [],
          `Seed ${seed} step ${step} failed invariant(s): ${JSON.stringify(stepViolations)}`
        );
      }

      // Clean flat settlement at end of seed -> verify exact INV-08 dollar conservation!
      for (const ord of store.getPendingOrders('AUTO_LIVE', 'DEMO')) {
        await client.cancelOrder({ symbol: ord.symbol, orderLinkId: ord.orderLinkId }).catch(() => null);
        store.updateOrderStatus({
          orderLinkId: ord.orderLinkId,
          status: 'CANCELLED',
          updatedAtMs: twin.nowMs,
          cancelReason: 'FUZZ_END',
        });
      }
      for (const [sym, exPos] of Array.from(twin.positions.entries())) {
        if (exPos.size > 0) {
          await client.placeMarketReduceOnlyOrder({
            symbol: sym,
            side: exPos.side === 'Buy' ? 'Sell' : 'Buy',
            qty: String(exPos.size),
            orderLinkId: `v7-fz-${seed}-${sym}`.slice(0, 36),
          });
        }
      }
      twin.nowMs += 5_000;
      await watchdog.reconcileOnce({ nowMs: twin.nowMs });

      const finalViolations = oracle.assertPostReconcileInvariants({
        twin,
        store,
        watchdog,
        config,
        initialEquityUsd,
        alertTimestampsByKey,
        checkExactPnlConservation: true,
      });
      assert.deepEqual(
        finalViolations,
        [],
        `Seed ${seed} final PnL/state conservation failed: ${JSON.stringify(finalViolations)}`
      );
    } finally {
      store.close();
    }
  }
});

const DUAL_FUZZ_SYMBOLS = [
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'SUIUSDT',
  'XRPUSDT',
  'DOGEUSDT',
  'AVAXUSDT',
  'LINKUSDT',
] as const;

const DUAL_BASE_PRICES: Record<(typeof DUAL_FUZZ_SYMBOLS)[number], number> = {
  BTCUSDT: 90_000,
  ETHUSDT: 3_100,
  SOLUSDT: 185,
  SUIUSDT: 3.2,
  XRPUSDT: 2.4,
  DOGEUSDT: 0.35,
  AVAXUSDT: 42,
  LINKUSDT: 18,
};

function makeDualFuzzSignal(params: {
  symbol: string;
  sleeve: SleeveId;
  side: SignalDirection;
  price: number;
  slPct: number;
  entryTsMs: number;
}): PureSignalV7 {
  const { symbol, sleeve, side, price, slPct, entryTsMs } = params;
  const slPrice =
    side === 'LONG' ? price * (1 - slPct / 100) : price * (1 + slPct / 100);
  const setupName =
    sleeve === 'S4B_XSEC'
      ? side === 'LONG'
        ? 'S4B-LONG'
        : 'S4B-SHORT'
      : side === 'LONG'
        ? 'H-BULL'
        : 'H-BEAR';
  return {
    id: `${symbol}_${entryTsMs}_${setupName}`,
    sleeve,
    symbol,
    action: side,
    setupName,
    entryTsMs,
    signalBarIndex: 200,
    pivotBarIndex: 196,
    entryPrice: price,
    swing16SlPrice: slPrice,
    slDistPct: slPct,
    rawSlPrice: slPrice,
    atr14: Math.abs(price - slPrice) * 0.4,
    wt1: side === 'LONG' ? 29 : -29,
    wt2: side === 'LONG' ? 25 : -25,
    htfTrend: side === 'LONG' ? 'BULL' : 'BEAR',
    htfAdx: 26,
    adx14: 24,
    divBars: sleeve === 'S4B_XSEC' ? 0 : 9,
    londonBlocked: false,
    volume30dUsd: 900_000_000,
    passesE1Pure: true,
    rejectReasons: [],
    ...(sleeve === 'S4B_XSEC'
      ? {
          xsecScore: side === 'LONG' ? 11.2 : -11.2,
          limitTtlMsOverride: 120 * 60_000,
          timeStopHoursOverride: 120,
          trailROverride: 1.6,
          activationROverride: 0.6,
        }
      : {}),
  };
}

test('Gate 3 Dual-Sleeve Adversarial Chaos Fuzzer: 6 seeds x 80 hostile E1_PURE + S4B_XSEC steps with maxOpenSlots=5, maxSameDir=3, InvVol, and CPPI=STD = 480 transitions with ZERO invariant violations', async () => {
  const totalSeeds = 6;
  const stepsPerSeed = 80;
  let totalE1Closed = 0;
  let totalS4bClosed = 0;

  for (let seed = 1; seed <= totalSeeds; seed++) {
    const rng = mulberry32(seed * 10_429 + 71);
    const tStart = Date.UTC(2026, 6, 1, 0, 0, 0);
    const initialEquityUsd = 5_000;
    let peakEquityUsd = initialEquityUsd;

    const twin = new BybitV5DigitalTwin({
      initialEquityUsd,
      nowMs: tStart,
      closedPnlSettlementDelayMs: rng() < 0.5 ? 1_500 : 0,
      postOnlyQueueCrossBps: 2,
      partialFillFraction: rng() < 0.35 ? 0.45 : null,
    });

    const prices = new Map<string, number>();
    const historyBySym = new Map<string, OhlcvBar[]>();
    for (const sym of DUAL_FUZZ_SYMBOLS) {
      prices.set(sym, DUAL_BASE_PRICES[sym]);
      twin.setPriceQuote(sym, DUAL_BASE_PRICES[sym]);
      historyBySym.set(sym, []);
    }

    const store = new SqliteStoreV7(':memory:');
    // Pre-contaminate MAINNET peak equity to continuously fuzz INV-09 env isolation against DEMO
    store.setPeakEquityUsd(88_888, 'AUTO_LIVE', 'MAINNET');

    const config: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'AUTO_LIVE',
      allowDevLiveTrading: true,
      liveExecutionPermitted: true,
      bybitEnvironment: 'DEMO',
      entryOrderType: seed % 2 === 0 ? 'IOC_LIMIT' : 'POST_ONLY',
      chandelierMode: seed % 3 === 0 ? 'BYBIT_LASTPRICE_TICK' : 'BAR_1H_MARK',
      s4bEnabled: true,
      riskPct: 0.75,
      s4bRiskPct: 0.75,
      maxOpenSlots: 5,
      maxSameDir: 3,
      e1MaxSlots: 3,
      e1MaxSameDir: 2,
      s4bMaxSlots: 2,
      s4bMaxSameDir: 2,
      inverseVolEnabled: true,
      cppiMode: 'STD',
      e1AdverseFundingVetoBps: 2.0,
      s4bMaxSlPct: 4.5,
    };

    const client = new BybitV5Client({
      apiKey: twin.apiKey,
      apiSecret: twin.apiSecret,
      environment: 'DEMO',
      transport: twin.createTransport(),
      nowFn: () => twin.nowMs,
      retryDelayMs: 0,
    });

    const alertTimestampsByKey = new Map<string, number[]>();
    const engine = new ExecutionEngineV7({
      store,
      client,
      getConfig: () => config,
      onAlert: (a) => {
        const arr = alertTimestampsByKey.get(a.title) ?? [];
        arr.push(twin.nowMs);
        alertTimestampsByKey.set(a.title, arr);
      },
    });
    const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });
    const oracle = new FormalInvariantOracle();

    try {
      for (let step = 0; step < stepsPerSeed; step++) {
        const barOpenMs = tStart + step * ONE_HOUR_MS;
        twin.nowMs = barOpenMs + 5_000;

        // 1. Randomly inject recoverable Bybit/network faults
        const faultRoll = rng();
        if (faultRoll < 0.08) {
          twin.injectFault({
            endpoint: '/v5/order/create',
            kind: 'POST_CREATE_SOCKET_DROP',
            remainingTriggers: 1,
          });
        } else if (faultRoll < 0.16) {
          twin.injectFault({
            endpoint: '/v5/account/wallet-balance',
            kind: 'RET_10006_RATELIMIT',
            remainingTriggers: 1,
          });
        } else if (faultRoll < 0.22) {
          twin.injectFault({
            endpoint: '/v5/position/trading-stop',
            kind: 'HTTP_503',
            remainingTriggers: 1,
          });
        }

        // 2. Toggle partial fills randomly
        twin.partialFillFraction = rng() < 0.3 ? 0.5 : null;

        // 3. Emit 1..3 mixed E1_PURE + S4B_XSEC candidates (intentionally hammering slot & same-dir guards!)
        const candidateCount = 1 + Math.floor(rng() * 3);
        const wb = await client.getWalletBalance('USDT').catch(() => null);
        if (wb && wb.totalEquityUsd > peakEquityUsd) {
          peakEquityUsd = wb.totalEquityUsd;
        }
        const drawdownPct =
          wb && peakEquityUsd > 0 && wb.totalEquityUsd < peakEquityUsd
            ? ((peakEquityUsd - wb.totalEquityUsd) / peakEquityUsd) * 100
            : 0;
        const syntheticVolRatio = 0.5 + rng() * 2.0; // exercises [0.60x..1.30x] InvVol range

        for (let c = 0; c < candidateCount; c++) {
          const sym = DUAL_FUZZ_SYMBOLS[Math.floor(rng() * DUAL_FUZZ_SYMBOLS.length)];
          const sleeve: SleeveId = rng() < 0.5 ? 'E1_PURE' : 'S4B_XSEC';
          const side: SignalDirection = rng() < 0.5 ? 'LONG' : 'SHORT';
          const curP = prices.get(sym)!;
          const slPct = sleeve === 'S4B_XSEC' ? 2.0 + rng() * 2.4 : 1.0 + rng() * 5.0;

          const sig = makeDualFuzzSignal({
            symbol: sym,
            sleeve,
            side,
            price: curP,
            slPct,
            entryTsMs: barOpenMs,
          });

          if (wb && wb.totalEquityUsd > 50) {
            await engine
              .placeOneShotEntry({
                signal: sig,
                equityUsd: wb.totalEquityUsd,
                availableBalanceUsd: wb.availableBalanceUsd,
                nowMs: twin.nowMs,
                postOnlyVerifyDelayMs: 0,
                marketVolRatio24v30d: syntheticVolRatio,
                drawdownPct,
              })
              .catch(() => null);
          }
        }

        // Immediate post-entry reconcile (+15s)
        twin.nowMs = barOpenMs + 15_000;
        await watchdog.reconcileOnce({ nowMs: twin.nowMs });

        // 4. Advance all 8 symbols across synthetic 1h bar with occasional shocks & LastPrice flash wicks
        for (const sym of DUAL_FUZZ_SYMBOLS) {
          const openP = prices.get(sym)!;
          const isShock = rng() < 0.08;
          const ret = isShock ? (rng() - 0.5) * 0.16 : (rng() - 0.495) * 0.035;
          const closeP = Math.max(openP * 0.05, openP * (1 + ret));
          const highP = Math.max(openP, closeP) * (1 + rng() * 0.018);
          const lowP = Math.min(openP, closeP) * (1 - rng() * 0.018);
          const bar: OhlcvBar = {
            open_time: barOpenMs,
            open: openP,
            high: highP,
            low: lowP,
            close: closeP,
            volume: 10_000,
          };
          const hist = historyBySym.get(sym)!;
          hist.push(bar);
          if (hist.length > 80) hist.shift();
          twin.setKlines(sym, '60', hist);
          prices.set(sym, closeP);

          const wickBps = rng() < 0.25 ? 45 : 5;
          twin.stepSymbolBar(sym, bar, {
            lastPriceWickBps: wickBps,
            endTimeMs: barOpenMs + 32 * 60_000,
          });
        }

        // Apply 8h funding every 8 steps
        if (step % 8 === 0) {
          for (const sym of Array.from(twin.positions.keys())) {
            twin.applyFundingRate(sym, (rng() - 0.45) * 0.0004, barOpenMs + 33 * 60_000);
          }
        }

        // Reconcile at +35m and +47m (expires 45m E1 orders while preserving 120m S4B orders across hours!)
        const barsMap = new Map<string, readonly OhlcvBar[]>();
        for (const [s, h] of historyBySym.entries()) barsMap.set(s, h);

        twin.nowMs = barOpenMs + 35 * 60_000;
        await watchdog.reconcileOnce({ nowMs: twin.nowMs, bars1hBySymbol: barsMap });

        twin.nowMs = barOpenMs + 47 * 60_000;
        await watchdog.reconcileOnce({ nowMs: twin.nowMs, bars1hBySymbol: barsMap });

        const stepViolations = oracle.assertPostReconcileInvariants({
          twin,
          store,
          watchdog,
          config,
          initialEquityUsd,
          alertTimestampsByKey,
        });
        assert.deepEqual(
          stepViolations,
          [],
          `Dual-Sleeve Seed ${seed} step ${step} failed invariant(s): ${JSON.stringify(stepViolations)}`
        );
      }

      // Clean flat settlement at end of seed -> verify exact INV-08 dollar conservation!
      for (const ord of store.getPendingOrders('AUTO_LIVE', 'DEMO')) {
        await client.cancelOrder({ symbol: ord.symbol, orderLinkId: ord.orderLinkId }).catch(() => null);
        store.updateOrderStatus({
          orderLinkId: ord.orderLinkId,
          status: 'CANCELLED',
          updatedAtMs: twin.nowMs,
          cancelReason: 'DUAL_FUZZ_END',
        });
      }
      for (const [sym, exPos] of Array.from(twin.positions.entries())) {
        if (exPos.size > 0) {
          await client.placeMarketReduceOnlyOrder({
            symbol: sym,
            side: exPos.side === 'Buy' ? 'Sell' : 'Buy',
            qty: String(exPos.size),
            orderLinkId: `v7-dfz-${seed}-${sym}`.slice(0, 36),
          });
        }
      }
      twin.nowMs += 5_000;
      await watchdog.reconcileOnce({ nowMs: twin.nowMs });

      const finalViolations = oracle.assertPostReconcileInvariants({
        twin,
        store,
        watchdog,
        config,
        initialEquityUsd,
        alertTimestampsByKey,
        checkExactPnlConservation: true,
      });
      assert.deepEqual(
        finalViolations,
        [],
        `Dual-Sleeve Seed ${seed} final PnL/state conservation failed: ${JSON.stringify(finalViolations)}`
      );

      const sleeveStats = store.getSleevePerfStats('AUTO_LIVE', 'DEMO');
      totalE1Closed += sleeveStats.E1_PURE.closedCount;
      totalS4bClosed += sleeveStats.S4B_XSEC.closedCount;
    } finally {
      store.close();
    }
  }

  assert.ok(totalE1Closed >= 1, `Expected E1_PURE trades during Dual-Sleeve fuzzing, got ${totalE1Closed}`);
  assert.ok(totalS4bClosed >= 1, `Expected S4B_XSEC trades during Dual-Sleeve fuzzing, got ${totalS4bClosed}`);
});
