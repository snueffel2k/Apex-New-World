import {
  aggregateUtcDayFrom1h,
  computeCausal24hFunding,
  computeDonchianHighPrior,
  computeDonchianLowPrior,
  computeEmaSeries,
  computeWilderAtrSeries,
  isValidBar1h,
} from './aggregation.ts';
import {
  computeEntryPrices,
  computeLongFundingUsd,
  evaluateWorstCaseIntrabarSl,
  getTakerCostSchedule,
  settleLongTrade,
  sizeLongPosition,
} from './execution.ts';
import { buildRunMetrics } from './metrics.ts';
import { formatUtcDayKey, formatUtcMonthKey } from './pitLoader.ts';
import {
  DAY_MS,
  MAX_CONCURRENT_SLOTS,
  ONE_HOUR_MS,
  RISK_PCT_PER_TRADE,
  S2A_MIN_ENTRY_MS,
  S2B_MIN_ENTRY_MS,
  SAFE04_MAX_DD_PCT,
  type Bar1d,
  type Bar1h,
  type CostPresetId,
  type DailyEquityPoint,
  type EntryFillMode,
  type ExitReason,
  type FundingEvent,
  type InstrumentSpec,
  type P0ADailyDump,
  type StrategyId,
  type StrategySimulationResult,
  type TradeRecord,
} from './types.ts';

interface OpenPosition {
  tradeId: number;
  symbol: string;
  pitRank: number;
  signalTsMs: number;
  entryFillTsMs: number;
  entryDayStartMs: number;
  qty: number;
  entryRefPrice: number;
  entryFillPrice: number;
  initialStopPrice: number;
  targetRiskUsd: number;
  actualRiskUsd: number;
  pendingExitReason: 'SIGNAL_EXIT' | 'TIME_STOP' | null;
}

interface PendingEntry {
  symbol: string;
  pitRank: number;
  signalTsMs: number;
  signalClose: number;
  slDistAbs: number | null; // S2-A: 2.5 * ATR_14(D)
  slDistPct: number;        // S2-B: ATR_14D / Close_1h(t)
  sortPrimary: number;      // S2-A: pitRank, S2-B: cumFund24h
}

export interface StrategySimulationInput {
  strategyId: StrategyId;
  costPreset: CostPresetId;
  entryFillMode: EntryFillMode;
  initialEquityUsd: number;
  startMs: number;
  endMs: number;
  bars1hBySymbol: ReadonlyMap<string, readonly Bar1h[]>;
  fundingBySymbol: ReadonlyMap<string, readonly FundingEvent[]>;
  specsBySymbol: ReadonlyMap<string, InstrumentSpec>;
  pitRankByMonth: ReadonlyMap<string, ReadonlyMap<string, number>>;
  p0aDump?: P0ADailyDump | null;
  bootstrapIterations?: number;
  enforceWarmupDateFloor?: boolean;
  minP0AComboOverlapDays?: number;
}

interface SymbolRuntimeState {
  symbol: string;
  barByTs: Map<number, Bar1h>;
  sortedBars: readonly Bar1h[];
  lastBarTsMs: number;
  lastKnownClose: number;
  funding: readonly FundingEvent[];
  valid1dBars: Bar1d[];
  latest1dBar: Bar1d | null;
  latestAtr14d: number | null;
  closed1hHistory: Bar1h[];
  ema24h: number | null;
  lastExitTsMs: number | null;
}

function incrementReject(counts: Record<string, number>, code: string): void {
  counts[code] = (counts[code] ?? 0) + 1;
}

function computePriorMaxHigh1h(history: readonly Bar1h[], lookback: number): number | null {
  const idx = history.length - 1;
  if (idx < lookback) return null;
  let maxH = Number.NEGATIVE_INFINITY;
  for (let i = idx - lookback; i < idx; i++) {
    if (history[i].high > maxH) maxH = history[i].high;
  }
  return Number.isFinite(maxH) ? maxH : null;
}

function computePriorMinLow1h(history: readonly Bar1h[], lookback: number): number | null {
  const idx = history.length - 1;
  if (idx < lookback) return null;
  let minL = Number.POSITIVE_INFINITY;
  for (let i = idx - lookback; i < idx; i++) {
    if (history[i].low < minL) minL = history[i].low;
  }
  return Number.isFinite(minL) ? minL : null;
}

/**
 * Determines whether a symbol's ending bar series represents a real contract delisting (`P0-03`):
 * true iff `deliveryTimeMs` falls within the simulation window (`<= endMs + 1h`) OR
 * data ends strictly more than 24h before `timelineLastTs`.
 * Active perpetuals merely missing a boundary bar at window end are closed via `WINDOW_END`.
 */
function isSymbolDelistedInWindow(
  spec: InstrumentSpec | undefined,
  lastBarTsMs: number,
  timelineLastTs: number,
  endMs: number
): boolean {
  const hasDeliveryInWindow =
    spec !== undefined &&
    spec.deliveryTimeMs !== null &&
    spec.deliveryTimeMs <= endMs + ONE_HOUR_MS;
  const dataEndsLongBeforeWindowEnd = timelineLastTs - lastBarTsMs > DAY_MS;
  return hasDeliveryInWindow || dataEndsLongBeforeWindowEnd;
}

export function runStrategySimulation(input: StrategySimulationInput): StrategySimulationResult {
  const enforceDateFloor = input.enforceWarmupDateFloor ?? true;
  const minEntryMs =
    input.strategyId === 'S2A_DONCHIAN20_LONG_V1' ? S2A_MIN_ENTRY_MS : S2B_MIN_ENTRY_MS;

  const symbols = Array.from(input.bars1hBySymbol.keys()).sort((a, b) => a.localeCompare(b));
  const states = new Map<string, SymbolRuntimeState>();
  const allTimestampsSet = new Set<number>();

  for (const sym of symbols) {
    const rawBars = input.bars1hBySymbol.get(sym) ?? [];
    const sortedBars = [...rawBars]
      .filter((b) => b.open_time >= input.startMs && b.open_time <= input.endMs)
      .sort((a, b) => a.open_time - b.open_time);
    if (sortedBars.length === 0) continue;

    const barByTs = new Map<number, Bar1h>();
    for (const b of sortedBars) {
      barByTs.set(b.open_time, b);
      allTimestampsSet.add(b.open_time);
    }

    const funding = [...(input.fundingBySymbol.get(sym) ?? [])].sort((a, b) => a.tsMs - b.tsMs);
    const firstValidBar = sortedBars.find(isValidBar1h);

    states.set(sym, {
      symbol: sym,
      barByTs,
      sortedBars,
      lastBarTsMs: sortedBars[sortedBars.length - 1].open_time,
      lastKnownClose: firstValidBar ? firstValidBar.close : sortedBars[0].close,
      funding,
      valid1dBars: [],
      latest1dBar: null,
      latestAtr14d: null,
      closed1hHistory: [],
      ema24h: null,
      lastExitTsMs: null,
    });
  }

  const timeline = Array.from(allTimestampsSet).sort((a, b) => a - b);
  const timelineLastTs = timeline.length > 0 ? timeline[timeline.length - 1] : input.endMs;
  const openPositions = new Map<string, OpenPosition>();
  let pendingEntries: PendingEntry[] = [];

  let equityUsd = input.initialEquityUsd;
  let peakCloseEquityUsd = input.initialEquityUsd;
  let peakIntrabarEquityUsd = input.initialEquityUsd;
  let maxDdClosePct = 0;
  let maxDdIntrabarPct = 0;
  let safe04Triggered = false;
  let safe04TriggerTsMs: number | null = null;
  let nextTradeId = 1;

  const trades: TradeRecord[] = [];
  const rejectCounts: Record<string, number> = {};
  const dailySeries: DailyEquityPoint[] = [];
  let prevDayEquityUsd = input.initialEquityUsd;
  let currentDayPortfolioR = 0;

  const resolveSettlementPrice = (st: SymbolRuntimeState, tsMs: number): number => {
    const exact = st.barByTs.get(tsMs);
    if (exact && Number.isFinite(exact.open) && exact.open > 0) return exact.open;
    const prev = st.barByTs.get(tsMs - ONE_HOUR_MS);
    if (prev && Number.isFinite(prev.close) && prev.close > 0) return prev.close;
    return st.lastKnownClose;
  };

  const computeMtMEquityAtOpen = (currentBarPrices: Map<string, Bar1h>): number => {
    let unrealizedOpenUsd = 0;
    for (const pos of openPositions.values()) {
      const b = currentBarPrices.get(pos.symbol);
      const st = states.get(pos.symbol)!;
      const markOpen = b && isValidBar1h(b) ? b.open : st.lastKnownClose;
      unrealizedOpenUsd += pos.qty * (markOpen - pos.entryFillPrice);
    }
    return equityUsd + unrealizedOpenUsd;
  };

  const checkDrawdownAndSafe04 = (eqNow: number, tsMs: number): void => {
    if (eqNow > peakIntrabarEquityUsd) peakIntrabarEquityUsd = eqNow;
    const ddPct =
      peakIntrabarEquityUsd > 0
        ? ((peakIntrabarEquityUsd - eqNow) / peakIntrabarEquityUsd) * 100
        : 0;
    if (ddPct > maxDdIntrabarPct) maxDdIntrabarPct = ddPct;
    if (!safe04Triggered && ddPct >= SAFE04_MAX_DD_PCT) {
      safe04Triggered = true;
      safe04TriggerTsMs = tsMs;
    }
  };

  const closePosition = (
    pos: OpenPosition,
    exitFillTsMs: number,
    exitRefPrice: number,
    exitFillPrice: number,
    exitReason: ExitReason,
    opts?: {
      cooldownExitTsMs?: number;
      currentBarPrices?: Map<string, Bar1h>;
      markAt?: 'open' | 'close';
    }
  ): void => {
    const st = states.get(pos.symbol)!;
    const costs = getTakerCostSchedule(input.costPreset, pos.pitRank);
    const fundingUsd = computeLongFundingUsd({
      qty: pos.qty,
      entryFillTsMs: pos.entryFillTsMs,
      exitFillTsMs,
      fundingEvents: st.funding,
      resolveSettlementPrice: (ts) => resolveSettlementPrice(st, ts),
    });

    const trade = settleLongTrade({
      tradeId: pos.tradeId,
      strategyId: input.strategyId,
      symbol: pos.symbol,
      pitRank: pos.pitRank,
      signalTsMs: pos.signalTsMs,
      entryFillTsMs: pos.entryFillTsMs,
      exitFillTsMs,
      qty: pos.qty,
      entryRefPrice: pos.entryRefPrice,
      entryFillPrice: pos.entryFillPrice,
      initialStopPrice: pos.initialStopPrice,
      exitRefPrice,
      exitFillPrice,
      exitReason,
      feeBps: costs.feeBps,
      fundingUsd,
      targetRiskUsd: pos.targetRiskUsd,
      actualRiskUsd: pos.actualRiskUsd,
      equityBeforeUsd: equityUsd,
    });

    equityUsd = trade.equityAfterUsd;
    currentDayPortfolioR += trade.portfolioR;
    st.lastExitTsMs = opts?.cooldownExitTsMs ?? exitFillTsMs;
    trades.push(trade);
    openPositions.delete(pos.symbol);

    // P1-02: Immediately evaluate SAFE-04 on close using MtM equity for any remaining open positions
    const postCloseEq =
      opts?.markAt === 'close' || !opts?.currentBarPrices
        ? computeMtMEquityAtClose(opts?.currentBarPrices)
        : computeMtMEquityAtOpen(opts.currentBarPrices);
    checkDrawdownAndSafe04(postCloseEq, exitFillTsMs);
  };

  const computeMtMEquityAtClose = (currentBarPrices?: Map<string, Bar1h>): number => {
    let unrealizedCloseUsd = 0;
    for (const pos of openPositions.values()) {
      const b = currentBarPrices?.get(pos.symbol);
      const st = states.get(pos.symbol)!;
      const validBar = b && isValidBar1h(b) ? b : null;
      const markClose = validBar ? validBar.close : st.lastKnownClose;
      unrealizedCloseUsd += pos.qty * (markClose - pos.entryFillPrice);
    }
    return equityUsd + unrealizedCloseUsd;
  };

  const updateIntrabarDrawdown = (tsMs: number, currentBarPrices: Map<string, Bar1h>): void => {
    let unrealizedBestUsd = 0;
    let unrealizedCloseUsd = 0;
    let unrealizedWorstUsd = 0;
    for (const pos of openPositions.values()) {
      const b = currentBarPrices.get(pos.symbol);
      const st = states.get(pos.symbol)!;
      const validBar = b && isValidBar1h(b) ? b : null;
      const markHigh = validBar
        ? Math.max(validBar.high, validBar.open, validBar.close)
        : st.lastKnownClose;
      const markClose = validBar ? validBar.close : st.lastKnownClose;
      const markLow = validBar
        ? Math.max(validBar.low, pos.initialStopPrice)
        : st.lastKnownClose;
      unrealizedBestUsd += pos.qty * (markHigh - pos.entryFillPrice);
      unrealizedCloseUsd += pos.qty * (markClose - pos.entryFillPrice);
      unrealizedWorstUsd += pos.qty * (markLow - pos.entryFillPrice);
    }

    // P1-02: Update intrabar peak with mark-to-market highs/closes before evaluating trough DD
    const intrabarPeakEq = equityUsd + unrealizedBestUsd;
    const intrabarCloseEq = equityUsd + unrealizedCloseUsd;
    if (intrabarPeakEq > peakIntrabarEquityUsd) peakIntrabarEquityUsd = intrabarPeakEq;
    if (intrabarCloseEq > peakIntrabarEquityUsd) peakIntrabarEquityUsd = intrabarCloseEq;
    if (equityUsd > peakIntrabarEquityUsd) peakIntrabarEquityUsd = equityUsd;
    if (peakCloseEquityUsd > peakIntrabarEquityUsd) peakIntrabarEquityUsd = peakCloseEquityUsd;

    const intrabarWorstEq = equityUsd + unrealizedWorstUsd;
    checkDrawdownAndSafe04(intrabarWorstEq, tsMs);
  };

  for (let tIdx = 0; tIdx < timeline.length; tIdx++) {
    const ts = timeline[tIdx];
    const asOfMs = ts + ONE_HOUR_MS;
    const isLastBar = tIdx === timeline.length - 1;
    const currentBars = new Map<string, Bar1h>();

    for (const st of states.values()) {
      const b = st.barByTs.get(ts);
      if (b) {
        currentBars.set(st.symbol, b);
      }
    }

    // 1. Delisting check & Pending Signal/Time-Stop Exits at Open[ts], plus Intrabar Hardware SL
    const openSymsSorted = Array.from(openPositions.keys()).sort((a, b) => a.localeCompare(b));
    for (const sym of openSymsSorted) {
      const pos = openPositions.get(sym);
      if (!pos) continue;
      const st = states.get(sym)!;
      const spec = input.specsBySymbol.get(sym);
      const costs = getTakerCostSchedule(input.costPreset, pos.pitRank);
      const bar = currentBars.get(sym);
      const delistedInWindow = isSymbolDelistedInWindow(spec, st.lastBarTsMs, timelineLastTs, input.endMs);

      if (!bar) {
        if (ts > st.lastBarTsMs && delistedInWindow) {
          const exitRefPrice = st.lastKnownClose;
          const exitFillPrice = exitRefPrice * (1 - costs.slSlipBps / 10_000);
          closePosition(pos, ts, exitRefPrice, exitFillPrice, 'CONTRACT_DELISTED', {
            currentBarPrices: currentBars,
          });
        }
        continue;
      }

      // If a pending signal/time exit is scheduled for Open[ts]:
      // Gap-through below SL at Open[ts] still triggers HARDWARE_SL conservatively.
      if (pos.pendingExitReason !== null) {
        if (bar.open <= pos.initialStopPrice) {
          const exitRefPrice = bar.open;
          const exitFillPrice = bar.open * (1 - costs.slSlipBps / 10_000);
          closePosition(pos, ts, exitRefPrice, exitFillPrice, 'HARDWARE_SL', {
            currentBarPrices: currentBars,
          });
        } else {
          const exitRefPrice = bar.open;
          const exitFillPrice = bar.open * (1 - costs.exitSlipBps / 10_000);
          closePosition(pos, ts, exitRefPrice, exitFillPrice, pos.pendingExitReason, {
            currentBarPrices: currentBars,
          });
        }
        continue;
      }

      // Check worst-case intrabar hardware SL on bar[ts]
      const slCheck = evaluateWorstCaseIntrabarSl(bar, pos.initialStopPrice, costs.slSlipBps);
      if (slCheck.triggered) {
        // P2-01: Non-gap intrabar SL uses bar close `asOfMs` for cooldown to preserve full 24h guard
        closePosition(pos, ts, slCheck.exitRefPrice, slCheck.exitFillPrice, 'HARDWARE_SL', {
          cooldownExitTsMs: slCheck.isGapThrough ? ts : asOfMs,
          currentBarPrices: currentBars,
        });
        continue;
      }

      // P0-03: Delisting guard ONLY for actual delistings (deliveryTimeMs in window or >24h premature end)
      const isDeliveryBar =
        spec !== undefined && spec.deliveryTimeMs !== null && spec.deliveryTimeMs <= asOfMs;
      if (ts === st.lastBarTsMs && ((ts < timelineLastTs && delistedInWindow) || isDeliveryBar)) {
        const exitRefPrice = bar.close;
        const exitFillPrice = bar.close * (1 - costs.slSlipBps / 10_000);
        closePosition(pos, asOfMs, exitRefPrice, exitFillPrice, 'CONTRACT_DELISTED', {
          currentBarPrices: currentBars,
          markAt: 'close',
        });
      }
    }

    // P1-02: Evaluate open-time MtM drawdown before executing any pending entries at Open[ts]
    if (openPositions.size > 0) {
      checkDrawdownAndSafe04(computeMtMEquityAtOpen(currentBars), ts);
    }

    // 2. Execute Pending Entries scheduled for bar[ts]
    if (pendingEntries.length > 0) {
      const toExecute = pendingEntries;
      pendingEntries = [];

      for (const cand of toExecute) {
        if (safe04Triggered) {
          incrementReject(rejectCounts, 'REJECT_SAFE04_ACTIVE');
          continue;
        }
        if (openPositions.size >= MAX_CONCURRENT_SLOTS) {
          incrementReject(rejectCounts, 'REJECT_MAX_SLOTS');
          continue;
        }
        if (openPositions.has(cand.symbol)) continue;

        const bar = currentBars.get(cand.symbol);
        const spec = input.specsBySymbol.get(cand.symbol);
        if (!bar || !isValidBar1h(bar) || !spec) continue;

        const costs = getTakerCostSchedule(input.costPreset, cand.pitRank);
        const { entryRefPrice, entryFillPrice } = computeEntryPrices(
          bar,
          costs.entrySlipBps,
          input.entryFillMode
        );

        // P1-01: Ex-ante sizing strictly from pre-slippage SL distance (`preFillStopPrice`)
        const preFillStopPrice =
          input.strategyId === 'S2A_DONCHIAN20_LONG_V1' && cand.slDistAbs !== null
            ? entryRefPrice - cand.slDistAbs
            : entryRefPrice * (1 - cand.slDistPct);

        let currentOpenNotionalUsd = 0;
        for (const op of openPositions.values()) {
          const opBar = currentBars.get(op.symbol);
          const opSt = states.get(op.symbol)!;
          const opMarkOpen = opBar && isValidBar1h(opBar) ? opBar.open : opSt.lastKnownClose;
          currentOpenNotionalUsd += op.qty * opMarkOpen;
        }

        // P1-02: Pass MtM equity at bar.open to sizing & 3.0x gross notional cap
        const entryMtMEquityUsd = computeMtMEquityAtOpen(currentBars);

        const sizing = sizeLongPosition({
          equityAtEntryUsd: entryMtMEquityUsd,
          entryRefPrice,
          initialStopPrice: preFillStopPrice,
          spec,
          currentOpenNotionalUsd,
          riskPct: RISK_PCT_PER_TRADE,
        });

        if (!sizing.accepted) {
          incrementReject(rejectCounts, sizing.rejectCode ?? 'REJECT_LOT_MIN_QTY');
          continue;
        }

        // P1-01: Anchor hardware SL to actual post-slippage fillPrice and compute true actualRiskUsd
        const initialStopPrice =
          input.strategyId === 'S2A_DONCHIAN20_LONG_V1' && cand.slDistAbs !== null
            ? entryFillPrice - cand.slDistAbs
            : entryFillPrice * (1 - cand.slDistPct);
        const actualRiskUsd = sizing.qty * (entryFillPrice - initialStopPrice);

        const pos: OpenPosition = {
          tradeId: nextTradeId++,
          symbol: cand.symbol,
          pitRank: cand.pitRank,
          signalTsMs: cand.signalTsMs,
          entryFillTsMs: ts,
          entryDayStartMs: Math.floor(ts / DAY_MS) * DAY_MS,
          qty: sizing.qty,
          entryRefPrice,
          entryFillPrice,
          initialStopPrice,
          targetRiskUsd: sizing.targetRiskUsd,
          actualRiskUsd,
          pendingExitReason: null,
        };
        openPositions.set(cand.symbol, pos);

        // Conservative Same-Bar Collision: if SL triggers on the entry bar itself, SL always wins!
        const sameBarSl = evaluateWorstCaseIntrabarSl(bar, pos.initialStopPrice, costs.slSlipBps);
        if (sameBarSl.triggered) {
          closePosition(pos, ts, sameBarSl.exitRefPrice, sameBarSl.exitFillPrice, 'HARDWARE_SL', {
            cooldownExitTsMs: sameBarSl.isGapThrough ? ts : asOfMs,
            currentBarPrices: currentBars,
          });
        }
      }
    }

    // Update intrabar DD & SAFE-04 after bar[ts] execution
    updateIntrabarDrawdown(ts, currentBars);

    // 3. Advance closed 1h history & 1D aggregation at bar close (`asOfMs = ts + ONE_HOUR_MS`)
    const isUtcDayClose = asOfMs % DAY_MS === 0;
    const closingDayStartMs = asOfMs - DAY_MS;

    for (const st of states.values()) {
      const bar = currentBars.get(st.symbol);
      // P0-02: Validate bar before pushing to closed1hHistory / updating EMA_24H
      if (bar && isValidBar1h(bar)) {
        st.lastKnownClose = bar.close;
        st.closed1hHistory.push(bar);
        if (st.closed1hHistory.length >= 24) {
          const alpha = 2 / (24 + 1);
          if (st.ema24h === null) {
            const emaSeries = computeEmaSeries(
              st.closed1hHistory.map((b) => b.close),
              24
            );
            st.ema24h = emaSeries[emaSeries.length - 1];
          } else {
            st.ema24h = bar.close * alpha + st.ema24h * (1 - alpha);
          }
        }
      }

      if (isUtcDayClose) {
        const dayBars1h: Bar1h[] = [];
        for (let h = 0; h < 24; h++) {
          const b1h = st.barByTs.get(closingDayStartMs + h * ONE_HOUR_MS);
          if (b1h) dayBars1h.push(b1h);
        }
        const d1 = aggregateUtcDayFrom1h(dayBars1h, closingDayStartMs, asOfMs);
        st.latest1dBar = d1;
        if (d1.valid) {
          st.valid1dBars.push(d1);
          const atrSeries = computeWilderAtrSeries(st.valid1dBars, 14);
          st.latestAtr14d = atrSeries[atrSeries.length - 1];
        }
      }
    }

    // 4. Evaluate Exit Signals at bar close (`asOfMs`) -> scheduled for next 1h bar Open (`asOfMs`)
    if (!isLastBar) {
      for (const pos of openPositions.values()) {
        if (pos.pendingExitReason !== null) continue;
        const st = states.get(pos.symbol)!;
        const bar = currentBars.get(pos.symbol);

        if (input.strategyId === 'S2A_DONCHIAN20_LONG_V1') {
          // 1D close exit from D+1 onward: Close[t] < DC_LOW_10(t)
          if (isUtcDayClose && closingDayStartMs >= pos.entryDayStartMs) {
            if (st.latest1dBar?.valid && st.valid1dBars.length >= 11) {
              const idx = st.valid1dBars.length - 1;
              const dcLow10 = computeDonchianLowPrior(st.valid1dBars, idx, 10);
              if (dcLow10 !== null && st.latest1dBar.close < dcLow10) {
                pos.pendingExitReason = 'SIGNAL_EXIT';
              }
            }
          }
        } else {
          // S2-B exits on closed 1h bar
          const holdHours = (asOfMs - pos.entryFillTsMs) / ONE_HOUR_MS;
          if (holdHours >= 168) {
            pos.pendingExitReason = 'TIME_STOP';
          } else if (holdHours >= 12 && bar && isValidBar1h(bar)) {
            const fundRes = computeCausal24hFunding(st.funding, asOfMs);
            const low6h = computePriorMinLow1h(st.closed1hHistory, 6);
            if (fundRes.valid && fundRes.cumFund24h >= 0.0 && low6h !== null && bar.close < low6h) {
              pos.pendingExitReason = 'SIGNAL_EXIT';
            }
          }
        }
      }
    }

    // 5. Evaluate Entry Signals at bar close (`asOfMs`) -> scheduled for next 1h bar Open (`asOfMs`)
    const warmupPassed = !enforceDateFloor || asOfMs >= minEntryMs;

    if (!isLastBar && warmupPassed && !safe04Triggered && openPositions.size < MAX_CONCURRENT_SLOTS) {
      const monthKey = formatUtcMonthKey(asOfMs);
      const rankMap = input.pitRankByMonth.get(monthKey);
      const candidates: PendingEntry[] = [];

      if (input.strategyId === 'S2A_DONCHIAN20_LONG_V1') {
        if (isUtcDayClose) {
          for (const st of states.values()) {
            if (openPositions.has(st.symbol)) continue;
            const pitRank = rankMap?.get(st.symbol);
            if (pitRank === undefined) {
              incrementReject(rejectCounts, 'REJECT_MISSING_PIT_RANK');
              continue;
            }
            if (pitRank > 15) continue;

            if (!st.latest1dBar || !st.latest1dBar.valid) {
              incrementReject(rejectCounts, 'REJECT_INVALID_1D_BAR');
              continue;
            }
            if (st.valid1dBars.length < 21 || st.latestAtr14d === null) {
              continue; // Warmup fail-closed
            }

            const idx = st.valid1dBars.length - 1;
            const dcHigh20 = computeDonchianHighPrior(st.valid1dBars, idx, 20);
            if (dcHigh20 === null) continue;

            const closeD = st.latest1dBar.close;
            if (closeD <= dcHigh20) continue;

            const slDistAbs = 2.5 * st.latestAtr14d;
            const slDistPct = slDistAbs / closeD;
            if (slDistPct < 0.025 || slDistPct > 0.18) {
              incrementReject(rejectCounts, 'REJECT_SL_BOUNDS');
              continue;
            }

            candidates.push({
              symbol: st.symbol,
              pitRank,
              signalTsMs: asOfMs,
              signalClose: closeD,
              slDistAbs,
              slDistPct,
              sortPrimary: pitRank,
            });
          }

          candidates.sort(
            (a, b) => a.sortPrimary - b.sortPrimary || a.symbol.localeCompare(b.symbol)
          );
          pendingEntries = candidates;
        }
      } else {
        // S2-B: 1h evaluation on PIT rank <= 30
        for (const st of states.values()) {
          if (openPositions.has(st.symbol)) continue;
          const bar = currentBars.get(st.symbol);
          if (!bar || !isValidBar1h(bar)) continue;

          const pitRank = rankMap?.get(st.symbol);
          if (pitRank === undefined) {
            incrementReject(rejectCounts, 'REJECT_MISSING_PIT_RANK');
            continue;
          }
          if (pitRank > 30) continue;

          // P0-02: Fail-closed invalid 1D bar check (no stale ATR_14D forward-fill on day D+1!)
          if (!st.latest1dBar || !st.latest1dBar.valid) {
            incrementReject(rejectCounts, 'REJECT_INVALID_1D_BAR');
            continue;
          }

          // 24h re-entry cooldown after exit on same symbol
          if (st.lastExitTsMs !== null && asOfMs - st.lastExitTsMs < DAY_MS) {
            incrementReject(rejectCounts, 'REJECT_REENTRY_COOLDOWN');
            continue;
          }

          // Causal 24h funding aggregation
          const fundRes = computeCausal24hFunding(st.funding, asOfMs);
          if (!fundRes.valid) {
            incrementReject(rejectCounts, 'REJECT_MISSING_FUNDING');
            continue;
          }
          if (!(fundRes.cumFund24h <= -0.001 && fundRes.lastFundingRate < 0)) {
            continue;
          }

          // Warmup indicators: HIGH_12H, HIGH_72H, EMA_24H, ATR_14D
          const high12h = computePriorMaxHigh1h(st.closed1hHistory, 12);
          const high72h = computePriorMaxHigh1h(st.closed1hHistory, 72);
          if (high12h === null || high72h === null || st.ema24h === null || st.latestAtr14d === null) {
            continue;
          }

          if (!(bar.close > high12h && bar.close > st.ema24h)) {
            continue;
          }

          // Anti-Depeg Guard: Close_1h(t) / HIGH_72H(t) >= 0.60
          if (bar.close / high72h < 0.6) {
            incrementReject(rejectCounts, 'REJECT_ANTI_DEPEG');
            continue;
          }

          const slDistPct = st.latestAtr14d / bar.close;
          if (slDistPct < 0.025 || slDistPct > 0.12) {
            incrementReject(rejectCounts, 'REJECT_SL_BOUNDS');
            continue;
          }

          candidates.push({
            symbol: st.symbol,
            pitRank,
            signalTsMs: asOfMs,
            signalClose: bar.close,
            slDistAbs: null,
            slDistPct,
            sortPrimary: fundRes.cumFund24h,
          });
        }

        // Tie-breaker: lowest cumFund24h, then lowest PIT rank, then symbol.localeCompare
        candidates.sort(
          (a, b) =>
            a.sortPrimary - b.sortPrimary ||
            a.pitRank - b.pitRank ||
            a.symbol.localeCompare(b.symbol)
        );
        pendingEntries = candidates;
      }
    }

    // P1-03: Close any remaining open positions deterministically on `isLastBar` BEFORE recording final dailySeries row
    if (isLastBar && openPositions.size > 0) {
      for (const sym of Array.from(openPositions.keys()).sort((a, b) => a.localeCompare(b))) {
        const pos = openPositions.get(sym)!;
        const st = states.get(sym)!;
        const costs = getTakerCostSchedule(input.costPreset, pos.pitRank);
        const exitRefPrice = st.lastKnownClose;
        const exitFillPrice = exitRefPrice * (1 - costs.exitSlipBps / 10_000);
        closePosition(pos, asOfMs, exitRefPrice, exitFillPrice, 'WINDOW_END', {
          currentBarPrices: currentBars,
          markAt: 'close',
        });
      }
    }

    // 6. Record UTC daily close equity series
    if (isUtcDayClose) {
      let unrealizedCloseUsd = 0;
      for (const pos of openPositions.values()) {
        const st = states.get(pos.symbol)!;
        unrealizedCloseUsd += pos.qty * (st.lastKnownClose - pos.entryFillPrice);
      }
      const closeEq = equityUsd + unrealizedCloseUsd;
      if (closeEq > peakCloseEquityUsd) peakCloseEquityUsd = closeEq;
      const closeDdPct =
        peakCloseEquityUsd > 0 ? ((peakCloseEquityUsd - closeEq) / peakCloseEquityUsd) * 100 : 0;
      if (closeDdPct > maxDdClosePct) maxDdClosePct = closeDdPct;
      if (closeEq > peakIntrabarEquityUsd) peakIntrabarEquityUsd = closeEq;
      if (closeDdPct > maxDdIntrabarPct) maxDdIntrabarPct = closeDdPct;
      if (!safe04Triggered && closeDdPct >= SAFE04_MAX_DD_PCT) {
        safe04Triggered = true;
        safe04TriggerTsMs = asOfMs;
      }

      const dailyRet = prevDayEquityUsd > 0 ? (closeEq - prevDayEquityUsd) / prevDayEquityUsd : 0;
      dailySeries.push({
        dayKey: formatUtcDayKey(closingDayStartMs),
        dayStartMs: closingDayStartMs,
        equityUsd: closeEq,
        dailyReturn: dailyRet,
        dailyPortfolioR: currentDayPortfolioR,
        activeSymbols: Array.from(openPositions.keys()).sort((a, b) => a.localeCompare(b)),
      });
      prevDayEquityUsd = closeEq;
      currentDayPortfolioR = 0;
    }
  }

  const metrics = buildRunMetrics({
    strategyId: input.strategyId,
    costPreset: input.costPreset,
    entryFillMode: input.entryFillMode,
    initialEquityUsd: input.initialEquityUsd,
    finalEquityUsd: equityUsd,
    trades,
    dailySeries,
    maxDdClosePct,
    maxDdIntrabarPct,
    safe04Triggered,
    safe04TriggerTsMs,
    rejectCounts,
    p0aDump: input.p0aDump ?? null,
    bootstrapIterations: input.bootstrapIterations,
    minP0AComboOverlapDays: input.minP0AComboOverlapDays,
  });

  return { metrics, trades, dailySeries };
}
