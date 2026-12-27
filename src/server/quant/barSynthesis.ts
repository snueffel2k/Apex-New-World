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
  if (delta.length === 0) return true;
  // Also enforce internal contiguity within `delta` itself (not only the seam with `existing`)
  for (let i = 1; i < delta.length; i++) {
    if (delta[i].open_time - delta[i - 1].open_time !== expectedSpacingMs) {
      return false;
    }
  }
  if (existing.length === 0) return true;
  const lastExistingTs = existing[existing.length - 1].open_time;
  const firstDeltaTs = delta[0].open_time;
  if (firstDeltaTs <= lastExistingTs) {
    return true; // Overlaps existing cache cleanly
  }
  return firstDeltaTs - lastExistingTs === expectedSpacingMs;
}

/**
 * Causally aggregates strictly complete 4-bar buckets of `1h` bars into `4h` OHLCV bars.
 * Deduplicates identical `open_time` entries, enforces exact 1h grid alignment, and drops
 * buckets containing non-finite OHLC/volume or internal timestamp gaps fail-closed.
 */
export function buildCausal4hBarsFrom1h(bars1h: readonly OhlcvBar[]): OhlcvBar[] {
  const buckets = new Map<number, Map<number, OhlcvBar>>();
  for (const b of bars1h) {
    if (
      !Number.isFinite(b.open_time) ||
      b.open_time % ONE_HOUR_MS !== 0 ||
      !Number.isFinite(b.open) ||
      !Number.isFinite(b.high) ||
      !Number.isFinite(b.low) ||
      !Number.isFinite(b.close) ||
      !Number.isFinite(b.volume)
    ) {
      continue;
    }
    const bucketOpen = Math.floor(b.open_time / FOUR_HOUR_MS) * FOUR_HOUR_MS;
    let byTs = buckets.get(bucketOpen);
    if (!byTs) {
      byTs = new Map<number, OhlcvBar>();
      buckets.set(bucketOpen, byTs);
    }
    byTs.set(b.open_time, b);
  }
  const out: OhlcvBar[] = [];
  for (const [openTime, byTs] of Array.from(buckets.entries()).sort((a, b) => a[0] - b[0])) {
    if (byTs.size !== 4) continue; // Strictly complete 4h bars (4 unique aligned 1h bars)
    const group = Array.from(byTs.values()).sort((a, b) => a.open_time - b.open_time);
    let high = -Infinity;
    let low = Infinity;
    let vol = 0;
    let hasTurnover = true;
    let turnover = 0;
    let contiguous = true;
    for (let i = 0; i < group.length; i++) {
      const b = group[i];
      if (b.open_time !== openTime + i * ONE_HOUR_MS) {
        contiguous = false;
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
    if (!contiguous || !Number.isFinite(high) || !Number.isFinite(low)) continue;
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
