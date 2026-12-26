import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COST_PRESETS,
  createTwinFeeRateResolver,
  decomposePosition4WayR,
  getTierTakerSlippageBps,
} from '../src/server/research/costModel.ts';
import {
  evaluateMainnetGatesG1ToG5,
  mulberry32,
  runAsymmetricWinnerMissStress,
} from '../src/server/research/statsV2.ts';
import { BybitV5Client } from '../src/server/execution/bybitV5Client.ts';
import { ExecutionEngineV7 } from '../src/server/execution/executionEngineV7.ts';
import { ReconcilerWatchdog } from '../src/server/execution/reconcilerWatchdog.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import { DEFAULT_RUNTIME_CONFIG } from '../src/server/config/runtimeConfig.ts';
import { BybitV5DigitalTwin } from '../src/server/verification/bybitV5DigitalTwin.ts';
import { runFullStackReplay } from '../src/server/verification/fullStackReplay.ts';
import { FormalInvariantOracle } from '../src/server/verification/invariantOracle.ts';
import { MAJ10_SYMBOLS } from '../src/shared/universe.ts';
import type { BybitInstrumentSpec, OhlcvBar, RuntimeConfig } from '../src/shared/types.ts';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function makeLinearBars(
  count: number,
  startMs: number,
  startPrice: number,
  stepRatio = 0.002
): OhlcvBar[] {
  const out: OhlcvBar[] = [];
  let p = startPrice;
  for (let i = 0; i < count; i++) {
    const open = p;
    const close = open * (1 + stepRatio);
    const high = Math.max(open, close) * 1.003;
    const low = Math.min(open, close) * 0.997;
    out.push({
      open_time: startMs + i * HOUR_MS,
      open: Number(open.toFixed(4)),
      high: Number(high.toFixed(4)),
      low: Number(low.toFixed(4)),
      close: Number(close.toFixed(4)),
      volume: 100_000,
    });
    p = close;
  }
  return out;
}

test('BUG-05: Digital Twin handleGetMarkPriceKline clamps endMs to nowMs (zero lookahead)', async () => {
  const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const bars = makeLinearBars(10, baseMs, 100, 0.01);
  const twin = new BybitV5DigitalTwin({
    initialEquityUsd: 1000,
    nowMs: baseMs + 3 * HOUR_MS + 1_000,
  });
  twin.markKlines1h.set('BTCUSDT', bars);

  const client = new BybitV5Client({
    environment: 'DEMO',
    apiKey: twin.apiKey,
    apiSecret: twin.apiSecret,
    transport: twin.createTransport(),
  });

  // Even requesting endMs far in the future must NOT return bars beyond twin.nowMs
  const fetched = await client.getMarkPriceKlines('BTCUSDT', '60', 20, baseMs, baseMs + 9 * HOUR_MS);
  assert.ok(fetched.length > 0, 'expected visible mark bars <= nowMs');
  assert.ok(
    fetched.every((b) => b.open_time <= twin.nowMs),
    `lookahead detected in mark-price-kline: max open_time=${Math.max(...fetched.map((b) => b.open_time))}, nowMs=${twin.nowMs}`
  );
  // Bars at index 0,1,2,3 have open_time <= baseMs + 3*HOUR_MS + 1000 (index 4+ are future)
  const closed = fetched.filter((b) => b.open_time + HOUR_MS <= twin.nowMs);
  assert.equal(closed.length, 3);
  assert.equal(closed[closed.length - 1].open_time, baseMs + 2 * HOUR_MS);
});

test('BUG-06: Digital Twin transaction-log cursor pagination handles 21d / >120 funding events with zero drift', async () => {
  const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const syms = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'LINKUSDT', 'AVAXUSDT'];
  const endMs = startMs + 21 * DAY_MS;
  const twin = new BybitV5DigitalTwin({ initialEquityUsd: 1000, nowMs: endMs });

  const expectedSumBySym = new Map<string, number>();
  let totalEvents = 0;
  // 21 days * 3 settlements/day = 63 per symbol => 315 total events (> 120)
  for (let t = startMs; t < endMs; t += 8 * HOUR_MS) {
    for (const sym of syms) {
      const amount = sym === 'BTCUSDT' ? -0.11 : -0.05;
      twin.fundingHistory.push({
        id: `fund_${sym}_${t}_${totalEvents}`,
        symbol: sym,
        funding: amount,
        transactionTime: t,
      });
      expectedSumBySym.set(sym, (expectedSumBySym.get(sym) ?? 0) + amount);
      totalEvents += 1;
    }
  }
  assert.ok(totalEvents > 300);

  const client = new BybitV5Client({
    environment: 'DEMO',
    apiKey: twin.apiKey,
    apiSecret: twin.apiSecret,
    transport: twin.createTransport(),
  });

  // Verify cursor pagination returns ALL 63 BTCUSDT settlements across 3x 7d windows without truncation
  const btcItems = await client.getFundingSettlements('BTCUSDT', startMs, endMs);
  assert.equal(btcItems.length, 63, 'must retrieve all 63 BTCUSDT funding settlements across 21d');
  const gotSum = btcItems.reduce((acc, f) => acc + f.funding, 0);
  assert.ok(Math.abs(gotSum - (expectedSumBySym.get('BTCUSDT') ?? 0)) < 1e-9);

  // Verify non-tautological decomposePosition4WayR cross-check rejects corrupted realisedPnlUsd
  const badPos = {
    id: 'bad-pnl-1',
    symbol: 'LINKUSDT',
    side: 'LONG' as const,
    qty: 100,
    entryPrice: 10,
    exitPrice: 10.5,
    riskUsd: 25,
    feesUsd: 1.5,
    fundingUsd: -0.25,
    closeReason: 'STOP_LOSS',
    realisedPnlUsd: 40.0, // true netUsd is 50 - 1.5 - 0.25 = 48.25 -> drift 8.25 > 0.05
  };
  assert.throws(
    () => decomposePosition4WayR(badPos, 'C1_VIP0_BASE', { nativeFeesBooked: true }),
    /non-tautological PnL cross-check failed/
  );
  // Matching realisedPnlUsd passes cleanly
  const okPos = { ...badPos, realisedPnlUsd: 48.25 };
  const r = decomposePosition4WayR(okPos, 'C1_VIP0_BASE', { nativeFeesBooked: true });
  assert.ok(Math.abs(r.netTrueUsd - 48.25) < 1e-9);
});

test('BUG-07: Digital Twin stepSymbolBar respects intrabarMode ADVERSE_FIRST vs FAVORABLE_FIRST', () => {
  const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  // Long position with entry 100, stopLoss 95. Bar touches BOTH 94 (stop) and 106 (high).
  const bar: OhlcvBar = {
    open_time: baseMs,
    open: 100,
    high: 106,
    low: 94,
    close: 105,
    volume: 1000,
  };

  const twinAdv = new BybitV5DigitalTwin({ initialEquityUsd: 1000, nowMs: baseMs });
  twinAdv.positions.set('BTCUSDT', {
    symbol: 'BTCUSDT',
    side: 'Buy',
    size: 1,
    avgPrice: 100,
    markPrice: 100,
    leverage: 2,
    tradeMode: 1,
    stopLoss: 95,
    slTriggerBy: 'MarkPrice',
    trailingStop: 0,
    activePrice: null,
    trailingActivated: false,
    extremeLastPrice: 100,
    openFeeRemainingUsd: 0.02,
    accumulatedFundingUsd: 0,
    cumRealisedPnl: 0,
    positionIdx: 0,
    openedAtMs: baseMs - HOUR_MS,
  });
  twinAdv.stepSymbolBar('BTCUSDT', bar, { intrabarMode: 'ADVERSE_FIRST' });
  assert.equal(twinAdv.positions.size, 0, 'ADVERSE_FIRST must hit LONG stopLoss at 94 first');
  assert.equal(twinAdv.closedPnlHistory.length, 1);

  const twinFav = new BybitV5DigitalTwin({ initialEquityUsd: 1000, nowMs: baseMs });
  twinFav.positions.set('BTCUSDT', {
    symbol: 'BTCUSDT',
    side: 'Buy',
    size: 1,
    avgPrice: 100,
    markPrice: 100,
    leverage: 2,
    tradeMode: 1,
    stopLoss: 95,
    slTriggerBy: 'MarkPrice',
    trailingStop: 0,
    activePrice: null,
    trailingActivated: false,
    extremeLastPrice: 100,
    openFeeRemainingUsd: 0.02,
    accumulatedFundingUsd: 0,
    cumRealisedPnl: 0,
    positionIdx: 0,
    openedAtMs: baseMs - HOUR_MS,
  });
  twinFav.stepSymbolBar('BTCUSDT', bar, { intrabarMode: 'FAVORABLE_FIRST' });
  assert.equal(twinFav.closedPnlHistory.length, 1, 'FAVORABLE_FIRST still hits 94 later in same bar');
  assert.ok(twinFav.closedPnlHistory[0].avgExitPrice > 0);
});

test('OPT-15: C1_MAKER_TAKER_REALISTIC is diagnosticOnly with 2bp maker vs 5.5bp + tier slip taker; canonical presets unchanged', () => {
  assert.deepEqual(COST_PRESETS.C1_VIP0_BASE.roundTripBpsByTier, {
    BTC: 12.5,
    ETH_SOL: 15.0,
    ALT_TOP15_45: 24.0,
  });
  assert.deepEqual(COST_PRESETS.C1_VIP0_STRESS.roundTripBpsByTier, {
    BTC: 15.0,
    ETH_SOL: 20.0,
    ALT_TOP15_45: 30.0,
  });
  assert.deepEqual(COST_PRESETS.C2_POST_CASCADE.roundTripBpsByTier, {
    BTC: 16.0,
    ETH_SOL: 22.0,
    ALT_TOP15_45: 40.0,
  });
  assert.equal(COST_PRESETS.C1_VIP0_BASE.diagnosticOnly, undefined);
  assert.equal(COST_PRESETS.C1_MAKER_TAKER_REALISTIC.diagnosticOnly, true);

  const resolver = createTwinFeeRateResolver('C1_MAKER_TAKER_REALISTIC');
  assert.ok(resolver);
  assert.equal(resolver('BTCUSDT', true), 0.0002);
  assert.equal(resolver('LINKUSDT', true), 0.0002);
  assert.ok(
    Math.abs(resolver('BTCUSDT', false) - (0.00055 + getTierTakerSlippageBps('BTCUSDT') / 10_000)) <
      1e-12
  );
  assert.ok(
    Math.abs(resolver('ETHUSDT', false) - (0.00055 + getTierTakerSlippageBps('ETHUSDT') / 10_000)) <
      1e-12
  );
  assert.ok(
    Math.abs(resolver('LINKUSDT', false) - (0.00055 + getTierTakerSlippageBps('LINKUSDT') / 10_000)) <
      1e-12
  );

  assert.throws(
    () =>
      evaluateMainnetGatesG1ToG5({
        sharpeAnnualized: 1.5,
        psrVsZeroPct: 99,
        hacT: 3.0,
        era1Pf: 1.5,
        era2Pf: 1.5,
        e1Pf: 1.4,
        s4bPf: 1.4,
        avgNetTrueR: 0.25,
        presetId: 'C1_MAKER_TAKER_REALISTIC',
        mc1yProbDd25Pct: 5,
      }),
    /diagnosticOnly/
  );
});

test('C1 / G4_MARGIN rejects 0.109R and avgNetPortfolioR drag; runAsymmetricWinnerMissStress is deterministic', () => {
  const base = {
    sharpeAnnualized: 1.2,
    psrVsZeroPct: 98,
    hacT: 2.5,
    era1Pf: 1.3,
    era2Pf: 1.3,
    e1Pf: 1.2,
    s4bPf: 1.2,
    mc1yProbDd25Pct: 8,
  };
  assert.equal(evaluateMainnetGatesG1ToG5({ ...base, avgNetTrueR: 0.109 }).G4_MARGIN, 'FAIL');
  assert.equal(evaluateMainnetGatesG1ToG5({ ...base, avgNetTrueR: 0.12 }).G4_MARGIN, 'PASS');
  assert.equal(
    evaluateMainnetGatesG1ToG5({ ...base, avgNetTrueR: 0.13, avgNetPortfolioR: 0.10 }).G4_MARGIN,
    'FAIL'
  );
  assert.equal(
    evaluateMainnetGatesG1ToG5({ ...base, avgNetTrueR: 0.13, avgNetPortfolioR: 0.125 }).G4_MARGIN,
    'PASS'
  );

  const rngA = mulberry32(123);
  const rngB = mulberry32(123);
  assert.equal(rngA(), rngB());

  const trades = [1.5, -1.0, 2.2, -0.8, 0.9, -1.0, 1.8, -0.5, 3.0, -1.0];
  const s1 = runAsymmetricWinnerMissStress(trades, { missRatePct: 15, iterations: 200, seed: 77 });
  const s2 = runAsymmetricWinnerMissStress(trades, { missRatePct: 15, iterations: 200, seed: 77 });
  assert.deepEqual(s1, s2);
  assert.ok(s1.meanNetR < s1.observedNetR, 'dropping winners while keeping losses must lower mean Net-R');
  assert.equal(s1.winnerCount, 5);
  assert.equal(s1.loserCount, 5);
});

test('v7.2 H3 parity replay runs cleanly with POST_ONLY + BAR_1H_MARK + s4bAllowLong=false + e1MaxPitRank=15 + 0.5%/0.5%', async () => {
  const symbols = [...MAJ10_SYMBOLS];
  const baseOpenMs = Date.UTC(2026, 7, 1, 0, 0, 0);
  const warmupBars = 700;
  const evalBars = 10 * 24;
  const startMs = baseOpenMs + warmupBars * HOUR_MS;
  const endMs = baseOpenMs + (warmupBars + evalBars - 2) * HOUR_MS;

  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const instruments = new Map<string, BybitInstrumentSpec>();
  const rankMap = new Map<string, number>();

  symbols.forEach((sym, i) => {
    bars1hBySymbol.set(sym, makeLinearBars(warmupBars + evalBars, baseOpenMs, 100 + i * 10, 0.001));
    instruments.set(sym, {
      symbol: sym,
      minQty: sym === 'BTCUSDT' ? 0.001 : 0.1,
      qtyStep: sym === 'BTCUSDT' ? 0.001 : 0.1,
      tickSize: 0.001,
      minNotionalUsd: 5,
      maxLeverage: 20,
      fundingIntervalMin: 480,
      contractStatus: 'Trading',
    });
    rankMap.set(sym, i + 1);
  });

  const configOverrides: Partial<RuntimeConfig> = {
    executionMode: 'AUTO_LIVE',
    breadthMode: 'MAJ10_50PCT',
    entryOrderType: 'POST_ONLY',
    chandelierMode: 'BAR_1H_MARK',
    riskPct: 0.5,
    s4bRiskPct: 0.5,
    s4bAllowLong: false,
    e1MaxPitRank: 15,
    inverseVolEnabled: false,
    cppiMode: 'OFF',
  };

  const res = await runFullStackReplay({
    symbols,
    bars1hBySymbol,
    instruments,
    startMs,
    endMs,
    initialEquityUsd: 700,
    passBarsDirectlyToScan: true,
    exitOnlyWick: true,
    intrabarMode: 'ADVERSE_FIRST',
    slippagePreset: 'C1_VIP0_BASE',
    pitRankResolver: () => rankMap,
    configOverrides,
  });

  assert.equal(res.violations.length, 0, `unexpected oracle violations: ${JSON.stringify(res.violations)}`);
  assert.ok(res.walletDbDriftUsd <= 0.05);
  assert.ok(
    res.closedPositions.every((p) => !(p.sleeve === 'S4B_XSEC' && p.side === 'LONG')),
    's4bAllowLong=false must block all S4B LONG positions'
  );
});

test('FormalInvariantOracle positive breach-injection: INV_02, INV_05, INV_06, INV_07, INV_08 (funding drift), INV_10', () => {
  const nowMs = Date.UTC(2026, 10, 25, 12, 0, 0);
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    bybitEnvironment: 'DEMO',
    chandelierMode: 'BAR_1H_MARK',
  };
  const twin = new BybitV5DigitalTwin({ initialEquityUsd: 1000, nowMs });
  const store = new SqliteStoreV7(':memory:');
  const client = new BybitV5Client({
    environment: 'DEMO',
    apiKey: twin.apiKey,
    apiSecret: twin.apiSecret,
    transport: twin.createTransport(),
  });
  const engine = new ExecutionEngineV7({
    store,
    client,
    getConfig: () => config,
  });
  const watchdog = new ReconcilerWatchdog({
    store,
    client,
    engine,
    getConfig: () => config,
  });
  const oracle = new FormalInvariantOracle();

  try {
    // INV-08 funding drift injection (wallet matches DB PnL = 0, but twin.fundingHistory has unbooked -1.25 funding)
    twin.fundingHistory.push({
      id: 'fund_drift_1',
      symbol: 'BTCUSDT',
      funding: -1.25,
      transactionTime: nowMs - HOUR_MS,
    });

    // INV-06 stale zombie order injection (signalId embeds signal timestamp 5h old)
    const staleSigTs = nowMs - 5 * HOUR_MS;
    store.insertOrder({
      id: 'ord-zombie-1',
      orderLinkId: `v7-e1-${staleSigTs}-abc`,
      bybitOrderId: 'ord-zombie-1',
      signalId: `BTCUSDT_${staleSigTs}_LONG`,
      sleeve: 'E1_PURE',
      symbol: 'BTCUSDT',
      side: 'LONG',
      qty: 0.01,
      limitPrice: 50000,
      slPrice: 49000,
      trailingStopDist: 700,
      activationPrice: 50400,
      riskUsd: 10,
      slDistPct: 2.0,
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
      status: 'PENDING_LIMIT',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      filledAtMs: null,
      fillPrice: null,
      cancelReason: null,
    });

    // INV-07 corrupted closed position accounting (bypass store validator via direct SQL)
    store.insertPosition({
      id: 'corrupt-pos-1',
      orderLinkId: 'v7-e1-corrupt',
      signalId: `ETHUSDT_${nowMs - 2 * HOUR_MS}_LONG`,
      sleeve: 'E1_PURE',
      symbol: 'ETHUSDT',
      side: 'LONG',
      qty: 1,
      entryPrice: 2000,
      slPrice: 1950,
      trailingStopDist: 70,
      activationPrice: 2020,
      riskUsd: 50,
      slDistPct: 2.5,
      leverage: 2,
      marginMode: 'ISOLATED_MARGIN',
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
      status: 'CLOSED',
      openedAtMs: nowMs - 2 * HOUR_MS,
      closedAtMs: nowMs - HOUR_MS,
      exitPrice: 2100,
      realisedPnlUsd: 0,
      feesUsd: 0,
      fundingUsd: 0,
      trueR: 0,
      closeReason: 'STOP_LOSS',
      hardwareStopVerified: true,
    });
    store.db
      .prepare('UPDATE positions SET true_r = NULL, exit_price = 0 WHERE id = ?')
      .run('corrupt-pos-1');

    // INV-05 orphan resting partial order after exchange flat
    twin.orders.set('orphan-1', {
      orderId: 'orphan-1',
      orderLinkId: 'v7-e1-orphan',
      symbol: 'SOLUSDT',
      side: 'Buy',
      orderType: 'Limit',
      stopOrderType: '',
      price: 150,
      triggerPrice: 0,
      qty: 2,
      leavesQty: 1,
      cumExecQty: 1,
      avgPrice: 150,
      orderStatus: 'PartiallyFilled',
      rejectReason: '',
      timeInForce: 'PostOnly',
      reduceOnly: false,
      closeOnTrigger: false,
      attachedStopLoss: 145,
      attachedSlTriggerBy: 'MarkPrice',
      positionIdx: 0,
      createdTime: nowMs - HOUR_MS,
      updatedTime: nowMs - 10_000,
    });

    // INV-10 alert storm (4 alerts within 5m)
    const alerts = new Map<string, number[]>([
      ['test_alert', [nowMs - 60_000, nowMs - 40_000, nowMs - 20_000, nowMs - 10_000]],
    ]);

    const found = oracle.assertPostReconcileInvariants({
      twin,
      store,
      watchdog,
      config,
      initialEquityUsd: 1000,
      checkExactPnlConservation: true,
      alertTimestampsByKey: alerts,
    });

    const codes = new Set(found.map((v) => v.code));
    assert.ok(codes.has('INV_05_ORPHAN_RESTING_PARTIAL_AFTER_STOPOUT'), 'expected INV_05');
    assert.ok(codes.has('INV_06_STALE_ZOMBIE_ORDER_PLACED'), 'expected INV_06');
    assert.ok(codes.has('INV_07_INVALID_FINITE_ACCOUNTING'), 'expected INV_07');
    assert.ok(codes.has('INV_08_PNL_CONSERVATION_DRIFT'), 'expected INV_08 (funding drift)');
    assert.ok(codes.has('INV_10_ALERT_STORM'), 'expected INV_10');

    // INV-02: force a self-locking cached snapshot where our own v7- order is falsely flagged
    (watchdog as unknown as { cachedLiveSnapshot: unknown }).cachedLiveSnapshot = {
      fetchedAtMs: nowMs,
      foreignBotDetected: true,
      foreignBotDetails: 'v7-e1-self-locked',
    };
    const inv02Check = oracle.assertPostReconcileInvariants({
      twin,
      store,
      watchdog,
      config,
      initialEquityUsd: 1000,
    });
    assert.ok(
      inv02Check.some((v) => v.code === 'INV_02_SELF_LOCKING_FOREIGN_BOT'),
      'expected INV_02 when own v7- order triggers foreign lock'
    );
  } finally {
    store.close();
  }
});
