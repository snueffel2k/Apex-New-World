import type { PositionRecord } from '../../shared/types.ts';
import { normalizeBybitSymbol } from '../../shared/universe.ts';

export type CostPresetId =
  | 'PHASE1A_0BP_PARITY'
  | 'C1_VIP0_BASE'
  | 'C1_VIP0_STRESS'
  | 'C2_POST_CASCADE';

export type CostTierId = 'BTC' | 'ETH_SOL' | 'ALT_TOP15_45';

export interface TwinExecutionPreset {
  makerFeeRate: number;
  takerFeeRate: number;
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
  /** Round-trip total fee+slippage bps per tier (no MNT API discount), or null for exact Twin parity. */
  roundTripBpsByTier: Record<CostTierId, number> | null;
  twinCalibration: TwinExecutionPreset;
}

export const COST_PRESETS: Record<CostPresetId, CostPresetSpec> = {
  PHASE1A_0BP_PARITY: {
    id: 'PHASE1A_0BP_PARITY',
    description:
      'Calibrated Phase-1A 0bp parity preset (maker 2.0bp, taker 5.5bp, mktSlip 5bp, stopSlip 4bp, postOnlyCross 2bp, spread 2bp, lastPriceWick 0bp)',
    roundTripBpsByTier: null,
    twinCalibration: {
      makerFeeRate: 0.0002,
      takerFeeRate: 0.00055,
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
    description: 'VIP-0 baseline round-trip cost matrix (BTC 12.5 / ETH-SOL 15.0 / Alts 24.0 bps)',
    roundTripBpsByTier: {
      BTC: 12.5,
      ETH_SOL: 15.0,
      ALT_TOP15_45: 24.0,
    },
    twinCalibration: {
      makerFeeRate: 0,
      takerFeeRate: 0,
      marketSlippageBps: 0,
      exitStopSlippageBps: 0,
      postOnlyQueueCrossBps: 2,
      spreadBps: 2,
      lastPriceWickBps: 0,
      exitOnlyWick: true,
    },
  },
  C1_VIP0_STRESS: {
    id: 'C1_VIP0_STRESS',
    description: 'VIP-0 stress round-trip cost matrix (BTC 15.0 / ETH-SOL 20.0 / Alts 30.0 bps)',
    roundTripBpsByTier: {
      BTC: 15.0,
      ETH_SOL: 20.0,
      ALT_TOP15_45: 30.0,
    },
    twinCalibration: {
      makerFeeRate: 0,
      takerFeeRate: 0,
      marketSlippageBps: 0,
      exitStopSlippageBps: 0,
      postOnlyQueueCrossBps: 2,
      spreadBps: 2,
      lastPriceWickBps: 0,
      exitOnlyWick: true,
    },
  },
  C2_POST_CASCADE: {
    id: 'C2_POST_CASCADE',
    description: 'VIP-0 post-cascade cost matrix (BTC 16.0 / ETH-SOL 22.0 / Alts 40.0 bps)',
    roundTripBpsByTier: {
      BTC: 16.0,
      ETH_SOL: 22.0,
      ALT_TOP15_45: 40.0,
    },
    twinCalibration: {
      makerFeeRate: 0,
      takerFeeRate: 0,
      marketSlippageBps: 0,
      exitStopSlippageBps: 0,
      postOnlyQueueCrossBps: 2,
      spreadBps: 2,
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
   * When evaluating a tiered VIP-0 preset post-hoc on trades executed with non-zero Twin exit stop slippage,
   * pass the realized stop slippage bps here so it is added back into gross price PnL before applying the full
   * tiered RT fee+slippage cost (preventing double counting).
   */
  removeExitStopSlippageBps?: number;
}

export function decomposePosition4WayR(
  pos: Pick<
    PositionRecord,
    'id' | 'symbol' | 'side' | 'qty' | 'entryPrice' | 'exitPrice' | 'riskUsd' | 'feesUsd' | 'fundingUsd' | 'closeReason'
  >,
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

  let effectiveExitPrice = pos.exitPrice;
  const slipBpsToUndo = opts?.removeExitStopSlippageBps ?? 0;
  const isStopOrMarketExit =
    pos.closeReason !== 'END_OF_REPLAY_CLEANUP' &&
    pos.closeReason !== 'CONTRACT_DELISTED' &&
    slipBpsToUndo > 0;
  if (tieredRtBps !== null && isStopOrMarketExit) {
    const frac = slipBpsToUndo / 10_000;
    effectiveExitPrice =
      pos.side === 'LONG' ? pos.exitPrice / (1 - frac) : pos.exitPrice / (1 + frac);
  }

  const grossPriceUsd =
    pos.side === 'LONG'
      ? (effectiveExitPrice - pos.entryPrice) * pos.qty
      : (pos.entryPrice - effectiveExitPrice) * pos.qty;

  let feeSlippageUsd: number;
  let rtBpsApplied: number;
  if (tieredRtBps === null) {
    feeSlippageUsd = -Math.abs(pos.feesUsd);
    const avgNotional = ((pos.entryPrice + pos.exitPrice) * pos.qty) * 0.5;
    rtBpsApplied = avgNotional > 0 ? (Math.abs(pos.feesUsd) / avgNotional) * 10_000 : 0;
  } else {
    const avgNotional = ((pos.entryPrice + effectiveExitPrice) * pos.qty) * 0.5;
    feeSlippageUsd = -(avgNotional * (tieredRtBps / 10_000));
    rtBpsApplied = tieredRtBps;
  }

  const fundingUsd = pos.fundingUsd;
  const gross_price_R = grossPriceUsd / pos.riskUsd;
  const fee_slippage_R = feeSlippageUsd / pos.riskUsd;
  const funding_R = fundingUsd / pos.riskUsd;
  const net_true_R = gross_price_R + fee_slippage_R + funding_R;
  const netTrueUsd = grossPriceUsd + feeSlippageUsd + fundingUsd;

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

export function decomposeReplayPositions(
  positions: readonly PositionRecord[],
  presetId: CostPresetId,
  opts?: DecomposePositionOptions
): { trades: TradeFourWayR[]; summary: FourWayRSummary } {
  const trades = positions.map((p) => decomposePosition4WayR(p, presetId, opts));
  return { trades, summary: aggregateFourWayR(trades, presetId) };
}
