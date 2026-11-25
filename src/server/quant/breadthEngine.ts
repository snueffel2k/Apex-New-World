import type {
  BreadthMode,
  BreadthSnapshot,
  OhlcvBar,
  SignalDirection,
  SymbolBreadthStatus,
} from '../../shared/types.ts';
import { APEX_V7_UNIVERSE, MAJ10_SYMBOL_SET, normalizeBybitSymbol } from '../config/universe.ts';
import { computeEmaSeries } from './indicators.ts';

export const BREADTH_EMA_LENGTH = 480; // 20 days on 1h candles
export const BREADTH_THRESHOLD_ALL40 = 0.4;
export const BREADTH_THRESHOLD_MAJ10 = 0.5;
export const BREADTH_MIN_QUORUM_ALL40 = 32;
export const BREADTH_MIN_QUORUM_MAJ10 = 8;

/**
 * Computes causal 20d (EMA 480 on 1h closed bars) Market Breadth across ALL40 and MAJ10.
 * If `targetBarOpenTimeMs` is provided, only bars with `open_time <= targetBarOpenTimeMs` are used.
 */
export function computeCausalBreadthSnapshot(
  barsBySymbol: ReadonlyMap<string, readonly OhlcvBar[]>,
  targetBarOpenTimeMs?: number,
  mode: BreadthMode = 'ALL40_40PCT'
): BreadthSnapshot {
  const symbols: SymbolBreadthStatus[] = [];
  let all40BullCount = 0;
  let all40TotalCount = 0;
  let maj10BullCount = 0;
  let maj10TotalCount = 0;
  let latestBarOpenTimeMs = targetBarOpenTimeMs ?? 0;

  for (const rawSym of APEX_V7_UNIVERSE) {
    const symbol = normalizeBybitSymbol(rawSym);
    const rawBars = barsBySymbol.get(symbol);
    if (!rawBars || rawBars.length < BREADTH_EMA_LENGTH) continue;

    let endIdx = rawBars.length - 1;
    if (targetBarOpenTimeMs !== undefined) {
      let lo = 0;
      let hi = rawBars.length - 1;
      let found = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (rawBars[mid].open_time <= targetBarOpenTimeMs) {
          found = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      endIdx = found;
    }

    if (endIdx < BREADTH_EMA_LENGTH - 1) continue;

    const closes = new Array<number>(endIdx + 1);
    for (let i = 0; i <= endIdx; i++) {
      closes[i] = rawBars[i].close;
    }
    const ema480Series = computeEmaSeries(closes, BREADTH_EMA_LENGTH);
    const ema480 = ema480Series[endIdx];
    const close = closes[endIdx];
    if (!Number.isFinite(ema480) || !Number.isFinite(close)) continue;

    const barOpenTimeMs = rawBars[endIdx].open_time;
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
