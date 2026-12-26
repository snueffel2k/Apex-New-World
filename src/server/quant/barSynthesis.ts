import type { OhlcvBar } from '../../shared/types.ts';

const ONE_HOUR_MS = 3_600_000;
const FOUR_HOUR_MS = 4 * ONE_HOUR_MS;

/**
 * Checks whether a trailing slice of OHLCV bars has strictly uniform `expectedSpacingMs`
 * spacing (default lookback: 500 bars for delta cache; pass 1200 for 4h synthesis).
 */
export function hasContiguousSpacing(
  bars: readonly OhlcvBar[],
  expectedSpacingMs: number,
  lookbackBars = 500
): boolean {
  if (bars.length < 2) return true;
  const checkStart = Math.max(1, bars.length - Math.max(1, lookbackBars));
  for (let i = checkStart; i < bars.length; i++) {
    if (bars[i].open_time - bars[i - 1].open_time !== expectedSpacingMs) {
      return false;
    }
  }
  return true;
}

/**
 * Checks whether the splice boundary where `delta` joins `existing` is contiguous
 * (avoids 21d/83d full-resync thrashing caused by an old historical exchange maintenance gap).
 */
export function isDeltaSpliceContiguous(
  existing: readonly OhlcvBar[],
  delta: readonly OhlcvBar[],
  expectedSpacingMs: number
): boolean {
  if (existing.length === 0 || delta.length === 0) return true;
  const lastExistingTs = existing[existing.length - 1].open_time;
  const firstDeltaTs = delta[0].open_time;
  if (firstDeltaTs <= lastExistingTs) {
    return true; // Overlaps existing cache cleanly
  }
  return firstDeltaTs - lastExistingTs === expectedSpacingMs;
}

/**
 * Causally aggregates strictly complete 4-bar buckets of `1h` bars into `4h` OHLCV bars.
 */
export function buildCausal4hBarsFrom1h(bars1h: readonly OhlcvBar[]): OhlcvBar[] {
  const buckets = new Map<number, OhlcvBar[]>();
  for (const b of bars1h) {
    const bucketOpen = Math.floor(b.open_time / FOUR_HOUR_MS) * FOUR_HOUR_MS;
    let arr = buckets.get(bucketOpen);
    if (!arr) {
      arr = [];
      buckets.set(bucketOpen, arr);
    }
    arr.push(b);
  }
  const out: OhlcvBar[] = [];
  for (const [openTime, group] of Array.from(buckets.entries()).sort((a, b) => a[0] - b[0])) {
    if (group.length < 4) continue; // Strictly complete 4h bars
    group.sort((a, b) => a.open_time - b.open_time);
    let high = -Infinity;
    let low = Infinity;
    let vol = 0;
    let hasTurnover = true;
    let turnover = 0;
    for (let i = 0; i < group.length; i++) {
      const b = group[i];
      if (i > 0 && b.open_time - group[i - 1].open_time !== ONE_HOUR_MS) {
        // Non-contiguous bucket — drop fail-closed
        high = Number.NaN;
        break;
      }
      if (b.high > high) high = b.high;
      if (b.low < low) low = b.low;
      vol += b.volume;
      if (typeof b.turnover === 'number' && Number.isFinite(b.turnover)) {
        turnover += b.turnover;
      } else {
        hasTurnover = false;
      }
    }
    if (!Number.isFinite(high) || !Number.isFinite(low)) continue;
    const bar: OhlcvBar = {
      open_time: openTime,
      open: group[0].open,
      high,
      low,
      close: group[group.length - 1].close,
      volume: vol,
    };
    if (hasTurnover) {
      bar.turnover = turnover;
    }
    out.push(bar);
  }
  return out;
}
