import type { BybitInstrumentSpec } from '../shared/types.ts';

export function decimalsForQtyStep(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 0;
  const s = step.toString().toLowerCase();
  if (s.includes('e-')) {
    const [mantissa, expStr] = s.split('e-');
    const exp = Number(expStr) || 0;
    const fracLen = (mantissa.split('.')[1] ?? '').length;
    return Math.max(0, exp + fracLen);
  }
  return Math.max(0, (s.split('.')[1] ?? '').length);
}

/**
 * Integer-scaled floor to Bybit qtyStep.
 * Fixes IEEE-754 division drift such as `Math.floor(0.3 / 0.1) * 0.1 === 0.2`.
 */
export function floorQtyToStep(qty: number, step: number): number {
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(step) || step <= 0) return 0;
  const decimals = decimalsForQtyStep(step);
  const scale = Math.pow(10, decimals);
  const stepUnits = Math.round(step * scale);
  if (stepUnits <= 0) return 0;
  const qtyUnits = Math.floor(qty * scale + 1e-9);
  const flooredUnits = Math.floor(qtyUnits / stepUnits) * stepUnits;
  if (flooredUnits <= 0) return 0;
  return Number((flooredUnits / scale).toFixed(decimals));
}

/**
 * Compute risk preset in USD from reference equity without any artificial $5 clamp
 * (so a $700 account gets $3.50 for 0.5% and $1.75 for 0.25%).
 */
export function computePresetRiskUsd(equityUsd: number, riskFraction: number): number {
  const safeEq = Number.isFinite(equityUsd) && equityUsd > 0 ? equityUsd : 1000;
  const safeFrac = Number.isFinite(riskFraction) && riskFraction > 0 ? riskFraction : 0;
  return Number((safeEq * safeFrac).toFixed(2));
}

/**
 * Strictly parse manual USD risk input.
 * Empty string, 0, negative, or non-numeric input returns null (NEVER falls back to $25!).
 */
export function parseRiskUsdInput(raw: string): number | null {
  const trimmed = String(raw ?? '').trim().replace(',', '.');
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

export interface ManualRadarSizingResult {
  entry: number;
  sl: number;
  slPct: number;
  riskUsd: number;
  invalidRiskInput: boolean;
  qty: number;
  halfQty: number;
  notionalUsd: number;
  effectiveRiskUsd: number;
  safeMaxLev: number;
  tp1: number;
  tp2: number;
  belowMinQty: boolean;
  belowMinNotional: boolean;
  halfQtyTooSmall: boolean;
  minQty: number;
  minNotionalUsd: number;
}

export function computeManualRadarSizing(params: {
  entry: number;
  sl: number;
  riskUsdRaw: string;
  spec: Pick<BybitInstrumentSpec, 'minQty' | 'qtyStep' | 'minNotionalUsd' | 'maxLeverage'>;
}): ManualRadarSizingResult {
  const { entry, sl, riskUsdRaw, spec } = params;
  const slAbs = Math.max(1e-12, sl - entry);
  const slPct = (slAbs / Math.max(1e-12, entry)) * 100;
  const parsedRisk = parseRiskUsdInput(riskUsdRaw);
  const invalidRiskInput = parsedRisk === null;
  const riskUsd = parsedRisk ?? 0;

  const rawQty = invalidRiskInput ? 0 : riskUsd / slAbs;
  const qty = floorQtyToStep(rawQty, spec.qtyStep);
  const halfQty = floorQtyToStep(qty * 0.5, spec.qtyStep);
  const notionalUsd = qty * entry;
  const effectiveRiskUsd = qty * slAbs;

  const instrumentMaxLev =
    typeof spec.maxLeverage === 'number' && Number.isFinite(spec.maxLeverage) && spec.maxLeverage > 0
      ? Math.floor(spec.maxLeverage)
      : 10;
  const safeMaxLev = Math.max(
    1,
    Math.min(10, instrumentMaxLev, Math.floor(65 / Math.max(1, slPct)))
  );

  const tp1 = Math.max(1e-9, entry - 2.0 * slAbs);
  const tp2 = Math.max(1e-9, entry - 3.0 * slAbs);

  const belowMinQty = !invalidRiskInput && (qty <= 0 || qty < spec.minQty);
  const belowMinNotional = !invalidRiskInput && !belowMinQty && notionalUsd < spec.minNotionalUsd;
  const halfQtyTooSmall =
    !invalidRiskInput && !belowMinQty && (halfQty <= 0 || halfQty < spec.minQty);

  return {
    entry,
    sl,
    slPct,
    riskUsd,
    invalidRiskInput,
    qty,
    halfQty,
    notionalUsd,
    effectiveRiskUsd,
    safeMaxLev,
    tp1,
    tp2,
    belowMinQty,
    belowMinNotional,
    halfQtyTooSmall,
    minQty: spec.minQty,
    minNotionalUsd: spec.minNotionalUsd,
  };
}
