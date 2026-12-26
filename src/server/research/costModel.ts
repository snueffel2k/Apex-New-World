import type { PositionRecord } from '../../shared/types.ts';
import { normalizeBybitSymbol } from '../../shared/universe.ts';

export type CostPresetId =
  | 'PHASE1A_0BP_PARITY'
  | 'C1_VIP0_BASE'
  | 'C1_VIP0_STRESS'
  | 'C2_POST_CASCADE'
  | 'C1_MAKER_TAKER_REALISTIC';

export type CostTierId = 'BTC' | 'ETH_SOL' | 'ALT_TOP15_45';

export interface TwinExecutionPreset {
  makerFeeRate: number;
  takerFeeRate: number;
  /** True when the preset injects symbol-tier all-in RT cost natively into Digital Twin legs (50% RT each leg). */
  useNativeTierFeeResolver: boolean;
  marketSlippageBps: number;
  exitStopSlippageBps: number;
  postOnlyQueueCrossBps: number;
  spreadBps: number;
  lastPriceWickBps: number;
  exitOnlyWick: boolean;
}

export interface CostPresetSpec {
  id: CostPresetId;
  description: string;
  /** Round-trip total fee+slippage bps per tier (no MNT API discount), or null for exact Phase-1A Twin parity. */
  roundTripBpsByTier: Record<CostTierId, number> | null;
  /** When true, preset is strictly for diagnostic telemetry and MUST NOT be used as sole promotion gate input. */
  diagnosticOnly?: boolean;
  twinCalibration: TwinExecutionPreset;
}

/** Diagnostic per-tier taker slippage (bps) for `C1_MAKER_TAKER_REALISTIC` (additive to 5.5 bps VIP-0 taker fee). */
export function getTierTakerSlippageBps(symbol: string): number {
  const tier = classifySymbolCostTier(symbol);
  if (tier === 'BTC') return 1.5;
  if (tier === 'ETH_SOL') return 2.5;
  return 5.0;
}

/**
 * Option A (no 0-fee compounding, no spread double-counting):
 * - `PHASE1A_0BP_PARITY` stays 100% unchanged for exact baseline parity.
 * - Tiered VIP-0 all-in presets (`C1_VIP0_BASE`, `C1_VIP0_STRESS`, `C2_POST_CASCADE`) set
 *   `spreadBps: 0`, `marketSlippageBps: 0`, `exitStopSlippageBps: 0` and charge 50% of the
 *   symbol-tier RT bps natively on EACH leg (entry + exit) inside `BybitV5DigitalTwin`.
 *   `postOnlyQueueCrossBps` only gates the fill touch condition and never alters the fill price.
 * - `C1_MAKER_TAKER_REALISTIC` is `diagnosticOnly: true` (maker 2.0bp, taker 5.5bp + tier slippage).
 */
export const COST_PRESETS: Record<CostPresetId, CostPresetSpec> = {
  PHASE1A_0BP_PARITY: {
    id: 'PHASE1A_0BP_PARITY',
    description:
      'Calibrated Phase-1A 0bp parity preset (maker 2.0bp, taker 5.5bp, mktSlip 5bp, stopSlip 4bp, postOnlyCross 2bp, spread 2bp, lastPriceWick 0bp)',
    roundTripBpsByTier: null,
    twinCalibration: {
      makerFeeRate: 0.0002,
      takerFeeRate: 0.00055,
      useNativeTierFeeResolver: false,
      marketSlippageBps: 5,
      exitStopSlippageBps: 4,
      postOnlyQueueCrossBps: 2,
      spreadBps: 2,
      lastPriceWickBps: 0,
      exitOnlyWick: true,
    },
  },
  C1_VIP0_BASE: {
    id: 'C1_VIP0_BASE',
    description:
      'VIP-0 baseline all-in round-trip cost matrix applied natively in Twin (BTC 12.5 / ETH-SOL 15.0 / Alts 24.0 bps; spread=0, slip=0)',
    roundTripBpsByTier: {
      BTC: 12.5,
      ETH_SOL: 15.0,
      ALT_TOP15_45: 24.0,
    },
    twinCalibration: {
      makerFeeRate: 0.0012,
      takerFeeRate: 0.0012,
      useNativeTierFeeResolver: true,
      marketSlippageBps: 0,
      exitStopSlippageBps: 0,
      postOnlyQueueCrossBps: 2,
      spreadBps: 0,
      lastPriceWickBps: 0,
      exitOnlyWick: true,
    },
  },
  C1_VIP0_STRESS: {
    id: 'C1_VIP0_STRESS',
    description:
      'VIP-0 stress all-in round-trip cost matrix applied natively in Twin (BTC 15.0 / ETH-SOL 20.0 / Alts 30.0 bps; spread=0, slip=0)',
    roundTripBpsByTier: {
      BTC: 15.0,
      ETH_SOL: 20.0,
      ALT_TOP15_45: 30.0,
    },
    twinCalibration: {
      makerFeeRate: 0.0015,
      takerFeeRate: 0.0015,
      useNativeTierFeeResolver: true,
      marketSlippageBps: 0,
      exitStopSlippageBps: 0,
      postOnlyQueueCrossBps: 2,
      spreadBps: 0,
      lastPriceWickBps: 0,
      exitOnlyWick: true,
    },
  },
  C2_POST_CASCADE: {
    id: 'C2_POST_CASCADE',
    description:
      'VIP-0 post-cascade all-in round-trip cost matrix applied natively in Twin (BTC 16.0 / ETH-SOL 22.0 / Alts 40.0 bps; spread=0, slip=0)',
    roundTripBpsByTier: {
      BTC: 16.0,
      ETH_SOL: 22.0,
      ALT_TOP15_45: 40.0,
    },
    twinCalibration: {
      makerFeeRate: 0.002,
      takerFeeRate: 0.002,
      useNativeTierFeeResolver: true,
      marketSlippageBps: 0,
      exitStopSlippageBps: 0,
      postOnlyQueueCrossBps: 2,
      spreadBps: 0,
      lastPriceWickBps: 0,
      exitOnlyWick: true,
    },
  },
  C1_MAKER_TAKER_REALISTIC: {
    id: 'C1_MAKER_TAKER_REALISTIC',
    description:
      'Diagnostic-only realistic VIP-0 maker/taker split (maker 2.0bp, taker 5.5bp + tier slippage BTC 1.5 / ETH-SOL 2.5 / Alts 5.0 bps; spread=0, slip=0)',
    roundTripBpsByTier: null,
    diagnosticOnly: true,
    twinCalibration: {
      makerFeeRate: 0.0002,
      takerFeeRate: 0.00055,
      useNativeTierFeeResolver: true,
      marketSlippageBps: 0,
      exitStopSlippageBps: 0,
      postOnlyQueueCrossBps: 2,
      spreadBps: 0,
      lastPriceWickBps: 0,
      exitOnlyWick: true,
    },
  },
};

export interface FourWayRComponents {
  gross_price_R: number;
  fee_slippage_R: number;
  funding_R: number;
  net_true_R: number;
}

export interface TradeFourWayR extends FourWayRComponents {
  positionId: string;
  symbol: string;
  tier: CostTierId;
  presetId: CostPresetId;
  rtBpsApplied: number;
  grossPriceUsd: number;
  feeSlippageUsd: number;
  fundingUsd: number;
  netTrueUsd: number;
  riskUsd: number;
}

export interface FourWayRSummary extends FourWayRComponents {
  presetId: CostPresetId;
  tradeCount: number;
  avgGrossPriceR: number;
  avgFeeSlippageR: number;
  avgFundingR: number;
  avgNetTrueR: number;
  profitFactorNetR: number;
  winRatePct: number;
  maxConservationErr: number;
}

export const FOUR_WAY_R_CONSERVATION_EPS = 1e-9;

export function classifySymbolCostTier(symbol: string): CostTierId {
  const norm = normalizeBybitSymbol(symbol);
  if (norm === 'BTCUSDT') return 'BTC';
  if (norm === 'ETHUSDT' || norm === 'SOLUSDT') return 'ETH_SOL';
  return 'ALT_TOP15_45';
}

export function getRoundTripCostBps(presetId: CostPresetId, symbol: string): number | null {
  const spec = COST_PRESETS[presetId];
  if (!spec.roundTripBpsByTier) return null;
  return spec.roundTripBpsByTier[classifySymbolCostTier(symbol)];
}

/**
 * Returns the single-leg fee/cost decimal rate (50% of round-trip bps) for native Digital Twin booking.
 * Returns `null` for `PHASE1A_0BP_PARITY` and `C1_MAKER_TAKER_REALISTIC` so Twin uses maker/taker legs.
 */
export function getLegCostRate(presetId: CostPresetId, symbol: string): number | null {
  const rtBps = getRoundTripCostBps(presetId, symbol);
  if (rtBps === null) return null;
  return rtBps / 2 / 10_000;
}

/**
 * Builds a Digital Twin `feeRateResolver` for native symbol-tier VIP-0 cost booking (symmetric 50% RT/leg),
 * or realistic maker/taker per-leg split for `C1_MAKER_TAKER_REALISTIC`.
 * Returns `undefined` for `PHASE1A_0BP_PARITY`.
 */
export function createTwinFeeRateResolver(
  presetId: CostPresetId
): ((symbol: string, isMaker: boolean) => number) | undefined {
  const spec = COST_PRESETS[presetId];
  if (!spec.twinCalibration.useNativeTierFeeResolver) return undefined;
  if (presetId === 'C1_MAKER_TAKER_REALISTIC') {
    return (symbol: string, isMaker: boolean) =>
      isMaker
        ? spec.twinCalibration.makerFeeRate
        : spec.twinCalibration.takerFeeRate + getTierTakerSlippageBps(symbol) / 10_000;
  }
  return (symbol: string) => getLegCostRate(presetId, symbol) ?? spec.twinCalibration.takerFeeRate;
}

export function assertFourWayRConservation(
  c: FourWayRComponents,
  eps = FOUR_WAY_R_CONSERVATION_EPS,
  context = '4-way-R'
): number {
  const vals = [c.gross_price_R, c.fee_slippage_R, c.funding_R, c.net_true_R];
  if (!vals.every((v) => Number.isFinite(v))) {
    throw new Error(`${context}: non-finite R component detected (${JSON.stringify(c)})`);
  }
  const err = Math.abs(c.gross_price_R + c.fee_slippage_R + c.funding_R - c.net_true_R);
  if (err >= eps) {
    throw new Error(
      `${context}: conservation violated (err=${err.toExponential(3)} >= ${eps.toExponential(3)})`
    );
  }
  return err;
}

export interface DecomposePositionOptions {
  /**
   * Exact unslipped exit reference price recorded by `BybitV5DigitalTwin` (`baseTriggerPrice` / `markPrice` / `rawMarkPrice`).
   * Moves realized exit spread/slippage cleanly out of `gross_price_R` into `fee_slippage_R` so both
   * `PHASE1A_0BP_PARITY` and VIP-0 presets report symmetric pure price moves in `gross_price_R` and exact
   * real Twin net PnL in `net_true_R`.
   */
  unslippedExitPrice?: number;
  /**
   * Fallback exit stop slippage bps to back out of `gross_price_R` into `fee_slippage_R` when
   * `unslippedExitPrice` is not explicitly supplied (e.g. standalone unit tests).
   */
  removeExitStopSlippageBps?: number;
  /**
   * Set to `true` when decomposing trades executed in a replay where `createTwinFeeRateResolver(presetId)`
   * ALREADY charged the tiered VIP-0 all-in costs natively on Twin wallet/feesUsd (Option A default).
   * Prevents any post-hoc double subtraction!
   */
  nativeFeesBooked?: boolean;
}

export function decomposePosition4WayR(
  pos: Pick<
    PositionRecord,
    'id' | 'symbol' | 'side' | 'qty' | 'entryPrice' | 'exitPrice' | 'riskUsd' | 'feesUsd' | 'fundingUsd' | 'closeReason'
  > & { realisedPnlUsd?: number | null },
  presetId: CostPresetId,
  opts?: DecomposePositionOptions
): TradeFourWayR {
  if (
    !Number.isFinite(pos.riskUsd) ||
    pos.riskUsd <= 0 ||
    !Number.isFinite(pos.entryPrice) ||
    pos.entryPrice <= 0 ||
    pos.exitPrice === null ||
    !Number.isFinite(pos.exitPrice) ||
    pos.exitPrice <= 0 ||
    !Number.isFinite(pos.qty) ||
    pos.qty <= 0
  ) {
    throw new Error(`Invalid closed position metrics for 4-way R decomposition (${pos.id})`);
  }
  if (!Number.isFinite(pos.feesUsd) || !Number.isFinite(pos.fundingUsd)) {
    throw new Error(`Non-finite feesUsd/fundingUsd for position ${pos.id}`);
  }

  const tier = classifySymbolCostTier(pos.symbol);
  const tieredRtBps = getRoundTripCostBps(presetId, pos.symbol);
  const nativeFeesBooked = opts?.nativeFeesBooked ?? false;

  // 1. Determine pure pre-friction exit reference price (symmetric across PHASE1A & VIP-0 presets)
  let grossExitRef = pos.exitPrice;
  if (
    typeof opts?.unslippedExitPrice === 'number' &&
    Number.isFinite(opts.unslippedExitPrice) &&
    opts.unslippedExitPrice > 0
  ) {
    grossExitRef = opts.unslippedExitPrice;
  } else {
    const slipBpsToUndo = opts?.removeExitStopSlippageBps ?? 0;
    const isStopOrMarketExit =
      pos.closeReason !== 'END_OF_REPLAY_CLEANUP' &&
      pos.closeReason !== 'CONTRACT_DELISTED' &&
      slipBpsToUndo > 0;
    if (isStopOrMarketExit) {
      const frac = slipBpsToUndo / 10_000;
      grossExitRef =
        pos.side === 'LONG' ? pos.exitPrice / (1 - frac) : pos.exitPrice / (1 + frac);
    }
  }

  // Pure price PnL before friction (fees & exit slippage/spread)
  const grossPriceUsd =
    pos.side === 'LONG'
      ? (grossExitRef - pos.entryPrice) * pos.qty
      : (pos.entryPrice - grossExitRef) * pos.qty;

  // Realized exit slippage/spread relative to pure pre-friction exit reference (<= 0 when adverse)
  const exitSlippageUsd =
    pos.side === 'LONG'
      ? (pos.exitPrice - grossExitRef) * pos.qty
      : (grossExitRef - pos.exitPrice) * pos.qty;

  let feeSlippageUsd: number;
  let rtBpsApplied: number;
  if (tieredRtBps === null || nativeFeesBooked) {
    // Real Twin-booked fees + exact exit slippage/spread (Option A native accounting / PHASE1A parity)
    feeSlippageUsd = -Math.abs(pos.feesUsd) + exitSlippageUsd;
    const avgNotional = (pos.entryPrice + grossExitRef) * pos.qty * 0.5;
    rtBpsApplied = avgNotional > 0 ? (Math.abs(feeSlippageUsd) / avgNotional) * 10_000 : 0;
  } else {
    // Post-hoc mode (only when caller explicitly passes un-charged 0-fee trades)
    const avgNotional = (pos.entryPrice + grossExitRef) * pos.qty * 0.5;
    feeSlippageUsd = -(avgNotional * (tieredRtBps / 10_000));
    rtBpsApplied = tieredRtBps;
  }

  const fundingUsd = pos.fundingUsd;
  const gross_price_R = grossPriceUsd / pos.riskUsd;
  const fee_slippage_R = feeSlippageUsd / pos.riskUsd;
  const funding_R = fundingUsd / pos.riskUsd;
  const net_true_R = gross_price_R + fee_slippage_R + funding_R;
  const netTrueUsd = grossPriceUsd + feeSlippageUsd + fundingUsd;

  if (
    (tieredRtBps === null || nativeFeesBooked) &&
    typeof pos.realisedPnlUsd === 'number' &&
    Number.isFinite(pos.realisedPnlUsd)
  ) {
    const usdDrift = Math.abs(netTrueUsd - pos.realisedPnlUsd);
    if (usdDrift > 0.05) {
      throw new Error(
        `trade:${pos.id}:${presetId}: non-tautological PnL cross-check failed (netTrueUsd=${netTrueUsd.toFixed(4)} vs realisedPnlUsd=${pos.realisedPnlUsd.toFixed(4)}, drift=${usdDrift.toFixed(4)})`
      );
    }
  }

  assertFourWayRConservation(
    { gross_price_R, fee_slippage_R, funding_R, net_true_R },
    FOUR_WAY_R_CONSERVATION_EPS,
    `trade:${pos.id}:${presetId}`
  );

  return {
    positionId: pos.id,
    symbol: normalizeBybitSymbol(pos.symbol),
    tier,
    presetId,
    rtBpsApplied,
    grossPriceUsd,
    feeSlippageUsd,
    fundingUsd,
    netTrueUsd,
    riskUsd: pos.riskUsd,
    gross_price_R,
    fee_slippage_R,
    funding_R,
    net_true_R,
  };
}

export function aggregateFourWayR(
  rows: readonly TradeFourWayR[],
  presetId: CostPresetId
): FourWayRSummary {
  let gross = 0;
  let feeSlip = 0;
  let funding = 0;
  let net = 0;
  let posR = 0;
  let negR = 0;
  let wins = 0;
  let maxErr = 0;

  for (const r of rows) {
    const err = assertFourWayRConservation(r, FOUR_WAY_R_CONSERVATION_EPS, `row:${r.positionId}`);
    if (err > maxErr) maxErr = err;
    gross += r.gross_price_R;
    feeSlip += r.fee_slippage_R;
    funding += r.funding_R;
    net += r.net_true_R;
    if (r.net_true_R > 0) {
      wins += 1;
      posR += r.net_true_R;
    } else if (r.net_true_R < 0) {
      negR += Math.abs(r.net_true_R);
    }
  }

  const aggErr = assertFourWayRConservation(
    { gross_price_R: gross, fee_slippage_R: feeSlip, funding_R: funding, net_true_R: net },
    FOUR_WAY_R_CONSERVATION_EPS,
    `summary:${presetId}`
  );
  if (aggErr > maxErr) maxErr = aggErr;

  const n = rows.length;
  return {
    presetId,
    tradeCount: n,
    gross_price_R: gross,
    fee_slippage_R: feeSlip,
    funding_R: funding,
    net_true_R: net,
    avgGrossPriceR: n > 0 ? gross / n : 0,
    avgFeeSlippageR: n > 0 ? feeSlip / n : 0,
    avgFundingR: n > 0 ? funding / n : 0,
    avgNetTrueR: n > 0 ? net / n : 0,
    profitFactorNetR: negR > 0 ? posR / negR : posR > 0 ? Number.POSITIVE_INFINITY : 0,
    winRatePct: n > 0 ? (wins / n) * 100 : 0,
    maxConservationErr: maxErr,
  };
}

export interface DecomposeReplayOptions extends Omit<DecomposePositionOptions, 'unslippedExitPrice'> {
  unslippedExitPriceByPosId?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
}

export function decomposeReplayPositions(
  positions: readonly PositionRecord[],
  presetId: CostPresetId,
  opts?: DecomposeReplayOptions
): { trades: TradeFourWayR[]; summary: FourWayRSummary } {
  const trades = positions.map((p) => {
    let unslippedExitPrice: number | undefined;
    const refMap = opts?.unslippedExitPriceByPosId;
    if (refMap) {
      unslippedExitPrice =
        refMap instanceof Map
          ? refMap.get(p.id)
          : (refMap as Readonly<Record<string, number>>)[p.id];
    }
    return decomposePosition4WayR(p, presetId, {
      unslippedExitPrice,
      removeExitStopSlippageBps: opts?.removeExitStopSlippageBps,
      nativeFeesBooked: opts?.nativeFeesBooked,
    });
  });
  return { trades, summary: aggregateFourWayR(trades, presetId) };
}
