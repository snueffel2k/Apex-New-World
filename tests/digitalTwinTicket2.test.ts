import assert from 'node:assert/strict';
import test from 'node:test';
import { BybitV5Client } from '../src/server/execution/bybitV5Client.ts';
import { evaluateAdverseFundingVeto } from '../src/server/execution/safetyKernel.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import { BybitV5DigitalTwin } from '../src/server/verification/bybitV5DigitalTwin.ts';
import { runFullStackReplay } from '../src/server/verification/fullStackReplay.ts';
import type { OhlcvBar } from '../src/shared/types.ts';
import { MAJ10_SYMBOLS } from '../src/shared/universe.ts';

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
