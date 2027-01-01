import {
  DAY_MS,
  HOUR_MS,
  K13F_FROZEN_SPEC,
  type DailySpotCandle,
  type K13fAssetMetrics,
  type K13fSignalResult,
  type K13fTargetAsset,
} from './types.ts';

export interface CandleValidationResult {
  ok: true;
  closedCandles: DailySpotCandle[];
  droppedOpenCandles: number;
}

export interface CandleValidationFailure {
  ok: false;
  blockReason: string;
  details: string;
}

export type CandleGuardOutcome = CandleValidationResult | CandleValidationFailure;

export function formatUtcDate(tsMs: number): string {
  const d = new Date(tsMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function parseUtcDateStartMs(dateStr: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error(`Invalid UTC date format "${dateStr}" (expected YYYY-MM-DD)`);
  }
  const ms = Date.parse(`${dateStr}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) {
    throw new Error(`Unparseable UTC date "${dateStr}"`);
  }
  return ms;
}

/**
 * Sample standard deviation (`ddof = 1`), matching `wave3b_gate0_lib._sample_std` bit-for-bit.
 */
export function computeSampleStdDdof1(values: readonly number[]): number {
  const n = values.length;
  if (n < 2) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += values[i];
  }
  const mean = sum / n;
  let sqSum = 0;
  for (let i = 0; i < n; i++) {
    const diff = values[i] - mean;
    sqSum += diff * diff;
  }
  const variance = sqSum / (n - 1);
  return Math.sqrt(Math.max(0, variance));
}

/**
 * Strict fail-closed Stale-/Open-Candle & Continuity Guard for 1D Spot candles:
 * 1. Rejects non-finite or non-positive OHLC prices and misaligned non-00:00-UTC open times.
 * 2. Drops any still-open candle (`closeTimeMs > nowMs`).
 * 3. Rejects conflicting duplicate timestamps.
 * 4. Requires at least `minClosedCandles` (default: 100, floor >= 85) strictly closed candles.
 * 5. Rejects stale feeds (`nowMs - latest.closeTimeMs > maxAgeHours * 3600_000`, default 26h).
 * 6. Rejects ANY missing daily calendar gap inside the required causal lookback window.
 */
export function validateAndFilterClosedDailyCandles(params: {
  symbol: string;
  candles: readonly DailySpotCandle[];
  nowMs: number;
  minClosedCandles?: number;
  maxAgeHours?: number;
  requiredLookbackDays?: number;
}): CandleGuardOutcome {
  const { symbol, candles, nowMs } = params;
  const requiredLookbackDays = Math.max(84, params.requiredLookbackDays ?? K13F_FROZEN_SPEC.volWindowDays);
  const minClosedCandles = Math.max(
    requiredLookbackDays + 1,
    params.minClosedCandles ?? K13F_FROZEN_SPEC.minClosedDailyCandles
  );
  const maxAgeHours = params.maxAgeHours ?? K13F_FROZEN_SPEC.maxCandleAgeHours;

  if (!Number.isFinite(nowMs) || nowMs <= 0) {
    return {
      ok: false,
      blockReason: 'INVALID_CLOCK',
      details: `Non-finite nowMs (${nowMs}) for ${symbol}`,
    };
  }

  const byOpenTime = new Map<number, DailySpotCandle>();
  let droppedOpenCandles = 0;

  for (const raw of candles) {
    if (
      !Number.isFinite(raw.openTimeMs) ||
      !Number.isFinite(raw.closeTimeMs) ||
      !Number.isFinite(raw.open) ||
      !Number.isFinite(raw.high) ||
      !Number.isFinite(raw.low) ||
      !Number.isFinite(raw.close) ||
      raw.open <= 0 ||
      raw.high <= 0 ||
      raw.low <= 0 ||
      raw.close <= 0
    ) {
      return {
        ok: false,
        blockReason: 'MALFORMED_CANDLE',
        details: `${symbol} contains non-finite or non-positive OHLC/timestamp bar (openTimeMs=${raw.openTimeMs})`,
      };
    }

    if (raw.openTimeMs % DAY_MS !== 0 || raw.closeTimeMs !== raw.openTimeMs + DAY_MS) {
      return {
        ok: false,
        blockReason: 'MISALIGNED_DAILY_CANDLE',
        details: `${symbol} 1D candle not aligned to 00:00 UTC (openTimeMs=${raw.openTimeMs}, closeTimeMs=${raw.closeTimeMs})`,
      };
    }

    // Drop any unclosed candle (zero lookahead!)
    if (raw.closeTimeMs > nowMs) {
      droppedOpenCandles += 1;
      continue;
    }

    const existing = byOpenTime.get(raw.openTimeMs);
    if (existing) {
      if (Math.abs(existing.close - raw.close) > 1e-12) {
        return {
          ok: false,
          blockReason: 'CONFLICTING_DUPLICATE_CANDLE',
          details: `${symbol} has conflicting duplicate candles at ${formatUtcDate(raw.openTimeMs)}`,
        };
      }
      continue;
    }
    byOpenTime.set(raw.openTimeMs, raw);
  }

  const closedCandles = Array.from(byOpenTime.values()).sort((a, b) => a.openTimeMs - b.openTimeMs);

  if (closedCandles.length < minClosedCandles) {
    return {
      ok: false,
      blockReason: 'INSUFFICIENT_CLOSED_CANDLES',
      details: `${symbol} has only ${closedCandles.length} closed 1D candles (minimum required: ${minClosedCandles})`,
    };
  }

  const latest = closedCandles[closedCandles.length - 1];
  const ageMs = nowMs - latest.closeTimeMs;
  if (ageMs < 0) {
    return {
      ok: false,
      blockReason: 'OPEN_CANDLE_LEAK',
      details: `${symbol} latest candle closeTimeMs (${latest.closeTimeMs}) exceeds nowMs (${nowMs})`,
    };
  }
  if (ageMs > maxAgeHours * HOUR_MS) {
    const ageHours = (ageMs / HOUR_MS).toFixed(2);
    return {
      ok: false,
      blockReason: 'STALE_CANDLE',
      details: `${symbol} latest closed 1D candle (${formatUtcDate(latest.openTimeMs)}, close=${new Date(latest.closeTimeMs).toISOString()}) is ${ageHours}h old (> ${maxAgeHours}h max)`,
    };
  }

  // Strict 1-day continuity check across the full causal lookback window [last - requiredLookbackDays .. last]
  const lastIdx = closedCandles.length - 1;
  const startIdx = lastIdx - requiredLookbackDays;
  for (let i = startIdx + 1; i <= lastIdx; i++) {
    const stepMs = closedCandles[i].openTimeMs - closedCandles[i - 1].openTimeMs;
    if (stepMs !== DAY_MS) {
      return {
        ok: false,
        blockReason: 'CANDLE_GAP_DETECTED',
        details: `${symbol} has a daily calendar gap between ${formatUtcDate(closedCandles[i - 1].openTimeMs)} and ${formatUtcDate(closedCandles[i].openTimeMs)} (${(stepMs / DAY_MS).toFixed(1)}d)`,
      };
    }
  }

  return {
    ok: true,
    closedCandles,
    droppedOpenCandles,
  };
}

/**
 * Pure canonical K=13 Dual-Momentum & 12W Volatility calculator on pre-validated closed 1D bars.
 *
 * Exact 1:1 parity with `scripts/research/k13_k15_lockbox_lib.py:compute_dual_momentum_and_vol_causal_v2`:
 *   - `mom = (ret_28d + ret_56d + ret_84d) / 3` using closed 1D closes `<= decisionTsMs`
 *   - `rv_12w_ann = sampleStd(dailySimpleReturns[84], ddof=1) * sqrt(365)`
 *     where `dailySimpleReturns[k] = close[j] / close[j-1] - 1`
 */
export function computeAssetMetricsFromClosedCandles(
  symbol: string,
  closedCandles: readonly DailySpotCandle[]
): K13fAssetMetrics | null {
  const [w1, w2, w3] = K13F_FROZEN_SPEC.returnWindowsDays;
  const volWin = K13F_FROZEN_SPEC.volWindowDays;
  const maxLag = Math.max(w1, w2, w3, volWin);
  const idx = closedCandles.length - 1;
  if (idx < maxLag) return null;

  const cNow = closedCandles[idx].close;
  const c28 = closedCandles[idx - w1].close;
  const c56 = closedCandles[idx - w2].close;
  const c84 = closedCandles[idx - w3].close;
  if (cNow <= 0 || c28 <= 0 || c56 <= 0 || c84 <= 0) return null;

  const ret28d = cNow / c28 - 1;
  const ret56d = cNow / c56 - 1;
  const ret84d = cNow / c84 - 1;
  const momentum = (ret28d + ret56d + ret84d) / 3;

  const dailySimpleReturns: number[] = [];
  for (let j = idx - volWin + 1; j <= idx; j++) {
    const c0 = closedCandles[j - 1].close;
    const c1 = closedCandles[j].close;
    if (c0 <= 0 || c1 <= 0) return null;
    dailySimpleReturns.push(c1 / c0 - 1);
  }

  const rv12wAnn = computeSampleStdDdof1(dailySimpleReturns) * K13F_FROZEN_SPEC.annualizationFactor;
  if (!Number.isFinite(momentum) || !Number.isFinite(rv12wAnn) || rv12wAnn <= 0) {
    return null;
  }

  return {
    symbol,
    latestCloseTimeMs: closedCandles[idx].closeTimeMs,
    latestClosePrice: cNow,
    ret28d,
    ret56d,
    ret84d,
    momentum,
    rv12wAnn,
    closedCandleCount: closedCandles.length,
  };
}

export interface TargetSelectionResult {
  targetAsset: K13fTargetAsset;
  targetSymbol: string | null;
  selectedMomentum: number | null;
  selectedRv12wAnn: number | null;
  sleeveScale: number;
  targetWeight: number;
}

/**
 * Pure K=13 allocation rule from causal momentum & 12W realized vol metrics.
 * Matches `k13_k15_lockbox_lib.py:evaluate_k13f_rebalance_causal_v2` bit-for-bit:
 *   - Tie-break: `btcMom >= goldMom && btcMom > 0` -> BTC; else `goldMom > btcMom && goldMom > 0` -> GOLD; else CASH.
 *   - `sleeve_scale = min(1.0, max(0.0, 0.20 / selected_rv_12w))`
 *   - `target_weight = 0.30 * sleeve_scale` (CASH -> 0.0)
 */
export function selectK13fTargetFromMetrics(params: {
  btcSymbol: string;
  goldSymbol: string;
  btcMom: number;
  goldMom: number;
  btcRv12wAnn: number;
  goldRv12wAnn: number;
}): TargetSelectionResult {
  const { btcSymbol, goldSymbol, btcMom, goldMom, btcRv12wAnn, goldRv12wAnn } = params;

  if (
    !Number.isFinite(btcMom) ||
    !Number.isFinite(goldMom) ||
    !Number.isFinite(btcRv12wAnn) ||
    !Number.isFinite(goldRv12wAnn) ||
    btcRv12wAnn <= 0 ||
    goldRv12wAnn <= 0
  ) {
    return {
      targetAsset: 'CASH',
      targetSymbol: null,
      selectedMomentum: null,
      selectedRv12wAnn: null,
      sleeveScale: 0,
      targetWeight: 0,
    };
  }

  let targetAsset: K13fTargetAsset = 'CASH';
  let targetSymbol: string | null = null;
  let selectedMomentum: number | null = null;
  let selectedRv12wAnn: number | null = null;

  if (btcMom >= goldMom && btcMom > 0) {
    targetAsset = 'BTC';
    targetSymbol = btcSymbol;
    selectedMomentum = btcMom;
    selectedRv12wAnn = btcRv12wAnn;
  } else if (goldMom > btcMom && goldMom > 0) {
    targetAsset = 'GOLD';
    targetSymbol = goldSymbol;
    selectedMomentum = goldMom;
    selectedRv12wAnn = goldRv12wAnn;
  }

  if (targetAsset === 'CASH' || selectedRv12wAnn === null || selectedMomentum === null || selectedMomentum <= 0) {
    return {
      targetAsset: 'CASH',
      targetSymbol: null,
      selectedMomentum: null,
      selectedRv12wAnn: null,
      sleeveScale: 0,
      targetWeight: 0,
    };
  }

  const sleeveScale = Math.min(1.0, Math.max(0.0, K13F_FROZEN_SPEC.volCapAnn / selectedRv12wAnn));
  const targetWeight = K13F_FROZEN_SPEC.potWeight * sleeveScale;

  return {
    targetAsset,
    targetSymbol,
    selectedMomentum,
    selectedRv12wAnn,
    sleeveScale,
    targetWeight,
  };
}

/**
 * End-to-end pure fail-closed K13-F signal evaluator.
 */
export function evaluateK13fSignal(params: {
  btcSymbol: string;
  goldSymbol: string;
  btcCandles: readonly DailySpotCandle[];
  goldCandles: readonly DailySpotCandle[];
  nowMs: number;
  rebalanceDate?: string;
  minClosedCandles?: number;
  maxAgeHours?: number;
}): K13fSignalResult {
  const { btcSymbol, goldSymbol, btcCandles, goldCandles, nowMs } = params;
  const rebalanceDate = params.rebalanceDate ?? formatUtcDate(nowMs);

  const btcGuard = validateAndFilterClosedDailyCandles({
    symbol: btcSymbol,
    candles: btcCandles,
    nowMs,
    minClosedCandles: params.minClosedCandles,
    maxAgeHours: params.maxAgeHours,
  });
  if (!btcGuard.ok) {
    return {
      ok: false,
      rebalanceDate,
      decisionTsMs: nowMs,
      blockReason: btcGuard.blockReason,
      details: btcGuard.details,
    };
  }

  const goldGuard = validateAndFilterClosedDailyCandles({
    symbol: goldSymbol,
    candles: goldCandles,
    nowMs,
    minClosedCandles: params.minClosedCandles,
    maxAgeHours: params.maxAgeHours,
  });
  if (!goldGuard.ok) {
    return {
      ok: false,
      rebalanceDate,
      decisionTsMs: nowMs,
      blockReason: goldGuard.blockReason,
      details: goldGuard.details,
    };
  }

  const btcLatestClose = btcGuard.closedCandles[btcGuard.closedCandles.length - 1].closeTimeMs;
  const goldLatestClose = goldGuard.closedCandles[goldGuard.closedCandles.length - 1].closeTimeMs;
  if (btcLatestClose !== goldLatestClose) {
    return {
      ok: false,
      rebalanceDate,
      decisionTsMs: nowMs,
      blockReason: 'SYMBOL_TIMESTAMP_MISMATCH',
      details: `${btcSymbol} latest closed bar (${new Date(btcLatestClose).toISOString()}) !== ${goldSymbol} (${new Date(goldLatestClose).toISOString()})`,
    };
  }

  const btcMetrics = computeAssetMetricsFromClosedCandles(btcSymbol, btcGuard.closedCandles);
  const goldMetrics = computeAssetMetricsFromClosedCandles(goldSymbol, goldGuard.closedCandles);
  if (!btcMetrics || !goldMetrics) {
    return {
      ok: false,
      rebalanceDate,
      decisionTsMs: nowMs,
      blockReason: 'METRIC_COMPUTATION_FAILED',
      details: `Failed to compute valid non-zero K13-F momentum/volatility metrics for ${btcSymbol}/${goldSymbol}`,
    };
  }

  const selection = selectK13fTargetFromMetrics({
    btcSymbol,
    goldSymbol,
    btcMom: btcMetrics.momentum,
    goldMom: goldMetrics.momentum,
    btcRv12wAnn: btcMetrics.rv12wAnn,
    goldRv12wAnn: goldMetrics.rv12wAnn,
  });

  return {
    ok: true,
    rebalanceDate,
    decisionTsMs: nowMs,
    btc: btcMetrics,
    gold: goldMetrics,
    targetAsset: selection.targetAsset,
    targetSymbol: selection.targetSymbol,
    selectedMomentum: selection.selectedMomentum,
    selectedRv12wAnn: selection.selectedRv12wAnn,
    sleeveScale: selection.sleeveScale,
    targetWeight: selection.targetWeight,
  };
}
