import crypto from 'node:crypto';
import type { BybitInstrumentSpec, CppiMode, SignalDirection } from '../../shared/types.ts';
import { clampRiskPct, DEFAULT_RUNTIME_CONFIG } from '../config/runtimeConfig.ts';
import {
  BybitApiError,
  type BybitOpenOrderItem,
  type BybitPositionItem,
  type BybitV5Client,
} from './bybitV5Client.ts';

export class SymbolOrderMutex {
  private readonly lockedSymbols = new Set<string>();

  public tryAcquire(symbol: string): boolean {
    if (this.lockedSymbols.has(symbol)) {
      return false;
    }
    this.lockedSymbols.add(symbol);
    return true;
  }

  public release(symbol: string): void {
    this.lockedSymbols.delete(symbol);
  }

  public isLocked(symbol: string): boolean {
    return this.lockedSymbols.has(symbol);
  }

  public async withLock<T>(symbol: string, fn: () => Promise<T>): Promise<T> {
    if (!this.tryAcquire(symbol)) {
      throw new Error(`SymbolOrderMutex: ${symbol} is already locked by an in-flight order operation`);
    }
    try {
      return await fn();
    } finally {
      this.release(symbol);
    }
  }
}

export function buildV7OrderLinkId(signalId: string): string {
  const sanitized = signalId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const candidate = `v7-${sanitized}`;
  if (candidate.length <= 36) {
    return candidate;
  }
  const hash = crypto.createHash('sha256').update(signalId).digest('hex').slice(0, 8);
  return `v7-${sanitized.slice(0, 24)}_${hash}`;
}

export interface IsolatedMarginVerification {
  ok: true;
  mode: 'UTA' | 'CLASSIC';
  marginMode: 'ISOLATED_MARGIN';
}

export async function ensureIsolatedMarginFailClosed(
  client: Pick<BybitV5Client, 'getAccountInfo' | 'setMarginMode' | 'switchIsolated'>,
  symbol: string,
  targetLeverage: number
): Promise<IsolatedMarginVerification> {
  const lev = Math.max(1, Math.min(10, Math.floor(targetLeverage)));

  let accountInfoError: unknown = null;
  try {
    const info = await client.getAccountInfo();
    if (info.marginMode === 'ISOLATED_MARGIN') {
      return { ok: true, mode: 'UTA', marginMode: 'ISOLATED_MARGIN' };
    }

    if (info.unifiedMarginStatus !== 1 && info.marginMode !== '') {
      const setRes = await client.setMarginMode('ISOLATED_MARGIN');
      if (setRes.reasons.length > 0) {
        const reasonSummary = setRes.reasons
          .map((r) => `${r.reasonCode}:${r.reasonMsg}`)
          .join('; ');
        throw new Error(
          `ISOLATED_MARGIN fail-closed: UTA setMarginMode rejected for ${symbol}: ${reasonSummary}`
        );
      }

      const recheck = await client.getAccountInfo({ force: true });
      if (recheck.marginMode !== 'ISOLATED_MARGIN') {
        throw new Error(
          `ISOLATED_MARGIN fail-closed: UTA verification failed for ${symbol} (marginMode=${recheck.marginMode})`
        );
      }
      return { ok: true, mode: 'UTA', marginMode: 'ISOLATED_MARGIN' };
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('ISOLATED_MARGIN fail-closed:')) {
      throw err;
    }
    accountInfoError = err;
  }

  // Classic account fallback: /v5/position/switch-isolated (tradeMode: 1 = isolated)
  try {
    const classicRes = await client.switchIsolated(symbol, 1, lev, lev);
    if (classicRes.retCode === 0 || classicRes.retCode === 110026) {
      return { ok: true, mode: 'CLASSIC', marginMode: 'ISOLATED_MARGIN' };
    }
    throw new Error(
      `ISOLATED_MARGIN fail-closed: Classic switchIsolated returned retCode=${classicRes.retCode} (${classicRes.retMsg})`
    );
  } catch (classicErr) {
    const utaMsg =
      accountInfoError instanceof BybitApiError
        ? `[${accountInfoError.retCode}] ${accountInfoError.retMsg}`
        : accountInfoError instanceof Error
          ? accountInfoError.message
          : 'none';
    const classicMsg = classicErr instanceof Error ? classicErr.message : String(classicErr);
    throw new Error(
      `ISOLATED_MARGIN fail-closed for ${symbol}: unable to verify isolated margin (UTA: ${utaMsg}; Classic: ${classicMsg})`
    );
  }
}

export function computeZeroLiqLeverage(slDistPct: number, maxLeverage = 10): number {
  if (!Number.isFinite(slDistPct) || slDistPct <= 0) {
    throw new Error(`computeZeroLiqLeverage: slDistPct must be > 0 (got ${slDistPct})`);
  }
  // [M-20] Conservative 55/SL cap guarantees >= 3.0-7.5% buffer above liquidation even under 2.5% Altcoin Tier-1 MMR
  const zeroLiqCap = Math.floor(55 / slDistPct);
  const hardMax = Number.isFinite(maxLeverage) && maxLeverage > 0 ? Math.min(10, Math.floor(maxLeverage)) : 10;
  return Math.max(1, Math.min(hardMax, zeroLiqCap));
}

export function decimalsForStep(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 8;
  const s = step.toString().toLowerCase();
  if (s.includes('e-')) {
    const [mantissa, expStr] = s.split('e-');
    const exp = Number(expStr);
    if (!Number.isFinite(exp)) return 8;
    const dotIdx = mantissa.indexOf('.');
    const mantissaDecimals = dotIdx === -1 ? 0 : mantissa.length - dotIdx - 1;
    return exp + mantissaDecimals;
  }
  const dot = s.indexOf('.');
  return dot === -1 ? 0 : s.length - dot - 1;
}

export function formatFixedDecimal(value: number, step: number): string {
  if (!Number.isFinite(value)) return '0';
  const decimals = decimalsForStep(step);
  const formatted = value.toFixed(decimals);
  if (decimals > 0 && formatted.includes('.')) {
    return formatted.replace(/\.?0+$/, '');
  }
  return formatted;
}

export function floorToStep(value: number, step: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (!Number.isFinite(step) || step <= 0) return value;
  const decimals = decimalsForStep(step);
  const scale = 10 ** decimals;
  const scaledVal = Math.floor(value * scale + 1e-9);
  const scaledStep = Math.round(step * scale);
  if (scaledStep <= 0) return value;
  const floored = Math.floor(scaledVal / scaledStep) * scaledStep;
  return Number((floored / scale).toFixed(decimals));
}

export function roundToTick(value: number, tickSize: number): number {
  if (!Number.isFinite(value)) {
    throw new Error(`roundToTick: value must be finite (got ${value})`);
  }
  if (!Number.isFinite(tickSize) || tickSize <= 0) return value;
  const decimals = decimalsForStep(tickSize);
  const ticks = Math.round(value / tickSize);
  return Number((ticks * tickSize).toFixed(decimals));
}

export type OneShotSizingResult =
  | {
      ok: true;
      qty: number;
      riskUsd: number;
      targetRiskUsd: number;
      riskPct: number;
      notionalUsd: number;
      requiredMarginUsd: number;
      slAbsDist: number;
      slDistPct: number;
      leverage: number;
    }
  | {
      ok: false;
      reason: string;
    };

export function computeOneShotSizing(params: {
  equityUsd: number;
  riskPct: number;
  maxRiskPct?: number;
  entryPrice: number;
  slPrice: number;
  instrument: BybitInstrumentSpec;
  availableBalanceUsd?: number;
}): OneShotSizingResult {
  const { equityUsd, riskPct, entryPrice, slPrice, instrument } = params;
  if (!Number.isFinite(equityUsd) || equityUsd <= 0) {
    return { ok: false, reason: `Invalid equityUsd (${equityUsd})` };
  }
  if (!Number.isFinite(entryPrice) || entryPrice <= 0 || !Number.isFinite(slPrice) || slPrice <= 0) {
    return { ok: false, reason: `Invalid entryPrice (${entryPrice}) or slPrice (${slPrice})` };
  }

  const slAbsDist = Math.abs(entryPrice - slPrice);
  if (slAbsDist <= 0) {
    return { ok: false, reason: 'Stop distance must be > 0' };
  }

  const clampedRiskPct = clampRiskPct(riskPct, params.maxRiskPct ?? DEFAULT_RUNTIME_CONFIG.maxRiskPct);
  const targetRiskUsd = Number(((equityUsd * clampedRiskPct) / 100).toFixed(4));
  if (targetRiskUsd <= 0) {
    return { ok: false, reason: `Computed targetRiskUsd must be > 0 (got ${targetRiskUsd})` };
  }

  const rawQty = targetRiskUsd / slAbsDist;
  const qty = floorToStep(rawQty, instrument.qtyStep);
  if (qty <= 0 || qty < instrument.minQty) {
    return {
      ok: false,
      reason: `Computed qty ${qty} below minQty ${instrument.minQty} for ${instrument.symbol}`,
    };
  }

  const actualRiskUsd = Number((qty * slAbsDist).toFixed(4));
  if (!Number.isFinite(actualRiskUsd) || actualRiskUsd <= 0) {
    return { ok: false, reason: `Actual riskUsd must be > 0 (got ${actualRiskUsd})` };
  }

  const notionalUsd = qty * entryPrice;
  const effectiveMinNotional = Math.max(5.5, instrument.minNotionalUsd);
  if (notionalUsd < effectiveMinNotional) {
    return {
      ok: false,
      reason: `Notional $${notionalUsd.toFixed(2)} below minNotionalUsd $${effectiveMinNotional} for ${instrument.symbol}`,
    };
  }

  const slDistPct = (slAbsDist / entryPrice) * 100;
  const leverage = computeZeroLiqLeverage(slDistPct, instrument.maxLeverage ?? 10);
  // Conservative isolated margin buffer: initial margin + 0.15% notional round-trip taker fee reserve
  const requiredMarginUsd = Number((notionalUsd / leverage + notionalUsd * 0.0015).toFixed(4));
  if (
    typeof params.availableBalanceUsd === 'number' &&
    Number.isFinite(params.availableBalanceUsd) &&
    params.availableBalanceUsd >= 0 &&
    requiredMarginUsd > params.availableBalanceUsd
  ) {
    return {
      ok: false,
      reason: `Insufficient free margin: required $${requiredMarginUsd.toFixed(2)} > available $${params.availableBalanceUsd.toFixed(2)} for ${instrument.symbol}`,
    };
  }

  return {
    ok: true,
    qty,
    riskUsd: actualRiskUsd,
    targetRiskUsd,
    riskPct: clampedRiskPct,
    notionalUsd: Number(notionalUsd.toFixed(4)),
    requiredMarginUsd,
    slAbsDist,
    slDistPct,
    leverage,
  };
}

export function assertNeverWidenSl(params: {
  side: SignalDirection;
  currentSl: number | null;
  newSl: number;
  markPrice: number;
  tickSize: number;
}): number {
  const { side, currentSl, newSl, markPrice, tickSize } = params;
  if (!Number.isFinite(newSl) || newSl <= 0) {
    throw new Error(`INV-02 violation: newSl must be > 0 (got ${newSl})`);
  }
  if (!Number.isFinite(markPrice) || markPrice <= 0) {
    throw new Error(`INV-02 violation: markPrice must be > 0 (got ${markPrice})`);
  }
  if (!Number.isFinite(tickSize) || tickSize <= 0) {
    throw new Error(`INV-02 violation: tickSize must be > 0 (got ${tickSize})`);
  }

  const alignedNewSl = roundToTick(newSl, tickSize);
  const minDist = 3 * tickSize;

  if (side === 'LONG') {
    if (alignedNewSl > markPrice - minDist + 1e-12) {
      throw new Error(
        `INV-02 violation: LONG SL ${alignedNewSl} must be >= 3*tickSize (${minDist}) below markPrice ${markPrice}`
      );
    }
    if (currentSl !== null && currentSl > 0 && alignedNewSl < currentSl - 1e-12) {
      throw new Error(
        `INV-02 violation: cannot widen LONG SL from ${currentSl} down to ${alignedNewSl}`
      );
    }
  } else {
    if (alignedNewSl < markPrice + minDist - 1e-12) {
      throw new Error(
        `INV-02 violation: SHORT SL ${alignedNewSl} must be >= 3*tickSize (${minDist}) above markPrice ${markPrice}`
      );
    }
    if (currentSl !== null && currentSl > 0 && alignedNewSl > currentSl + 1e-12) {
      throw new Error(
        `INV-02 violation: cannot widen SHORT SL from ${currentSl} up to ${alignedNewSl}`
      );
    }
  }

  return alignedNewSl;
}

export interface Safe04Evaluation {
  safeModeHalted: boolean;
  haltReason: string | null;
  rolling24hR: number;
  rolling24hLossCapR: number;
  drawdownPct: number;
  maxEquityDdPct: number;
  consecutiveLossLockEnabled: false;
  /** True when rolling24hR was normalized to Portfolio-R (realisedPnlUsd / baseUnitRiskUsd) instead of raw Trade-R. */
  normalizedToPortfolioR?: boolean;
}

export function evaluateSafe04(params: {
  closedTrades24h: Array<{ trueR: number; closedAtMs: number; realisedPnlUsd?: number | null }>;
  nowMs?: number;
  peakEquityUsd: number;
  currentEquityUsd: number;
  baseUnitRiskUsd?: number | null;
  rolling24hLossCapR?: number;
  maxEquityDdPct?: number;
  circuitBreakerResetAtMs?: number | null;
}): Safe04Evaluation {
  const nowMs = params.nowMs ?? Date.now();
  const baseCutoffMs = nowMs - 24 * 3600_000;
  const resetMs =
    typeof params.circuitBreakerResetAtMs === 'number' &&
    Number.isFinite(params.circuitBreakerResetAtMs) &&
    params.circuitBreakerResetAtMs > 0 &&
    nowMs >= params.circuitBreakerResetAtMs
      ? params.circuitBreakerResetAtMs
      : 0;
  const cutoffMs = Math.max(baseCutoffMs, resetMs);
  const rolling24hLossCapR = params.rolling24hLossCapR ?? DEFAULT_RUNTIME_CONFIG.rolling24hLossCapR;
  const maxEquityDdPct = params.maxEquityDdPct ?? DEFAULT_RUNTIME_CONFIG.maxEquityDdPct;
  const baseUnitRiskUsd =
    typeof params.baseUnitRiskUsd === 'number' &&
    Number.isFinite(params.baseUnitRiskUsd) &&
    params.baseUnitRiskUsd > 0
      ? params.baseUnitRiskUsd
      : null;

  let rolling24hR = 0;
  let usedPortfolioR = false;
  for (const t of params.closedTrades24h) {
    if (t.closedAtMs < cutoffMs || t.closedAtMs > nowMs) continue;
    if (
      baseUnitRiskUsd !== null &&
      typeof t.realisedPnlUsd === 'number' &&
      Number.isFinite(t.realisedPnlUsd)
    ) {
      rolling24hR += t.realisedPnlUsd / baseUnitRiskUsd;
      usedPortfolioR = true;
    } else if (Number.isFinite(t.trueR)) {
      rolling24hR += t.trueR;
    }
  }
  rolling24hR = Number(rolling24hR.toFixed(4));

  const hasValidEquity =
    Number.isFinite(params.currentEquityUsd) &&
    params.currentEquityUsd > 0 &&
    Number.isFinite(params.peakEquityUsd) &&
    params.peakEquityUsd > 0;
  const drawdownPct =
    hasValidEquity && params.currentEquityUsd < params.peakEquityUsd
      ? Number((((params.peakEquityUsd - params.currentEquityUsd) / params.peakEquityUsd) * 100).toFixed(4))
      : 0;

  let haltReason: string | null = null;
  if (rolling24hR <= rolling24hLossCapR) {
    haltReason = `SAFE-04: 24h rolling loss ${rolling24hR.toFixed(2)}R breached cap ${rolling24hLossCapR.toFixed(2)}R`;
  } else if (hasValidEquity && drawdownPct >= maxEquityDdPct) {
    haltReason = `SAFE-04: Equity drawdown ${drawdownPct.toFixed(2)}% breached kill-switch ${maxEquityDdPct.toFixed(2)}%`;
  }

  return {
    safeModeHalted: haltReason !== null,
    haltReason,
    rolling24hR,
    rolling24hLossCapR,
    drawdownPct,
    maxEquityDdPct,
    consecutiveLossLockEnabled: false,
    normalizedToPortfolioR: usedPortfolioR,
  };
}

export function computeTrueR(realisedPnlUsd: number, riskUsd: number): number {
  if (!Number.isFinite(riskUsd) || riskUsd <= 0) {
    throw new Error(`computeTrueR: mandatory risk_usd > 0 violated (got ${riskUsd})`);
  }
  if (!Number.isFinite(realisedPnlUsd)) {
    throw new Error(`computeTrueR: realisedPnlUsd must be finite (got ${realisedPnlUsd})`);
  }
  return Number((realisedPnlUsd / riskUsd).toFixed(4));
}

export interface ForeignBotCollisionResult {
  collisionDetected: boolean;
  blockAutoLive: boolean;
  foreignOrders: BybitOpenOrderItem[];
  unknownPositions: BybitPositionItem[];
  hedgeModePositions?: BybitPositionItem[];
  warning: string | null;
}

export function checkForeignBotCollision(
  openOrders: BybitOpenOrderItem[],
  openPositions: BybitPositionItem[],
  knownOpenPositionSymbols: ReadonlySet<string> = new Set()
): ForeignBotCollisionResult {
  const normKnown = new Set(Array.from(knownOpenPositionSymbols).map((s) => s.toUpperCase()));

  const foreignOrders = openOrders.filter((o) => {
    const linkId = o.orderLinkId ?? '';
    if (linkId.startsWith('apex-')) return true;

    // Bybit V5 internal position TP/SL conditional orders (`stopOrderType` set, `orderLinkId: ""`, `reduceOnly: true`)
    // on our own known symbols are created automatically by `/v5/position/trading-stop` and `/v5/order/create(stopLoss)`.
    const isInternalPositionStop =
      Boolean(o.stopOrderType) &&
      linkId === '' &&
      o.reduceOnly !== false &&
      normKnown.has(o.symbol.toUpperCase());
    if (isInternalPositionStop) {
      return false;
    }

    return !linkId.startsWith('v7-');
  });

  const unknownPositions = openPositions.filter(
    (p) => p.size > 0 && !normKnown.has(p.symbol.toUpperCase())
  );
  const hedgeModePositions = openPositions.filter(
    (p) => p.size > 0 && p.positionIdx !== 0
  );

  const collisionDetected =
    foreignOrders.length > 0 || unknownPositions.length > 0 || hedgeModePositions.length > 0;
  let warning: string | null = null;
  if (collisionDetected) {
    const parts: string[] = [];
    if (foreignOrders.length > 0) {
      parts.push(
        `${foreignOrders.length} foreign order(s) [${foreignOrders.map((o) => `${o.symbol}:${o.orderLinkId || o.orderId}`).join(', ')}]`
      );
    }
    if (unknownPositions.length > 0) {
      parts.push(
        `${unknownPositions.length} untracked open position(s) [${unknownPositions.map((p) => p.symbol).join(', ')}]`
      );
    }
    if (hedgeModePositions.length > 0) {
      parts.push(
        `Hedge-Mode position(s) detected [${hedgeModePositions.map((p) => `${p.symbol}:idx=${p.positionIdx}`).join(', ')}] (Apex v7 requires One-Way Mode idx=0)`
      );
    }
    warning = `AUTO_LIVE blocked: detected ${parts.join(' and ')} on Bybit account. Foreign orders/positions will not be touched.`;
  }

  return {
    collisionDetected,
    blockAutoLive: collisionDetected,
    foreignOrders,
    unknownPositions,
    hedgeModePositions,
    warning,
  };
}

export interface DynamicRiskPctResult {
  effectiveRiskPct: number;
  inverseVolMultiplier: number;
  cppiMultiplier: number;
  combinedMultiplier: number;
}

export function computeInverseVolMultiplier(
  volRatio24v30d: number | undefined,
  enabled = false
): number {
  if (!enabled || volRatio24v30d === undefined || !Number.isFinite(volRatio24v30d) || volRatio24v30d <= 0) {
    return 1.0;
  }
  return Number(Math.max(0.6, Math.min(1.3, 1.0 / volRatio24v30d)).toFixed(4));
}

export function computeCppiMultiplier(drawdownPct: number, mode: CppiMode): number {
  if (mode !== 'STD' || !Number.isFinite(drawdownPct) || drawdownPct < 10) {
    return 1.0;
  }
  if (drawdownPct >= 15) {
    return 0.35;
  }
  return 0.6;
}

export function computeDynamicRiskPct(params: {
  baseRiskPct: number;
  maxRiskPct?: number;
  volRatio24v30d?: number;
  inverseVolEnabled?: boolean;
  drawdownPct?: number;
  cppiMode?: CppiMode;
}): DynamicRiskPctResult {
  const inverseVolMultiplier = computeInverseVolMultiplier(
    params.volRatio24v30d,
    params.inverseVolEnabled ?? false
  );
  const cppiMultiplier = computeCppiMultiplier(
    params.drawdownPct ?? 0,
    params.cppiMode ?? 'OFF'
  );
  const combinedMultiplier = Number((inverseVolMultiplier * cppiMultiplier).toFixed(4));
  const scaled = params.baseRiskPct * inverseVolMultiplier * cppiMultiplier;
  const effectiveRiskPct = Number(clampRiskPct(scaled, params.maxRiskPct).toFixed(4));

  return {
    effectiveRiskPct,
    inverseVolMultiplier,
    cppiMultiplier,
    combinedMultiplier,
  };
}

export interface AdverseFundingVetoResult {
  blocked: boolean;
  fundingRateBps: number | null;
  adverseFundingBps: number | null;
  fundingIntervalMin?: number;
  reason: string | null;
}

export function evaluateAdverseFundingVeto(params: {
  side: SignalDirection;
  fundingRateDecimal: number | null | undefined;
  thresholdBps: number;
  baselineBps?: number;
  fundingIntervalMin?: number;
}): AdverseFundingVetoResult {
  const { side, fundingRateDecimal, thresholdBps } = params;
  const effectiveIntervalMin =
    typeof params.fundingIntervalMin === 'number' &&
    Number.isFinite(params.fundingIntervalMin) &&
    params.fundingIntervalMin > 0
      ? params.fundingIntervalMin
      : 480;

  if (
    !Number.isFinite(thresholdBps) ||
    thresholdBps <= 0 ||
    fundingRateDecimal === null ||
    fundingRateDecimal === undefined ||
    !Number.isFinite(fundingRateDecimal)
  ) {
    return {
      blocked: false,
      fundingRateBps: null,
      adverseFundingBps: null,
      fundingIntervalMin: effectiveIntervalMin,
      reason: null,
    };
  }

  const baselineBps =
    params.baselineBps !== undefined && Number.isFinite(params.baselineBps)
      ? params.baselineBps
      : 1.0;
  // Normalize single-settlement funding rate to 8h-equivalent bps (Bybit N/8 formula: 480m=1x, 240m=2x, 60m=8x)
  const scaleTo8h = effectiveIntervalMin !== 480 ? 480 / effectiveIntervalMin : 1;
  const fundingRateBps = Number((fundingRateDecimal * 10_000 * scaleTo8h).toFixed(3));
  const adverseFundingBps = Number(
    (side === 'LONG' ? fundingRateBps - baselineBps : -(fundingRateBps - baselineBps)).toFixed(3)
  );

  if (adverseFundingBps >= thresholdBps) {
    return {
      blocked: true,
      fundingRateBps,
      adverseFundingBps,
      fundingIntervalMin: effectiveIntervalMin,
      reason: `GUARD2_ADVERSE_FUNDING_VETO_${adverseFundingBps.toFixed(2)}BP`,
    };
  }

  return {
    blocked: false,
    fundingRateBps,
    adverseFundingBps,
    fundingIntervalMin: effectiveIntervalMin,
    reason: null,
  };
}

export interface DynamicFundingSqueezeVetoResult {
  blocked: boolean;
  fundingIntervalMin: number;
  fundingRateBps: number | null;
  reason: string | null;
}

/**
 * [NEW-02 / M-15] Zero-DoF live squeeze shield for BOTH sleeves (E1 + S4B):
 * Bybit compresses funding intervals from 480m (8h) to 120m (2h) or 60m (1h) during extreme short/long squeezes.
 * Blocks SHORT entries when fundingIntervalMin <= 120 and fundingRate < 0 (shorts paying extreme squeeze carry),
 * and blocks LONG entries when fundingIntervalMin <= 120 and fundingRate > +0.0003 (> +3bp per 1h/2h settlement).
 */
export function evaluateDynamicFundingSqueezeVeto(params: {
  side: SignalDirection;
  fundingRateDecimal: number | null | undefined;
  fundingIntervalMin: number | null | undefined;
  enabled?: boolean;
}): DynamicFundingSqueezeVetoResult {
  const effectiveIntervalMin =
    typeof params.fundingIntervalMin === 'number' &&
    Number.isFinite(params.fundingIntervalMin) &&
    params.fundingIntervalMin > 0
      ? params.fundingIntervalMin
      : 480;

  const rateValid =
    typeof params.fundingRateDecimal === 'number' && Number.isFinite(params.fundingRateDecimal);
  const fundingRateBps = rateValid ? Number((params.fundingRateDecimal! * 10_000).toFixed(3)) : null;

  if (params.enabled === false || effectiveIntervalMin > 120 || !rateValid) {
    return {
      blocked: false,
      fundingIntervalMin: effectiveIntervalMin,
      fundingRateBps,
      reason: null,
    };
  }

  if (params.side === 'SHORT' && params.fundingRateDecimal! < 0) {
    return {
      blocked: true,
      fundingIntervalMin: effectiveIntervalMin,
      fundingRateBps,
      reason: `DYNAMIC_FUNDING_SQUEEZE_VETO_${effectiveIntervalMin}M_${fundingRateBps!.toFixed(2)}BP`,
    };
  }

  if (params.side === 'LONG' && params.fundingRateDecimal! > 0.0003) {
    return {
      blocked: true,
      fundingIntervalMin: effectiveIntervalMin,
      fundingRateBps,
      reason: `DYNAMIC_FUNDING_SQUEEZE_VETO_${effectiveIntervalMin}M_+${fundingRateBps!.toFixed(2)}BP`,
    };
  }

  return {
    blocked: false,
    fundingIntervalMin: effectiveIntervalMin,
    fundingRateBps,
    reason: null,
  };
}

