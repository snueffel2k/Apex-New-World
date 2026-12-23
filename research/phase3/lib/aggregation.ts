import { DAY_MS, ONE_HOUR_MS, type Bar1d, type Bar1h, type FundingEvent } from './types.ts';

export interface CausalFunding24hResult {
  valid: boolean;
  count: number;
  cumFund24h: number;
  lastFundingRate: number;
  rejectCode?: 'REJECT_MISSING_FUNDING';
}

export function isValidBar1h(bar: Bar1h): boolean {
  if (
    !Number.isFinite(bar.open_time) ||
    !Number.isFinite(bar.open) ||
    !Number.isFinite(bar.high) ||
    !Number.isFinite(bar.low) ||
    !Number.isFinite(bar.close) ||
    !Number.isFinite(bar.volume) ||
    !Number.isFinite(bar.turnover)
  ) {
    return false;
  }
  if (bar.open <= 0 || bar.high <= 0 || bar.low <= 0 || bar.close <= 0) {
    return false;
  }
  if (bar.volume < 0 || bar.turnover < 0) {
    return false;
  }
  if (bar.high < bar.low) {
    return false;
  }
  if (bar.high < bar.open || bar.high < bar.close || bar.low > bar.open || bar.low > bar.close) {
    return false;
  }
  return true;
}

/**
 * Strictly causal 1D UTC bar aggregation from closed 1h bars.
 * Includes only 1h bars with `dayStartMs <= open_time < dayStartMs + DAY_MS`
 * AND `open_time + ONE_HOUR_MS <= asOfMs`.
 *
 * VALID iff:
 * - count >= 22
 * - last bar has `open_time === dayStartMs + DAY_MS - ONE_HOUR_MS` (23:00:00Z, no stale close)
 * - all prices finite & > 0, volume/turnover finite & >= 0, high >= low
 */
export function aggregateUtcDayFrom1h(
  bars1h: readonly Bar1h[],
  dayStartMs: number,
  asOfMs: number
): Bar1d {
  const dayEndMs = dayStartMs + DAY_MS;
  const expectedLastOpenTime = dayEndMs - ONE_HOUR_MS;

  const byOpenTime = new Map<number, Bar1h>();
  for (const b of bars1h) {
    if (b.open_time < dayStartMs || b.open_time >= dayEndMs) continue;
    if (b.open_time + ONE_HOUR_MS > asOfMs) continue;
    byOpenTime.set(b.open_time, b);
  }

  const filtered = Array.from(byOpenTime.values()).sort((a, b) => a.open_time - b.open_time);
  if (filtered.length < 22) {
    return {
      dayStartMs,
      valid: false,
      barCount: filtered.length,
      open: Number.NaN,
      high: Number.NaN,
      low: Number.NaN,
      close: Number.NaN,
      volume: Number.NaN,
      turnover: Number.NaN,
    };
  }

  const lastBar = filtered[filtered.length - 1];
  if (lastBar.open_time !== expectedLastOpenTime) {
    return {
      dayStartMs,
      valid: false,
      barCount: filtered.length,
      open: Number.NaN,
      high: Number.NaN,
      low: Number.NaN,
      close: Number.NaN,
      volume: Number.NaN,
      turnover: Number.NaN,
    };
  }

  let high = Number.NEGATIVE_INFINITY;
  let low = Number.POSITIVE_INFINITY;
  let volume = 0;
  let turnover = 0;

  for (const b of filtered) {
    if (!isValidBar1h(b)) {
      return {
        dayStartMs,
        valid: false,
        barCount: filtered.length,
        open: Number.NaN,
        high: Number.NaN,
        low: Number.NaN,
        close: Number.NaN,
        volume: Number.NaN,
        turnover: Number.NaN,
      };
    }
    if (b.high > high) high = b.high;
    if (b.low < low) low = b.low;
    volume += b.volume;
    turnover += b.turnover;
  }

  return {
    dayStartMs,
    valid: true,
    barCount: filtered.length,
    open: filtered[0].open,
    high,
    low,
    close: lastBar.close,
    volume,
    turnover,
  };
}

/**
 * Strictly causal 24h cumulative funding aggregation at `asOfMs`.
 * Includes all settlements with `(asOfMs - 86_400_000) < tsMs <= asOfMs`.
 * Fail-closed: requires `count >= 2`, otherwise `REJECT_MISSING_FUNDING`.
 */
export function computeCausal24hFunding(
  events: readonly FundingEvent[],
  asOfMs: number
): CausalFunding24hResult {
  const windowStartExclusive = asOfMs - DAY_MS;
  const matched: FundingEvent[] = [];

  for (const ev of events) {
    if (ev.tsMs > windowStartExclusive && ev.tsMs <= asOfMs) {
      if (!Number.isFinite(ev.fundingRate)) {
        return {
          valid: false,
          count: 0,
          cumFund24h: Number.NaN,
          lastFundingRate: Number.NaN,
          rejectCode: 'REJECT_MISSING_FUNDING',
        };
      }
      matched.push(ev);
    }
  }

  if (matched.length < 2) {
    return {
      valid: false,
      count: matched.length,
      cumFund24h: Number.NaN,
      lastFundingRate: Number.NaN,
      rejectCode: 'REJECT_MISSING_FUNDING',
    };
  }

  matched.sort((a, b) => a.tsMs - b.tsMs);
  let sum = 0;
  for (const ev of matched) sum += ev.fundingRate;

  return {
    valid: true,
    count: matched.length,
    cumFund24h: sum,
    lastFundingRate: matched[matched.length - 1].fundingRate,
  };
}

/**
 * Computes strictly causal Donchian High on prior `period` valid bars `[idx - period .. idx - 1]`.
 * Never includes bar `idx` itself. Returns `null` if insufficient warmup bars.
 */
export function computeDonchianHighPrior(
  bars: readonly Pick<Bar1d, 'high'>[],
  idx: number,
  period: number
): number | null {
  if (idx < period || period <= 0 || idx >= bars.length) return null;
  let maxHigh = Number.NEGATIVE_INFINITY;
  for (let i = idx - period; i < idx; i++) {
    const h = bars[i].high;
    if (!Number.isFinite(h)) return null;
    if (h > maxHigh) maxHigh = h;
  }
  return Number.isFinite(maxHigh) ? maxHigh : null;
}

/**
 * Computes strictly causal Donchian Low on prior `period` valid bars `[idx - period .. idx - 1]`.
 * Never includes bar `idx` itself. Returns `null` if insufficient warmup bars.
 */
export function computeDonchianLowPrior(
  bars: readonly Pick<Bar1d, 'low'>[],
  idx: number,
  period: number
): number | null {
  if (idx < period || period <= 0 || idx >= bars.length) return null;
  let minLow = Number.POSITIVE_INFINITY;
  for (let i = idx - period; i < idx; i++) {
    const l = bars[i].low;
    if (!Number.isFinite(l)) return null;
    if (l < minLow) minLow = l;
  }
  return Number.isFinite(minLow) ? minLow : null;
}

/**
 * Wilder RMA ATR(period) on valid 1D bars, initialized via SMA(TR[1..period]).
 * Index `i < period` returns `null` (fail-closed warmup: requires `period + 1` valid bars).
 */
export function computeWilderAtrSeries(
  validBars: readonly Pick<Bar1d, 'high' | 'low' | 'close'>[],
  period = 14
): Array<number | null> {
  const n = validBars.length;
  const out: Array<number | null> = new Array(n).fill(null);
  if (n <= period || period <= 0) return out;

  const tr: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const cur = validBars[i];
    const prevClose = validBars[i - 1].close;
    const hl = cur.high - cur.low;
    const hc = Math.abs(cur.high - prevClose);
    const lc = Math.abs(cur.low - prevClose);
    tr[i] = Math.max(hl, hc, lc);
  }

  let sumTr = 0;
  for (let i = 1; i <= period; i++) {
    sumTr += tr[i];
  }
  let atr = sumTr / period;
  out[period] = atr;

  for (let i = period + 1; i < n; i++) {
    atr = (atr * (period - 1) + tr[i]) / period;
    out[i] = atr;
  }

  return out;
}

/**
 * Causal EMA(period) initialized with SMA of first `period` closes.
 * Index `i < period - 1` returns `null` (no partial lookback).
 */
export function computeEmaSeries(closes: readonly number[], period: number): Array<number | null> {
  const n = closes.length;
  const out: Array<number | null> = new Array(n).fill(null);
  if (n < period || period <= 0) return out;

  let sum = 0;
  for (let i = 0; i < period; i++) {
    if (!Number.isFinite(closes[i])) return out;
    sum += closes[i];
  }
  let ema = sum / period;
  out[period - 1] = ema;

  const alpha = 2 / (period + 1);
  for (let i = period; i < n; i++) {
    ema = closes[i] * alpha + ema * (1 - alpha);
    out[i] = ema;
  }
  return out;
}
