import {
  MAX_GROSS_NOTIONAL_MULT,
  MIN_LOT_RISK_FILL_RATIO,
  RISK_PCT_PER_TRADE,
  type Bar1h,
  type CostPresetId,
  type EntryFillMode,
  type ExitReason,
  type FundingEvent,
  type InstrumentSpec,
  type LotSizingResult,
  type StrategyId,
  type TakerCostSchedule,
  type TradeRecord,
} from './types.ts';

export const FOUR_WAY_CONSERVATION_TOLERANCE_USD = 1e-6;

export function getTakerCostSchedule(preset: CostPresetId, pitRank: number): TakerCostSchedule {
  const isTop15 = pitRank <= 15;
  if (preset === 'T1_VIP0_BASE') {
    return {
      feeBps: 5.5,
      entrySlipBps: isTop15 ? 3.0 : 5.0,
      exitSlipBps: isTop15 ? 3.0 : 5.0,
      slSlipBps: isTop15 ? 8.0 : 12.0,
    };
  }
  return {
    feeBps: 5.5,
    entrySlipBps: isTop15 ? 8.0 : 15.0,
    exitSlipBps: isTop15 ? 8.0 : 15.0,
    slSlipBps: isTop15 ? 18.0 : 30.0,
  };
}

function stepDecimals(step: number): number {
  const s = step.toString().toLowerCase();
  if (s.includes('e-')) {
    const [mantissa, exp] = s.split('e-');
    const frac = mantissa.includes('.') ? mantissa.split('.')[1].length : 0;
    return Number(exp) + frac;
  }
  const dot = s.indexOf('.');
  return dot === -1 ? 0 : s.length - dot - 1;
}

/**
 * Floating-point-safe floor to `qtyStep` without IEEE-754 artefacts
 * (e.g., `0.3 / 0.1 = 2.9999999999999996` -> `0.3`, never `0.2`).
 */
export function floorToStep(rawQty: number, qtyStep: number): number {
  if (!Number.isFinite(rawQty) || !Number.isFinite(qtyStep) || rawQty <= 0 || qtyStep <= 0) {
    return 0;
  }
  const steps = Math.floor(rawQty / qtyStep + 1e-12);
  if (steps <= 0) return 0;
  const decimals = Math.min(12, stepDecimals(qtyStep));
  return Number((steps * qtyStep).toFixed(decimals));
}

export function sizeLongPosition(params: {
  equityAtEntryUsd: number;
  entryRefPrice: number;
  initialStopPrice: number;
  spec: Pick<InstrumentSpec, 'minQty' | 'qtyStep' | 'minNotionalUsd'>;
  currentOpenNotionalUsd: number;
  riskPct?: number;
}): LotSizingResult {
  const riskPct = params.riskPct ?? RISK_PCT_PER_TRADE;
  const targetRiskUsd = riskPct * params.equityAtEntryUsd;
  const stopDist = params.entryRefPrice - params.initialStopPrice;

  if (
    !Number.isFinite(targetRiskUsd) ||
    targetRiskUsd <= 0 ||
    !Number.isFinite(stopDist) ||
    stopDist <= 0
  ) {
    return {
      accepted: false,
      rejectCode: 'REJECT_LOT_MIN_QTY',
      targetRiskUsd,
      actualRiskUsd: 0,
      qty: 0,
      notionalUsd: 0,
      riskFillRatio: 0,
    };
  }

  const rawQty = targetRiskUsd / stopDist;
  const qty = floorToStep(rawQty, params.spec.qtyStep);
  const actualRiskUsd = qty * stopDist;
  const notionalUsd = qty * params.entryRefPrice;
  const riskFillRatio = targetRiskUsd > 0 ? actualRiskUsd / targetRiskUsd : 0;

  if (qty < params.spec.minQty) {
    return {
      accepted: false,
      rejectCode: 'REJECT_LOT_MIN_QTY',
      targetRiskUsd,
      actualRiskUsd,
      qty,
      notionalUsd,
      riskFillRatio,
    };
  }

  if (notionalUsd < params.spec.minNotionalUsd) {
    return {
      accepted: false,
      rejectCode: 'REJECT_LOT_MIN_NOTIONAL',
      targetRiskUsd,
      actualRiskUsd,
      qty,
      notionalUsd,
      riskFillRatio,
    };
  }

  if (riskFillRatio < MIN_LOT_RISK_FILL_RATIO - 1e-12) {
    return {
      accepted: false,
      rejectCode: 'REJECT_LOT_RISK_UNDERFILL',
      targetRiskUsd,
      actualRiskUsd,
      qty,
      notionalUsd,
      riskFillRatio,
    };
  }

  if (params.currentOpenNotionalUsd + notionalUsd > MAX_GROSS_NOTIONAL_MULT * params.equityAtEntryUsd) {
    return {
      accepted: false,
      rejectCode: 'REJECT_NOTIONAL_CAP',
      targetRiskUsd,
      actualRiskUsd,
      qty,
      notionalUsd,
      riskFillRatio,
    };
  }

  return {
    accepted: true,
    targetRiskUsd,
    actualRiskUsd,
    qty,
    notionalUsd,
    riskFillRatio,
  };
}

export function computeEntryPrices(
  bar: Pick<Bar1h, 'open' | 'high'>,
  entrySlipBps: number,
  fillMode: EntryFillMode = 'OPEN'
): { entryRefPrice: number; entryFillPrice: number } {
  const entryRefPrice = fillMode === 'DRIFT_MID_OH' ? 0.5 * (bar.open + bar.high) : bar.open;
  const entryFillPrice = entryRefPrice * (1 + entrySlipBps / 10_000);
  return { entryRefPrice, entryFillPrice };
}

export interface StopLossCheckResult {
  triggered: boolean;
  exitRefPrice: number;
  exitFillPrice: number;
  isGapThrough: boolean;
}

/**
 * Worst-case 1h intrabar hardware SL check for LONG positions.
 * Trigger: `bar.low <= stopPrice`.
 * Gap rule: if `bar.open <= stopPrice`, fill at `bar.open * (1 - slSlip)`, else `stopPrice * (1 - slSlip)`.
 */
export function evaluateWorstCaseIntrabarSl(
  bar: Pick<Bar1h, 'open' | 'low'>,
  stopPrice: number,
  slSlipBps: number
): StopLossCheckResult {
  if (bar.low > stopPrice) {
    return { triggered: false, exitRefPrice: 0, exitFillPrice: 0, isGapThrough: false };
  }
  const isGapThrough = bar.open <= stopPrice;
  const exitRefPrice = isGapThrough ? bar.open : stopPrice;
  const exitFillPrice = exitRefPrice * (1 - slSlipBps / 10_000);
  return {
    triggered: true,
    exitRefPrice,
    exitFillPrice,
    isGapThrough,
  };
}

/**
 * Computes cumulative LONG funding PnL in USD across all settlements in `(entryFillTsMs, exitFillTsMs]`.
 * Long PnL = `-1 * (qty * settlementPrice * fundingRate)` (negative funding rate = positive income).
 */
export function computeLongFundingUsd(params: {
  qty: number;
  entryFillTsMs: number;
  exitFillTsMs: number;
  fundingEvents: readonly FundingEvent[];
  resolveSettlementPrice: (tsMs: number) => number;
}): number {
  let total = 0;
  for (const ev of params.fundingEvents) {
    if (ev.tsMs > params.entryFillTsMs && ev.tsMs <= params.exitFillTsMs) {
      const px = params.resolveSettlementPrice(ev.tsMs);
      if (!Number.isFinite(px) || px <= 0 || !Number.isFinite(ev.fundingRate)) {
        throw new Error(
          `Invalid funding settlement inputs at ts=${ev.tsMs}: px=${px}, rate=${ev.fundingRate}`
        );
      }
      total += -1 * (params.qty * px * ev.fundingRate);
    }
  }
  return total;
}

/**
 * Non-tautological 4-way USD conservation assertion against true realised PnL.
 * Throws immediately if `|grossUsd + feeSlipUsd + fundingUsd - realisedPnlUsd| > 1e-6`.
 */
export function assertFourWayUsdConservation(params: {
  grossUsd: number;
  feeSlipUsd: number;
  fundingUsd: number;
  realisedPnlUsd: number;
  context?: string;
}): number {
  const err = Math.abs(
    params.grossUsd + params.feeSlipUsd + params.fundingUsd - params.realisedPnlUsd
  );
  if (!Number.isFinite(err) || err > FOUR_WAY_CONSERVATION_TOLERANCE_USD) {
    throw new Error(
      `FOUR_WAY_USD_CONSERVATION_VIOLATION (${params.context ?? 'trade'}): ` +
        `gross=${params.grossUsd}, feeSlip=${params.feeSlipUsd}, funding=${params.fundingUsd}, ` +
        `realised=${params.realisedPnlUsd}, err=${err}`
    );
  }
  return err;
}

export function settleLongTrade(params: {
  tradeId: number;
  strategyId: StrategyId;
  symbol: string;
  pitRank: number;
  signalTsMs: number;
  entryFillTsMs: number;
  exitFillTsMs: number;
  qty: number;
  entryRefPrice: number;
  entryFillPrice: number;
  initialStopPrice: number;
  exitRefPrice: number;
  exitFillPrice: number;
  exitReason: ExitReason;
  feeBps: number;
  fundingUsd: number;
  targetRiskUsd: number;
  actualRiskUsd: number;
  equityBeforeUsd: number;
}): TradeRecord {
  const feeRate = params.feeBps / 10_000;
  const entryFeeUsd = params.qty * params.entryFillPrice * feeRate;
  const exitFeeUsd = params.qty * params.exitFillPrice * feeRate;

  const grossUsd = params.qty * (params.exitRefPrice - params.entryRefPrice);
  const entrySlipUsd = params.qty * (params.entryFillPrice - params.entryRefPrice);
  const exitSlipUsd = params.qty * (params.exitRefPrice - params.exitFillPrice);
  const feeSlipUsd = -(entryFeeUsd + exitFeeUsd + entrySlipUsd + exitSlipUsd);

  const realisedPnlUsd =
    params.qty * (params.exitFillPrice - params.entryFillPrice) -
    entryFeeUsd -
    exitFeeUsd +
    params.fundingUsd;

  const conservationErrUsd = assertFourWayUsdConservation({
    grossUsd,
    feeSlipUsd,
    fundingUsd: params.fundingUsd,
    realisedPnlUsd,
    context: `${params.strategyId}:${params.symbol}#${params.tradeId}`,
  });

  const grossR = grossUsd / params.targetRiskUsd;
  const feeSlipR = feeSlipUsd / params.targetRiskUsd;
  const fundingR = params.fundingUsd / params.targetRiskUsd;
  const portfolioR = realisedPnlUsd / params.targetRiskUsd;
  const tradeR = realisedPnlUsd / params.actualRiskUsd;
  const equityAfterUsd = params.equityBeforeUsd + realisedPnlUsd;

  return {
    tradeId: params.tradeId,
    strategyId: params.strategyId,
    symbol: params.symbol,
    pitRank: params.pitRank,
    signalTsMs: params.signalTsMs,
    entryFillTsMs: params.entryFillTsMs,
    exitFillTsMs: params.exitFillTsMs,
    holdHours: (params.exitFillTsMs - params.entryFillTsMs) / 3_600_000,
    qty: params.qty,
    entryRefPrice: params.entryRefPrice,
    entryFillPrice: params.entryFillPrice,
    initialStopPrice: params.initialStopPrice,
    exitRefPrice: params.exitRefPrice,
    exitFillPrice: params.exitFillPrice,
    exitReason: params.exitReason,
    targetRiskUsd: params.targetRiskUsd,
    actualRiskUsd: params.actualRiskUsd,
    grossUsd,
    feeSlipUsd,
    fundingUsd: params.fundingUsd,
    realisedPnlUsd,
    conservationErrUsd,
    grossR,
    feeSlipR,
    fundingR,
    portfolioR,
    tradeR,
    equityAfterUsd,
  };
}
