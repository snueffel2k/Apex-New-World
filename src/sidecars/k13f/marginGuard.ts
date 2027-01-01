import {
  K13F_FROZEN_SPEC,
  type PortfolioDrawdownEvaluation,
  type UtaFreeMarginEvaluation,
} from './types.ts';

/**
 * Exact worst-case single-slot Isolated Perp margin matching `safetyKernel.ts:250`
 * & `k13_k15_lockbox_lib.py:compute_five_slot_perp_reserve_usd`:
 *   - At `sl = 1.0%`, `riskPct = 0.5%`, `maxLeverage = 10x`:
 *     notional = equity * 0.005 / 0.01 = 0.50 * equity
 *     requiredMargin = notional / 10 + notional * 0.0015 = 0.05075 * equity (5.075% per slot)
 */
export function computeWorstCasePerpSlotMarginUsd(
  totalEquityUsd: number,
  riskPct = 0.5,
  worstCaseSlPct = K13F_FROZEN_SPEC.worstCasePerpSlPct,
  maxLeverage = K13F_FROZEN_SPEC.perpMaxLeverage
): number {
  if (!Number.isFinite(totalEquityUsd) || totalEquityUsd <= 0) return 0;
  if (!Number.isFinite(riskPct) || riskPct <= 0) return 0;
  if (!Number.isFinite(worstCaseSlPct) || worstCaseSlPct <= 0) return 0;

  const targetRiskUsd = totalEquityUsd * (riskPct / 100);
  const notionalUsd = targetRiskUsd / (worstCaseSlPct / 100);
  // Zero-liq leverage cap from M-20: floor(55 / slDistPct) clamped to [1, maxLeverage]
  const lev = Math.max(1, Math.min(maxLeverage, Math.floor(55 / worstCaseSlPct)));
  const initialMargin = notionalUsd / lev;
  const feeReserve = notionalUsd * K13F_FROZEN_SPEC.perpRoundTripFeeReserveFrac;
  return initialMargin + feeReserve;
}

/**
 * Invariant 3 — UTA Free-Margin Guard (`$700`-safe):
 *
 * `freeUsdtUsd` from Bybit UTA ALREADY excludes margin locked by currently open Perp positions
 * (`positionIM + orderIM + locked`). To guarantee `v8.0-LEAN` can NEVER be starved of Perp margin:
 *   - Reserves worst-case Isolated Margin for all remaining openable Perp slots:
 *       `remainingPerpSlotsReserveUsd = max(0, globalPerpSlots - openPerpCount) * worstCasePerpSlotMarginUsd`
 *     (If open Perp positions could not be verified, conservatively sets `openPerpCount = 0` so all 5 slots are reserved.)
 *   - PLUS reserves the configurable safety buffer:
 *       `safetyReserveUsd = totalEquityUsd * (minFreeUsdtPct / 100)` (Default 35% of totalEquity)
 *   - Total required post-buy free USDT:
 *       `totalRequiredFreeUsdtUsd = remainingPerpSlotsReserveUsd + safetyReserveUsd`
 *     (At $700, 0 open perps: 25.375% + 35.0% = 60.375% reserved -> 39.625% = $277.38 available,
 *      comfortably funding the full 30% = $210 Spot pot while capping/blocking whenever USDT tightens.)
 *   - Accounts for buy fee headroom (`feeBufferFrac`) before approving `approvedBuyNotionalUsd`.
 */
export function evaluateUtaFreeMarginGuard(params: {
  totalEquityUsd: number;
  freeUsdtUsd: number;
  desiredBuyNotionalUsd: number;
  minOrderUsdt: number;
  openPerpCount: number;
  perpPositionsVerified?: boolean;
  globalPerpSlots?: number;
  perpRiskPct?: number;
  minFreeUsdtPct?: number;
  feeBufferFrac?: number;
}): UtaFreeMarginEvaluation {
  const totalEquityUsd = Number.isFinite(params.totalEquityUsd) ? Math.max(0, params.totalEquityUsd) : 0;
  const freeUsdtUsd = Number.isFinite(params.freeUsdtUsd) ? Math.max(0, params.freeUsdtUsd) : 0;
  const desiredBuyNotionalUsd = Number.isFinite(params.desiredBuyNotionalUsd)
    ? Math.max(0, params.desiredBuyNotionalUsd)
    : 0;
  const minOrderUsdt = Math.max(K13F_FROZEN_SPEC.minOrderUsdtFloor, params.minOrderUsdt);
  const globalPerpSlots = Math.max(0, Math.round(params.globalPerpSlots ?? 5));
  const perpRiskPct = params.perpRiskPct ?? 0.5;
  const minFreeUsdtPct = Math.max(0, params.minFreeUsdtPct ?? 35);
  const feeBufferFrac = Math.max(0, params.feeBufferFrac ?? 0.002); // conservative 20 bps taker buffer

  // Fail-closed: if live linear positions couldn't be queried, assume 0 open so all 5 slots are reserved!
  const effectiveOpenPerps =
    params.perpPositionsVerified === false ? 0 : Math.max(0, Math.round(params.openPerpCount));
  const remainingPerpSlots = Math.max(0, globalPerpSlots - effectiveOpenPerps);

  const worstCasePerpSlotMarginUsd = computeWorstCasePerpSlotMarginUsd(totalEquityUsd, perpRiskPct);
  const remainingPerpSlotsReserveUsd = remainingPerpSlots * worstCasePerpSlotMarginUsd;
  const safetyReserveUsd = totalEquityUsd * (minFreeUsdtPct / 100);
  const totalRequiredFreeUsdtUsd = remainingPerpSlotsReserveUsd + safetyReserveUsd;

  const rawSurplusUsdt = Math.max(0, freeUsdtUsd - totalRequiredFreeUsdtUsd);
  const maxSpendableForSpotUsd = rawSurplusUsdt / (1 + feeBufferFrac);

  if (desiredBuyNotionalUsd <= 0) {
    return {
      totalEquityUsd,
      freeUsdtUsd,
      openPerpCount: effectiveOpenPerps,
      remainingPerpSlots,
      worstCasePerpSlotMarginUsd,
      remainingPerpSlotsReserveUsd,
      safetyReserveUsd,
      totalRequiredFreeUsdtUsd,
      maxSpendableForSpotUsd,
      capped: false,
      blocked: false,
      approvedBuyNotionalUsd: 0,
      blockReason: null,
    };
  }

  if (maxSpendableForSpotUsd < minOrderUsdt) {
    return {
      totalEquityUsd,
      freeUsdtUsd,
      openPerpCount: effectiveOpenPerps,
      remainingPerpSlots,
      worstCasePerpSlotMarginUsd,
      remainingPerpSlotsReserveUsd,
      safetyReserveUsd,
      totalRequiredFreeUsdtUsd,
      maxSpendableForSpotUsd,
      capped: true,
      blocked: true,
      approvedBuyNotionalUsd: 0,
      blockReason: `UTA_FREE_MARGIN_BLOCKED: freeUSDT=$${freeUsdtUsd.toFixed(2)} vs requiredReserve=$${totalRequiredFreeUsdtUsd.toFixed(2)} (5-slot=$${remainingPerpSlotsReserveUsd.toFixed(2)} + safety${minFreeUsdtPct}%=$${safetyReserveUsd.toFixed(2)}), spendable=$${maxSpendableForSpotUsd.toFixed(2)} < minOrder=$${minOrderUsdt.toFixed(2)}`,
    };
  }

  if (maxSpendableForSpotUsd + 1e-9 < desiredBuyNotionalUsd) {
    return {
      totalEquityUsd,
      freeUsdtUsd,
      openPerpCount: effectiveOpenPerps,
      remainingPerpSlots,
      worstCasePerpSlotMarginUsd,
      remainingPerpSlotsReserveUsd,
      safetyReserveUsd,
      totalRequiredFreeUsdtUsd,
      maxSpendableForSpotUsd,
      capped: true,
      blocked: false,
      approvedBuyNotionalUsd: maxSpendableForSpotUsd,
      blockReason: `UTA_FREE_MARGIN_CAPPED: desired=$${desiredBuyNotionalUsd.toFixed(2)} capped to $${maxSpendableForSpotUsd.toFixed(2)} (reserve=$${totalRequiredFreeUsdtUsd.toFixed(2)})`,
    };
  }

  return {
    totalEquityUsd,
    freeUsdtUsd,
    openPerpCount: effectiveOpenPerps,
    remainingPerpSlots,
    worstCasePerpSlotMarginUsd,
    remainingPerpSlotsReserveUsd,
    safetyReserveUsd,
    totalRequiredFreeUsdtUsd,
    maxSpendableForSpotUsd,
    capped: false,
    blocked: false,
    approvedBuyNotionalUsd: desiredBuyNotionalUsd,
    blockReason: null,
  };
}

/**
 * Invariant 5 — Portfolio 25% Equity Drawdown Fail-Closed Guard (`NO_NEW_BUYS` + Alarm).
 * Tracks High-Water-Mark across total UTA equity.
 */
export function evaluatePortfolioDrawdownGuard(params: {
  totalEquityUsd: number;
  previousHwmEquityUsd: number | null;
  maxDdPct?: number;
}): PortfolioDrawdownEvaluation {
  const maxDdPct = params.maxDdPct ?? K13F_FROZEN_SPEC.maxPortfolioDdPct;
  const totalEquityUsd = Number.isFinite(params.totalEquityUsd) ? params.totalEquityUsd : 0;
  const prevHwm =
    params.previousHwmEquityUsd !== null &&
    Number.isFinite(params.previousHwmEquityUsd) &&
    params.previousHwmEquityUsd > 0
      ? params.previousHwmEquityUsd
      : 0;

  if (totalEquityUsd <= 0) {
    // Fail-closed: non-positive total equity blocks new buys
    return {
      totalEquityUsd,
      previousHwmEquityUsd: prevHwm,
      updatedHwmEquityUsd: prevHwm,
      drawdownPct: prevHwm > 0 ? 100 : 0,
      maxDdPct,
      ddBreachedNoNewBuys: true,
    };
  }

  const updatedHwmEquityUsd = Math.max(prevHwm, totalEquityUsd);
  const drawdownPct =
    updatedHwmEquityUsd > 0 && totalEquityUsd < updatedHwmEquityUsd
      ? ((updatedHwmEquityUsd - totalEquityUsd) / updatedHwmEquityUsd) * 100
      : 0;

  return {
    totalEquityUsd,
    previousHwmEquityUsd: prevHwm > 0 ? prevHwm : totalEquityUsd,
    updatedHwmEquityUsd,
    drawdownPct: Number(drawdownPct.toFixed(6)),
    maxDdPct,
    ddBreachedNoNewBuys: drawdownPct >= maxDdPct,
  };
}
