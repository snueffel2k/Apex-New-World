import type {
  BreadthMode,
  BreadthSnapshot,
  OhlcvBar,
  SignalDirection,
  SymbolBreadthStatus,
} from '../../shared/types.ts';
import { APEX_V7_UNIVERSE, MAJ10_SYMBOL_SET, normalizeBybitSymbol } from '../../shared/universe.ts';
import { computeEmaSeries } from './indicators.ts';

export const BREADTH_EMA_LENGTH = 480; // 20 days on 1h candles
export const BREADTH_THRESHOLD_ALL40 = 0.4;
export const BREADTH_THRESHOLD_MAJ10 = 0.5;
export const BREADTH_MIN_QUORUM_ALL40 = 32;
export const BREADTH_MIN_QUORUM_MAJ10 = 8;

export const VOL_WINDOW_HOURS = 24;
export const VOL_BASELINE_MAX_HOURS = 720; // 30 days on 1h candles
export const VOL_MIN_SYMBOLS_PER_HOUR = 10;
export const VOL_MIN_SAMPLE_HOURS = 48;

export interface CausalMarketVolRatioResult {
  marketVolRatio24v30d: number;
  inverseVolMultiplier: number;
  sampleHours: number;
}

function findLastIndexAtOrBefore(
  bars: readonly OhlcvBar[],
  targetBarOpenTimeMs: number
): number {
  let lo = 0;
  let hi = bars.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid].open_time <= targetBarOpenTimeMs) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

function computeMedianFloat64InPlace(values: Float64Array, count: number): number {
  if (count === 0) return Number.NaN;
  const view = values.subarray(0, count);
  view.sort();
  const mid = count >>> 1;
  return count % 2 === 1 ? view[mid] : (view[mid - 1] + view[mid]) / 2;
}

/**
 * Computes strictly causal 24h vs 30d cross-sectional realized volatility ratio
 * across `APEX_V7_UNIVERSE` from closed 1h bars (`open_time <= targetBarOpenTimeMs` if provided),
 * together with the clamped inverse-volatility risk multiplier `[0.60, 1.30]`.
 */
export function computeCausalMarketVolRatio(
  barsBySymbol: ReadonlyMap<string, readonly OhlcvBar[]>,
  targetBarOpenTimeMs?: number,
  universeSymbols: readonly string[] = APEX_V7_UNIVERSE
): CausalMarketVolRatioResult {
  const ONE_HOUR_MS = 3_600_000;
  const MAX_STALENESS_MS = 24 * ONE_HOUR_MS;
  interface PreparedSqPrefix {
    bars: readonly OhlcvBar[];
    startIdx: number;
    sqPrefix: Float64Array;
    badPrefix: Int32Array;
    cursor: number;
  }

  const normalizedUniverse = Array.from(new Set(universeSymbols.map(normalizeBybitSymbol)));

  let anchorTsMs = targetBarOpenTimeMs ?? 0;
  if (targetBarOpenTimeMs === undefined) {
    for (const symbol of normalizedUniverse) {
      const rawBars = barsBySymbol.get(symbol);
      if (!rawBars || rawBars.length < VOL_WINDOW_HOURS + 1) continue;
      const lastTs = rawBars[rawBars.length - 1].open_time;
      if (lastTs > anchorTsMs) anchorTsMs = lastTs;
    }
  }
  if (anchorTsMs <= 0) {
    return { marketVolRatio24v30d: 1.0, inverseVolMultiplier: 1.0, sampleHours: 0 };
  }

  const prepared: PreparedSqPrefix[] = [];
  let maxAvailable = 0;

  for (const symbol of normalizedUniverse) {
    const rawBars = barsBySymbol.get(symbol);
    if (!rawBars || rawBars.length < VOL_WINDOW_HOURS + 1) continue;

    const endIdx =
      targetBarOpenTimeMs !== undefined
        ? findLastIndexAtOrBefore(rawBars, targetBarOpenTimeMs)
        : rawBars.length - 1;

    if (endIdx < VOL_WINDOW_HOURS) continue;
    // Exclude stale/delisted coins whose latest closed bar is > 24h behind anchor
    if (anchorTsMs - rawBars[endIdx].open_time > MAX_STALENESS_MS) continue;

    const available = endIdx + 1;
    if (available > maxAvailable) {
      maxAvailable = available;
    }

    // Only need up to 720 trailing hours + 24 lookback returns = 744 bars
    const startIdx = Math.max(0, endIdx - (VOL_BASELINE_MAX_HOURS - 1) - VOL_WINDOW_HOURS);
    const winLen = endIdx - startIdx + 1;
    const sqPrefix = new Float64Array(winLen);
    const badPrefix = new Int32Array(winLen);

    let runSq = 0;
    let runBad = 0;
    for (let j = 1; j < winLen; j++) {
      const prevBar = rawBars[startIdx + j - 1];
      const currBar = rawBars[startIdx + j];
      const prevClose = prevBar.close;
      const currClose = currBar.close;
      const contiguousStep = currBar.open_time - prevBar.open_time === ONE_HOUR_MS;
      if (
        contiguousStep &&
        Number.isFinite(prevClose) &&
        prevClose > 0 &&
        Number.isFinite(currClose) &&
        currClose > 0
      ) {
        const lr = Math.log(currClose / prevClose);
        runSq += lr * lr;
      } else {
        runBad++;
      }
      sqPrefix[j] = runSq;
      badPrefix[j] = runBad;
    }

    prepared.push({
      bars: rawBars,
      startIdx,
      sqPrefix,
      badPrefix,
      cursor: winLen - 1,
    });
  }

  if (prepared.length < VOL_MIN_SYMBOLS_PER_HOUR || maxAvailable < VOL_WINDOW_HOURS + 1) {
    return { marketVolRatio24v30d: 1.0, inverseVolMultiplier: 1.0, sampleHours: 0 };
  }

  const maxBack = Math.min(VOL_BASELINE_MAX_HOURS - 1, maxAvailable - (VOL_WINDOW_HOURS + 1));
  const hourlyMedians = new Float64Array(maxBack + 1);
  const crossSecVols = new Float64Array(prepared.length);
  let sampleHours = 0;
  let latestVol: number | null = null;

  for (let back = 0; back <= maxBack; back++) {
    const stepTs = anchorTsMs - back * ONE_HOUR_MS;
    let validCount = 0;

    for (let s = 0; s < prepared.length; s++) {
      const p = prepared[s];
      while (p.cursor >= VOL_WINDOW_HOURS && p.bars[p.startIdx + p.cursor].open_time > stepTs) {
        p.cursor--;
      }
      if (p.cursor < VOL_WINDOW_HOURS) continue;
      if (p.bars[p.startIdx + p.cursor].open_time !== stepTs) continue;

      const localIdx = p.cursor;
      const prevWindowIdx = localIdx - VOL_WINDOW_HOURS;
      if (p.badPrefix[localIdx] !== p.badPrefix[prevWindowIdx]) continue;

      const sumSq = p.sqPrefix[localIdx] - p.sqPrefix[prevWindowIdx];
      crossSecVols[validCount++] = sumSq > 0 ? Math.sqrt(sumSq) : 0;
    }

    if (validCount >= VOL_MIN_SYMBOLS_PER_HOUR) {
      const med = computeMedianFloat64InPlace(crossSecVols, validCount);
      if (Number.isFinite(med)) {
        hourlyMedians[sampleHours++] = med;
        if (back === 0) {
          latestVol = med;
        }
      }
    }
  }

  if (sampleHours < VOL_MIN_SAMPLE_HOURS || latestVol === null || !Number.isFinite(latestVol)) {
    return { marketVolRatio24v30d: 1.0, inverseVolMultiplier: 1.0, sampleHours };
  }

  const baseVol30d = computeMedianFloat64InPlace(hourlyMedians, sampleHours);
  const marketVolRatio24v30d =
    Number.isFinite(baseVol30d) && baseVol30d > 0
      ? Number((latestVol / baseVol30d).toFixed(4))
      : 1.0;

  const inverseVolMultiplier =
    marketVolRatio24v30d > 0
      ? Number(Math.max(0.6, Math.min(1.3, 1.0 / marketVolRatio24v30d)).toFixed(4))
      : 1.0;

  return {
    marketVolRatio24v30d,
    inverseVolMultiplier,
    sampleHours,
  };
}

/**
 * Computes causal 20d (EMA 480 on 1h closed bars) Market Breadth across ALL40 and MAJ10.
 * If `targetBarOpenTimeMs` is provided, only bars with `open_time <= targetBarOpenTimeMs` are used,
 * and stale symbols older than 24h behind anchor are excluded fail-closed.
 */
export function computeCausalBreadthSnapshot(
  barsBySymbol: ReadonlyMap<string, readonly OhlcvBar[]>,
  targetBarOpenTimeMs?: number,
  mode: BreadthMode = 'ALL40_40PCT',
  universeSymbols: readonly string[] = APEX_V7_UNIVERSE
): BreadthSnapshot {
  const MAX_STALENESS_MS = 24 * 3_600_000;
  const normalizedUniverse = Array.from(new Set(universeSymbols.map(normalizeBybitSymbol)));
  const symbols: SymbolBreadthStatus[] = [];
  let all40BullCount = 0;
  let all40TotalCount = 0;
  let maj10BullCount = 0;
  let maj10TotalCount = 0;
  let latestBarOpenTimeMs = targetBarOpenTimeMs ?? 0;

  if (targetBarOpenTimeMs === undefined) {
    for (const symbol of normalizedUniverse) {
      const rawBars = barsBySymbol.get(symbol);
      if (!rawBars || rawBars.length < BREADTH_EMA_LENGTH) continue;
      const lastTs = rawBars[rawBars.length - 1].open_time;
      if (lastTs > latestBarOpenTimeMs) latestBarOpenTimeMs = lastTs;
    }
  }
  const freshnessAnchorMs = targetBarOpenTimeMs ?? latestBarOpenTimeMs;

  for (const symbol of normalizedUniverse) {
    const rawBars = barsBySymbol.get(symbol);
    if (!rawBars || rawBars.length < BREADTH_EMA_LENGTH) continue;

    const endIdx =
      targetBarOpenTimeMs !== undefined
        ? findLastIndexAtOrBefore(rawBars, targetBarOpenTimeMs)
        : rawBars.length - 1;

    if (endIdx < BREADTH_EMA_LENGTH - 1) continue;

    const barOpenTimeMs = rawBars[endIdx].open_time;
    if (freshnessAnchorMs > 0 && freshnessAnchorMs - barOpenTimeMs > MAX_STALENESS_MS) {
      continue;
    }

    const closes = new Array<number>(endIdx + 1);
    for (let i = 0; i <= endIdx; i++) {
      closes[i] = rawBars[i].close;
    }
    const ema480Series = computeEmaSeries(closes, BREADTH_EMA_LENGTH);
    const ema480 = ema480Series[endIdx];
    const close = closes[endIdx];
    if (!Number.isFinite(ema480) || !Number.isFinite(close)) continue;

    if (barOpenTimeMs > latestBarOpenTimeMs) {
      latestBarOpenTimeMs = barOpenTimeMs;
    }

    const aboveEma480 = close > ema480;
    const isMaj10 = MAJ10_SYMBOL_SET.has(symbol);

    all40TotalCount++;
    if (aboveEma480) all40BullCount++;
    if (isMaj10) {
      maj10TotalCount++;
      if (aboveEma480) maj10BullCount++;
    }

    symbols.push({
      symbol,
      isMaj10,
      close,
      ema480,
      aboveEma480,
      barOpenTimeMs,
    });
  }

  const all40BullShare = all40TotalCount > 0 ? all40BullCount / all40TotalCount : 0;
  const maj10BullShare = maj10TotalCount > 0 ? maj10BullCount / maj10TotalCount : 0;

  const longAlignedAll40 = all40BullShare;
  const shortAlignedAll40 = all40TotalCount > 0 ? 1 - all40BullShare : 0;
  const longAlignedMaj10 = maj10BullShare;
  const shortAlignedMaj10 = maj10TotalCount > 0 ? 1 - maj10BullShare : 0;

  const all40QuorumMet = all40TotalCount >= BREADTH_MIN_QUORUM_ALL40;
  const maj10QuorumMet = maj10TotalCount >= BREADTH_MIN_QUORUM_MAJ10;

  const { marketVolRatio24v30d, inverseVolMultiplier } = computeCausalMarketVolRatio(
    barsBySymbol,
    targetBarOpenTimeMs,
    normalizedUniverse
  );

  return {
    timestampMs: latestBarOpenTimeMs > 0 ? latestBarOpenTimeMs + 3_600_000 : Date.now(),
    mode,
    all40BullCount,
    all40TotalCount,
    all40BullShare,
    maj10BullCount,
    maj10TotalCount,
    maj10BullShare,
    longAlignedAll40,
    shortAlignedAll40,
    longAlignedMaj10,
    shortAlignedMaj10,
    passesLongAll40: all40QuorumMet && longAlignedAll40 >= BREADTH_THRESHOLD_ALL40,
    passesShortAll40: all40QuorumMet && shortAlignedAll40 >= BREADTH_THRESHOLD_ALL40,
    passesLongMaj10: maj10QuorumMet && longAlignedMaj10 >= BREADTH_THRESHOLD_MAJ10,
    passesShortMaj10: maj10QuorumMet && shortAlignedMaj10 >= BREADTH_THRESHOLD_MAJ10,
    marketVolRatio24v30d,
    inverseVolMultiplier,
    symbols,
  };
}

export function passesBreadthGate(
  snapshot: BreadthSnapshot,
  action: SignalDirection,
  mode: BreadthMode = snapshot.mode
): { passes: boolean; alignedShare: number; threshold: number } {
  if (mode === 'MAJ10_50PCT') {
    const alignedShare = action === 'LONG' ? snapshot.longAlignedMaj10 : snapshot.shortAlignedMaj10;
    const passes =
      snapshot.maj10TotalCount >= BREADTH_MIN_QUORUM_MAJ10 &&
      (action === 'LONG' ? snapshot.passesLongMaj10 : snapshot.passesShortMaj10);
    return { passes, alignedShare, threshold: BREADTH_THRESHOLD_MAJ10 };
  }
  const alignedShare = action === 'LONG' ? snapshot.longAlignedAll40 : snapshot.shortAlignedAll40;
  const passes =
    snapshot.all40TotalCount >= BREADTH_MIN_QUORUM_ALL40 &&
    (action === 'LONG' ? snapshot.passesLongAll40 : snapshot.passesShortAll40);
  return { passes, alignedShare, threshold: BREADTH_THRESHOLD_ALL40 };
}
