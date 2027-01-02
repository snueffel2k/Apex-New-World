import fs from 'node:fs';
import type {
  BreadthSnapshot,
  BybitInstrumentSpec,
  OhlcvBar,
  PureSignalV7,
  SignalDirection,
  SleeveId,
} from '../../src/shared/types.ts';
import { normalizeBybitSymbol } from '../../src/shared/universe.ts';
import {
  checkDualSleevePortfolioSlots,
  rankCandidates,
  resolveTickSize,
  roundLimitToMakerSide,
} from '../../src/server/execution/executionEngineV7.ts';
import {
  computeOneShotSizing,
  evaluateAdverseFundingVeto,
  evaluateDynamicFundingSqueezeVeto,
  evaluateSafe04,
  roundToTick,
} from '../../src/server/execution/safetyKernel.ts';
import { buildCausal4hBarsFrom1h } from '../../src/server/quant/barSynthesis.ts';
import { computeCausalBreadthSnapshot, passesBreadthGate } from '../../src/server/quant/breadthEngine.ts';
import { FOUR_HOUR_MS, ONE_HOUR_MS, scanPureSensorV7 } from '../../src/server/quant/pureSensorV7.ts';
import {
  S4B_DEFAULT_ACTIVATION_R,
  S4B_DEFAULT_LIMIT_TTL_MS,
  S4B_DEFAULT_MAX_SL_PCT,
  S4B_DEFAULT_TIME_STOP_HOURS,
  S4B_DEFAULT_TRAIL_R,
  scanXsecLeaderV7,
} from '../../src/server/quant/xsecLeaderSensor.ts';
import {
  COST_PRESETS,
  type CostPresetId,
  createTwinFeeRateResolver,
} from '../../src/server/research/costModel.ts';
import {
  buildMonthlyPitUniverseSchedule,
  type PitMonthlySchedule,
  resolvePitRankMapForTs,
  resolvePitUniverseForTs,
} from '../../src/server/research/pitUniverse.ts';
import {
  DAY_MS,
  deriveCausalFundingIntervalMin,
  ResearchPitStore,
} from '../../src/server/research/researchPitStore.ts';
import { computeNeweyWestHacT, computePsrDsr } from '../../src/server/research/statsV2.ts';

export type S4bVariantFamily = 'BASE' | 'V1' | 'V2' | 'V3';

export type S4bChandelierSpec =
  | { kind: 'MULT_R'; trailR: number }
  | { kind: 'MULT_R_PLUS_ATR'; trailR: number; atrMult: number };

export interface S4bStopVariantSpec {
  id: string;
  family: S4bVariantFamily;
  label: string;
  /** V1: Minimum initial SL distance in % of entry limit price (e.g. 2.5 or 3.0). */
  floorPct?: number;
  /** V2: Lookback window in closed 1h bars before entry (e.g. 12 or 24). */
  swingLookbackHours?: number;
  /** V2: ATR_1h(14) noise buffer added above HighestHigh(W). */
  swingAtrBuf?: number;
  /** V3: Lookback window in closed 1h bars before entry for bearish FVGs (default 24). */
  fvgLookbackHours?: number;
  /** V3: Choose youngest open gap or nearest gap_top above entry. */
  fvgSelection?: 'youngest' | 'nearest';
  /** V3: How gap mitigation is defined since candle i: wick (high >= gapTop) or close (close > gapTop). */
  fvgMitigation?: 'wick' | 'close';
  /** V3: ATR_1h(14) noise buffer added above gap_top. */
  fvgAtrBuf?: number;
  /** Chandelier distance rule (fixed at entry). */
  chandelier: S4bChandelierSpec;
  /** GUARD-2 max SL distance in % of entry (default 4.5). Exceeding SKIPS trade — never clamps. */
  guard2MaxSlPct?: number;
  /** Optional sensitivity flag. */
  isSensitivity?: boolean;
}

export interface HighestHighResult {
  highestHigh: number | null;
  barIdx: number | null;
  barsScanned: number;
}

export interface BearishFvgResult {
  found: boolean;
  gapTop: number | null;
  gapBottom: number | null;
  i2Idx: number | null;
  iIdx: number | null;
  ageBars: number | null;
  openGapCount: number;
}

export interface S4bStopTransformResult {
  applied: boolean;
  skippedGuard2: boolean;
  skipReason: string | null;
  baseSlPrice: number;
  baseSlDistPct: number;
  finalSlPrice: number;
  finalSlDist: number;
  finalSlDistPct: number;
  widenedByVariant: boolean;
  trailR: number;
  activationR: number;
  activationPrice: number;
  trailingStopDist: number;
  structHigh: number | null;
  gapFound: boolean;
  gapTop: number | null;
  gapBottom: number | null;
  gapAgeBars: number | null;
  openGapCount: number;
}

/**
 * Strictly causal highest high over closed 1h bars `[endBarIdx - lookbackHours + 1 .. endBarIdx]`.
 * Never inspects any bar at index `> endBarIdx`.
 */
export function computeHighestHigh1h(
  bars1h: readonly OhlcvBar[],
  endBarIdx: number,
  lookbackHours: number
): HighestHighResult {
  if (bars1h.length === 0 || endBarIdx < 0 || lookbackHours <= 0) {
    return { highestHigh: null, barIdx: null, barsScanned: 0 };
  }
  const hi = Math.min(endBarIdx, bars1h.length - 1);
  const lo = Math.max(0, hi - Math.floor(lookbackHours) + 1);
  let best = -Infinity;
  let bestIdx: number | null = null;
  let scanned = 0;
  for (let k = lo; k <= hi; k++) {
    const h = bars1h[k].high;
    if (!Number.isFinite(h)) continue;
    scanned++;
    if (h > best) {
      best = h;
      bestIdx = k;
    }
  }
  if (!Number.isFinite(best) || bestIdx === null) {
    return { highestHigh: null, barIdx: null, barsScanned: scanned };
  }
  return { highestHigh: best, barIdx: bestIdx, barsScanned: scanned };
}

/**
 * Strictly causal bearish 1h Fair Value Gap (3-candle imbalance) detector.
 * Searches triples `(i-2, i-1, i)` fully contained within closed 1h bars `[endBarIdx - lookbackHours + 1 .. endBarIdx]`:
 *   - Bearish gap condition: `Low[i-2] > High[i]`
 *   - `gap_top = Low[i-2]` must lie strictly above `entryPrice` (`gap_top > entryPrice`)
 *   - Unmitigated since candle `i`: for every closed bar `k` in `[i+1 .. endBarIdx]`,
 *     `high[k] < gap_top` (wick mitigation) or `close[k] <= gap_top` (close mitigation).
 */
export function detectOpenBearishFvg1h(
  bars1h: readonly OhlcvBar[],
  endBarIdx: number,
  lookbackHours: number,
  entryPrice: number,
  selection: 'youngest' | 'nearest' = 'youngest',
  mitigation: 'wick' | 'close' = 'wick'
): BearishFvgResult {
  const empty: BearishFvgResult = {
    found: false,
    gapTop: null,
    gapBottom: null,
    i2Idx: null,
    iIdx: null,
    ageBars: null,
    openGapCount: 0,
  };
  if (
    bars1h.length < 3 ||
    endBarIdx < 2 ||
    lookbackHours < 3 ||
    !Number.isFinite(entryPrice) ||
    entryPrice <= 0
  ) {
    return empty;
  }

  const hi = Math.min(endBarIdx, bars1h.length - 1);
  const windowStart = Math.max(0, hi - Math.floor(lookbackHours) + 1);
  const candidates: Array<{ gapTop: number; gapBottom: number; i2Idx: number; iIdx: number }> = [];

  for (let i = windowStart + 2; i <= hi; i++) {
    const lowI2 = bars1h[i - 2].low;
    const highI = bars1h[i].high;
    if (!Number.isFinite(lowI2) || !Number.isFinite(highI)) continue;
    if (!(lowI2 > highI)) continue;
    const gapTop = lowI2;
    if (!(gapTop > entryPrice)) continue;

    let filled = false;
    for (let k = i + 1; k <= hi; k++) {
      const bar = bars1h[k];
      if (mitigation === 'wick') {
        if (bar.high >= gapTop) {
          filled = true;
          break;
        }
      } else if (bar.close > gapTop) {
        filled = true;
        break;
      }
    }
    if (!filled) {
      candidates.push({ gapTop, gapBottom: highI, i2Idx: i - 2, iIdx: i });
    }
  }

  if (candidates.length === 0) return empty;

  let chosen = candidates[0];
  if (selection === 'youngest') {
    for (let c = 1; c < candidates.length; c++) {
      if (candidates[c].iIdx > chosen.iIdx) chosen = candidates[c];
    }
  } else {
    for (let c = 1; c < candidates.length; c++) {
      const cur = candidates[c];
      if (
        cur.gapTop < chosen.gapTop ||
        (cur.gapTop === chosen.gapTop && cur.iIdx > chosen.iIdx)
      ) {
        chosen = cur;
      }
    }
  }

  return {
    found: true,
    gapTop: chosen.gapTop,
    gapBottom: chosen.gapBottom,
    i2Idx: chosen.i2Idx,
    iIdx: chosen.iIdx,
    ageBars: hi - chosen.iIdx,
    openGapCount: candidates.length,
  };
}

export function formatChandelierLabel(ch: S4bChandelierSpec): string {
  if (ch.kind === 'MULT_R') return `${ch.trailR.toFixed(1)}R`;
  return `${ch.trailR.toFixed(1)}R+${ch.atrMult.toFixed(2)}ATR`;
}

/**
 * Pure, strictly causal transformer that applies V1/V2/V3 stop & Chandelier logic
 * to an `S4B_XSEC` SHORT signal. Never mutates the input signal or looks past `endBarIdx`.
 * Never clamps structural SL to 4.5% — sets `skippedGuard2 = true` instead.
 */
export function applyS4bStopVariant(
  signal: Pick<
    PureSignalV7,
    'sleeve' | 'action' | 'entryPrice' | 'swing16SlPrice' | 'atr14' | 'trailROverride' | 'activationROverride'
  >,
  bars1h: readonly OhlcvBar[],
  endBarIdx: number,
  spec: S4bStopVariantSpec
): S4bStopTransformResult {
  const entryPrice = signal.entryPrice;
  const baseSlPrice = signal.swing16SlPrice;
  const atr1h = signal.atr14;
  const baseSlDist = Math.abs(baseSlPrice - entryPrice);
  const baseSlDistPct = entryPrice > 0 ? (baseSlDist / entryPrice) * 100 : 0;
  const activationR = signal.activationROverride ?? S4B_DEFAULT_ACTIVATION_R;
  const maxSlPct = spec.guard2MaxSlPct ?? S4B_DEFAULT_MAX_SL_PCT;

  const computeTrailingDist = (slDist: number, ch: S4bChandelierSpec): number => {
    if (ch.kind === 'MULT_R') return ch.trailR * slDist;
    return ch.trailR * slDist + ch.atrMult * atr1h;
  };

  if (signal.sleeve !== 'S4B_XSEC' || signal.action !== 'SHORT') {
    const tr = signal.trailROverride ?? S4B_DEFAULT_TRAIL_R;
    return {
      applied: false,
      skippedGuard2: false,
      skipReason: null,
      baseSlPrice,
      baseSlDistPct,
      finalSlPrice: baseSlPrice,
      finalSlDist: baseSlDist,
      finalSlDistPct: baseSlDistPct,
      widenedByVariant: false,
      trailR: tr,
      activationR,
      activationPrice:
        signal.action === 'LONG' ? entryPrice + activationR * baseSlDist : entryPrice - activationR * baseSlDist,
      trailingStopDist: tr * baseSlDist,
      structHigh: null,
      gapFound: false,
      gapTop: null,
      gapBottom: null,
      gapAgeBars: null,
      openGapCount: 0,
    };
  }

  let finalSlPrice = baseSlPrice;
  let structHigh: number | null = null;
  let gapRes: BearishFvgResult = {
    found: false,
    gapTop: null,
    gapBottom: null,
    i2Idx: null,
    iIdx: null,
    ageBars: null,
    openGapCount: 0,
  };

  if (spec.family === 'V1') {
    if (spec.floorPct !== undefined && spec.floorPct > 0) {
      const floorSlPrice = entryPrice * (1 + spec.floorPct / 100);
      if (floorSlPrice > finalSlPrice) finalSlPrice = floorSlPrice;
    }
  } else if (spec.family === 'V2') {
    const lookback = spec.swingLookbackHours ?? 24;
    const buf = spec.swingAtrBuf ?? 0.25;
    const hh = computeHighestHigh1h(bars1h, endBarIdx, lookback);
    structHigh = hh.highestHigh;
    if (hh.highestHigh !== null && Number.isFinite(atr1h) && atr1h > 0) {
      const structSlPrice = hh.highestHigh + buf * atr1h;
      if (structSlPrice > finalSlPrice) finalSlPrice = structSlPrice;
    }
  } else if (spec.family === 'V3') {
    const lookback = spec.fvgLookbackHours ?? 24;
    const buf = spec.fvgAtrBuf ?? 0.25;
    const sel = spec.fvgSelection ?? 'youngest';
    const mit = spec.fvgMitigation ?? 'wick';
    gapRes = detectOpenBearishFvg1h(bars1h, endBarIdx, lookback, entryPrice, sel, mit);
    if (gapRes.found && gapRes.gapTop !== null && Number.isFinite(atr1h) && atr1h > 0) {
      const gapSlPrice = gapRes.gapTop + buf * atr1h;
      if (gapSlPrice > finalSlPrice) finalSlPrice = gapSlPrice;
    }
  }

  const finalSlDist = finalSlPrice - entryPrice;
  const finalSlDistPct = entryPrice > 0 ? (finalSlDist / entryPrice) * 100 : 0;
  const widenedByVariant = finalSlPrice > baseSlPrice + 1e-12;

  if (maxSlPct > 0 && finalSlDistPct > maxSlPct + 1e-12) {
    return {
      applied: true,
      skippedGuard2: true,
      skipReason: `GUARD2_${spec.family}_SL_${finalSlDistPct.toFixed(2)}PCT_GT_${maxSlPct.toFixed(1)}PCT`,
      baseSlPrice,
      baseSlDistPct,
      finalSlPrice,
      finalSlDist,
      finalSlDistPct,
      widenedByVariant,
      trailR: spec.chandelier.trailR,
      activationR,
      activationPrice: entryPrice - activationR * finalSlDist,
      trailingStopDist: computeTrailingDist(finalSlDist, spec.chandelier),
      structHigh,
      gapFound: gapRes.found,
      gapTop: gapRes.gapTop,
      gapBottom: gapRes.gapBottom,
      gapAgeBars: gapRes.ageBars,
      openGapCount: gapRes.openGapCount,
    };
  }

  return {
    applied: true,
    skippedGuard2: false,
    skipReason: null,
    baseSlPrice,
    baseSlDistPct,
    finalSlPrice,
    finalSlDist,
    finalSlDistPct,
    widenedByVariant,
    trailR: spec.chandelier.trailR,
    activationR,
    activationPrice: entryPrice - activationR * finalSlDist,
    trailingStopDist: computeTrailingDist(finalSlDist, spec.chandelier),
    structHigh,
    gapFound: gapRes.found,
    gapTop: gapRes.gapTop,
    gapBottom: gapRes.gapBottom,
    gapAgeBars: gapRes.ageBars,
    openGapCount: gapRes.openGapCount,
  };
}

export interface WickRecoveryCheck {
  reached: boolean;
  maxFavorableR: number;
  barsChecked: number;
}

/**
 * Post-exit forensic diagnostic ONLY (never used for trade decisions):
 * Checks whether a stopped-out SHORT trade reached `>= targetR * slDist` in favorable direction
 * strictly within the next `horizonHours` closed 1h bars after the exit bar.
 */
export function checkWickRecoveryAfterShortStop(
  bars1h: readonly OhlcvBar[],
  entryPrice: number,
  slPrice: number,
  exitBarIdx: number,
  horizonHours = 48,
  targetR = 1.5
): WickRecoveryCheck {
  const slDist = slPrice - entryPrice;
  if (!(slDist > 0) || exitBarIdx < 0 || exitBarIdx + 1 >= bars1h.length) {
    return { reached: false, maxFavorableR: 0, barsChecked: 0 };
  }
  const end = Math.min(bars1h.length - 1, exitBarIdx + Math.floor(horizonHours));
  const exitBarOpen = bars1h[exitBarIdx].open_time;
  const maxOpenMs = exitBarOpen + horizonHours * ONE_HOUR_MS;
  let minLow = Infinity;
  let barsChecked = 0;
  for (let k = exitBarIdx + 1; k <= end; k++) {
    if (bars1h[k].open_time > maxOpenMs) break;
    if (Number.isFinite(bars1h[k].low) && bars1h[k].low < minLow) {
      minLow = bars1h[k].low;
    }
    barsChecked++;
  }
  if (!Number.isFinite(minLow) || barsChecked === 0) {
    return { reached: false, maxFavorableR: 0, barsChecked: 0 };
  }
  const maxFavR = (entryPrice - minLow) / slDist;
  return {
    reached: maxFavR >= targetR - 1e-12,
    maxFavorableR: maxFavR,
    barsChecked,
  };
}

// =====================================================================
// Precomputed Dataset & Faithful Fast v8.0-LEAN Replay Engine
// =====================================================================

export interface LoadedPitDataset {
  tag: '48M' | 'ERA0';
  symbols: string[];
  bars1hBySymbol: Map<string, OhlcvBar[]>;
  barIdxByTsBySymbol: Map<string, Map<number, number>>;
  bars4hBySymbol: Map<string, OhlcvBar[]>;
  fundingBySymbol: Map<string, Map<number, number>>;
  fundingIntervalPointsBySymbol: Map<string, Array<{ tsMs: number; intervalMin: number }>>;
  deliveryTimeBySymbol: Map<string, number>;
  instruments: Map<string, BybitInstrumentSpec>;
  pitSchedule: PitMonthlySchedule;
  startMs: number;
  endMs: number;
}

export function loadPitDatasetForResearch(params: {
  tag: '48M' | 'ERA0';
  dbPath: string;
  startMs: number;
  endMs: number;
  minMaturityDays: number;
  scheduleStartMs?: number;
  medianTurnoverDays?: number;
}): LoadedPitDataset {
  const { tag, dbPath, startMs, endMs, minMaturityDays, scheduleStartMs, medianTurnoverDays = 180 } = params;
  if (!fs.existsSync(dbPath)) {
    throw new Error(`PIT DB not found: ${dbPath}`);
  }
  const store = new ResearchPitStore(dbPath);
  try {
    const pitSchedule = buildMonthlyPitUniverseSchedule(store, {
      startMs: scheduleStartMs ?? startMs,
      endMs,
      minMaturityDays,
      medianTurnoverDays,
      enterTopN: 40,
      exitKeepTopN: 50,
    });
    const scheduledSet = new Set<string>(pitSchedule.allSymbols);
    const rawInstruments = store.getInstruments();
    const metaBySym = new Map(rawInstruments.map((i) => [i.symbol, i]));
    const warmupStart = startMs - 90 * DAY_MS;

    const bars1hBySymbol = new Map<string, OhlcvBar[]>();
    const barIdxByTsBySymbol = new Map<string, Map<number, number>>();
    const bars4hBySymbol = new Map<string, OhlcvBar[]>();
    const fundingBySymbol = new Map<string, Map<number, number>>();
    const fundingIntervalPointsBySymbol = new Map<string, Array<{ tsMs: number; intervalMin: number }>>();
    const deliveryTimeBySymbol = new Map<string, number>();
    const instruments = new Map<string, BybitInstrumentSpec>();
    const symbols: string[] = [];

    for (const sym of Array.from(scheduledSet).sort((a, b) => a.localeCompare(b))) {
      const meta = metaBySym.get(sym);
      if (!meta) continue;
      const bars = store.getKlines(sym, '1h', warmupStart, endMs);
      if (bars.length === 0) continue;
      symbols.push(sym);
      bars1hBySymbol.set(sym, bars);
      const idxMap = new Map<number, number>();
      for (let i = 0; i < bars.length; i++) idxMap.set(bars[i].open_time, i);
      barIdxByTsBySymbol.set(sym, idxMap);
      bars4hBySymbol.set(sym, buildCausal4hBarsFrom1h(bars));

      const fMap = store.getFundingMap(sym, warmupStart, endMs);
      fundingBySymbol.set(sym, fMap);
      const sortedF = Array.from(fMap.entries())
        .filter(([ts, rate]) => Number.isFinite(ts) && Number.isFinite(rate))
        .sort((a, b) => a[0] - b[0]);
      const pts: Array<{ tsMs: number; intervalMin: number }> = [];
      for (let i = 1; i < sortedF.length; i++) {
        const dtMin = deriveCausalFundingIntervalMin(sortedF[i][0] - sortedF[i - 1][0]);
        if (dtMin !== null) pts.push({ tsMs: sortedF[i][0], intervalMin: dtMin });
      }
      fundingIntervalPointsBySymbol.set(sym, pts);

      if (meta.deliveryTimeMs !== null) {
        deliveryTimeBySymbol.set(sym, meta.deliveryTimeMs);
      }
      // Causally set 'Trading' when deliveryTimeMs lies strictly in the future relative to startMs
      const causallyTrading =
        meta.status === 'Closed' &&
        meta.deliveryTimeMs !== null &&
        meta.deliveryTimeMs > Math.ceil(startMs / ONE_HOUR_MS) * ONE_HOUR_MS;
      instruments.set(sym, {
        symbol: meta.symbol,
        minQty: meta.minQty,
        qtyStep: meta.qtyStep,
        tickSize: meta.tickSize,
        minNotionalUsd: meta.minNotionalUsd,
        maxLeverage: meta.maxLeverage,
        fundingIntervalMin: meta.fundingIntervalMin,
        contractStatus: causallyTrading ? 'Trading' : meta.status,
        isPreListing: meta.isPreListing,
      });
    }

    return {
      tag,
      symbols,
      bars1hBySymbol,
      barIdxByTsBySymbol,
      bars4hBySymbol,
      fundingBySymbol,
      fundingIntervalPointsBySymbol,
      deliveryTimeBySymbol,
      instruments,
      pitSchedule,
      startMs,
      endMs,
    };
  } finally {
    store.close();
  }
}

export interface PrecomputedSignalsBundle {
  data: LoadedPitDataset;
  alignedStart: number;
  alignedEnd: number;
  breadthByHour: Map<number, BreadthSnapshot>;
  e1SignalsByHour: Map<number, PureSignalV7[]>;
  s4bSignalsByHour: Map<number, PureSignalV7[]>;
  activeHours: number[];
  /** Hourly causal funding rate and interval lookup (forward-filled) for exact veto & settlement checks. */
  resolveFundingState: (sym: string, hourOpenMs: number) => { rate: number; intervalMin: number; isSettlement: boolean };
  fundingSeriesBySymbol: Map<string, Array<{ ts: number; rate: number; intervalMin: number }>>;
}

function binarySearchBarAtOrBefore(bars: readonly OhlcvBar[], openTimeMs: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid].open_time <= openTimeMs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * Precomputes ALL strictly causal E1_PURE signals, S4B_XSEC signals (at 00:00 UTC),
 * and ALL40_40PCT breadth snapshots using the EXACT production sensors and exact
 * slicing windows from `fullStackReplay.ts` + `executionEngineV7.ts`.
 */
export function precomputeCausalSignals(data: LoadedPitDataset): PrecomputedSignalsBundle {
  const alignedStart = Math.ceil(data.startMs / ONE_HOUR_MS) * ONE_HOUR_MS;
  const alignedEnd = Math.floor(data.endMs / ONE_HOUR_MS) * ONE_HOUR_MS;

  // Build exact forward-filled funding timelines matching DigitalTwin
  const fundingSeriesBySymbol = new Map<string, Array<{ ts: number; rate: number; intervalMin: number }>>();
  const fundingLookupBySym = new Map<string, { ts: number[]; rate: number[]; intervalMin: number[]; exactSet: Map<number, number> }>();
  for (const sym of data.symbols) {
    const rawMap = data.fundingBySymbol.get(sym) ?? new Map<number, number>();
    const pts = data.fundingIntervalPointsBySymbol.get(sym) ?? [];
    const sortedEntries = Array.from(rawMap.entries())
      .filter(([ts, rate]) => Number.isFinite(ts) && Number.isFinite(rate))
      .sort((a, b) => a[0] - b[0]);
    const ivByTs = new Map<number, number>();
    for (const p of pts) ivByTs.set(p.tsMs, p.intervalMin);

    let curIv = data.instruments.get(sym)?.fundingIntervalMin ?? 480;
    let curRate = 0.0001;
    const tsArr: number[] = [];
    const rateArr: number[] = [];
    const ivArr: number[] = [];
    const exactSet = new Map<number, number>();
    const series: Array<{ ts: number; rate: number; intervalMin: number }> = [];

    for (const [ts, rate] of sortedEntries) {
      const iv = ivByTs.get(ts);
      if (iv !== undefined) curIv = iv;
      curRate = rate;
      tsArr.push(ts);
      rateArr.push(curRate);
      ivArr.push(curIv);
      exactSet.set(ts, rate);
      series.push({ ts, rate: curRate, intervalMin: curIv });
    }
    fundingSeriesBySymbol.set(sym, series);
    fundingLookupBySym.set(sym, { ts: tsArr, rate: rateArr, intervalMin: ivArr, exactSet });
  }

  const resolveFundingState = (sym: string, hourOpenMs: number) => {
    const lk = fundingLookupBySym.get(sym);
    const defaultIv = data.instruments.get(sym)?.fundingIntervalMin ?? 480;
    if (!lk || lk.ts.length === 0) {
      return { rate: 0.0001, intervalMin: defaultIv, isSettlement: false };
    }
    let lo = 0;
    let hi = lk.ts.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (lk.ts[mid] <= hourOpenMs) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const exact = lk.exactSet.get(hourOpenMs);
    if (ans < 0) return { rate: 0.0001, intervalMin: defaultIv, isSettlement: exact !== undefined };
    return {
      rate: exact !== undefined ? exact : lk.rate[ans],
      intervalMin: lk.intervalMin[ans],
      isSettlement: exact !== undefined,
    };
  };

  // Step 1: Identify candidate E1 hours superset (same safety margin as run-v80-fullstack-parity.ts)
  const e1HoursSet = new Set<number>();
  for (const sym of data.symbols) {
    const ltf = data.bars1hBySymbol.get(sym);
    const htf = data.bars4hBySymbol.get(sym);
    if (!ltf || !htf || ltf.length === 0) continue;
    const sigs = scanPureSensorV7({
      symbol: sym,
      ltfBars: ltf,
      htfBars: htf,
      options: {
        htfSuperTrendFactor: 2.5,
        htfSuperTrendAtrPeriod: 10,
        htfAdxThreshold: 19.0,
        wt1Threshold: 23.0,
        includeRejected: false,
      },
    });
    for (const s of sigs) {
      if (s.entryTsMs < alignedStart || s.entryTsMs > alignedEnd) continue;
      const rankMap = resolvePitRankMapForTs(data.pitSchedule, s.entryTsMs);
      const rank = rankMap?.get(sym);
      if (rank === undefined || rank > 15) continue;
      e1HoursSet.add(s.entryTsMs);
    }
  }

  // Step 2: Evaluate exact production slices at every E1 candidate hour AND every 00:00 UTC hour
  const breadthByHour = new Map<number, BreadthSnapshot>();
  const e1SignalsByHour = new Map<number, PureSignalV7[]>();
  const s4bSignalsByHour = new Map<number, PureSignalV7[]>();
  const activeHours: number[] = [];

  for (let hourOpenMs = alignedStart; hourOpenMs <= alignedEnd; hourOpenMs += ONE_HOUR_MS) {
    const is00Utc = new Date(hourOpenMs).getUTCHours() === 0;
    const hasE1Cand = e1HoursSet.has(hourOpenMs);
    if (!is00Utc && !hasE1Cand) continue;

    const prevBarOpenMs = hourOpenMs - ONE_HOUR_MS;
    const activeSymbolsRaw = resolvePitUniverseForTs(data.pitSchedule, hourOpenMs);
    const activeSymbols = Array.from(new Set(activeSymbolsRaw.map(normalizeBybitSymbol))).filter((s) => {
      const deliv = data.deliveryTimeBySymbol.get(s);
      return !(deliv !== undefined && hourOpenMs >= deliv) && data.bars1hBySymbol.has(s);
    });
    if (activeSymbols.length === 0) continue;

    const direct1h = new Map<string, readonly OhlcvBar[]>();
    const direct4h = new Map<string, readonly OhlcvBar[]>();
    for (const sym of activeSymbols) {
      const a1 = data.bars1hBySymbol.get(sym)!;
      const idx1 = binarySearchBarAtOrBefore(a1, prevBarOpenMs);
      if (idx1 >= 0) direct1h.set(sym, a1.slice(Math.max(0, idx1 - 2_050), idx1 + 1));
      const a4 = data.bars4hBySymbol.get(sym)!;
      const idx4 = binarySearchBarAtOrBefore(a4, hourOpenMs - FOUR_HOUR_MS);
      if (idx4 >= 0) direct4h.set(sym, a4.slice(Math.max(0, idx4 - 300), idx4 + 1));
    }

    const breadth = computeCausalBreadthSnapshot(direct1h, hourOpenMs, 'ALL40_40PCT', activeSymbols);
    breadthByHour.set(hourOpenMs, breadth);

    const e1Fresh: PureSignalV7[] = [];
    const rankMap = resolvePitRankMapForTs(data.pitSchedule, hourOpenMs);
    if (rankMap && hasE1Cand) {
      for (const sym of activeSymbols) {
        const rank = rankMap.get(sym);
        if (rank === undefined || rank < 1 || rank > 15) continue;
        const ltf = direct1h.get(sym);
        const htf = direct4h.get(sym);
        if (!ltf || !htf || ltf.length === 0) continue;
        const sensorLtf = ltf.length > 1_000 ? ltf.slice(-1_000) : ltf;
        const sensorHtf = htf.length > 260 ? htf.slice(-260) : htf;
        const found = scanPureSensorV7({
          symbol: sym,
          ltfBars: sensorLtf,
          htfBars: sensorHtf,
          options: {
            htfSuperTrendFactor: 2.5,
            htfSuperTrendAtrPeriod: 10,
            htfAdxThreshold: 20.0,
            wt1Threshold: 24.0,
            includeRejected: false,
          },
        });
        for (const sig of found) {
          if (sig.passesE1Pure && sig.entryTsMs === hourOpenMs) {
            e1Fresh.push({ ...sig, sleeve: 'E1_PURE' });
          }
        }
      }
    }
    if (e1Fresh.length > 0) e1SignalsByHour.set(hourOpenMs, e1Fresh);

    if (is00Utc) {
      const s4bFresh = scanXsecLeaderV7({
        bars1hBySymbol: direct1h,
        bars4hBySymbol: direct4h,
        breadth,
        targetBarOpenTimeMs: prevBarOpenMs,
        options: {
          rebalanceUtcHour: 0,
          htfSuperTrendFactor: 2.5,
          htfSuperTrendAtrPeriod: 10,
          s4bMaxSlPct: 4.5,
          limitTtlMs: S4B_DEFAULT_LIMIT_TTL_MS,
          timeStopHours: S4B_DEFAULT_TIME_STOP_HOURS,
          trailR: S4B_DEFAULT_TRAIL_R,
          activationR: S4B_DEFAULT_ACTIVATION_R,
          allowLong: false,
          includeRejected: false,
          universeSymbols: activeSymbols,
          requireSignedMomentum: true,
        },
      });
      if (s4bFresh.length > 0) s4bSignalsByHour.set(hourOpenMs, s4bFresh);
    }

    if (e1Fresh.length > 0 || (s4bSignalsByHour.get(hourOpenMs)?.length ?? 0) > 0) {
      activeHours.push(hourOpenMs);
    }
  }

  return {
    data,
    alignedStart,
    alignedEnd,
    breadthByHour,
    e1SignalsByHour,
    s4bSignalsByHour,
    activeHours,
    resolveFundingState,
    fundingSeriesBySymbol,
  };
}

export type ExitReasonType = 'INITIAL_SL' | 'TRAIL_SL' | 'TIME_STOP' | 'DELISTING' | 'EOD';

export interface SimTradeRecord {
  id: number;
  sleeve: SleeveId;
  symbol: string;
  side: SignalDirection;
  signalEntryTsMs: number;
  openedAtMs: number;
  closedAtMs: number;
  openBarIdx: number;
  exitBarIdx: number;
  holdHours: number;
  rolloverCount: number;
  entryPrice: number;
  exitPrice: number;
  slPrice: number;
  baseSlPrice: number;
  baseSlDistPct: number;
  slDistPct: number;
  widenedByVariant: boolean;
  leverage: number;
  qty: number;
  riskUsd: number;
  baseUnitRiskUsd: number;
  grossPriceUsd: number;
  feeSlipUsd: number;
  fundingUsd: number;
  realisedPnlUsd: number;
  grossPriceR: number;
  feeSlipR: number;
  fundingR: number;
  trueR: number;
  portfolioR: number;
  exitReason: ExitReasonType;
  trailActivated: boolean;
  trailActivatedAtMs: number | null;
  mfePrice: number;
  mfeR: number;
  mfeAfterActR: number | null;
  givebackAfterActGrossR: number | null;
  givebackAfterActNetR: number | null;
  gapFound: boolean;
  gapTop: number | null;
  structHigh: number | null;
  entryBullShare: number;
  entryRegimeBucket: 'BEAR_LOW_BREADTH' | 'NEUTRAL_CHOP' | 'BULL_HIGH_BREADTH';
  wickRec10R48h: boolean | null;
  wickRec15R48h: boolean | null;
  wickRec20R48h: boolean | null;
}

export interface SimSkippedS4bSignal {
  entryTsMs: number;
  symbol: string;
  baseSlDistPct: number;
  proposedSlDistPct: number;
  reason: string;
  gapFound: boolean;
  bullShare: number;
  regimeBucket: 'BEAR_LOW_BREADTH' | 'NEUTRAL_CHOP' | 'BULL_HIGH_BREADTH';
}

export interface FastReplayOptions {
  bundle: PrecomputedSignalsBundle;
  variant: S4bStopVariantSpec;
  presetId: CostPresetId;
  initialEquityUsd: number;
  mode: 'COUPLED' | 'S4B_STANDALONE';
  /** Optional explicit list of S4B signal IDs to skip (for counterfactual evaluation). */
  onlyAllowSignalKeys?: ReadonlySet<string>;
}

export interface FastReplayResult {
  trades: SimTradeRecord[];
  skippedS4b: SimSkippedS4bSignal[];
  s4bSignalsEvaluated: number;
  s4bGapMatchedSignals: number;
  filledOrders: number;
  expiredOrders: number;
  initialEquityUsd: number;
  finalEquityUsd: number;
  maxIntraDdPct: number;
  maxCloseDdPct: number;
  maxUnderwaterDays: number;
  killSwitchTriggered: boolean;
  killSwitchAtMs: number | null;
  dailyDates: string[];
  dailyReturns: number[];
  dailyEquities: number[];
  delistingEvents: number;
}

interface PendingSimOrder {
  orderId: number;
  signalId: string;
  sleeve: SleeveId;
  symbol: string;
  side: SignalDirection;
  qty: number;
  limitPrice: number;
  slPrice: number;
  baseSlPrice: number;
  baseSlDistPct: number;
  slDistPct: number;
  widenedByVariant: boolean;
  structuralSlDist: number;
  trailingStopDist: number;
  activationPrice: number;
  trailR: number;
  activationR: number;
  limitTtlMs: number;
  timeStopHours: number;
  riskUsd: number;
  baseUnitRiskUsd: number;
  leverage: number;
  tickSize: number;
  createdAtMs: number;
  signalEntryTsMs: number;
  gapFound: boolean;
  gapTop: number | null;
  structHigh: number | null;
  entryBullShare: number;
}

interface OpenSimPosition {
  id: number;
  sleeve: SleeveId;
  symbol: string;
  side: SignalDirection;
  qty: number;
  entryPrice: number;
  markPrice: number;
  prevMarkPrice: number;
  initialSlPrice: number;
  currentSlPrice: number;
  baseSlPrice: number;
  baseSlDistPct: number;
  slDistPct: number;
  widenedByVariant: boolean;
  structuralSlDist: number;
  trailingStopDist: number;
  activationPrice: number;
  trailR: number;
  activationR: number;
  trailActivated: boolean;
  trailActivatedAtMs: number | null;
  timeStopHours: number;
  timeStopAnchorMs: number;
  rolloverCount: number;
  riskUsd: number;
  baseUnitRiskUsd: number;
  leverage: number;
  tickSize: number;
  openFeeUsd: number;
  accumulatedFundingUsd: number;
  signalEntryTsMs: number;
  openedAtMs: number;
  openBarIdx: number;
  mfePrice: number;
  mfeAfterActPrice: number | null;
  gapFound: boolean;
  gapTop: number | null;
  structHigh: number | null;
  entryBullShare: number;
  forcedCloseReason: ExitReasonType | null;
}

function classifyRegimeBucket(bullShare: number): 'BEAR_LOW_BREADTH' | 'NEUTRAL_CHOP' | 'BULL_HIGH_BREADTH' {
  if (bullShare > 0.55) return 'BULL_HIGH_BREADTH';
  if (bullShare > 0.40) return 'NEUTRAL_CHOP';
  return 'BEAR_LOW_BREADTH';
}

function roundStepTwin(val: number, step: number): number {
  if (!Number.isFinite(val)) return 0;
  if (!Number.isFinite(step) || step <= 0) return val;
  const inv = 1 / step;
  return Math.round(val * inv) / inv;
}

function defaultTickSizeForPrice(price: number): number {
  if (price >= 1000) return 0.1;
  if (price >= 100) return 0.01;
  if (price >= 10) return 0.001;
  if (price >= 1) return 0.0001;
  if (price >= 0.01) return 0.00001;
  return 0.000001;
}

/**
 * Faithful in-memory replica of `runFullStackReplay` + `BybitV5DigitalTwin` + `ExecutionEngineV7`
 * + `ReconcilerWatchdog` (`BAR_1H_MARK`, `POST_ONLY`, `2bp` queue cross, `NEW-04` rollover,
 * `M-14` priority, `M-15` dynamic funding squeeze veto, `GUARD-2`, `M-20` leverage, `SAFE-04`,
 * native per-tier VIP-0 fees, exact causal funding & delisting settlement).
 */
export function runFastV80Replay(opts: FastReplayOptions): FastReplayResult {
  const { bundle, variant, presetId, initialEquityUsd, mode } = opts;
  const { data, alignedStart, alignedEnd, breadthByHour, e1SignalsByHour, s4bSignalsByHour } = bundle;
  const presetCal = COST_PRESETS[presetId].twinCalibration;
  const rawFeeResolver = createTwinFeeRateResolver(presetId);
  const feeResolver =
    rawFeeResolver ??
    ((_sym: string, isMaker: boolean) => (isMaker ? presetCal.makerFeeRate : presetCal.takerFeeRate));
  const queueCrossFrac = presetCal.postOnlyQueueCrossBps / 10_000;
  const delistingSlipFrac = 50 / 10_000;
  const delistingFeeRate = 0.0005;
  const riskPct = 0.5;
  const maxOpenSlots = mode === 'COUPLED' ? 5 : 2;
  const maxSameDir = mode === 'COUPLED' ? 3 : 2;
  const e1MaxSlots = mode === 'COUPLED' ? 3 : 0;
  const e1MaxSameDir = mode === 'COUPLED' ? 2 : 0;
  const s4bMaxSlots = 2;
  const s4bMaxSameDir = 2;
  const s4bEnabled = true;

  let walletBalanceUsd = initialEquityUsd;
  let peakEquityUsd = initialEquityUsd;
  let maxIntraDdPct = 0;
  let maxCloseDdPct = 0;
  let killSwitchHalted = false;
  let killSwitchAtMs: number | null = null;
  let nextSeq = 1;
  let filledOrders = 0;
  let expiredOrders = 0;
  let delistingEvents = 0;
  let s4bSignalsEvaluated = 0;
  let s4bGapMatchedSignals = 0;

  const openPositions = new Map<string, OpenSimPosition>();
  const pendingOrders = new Map<string, PendingSimOrder>();
  const trades: SimTradeRecord[] = [];
  const skippedS4b: SimSkippedS4bSignal[] = [];
  const delistedSet = new Set<string>();
  const lastPriceBySym = new Map<string, number>();

  const dailyDates: string[] = [];
  const dailyReturns: number[] = [];
  const dailyEquities: number[] = [];
  let prevDayEq = initialEquityUsd;
  let curDayKey = new Date(alignedStart).toISOString().slice(0, 10);

  const computeMetrics = () => {
    let upnl = 0;
    let posIm = 0;
    for (const p of openPositions.values()) {
      upnl += p.side === 'LONG' ? (p.markPrice - p.entryPrice) * p.qty : (p.entryPrice - p.markPrice) * p.qty;
      const notional = p.entryPrice * p.qty;
      posIm += notional / Math.max(1, p.leverage) + notional * feeResolver(p.symbol, false);
    }
    let ordIm = 0;
    for (const o of pendingOrders.values()) {
      const notional = o.limitPrice * o.qty;
      ordIm += notional / Math.max(1, o.leverage) + notional * feeResolver(o.symbol, false);
    }
    const eq = walletBalanceUsd + upnl;
    const free = Math.max(0, walletBalanceUsd - posIm - ordIm);
    return { eq, free };
  };

  const trackEq = (eq: number) => {
    if (eq > peakEquityUsd) peakEquityUsd = eq;
    if (peakEquityUsd > 0 && eq < peakEquityUsd) {
      const dd = ((peakEquityUsd - eq) / peakEquityUsd) * 100;
      if (dd > maxIntraDdPct) maxIntraDdPct = dd;
    }
  };

  const closePosition = (
    pos: OpenSimPosition,
    exitPriceRaw: number,
    closedAtMs: number,
    exitBarIdx: number,
    reason: ExitReasonType,
    overrideFeeRate?: number
  ) => {
    const exitFeeRate = overrideFeeRate ?? feeResolver(pos.symbol, false);
    const exitPrice = roundStepTwin(Math.max(pos.tickSize, exitPriceRaw), pos.tickSize);
    const closeFeeUsd = Number((exitPrice * pos.qty * exitFeeRate).toFixed(6));
    const grossPriceUsd =
      pos.side === 'LONG'
        ? (exitPrice - pos.entryPrice) * pos.qty
        : (pos.entryPrice - exitPrice) * pos.qty;
    walletBalanceUsd = Number((walletBalanceUsd + grossPriceUsd - closeFeeUsd).toFixed(6));
    const totalFeeUsd = Number((pos.openFeeUsd + closeFeeUsd).toFixed(6));
    const realisedPnlUsd = Number((grossPriceUsd - totalFeeUsd + pos.accumulatedFundingUsd).toFixed(6));
    const grossPriceR = grossPriceUsd / pos.riskUsd;
    const feeSlipR = -totalFeeUsd / pos.riskUsd;
    const fundingR = pos.accumulatedFundingUsd / pos.riskUsd;
    const trueR = realisedPnlUsd / pos.riskUsd;
    const portfolioR = realisedPnlUsd / pos.baseUnitRiskUsd;
    const mfeR =
      pos.side === 'LONG'
        ? (pos.mfePrice - pos.entryPrice) / pos.structuralSlDist
        : (pos.entryPrice - pos.mfePrice) / pos.structuralSlDist;

    let mfeAfterActR: number | null = null;
    let givebackAfterActGrossR: number | null = null;
    let givebackAfterActNetR: number | null = null;
    if (pos.trailActivated && pos.mfeAfterActPrice !== null) {
      mfeAfterActR =
        pos.side === 'LONG'
          ? (pos.mfeAfterActPrice - pos.entryPrice) / pos.structuralSlDist
          : (pos.entryPrice - pos.mfeAfterActPrice) / pos.structuralSlDist;
      givebackAfterActGrossR = mfeAfterActR - grossPriceR;
      givebackAfterActNetR = mfeAfterActR - trueR;
    }

    let wick10: boolean | null = null;
    let wick15: boolean | null = null;
    let wick20: boolean | null = null;
    if (pos.sleeve === 'S4B_XSEC' && pos.side === 'SHORT' && reason === 'INITIAL_SL') {
      const bars = data.bars1hBySymbol.get(pos.symbol);
      if (bars && exitBarIdx >= 0) {
        wick10 = checkWickRecoveryAfterShortStop(bars, pos.entryPrice, pos.initialSlPrice, exitBarIdx, 48, 1.0).reached;
        wick15 = checkWickRecoveryAfterShortStop(bars, pos.entryPrice, pos.initialSlPrice, exitBarIdx, 48, 1.5).reached;
        wick20 = checkWickRecoveryAfterShortStop(bars, pos.entryPrice, pos.initialSlPrice, exitBarIdx, 48, 2.0).reached;
      }
    }

    trades.push({
      id: pos.id,
      sleeve: pos.sleeve,
      symbol: pos.symbol,
      side: pos.side,
      signalEntryTsMs: pos.signalEntryTsMs,
      openedAtMs: pos.openedAtMs,
      closedAtMs,
      openBarIdx: pos.openBarIdx,
      exitBarIdx,
      holdHours: Math.max(0, (closedAtMs - pos.openedAtMs) / ONE_HOUR_MS),
      rolloverCount: pos.rolloverCount,
      entryPrice: pos.entryPrice,
      exitPrice,
      slPrice: pos.initialSlPrice,
      baseSlPrice: pos.baseSlPrice,
      baseSlDistPct: pos.baseSlDistPct,
      slDistPct: pos.slDistPct,
      widenedByVariant: pos.widenedByVariant,
      leverage: pos.leverage,
      qty: pos.qty,
      riskUsd: pos.riskUsd,
      baseUnitRiskUsd: pos.baseUnitRiskUsd,
      grossPriceUsd,
      feeSlipUsd: -totalFeeUsd,
      fundingUsd: pos.accumulatedFundingUsd,
      realisedPnlUsd,
      grossPriceR,
      feeSlipR,
      fundingR,
      trueR,
      portfolioR,
      exitReason: reason,
      trailActivated: pos.trailActivated,
      trailActivatedAtMs: pos.trailActivatedAtMs,
      mfePrice: pos.mfePrice,
      mfeR,
      mfeAfterActR,
      givebackAfterActGrossR,
      givebackAfterActNetR,
      gapFound: pos.gapFound,
      gapTop: pos.gapTop,
      structHigh: pos.structHigh,
      entryBullShare: pos.entryBullShare,
      entryRegimeBucket: classifyRegimeBucket(pos.entryBullShare),
      wickRec10R48h: wick10,
      wickRec15R48h: wick15,
      wickRec20R48h: wick20,
    });
    openPositions.delete(pos.symbol);
  };

  const resolveBarAndIdx = (sym: string, openTimeMs: number): { bar: OhlcvBar; idx: number } | null => {
    const idx = data.barIdxByTsBySymbol.get(sym)?.get(openTimeMs);
    if (idx === undefined) return null;
    const bar = data.bars1hBySymbol.get(sym)?.[idx];
    return bar ? { bar, idx } : null;
  };

  const resolveRefPrice = (sym: string, hourOpenMs: number): number | null => {
    const prev = resolveBarAndIdx(sym, hourOpenMs - ONE_HOUR_MS);
    if (prev && prev.bar.close > 0) return prev.bar.close;
    const cur = resolveBarAndIdx(sym, hourOpenMs);
    if (cur && cur.bar.open > 0) return cur.bar.open;
    return lastPriceBySym.get(sym) ?? null;
  };

  const slotConfig = {
    s4bEnabled,
    maxOpenSlots,
    maxSameDir,
    e1MaxSlots,
    e1MaxSameDir,
    s4bMaxSlots,
    s4bMaxSameDir,
  };

  // Track last 24h closed trades for SAFE-04 efficiently
  let recentCloseCursor = 0;

  for (let hourOpenMs = alignedStart; hourOpenMs <= alignedEnd; hourOpenMs += ONE_HOUR_MS) {
    const prevBarOpenMs = hourOpenMs - ONE_HOUR_MS;
    const dayKey = new Date(hourOpenMs).toISOString().slice(0, 10);
    if (dayKey !== curDayKey) {
      const m = computeMetrics();
      const dayRet = prevDayEq > 0 ? m.eq / prevDayEq - 1 : 0;
      dailyDates.push(curDayKey);
      dailyReturns.push(dayRet);
      dailyEquities.push(m.eq);
      prevDayEq = m.eq;
      curDayKey = dayKey;
    }

    // 1a. Delisting settlements
    if (data.deliveryTimeBySymbol.size > 0) {
      for (const [sym, delivMs] of data.deliveryTimeBySymbol.entries()) {
        if (delistedSet.has(sym) || hourOpenMs < delivMs) continue;
        delistedSet.add(sym);
        const refPx = resolveRefPrice(sym, hourOpenMs);
        pendingOrders.delete(sym);
        const pos = openPositions.get(sym);
        if (pos) {
          const basePx = refPx ?? pos.markPrice;
          const settlePx = pos.side === 'LONG' ? basePx * (1 - delistingSlipFrac) : basePx * (1 + delistingSlipFrac);
          const prevIdx = data.barIdxByTsBySymbol.get(sym)?.get(prevBarOpenMs) ?? pos.openBarIdx;
          closePosition(pos, settlePx, hourOpenMs, prevIdx, 'DELISTING', delistingFeeRate);
          delistingEvents++;
        }
      }
    }

    const e1Cands = mode === 'COUPLED' ? (e1SignalsByHour.get(hourOpenMs) ?? []) : [];
    const s4bCands = s4bSignalsByHour.get(hourOpenMs) ?? [];
    const hasOpenOrPending = openPositions.size > 0 || pendingOrders.size > 0;
    const hasScans = e1Cands.length > 0 || s4bCands.length > 0;
    if (!hasOpenOrPending && !hasScans) continue;

    // 1b. Hour-boundary quotes (open positions + pending orders, matching fullStackReplay 1b)
    for (const sym of pendingOrders.keys()) {
      const ref = resolveRefPrice(sym, hourOpenMs);
      if (ref !== null) {
        const tick = pendingOrders.get(sym)!.tickSize;
        lastPriceBySym.set(sym, roundStepTwin(Math.max(tick, ref), tick));
      }
    }
    for (const pos of openPositions.values()) {
      const ref = resolveRefPrice(pos.symbol, hourOpenMs);
      if (ref !== null) {
        const px = roundStepTwin(Math.max(pos.tickSize, ref), pos.tickSize);
        pos.prevMarkPrice = px;
        pos.markPrice = px;
        lastPriceBySym.set(pos.symbol, px);
      }
    }

    // 2. Apply causal funding settlements on open positions at hourOpenMs
    for (const pos of openPositions.values()) {
      const fsInfo = bundle.resolveFundingState(pos.symbol, hourOpenMs);
      if (fsInfo.isSettlement && fsInfo.rate !== 0) {
        const notional = pos.qty * pos.markPrice;
        // Positive rate: LONG pays, SHORT receives
        const cashflow = pos.side === 'LONG' ? -notional * fsInfo.rate : notional * fsInfo.rate;
        walletBalanceUsd = Number((walletBalanceUsd + cashflow).toFixed(6));
        pos.accumulatedFundingUsd = Number((pos.accumulatedFundingUsd + cashflow).toFixed(6));
      }
    }

    // 3. At XX:00:03 UTC: Reconcile closed-1h-bar BAR_1H_MARK Chandelier ratchets & Time-Stops BEFORE scan
    const ts03 = hourOpenMs + 3_000;
    for (const pos of Array.from(openPositions.values())) {
      const bars = data.bars1hBySymbol.get(pos.symbol);
      if (!bars) continue;
      // Update closed1hExtreme strictly for closed bars `open_time >= firstPostEntryBarOpenMs && open_time + 1h <= ts03`
      const entryBarOpenMs = Math.floor(pos.openedAtMs / ONE_HOUR_MS) * ONE_HOUR_MS;
      const firstPostOpenMs = pos.openedAtMs - entryBarOpenMs <= 60_000 ? entryBarOpenMs : entryBarOpenMs + ONE_HOUR_MS;
      const prevBarInfo = resolveBarAndIdx(pos.symbol, prevBarOpenMs);
      if (prevBarInfo && prevBarInfo.bar.open_time >= firstPostOpenMs) {
        const b = prevBarInfo.bar;
        if (pos.side === 'LONG') {
          if (b.high > pos.mfePrice) pos.mfePrice = b.high;
        } else {
          if (b.low < pos.mfePrice) pos.mfePrice = b.low;
        }
      }

      const activated =
        pos.side === 'LONG'
          ? pos.mfePrice >= pos.activationPrice - 1e-12
          : pos.mfePrice <= pos.activationPrice + 1e-12;
      if (activated && !pos.trailActivated) {
        pos.trailActivated = true;
        pos.trailActivatedAtMs = ts03;
        pos.mfeAfterActPrice = pos.mfePrice;
      } else if (pos.trailActivated && pos.mfeAfterActPrice !== null) {
        if (pos.side === 'LONG' && pos.mfePrice > pos.mfeAfterActPrice) pos.mfeAfterActPrice = pos.mfePrice;
        if (pos.side === 'SHORT' && pos.mfePrice < pos.mfeAfterActPrice) pos.mfeAfterActPrice = pos.mfePrice;
      }

      if (pos.trailActivated) {
        const candSl =
          pos.side === 'LONG'
            ? pos.mfePrice - pos.trailingStopDist
            : pos.mfePrice + pos.trailingStopDist;
        const roundedCandSl = roundToTick(candSl, pos.tickSize);
        const advances =
          pos.side === 'LONG'
            ? roundedCandSl >= pos.currentSlPrice + pos.tickSize * 0.5
            : roundedCandSl <= pos.currentSlPrice - pos.tickSize * 0.5;
        if (advances) {
          const breached =
            pos.markPrice > 0 &&
            (pos.side === 'LONG'
              ? pos.markPrice <= roundedCandSl + 3 * pos.tickSize
              : pos.markPrice >= roundedCandSl - 3 * pos.tickSize);
          if (breached) {
            const exitIdx = prevBarInfo?.idx ?? pos.openBarIdx;
            closePosition(pos, pos.markPrice, ts03, exitIdx, 'TRAIL_SL');
            continue;
          }
          pos.currentSlPrice = roundedCandSl;
        }
      }

      // Check Time-Stop (120h S4B / 140h E1, anchored to timeStopAnchorMs)
      if (ts03 - pos.timeStopAnchorMs >= pos.timeStopHours * ONE_HOUR_MS) {
        const exitIdx = prevBarInfo?.idx ?? pos.openBarIdx;
        closePosition(pos, pos.markPrice, ts03, exitIdx, 'TIME_STOP');
      }
    }

    // 4. At XX:00:05 UTC: Scan & place entries
    const ts05 = hourOpenMs + 5_000;
    if (hasScans) {
      const breadth = breadthByHour.get(hourOpenMs);
      if (breadth) {
        const fresh: PureSignalV7[] = [];
        for (const sig of e1Cands) {
          const bg = passesBreadthGate(breadth, sig.action, 'ALL40_40PCT');
          if (bg.passes) fresh.push(sig);
        }
        for (const sig of s4bCands) {
          fresh.push(sig);
        }

        // Apply M-15 dynamic funding squeeze veto (both) & GUARD-2 E1 adverse funding veto
        const afterFunding: PureSignalV7[] = [];
        for (const sig of fresh) {
          const fsState = bundle.resolveFundingState(sig.symbol, hourOpenMs);
          const squeeze = evaluateDynamicFundingSqueezeVeto({
            side: sig.action,
            fundingRateDecimal: fsState.rate,
            fundingIntervalMin: fsState.intervalMin,
            enabled: true,
          });
          if (squeeze.blocked) continue;
          if ((sig.sleeve ?? 'E1_PURE') === 'E1_PURE') {
            const adv = evaluateAdverseFundingVeto({
              side: sig.action,
              fundingRateDecimal: fsState.rate,
              thresholdBps: 2.0,
              fundingIntervalMin: fsState.intervalMin,
            });
            if (adv.blocked) continue;
          }
          afterFunding.push(sig);
        }

        // Rank (M-14: S4B before E1 at 00:00 UTC)
        const ranked = rankCandidates(afterFunding, breadth, 'ALL40_40PCT', { s4bFirst: true });

        // Evaluate SAFE-04
        const mPre = computeMetrics();
        if (mPre.eq > peakEquityUsd) peakEquityUsd = mPre.eq;
        while (recentCloseCursor < trades.length && trades[recentCloseCursor].closedAtMs < ts05 - 24 * ONE_HOUR_MS) {
          recentCloseCursor++;
        }
        const recent24h = trades.slice(recentCloseCursor).map((t) => ({
          trueR: t.trueR,
          closedAtMs: t.closedAtMs,
          realisedPnlUsd: t.realisedPnlUsd,
        }));
        const baseUnitRiskUsd = Math.max(1e-6, mPre.eq * (riskPct / 100));
        const safe04 = evaluateSafe04({
          closedTrades24h: recent24h,
          nowMs: ts05,
          peakEquityUsd,
          currentEquityUsd: mPre.eq,
          baseUnitRiskUsd,
          rolling24hLossCapR: -4.0,
          maxEquityDdPct: 25.0,
        });
        if (safe04.safeModeHalted && safe04.haltReason?.includes('kill-switch') && !killSwitchHalted) {
          killSwitchHalted = true;
          killSwitchAtMs = ts05;
        }

        if (!safe04.safeModeHalted) {
          for (const { signal } of ranked) {
            const sleeve: SleeveId = signal.sleeve ?? 'E1_PURE';
            const normSym = normalizeBybitSymbol(signal.symbol);
            if (delistedSet.has(normSym)) continue;

            // Optional counterfactual filter
            if (opts.onlyAllowSignalKeys && sleeve === 'S4B_XSEC') {
              const key = `${normSym}_${signal.entryTsMs}`;
              if (!opts.onlyAllowSignalKeys.has(key)) continue;
            }

            // Apply V1/V2/V3 stop structure transform strictly to S4B_XSEC SHORT signals
            let transform: S4bStopTransformResult | null = null;
            if (sleeve === 'S4B_XSEC') {
              s4bSignalsEvaluated++;
              const bars = data.bars1hBySymbol.get(normSym) ?? [];
              const endIdx = data.barIdxByTsBySymbol.get(normSym)?.get(prevBarOpenMs) ?? -1;
              transform = applyS4bStopVariant(signal, bars, endIdx, variant);
              if (transform.gapFound) s4bGapMatchedSignals++;
              if (transform.skippedGuard2) {
                skippedS4b.push({
                  entryTsMs: signal.entryTsMs,
                  symbol: normSym,
                  baseSlDistPct: transform.baseSlDistPct,
                  proposedSlDistPct: transform.finalSlDistPct,
                  reason: transform.skipReason ?? 'GUARD2_SKIP',
                  gapFound: transform.gapFound,
                  bullShare: breadth.all40BullShare,
                  regimeBucket: classifyRegimeBucket(breadth.all40BullShare),
                });
                continue;
              }
            }

            // [NEW-04] S4B Same-Symbol Rollover (only after GUARD-2 passed!)
            const existingOpen = openPositions.get(normSym);
            if (sleeve === 'S4B_XSEC' && existingOpen && existingOpen.sleeve === 'S4B_XSEC' && existingOpen.side === signal.action) {
              if (signal.entryTsMs > existingOpen.timeStopAnchorMs) {
                existingOpen.timeStopAnchorMs = signal.entryTsMs;
                existingOpen.rolloverCount += 1;
              }
              continue;
            }

            const openArr = Array.from(openPositions.values()).map((p) => ({
              symbol: p.symbol,
              side: p.side,
              sleeve: p.sleeve,
            }));
            const pendArr = Array.from(pendingOrders.values()).map((o) => ({
              symbol: o.symbol,
              side: o.side,
              sleeve: o.sleeve,
            }));
            const slotCheck = checkDualSleevePortfolioSlots({
              openPositions: openArr,
              pendingOrders: pendArr,
              symbol: normSym,
              side: signal.action,
              sleeve,
              config: slotConfig,
            });
            if (!slotCheck.allowed) continue;

            const timeStopHours = sleeve === 'S4B_XSEC' ? 120 : 140;
            const limitTtlMs = sleeve === 'S4B_XSEC' ? 60 * 60_000 : 45 * 60_000;
            const delivMs = data.deliveryTimeBySymbol.get(normSym);
            if (delivMs !== undefined && delivMs <= ts05 + timeStopHours * ONE_HOUR_MS + 24 * ONE_HOUR_MS) {
              continue;
            }

            const spec = data.instruments.get(normSym);
            if (!spec || spec.contractStatus === 'Closed' || spec.isPreListing) continue;

            const tickSize = resolveTickSize(spec, signal.entryPrice);
            const rawLimitPrice = roundLimitToMakerSide(signal.entryPrice, signal.action, tickSize);
            const rawSlPrice = transform ? roundToTick(transform.finalSlPrice, tickSize) : roundToTick(signal.swing16SlPrice, tickSize);
            const origSlDist = Math.abs(rawLimitPrice - rawSlPrice);
            if (!(origSlDist > 0)) continue;

            const mNow = computeMetrics();
            const sizing = computeOneShotSizing({
              equityUsd: mNow.eq,
              riskPct,
              maxRiskPct: 2.5,
              entryPrice: rawLimitPrice,
              slPrice: rawSlPrice,
              instrument: spec,
              availableBalanceUsd: mNow.free,
            });
            if (!sizing.ok) continue;

            // BBO maker clamp at XX:00:05 (bid = ask = prevBar.close in replay)
            const refPx = resolveRefPrice(normSym, hourOpenMs);
            let finalLimit = rawLimitPrice;
            let finalQty = sizing.qty;
            let finalRiskUsd = sizing.riskUsd;
            let finalLev = sizing.leverage;
            let finalSlDistPct = sizing.slDistPct;
            if (refPx !== null && refPx > 0) {
              const bboPrice = roundStepTwin(Math.max(tickSize, refPx), tickSize);
              lastPriceBySym.set(normSym, bboPrice);
              const wouldCross =
                signal.action === 'LONG' ? finalLimit >= bboPrice : finalLimit <= bboPrice;
              if (wouldCross) {
                const clamped =
                  signal.action === 'LONG'
                    ? roundLimitToMakerSide(bboPrice - tickSize, 'LONG', tickSize)
                    : roundLimitToMakerSide(bboPrice + tickSize, 'SHORT', tickSize);
                if (clamped <= 0) continue;
                const slStillValid =
                  signal.action === 'LONG' ? rawSlPrice < clamped : rawSlPrice > clamped;
                if (!slStillValid) continue;
                const reSizing = computeOneShotSizing({
                  equityUsd: mNow.eq,
                  riskPct,
                  maxRiskPct: 2.5,
                  entryPrice: clamped,
                  slPrice: rawSlPrice,
                  instrument: spec,
                });
                if (!reSizing.ok) continue;
                const cappedQty = Math.min(reSizing.qty, sizing.qty);
                if (cappedQty < spec.minQty) continue;
                const cappedRisk = Number((cappedQty * reSizing.slAbsDist).toFixed(4));
                const cappedNotional = cappedQty * clamped;
                if (cappedNotional < Math.max(5.5, spec.minNotionalUsd) || cappedRisk <= 0) continue;
                const reqMargin = (cappedNotional / reSizing.leverage) * 1.005;
                if (reqMargin > mNow.free) continue;
                finalLimit = clamped;
                finalQty = cappedQty;
                finalRiskUsd = cappedRisk;
                finalLev = reSizing.leverage;
                finalSlDistPct = reSizing.slDistPct;
              }
            }

            const effTrailR = transform ? transform.trailR : (sleeve === 'S4B_XSEC' ? 1.6 : 1.4);
            const effActR = transform ? transform.activationR : (sleeve === 'S4B_XSEC' ? 0.6 : 0.4);
            const atrAddon =
              sleeve === 'S4B_XSEC' && variant.chandelier.kind === 'MULT_R_PLUS_ATR'
                ? variant.chandelier.atrMult * signal.atr14
                : 0;
            const trailDist = roundToTick(effTrailR * origSlDist + atrAddon, tickSize);
            const actPrice = roundToTick(
              signal.action === 'LONG'
                ? finalLimit + effActR * origSlDist
                : finalLimit - effActR * origSlDist,
              tickSize
            );

            pendingOrders.set(normSym, {
              orderId: nextSeq++,
              signalId: signal.id,
              sleeve,
              symbol: normSym,
              side: signal.action,
              qty: finalQty,
              limitPrice: finalLimit,
              slPrice: rawSlPrice,
              baseSlPrice: transform ? transform.baseSlPrice : signal.swing16SlPrice,
              baseSlDistPct: transform ? transform.baseSlDistPct : signal.slDistPct,
              slDistPct: finalSlDistPct,
              widenedByVariant: transform ? transform.widenedByVariant : false,
              structuralSlDist: origSlDist,
              trailingStopDist: trailDist,
              activationPrice: actPrice,
              trailR: effTrailR,
              activationR: effActR,
              limitTtlMs,
              timeStopHours,
              riskUsd: finalRiskUsd,
              baseUnitRiskUsd: Math.max(1e-6, mNow.eq * (riskPct / 100)),
              leverage: finalLev,
              tickSize,
              createdAtMs: ts05,
              signalEntryTsMs: signal.entryTsMs,
              gapFound: transform ? transform.gapFound : false,
              gapTop: transform ? transform.gapTop : null,
              structHigh: transform ? transform.structHigh : null,
              entryBullShare: breadth.all40BullShare,
            });
          }
        }
      }
    }

    // 5b. At XX:00:30 UTC: Expire multi-hour pending orders before stepping new bar
    const ts30 = hourOpenMs + 30_000;
    for (const [sym, ord] of Array.from(pendingOrders.entries())) {
      if (ts30 - ord.createdAtMs >= ord.limitTtlMs) {
        pendingOrders.delete(sym);
        expiredOrders++;
      }
    }

    // 6. Step intrabar OHLC progression across active symbols (exact DigitalTwin `stepSymbolBar`)
    const activeSyms = new Set<string>([...openPositions.keys(), ...pendingOrders.keys()]);
    if (activeSyms.size > 0) {
      const dt = Math.floor((35 * 60_000) / 4);
      for (const sym of activeSyms) {
        if (delistedSet.has(sym)) continue;
        const bi = resolveBarAndIdx(sym, hourOpenMs);
        if (!bi) continue;
        const { bar, idx } = bi;
        const tick = openPositions.get(sym)?.tickSize ?? pendingOrders.get(sym)?.tickSize ?? defaultTickSizeForPrice(bar.close);
        const highFirst = bar.close < bar.open;
        const pts = highFirst ? [bar.open, bar.high, bar.low, bar.close] : [bar.open, bar.low, bar.high, bar.close];

        for (let k = 0; k < 4; k++) {
          const tickTs = hourOpenMs + (k + 1) * dt;
          const px = roundStepTwin(Math.max(tick, pts[k]), tick);
          const prevTickPx = lastPriceBySym.get(sym);
          lastPriceBySym.set(sym, px);

          // 1. Check resting pending order fill (exitOnlyWick=true -> entryFillRef = markPrice = px)
          const ord = pendingOrders.get(sym);
          if (ord) {
            const trigger =
              ord.side === 'LONG'
                ? ord.limitPrice * (1 - queueCrossFrac)
                : ord.limitPrice * (1 + queueCrossFrac);
            const crossed = ord.side === 'LONG' ? px <= trigger : px >= trigger;
            if (crossed) {
              const openFeeRate = feeResolver(sym, true);
              const openFeeUsd = Number((ord.limitPrice * ord.qty * openFeeRate).toFixed(6));
              walletBalanceUsd = Number((walletBalanceUsd - openFeeUsd).toFixed(6));
              pendingOrders.delete(sym);
              filledOrders++;
              openPositions.set(sym, {
                id: ord.orderId,
                sleeve: ord.sleeve,
                symbol: sym,
                side: ord.side,
                qty: ord.qty,
                entryPrice: ord.limitPrice,
                markPrice: px,
                prevMarkPrice: prevTickPx ?? ord.limitPrice,
                initialSlPrice: ord.slPrice,
                currentSlPrice: ord.slPrice,
                baseSlPrice: ord.baseSlPrice,
                baseSlDistPct: ord.baseSlDistPct,
                slDistPct: ord.slDistPct,
                widenedByVariant: ord.widenedByVariant,
                structuralSlDist: ord.structuralSlDist,
                trailingStopDist: ord.trailingStopDist,
                activationPrice: ord.activationPrice,
                trailR: ord.trailR,
                activationR: ord.activationR,
                trailActivated: false,
                trailActivatedAtMs: null,
                timeStopHours: ord.timeStopHours,
                timeStopAnchorMs: ord.signalEntryTsMs,
                rolloverCount: 0,
                riskUsd: ord.riskUsd,
                baseUnitRiskUsd: ord.baseUnitRiskUsd,
                leverage: ord.leverage,
                tickSize: ord.tickSize,
                openFeeUsd,
                accumulatedFundingUsd: 0,
                signalEntryTsMs: ord.signalEntryTsMs,
                openedAtMs: tickTs,
                openBarIdx: idx,
                mfePrice: ord.limitPrice,
                mfeAfterActPrice: null,
                gapFound: ord.gapFound,
                gapTop: ord.gapTop,
                structHigh: ord.structHigh,
                entryBullShare: ord.entryBullShare,
                forcedCloseReason: null,
              });
            }
          }

          // 2. Check existing StopLoss on open position
          const pos = openPositions.get(sym);
          if (!pos) continue;
          const prevRef = pos.prevMarkPrice;
          pos.markPrice = px;
          const slHit = pos.side === 'LONG' ? px <= pos.currentSlPrice : px >= pos.currentSlPrice;
          if (slHit) {
            const crossedCont = pos.side === 'LONG' ? prevRef >= pos.currentSlPrice : prevRef <= pos.currentSlPrice;
            const exitPx = crossedCont
              ? pos.currentSlPrice
              : pos.side === 'LONG'
                ? Math.min(pos.currentSlPrice, px)
                : Math.max(pos.currentSlPrice, px);
            closePosition(pos, exitPx, hourOpenMs + 35 * 60_000, idx, pos.trailActivated ? 'TRAIL_SL' : 'INITIAL_SL');
            break;
          }
          pos.prevMarkPrice = px;
        }
      }

      // Track intrabar peak/trough DD at XX:35
      trackEq(computeMetrics().eq);

      // 7. At XX:46:00 UTC: Cancel stale resting POST_ONLY orders (> 45m E1 TTL)
      const ts46 = hourOpenMs + 46 * 60_000;
      for (const [sym, ord] of Array.from(pendingOrders.entries())) {
        if (ts46 - ord.createdAtMs >= ord.limitTtlMs) {
          pendingOrders.delete(sym);
          expiredOrders++;
        }
      }
    } else {
      trackEq(computeMetrics().eq);
    }
  }

  // Final EOD close for clean accounting parity
  pendingOrders.clear();
  for (const pos of Array.from(openPositions.values())) {
    const bars = data.bars1hBySymbol.get(pos.symbol) ?? [];
    const lastIdx = binarySearchBarAtOrBefore(bars, alignedEnd);
    const exitPx = lastIdx >= 0 ? bars[lastIdx].close : pos.markPrice;
    closePosition(pos, exitPx, alignedEnd + 46 * 60_000, lastIdx, 'EOD');
  }

  const finalMetrics = computeMetrics();
  trackEq(finalMetrics.eq);

  // Flush final day
  dailyDates.push(curDayKey);
  dailyReturns.push(prevDayEq > 0 ? finalMetrics.eq / prevDayEq - 1 : 0);
  dailyEquities.push(finalMetrics.eq);

  let eq = 1.0;
  let peak = 1.0;
  let curUw = 0;
  let maxUw = 0;
  let maxCloseDd = 0;
  for (const r of dailyReturns) {
    eq *= Math.max(0.01, 1 + r);
    if (eq >= peak) {
      peak = eq;
      curUw = 0;
    } else {
      curUw += 1;
      if (curUw > maxUw) maxUw = curUw;
      const dd = ((peak - eq) / peak) * 100;
      if (dd > maxCloseDd) maxCloseDd = dd;
    }
  }

  return {
    trades,
    skippedS4b,
    s4bSignalsEvaluated,
    s4bGapMatchedSignals,
    filledOrders,
    expiredOrders,
    initialEquityUsd,
    finalEquityUsd: finalMetrics.eq,
    maxIntraDdPct,
    maxCloseDdPct: maxCloseDd,
    maxUnderwaterDays: maxUw,
    killSwitchTriggered: killSwitchHalted,
    killSwitchAtMs,
    dailyDates,
    dailyReturns,
    dailyEquities,
    delistingEvents,
  };
}

// =====================================================================
// Metrics, Bootstrap G5 & Era-Slice Summary Helpers
// =====================================================================

export function runBlockBootstrapG5(
  dailyRet: readonly number[],
  iterations = 10_000,
  blockSize = 5,
  seed = 42
): number {
  const n = dailyRet.length;
  if (n < 30) return 0;
  let state = seed >>> 0;
  const rand = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const nBlocks = Math.ceil(365 / blockSize);
  let hits = 0;
  for (let it = 0; it < iterations; it++) {
    let eq = 1.0;
    let peak = 1.0;
    let breached = false;
    let days = 0;
    for (let b = 0; b < nBlocks; b++) {
      const start = Math.floor(rand() * n);
      for (let off = 0; off < blockSize && days < 365; off++) {
        const r = dailyRet[(start + off) % n];
        eq *= Math.max(0.01, 1 + r);
        if (eq > peak) peak = eq;
        else if (peak - eq >= 0.25 * peak) {
          breached = true;
          break;
        }
        days++;
      }
      if (breached || days >= 365) break;
    }
    if (breached) hits++;
  }
  return Number(((hits / iterations) * 100).toFixed(2));
}

export function calcPf(vals: readonly number[]): number {
  let pos = 0;
  let neg = 0;
  for (const v of vals) {
    if (v > 0) pos += v;
    else if (v < 0) neg += Math.abs(v);
  }
  return neg > 0 ? pos / neg : pos > 0 ? 99 : 0;
}

export interface WindowMetrics {
  nTrades: number;
  nS4b: number;
  nE1: number;
  winRatePct: number;
  avgNetR: number;
  totalNetR: number;
  totalPortR: number;
  feeDragR: number;
  avgFeeDragR: number;
  pf: number;
  s4bNetR: number;
  s4bPf: number;
  e1NetR: number;
  e1Pf: number;
  wickInitialStops: number;
  wickRec15Count: number;
  wickRec15RateOfInitPct: number;
  wickRec15RateOfAllPct: number;
  sharpeAnn: number;
  hacT: number;
  returnPct: number;
  closeMaxDdPct: number;
  maxUwDays: number;
  g5ProbDd25Pct: number;
  skippedGuard2: number;
}

export function summarizeWindow(
  res: FastReplayResult,
  startDateIso: string,
  endDateIsoExclusive: string,
  skipStartMs: number,
  skipEndMsExclusive: number,
  bootIters = 10_000
): WindowMetrics {
  const startMs = Date.parse(`${startDateIso}T00:00:00Z`);
  const endMs = Date.parse(`${endDateIsoExclusive}T00:00:00Z`);
  const wTrades = res.trades.filter((t) => t.closedAtMs >= startMs && t.closedAtMs < endMs);
  const s4bTrades = wTrades.filter((t) => t.sleeve === 'S4B_XSEC');
  const e1Trades = wTrades.filter((t) => t.sleeve === 'E1_PURE');
  const rVals = wTrades.map((t) => t.trueR);
  const s4bR = s4bTrades.map((t) => t.trueR);
  const e1R = e1Trades.map((t) => t.trueR);
  const wins = wTrades.filter((t) => t.trueR > 0).length;
  const totalNetR = rVals.reduce((a, b) => a + b, 0);
  const totalPortR = wTrades.reduce((a, b) => a + b.portfolioR, 0);
  const feeDragR = wTrades.reduce((a, b) => a + b.feeSlipR, 0);
  const initStops = s4bTrades.filter((t) => t.exitReason === 'INITIAL_SL');
  const wickRec15 = initStops.filter((t) => t.wickRec15R48h === true).length;

  const dRet: number[] = [];
  for (let i = 0; i < res.dailyDates.length; i++) {
    const d = res.dailyDates[i];
    if (d >= startDateIso && d < endDateIsoExclusive) dRet.push(res.dailyReturns[i]);
  }
  const psrDsr = computePsrDsr(dRet, 15);
  const hac = computeNeweyWestHacT(dRet);
  const g5 = runBlockBootstrapG5(dRet, bootIters, 5, 42);

  let eq = 1.0;
  let peak = 1.0;
  let curUw = 0;
  let maxUw = 0;
  let maxCloseDd = 0;
  for (const r of dRet) {
    eq *= Math.max(0.01, 1 + r);
    if (eq >= peak) {
      peak = eq;
      curUw = 0;
    } else {
      curUw += 1;
      if (curUw > maxUw) maxUw = curUw;
      const dd = ((peak - eq) / peak) * 100;
      if (dd > maxCloseDd) maxCloseDd = dd;
    }
  }

  const skippedCount = res.skippedS4b.filter((s) => s.entryTsMs >= skipStartMs && s.entryTsMs < skipEndMsExclusive).length;

  return {
    nTrades: wTrades.length,
    nS4b: s4bTrades.length,
    nE1: e1Trades.length,
    winRatePct: wTrades.length > 0 ? Number(((wins / wTrades.length) * 100).toFixed(2)) : 0,
    avgNetR: wTrades.length > 0 ? Number((totalNetR / wTrades.length).toFixed(4)) : 0,
    totalNetR: Number(totalNetR.toFixed(2)),
    totalPortR: Number(totalPortR.toFixed(2)),
    feeDragR: Number(feeDragR.toFixed(2)),
    avgFeeDragR: wTrades.length > 0 ? Number((feeDragR / wTrades.length).toFixed(4)) : 0,
    pf: Number(calcPf(rVals).toFixed(3)),
    s4bNetR: Number(s4bR.reduce((a, b) => a + b, 0).toFixed(2)),
    s4bPf: Number(calcPf(s4bR).toFixed(3)),
    e1NetR: Number(e1R.reduce((a, b) => a + b, 0).toFixed(2)),
    e1Pf: Number(calcPf(e1R).toFixed(3)),
    wickInitialStops: initStops.length,
    wickRec15Count: wickRec15,
    wickRec15RateOfInitPct: initStops.length > 0 ? Number(((wickRec15 / initStops.length) * 100).toFixed(2)) : 0,
    wickRec15RateOfAllPct: s4bTrades.length > 0 ? Number(((wickRec15 / s4bTrades.length) * 100).toFixed(2)) : 0,
    sharpeAnn: Number(psrDsr.sharpeAnnualized.toFixed(3)),
    hacT: Number(hac.tStat.toFixed(3)),
    returnPct: Number(((eq - 1) * 100).toFixed(2)),
    closeMaxDdPct: Number(maxCloseDd.toFixed(2)),
    maxUwDays: maxUw,
    g5ProbDd25Pct: g5,
    skippedGuard2: skippedCount,
  };
}
