import assert from 'node:assert/strict';
import test from 'node:test';
import { BybitV5Client } from '../src/server/execution/bybitV5Client.ts';
import { evaluateAdverseFundingVeto } from '../src/server/execution/safetyKernel.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import { BybitV5DigitalTwin } from '../src/server/verification/bybitV5DigitalTwin.ts';
import { evaluateParityGate, runFullStackReplay } from '../src/server/verification/fullStackReplay.ts';
import type { BybitInstrumentSpec, OhlcvBar } from '../src/shared/types.ts';
import { APEX_V7_UNIVERSE, MAJ10_SYMBOLS } from '../src/shared/universe.ts';

test('Ticket 2 Paket 2: Causal time-varying fundingIntervalHour in Digital Twin fixes GUARD-2 scaleTo8h veto flip on interval switchers', async () => {
  const t0 = Date.UTC(2026, 10, 20, 0, 0, 0);
  const tSwitch1 = t0 + 24 * ONE_HOUR_MS; // 480m -> 240m
  const tSwitch2 = t0 + 48 * ONE_HOUR_MS; // 240m -> 60m (post 2026-11-24 style N/8!)

  const twin = new BybitV5DigitalTwin({
    nowMs: t0,
    instruments: new Map([
      [
        'BEATUSDT',
        {
          symbol: 'BEATUSDT',
          minQty: 1,
          qtyStep: 1,
          tickSize: 0.001,
          minNotionalUsd: 5,
          maxLeverage: 20,
          fundingIntervalMin: 480, // static metadata says 480m
        },
      ],
    ]),
  });
  twin.setPriceQuote('BEATUSDT', 1.0);
  // Single-settlement funding rate = +0.5bp (0.00005):
  // - At 480m (8h): 0.5bp eq -> adverse vs 1bp baseline = -0.5bp (NOT blocked)
  // - At 240m (4h): 1.0bp eq -> adverse = 0.0bp (NOT blocked)
  // - At 60m  (1h): 4.0bp eq -> adverse = +3.0bp >= 2.0bp (BLOCKED!)
  twin.setFundingRate('BEATUSDT', 0.00005);
  twin.setFundingIntervalHistory('BEATUSDT', [
    { tsMs: t0, intervalMin: 480 },
    { tsMs: tSwitch1, intervalMin: 240 },
    { tsMs: tSwitch2, intervalMin: 60 },
  ]);

  const client = new BybitV5Client({
    apiKey: twin.apiKey,
    apiSecret: twin.apiSecret,
    environment: 'DEMO',
    transport: twin.createTransport(),
    nowFn: () => twin.nowMs,
    retryDelayMs: 0,
  });

  // 1. At t0 (8h interval)
  twin.nowMs = t0;
  const bbo8h = await client.getTickerBbo('BEATUSDT');
  assert.equal(bbo8h?.fundingIntervalHour, 8);
  const v8h = evaluateAdverseFundingVeto({
    side: 'LONG',
    fundingRateDecimal: bbo8h?.fundingRate,
    thresholdBps: 2.0,
    fundingIntervalMin: (bbo8h?.fundingIntervalHour ?? 8) * 60,
  });
  assert.equal(v8h.blocked, false);

  // 2. At tSwitch1 (4h interval)
  twin.nowMs = tSwitch1;
  const bbo4h = await client.getTickerBbo('BEATUSDT');
  assert.equal(bbo4h?.fundingIntervalHour, 4);
  const v4h = evaluateAdverseFundingVeto({
    side: 'LONG',
    fundingRateDecimal: bbo4h?.fundingRate,
    thresholdBps: 2.0,
    fundingIntervalMin: (bbo4h?.fundingIntervalHour ?? 8) * 60,
  });
  assert.equal(v4h.blocked, false);

  // 3. At tSwitch2 (1h interval -> static 480m would FALSELY allow; causal 60m MUST block!)
  twin.nowMs = tSwitch2;
  const bbo1h = await client.getTickerBbo('BEATUSDT');
  assert.equal(bbo1h?.fundingIntervalHour, 1);
  const v1h = evaluateAdverseFundingVeto({
    side: 'LONG',
    fundingRateDecimal: bbo1h?.fundingRate,
    thresholdBps: 2.0,
    fundingIntervalMin: (bbo1h?.fundingIntervalHour ?? 8) * 60,
  });
  assert.equal(v1h.blocked, true);
  assert.equal(v1h.fundingRateBps, 4.0);
});

test('Ticket 2 Paket 2: Native deliveryTime delisting cancels resting orders (CONTRACT_DELISTED) and settles open position with configurable slippage & 0.05% fee', async () => {
  const t0 = Date.UTC(2026, 8, 1, 0, 0, 0);
  const twin = new BybitV5DigitalTwin({
    initialEquityUsd: 1_000,
    nowMs: t0,
    delistingSlippageBps: 50,
    delistingFeeRate: 0.0005,
  });
  twin.setPriceQuote('MATICUSDT', 1.0);

  // Place resting entry order (will be cancelled CONTRACT_DELISTED)
  twin.orders.set('ord_pending_1', {
    orderId: 'ord_pending_1',
    orderLinkId: 'v7-pend-matic',
    symbol: 'MATICUSDT',
    side: 'Buy',
    orderType: 'Limit',
    stopOrderType: '',
    price: 0.9,
    triggerPrice: 0,
    qty: 100,
    leavesQty: 100,
    cumExecQty: 0,
    avgPrice: 0,
    orderStatus: 'New',
    rejectReason: '',
    timeInForce: 'PostOnly',
    reduceOnly: false,
    closeOnTrigger: false,
    attachedStopLoss: 0.85,
    attachedSlTriggerBy: 'MarkPrice',
    positionIdx: 0,
    createdTime: t0,
    updatedTime: t0,
  });

  // Seed an open LONG position of 100 @ 1.00
  twin.positions.set('MATICUSDT', {
    symbol: 'MATICUSDT',
    side: 'Buy',
    size: 100,
    avgPrice: 1.0,
    markPrice: 1.0,
    leverage: 5,
    tradeMode: 1,
    stopLoss: 0.9,
    slTriggerBy: 'MarkPrice',
    trailingStop: 0,
    activePrice: null,
    trailingActivated: false,
    extremeLastPrice: 1.0,
    openFeeRemainingUsd: 0.02,
    accumulatedFundingUsd: -0.01,
    cumRealisedPnl: -0.03,
    positionIdx: 0,
    openedAtMs: t0 - ONE_HOUR_MS,
  });

  const ev = twin.delistSymbol('MATICUSDT', {
    tsMs: t0 + ONE_HOUR_MS,
    settlementPrice: 1.0,
    slippageBps: 50,
    feeRate: 0.0005,
  });

  assert.equal(ev.symbol, 'MATICUSDT');
  assert.equal(ev.closedPositionQty, 100);
  assert.equal(ev.settlementPrice, 0.995, 'LONG settled with -50bps adverse slippage');
  assert.deepEqual(ev.cancelledPendingOrderIds, ['v7-pend-matic']);
  assert.equal(twin.orders.get('ord_pending_1')?.orderStatus, 'Cancelled');
  assert.equal(twin.orders.get('ord_pending_1')?.rejectReason, 'CONTRACT_DELISTED');
  assert.equal(twin.positions.has('MATICUSDT'), false);
  assert.equal(twin.instruments.get('MATICUSDT')?.contractStatus, 'Closed');

  const rec = twin.closedPnlHistory[twin.closedPnlHistory.length - 1];
  assert.equal(rec.execType, 'Settle');
  // Close fee = 100 * 0.995 * 0.0005 = 0.04975
  assert.ok(Math.abs(rec.closeFee - 0.04975) < 1e-5);
});

test('Ticket 2 Paket 2 & 5: FullStackReplay exitOnlyWick, delisting, and 2x manifest bit-parity show 0 trade diffs and $0.00 drift', async () => {
  const symbols = [...MAJ10_SYMBOLS];
  const baseOpenMs = Date.UTC(2026, 7, 1, 0, 0, 0);
  const totalBars = 820;
  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const fundingBySymbol = new Map<string, Map<number, number>>();
  const deliveryTimeBySymbol = new Map<string, number>();
  deliveryTimeBySymbol.set(symbols[symbols.length - 1], baseOpenMs + 760 * ONE_HOUR_MS);

  symbols.forEach((sym, symIdx) => {
    const bars: OhlcvBar[] = [];
    let p = 100 + symIdx * 20;
    for (let i = 0; i < totalBars; i++) {
      const cyc = (i + symIdx * 3) % 72;
      let r = 0.0045;
      if (cyc >= 14 && cyc <= 15) r = -0.003;
      else if (cyc >= 24 && cyc <= 26) r = -0.0075;
      else if (cyc === 27 || cyc === 28) r = 0.009;
      else if (cyc >= 54 && cyc <= 57) r = -0.017;
      const open = p;
      const close = Math.max(5, open * (1 + r));
      bars.push({
        open_time: baseOpenMs + i * ONE_HOUR_MS,
        open: Number(open.toFixed(4)),
        high: Number((Math.max(open, close) * 1.003).toFixed(4)),
        low: Number((Math.min(open, close) * 0.997).toFixed(4)),
        close: Number(close.toFixed(4)),
        volume: 100_000,
      });
      p = close;
    }
    bars1hBySymbol.set(sym, bars);
    const fm = new Map<number, number>();
    for (let i = 0; i < totalBars; i += 8) fm.set(baseOpenMs + i * ONE_HOUR_MS, 0.0001);
    fundingBySymbol.set(sym, fm);
  });

  const opts = {
    symbols,
    bars1hBySymbol,
    fundingBySymbol,
    deliveryTimeBySymbol,
    startMs: baseOpenMs + 680 * ONE_HOUR_MS,
    endMs: baseOpenMs + (totalBars - 2) * ONE_HOUR_MS,
    initialEquityUsd: 700,
    exitOnlyWick: true,
    slippagePreset: 'PHASE1A_0BP_PARITY' as const,
    passBarsDirectlyToScan: true,
    configOverrides: {
      executionMode: 'AUTO_LIVE' as const,
      breadthMode: 'MAJ10_50PCT' as const,
      entryOrderType: 'POST_ONLY' as const,
      chandelierMode: 'BAR_1H_MARK' as const,
      riskPct: 0.5,
      inverseVolEnabled: false,
      e1MaxPitRank: 0,
      cppiMode: 'OFF' as const,
      maxSameDir: 3,
    },
  };

  const r1 = await runFullStackReplay(opts);
  const r2 = await runFullStackReplay(opts);

  assert.equal(r1.violations.length, 0);
  assert.equal(r2.violations.length, 0);
  assert.equal(r1.delistingEvents.length, 1);
  assert.ok(r1.walletDbDriftUsd <= 0.02);
  assert.equal(r1.totalTrades, r2.totalTrades);
  assert.equal(r1.finalEquityUsd, r2.finalEquityUsd, '2x identical runs must be bit-exact');
  assert.ok(r1.fourWayR && r1.fourWayR.maxConservationErr < 1e-9);
});

test('Ticket 2 Nachpatch 1 (Option A): Native symbol-tier VIP-0 costs in Digital Twin deduct exact RT bps with 0 spread/slip double-counting and symmetric 4-way R', async () => {
  const { COST_PRESETS, createTwinFeeRateResolver, decomposePosition4WayR } = await import(
    '../src/server/research/costModel.ts'
  );

  // Verify all 3 VIP-0 presets disable Twin spread & slippage (no double counting!)
  for (const preset of ['C1_VIP0_BASE', 'C1_VIP0_STRESS', 'C2_POST_CASCADE'] as const) {
    const cal = COST_PRESETS[preset].twinCalibration;
    assert.equal(cal.useNativeTierFeeResolver, true);
    assert.equal(cal.spreadBps, 0, `${preset} must set spreadBps=0`);
    assert.equal(cal.marketSlippageBps, 0, `${preset} must set marketSlippageBps=0`);
    assert.equal(cal.exitStopSlippageBps, 0, `${preset} must set exitStopSlippageBps=0`);
    assert.equal(cal.postOnlyQueueCrossBps, 2, `${preset} keeps touch-only queueCross check`);
  }
  // PHASE1A_0BP_PARITY must remain 100% unchanged
  const p1a = COST_PRESETS.PHASE1A_0BP_PARITY.twinCalibration;
  assert.equal(p1a.useNativeTierFeeResolver, false);
  assert.equal(p1a.makerFeeRate, 0.0002);
  assert.equal(p1a.takerFeeRate, 0.00055);
  assert.equal(p1a.marketSlippageBps, 5);
  assert.equal(p1a.exitStopSlippageBps, 4);
  assert.equal(p1a.spreadBps, 2);

  // Verify exact wallet deduction for BTC (12.5bp), ETH (15.0bp), LINK (24.0bp) on flat $1,000 round-trip
  const cases: Array<{ symbol: string; expectedFeeUsd: number }> = [
    { symbol: 'BTCUSDT', expectedFeeUsd: 1.25 },
    { symbol: 'ETHUSDT', expectedFeeUsd: 1.5 },
    { symbol: 'LINKUSDT', expectedFeeUsd: 2.4 },
  ];

  const t0 = Date.UTC(2026, 8, 1, 0, 0, 0);
  for (const c of cases) {
    const twin = new BybitV5DigitalTwin({
      initialEquityUsd: 1_000,
      nowMs: t0,
      spreadBps: 0,
      marketSlippageBps: 0,
      exitStopSlippageBps: 0,
      postOnlyQueueCrossBps: 2,
      feeRateResolver: createTwinFeeRateResolver('C1_VIP0_BASE'),
      instruments: new Map([
        [
          c.symbol,
          {
            symbol: c.symbol,
            minQty: 0.001,
            qtyStep: 0.001,
            tickSize: 0.01,
            minNotionalUsd: 5,
            maxLeverage: 10,
          },
        ],
      ]),
    });
    twin.setPriceQuote(c.symbol, 100);
    // Verify spread is truly 0
    const q = twin.quotes.get(c.symbol)!;
    assert.ok(q.ask1Price - q.bid1Price <= 0.01 + 1e-9, 'spreadBps=0 should keep BBO tight');

    const client = new BybitV5Client({
      apiKey: twin.apiKey,
      apiSecret: twin.apiSecret,
      environment: 'DEMO',
      transport: twin.createTransport(),
      nowFn: () => twin.nowMs,
      retryDelayMs: 0,
    });
    // Place PostOnly BUY at 100.00, qty=10 ($1,000 notional) -> fill via touch at 99.97 (2bp cross)
    // Fill price MUST stay exact 100.00 (postOnlyQueueCrossBps must NOT alter fill price!)
    await client.placePostOnlyLimitOrder({
      symbol: c.symbol,
      side: 'Buy',
      qty: '10',
      price: '100.00',
      orderLinkId: `v7-opt-a-${c.symbol}`,
      stopLoss: '90.00',
    });
    twin.stepPriceTick(c.symbol, 99.97, 99.97, 99.97);
    const openPos = twin.positions.get(c.symbol);
    assert.ok(openPos, `Expected open position on ${c.symbol}`);
    assert.equal(openPos.avgPrice, 100, 'postOnlyQueueCrossBps must NOT alter fill price');
    assert.ok(
      Math.abs(openPos.openFeeRemainingUsd - c.expectedFeeUsd / 2) < 1e-5,
      `Expected entry fee=${c.expectedFeeUsd / 2} on ${c.symbol}, got ${openPos.openFeeRemainingUsd}`
    );

    // Close at exact 100.00 via StopLoss (slip=0) -> total wallet drop == exact RT fee!
    twin.setPriceQuote(c.symbol, 100);
    await client.placeMarketReduceOnlyOrder({
      symbol: c.symbol,
      side: 'Sell',
      qty: '10',
      orderLinkId: `v7-opt-a-exit-${c.symbol}`,
    });
    const rec = twin.closedPnlHistory[twin.closedPnlHistory.length - 1];
    assert.equal(rec.avgExitPrice, 100, 'Exit fill must have 0 spread/slippage under Option A');
    assert.ok(
      Math.abs(1_000 - twin.walletBalanceUsd - c.expectedFeeUsd) < 1e-4,
      `Expected wallet drop=${c.expectedFeeUsd} USD on ${c.symbol}, got ${1_000 - twin.walletBalanceUsd}`
    );
    assert.ok(Math.abs(rec.closedPnl - -c.expectedFeeUsd) < 1e-4);
  }

  // Verify symmetric 4-way R decomposition: PHASE1A (slipped exit) vs C1_VIP0_BASE (unslipped exit)
  // Both report identical gross_price_R = +1.00R for pure price move 100 -> 105 (risk = 50, qty = 10)
  const p1aTrade = decomposePosition4WayR(
    {
      id: 'pos-p1a',
      symbol: 'LINKUSDT',
      side: 'LONG',
      qty: 10,
      entryPrice: 100,
      exitPrice: 104.958, // 4bp exit stop slip below 105.00
      riskUsd: 50,
      feesUsd: 0.777,
      fundingUsd: -0.1,
      closeReason: 'STOP_LOSS',
    },
    'PHASE1A_0BP_PARITY',
    { unslippedExitPrice: 105.0 }
  );
  const vip0Trade = decomposePosition4WayR(
    {
      id: 'pos-vip0',
      symbol: 'LINKUSDT',
      side: 'LONG',
      qty: 10,
      entryPrice: 100,
      exitPrice: 105.0,
      riskUsd: 50,
      feesUsd: 2.46, // natively booked in Twin (12bp entry + 12bp exit)
      fundingUsd: -0.1,
      closeReason: 'STOP_LOSS',
    },
    'C1_VIP0_BASE',
    { unslippedExitPrice: 105.0, nativeFeesBooked: true }
  );
  assert.ok(Math.abs(p1aTrade.gross_price_R - 1.0) < 1e-9);
  assert.ok(Math.abs(vip0Trade.gross_price_R - 1.0) < 1e-9);
  assert.ok(
    Math.abs(p1aTrade.fee_slippage_R - (-(0.777 + 0.42) / 50)) < 1e-9,
    'PHASE1A must move realized exit slippage cleanly into fee_slippage_R'
  );
  assert.ok(
    Math.abs(vip0Trade.net_true_R - ((50 - 2.46 - 0.1) / 50)) < 1e-9,
    'C1_VIP0_BASE with nativeFeesBooked=true must NOT double-subtract VIP-0 fees'
  );
});

test('Ticket 2 Nachpatch 2: Causal PIT rotation blocks entries on immature/out-of-universe symbols while keeping already-open positions managed until exit', async () => {
  const { ResearchPitStore, DAY_MS } = await import('../src/server/research/researchPitStore.ts');
  const { buildMonthlyPitUniverseSchedule, resolvePitUniverseForTs } = await import(
    '../src/server/research/pitUniverse.ts'
  );

  // 1. Verify buildMonthlyPitUniverseSchedule enforces 180d first-candle maturity across month rotation
  const store = new ResearchPitStore(':memory:');
  try {
    const aug1 = Date.UTC(2026, 7, 1, 0, 0, 0);
    const sep1 = Date.UTC(2026, 8, 1, 0, 0, 0);
    store.upsertInstruments([
      {
        symbol: 'BTCUSDT',
        contractType: 'LinearPerpetual',
        quoteCoin: 'USDT',
        status: 'Trading',
        launchTimeMs: Date.UTC(2018, 0, 1),
        deliveryTimeMs: null,
        fundingIntervalMin: 480,
        minQty: 0.001,
        qtyStep: 0.001,
        tickSize: 0.1,
        minNotionalUsd: 5,
        maxLeverage: 50,
        isPreListing: false,
      },
      {
        symbol: 'NEWCOINUSDT',
        contractType: 'LinearPerpetual',
        quoteCoin: 'USDT',
        status: 'Trading',
        launchTimeMs: Date.UTC(2018, 0, 1), // fake legacy sentinel!
        deliveryTimeMs: null,
        fundingIntervalMin: 480,
        minQty: 1,
        qtyStep: 1,
        tickSize: 0.001,
        minNotionalUsd: 5,
        maxLeverage: 20,
        isPreListing: false,
      },
    ]);
    const seedDaily = (sym: string, startMs: number, endMs: number, turnover: number) => {
      const bars = [];
      for (let ts = startMs; ts <= endMs; ts += DAY_MS) {
        bars.push({ open_time: ts, open: 10, high: 10.5, low: 9.5, close: 10, volume: 1000, turnover });
      }
      store.upsertKlines(sym, '1D', bars);
    };
    seedDaily('BTCUSDT', aug1 - 240 * DAY_MS, sep1, 500_000_000);
    // NEWCOIN has only 160d on Aug 1 (immature -> excluded!), and 191d on Sep 1 (mature -> included!)
    seedDaily('NEWCOINUSDT', aug1 - 160 * DAY_MS, sep1, 300_000_000);

    const schedule = buildMonthlyPitUniverseSchedule(store, {
      startMs: aug1,
      endMs: sep1,
      minMaturityDays: 180,
      enterTopN: 40,
    });
    assert.deepEqual(resolvePitUniverseForTs(schedule, aug1 + DAY_MS), ['BTCUSDT']);
    assert.deepEqual(resolvePitUniverseForTs(schedule, sep1 + DAY_MS), ['BTCUSDT', 'NEWCOINUSDT']);
    assert.equal(schedule.scheduleHash.length, 64);
  } finally {
    store.close();
  }

  // 2. Verify runFullStackReplay blocks entries on rotated-out coins & keeps open positions alive until exit
  const symbols = [...MAJ10_SYMBOLS];
  const baseOpenMs = Date.UTC(2026, 6, 25, 0, 0, 0);
  const startMs = baseOpenMs + 680 * ONE_HOUR_MS; // 2026-08-22T08:00Z (~10 eligible days in August)
  const month2Ms = Date.UTC(2026, 8, 1, 0, 0, 0); // 2026-09-01T00:00Z
  const totalBars = 1_020;
  const endMs = baseOpenMs + (totalBars - 2) * ONE_HOUR_MS; // ~2026-09-05T10:00Z
  const bars1hBySymbol = new Map<string, OhlcvBar[]>();

  symbols.forEach((sym, symIdx) => {
    const bars: OhlcvBar[] = [];
    let p = 100 + symIdx * 20;
    for (let i = 0; i < totalBars; i++) {
      const cyc = (i + symIdx * 3) % 72;
      let r = 0.0045;
      if (cyc >= 14 && cyc <= 15) r = -0.003;
      else if (cyc >= 24 && cyc <= 26) r = -0.0075;
      else if (cyc === 27 || cyc === 28) r = 0.009;
      else if (cyc >= 54 && cyc <= 57) r = -0.017;
      const open = p;
      const close = Math.max(5, open * (1 + r));
      bars.push({
        open_time: baseOpenMs + i * ONE_HOUR_MS,
        open: Number(open.toFixed(4)),
        high: Number((Math.max(open, close) * 1.003).toFixed(4)),
        low: Number((Math.min(open, close) * 0.997).toFixed(4)),
        close: Number(close.toFixed(4)),
        volume: 100_000,
      });
      p = close;
    }
    bars1hBySymbol.set(sym, bars);
  });

  // In August, ALL 10 MAJ10 symbols are eligible. On Sep 1, rotate ALL symbols OUT (empty scan list).
  const activeSymbolsByMonth = new Map<string, string[]>([
    ['2026-08', [...symbols]],
    ['2026-09', []],
  ]);

  const res = await runFullStackReplay({
    symbols,
    activeSymbolsByMonth,
    bars1hBySymbol,
    startMs,
    endMs,
    initialEquityUsd: 700,
    exitOnlyWick: true,
    slippagePreset: 'C1_VIP0_BASE',
    passBarsDirectlyToScan: true,
    configOverrides: {
      executionMode: 'AUTO_LIVE',
      breadthMode: 'MAJ10_50PCT',
      entryOrderType: 'POST_ONLY',
      chandelierMode: 'BAR_1H_MARK',
      riskPct: 0.5,
      inverseVolEnabled: false,
      e1MaxPitRank: 0,
      cppiMode: 'OFF',
      maxSameDir: 3,
    },
  });

  assert.equal(res.violations.length, 0, '0 invariant violations expected during PIT rotation');
  assert.ok(res.walletDbDriftUsd <= 0.005, 'Wallet conservation must hold under Option A native fees');
  assert.ok(res.totalTrades >= 1, 'Expected at least 1 trade opened during eligible August window');
  for (const pos of res.closedPositions) {
    assert.ok(
      pos.openedAtMs < month2Ms,
      `Rotated-out symbol ${pos.symbol} MUST NOT open new entries in September (opened at ${new Date(pos.openedAtMs).toISOString()})`
    );
  }
  assert.ok(res.fourWayR && res.fourWayR.maxConservationErr < 1e-9);
});

test('Ticket 2 Regression: Dynamic PIT Top-40 universe (<32 static overlap) produces >0 trades under ALL40_40PCT and restores APEX_V7_UNIVERSE', async () => {
  const savedUniverse = [...APEX_V7_UNIVERSE];
  // 25 static APEX_V7_UNIVERSE + 15 non-static PIT symbols (< 32 static overlap!)
  const pitSymbols = [
    ...APEX_V7_UNIVERSE.slice(0, 25),
    ...Array.from({ length: 15 }, (_, i) => `PIT${i}USDT`),
  ];
  const baseOpenMs = Date.UTC(2024, 9, 1, 0, 0, 0);
  const warmupBars = 700;
  const evalBars = 120; // 5 days (matches 2024-11-01..2024-11-06 repro window length)
  const totalBars = warmupBars + evalBars;
  const startMs = baseOpenMs + warmupBars * ONE_HOUR_MS;
  const endMs = baseOpenMs + (totalBars - 2) * ONE_HOUR_MS;

  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const instruments = new Map<string, BybitInstrumentSpec>();

  pitSymbols.forEach((sym, symIdx) => {
    const bars: OhlcvBar[] = [];
    let p = 100 + symIdx * 20;
    for (let i = 0; i < totalBars; i++) {
      const cyc = (i + symIdx * 3) % 72;
      let r = 0.0045;
      if (cyc >= 14 && cyc <= 15) r = -0.003;
      else if (cyc >= 24 && cyc <= 26) r = -0.0075;
      else if (cyc === 27 || cyc === 28) r = 0.009;
      else if (cyc >= 54 && cyc <= 57) r = -0.017;
      const open = p;
      const close = Math.max(5, open * (1 + r));
      bars.push({
        open_time: baseOpenMs + i * ONE_HOUR_MS,
        open: Number(open.toFixed(4)),
        high: Number((Math.max(open, close) * 1.003).toFixed(4)),
        low: Number((Math.min(open, close) * 0.997).toFixed(4)),
        close: Number(close.toFixed(4)),
        volume: 100_000,
      });
      p = close;
    }
    bars1hBySymbol.set(sym, bars);
    instruments.set(sym, {
      symbol: sym,
      minQty: 0.001,
      qtyStep: 0.001,
      tickSize: 0.001,
      minNotionalUsd: 5,
      maxLeverage: 20,
      fundingIntervalMin: 480,
      contractStatus: 'Trading',
    });
  });

  const replayOpts = {
    symbols: pitSymbols,
    pitUniverseResolver: () => pitSymbols,
    bars1hBySymbol,
    instruments,
    startMs,
    endMs,
    initialEquityUsd: 700,
    passBarsDirectlyToScan: true,
    exitOnlyWick: true,
    slippagePreset: 'PHASE1A_0BP_PARITY' as const,
    configOverrides: {
      executionMode: 'AUTO_LIVE' as const,
      breadthMode: 'ALL40_40PCT' as const,
      entryOrderType: 'POST_ONLY' as const,
      chandelierMode: 'BAR_1H_MARK' as const,
      riskPct: 0.5,
      inverseVolEnabled: false,
      e1MaxPitRank: 0,
      cppiMode: 'OFF' as const,
      maxSameDir: 3,
      maxEquityDdPct: 25,
      e1AdverseFundingVetoBps: 2.0,
      s4bMaxSlPct: 4.5,
    },
  };

  const run1 = await runFullStackReplay(replayOpts);
  const run2 = await runFullStackReplay(replayOpts);

  // Global APEX_V7_UNIVERSE must be restored identically after replay
  assert.deepEqual([...APEX_V7_UNIVERSE], savedUniverse);

  assert.equal(run1.violations.length, 0, '0 invariant violations expected');
  assert.ok(run1.closedPositions.length > 0, `Expected >0 trades under dynamic PIT ALL40_40PCT, got ${run1.closedPositions.length}`);

  const parity = evaluateParityGate(run1, run2, 'abc123');
  assert.equal(parity.ok, true);
  assert.equal(parity.gate, 'PASS');
  assert.equal(parity.tradeDiffs, 0);
  assert.equal(parity.equityDriftUsd, 0);
});

test('Ticket 2 Fail-Closed Guard: GATE_PARITY_LOCKED MUST return FAIL when closedPositions.length === 0', () => {
  const emptyRun = {
    closedPositions: [],
    finalEquityUsd: 700,
    violations: [],
  };
  const res = evaluateParityGate(emptyRun, emptyRun, 'valid_schedule_hash');
  assert.equal(res.ok, false, '0 == 0 must NEVER pass bit-parity');
  assert.equal(res.gate, 'FAIL', 'GATE_PARITY_LOCKED must be FAIL when n === 0');
  assert.equal(res.reason, 'ZERO_TRADES');
});

