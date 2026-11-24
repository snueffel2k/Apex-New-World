import type { OhlcvBar } from '../../shared/types.ts';

// ============================================================================
// PURE, STRICTLY CAUSAL INDICATOR MATH (1:1 PINE SCRIPT / V6.2 PARITY)
// ============================================================================

export function computeSmaSeries(values: readonly number[], length: number): number[] {
  const n = values.length;
  const out = new Array<number>(n).fill(Number.NaN);
  if (length <= 0 || n < length) return out;

  let sum = 0;
  let validCount = 0;
  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (Number.isFinite(v)) {
      sum += v;
      validCount++;
    }
    if (i >= length) {
      const old = values[i - length];
      if (Number.isFinite(old)) {
        sum -= old;
        validCount--;
      }
    }
    if (i >= length - 1 && validCount === length) {
      out[i] = sum / length;
    }
  }
  return out;
}

/**
 * Matches TradingView `ta.ema(src, length)`:
 * Seeds at the first window of `length` consecutive finite values using their SMA,
 * then applies `alpha * src[i] + (1 - alpha) * ema[i - 1]` with `alpha = 2 / (length + 1)`.
 */
export function computeEmaSeries(values: readonly number[], length: number): number[] {
  const n = values.length;
  const out = new Array<number>(n).fill(Number.NaN);
  if (length <= 0 || n < length) return out;

  const alpha = 2 / (length + 1);
  let seeded = false;
  let prev = Number.NaN;
  let consecValid = 0;
  let seedSum = 0;

  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) {
      if (!seeded) {
        consecValid = 0;
        seedSum = 0;
      } else {
        out[i] = prev;
      }
      continue;
    }
    if (!seeded) {
      seedSum += v;
      consecValid++;
      if (consecValid === length) {
        prev = seedSum / length;
        out[i] = prev;
        seeded = true;
      }
    } else {
      prev = alpha * v + (1 - alpha) * prev;
      out[i] = prev;
    }
  }
  return out;
}

/**
 * Matches TradingView `ta.rma(src, length)` (Wilder smoothing, `alpha = 1 / length`).
 */
export function computeWilderRmaSeries(values: readonly number[], length: number): number[] {
  const n = values.length;
  const out = new Array<number>(n).fill(Number.NaN);
  if (length <= 0 || n < length) return out;

  let seeded = false;
  let prev = Number.NaN;
  let consecValid = 0;
  let seedSum = 0;

  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) {
      if (!seeded) {
        consecValid = 0;
        seedSum = 0;
      } else {
        out[i] = prev;
      }
      continue;
    }
    if (!seeded) {
      seedSum += v;
      consecValid++;
      if (consecValid === length) {
        prev = seedSum / length;
        out[i] = prev;
        seeded = true;
      }
    } else {
      prev = (prev * (length - 1) + v) / length;
      out[i] = prev;
    }
  }
  return out;
}

export function computeTrueRangeSeries(bars: readonly OhlcvBar[]): number[] {
  const n = bars.length;
  const tr = new Array<number>(n).fill(Number.NaN);
  for (let i = 0; i < n; i++) {
    const h = bars[i].high;
    const l = bars[i].low;
    if (i === 0) {
      tr[i] = Math.max(0, h - l);
    } else {
      const pc = bars[i - 1].close;
      tr[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    }
  }
  return tr;
}

export function computeAtrSeries(bars: readonly OhlcvBar[], length = 14): number[] {
  return computeWilderRmaSeries(computeTrueRangeSeries(bars), length);
}

/**
 * Exact Wilder `ta.dmi(diLen, adxSmooth)` implementation.
 */
export function computeDmiAdxSeries(
  bars: readonly OhlcvBar[],
  diLen = 14,
  adxSmooth = 14
): { adx: number[]; plusDi: number[]; minusDi: number[] } {
  const n = bars.length;
  const plusDm = new Array<number>(n).fill(0);
  const minusDm = new Array<number>(n).fill(0);

  for (let i = 1; i < n; i++) {
    const up = bars[i].high - bars[i - 1].high;
    const down = bars[i - 1].low - bars[i].low;
    plusDm[i] = up > down && up > 0 ? up : 0;
    minusDm[i] = down > up && down > 0 ? down : 0;
  }

  const trur = computeWilderRmaSeries(computeTrueRangeSeries(bars), diLen);
  const plusRma = computeWilderRmaSeries(plusDm, diLen);
  const minusRma = computeWilderRmaSeries(minusDm, diLen);

  const plusDi = new Array<number>(n).fill(Number.NaN);
  const minusDi = new Array<number>(n).fill(Number.NaN);
  const dx = new Array<number>(n).fill(Number.NaN);

  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(trur[i]) || !Number.isFinite(plusRma[i]) || !Number.isFinite(minusRma[i])) {
      continue;
    }
    if (trur[i] <= 0) {
      plusDi[i] = 0;
      minusDi[i] = 0;
      dx[i] = 0;
    } else {
      const pDi = (100 * plusRma[i]) / trur[i];
      const mDi = (100 * minusRma[i]) / trur[i];
      plusDi[i] = pDi;
      minusDi[i] = mDi;
      const denom = pDi + mDi;
      dx[i] = denom > 0 ? (100 * Math.abs(pDi - mDi)) / denom : 0;
    }
  }

  const adx = computeWilderRmaSeries(dx, adxSmooth);
  return { adx, plusDi, minusDi };
}

/**
 * Exact TradingView `ta.supertrend(factor, atrPeriod)` port.
 * Convention matches Pine Script: `direction === -1` is BULL (uptrend), `direction === +1` is BEAR (downtrend).
 */
export function computeSuperTrendSeries(
  bars: readonly OhlcvBar[],
  factor = 2.5,
  atrPeriod = 10
): { supertrend: number[]; direction: number[] } {
  const n = bars.length;
  const atr = computeAtrSeries(bars, atrPeriod);
  const supertrend = new Array<number>(n).fill(Number.NaN);
  const direction = new Array<number>(n).fill(0);
  const upperBand = new Array<number>(n).fill(Number.NaN);
  const lowerBand = new Array<number>(n).fill(Number.NaN);

  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(atr[i])) continue;
    const hl2 = (bars[i].high + bars[i].low) / 2;
    let ub = hl2 + factor * atr[i];
    let lb = hl2 - factor * atr[i];

    const prevUb = i > 0 ? upperBand[i - 1] : Number.NaN;
    const prevLb = i > 0 ? lowerBand[i - 1] : Number.NaN;
    const prevClose = i > 0 ? bars[i - 1].close : bars[i].close;

    if (Number.isFinite(prevLb)) {
      lb = lb > prevLb || prevClose < prevLb ? lb : prevLb;
    }
    if (Number.isFinite(prevUb)) {
      ub = ub < prevUb || prevClose > prevUb ? ub : prevUb;
    }

    upperBand[i] = ub;
    lowerBand[i] = lb;

    const prevSt = i > 0 ? supertrend[i - 1] : Number.NaN;
    let dir: number;
    if (!Number.isFinite(prevSt)) {
      dir = bars[i].close >= ub ? -1 : 1;
    } else if (prevSt === prevUb) {
      dir = bars[i].close > ub ? -1 : 1;
    } else {
      dir = bars[i].close < lb ? 1 : -1;
    }
    direction[i] = dir;
    supertrend[i] = dir === -1 ? lb : ub;
  }

  return { supertrend, direction };
}

/**
 * Exact WaveTrend (`chLen = 10, avgLen = 21`) matching `v62PureSensorEngine.ts`.
 */
export function computeWaveTrendSeries(
  bars: readonly OhlcvBar[],
  chLen = 10,
  avgLen = 21
): { wt1: number[]; wt2: number[] } {
  const n = bars.length;
  const hlc3 = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    hlc3[i] = (bars[i].high + bars[i].low + bars[i].close) / 3;
  }
  const esma = computeEmaSeries(hlc3, chLen);
  const absDev = new Array<number>(n).fill(Number.NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(esma[i])) {
      absDev[i] = Math.abs(hlc3[i] - esma[i]);
    }
  }
  const dev = computeEmaSeries(absDev, chLen);
  const ci = new Array<number>(n).fill(Number.NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(esma[i]) && Number.isFinite(dev[i])) {
      ci[i] = dev[i] > 0 ? (hlc3[i] - esma[i]) / (0.015 * dev[i]) : 0;
    }
  }
  const wt1 = computeEmaSeries(ci, avgLen);
  const wt2 = computeSmaSeries(wt1, 4);
  return { wt1, wt2 };
}
