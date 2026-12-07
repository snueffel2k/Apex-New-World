import type {
  HtfTrendState,
  OhlcvBar,
  PureSignalV7,
  SetupNameV7,
  SignalDirection,
} from '../../shared/types.ts';
import { normalizeBybitSymbol } from '../../shared/universe.ts';
import {
  computeAtrSeries,
  computeDmiAdxSeries,
  computeSuperTrendSeries,
  computeWaveTrendSeries,
} from './indicators.ts';

export const ONE_HOUR_MS = 60 * 60 * 1000;
export const FOUR_HOUR_MS = 4 * 60 * 60 * 1000;

export interface PureSensorV7Options {
  htfIntervalMs?: number;
  ltfIntervalMs?: number;
  htfSuperTrendFactor?: number;
  htfSuperTrendAtrPeriod?: number;
  htfAdxThreshold?: number;
  useHtfAdxGate?: boolean;
  wt1Threshold?: number;
  includeRejected?: boolean;
}

export interface PureSensorV7Input {
  symbol: string;
  ltfBars: readonly OhlcvBar[];
  htfBars: readonly OhlcvBar[];
  options?: PureSensorV7Options;
}

export interface CausalHtfTrendLookup {
  queryAtCloseMs: (ltfBarCloseMs: number) => { htfTrend: HtfTrendState; htfAdx: number };
}

/**
 * Walk-Forward calibrated London Stop-Sweep Window (Mon–Fri 07:00–12:59 UTC).
 * Matches `strategyPipeline.ts:isLondonSweepWindowUtc` bit-for-bit.
 */
export function isLondonSweepWindowUtc(tsInput?: string | number | Date): boolean {
  const rawMs =
    typeof tsInput === 'number'
      ? tsInput
      : tsInput instanceof Date
        ? tsInput.getTime()
        : tsInput !== undefined
          ? Date.parse(tsInput)
          : Date.now();
  if (!Number.isFinite(rawMs) || rawMs <= 0) return false;
  const d = new Date(rawMs);
  const dow = d.getUTCDay();
  const hr = d.getUTCHours();
  return dow >= 1 && dow <= 5 && hr >= 7 && hr < 13;
}

/**
 * Strictly closed-bar HTF SuperTrend + Wilder ADX(14, 14) lookup.
 * Only reads HTF candles whose `open_time + htfIntervalMs <= ltfBarCloseMs`.
 */
export function buildCausalHtfTrendLookup(
  htfBars: readonly OhlcvBar[],
  htfIntervalMs = FOUR_HOUR_MS,
  opts: { factor?: number; atrPeriod?: number; adxThreshold?: number; useAdxGate?: boolean } = {}
): CausalHtfTrendLookup {
  const factor = opts.factor ?? 2.5;
  const atrPeriod = opts.atrPeriod ?? 10;
  const adxThreshold = opts.adxThreshold ?? 20.0;
  const useAdxGate = opts.useAdxGate !== false;

  const st = computeSuperTrendSeries(htfBars, factor, atrPeriod);
  const dmi = computeDmiAdxSeries(htfBars, 14, 14);
  const closeTimes = htfBars.map((b) => b.open_time + htfIntervalMs);

  return {
    queryAtCloseMs(ltfBarCloseMs: number): { htfTrend: HtfTrendState; htfAdx: number } {
      if (htfBars.length === 0) {
        return { htfTrend: 'NEUTRAL', htfAdx: 20 };
      }
      let lo = 0;
      let hi = closeTimes.length - 1;
      let idx = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (closeTimes[mid] <= ltfBarCloseMs) {
          idx = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (idx < 0) {
        return { htfTrend: 'NEUTRAL', htfAdx: 20 };
      }
      const adxVal = Number.isFinite(dmi.adx[idx]) ? dmi.adx[idx] : 0;
      const dir = st.direction[idx];
      const isTrending = !useAdxGate || adxVal >= adxThreshold;
      const htfTrend: HtfTrendState =
        !isTrending || dir === 0 ? 'NEUTRAL' : dir < 0 ? 'BULL' : 'BEAR';
      return {
        htfTrend,
        htfAdx: Number.isFinite(adxVal) ? Number(adxVal.toFixed(2)) : 20,
      };
    },
  };
}

/**
 * Computes Swing16 Stop Loss (`16-bar extreme ± 0.25 * ATR14`) clamped to `[1.0%, 8.0%]`.
 */
export function computeSwing16Sl(
  bars: readonly OhlcvBar[],
  signalBarIndex: number,
  action: SignalDirection,
  atr14Val: number,
  entryPrice: number
): { swing16SlPrice: number; slDistPct: number } {
  const start = Math.max(0, signalBarIndex - 15);
  let extreme = action === 'LONG' ? Infinity : -Infinity;

  for (let k = start; k <= signalBarIndex; k++) {
    if (action === 'LONG') {
      if (bars[k].low < extreme) extreme = bars[k].low;
    } else {
      if (bars[k].high > extreme) extreme = bars[k].high;
    }
  }

  const rawSwingSl =
    action === 'LONG' ? extreme - 0.25 * atr14Val : extreme + 0.25 * atr14Val;
  const rawDistPct =
    entryPrice > 0 ? (Math.abs(entryPrice - rawSwingSl) / entryPrice) * 100 : 1.0;
  const slDistPct = Math.max(1.0, Math.min(8.0, rawDistPct));
  const swing16SlPrice =
    action === 'LONG'
      ? entryPrice * (1 - slDistPct / 100)
      : entryPrice * (1 + slDistPct / 100);

  return { swing16SlPrice, slDistPct };
}

/**
 * Pure, strictly causal `E1_PURE` 1h H-Div 2B scanner.
 * Matches `v62PureSensorEngine.ts` + `E1_PURE` + `Swing16 SL` bit-for-bit.
 */
export function scanPureSensorV7(input: PureSensorV7Input): PureSignalV7[] {
  const symbol = normalizeBybitSymbol(input.symbol);
  const bars = input.ltfBars;
  const n = bars.length;
  if (n < 60) return [];

  const opts = input.options ?? {};
  const ltfIntervalMs = opts.ltfIntervalMs ?? ONE_HOUR_MS;
  const htfIntervalMs = opts.htfIntervalMs ?? FOUR_HOUR_MS;
  const wt1Threshold = opts.wt1Threshold ?? 24.0;
  const includeRejected = opts.includeRejected === true;

  const htfLookup = buildCausalHtfTrendLookup(input.htfBars, htfIntervalMs, {
    factor: opts.htfSuperTrendFactor ?? 2.5,
    atrPeriod: opts.htfSuperTrendAtrPeriod ?? 10,
    adxThreshold: opts.htfAdxThreshold ?? 20.0,
    useAdxGate: opts.useHtfAdxGate ?? true,
  });

  const { wt1, wt2 } = computeWaveTrendSeries(bars, 10, 21);
  const atr14 = computeAtrSeries(bars, 14);
  const dmi14 = computeDmiAdxSeries(bars, 14, 14);

  interface FractalPivotState {
    pivIdx: number;
    high: number;
    low: number;
    wt1: number;
  }

  let prevTop: FractalPivotState | null = null;
  let prevBot: FractalPivotState | null = null;
  const signals: PureSignalV7[] = [];
  const p = 2;

  for (let i = 35; i < n; i++) {
    const piv = i - p;
    if (
      !Number.isFinite(wt1[i]) ||
      !Number.isFinite(wt1[i - 1]) ||
      !Number.isFinite(wt1[i - 2]) ||
      !Number.isFinite(wt1[i - 3]) ||
      !Number.isFinite(wt1[i - 4]) ||
      !Number.isFinite(atr14[i]) ||
      !Number.isFinite(dmi14.adx[i])
    ) {
      continue;
    }

    const fTop =
      wt1[i - 4] < wt1[piv] &&
      wt1[i - 3] < wt1[piv] &&
      wt1[piv] > wt1[i - 1] &&
      wt1[piv] > wt1[i];

    const fBot =
      wt1[i - 4] > wt1[piv] &&
      wt1[i - 3] > wt1[piv] &&
      wt1[piv] < wt1[i - 1] &&
      wt1[piv] < wt1[i];

    if (!fTop && !fBot) continue;

    const pivBar = bars[piv];
    const currBar = bars[i];
    const atrVal = atr14[i];
    const invBull = pivBar.low - 0.25 * atrVal;
    const invBear = pivBar.high + 0.25 * atrVal;

    let rBull = false;
    let hBull = false;
    let rBear = false;
    let hBear = false;
    let divBars = 0;

    if (fTop && prevTop) {
      const dist = piv - prevTop.pivIdx;
      if (dist >= 3 && dist <= 60) {
        if (pivBar.high > prevTop.high && wt1[piv] < prevTop.wt1 && currBar.close < invBear) {
          rBear = true;
          divBars = dist;
        } else if (pivBar.high < prevTop.high && wt1[piv] > prevTop.wt1 && currBar.close < invBear) {
          hBear = true;
          divBars = dist;
        }
      }
    }

    if (fBot && prevBot) {
      const dist = piv - prevBot.pivIdx;
      if (dist >= 3 && dist <= 60) {
        if (pivBar.low < prevBot.low && wt1[piv] > prevBot.wt1 && currBar.close > invBull) {
          rBull = true;
          divBars = dist;
        } else if (pivBar.low > prevBot.low && wt1[piv] < prevBot.wt1 && currBar.close > invBull) {
          hBull = true;
          divBars = dist;
        }
      }
    }

    // Update fractal pivot memory AFTER divergence comparison (strictly causal)
    if (fTop) {
      prevTop = {
        pivIdx: piv,
        high: pivBar.high,
        low: pivBar.low,
        wt1: wt1[piv],
      };
    }
    if (fBot) {
      prevBot = {
        pivIdx: piv,
        high: pivBar.high,
        low: pivBar.low,
        wt1: wt1[piv],
      };
    }

    // Exact Pine priority: r_bull -> h_bull -> r_bear -> h_bear
    let setupName: 'R-BULL' | 'H-BULL' | 'R-BEAR' | 'H-BEAR' | null = null;
    let action: SignalDirection = 'LONG';
    if (rBull) {
      setupName = 'R-BULL';
      action = 'LONG';
    } else if (hBull) {
      setupName = 'H-BULL';
      action = 'LONG';
    } else if (rBear) {
      setupName = 'R-BEAR';
      action = 'SHORT';
    } else if (hBear) {
      setupName = 'H-BEAR';
      action = 'SHORT';
    }

    if (!setupName) continue;

    const entryPrice = currBar.close;
    const isLong = action === 'LONG';
    const rawSlPrice = isLong ? invBull : invBear;
    const rawRisk = Math.abs(entryPrice - rawSlPrice);
    if (entryPrice <= 0 || rawRisk <= 0) continue;

    // E1_PURE strictly trades Hidden Divergences (H-BULL / H-BEAR)
    if (setupName !== 'H-BULL' && setupName !== 'H-BEAR') {
      continue;
    }

    const v7Setup: SetupNameV7 = setupName;
    const entryTsMs = currBar.open_time + ltfIntervalMs;
    const { htfTrend, htfAdx } = htfLookup.queryAtCloseMs(entryTsMs);
    const wt1Val = Number(wt1[piv].toFixed(2));
    const wt2Val = Number((Number.isFinite(wt2[piv]) ? wt2[piv] : wt1[piv]).toFixed(2));
    const adxVal = Number(dmi14.adx[i].toFixed(2));
    const londonBlocked = isLondonSweepWindowUtc(entryTsMs);

    const rejectReasons: string[] = [];
    const expectedHtf = isLong ? 'BULL' : 'BEAR';
    if (htfTrend !== expectedHtf) {
      rejectReasons.push(`HTF_TREND_${htfTrend}_NEQ_${expectedHtf}`);
    }
    if (isLong ? wt1Val < wt1Threshold : wt1Val > -wt1Threshold) {
      rejectReasons.push(`WT1_SAME_SIDE_FAIL_${wt1Val}`);
    }
    if (londonBlocked) {
      rejectReasons.push('LONDON_SWEEP_WINDOW');
    }

    const passesE1Pure = rejectReasons.length === 0;
    if (!passesE1Pure && !includeRejected) {
      continue;
    }

    const { swing16SlPrice, slDistPct } = computeSwing16Sl(
      bars,
      i,
      action,
      atrVal,
      entryPrice
    );

    let volume30dUsd = 0;
    const volStart = Math.max(0, i - 719);
    for (let k = volStart; k <= i; k++) {
      volume30dUsd += bars[k].volume * bars[k].close;
    }

    signals.push({
      id: `${symbol}_${entryTsMs}_${v7Setup}`,
      symbol,
      action,
      setupName: v7Setup,
      entryTsMs,
      signalBarIndex: i,
      pivotBarIndex: piv,
      entryPrice,
      swing16SlPrice,
      slDistPct,
      rawSlPrice,
      atr14: Number(atrVal.toFixed(8)),
      wt1: wt1Val,
      wt2: wt2Val,
      htfTrend,
      htfAdx,
      adx14: adxVal,
      divBars,
      londonBlocked,
      volume30dUsd,
      passesE1Pure,
      rejectReasons,
    });
  }

  return signals;
}
