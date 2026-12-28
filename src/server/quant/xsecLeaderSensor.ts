import type {
  BreadthSnapshot,
  HtfTrendState,
  OhlcvBar,
  PureSignalV7,
  SetupNameV7,
  SignalDirection,
} from '../../shared/types.ts';
import { APEX_V7_UNIVERSE, normalizeBybitSymbol } from '../../shared/universe.ts';
import {
  computeAtrSeries,
  computeDmiAdxSeries,
  computeSuperTrendSeries,
} from './indicators.ts';
import { FOUR_HOUR_MS, ONE_HOUR_MS } from './pureSensorV7.ts';

export const S4B_DEFAULT_REBALANCE_UTC_HOUR = 0;
export const S4B_DEFAULT_TOP_N = 2;
export const S4B_DEFAULT_MIN_QUORUM = 32;
export const S4B_DEFAULT_LONG_MIN_BREADTH = 0.45;
export const S4B_DEFAULT_SHORT_MAX_BREADTH = 0.55;
export const S4B_DEFAULT_HTF_ST_FACTOR = 2.5;
export const S4B_DEFAULT_HTF_ST_ATR_PERIOD = 10;
export const S4B_DEFAULT_MAX_SL_PCT = 4.5;
export const S4B_DEFAULT_LIMIT_TTL_MS = 60 * 60_000;
export const S4B_DEFAULT_TIME_STOP_HOURS = 120;
export const S4B_DEFAULT_TRAIL_R = 1.6;
export const S4B_DEFAULT_ACTIVATION_R = 0.6;

export interface XsecLeaderSensorOptions {
  rebalanceUtcHour?: number;
  topN?: number;
  minQuorum?: number;
  longMinBreadth?: number;
  shortMaxBreadth?: number;
  htfSuperTrendFactor?: number;
  htfSuperTrendAtrPeriod?: number;
  s4bMaxSlPct?: number;
  limitTtlMs?: number;
  timeStopHours?: number;
  trailR?: number;
  activationR?: number;
  allowLong?: boolean;
  includeRejected?: boolean;
  /** M-18: Dynamic PIT-40 universe symbols (defaults to APEX_V7_UNIVERSE). */
  universeSymbols?: readonly string[];
  /** M-11: Require absolute negative score (< 0) for SHORT and positive score (> 0) for LONG. Default true. */
  requireSignedMomentum?: boolean;
}

export interface XsecLeaderSensorInput {
  bars1hBySymbol: ReadonlyMap<string, readonly OhlcvBar[]>;
  bars4hBySymbol: ReadonlyMap<string, readonly OhlcvBar[]>;
  breadth: BreadthSnapshot;
  targetBarOpenTimeMs?: number;
  options?: XsecLeaderSensorOptions;
}

interface ScoredXsecCandidate {
  symbol: string;
  barIndex: number;
  close: number;
  atr14: number;
  adx14: number;
  htfTrend: HtfTrendState;
  htfAdx: number;
  score: number;
  volume30dUsd: number;
}

function clamp(val: number, minVal: number, maxVal: number): number {
  return Math.max(minVal, Math.min(maxVal, val));
}

function findLastIndexAtOrBeforeOpenTime(
  bars: readonly OhlcvBar[],
  targetOpenTimeMs: number
): number {
  let lo = 0;
  let hi = bars.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid].open_time <= targetOpenTimeMs) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

function findLastClosedBarIndex(
  bars: readonly OhlcvBar[],
  intervalMs: number,
  targetCloseMs: number
): number {
  let lo = 0;
  let hi = bars.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid].open_time + intervalMs <= targetCloseMs) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

function resolveAlignedBarOpenTimeMs(
  bars1hBySymbol: ReadonlyMap<string, readonly OhlcvBar[]>,
  targetBarOpenTimeMs: number | undefined,
  universeSymbols: readonly string[]
): number | null {
  if (targetBarOpenTimeMs !== undefined) {
    return Number.isFinite(targetBarOpenTimeMs) && targetBarOpenTimeMs > 0
      ? targetBarOpenTimeMs
      : null;
  }

  const openTimeCounts = new Map<number, number>();
  for (const symbol of universeSymbols) {
    const bars1h = bars1hBySymbol.get(symbol);
    if (!bars1h || bars1h.length < 169) continue;
    const latestOpenTime = bars1h[bars1h.length - 1].open_time;
    if (!Number.isFinite(latestOpenTime) || latestOpenTime <= 0) continue;
    openTimeCounts.set(latestOpenTime, (openTimeCounts.get(latestOpenTime) ?? 0) + 1);
  }

  let bestOpenTime: number | null = null;
  let bestCount = -1;
  for (const [openTime, count] of openTimeCounts.entries()) {
    if (count > bestCount || (count === bestCount && (bestOpenTime === null || openTime > bestOpenTime))) {
      bestCount = count;
      bestOpenTime = openTime;
    }
  }

  return bestOpenTime;
}

/**
 * Pure, strictly causal Sleeve 2 (`S4B_XSEC_LEADER_TREND`) daily cross-sectional leader scanner.
 * Evaluates only at `rebalanceUtcHour` (default 00:00 UTC candle close), ranks volatility-adjusted
 * multi-horizon momentum `(0.35*r24 + 0.40*r72 + 0.25*r168) / (ATR14 / close)` across the active
 * PIT-40 universe, enforces M-11 absolute directional sign (`score < 0` for SHORT, `score > 0` for LONG),
 * and gates on causal 4h SuperTrend direction (without 4h ADX gate) and GUARD-2 Rule #2 (`s4bMaxSlPct`).
 */
export function scanXsecLeaderV7(input: XsecLeaderSensorInput): PureSignalV7[] {
  const opts = input.options ?? {};
  const rebalanceUtcHour = opts.rebalanceUtcHour ?? S4B_DEFAULT_REBALANCE_UTC_HOUR;
  const topN = Math.max(0, Math.floor(opts.topN ?? S4B_DEFAULT_TOP_N));
  const minQuorum = Math.max(1, Math.floor(opts.minQuorum ?? S4B_DEFAULT_MIN_QUORUM));
  const longMinBreadth = opts.longMinBreadth ?? S4B_DEFAULT_LONG_MIN_BREADTH;
  const shortMaxBreadth = opts.shortMaxBreadth ?? S4B_DEFAULT_SHORT_MAX_BREADTH;
  const htfSuperTrendFactor = opts.htfSuperTrendFactor ?? S4B_DEFAULT_HTF_ST_FACTOR;
  const htfSuperTrendAtrPeriod = opts.htfSuperTrendAtrPeriod ?? S4B_DEFAULT_HTF_ST_ATR_PERIOD;
  const s4bMaxSlPct = opts.s4bMaxSlPct ?? S4B_DEFAULT_MAX_SL_PCT;
  const limitTtlMs = opts.limitTtlMs ?? S4B_DEFAULT_LIMIT_TTL_MS;
  const timeStopHours = opts.timeStopHours ?? S4B_DEFAULT_TIME_STOP_HOURS;
  const trailR = opts.trailR ?? S4B_DEFAULT_TRAIL_R;
  const activationR = opts.activationR ?? S4B_DEFAULT_ACTIVATION_R;
  const allowLong = opts.allowLong ?? false;
  const includeRejected = opts.includeRejected ?? true;
  const requireSignedMomentum = opts.requireSignedMomentum ?? true;
  const universeSymbols = Array.from(
    new Set((opts.universeSymbols ?? APEX_V7_UNIVERSE).map(normalizeBybitSymbol))
  );

  if (topN === 0) return [];

  const alignedBarOpenMs = resolveAlignedBarOpenTimeMs(
    input.bars1hBySymbol,
    input.targetBarOpenTimeMs,
    universeSymbols
  );
  if (alignedBarOpenMs === null) return [];

  const entryTsMs = alignedBarOpenMs + ONE_HOUR_MS;
  if (new Date(entryTsMs).getUTCHours() !== rebalanceUtcHour) {
    return [];
  }

  if (input.breadth.all40TotalCount < minQuorum) {
    return [];
  }

  const minClosed4hBars = Math.max(14, htfSuperTrendAtrPeriod);
  const scored: ScoredXsecCandidate[] = [];

  for (const symbol of universeSymbols) {
    const bars1h = input.bars1hBySymbol.get(symbol);
    const bars4h = input.bars4hBySymbol.get(symbol);
    if (!bars1h || bars1h.length < 169 || !bars4h || bars4h.length < minClosed4hBars) {
      continue;
    }

    const h = findLastIndexAtOrBeforeOpenTime(bars1h, alignedBarOpenMs);
    if (h < 168 || bars1h[h].open_time !== alignedBarOpenMs) {
      continue;
    }

    const p4 = findLastClosedBarIndex(bars4h, FOUR_HOUR_MS, entryTsMs);
    if (p4 + 1 < minClosed4hBars) {
      continue;
    }

    const close = bars1h[h].close;
    const c24 = bars1h[h - 24].close;
    const c72 = bars1h[h - 72].close;
    const c168 = bars1h[h - 168].close;
    if (
      !Number.isFinite(close) ||
      close <= 0 ||
      !Number.isFinite(c24) ||
      c24 <= 0 ||
      !Number.isFinite(c72) ||
      c72 <= 0 ||
      !Number.isFinite(c168) ||
      c168 <= 0
    ) {
      continue;
    }

    // Use up to 251 causal bars (h-250..h) so Wilder ATR(14) and ADX(14) converge to <1e-7 while staying O(1)
    const sliceStart1h = Math.max(0, h - 250);
    const slice1h = bars1h.slice(sliceStart1h, h + 1);
    const atrSeries = computeAtrSeries(slice1h, 14);
    const atr14 = atrSeries[atrSeries.length - 1];
    if (!Number.isFinite(atr14) || atr14 <= 0) {
      continue;
    }

    const r24 = (close - c24) / c24;
    const r72 = (close - c72) / c72;
    const r168 = (close - c168) / c168;
    const score = (0.35 * r24 + 0.40 * r72 + 0.25 * r168) / (atr14 / close);
    if (!Number.isFinite(score)) {
      continue;
    }

    // Strictly closed 4h SuperTrend direction (no 4h ADX gate for S4B); cap slice to 300 bars (~50d, <1e-13 drift)
    const start4h = Math.max(0, p4 - 299);
    const closed4h = bars4h.slice(start4h, p4 + 1);
    const st = computeSuperTrendSeries(closed4h, htfSuperTrendFactor, htfSuperTrendAtrPeriod);
    const stDir = st.direction[st.direction.length - 1];
    const htfTrend: HtfTrendState = stDir === -1 ? 'BULL' : stDir === 1 ? 'BEAR' : 'NEUTRAL';

    const dmi4hSlice = closed4h.length > 250 ? closed4h.slice(closed4h.length - 250) : closed4h;
    const dmi4h = computeDmiAdxSeries(dmi4hSlice, 14, 14);
    const rawHtfAdx = dmi4h.adx[dmi4h.adx.length - 1];
    const htfAdx = Number.isFinite(rawHtfAdx) ? Number(rawHtfAdx.toFixed(2)) : 0;

    const dmi1h = computeDmiAdxSeries(slice1h, 14, 14);
    const rawAdx14 = dmi1h.adx[dmi1h.adx.length - 1];
    const adx14 = Number.isFinite(rawAdx14) ? Number(rawAdx14.toFixed(2)) : 0;

    let volume30dUsd = 0;
    const volStart = Math.max(0, h - 719);
    for (let k = volStart; k <= h; k++) {
      const vol = bars1h[k].volume * bars1h[k].close;
      if (Number.isFinite(vol) && vol > 0) {
        volume30dUsd += vol;
      }
    }

    scored.push({
      symbol,
      barIndex: h,
      close,
      atr14,
      adx14,
      htfTrend,
      htfAdx,
      score,
      volume30dUsd,
    });
  }

  if (scored.length < minQuorum) {
    return [];
  }

  // Descending by score, deterministic alphabetical tie-break
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.symbol.localeCompare(b.symbol);
  });

  const candidates: Array<{ item: ScoredXsecCandidate; side: SignalDirection }> = [];

  if (allowLong && input.breadth.all40BullShare >= longMinBreadth) {
    const longPicks = scored.slice(0, topN);
    for (const item of longPicks) {
      candidates.push({ item, side: 'LONG' });
    }
  }

  if (input.breadth.all40BullShare <= shortMaxBreadth) {
    // Most negative score first (highest |score| first), deterministic alphabetical tie-break
    const ascByScore = [...scored].sort((a, b) => {
      if (a.score !== b.score) return a.score - b.score;
      return a.symbol.localeCompare(b.symbol);
    });
    const shortPicks = ascByScore.slice(0, topN);
    for (const item of shortPicks) {
      candidates.push({ item, side: 'SHORT' });
    }
  }

  const signals: PureSignalV7[] = [];

  for (const { item, side } of candidates) {
    const isLong = side === 'LONG';
    const rejectReasons: string[] = [];

    // [M-11] Zero-DoF directional sign invariant: never short positive momentum or long negative momentum
    if (requireSignedMomentum) {
      if (!isLong && item.score >= 0) {
        rejectReasons.push(`S4B_NON_NEGATIVE_SCORE_${item.score.toFixed(2)}`);
      } else if (isLong && item.score <= 0) {
        rejectReasons.push(`S4B_NON_POSITIVE_SCORE_${item.score.toFixed(2)}`);
      }
    }

    const expectedHtf: HtfTrendState = isLong ? 'BULL' : 'BEAR';
    if (item.htfTrend !== expectedHtf) {
      rejectReasons.push(`HTF_TREND_${item.htfTrend}_NEQ_${expectedHtf}`);
    }

    const limitPrice = isLong
      ? item.close - 0.2 * item.atr14
      : item.close + 0.2 * item.atr14;
    if (!Number.isFinite(limitPrice) || limitPrice <= 0) {
      continue;
    }

    const rawSl = isLong
      ? item.close - 2.5 * item.atr14
      : item.close + 2.5 * item.atr14;

    const minSlOffset = item.close * 0.02;
    const maxSlOffset = item.close * 0.08;
    const slPrice = isLong
      ? item.close - clamp(item.close - rawSl, minSlOffset, maxSlOffset)
      : item.close + clamp(rawSl - item.close, minSlOffset, maxSlOffset);

    // [P2-LF-01] Signed stop distance rejects inverted SL when extreme ATR > 40% pushes limitPrice past clamped 8% SL
    const signedSlDist = isLong ? limitPrice - slPrice : slPrice - limitPrice;
    const slDistPct = (signedSlDist / limitPrice) * 100;
    if (!Number.isFinite(signedSlDist) || signedSlDist <= 0 || !Number.isFinite(slDistPct) || slDistPct <= 0) {
      continue;
    }

    // [P2-LF-01] Evaluate GUARD-2 s4bMaxSlPct against unclamped rawSl as well so 8% clamp cannot bypass GUARD-2 at extreme ATR >= 16.75%
    const signedRawSlDist = isLong ? limitPrice - rawSl : rawSl - limitPrice;
    const rawSlDistPct = (signedRawSlDist / limitPrice) * 100;
    const guardSlPct = Math.max(
      slDistPct,
      Number.isFinite(rawSlDistPct) && rawSlDistPct > 0 ? rawSlDistPct : slDistPct
    );

    if (s4bMaxSlPct > 0 && guardSlPct > s4bMaxSlPct) {
      rejectReasons.push(`GUARD2_S4B_WIDE_SL_${guardSlPct.toFixed(2)}PCT`);
    }

    const passesE1Pure = rejectReasons.length === 0;
    if (!passesE1Pure && !includeRejected) {
      continue;
    }

    const setupName: SetupNameV7 = isLong ? 'S4B-LONG' : 'S4B-SHORT';

    signals.push({
      id: `${item.symbol}_${entryTsMs}_S4B-${side}`,
      sleeve: 'S4B_XSEC',
      symbol: item.symbol,
      action: side,
      setupName,
      entryTsMs,
      signalBarIndex: item.barIndex,
      pivotBarIndex: item.barIndex,
      entryPrice: limitPrice,
      swing16SlPrice: slPrice,
      slDistPct: Number(slDistPct.toFixed(4)),
      rawSlPrice: rawSl,
      atr14: Number(item.atr14.toFixed(8)),
      wt1: Number(item.score.toFixed(2)),
      wt2: 0,
      htfTrend: item.htfTrend,
      htfAdx: item.htfAdx,
      adx14: item.adx14,
      divBars: 0,
      londonBlocked: false,
      volume30dUsd: item.volume30dUsd,
      passesE1Pure,
      rejectReasons,
      xsecScore: Number(item.score.toFixed(4)),
      limitTtlMsOverride: limitTtlMs,
      timeStopHoursOverride: timeStopHours,
      trailROverride: trailR,
      activationROverride: activationR,
    });
  }

  return signals;
}
