import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  aggregateUtcDayFrom1h,
  computeCausal24hFunding,
  computeDonchianHighPrior,
  computeWilderAtrSeries,
} from '../lib/aggregation.ts';
import {
  assertFourWayUsdConservation,
  computeLongFundingUsd,
  evaluateWorstCaseIntrabarSl,
  floorToStep,
  getTakerCostSchedule,
  settleLongTrade,
  sizeLongPosition,
} from '../lib/execution.ts';
import {
  computeP0AComparison,
  evaluateDiscoveryGates1500,
  loadP0ADailyDump,
  parseP0ADailyDump,
} from '../lib/metrics.ts';
import {
  assertDiscoveryPreconditions,
  assertHoldoutLock,
  loadFundingBounded,
  loadInstruments,
  loadKlinesBounded,
  runDryRunSchema,
  verifyPitDatabaseSchema,
} from '../lib/pitLoader.ts';
import { runStrategySimulation } from '../lib/strategies.ts';
import { resolveTargetStrategies } from '../run_s2_discovery.ts';
import {
  DAY_MS,
  DISCOVERY_END_MS,
  HOLDOUT_START_MS,
  ONE_HOUR_MS,
  type Bar1h,
  type DailyEquityPoint,
  type FundingEvent,
  type InstrumentSpec,
  type RunMetrics,
} from '../lib/types.ts';

function makeSpec(overrides?: Partial<InstrumentSpec>): InstrumentSpec {
  return {
    symbol: 'BTCUSDT',
    contractType: 'LinearPerpetual',
    quoteCoin: 'USDT',
    status: 'Trading',
    deliveryTimeMs: null,
    fundingIntervalMin: 480,
    minQty: 0.001,
    qtyStep: 0.001,
    tickSize: 0.1,
    minNotionalUsd: 5,
    maxLeverage: 50,
    ...overrides,
  };
}

function make1hDayBars(
  dayStartMs: number,
  opts?: {
    hours?: number[];
    basePrice?: number;
    highOffset?: number;
    lowOffset?: number;
    closeOffset?: number;
    volume?: number;
  }
): Bar1h[] {
  const hours = opts?.hours ?? Array.from({ length: 24 }, (_, i) => i);
  const base = opts?.basePrice ?? 100;
  const hiOff = opts?.highOffset ?? 2;
  const loOff = opts?.lowOffset ?? 2;
  const clOff = opts?.closeOffset ?? 0;
  const vol = opts?.volume ?? 10;

  return hours.map((h) => {
    const open = base;
    const close = base + clOff;
    const high = Math.max(open, close) + hiOff;
    const low = Math.min(open, close) - loOff;
    return {
      open_time: dayStartMs + h * ONE_HOUR_MS,
      open,
      high,
      low,
      close,
      volume: vol,
      turnover: vol * close,
    };
  });
}

describe('Phase 3 S2 Invariants (14 Deterministic Tests)', () => {
  it('1. 1D-Aggregation (Valid): 24 closed 1h bars -> exact O/H/L/C/V; 22 bars incl. 23:00 -> VALID', () => {
    const day0 = Date.UTC(2023, 0, 1, 0, 0, 0);
    const bars24: Bar1h[] = Array.from({ length: 24 }, (_, h) => ({
      open_time: day0 + h * ONE_HOUR_MS,
      open: 100 + h,
      high: 105 + h,
      low: 95 + h,
      close: 101 + h,
      volume: 10 + h,
      turnover: (10 + h) * (101 + h),
    }));

    const d24 = aggregateUtcDayFrom1h(bars24, day0, day0 + DAY_MS);
    assert.equal(d24.valid, true);
    assert.equal(d24.barCount, 24);
    assert.equal(d24.open, 100);
    assert.equal(d24.high, 105 + 23);
    assert.equal(d24.low, 95);
    assert.equal(d24.close, 101 + 23);
    assert.equal(d24.volume, bars24.reduce((s, b) => s + b.volume, 0));

    // 22 bars missing hours 0 and 1, but including 23:00 bar -> VALID
    const bars22 = bars24.filter((b) => b.open_time >= day0 + 2 * ONE_HOUR_MS);
    const d22 = aggregateUtcDayFrom1h(bars22, day0, day0 + DAY_MS);
    assert.equal(d22.valid, true);
    assert.equal(d22.barCount, 22);
    assert.equal(d22.open, 102);
    assert.equal(d22.close, 101 + 23);
  });

  it('2. 1D-Aggregation (Fail-Closed): 21 bars, stale-close (no 23:00), future causality, high<low / NaN -> INVALID', () => {
    const day0 = Date.UTC(2023, 0, 1, 0, 0, 0);

    // 21 bars -> INVALID
    const bars21 = make1hDayBars(day0, {
      hours: Array.from({ length: 21 }, (_, i) => i + 3),
    });
    assert.equal(aggregateUtcDayFrom1h(bars21, day0, day0 + DAY_MS).valid, false);

    // 23 bars without 23:00 bar (stale close) -> INVALID
    const bars23NoClose = make1hDayBars(day0, {
      hours: Array.from({ length: 23 }, (_, i) => i),
    });
    assert.equal(aggregateUtcDayFrom1h(bars23NoClose, day0, day0 + DAY_MS).valid, false);

    // Causality: asOfMs = day0 + 23*ONE_HOUR_MS excludes 23:00 bar (open_time + 1h > asOfMs) -> INVALID
    const bars24 = make1hDayBars(day0);
    const resEarly = aggregateUtcDayFrom1h(bars24, day0, day0 + 23 * ONE_HOUR_MS);
    assert.equal(resEarly.valid, false);
    assert.equal(resEarly.barCount, 23);

    // high < low -> INVALID
    const badHL = make1hDayBars(day0);
    badHL[10] = { ...badHL[10], high: 90, low: 110 };
    assert.equal(aggregateUtcDayFrom1h(badHL, day0, day0 + DAY_MS).valid, false);

    // NaN -> INVALID
    const badNaN = make1hDayBars(day0);
    badNaN[5] = { ...badNaN[5], close: Number.NaN };
    assert.equal(aggregateUtcDayFrom1h(badNaN, day0, day0 + DAY_MS).valid, false);
  });

  it('3. Donchian & Wilder-ATR Causality: DC_HIGH_20(D) excludes day D; < 21 valid 1D bars -> no signal', () => {
    const bars = Array.from({ length: 21 }, (_, i) => ({
      dayStartMs: Date.UTC(2023, 0, 1) + i * DAY_MS,
      valid: true,
      barCount: 24,
      open: 100,
      high: i === 20 ? 500 : 110 + i, // day 20 has huge spike 500
      low: 95,
      close: i === 20 ? 200 : 105,
      volume: 100,
      turnover: 10_000,
    }));

    // At idx = 19 (only 20 bars total, 19 prior) -> null
    assert.equal(computeDonchianHighPrior(bars, 19, 20), null);

    // At idx = 20 (21st bar) -> max(high[0..19]) = 129, strictly excluding day 20's high=500!
    const dcHigh20 = computeDonchianHighPrior(bars, 20, 20);
    assert.equal(dcHigh20, 129);
    assert.ok(bars[20].close > dcHigh20!);

    // Wilder ATR(14): indices 0..13 are null, index 14 is SMA(TR[1..14])
    const atr = computeWilderAtrSeries(bars, 14);
    for (let i = 0; i < 14; i++) assert.equal(atr[i], null);
    assert.ok(atr[14] !== null && atr[14] > 0);

    // Full S2-A simulation with only 20 valid 1D days produces 0 trades (warmup fail-closed)
    const startMs = Date.UTC(2023, 0, 1, 0, 0, 0);
    const bars1h: Bar1h[] = [];
    for (let d = 0; d < 20; d++) {
      bars1h.push(
        ...make1hDayBars(startMs + d * DAY_MS, {
          basePrice: d === 19 ? 200 : 100,
          highOffset: 4,
          lowOffset: 4,
        })
      );
    }
    const sim = runStrategySimulation({
      strategyId: 'S2A_DONCHIAN20_LONG_V1',
      costPreset: 'T1_VIP0_BASE',
      entryFillMode: 'OPEN',
      initialEquityUsd: 1500,
      startMs,
      endMs: startMs + 20 * DAY_MS,
      bars1hBySymbol: new Map([['BTCUSDT', bars1h]]),
      fundingBySymbol: new Map([['BTCUSDT', []]]),
      specsBySymbol: new Map([['BTCUSDT', makeSpec()]]),
      pitRankByMonth: new Map([['2023-01', new Map([['BTCUSDT', 1]])]]),
      bootstrapIterations: 50,
    });
    assert.equal(sim.trades.length, 0);
  });

  it('4. Causal 24h-Funding Summation: mixed 8h/4h/1h, exact boundaries, < 2 settlements -> REJECT_MISSING_FUNDING', () => {
    const asOfMs = Date.UTC(2023, 2, 10, 12, 0, 0);
    const events: FundingEvent[] = [
      { tsMs: asOfMs - DAY_MS, fundingRate: -0.005 }, // exact lower boundary -> EXCLUDED
      { tsMs: asOfMs - 16 * ONE_HOUR_MS, fundingRate: -0.0004 }, // 8h
      { tsMs: asOfMs - 4 * ONE_HOUR_MS, fundingRate: -0.0005 }, // 4h
      { tsMs: asOfMs, fundingRate: -0.0002 }, // exact upper boundary -> INCLUDED
      { tsMs: asOfMs + 1, fundingRate: -0.009 }, // future +1ms -> EXCLUDED
    ];

    const res = computeCausal24hFunding(events, asOfMs);
    assert.equal(res.valid, true);
    assert.equal(res.count, 3);
    assert.ok(Math.abs(res.cumFund24h - -0.0011) < 1e-12);
    assert.equal(res.lastFundingRate, -0.0002);

    // < 2 settlements -> REJECT_MISSING_FUNDING
    const onlyOne = computeCausal24hFunding(
      [{ tsMs: asOfMs - DAY_MS, fundingRate: -0.001 }, { tsMs: asOfMs, fundingRate: -0.001 }],
      asOfMs
    );
    assert.equal(onlyOne.valid, false);
    assert.equal(onlyOne.rejectCode, 'REJECT_MISSING_FUNDING');
  });

  it('5. Lot-Quantization & P4-Guard: float-safe floor, minQty/minNotional/0.60 risk ratio, Portfolio-R vs Trade-R', () => {
    // Float-safe floor without IEEE-754 artefacts
    assert.equal(floorToStep(0.3, 0.1), 0.3);
    assert.equal(floorToStep(0.007, 0.001), 0.007);
    assert.equal(floorToStep(29.99, 10), 20);
    assert.equal(floorToStep(30.0, 10), 30);

    // Underfill 0.59 -> REJECT_LOT_RISK_UNDERFILL
    // targetRisk = 0.005 * 1000 = $5.00, stopDist = $2.95, rawQty = 1.6949 -> step=1 -> qty=1 -> actualRisk=$2.95 -> ratio = 0.59
    const reject59 = sizeLongPosition({
      equityAtEntryUsd: 1000,
      entryRefPrice: 100,
      initialStopPrice: 97.05,
      spec: makeSpec({ minQty: 1, qtyStep: 1, minNotionalUsd: 5 }),
      currentOpenNotionalUsd: 0,
    });
    assert.equal(reject59.accepted, false);
    assert.equal(reject59.rejectCode, 'REJECT_LOT_RISK_UNDERFILL');

    // Fill 0.60 -> ACCEPTED
    // targetRisk = $5.00, stopDist = $3.00, rawQty = 1.6667 -> step=1 -> qty=1 -> actualRisk=$3.00 -> ratio = 0.60
    const accept60 = sizeLongPosition({
      equityAtEntryUsd: 1000,
      entryRefPrice: 100,
      initialStopPrice: 97.0,
      spec: makeSpec({ minQty: 1, qtyStep: 1, minNotionalUsd: 5 }),
      currentOpenNotionalUsd: 0,
    });
    assert.equal(accept60.accepted, true);
    assert.equal(accept60.qty, 1);
    assert.ok(Math.abs(accept60.riskFillRatio - 0.6) < 1e-12);

    // minQty reject
    const rejectMinQty = sizeLongPosition({
      equityAtEntryUsd: 100,
      entryRefPrice: 1000,
      initialStopPrice: 900,
      spec: makeSpec({ minQty: 0.01, qtyStep: 0.001, minNotionalUsd: 5 }),
      currentOpenNotionalUsd: 0,
    });
    assert.equal(rejectMinQty.accepted, false);
    assert.equal(rejectMinQty.rejectCode, 'REJECT_LOT_MIN_QTY');

    // minNotional reject
    const rejectMinNotional = sizeLongPosition({
      equityAtEntryUsd: 100,
      entryRefPrice: 10,
      initialStopPrice: 8,
      spec: makeSpec({ minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5 }),
      currentOpenNotionalUsd: 0,
    });
    assert.equal(rejectMinNotional.accepted, false);
    assert.equal(rejectMinNotional.rejectCode, 'REJECT_LOT_MIN_NOTIONAL');

    // Dual-R separation: Portfolio-R = pnl / targetRiskUsd, Trade-R = pnl / actualRiskUsd
    const trade = settleLongTrade({
      tradeId: 1,
      strategyId: 'S2A_DONCHIAN20_LONG_V1',
      symbol: 'BTCUSDT',
      pitRank: 1,
      signalTsMs: 0,
      entryFillTsMs: ONE_HOUR_MS,
      exitFillTsMs: 2 * ONE_HOUR_MS,
      qty: 1,
      entryRefPrice: 100,
      entryFillPrice: 100,
      initialStopPrice: 97,
      exitRefPrice: 106,
      exitFillPrice: 106,
      exitReason: 'SIGNAL_EXIT',
      feeBps: 0,
      fundingUsd: 0,
      targetRiskUsd: 5.0,
      actualRiskUsd: 3.0,
      equityBeforeUsd: 1000,
    });
    assert.ok(Math.abs(trade.portfolioR - 1.2) < 1e-12); // 6 / 5
    assert.ok(Math.abs(trade.tradeR - 2.0) < 1e-12); // 6 / 3
  });

  it('6. Real 4-Way USD Conservation: reconciles true realisedPnlUsd incl. negative funding income; throws on drift', () => {
    const t0 = Date.UTC(2023, 3, 1, 0, 0, 0);
    const fundingUsd = computeLongFundingUsd({
      qty: 2,
      entryFillTsMs: t0,
      exitFillTsMs: t0 + 8 * ONE_HOUR_MS,
      fundingEvents: [
        { tsMs: t0, fundingRate: -0.01 }, // excluded (must be > entryFillTsMs)
        { tsMs: t0 + 8 * ONE_HOUR_MS, fundingRate: -0.002 }, // included -> LONG receives +$0.40 at px=100
      ],
      resolveSettlementPrice: () => 100,
    });
    assert.ok(Math.abs(fundingUsd - 0.4) < 1e-12);

    const costs = getTakerCostSchedule('T1_VIP0_BASE', 1);
    const trade = settleLongTrade({
      tradeId: 1,
      strategyId: 'S2B_NEGFUND_SQUEEZE_V1',
      symbol: 'ETHUSDT',
      pitRank: 2,
      signalTsMs: t0,
      entryFillTsMs: t0,
      exitFillTsMs: t0 + 8 * ONE_HOUR_MS,
      qty: 2,
      entryRefPrice: 100,
      entryFillPrice: 100 * (1 + costs.entrySlipBps / 10_000),
      initialStopPrice: 95,
      exitRefPrice: 105,
      exitFillPrice: 105 * (1 - costs.exitSlipBps / 10_000),
      exitReason: 'SIGNAL_EXIT',
      feeBps: costs.feeBps,
      fundingUsd,
      targetRiskUsd: 10,
      actualRiskUsd: 10,
      equityBeforeUsd: 1500,
    });
    assert.ok(trade.conservationErrUsd <= 1e-12);
    assert.ok(trade.fundingUsd > 0);

    // Artificially injected drift must throw
    assert.throws(
      () =>
        assertFourWayUsdConservation({
          grossUsd: 10,
          feeSlipUsd: -0.5,
          fundingUsd: 0.4,
          realisedPnlUsd: 9.899, // 0.001 drift > 1e-6
        }),
      /FOUR_WAY_USD_CONSERVATION_VIOLATION/
    );
  });

  it('7. Worst-Case Intrabar SL: normal hit, gap-through, and same-bar entry+SL collision', () => {
    const slSlipBps = 8.0; // T1 Top-15

    // Normal hit: bar.open > stopPrice >= bar.low -> stopPrice * (1 - slSlip)
    const normal = evaluateWorstCaseIntrabarSl({ open: 100, low: 94 }, 95, slSlipBps);
    assert.equal(normal.triggered, true);
    assert.equal(normal.isGapThrough, false);
    assert.equal(normal.exitRefPrice, 95);
    assert.ok(Math.abs(normal.exitFillPrice - 95 * (1 - 0.0008)) < 1e-12);

    // Gap-through: bar.open < stopPrice -> bar.open * (1 - slSlip)
    const gap = evaluateWorstCaseIntrabarSl({ open: 90, low: 88 }, 95, slSlipBps);
    assert.equal(gap.triggered, true);
    assert.equal(gap.isGapThrough, true);
    assert.equal(gap.exitRefPrice, 90);
    assert.ok(Math.abs(gap.exitFillPrice - 90 * (1 - 0.0008)) < 1e-12);

    // Same-Bar Collision in simulation: entry bar itself has low <= stopPrice -> SL wins immediately on entry bar
    const startMs = Date.UTC(2023, 0, 1, 0, 0, 0);
    const bars1h: Bar1h[] = [];
    for (let d = 0; d < 22; d++) {
      const dayMs = startMs + d * DAY_MS;
      if (d < 20) {
        bars1h.push(...make1hDayBars(dayMs, { basePrice: 100, highOffset: 2, lowOffset: 2 }));
      } else if (d === 20) {
        // Breakout day D (21st valid day): Close = 110 > DC_HIGH_20 (102), ATR ~ 4 -> 2.5*ATR = 10 -> slDistPct = 9.09% in [2.5%, 18%]
        bars1h.push(...make1hDayBars(dayMs, { basePrice: 110, highOffset: 2, lowOffset: 2 }));
      } else {
        // Day 21: First hour bar (entry bar!) opens at 110, plunges to 90 (below SL ~ 100), rallies to 130!
        const entryDayBars = make1hDayBars(dayMs, { basePrice: 120, highOffset: 2, lowOffset: 2 });
        entryDayBars[0] = {
          open_time: dayMs,
          open: 110,
          high: 130,
          low: 90,
          close: 125,
          volume: 100,
          turnover: 12500,
        };
        bars1h.push(...entryDayBars);
      }
    }

    const sim = runStrategySimulation({
      strategyId: 'S2A_DONCHIAN20_LONG_V1',
      costPreset: 'T1_VIP0_BASE',
      entryFillMode: 'OPEN',
      initialEquityUsd: 1500,
      startMs,
      endMs: startMs + 22 * DAY_MS,
      bars1hBySymbol: new Map([['BTCUSDT', bars1h]]),
      fundingBySymbol: new Map([['BTCUSDT', []]]),
      specsBySymbol: new Map([['BTCUSDT', makeSpec()]]),
      pitRankByMonth: new Map([['2023-01', new Map([['BTCUSDT', 1]])]]),
      bootstrapIterations: 50,
    });
    assert.equal(sim.trades.length, 1);
    assert.equal(sim.trades[0].exitReason, 'HARDWARE_SL');
    assert.equal(sim.trades[0].entryFillTsMs, sim.trades[0].exitFillTsMs);
  });

  it('8. Delisting-Guard: data ends while position open -> CONTRACT_DELISTED at last valid close minus slSlip', () => {
    const startMs = Date.UTC(2023, 0, 1, 0, 0, 0);
    const delistBars: Bar1h[] = [];
    const anchorBars: Bar1h[] = [];

    for (let d = 0; d < 25; d++) {
      const dayMs = startMs + d * DAY_MS;
      // Anchor symbol keeps running through day 24 so timeline continues past delist
      anchorBars.push(...make1hDayBars(dayMs, { basePrice: 50, highOffset: 0.5, lowOffset: 0.5 }));

      if (d < 20) {
        delistBars.push(...make1hDayBars(dayMs, { basePrice: 100, highOffset: 2, lowOffset: 2 }));
      } else if (d === 20) {
        delistBars.push(...make1hDayBars(dayMs, { basePrice: 110, highOffset: 2, lowOffset: 2 }));
      } else if (d === 21) {
        // Position opens at day 21 00:00, then symbol data stops after 5 hours (delisted)
        delistBars.push(
          ...make1hDayBars(dayMs, {
            hours: [0, 1, 2, 3, 4],
            basePrice: 112,
            highOffset: 1,
            lowOffset: 1,
            closeOffset: 0.5,
          })
        );
      }
    }

    const sim = runStrategySimulation({
      strategyId: 'S2A_DONCHIAN20_LONG_V1',
      costPreset: 'T1_VIP0_BASE',
      entryFillMode: 'OPEN',
      initialEquityUsd: 1500,
      startMs,
      endMs: startMs + 25 * DAY_MS,
      bars1hBySymbol: new Map([
        ['DELISTUSDT', delistBars],
        ['ANCHORUSDT', anchorBars],
      ]),
      fundingBySymbol: new Map([
        ['DELISTUSDT', []],
        ['ANCHORUSDT', []],
      ]),
      specsBySymbol: new Map([
        ['DELISTUSDT', makeSpec({ symbol: 'DELISTUSDT' })],
        ['ANCHORUSDT', makeSpec({ symbol: 'ANCHORUSDT' })],
      ]),
      pitRankByMonth: new Map([
        ['2023-01', new Map([['DELISTUSDT', 1], ['ANCHORUSDT', 2]])],
      ]),
      bootstrapIterations: 50,
    });

    assert.equal(sim.trades.length, 1);
    assert.equal(sim.trades[0].exitReason, 'CONTRACT_DELISTED');
    const costs = getTakerCostSchedule('T1_VIP0_BASE', 1);
    assert.equal(sim.trades[0].exitRefPrice, 112.5);
    assert.ok(
      Math.abs(sim.trades[0].exitFillPrice - 112.5 * (1 - costs.slSlipBps / 10_000)) < 1e-12
    );
  });

  it('9. PIT- & Holdout-Fail-Closed: missing pitRank -> REJECT_MISSING_PIT_RANK; endMs > DISCOVERY_END_MS -> fatal throw', () => {
    const startMs = Date.UTC(2023, 0, 1, 0, 0, 0);
    const bars1h: Bar1h[] = [];
    for (let d = 0; d < 22; d++) {
      bars1h.push(
        ...make1hDayBars(startMs + d * DAY_MS, {
          basePrice: d === 20 ? 110 : 100,
          highOffset: 2,
          lowOffset: 2,
        })
      );
    }

    const sim = runStrategySimulation({
      strategyId: 'S2A_DONCHIAN20_LONG_V1',
      costPreset: 'T1_VIP0_BASE',
      entryFillMode: 'OPEN',
      initialEquityUsd: 1500,
      startMs,
      endMs: startMs + 22 * DAY_MS,
      bars1hBySymbol: new Map([['UNRANKEDUSDT', bars1h]]),
      fundingBySymbol: new Map([['UNRANKEDUSDT', []]]),
      specsBySymbol: new Map([['UNRANKEDUSDT', makeSpec({ symbol: 'UNRANKEDUSDT' })]]),
      pitRankByMonth: new Map([['2023-01', new Map()]]), // Missing rank!
      bootstrapIterations: 50,
    });
    assert.equal(sim.trades.length, 0);
    assert.ok((sim.metrics.reject_counts['REJECT_MISSING_PIT_RANK'] ?? 0) > 0);

    const registerPath = path.resolve('docs/research/trial_register.json');

    // Without --unlock-holdout -> throws
    assert.throws(
      () =>
        assertHoldoutLock({
          endMs: HOLDOUT_START_MS,
          unlockHoldout: false,
          trialRegisterPath: registerPath,
          trialIds: ['S2A_DONCHIAN20_LONG_V1'],
        }),
      /HOLDOUT_LOCK_VIOLATION/
    );

    // Even WITH --unlock-holdout, trial_register.json has holdout_unlocked: false -> throws!
    assert.throws(
      () =>
        assertHoldoutLock({
          endMs: HOLDOUT_START_MS,
          unlockHoldout: true,
          trialRegisterPath: registerPath,
          trialIds: ['S2A_DONCHIAN20_LONG_V1'],
        }),
      /HOLDOUT_LOCK_VIOLATION/
    );
  });

  it('10. S2-B Guards: Anti-Depeg (<0.60), 24h Re-Entry Cooldown, 12h Min-Hold before Funding Exit, 168h Time-Stop', () => {
    const startMs = Date.UTC(2023, 0, 1, 0, 0, 0);
    const totalDays = 30;
    const bars1h: Bar1h[] = [];
    const funding: FundingEvent[] = [];

    // Helper to build stable warmup (days 0..15) so ATR_14D ~ 4 (slDistPct = 4% in [2.5%, 12%])
    for (let d = 0; d < totalDays; d++) {
      const dayMs = startMs + d * DAY_MS;
      for (let h = 0; h < 24; h++) {
        const ts = dayMs + h * ONE_HOUR_MS;
        let base = 100;
        let high = 102;
        let low = 98;
        let close = 100;

        // Day 16: Depeg scenario! Hour 0 spikes HIGH_72H to 200, then price crashes to 105 (105/200 = 0.525 < 0.60)
        if (d === 15 && h === 12) {
          high = 200;
          close = 100;
        }
        // Day 16 hour 10: breakout above 12h high (102) and EMA24 (~100), but 105/200 < 0.60 -> REJECT_ANTI_DEPEG!
        if (d === 16 && h === 10) {
          base = 103;
          high = 106;
          low = 102;
          close = 105;
        }
        // Day 19 hour 0 (72h spike now expired!): clean squeeze breakout at 105 -> ENTERS at day 19 hour 1!
        if (d === 19 && h === 0) {
          base = 102;
          high = 106;
          low = 101;
          close = 105;
        }
        // Day 19 hours 1..23 & days 20..26: stay above SL (~100.8) and test 12h min hold & 168h time-stop
        if (d > 19 || (d === 19 && h >= 1)) {
          base = 106;
          high = 107;
          low = 105;
          close = 106;
        }
        // At holdHours = 5 (day 19 hour 6): dip below 6h low while funding >= 0 -> must NOT exit (< 12h hold!)
        if (d === 19 && h === 5) {
          base = 106;
          high = 106.5;
          low = 103.5;
          close = 104;
        }

        bars1h.push({
          open_time: ts,
          open: base,
          high,
          low,
          close,
          volume: 100,
          turnover: 100 * close,
        });

        // 8h funding settlements: negative on day 16 & day 19, positive afterwards
        if (h % 8 === 0) {
          const isNegDay = d === 16 || (d === 18 && h >= 8) || (d === 19 && h === 0);
          funding.push({
            tsMs: ts,
            fundingRate: isNegDay ? -0.0006 : 0.0002,
          });
        }
      }
    }

    // Run 1: Verify Anti-Depeg rejection + 12h min hold + 168h Time-Stop
    const sim1 = runStrategySimulation({
      strategyId: 'S2B_NEGFUND_SQUEEZE_V1',
      costPreset: 'T1_VIP0_BASE',
      entryFillMode: 'OPEN',
      initialEquityUsd: 1500,
      startMs,
      endMs: startMs + totalDays * DAY_MS,
      bars1hBySymbol: new Map([['SOLUSDT', bars1h]]),
      fundingBySymbol: new Map([['SOLUSDT', funding]]),
      specsBySymbol: new Map([['SOLUSDT', makeSpec({ symbol: 'SOLUSDT' })]]),
      pitRankByMonth: new Map([['2023-01', new Map([['SOLUSDT', 3]])]]),
      bootstrapIterations: 50,
    });

    assert.ok(
      (sim1.metrics.reject_counts['REJECT_ANTI_DEPEG'] ?? 0) >= 1,
      'Expected Anti-Depeg rejection when Close/HIGH_72H < 0.60'
    );
    assert.equal(sim1.trades.length, 1);
    assert.equal(sim1.trades[0].exitReason, 'TIME_STOP');
    assert.equal(sim1.trades[0].holdHours, 168);

    // Run 2: Verify Funding-Normalization Exit (>= 12h hold) AND 24h Re-Entry Cooldown
    const bars2 = bars1h.map((b) => ({ ...b }));
    const funding2 = funding.map((f) => ({ ...f }));
    // Normalize funding at day 19 08:00 (+0.0015) so cumFund24h = -0.0006 - 0.0006 + 0.0015 = +0.0003 >= 0 at hour 14
    for (const f of funding2) {
      if (f.tsMs === startMs + 19 * DAY_MS + 8 * ONE_HOUR_MS) {
        f.fundingRate = 0.0015;
      }
    }
    // Day 19 hour 14 (holdHours = 14 >= 12): close < LOW_6H (105) with cumFund24h >= 0 -> SIGNAL_EXIT at hour 15!
    const idxExitSig = 19 * 24 + 14;
    bars2[idxExitSig] = { ...bars2[idxExitSig], close: 104, low: 103.5 };
    // Day 20 hour 1 (only 10h after exit < 24h cooldown!): negative funding + breakout -> REJECT_REENTRY_COOLDOWN!
    for (const f of funding2) {
      if (f.tsMs === startMs + 19 * DAY_MS + 16 * ONE_HOUR_MS || f.tsMs === startMs + 20 * DAY_MS) {
        f.fundingRate = -0.002;
      }
    }
    const idxReentry = 20 * 24 + 1;
    bars2[idxReentry] = { ...bars2[idxReentry], close: 112, high: 113 };

    const sim2 = runStrategySimulation({
      strategyId: 'S2B_NEGFUND_SQUEEZE_V1',
      costPreset: 'T1_VIP0_BASE',
      entryFillMode: 'OPEN',
      initialEquityUsd: 1500,
      startMs,
      endMs: startMs + totalDays * DAY_MS,
      bars1hBySymbol: new Map([['SOLUSDT', bars2]]),
      fundingBySymbol: new Map([['SOLUSDT', funding2]]),
      specsBySymbol: new Map([['SOLUSDT', makeSpec({ symbol: 'SOLUSDT' })]]),
      pitRankByMonth: new Map([['2023-01', new Map([['SOLUSDT', 3]])]]),
      bootstrapIterations: 50,
    });

    assert.equal(sim2.trades.length, 1);
    assert.equal(sim2.trades[0].exitReason, 'SIGNAL_EXIT');
    assert.ok(sim2.trades[0].holdHours >= 12 && sim2.trades[0].holdHours < 24);
    assert.ok(
      (sim2.metrics.reject_counts['REJECT_REENTRY_COOLDOWN'] ?? 0) >= 1,
      'Expected 24h re-entry cooldown rejection after exit'
    );
  });

  it('11. In-Memory node:sqlite Integration: exact repo schema, dry-run-schema & hard holdout lock trap (2024-12-01+)', () => {
    const db = new DatabaseSync(':memory:');
    try {
      // Exact schema from src/server/research/researchPitStore.ts:74-137
      db.exec(`
        CREATE TABLE pit_instruments (
          symbol TEXT PRIMARY KEY,
          contract_type TEXT NOT NULL,
          quote_coin TEXT NOT NULL,
          status TEXT NOT NULL,
          launch_time_ms INTEGER,
          delivery_time_ms INTEGER,
          funding_interval_min INTEGER NOT NULL DEFAULT 480,
          min_qty REAL NOT NULL,
          qty_step REAL NOT NULL,
          tick_size REAL NOT NULL,
          min_notional_usd REAL NOT NULL,
          max_leverage REAL NOT NULL,
          is_pre_listing INTEGER NOT NULL DEFAULT 0,
          first_closed_1d_ms INTEGER,
          first_closed_1h_ms INTEGER,
          updated_at_ms INTEGER NOT NULL
        );
        CREATE TABLE pit_klines (
          symbol TEXT NOT NULL,
          interval TEXT NOT NULL,
          open_time INTEGER NOT NULL,
          open REAL NOT NULL,
          high REAL NOT NULL,
          low REAL NOT NULL,
          close REAL NOT NULL,
          volume REAL NOT NULL,
          turnover REAL NOT NULL,
          PRIMARY KEY (symbol, interval, open_time)
        );
        CREATE TABLE pit_funding (
          symbol TEXT NOT NULL,
          ts_ms INTEGER NOT NULL,
          funding_rate REAL NOT NULL,
          derived_interval_min INTEGER,
          PRIMARY KEY (symbol, ts_ms)
        );
      `);

      assert.deepEqual(verifyPitDatabaseSchema(db), [
        'pit_instruments',
        'pit_klines',
        'pit_funding',
      ]);

      // Seed BTCUSDT with 200d pre-discovery 1D history (satisfies 180d maturity at 2024-11-01)
      const discDay = Date.UTC(2024, 10, 30, 0, 0, 0); // Last discovery day: 2024-11-30
      const trapDay = Date.UTC(2024, 11, 1, 0, 0, 0);  // Holdout lock trap: 2024-12-01

      db.prepare(
        `INSERT INTO pit_instruments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'BTCUSDT',
        'LinearPerpetual',
        'USDT',
        'Trading',
        Date.UTC(2020, 0, 1),
        null,
        480,
        0.001,
        0.001,
        0.1,
        5,
        100,
        0,
        discDay - 220 * DAY_MS,
        discDay,
        discDay
      );

      const insKline = db.prepare(
        `INSERT INTO pit_klines VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      // 1D history for maturity (>= 180d at 2024-11-01) & turnover ranking
      for (let d = 220; d >= 1; d--) {
        insKline.run('BTCUSDT', '1D', discDay - d * DAY_MS, 50000, 50500, 49500, 50100, 1000, 50_000_000);
      }

      // Discovery day 2024-11-30: 24 valid 1h bars
      for (let h = 0; h < 24; h++) {
        insKline.run('BTCUSDT', '1h', discDay + h * ONE_HOUR_MS, 60000, 60200, 59800, 60100, 100, 6_000_000);
      }
      // Holdout TRAP day 2024-12-01: 24 1h bars (MUST NEVER BE RETURNED in Discovery queries!)
      for (let h = 0; h < 24; h++) {
        insKline.run('BTCUSDT', '1h', trapDay + h * ONE_HOUR_MS, 99999, 99999, 99999, 99999, 100, 9_999_900);
      }

      const insFund = db.prepare(`INSERT INTO pit_funding VALUES (?, ?, ?, ?)`);
      // Discovery funding on 2024-11-30: 3 settlements summing to -0.0015 (<= -0.0010)
      insFund.run('BTCUSDT', discDay + 0 * ONE_HOUR_MS, -0.0005, 480);
      insFund.run('BTCUSDT', discDay + 8 * ONE_HOUR_MS, -0.0005, 480);
      insFund.run('BTCUSDT', discDay + 16 * ONE_HOUR_MS, -0.0005, 480);
      // Holdout TRAP funding on 2024-12-01: extreme -0.05 (MUST NEVER BE COUNTED!)
      insFund.run('BTCUSDT', trapDay + 0 * ONE_HOUR_MS, -0.05, 480);
      insFund.run('BTCUSDT', trapDay + 8 * ONE_HOUR_MS, -0.05, 480);

      // Verify SQL WHERE-clause clamping blocks all holdout trap rows even if caller requests beyond DISCOVERY_END_MS
      const boundedKlines = loadKlinesBounded(
        db,
        'BTCUSDT',
        '1h',
        discDay,
        trapDay + DAY_MS,
        DISCOVERY_END_MS
      );
      assert.equal(boundedKlines.length, 24);
      assert.ok(boundedKlines.every((b) => b.open_time <= DISCOVERY_END_MS));

      const boundedFunding = loadFundingBounded(
        db,
        'BTCUSDT',
        discDay,
        trapDay + DAY_MS,
        DISCOVERY_END_MS
      );
      assert.equal(boundedFunding.length, 3);
      assert.ok(boundedFunding.every((f) => f.tsMs <= DISCOVERY_END_MS));

      // Verify --dry-run-schema codepath on 2024-11-30
      const dryRun = runDryRunSchema(db, {
        dbPath: ':memory:',
        startMs: discDay,
        endMs: DISCOVERY_END_MS,
      });
      assert.equal(dryRun.schema_ok, true);
      assert.equal(dryRun.closed_instruments_count, 0);
      assert.equal(dryRun.d1_total_symbol_days, 1);
      assert.equal(dryRun.d1_valid_symbol_days, 1);
      assert.equal(dryRun.d1_validity_pct, 100);
      assert.equal(dryRun.trades_simulated, 0);
      assert.equal(dryRun.pnl_computed, false);
      assert.equal(dryRun.k_eff_consumed, 0);
      // Hours 7..22 (16 hours) have asOfMs in 2024-11 (08:00..23:00Z), >= 2 settlements, cumFund24h <= -0.0010 & lastFundingRate < 0.
      // Hour 23 closes at 2024-12-01T00:00Z (Holdout boundary, monthKey='2024-12') and is excluded.
      assert.equal(dryRun.s2b_neg_fund_hours_top30, 16);
      assert.equal(dryRun.s2b_distinct_neg_fund_days_top30, 1);
      assert.equal(dryRun.s2b_distinct_symbol_episodes_24h_top30, 1);

      // P1-04: loadInstruments rejects invalid <= 0 / NaN specs fail-closed
      db.prepare(`UPDATE pit_instruments SET min_qty = 0 WHERE symbol = 'BTCUSDT'`).run();
      assert.throws(() => loadInstruments(db), /INVALID_INSTRUMENT_SPEC/);
      db.prepare(`UPDATE pit_instruments SET min_qty = 0.001 WHERE symbol = 'BTCUSDT'`).run();

      // P0-04: Pre-registration SHA-256 & k_eff preconditions pass on real frozen docs/research files
      const precond = assertDiscoveryPreconditions({
        trialRegisterPath: path.resolve('docs/research/trial_register.json'),
        preregistrationPath: path.resolve('docs/research/phase3_preregistration.md'),
        trialIds: resolveTargetStrategies('ALL'),
      });
      assert.equal(precond.kEffConsumed, 0);
      assert.equal(precond.kEffBudgetMax, 3);
      assert.deepEqual(resolveTargetStrategies('S2A'), ['S2A_DONCHIAN20_LONG_V1']);
      assert.deepEqual(resolveTargetStrategies('S2B'), ['S2B_NEGFUND_SQUEEZE_V1']);

      // Verify --dry-run-schema throws fatally if endMs > DISCOVERY_END_MS
      assert.throws(
        () => runDryRunSchema(db, { dbPath: ':memory:', startMs: discDay, endMs: trapDay + DAY_MS }),
        /HOLDOUT_LOCK_VIOLATION/
      );
    } finally {
      db.close();
    }
  });

  it('12. Ex-Ante Sizing under T2 Entry Slippage (P1-01): qty uses preFillStopDist, actualRiskUsd matches fill-anchored SL, 0.59 ratio rejected', () => {
    const startMs = Date.UTC(2023, 0, 1, 0, 0, 0);
    const buildS2BDataset = (atrTarget: number) => {
      const bars1h: Bar1h[] = [];
      const funding: FundingEvent[] = [];
      const halfRange = atrTarget / 2;
      for (let d = 0; d < 18; d++) {
        const dayMs = startMs + d * DAY_MS;
        for (let h = 0; h < 24; h++) {
          const ts = dayMs + h * ONE_HOUR_MS;
          let open = 96;
          let high = 96 + halfRange;
          let low = 96 - halfRange;
          let close = 96;

          if (d === 16 && h === 0) {
            // Signal bar: close = 100 > HIGH_12H (~97.25..97.48) & EMA_24H (~96), slDistPct = atrTarget / 100
            open = 98;
            high = 100.5;
            low = 97.5;
            close = 100;
          } else if (d > 16 || (d === 16 && h >= 1)) {
            // Entry bar at day 16 hour 1 opens at exact 100.0 and stays above SL
            open = 100;
            high = 101;
            low = 99;
            close = 100;
          }

          bars1h.push({
            open_time: ts,
            open,
            high,
            low,
            close,
            volume: 100,
            turnover: 100 * close,
          });

          if (h % 8 === 0) {
            const isNeg = (d === 15 && h >= 8) || (d === 16 && h === 0);
            funding.push({ tsMs: ts, fundingRate: isNeg ? -0.0006 : 0.0001 });
          }
        }
      }
      return { bars1h, funding };
    };

    // Case A: T2_STRESS_CASCADE Rank 20 (entrySlip = 15 bps), ATR_14D = 2.50 -> slDistPct = 2.5%
    // Equity = 1000 -> targetRiskUsd = $5.00; preFillStopDist = $2.50 -> exact ex-ante qty = 2.00 (NOT 2.12 from post-slippage stopDist!)
    const dsA = buildS2BDataset(2.5);
    const simA = runStrategySimulation({
      strategyId: 'S2B_NEGFUND_SQUEEZE_V1',
      costPreset: 'T2_STRESS_CASCADE',
      entryFillMode: 'OPEN',
      initialEquityUsd: 1000,
      startMs,
      endMs: startMs + 18 * DAY_MS - 1,
      bars1hBySymbol: new Map([['ALTUSDT', dsA.bars1h]]),
      fundingBySymbol: new Map([['ALTUSDT', dsA.funding]]),
      specsBySymbol: new Map([
        ['ALTUSDT', makeSpec({ symbol: 'ALTUSDT', minQty: 0.01, qtyStep: 0.01, minNotionalUsd: 5 })],
      ]),
      pitRankByMonth: new Map([['2023-01', new Map([['ALTUSDT', 20]])]]),
      bootstrapIterations: 50,
    });

    assert.equal(simA.trades.length, 1);
    const tr = simA.trades[0];
    assert.equal(tr.entryRefPrice, 100);
    assert.ok(Math.abs(tr.entryFillPrice - 100.15) < 1e-12);
    assert.equal(tr.qty, 2);
    const expectedSl = 100.15 * (1 - 0.025);
    assert.ok(Math.abs(tr.initialStopPrice - expectedSl) < 1e-12);
    assert.ok(Math.abs(tr.actualRiskUsd - tr.qty * (tr.entryFillPrice - tr.initialStopPrice)) < 1e-12);

    // Case B: Ex-ante fill ratio = 0.59 < 0.60 MUST be rejected as REJECT_LOT_RISK_UNDERFILL even under T2 15 bps entry slippage
    // Equity = 990 -> targetRiskUsd = $4.95; preFillStopDist = $2.50 -> rawQty = 1.98 -> step=1 -> qty = 1 -> exAnteRisk = $2.50 -> ratio = 0.505 < 0.60
    // (Buggy post-slippage stopDist = 2.35375 would have yielded rawQty = 2.103 -> qty = 2 and falsely accepted!)
    const simB = runStrategySimulation({
      strategyId: 'S2B_NEGFUND_SQUEEZE_V1',
      costPreset: 'T2_STRESS_CASCADE',
      entryFillMode: 'OPEN',
      initialEquityUsd: 990,
      startMs,
      endMs: startMs + 18 * DAY_MS - 1,
      bars1hBySymbol: new Map([['ALTUSDT', dsA.bars1h]]),
      fundingBySymbol: new Map([['ALTUSDT', dsA.funding]]),
      specsBySymbol: new Map([
        ['ALTUSDT', makeSpec({ symbol: 'ALTUSDT', minQty: 1, qtyStep: 1, minNotionalUsd: 5 })],
      ]),
      pitRankByMonth: new Map([['2023-01', new Map([['ALTUSDT', 20]])]]),
      bootstrapIterations: 50,
    });
    assert.equal(simB.trades.length, 0);
    assert.ok(
      (simB.metrics.reject_counts['REJECT_LOT_RISK_UNDERFILL'] ?? 0) >= 1,
      'Expected REJECT_LOT_RISK_UNDERFILL when ex-ante risk fill ratio < 0.60'
    );
  });

  it('13. Real K=2 Dump Schema Compatibility, Fail-Closed Gates 5/6 & WINDOW_END Daily-Equity Parity (P0-01, P1-03)', () => {
    // 1. Load real repo K=2 native daily dump (`{ date, dailyRetPct }`)
    const k2Dump = loadP0ADailyDump(path.resolve('artifacts/fallc_k2_daily_c1_vip0.json'));
    assert.ok(k2Dump !== null && k2Dump.days.length >= 700);
    assert.match(k2Dump.days[0].dayKey, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(Number.isFinite(k2Dump.days[0].dailyReturn));

    // Invalid dump schemas throw fail-closed
    assert.throws(() => parseP0ADailyDump({ days: [] }), /INVALID_P0A_DAILY_DUMP/);
    assert.throws(
      () => parseP0ADailyDump({ days: [{ date: 'bad-date', dailyRetPct: 0.01 }] }),
      /INVALID_P0A_DAILY_DUMP/
    );
    assert.throws(
      () => parseP0ADailyDump({ days: [{ date: '2023-01-01', dailyRetPct: Number.NaN }] }),
      /INVALID_P0A_DAILY_DUMP/
    );

    // 2. computeP0AComparison throws when overlap < 700 days in 2023-01-01..2024-11-30
    const shortSeries: DailyEquityPoint[] = [
      {
        dayKey: '2023-01-01',
        dayStartMs: Date.UTC(2023, 0, 1),
        equityUsd: 1500,
        dailyReturn: 0.001,
        dailyPortfolioR: 0.2,
        activeSymbols: [],
      },
    ];
    assert.throws(() => computeP0AComparison(shortSeries, k2Dump), /P0A_OVERLAP_INSUFFICIENT/);

    // 3. Full 700-day overlap against real K=2 dump succeeds
    const fullComboSeries: DailyEquityPoint[] = [];
    const comboStartMs = Date.UTC(2023, 0, 1);
    const comboEndMs = Date.UTC(2024, 10, 30);
    for (let d = comboStartMs; d <= comboEndMs; d += DAY_MS) {
      const iso = new Date(d).toISOString().slice(0, 10);
      fullComboSeries.push({
        dayKey: iso,
        dayStartMs: d,
        equityUsd: 1500,
        dailyReturn: (d / DAY_MS) % 2 === 0 ? 0.002 : -0.0005,
        dailyPortfolioR: 0,
        activeSymbols: [],
      });
    }
    const cmp = computeP0AComparison(fullComboSeries, k2Dump);
    assert.ok(cmp !== null);
    assert.equal(cmp.overlap_days, 700);
    assert.ok(Number.isFinite(cmp.daily_correlation));

    // 4. evaluateDiscoveryGates1500 is strictly fail-closed when p0a_comparison === null
    const basePassMetrics: RunMetrics = {
      strategy_id: 'S2A_DONCHIAN20_LONG_V1',
      cost_preset: 'T1_VIP0_BASE',
      entry_fill_mode: 'OPEN',
      initial_equity_usd: 1500,
      n_trades: 60,
      final_eq_usd: 2000,
      gross_r: 40,
      fee_slip_r: -5,
      funding_r: 0,
      net_portfolio_r: 35,
      net_trade_r: 35,
      avg_net_portfolio_r: 0.58,
      pf: 1.5,
      sharpe_daily: 1.2,
      hac_t: 2.1,
      max_dd_close_pct: 10,
      max_dd_intrabar_pct: 11,
      g5_mc_b5_pct: 2,
      g5_mc_b30_pct: 3,
      g5_mc_b5_scaled_pct: 2.5,
      g5_mc_b30_scaled_pct: 3.5,
      safe04_triggered: false,
      safe04_trigger_ts_ms: null,
      lot_reject_count: 0,
      reject_counts: {},
      max_conservation_err_usd: 0,
      exTop3: { n_trades: 57, net_portfolio_r: 25, pf: 1.35 },
      p0a_comparison: null,
      sparsity_rejected: false,
    };
    const gateNoP0A = evaluateDiscoveryGates1500(basePassMetrics, {
      ...basePassMetrics,
      cost_preset: 'T2_STRESS_CASCADE',
      pf: 1.2,
    });
    assert.equal(gateNoP0A.p0a_corr_le_025, null);
    assert.equal(gateNoP0A.p0a_combo_sharpe_lift_and_dd, null);
    assert.equal(gateNoP0A.all_evaluated_passed, false);

    // 5. P1-03: WINDOW_END close-out happens BEFORE final dailySeries row -> dailySeries.at(-1).equityUsd === final_eq_usd
    const startMs = Date.UTC(2023, 0, 1, 0, 0, 0);
    const bars1h: Bar1h[] = [];
    const funding: FundingEvent[] = [];
    for (let d = 0; d < 23; d++) {
      const dayMs = startMs + d * DAY_MS;
      const base = d < 20 ? 100 : d === 20 ? 110 : 115;
      bars1h.push(...make1hDayBars(dayMs, { basePrice: base, highOffset: 2, lowOffset: 2 }));
      for (let h = 0; h < 24; h += 8) {
        funding.push({ tsMs: dayMs + h * ONE_HOUR_MS, fundingRate: -0.001 });
      }
    }
    const sim = runStrategySimulation({
      strategyId: 'S2A_DONCHIAN20_LONG_V1',
      costPreset: 'T1_VIP0_BASE',
      entryFillMode: 'OPEN',
      initialEquityUsd: 1500,
      startMs,
      endMs: startMs + 23 * DAY_MS - 1,
      bars1hBySymbol: new Map([['BTCUSDT', bars1h]]),
      fundingBySymbol: new Map([['BTCUSDT', funding]]),
      specsBySymbol: new Map([['BTCUSDT', makeSpec()]]),
      pitRankByMonth: new Map([['2023-01', new Map([['BTCUSDT', 1]])]]),
      bootstrapIterations: 50,
    });

    assert.equal(sim.trades.length, 1);
    assert.equal(sim.trades[0].exitReason, 'WINDOW_END');
    assert.ok(sim.dailySeries.length === 23);
    const lastDailyEq = Number(sim.dailySeries[sim.dailySeries.length - 1].equityUsd.toFixed(4));
    assert.equal(lastDailyEq, sim.metrics.final_eq_usd);
    assert.ok(sim.metrics.g5_mc_b5_scaled_pct >= sim.metrics.g5_mc_b5_pct);
    assert.ok(sim.metrics.g5_mc_b30_scaled_pct >= sim.metrics.g5_mc_b30_pct);

    // 6. P1-02: Two parallel open WINDOW_END winners -> no phantom DD spike or false SAFE-04 trigger
    const multiBtcBars: Bar1h[] = [];
    const multiEthBars: Bar1h[] = [];
    const multiFunding: FundingEvent[] = [];
    for (let d = 0; d < 23; d++) {
      const dayMs = startMs + d * DAY_MS;
      const base = d < 20 ? 100 : d <= 21 ? 110 : 1500;
      const dayBars = make1hDayBars(dayMs, { basePrice: base, highOffset: 2, lowOffset: 2 });
      multiBtcBars.push(...dayBars);
      multiEthBars.push(...dayBars);
      for (let h = 0; h < 24; h += 8) {
        multiFunding.push({ tsMs: dayMs + h * ONE_HOUR_MS, fundingRate: 0 });
      }
    }
    const simMulti = runStrategySimulation({
      strategyId: 'S2A_DONCHIAN20_LONG_V1',
      costPreset: 'T1_VIP0_BASE',
      entryFillMode: 'OPEN',
      initialEquityUsd: 1500,
      startMs,
      endMs: startMs + 23 * DAY_MS - 1,
      bars1hBySymbol: new Map([
        ['BTCUSDT', multiBtcBars],
        ['ETHUSDT', multiEthBars],
      ]),
      fundingBySymbol: new Map([
        ['BTCUSDT', multiFunding],
        ['ETHUSDT', multiFunding],
      ]),
      specsBySymbol: new Map([
        ['BTCUSDT', { ...makeSpec(), symbol: 'BTCUSDT' }],
        ['ETHUSDT', { ...makeSpec(), symbol: 'ETHUSDT' }],
      ]),
      pitRankByMonth: new Map([['2023-01', new Map([['BTCUSDT', 1], ['ETHUSDT', 2]])]]),
      bootstrapIterations: 50,
    });
    assert.equal(simMulti.trades.length, 2);
    assert.ok(simMulti.trades.every((t) => t.exitReason === 'WINDOW_END'));
    assert.equal(simMulti.metrics.safe04_triggered, false);
    assert.ok(
      simMulti.metrics.max_dd_intrabar_pct < 5,
      `Expected no phantom intrabar DD on 2 parallel WINDOW_END winners, got ${simMulti.metrics.max_dd_intrabar_pct}%`
    );
    assert.equal(
      Number(simMulti.dailySeries[simMulti.dailySeries.length - 1].equityUsd.toFixed(4)),
      simMulti.metrics.final_eq_usd
    );

    // 7. P1-02: asOfMs CONTRACT_DELISTED while second position remains open marks remaining position at bar.close
    const delistDeliveryMs = startMs + 22 * DAY_MS + 12 * ONE_HOUR_MS;
    const delistBtcBars = multiBtcBars.filter((b) => b.open_time < delistDeliveryMs);
    const simDelist = runStrategySimulation({
      strategyId: 'S2A_DONCHIAN20_LONG_V1',
      costPreset: 'T1_VIP0_BASE',
      entryFillMode: 'OPEN',
      initialEquityUsd: 1500,
      startMs,
      endMs: startMs + 23 * DAY_MS - 1,
      bars1hBySymbol: new Map([
        ['BTCUSDT', delistBtcBars],
        ['ETHUSDT', multiEthBars],
      ]),
      fundingBySymbol: new Map([
        ['BTCUSDT', multiFunding],
        ['ETHUSDT', multiFunding],
      ]),
      specsBySymbol: new Map([
        ['BTCUSDT', { ...makeSpec(), symbol: 'BTCUSDT', deliveryTimeMs: delistDeliveryMs }],
        ['ETHUSDT', { ...makeSpec(), symbol: 'ETHUSDT', deliveryTimeMs: null }],
      ]),
      pitRankByMonth: new Map([['2023-01', new Map([['BTCUSDT', 1], ['ETHUSDT', 2]])]]),
      bootstrapIterations: 50,
    });
    assert.equal(simDelist.trades.length, 2);
    const btcDelistTrade = simDelist.trades.find((t) => t.symbol === 'BTCUSDT');
    const ethRemainTrade = simDelist.trades.find((t) => t.symbol === 'ETHUSDT');
    assert.equal(btcDelistTrade?.exitReason, 'CONTRACT_DELISTED');
    assert.equal(ethRemainTrade?.exitReason, 'WINDOW_END');
    assert.equal(simDelist.metrics.safe04_triggered, false);
    assert.ok(simDelist.metrics.max_dd_intrabar_pct < 5);
    assert.equal(
      Number(simDelist.dailySeries[simDelist.dailySeries.length - 1].equityUsd.toFixed(4)),
      simDelist.metrics.final_eq_usd
    );
  });

  it('14. S2-B REJECT_INVALID_1D_BAR after 21-bar day (P0-02) & Intrabar-Peak SAFE-04 blocks same-hour pending entries (P1-02)', () => {
    const startMs = Date.UTC(2023, 0, 1, 0, 0, 0);

    // Part A (P0-02): Day 16 has only 21 1h bars (INVALID) -> S2-B must emit 0 entries on Day 17 with REJECT_INVALID_1D_BAR
    const s2bBars: Bar1h[] = [];
    const s2bFunding: FundingEvent[] = [];
    for (let d = 0; d < 18; d++) {
      const dayMs = startMs + d * DAY_MS;
      const hours = d === 16 ? Array.from({ length: 21 }, (_, i) => i + 3) : Array.from({ length: 24 }, (_, i) => i);
      for (const h of hours) {
        const ts = dayMs + h * ONE_HOUR_MS;
        const isBreakout = d === 17 && h === 10;
        const open = isBreakout ? 103 : 100;
        const close = isBreakout ? 105 : 100;
        const high = isBreakout ? 106 : 102;
        const low = isBreakout ? 102 : 98;
        s2bBars.push({
          open_time: ts,
          open,
          high,
          low,
          close,
          volume: 100,
          turnover: 100 * close,
        });
      }
      for (let h = 0; h < 24; h += 8) {
        s2bFunding.push({
          tsMs: dayMs + h * ONE_HOUR_MS,
          fundingRate: d >= 16 ? -0.0008 : 0.0001,
        });
      }
    }

    const simInvalid1d = runStrategySimulation({
      strategyId: 'S2B_NEGFUND_SQUEEZE_V1',
      costPreset: 'T1_VIP0_BASE',
      entryFillMode: 'OPEN',
      initialEquityUsd: 1500,
      startMs,
      endMs: startMs + 18 * DAY_MS - 1,
      bars1hBySymbol: new Map([['SOLUSDT', s2bBars]]),
      fundingBySymbol: new Map([['SOLUSDT', s2bFunding]]),
      specsBySymbol: new Map([['SOLUSDT', makeSpec({ symbol: 'SOLUSDT' })]]),
      pitRankByMonth: new Map([['2023-01', new Map([['SOLUSDT', 3]])]]),
      bootstrapIterations: 50,
    });
    assert.equal(simInvalid1d.trades.length, 0);
    assert.ok(
      (simInvalid1d.metrics.reject_counts['REJECT_INVALID_1D_BAR'] ?? 0) >= 1,
      'Expected S2-B REJECT_INVALID_1D_BAR on day D+1 after invalid 21-bar day D'
    );

    // Part B (P1-02): Open winning position rallies to huge MtM peak on Day 21, then gaps through SL on Day 22 00:00Z
    // -> max_dd_intrabar_pct >= max_dd_close_pct, SAFE-04 triggers inside closePosition, and BBBUSDT pending entry
    // scheduled for the exact same hour (Day 22 00:00Z) is immediately blocked with REJECT_SAFE04_ACTIVE!
    const aaaBars: Bar1h[] = [];
    const bbbBars: Bar1h[] = [];
    for (let d = 0; d < 23; d++) {
      const dayMs = startMs + d * DAY_MS;
      if (d < 20) {
        aaaBars.push(...make1hDayBars(dayMs, { basePrice: 100, highOffset: 2, lowOffset: 2 }));
        bbbBars.push(...make1hDayBars(dayMs, { basePrice: 100, highOffset: 2, lowOffset: 2 }));
      } else if (d === 20) {
        // AAA breaks out on Day 20 close (enters Day 21 00:00Z at ~110, qty ~ 0.75)
        aaaBars.push(...make1hDayBars(dayMs, { basePrice: 110, highOffset: 2, lowOffset: 2 }));
        bbbBars.push(...make1hDayBars(dayMs, { basePrice: 100, highOffset: 2, lowOffset: 2 }));
      } else if (d === 21) {
        // Day 21: AAA climbs monotonically from 110 -> 1150 (with intrabar high spike 1250 > close 1150 on h=23)
        // so MtM peak builds cleanly without triggering DD on Day 21, allowing BBB to schedule pendingEntry for Day 22 00:00Z.
        for (let h = 0; h < 24; h++) {
          const open = 110 + h * 45;
          const close = h === 23 ? 1150 : 110 + (h + 1) * 45;
          const high = h === 23 ? 1250 : close;
          const low = open;
          aaaBars.push({
            open_time: dayMs + h * ONE_HOUR_MS,
            open,
            high,
            low,
            close,
            volume: 100,
            turnover: 100 * close,
          });
        }
        // BBB breaks out on Day 21 close -> schedules pendingEntry for Day 22 00:00Z!
        bbbBars.push(...make1hDayBars(dayMs, { basePrice: 110, highOffset: 2, lowOffset: 2 }));
      } else {
        // Day 22 00:00Z: AAA gaps down to open=95 (below SL ~100) -> closePosition realizes equity ~$1488 vs peak ~$2317 (DD ~35.7% >= 25%)!
        // SAFE-04 must immediately block BBB's pendingEntry in the exact same hour (Day 22 00:00Z)!
        const d22A = make1hDayBars(dayMs, { basePrice: 95, highOffset: 1, lowOffset: 1 });
        aaaBars.push(...d22A);
        bbbBars.push(...make1hDayBars(dayMs, { basePrice: 112, highOffset: 2, lowOffset: 2 }));
      }
    }

    const simSafe04 = runStrategySimulation({
      strategyId: 'S2A_DONCHIAN20_LONG_V1',
      costPreset: 'T1_VIP0_BASE',
      entryFillMode: 'OPEN',
      initialEquityUsd: 1500,
      startMs,
      endMs: startMs + 23 * DAY_MS - 1,
      bars1hBySymbol: new Map([
        ['AAAUSDT', aaaBars],
        ['BBBUSDT', bbbBars],
      ]),
      fundingBySymbol: new Map([
        ['AAAUSDT', []],
        ['BBBUSDT', []],
      ]),
      specsBySymbol: new Map([
        ['AAAUSDT', makeSpec({ symbol: 'AAAUSDT' })],
        ['BBBUSDT', makeSpec({ symbol: 'BBBUSDT' })],
      ]),
      pitRankByMonth: new Map([
        ['2023-01', new Map([['AAAUSDT', 1], ['BBBUSDT', 2]])],
      ]),
      bootstrapIterations: 50,
    });

    assert.equal(simSafe04.metrics.safe04_triggered, true);
    assert.ok(simSafe04.metrics.max_dd_intrabar_pct >= 25.0);
    assert.ok(simSafe04.metrics.max_dd_intrabar_pct >= simSafe04.metrics.max_dd_close_pct);
    assert.equal(simSafe04.trades.length, 1);
    assert.equal(simSafe04.trades[0].symbol, 'AAAUSDT');
    assert.equal(simSafe04.trades[0].exitReason, 'HARDWARE_SL');
    assert.ok(
      (simSafe04.metrics.reject_counts['REJECT_SAFE04_ACTIVE'] ?? 0) >= 1,
      'Expected SAFE-04 triggered in closePosition to block BBBUSDT pendingEntry in the exact same hour'
    );
  });
});
