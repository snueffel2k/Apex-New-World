import type {
  ActiveUniverseDiagnostics,
  BreadthMode,
  BreadthSnapshot,
  BybitEnvironment,
  BybitInstrumentSpec,
  ChandelierMode,
  EntryOrderType,
  ExecutionMode,
  MacroEventEntry,
  MacroStandDownStatus,
  OhlcvBar,
  OrderRecord,
  PhantomTradeRecord,
  PositionRecord,
  PureSignalV7,
  RuntimeConfig,
  SignalDirection,
  SleeveId,
} from '../../shared/types.ts';
import { isLiveExecutionPermitted, resolveSleeveEntryOrderType } from '../config/runtimeConfig.ts';
import { APEX_V7_UNIVERSE, getInstrumentMinSpec, normalizeBybitSymbol } from '../../shared/universe.ts';
import { SqliteStoreV7 } from '../db/sqliteStoreV7.ts';
import {
  createMissedFillPhantomFromSignal,
  createPhantomFromSignal,
  PHANTOM_PRUNE_AGE_MS,
  stepPhantomTrade,
} from '../quant/attributionEngine.ts';
import {
  buildCausal4hBarsFrom1h,
  hasContiguousSpacing,
  isDeltaSpliceContiguous,
} from '../quant/barSynthesis.ts';
import { computeCausalBreadthSnapshot, passesBreadthGate } from '../quant/breadthEngine.ts';
import {
  buildActiveUniverseDiagnostics,
  loadPersistedPitUniverseSnapshot,
  refreshMonthlyLivePit40Universe,
  type LivePitRefreshResult,
  type PersistedPitUniverseSnapshot,
} from '../quant/livePitUniverse.ts';
import { evaluateMacroStandDown } from '../quant/macroStandDown.ts';
import { FOUR_HOUR_MS, ONE_HOUR_MS, scanPureSensorV7 } from '../quant/pureSensorV7.ts';
import { scanXsecLeaderV7 } from '../quant/xsecLeaderSensor.ts';
import { BybitApiError, type BybitTickerBbo, type BybitV5Client } from './bybitV5Client.ts';
import {
  assertNeverWidenSl,
  buildV7OrderLinkId,
  checkForeignBotCollision,
  computeDynamicRiskPct,
  computeOneShotSizing,
  computeZeroLiqLeverage,
  ensureIsolatedMarginFailClosed,
  evaluateAdverseFundingVeto,
  evaluateDynamicFundingSqueezeVeto,
  evaluateSafe04,
  formatFixedDecimal,
  roundToTick,
  SymbolOrderMutex,
} from './safetyKernel.ts';

/**
 * [P1-LF-01] Strictly scopes every v7 orderLinkId to (mode, bybitEnv) so SHADOW, DEMO, TESTNET,
 * and MAINNET orders can never collide on orderLinkId or deduplicate across modes/environments.
 */
export function buildScopedOrderLinkId(
  signalId: string,
  mode: ExecutionMode,
  envScope?: BybitEnvironment,
  retryAttempt = 0
): string {
  const scopePrefix =
    mode === 'SHADOW'
      ? 'sh'
      : envScope === 'DEMO'
        ? 'd'
        : envScope === 'TESTNET'
          ? 't'
          : 'm';
  const base = `${scopePrefix}_${signalId}`;
  return buildV7OrderLinkId(retryAttempt > 0 ? `${base}_r${retryAttempt}` : base);
}

export interface RankedCandidate {
  signal: PureSignalV7;
  breadthAlignedShare: number;
  absWt1: number;
  volume30dUsd: number;
}

export interface PortfolioSlotCheck {
  allowed: boolean;
  reason: string | null;
  openCount: number;
  sameDirCount: number;
}

export interface ChandelierAttachmentResult {
  ok: boolean;
  stopLoss: number;
  activePrice: number | null;
  trailingStop: number;
  skippedUnchanged?: boolean;
  retCode?: number;
  retMsg?: string;
  error?: string;
}

export interface ScanCycleOptions {
  nowMs?: number;
  symbols?: readonly string[];
  concurrency?: number;
  executeEntries?: boolean;
  bars1hBySymbol?: ReadonlyMap<string, readonly OhlcvBar[]>;
  bars4hBySymbol?: ReadonlyMap<string, readonly OhlcvBar[]>;
  fundingRateBySymbol?: ReadonlyMap<string, number>;
  instrumentOverrides?: ReadonlyMap<string, BybitInstrumentSpec>;
  macroEvents?: readonly MacroEventEntry[];
  /**
   * Signals with `entryTsMs` within `[nowMs - entryFreshnessMs, nowMs]` are eligible for execution.
   * Default: `20m` (strictly `< 60m` so prior-hour blocked signals can NEVER zombie-fire an hour late or post-GATE-01!).
   */
  entryFreshnessMs?: number;
  /**
   * Optional causal PIT turnover rank map (`symbol -> 1-based rank`).
   * - `ReadonlyMap`: filter `E1_PURE` against this map (never affects `S4B_XSEC` or `e1MaxPitRank === 0`).
   * - `null`: explicit fail-closed from replay resolver — scan 0 `E1_PURE` symbols and do NOT fetch live 1D klines.
   * - `undefined`: in live mode with `e1MaxPitRank > 0`, resolve causally from 30d closed 1D USDT turnover.
   */
  pitRankBySymbol?: ReadonlyMap<string, number> | null;
  postOnlyVerifyDelayMs?: number;
  klineRollRetryDelayMs?: number;
}

export interface OrderPlacementOutcome {
  signalId: string;
  sleeve?: SleeveId;
  symbol: string;
  action: SignalDirection;
  placed: boolean;
  reason: string;
  order?: OrderRecord;
  requiredMarginUsd?: number;
}

export interface ScanCycleResult {
  timestampMs: number;
  scannedSymbols: number;
  breadth: BreadthSnapshot;
  macroStandDown: MacroStandDownStatus;
  allSignals: PureSignalV7[];
  freshSignals: PureSignalV7[];
  rankedCandidates: RankedCandidate[];
  ordersPlaced: OrderRecord[];
  outcomes: OrderPlacementOutcome[];
  warnings: string[];
}

const MAX_KLINE_CACHE_1H = 2_400; // 100 days -> 99.98% EMA(480) convergence
const MAX_KLINE_CACHE_4H = 360;
const ONE_DAY_MS = 86_400_000;
const PIT_RANK_LOOKBACK_DAYS = 30;
const PIT_RANK_MIN_VALID_DAYS = 20;
export const MIN_PIT_RANK_QUORUM = 36;
const PIT_RANK_ALERT_COOLDOWN_MS = 30 * 60_000;
const PIT_RANK_KV_PREFIX = 'e1_pit_rank_snapshot_v1:';

interface PitRankSnapshotKv {
  asOfDayOpenMs: number;
  computedAtMs: number;
  validCount: number;
  ranks: Record<string, number>;
}

function computeMedianPositive(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >>> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function decimalsForStep(step: number): number {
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

export function resolveTickSize(spec: BybitInstrumentSpec, referencePrice: number): number {
  if (spec.tickSize !== undefined && Number.isFinite(spec.tickSize) && spec.tickSize > 0) {
    return spec.tickSize;
  }
  if (referencePrice >= 1000) return 0.1;
  if (referencePrice >= 100) return 0.01;
  if (referencePrice >= 10) return 0.001;
  if (referencePrice >= 1) return 0.0001;
  if (referencePrice >= 0.01) return 0.00001;
  return 0.000001;
}

export function roundLimitToMakerSide(
  price: number,
  side: SignalDirection,
  tickSize: number
): number {
  if (!Number.isFinite(tickSize) || tickSize <= 0) return price;
  const decimals = decimalsForStep(tickSize);
  const ticks = side === 'LONG' ? Math.floor(price / tickSize + 1e-9) : Math.ceil(price / tickSize - 1e-9);
  return Number((ticks * tickSize).toFixed(decimals));
}

export type BboClampResult =
  | {
      ok: true;
      limitPrice: number;
      clampedToBbo: boolean;
    }
  | {
      ok: false;
      reason: string;
    };

/**
 * Clamps a PostOnly limit price to the passive Maker side of live BBO WITHOUT ever chasing:
 * - SHORT: `max(signalLimitPrice, ask1Price + extraMakerTicks * tickSize)`
 * - LONG:  `min(signalLimitPrice, bid1Price - extraMakerTicks * tickSize)`
 * Rejects if price drifted too far toward SL (`> 50%` of original SL distance consumed, or below effective SL floor).
 */
export function clampPostOnlyLimitToBbo(params: {
  signalLimitPrice: number;
  slPrice: number;
  side: SignalDirection;
  tickSize: number;
  bid1Price: number;
  ask1Price: number;
  extraMakerTicks?: number;
  maxDriftTowardSlFraction?: number;
  minRemainingSlDistPct?: number;
}): BboClampResult {
  const { signalLimitPrice, slPrice, side, tickSize, bid1Price, ask1Price } = params;
  const extraTicks = Math.max(0, Math.floor(params.extraMakerTicks ?? 0));
  const maxDriftFrac = params.maxDriftTowardSlFraction ?? 0.5;
  const minSlPct = params.minRemainingSlDistPct ?? 1.0;

  if (
    !Number.isFinite(bid1Price) ||
    bid1Price <= 0 ||
    !Number.isFinite(ask1Price) ||
    ask1Price <= 0
  ) {
    return { ok: true, limitPrice: signalLimitPrice, clampedToBbo: false };
  }

  const origSlDist = Math.abs(signalLimitPrice - slPrice);
  const origSlPct = signalLimitPrice > 0 ? (origSlDist / signalLimitPrice) * 100 : minSlPct;
  // Prevent false rejection of 1.0%-floored Swing16 signals when bid1/ask1 is 1-5 ticks inside spread
  const effectiveMinSlPct = Math.max(0.5, Math.min(minSlPct, origSlPct * 0.85));

  let target = signalLimitPrice;
  let clampedToBbo = false;

  if (side === 'SHORT') {
    const makerFloor = roundLimitToMakerSide(ask1Price + extraTicks * tickSize, 'SHORT', tickSize);
    if (makerFloor > signalLimitPrice + 1e-12) {
      target = makerFloor;
      clampedToBbo = true;
    }
    if (target >= slPrice - 3 * tickSize) {
      return {
        ok: false,
        reason: `ENTRY_DRIFT_TOWARD_SL: SHORT BBO ${target} breached/too close to SL ${slPrice}`,
      };
    }
  } else {
    const makerCeiling = roundLimitToMakerSide(
      Math.max(tickSize, bid1Price - extraTicks * tickSize),
      'LONG',
      tickSize
    );
    if (makerCeiling < signalLimitPrice - 1e-12) {
      target = makerCeiling;
      clampedToBbo = true;
    }
    if (target <= slPrice + 3 * tickSize) {
      return {
        ok: false,
        reason: `ENTRY_DRIFT_TOWARD_SL: LONG BBO ${target} breached/too close to SL ${slPrice}`,
      };
    }
  }

  if (clampedToBbo && origSlDist > 0) {
    const remainingSlDist = Math.abs(target - slPrice);
    const consumedFrac = 1 - remainingSlDist / origSlDist;
    const remainingSlPct = (remainingSlDist / target) * 100;
    if (consumedFrac > maxDriftFrac || remainingSlPct < effectiveMinSlPct) {
      return {
        ok: false,
        reason: `ENTRY_DRIFT_TOWARD_SL: price drifted ${(consumedFrac * 100).toFixed(1)}% toward SL (remaining SL ${remainingSlPct.toFixed(2)}%)`,
      };
    }
  }

  return { ok: true, limitPrice: target, clampedToBbo };
}

/**
 * Computes a bounded marketable IOC Limit price:
 * - Captures immediate market fills without PostOnly queue adverse selection
 * - Rejects if live BBO already moved `> maxEntrySlippageBps` favorably (anti-chase slippage cap)
 * - Rejects if live BBO moved `> 50%` adversely toward SL (Drift Guard)
 */
export function computeBoundedIocLimitPrice(params: {
  signalEntryPrice: number;
  slPrice: number;
  side: SignalDirection;
  tickSize: number;
  bid1Price?: number;
  ask1Price?: number;
  maxEntrySlippageBps?: number;
}): { ok: true; limitPrice: number } | { ok: false; reason: string } {
  const { signalEntryPrice, slPrice, side, tickSize } = params;
  const maxSlipBps = Math.max(1, params.maxEntrySlippageBps ?? 15);
  const maxSlipFrac = maxSlipBps / 10_000;
  const origSlDist = Math.abs(signalEntryPrice - slPrice);
  const origSlPct = signalEntryPrice > 0 ? (origSlDist / signalEntryPrice) * 100 : 1.0;
  const effectiveMinSlPct = Math.max(0.5, Math.min(1.0, origSlPct * 0.85));

  const hasBbo =
    typeof params.bid1Price === 'number' &&
    params.bid1Price > 0 &&
    typeof params.ask1Price === 'number' &&
    params.ask1Price > 0;

  if (side === 'LONG') {
    const maxAllowedPrice = roundToTick(signalEntryPrice * (1 + maxSlipFrac), tickSize);
    if (!hasBbo) {
      return { ok: true, limitPrice: Math.max(tickSize, maxAllowedPrice) };
    }
    const ask1 = params.ask1Price!;
    if (ask1 > maxAllowedPrice + 1e-12) {
      return {
        ok: false,
        reason: `IOC_SLIPPAGE_CAP_EXCEEDED: LONG ask1 ${ask1} exceeds ${maxSlipBps}bps cap ${maxAllowedPrice}`,
      };
    }
    if (ask1 <= slPrice + 3 * tickSize) {
      return {
        ok: false,
        reason: `ENTRY_DRIFT_TOWARD_SL: LONG ask1 ${ask1} breached/too close to SL ${slPrice}`,
      };
    }
    if (ask1 < signalEntryPrice && origSlDist > 0) {
      const remDist = ask1 - slPrice;
      const consumed = 1 - remDist / origSlDist;
      const remPct = (remDist / ask1) * 100;
      if (consumed > 0.5 || remPct < effectiveMinSlPct) {
        return {
          ok: false,
          reason: `ENTRY_DRIFT_TOWARD_SL: LONG price drifted ${(consumed * 100).toFixed(1)}% toward SL`,
        };
      }
    }
    const iocCeiling = roundToTick(Math.min(maxAllowedPrice, ask1 * (1 + maxSlipFrac * 0.5) + tickSize), tickSize);
    return { ok: true, limitPrice: Math.max(ask1, iocCeiling) };
  } else {
    const minAllowedPrice = roundToTick(Math.max(tickSize, signalEntryPrice * (1 - maxSlipFrac)), tickSize);
    if (!hasBbo) {
      return { ok: true, limitPrice: minAllowedPrice };
    }
    const bid1 = params.bid1Price!;
    if (bid1 < minAllowedPrice - 1e-12) {
      return {
        ok: false,
        reason: `IOC_SLIPPAGE_CAP_EXCEEDED: SHORT bid1 ${bid1} below ${maxSlipBps}bps cap ${minAllowedPrice}`,
      };
    }
    if (bid1 >= slPrice - 3 * tickSize) {
      return {
        ok: false,
        reason: `ENTRY_DRIFT_TOWARD_SL: SHORT bid1 ${bid1} breached/too close to SL ${slPrice}`,
      };
    }
    if (bid1 > signalEntryPrice && origSlDist > 0) {
      const remDist = slPrice - bid1;
      const consumed = 1 - remDist / origSlDist;
      const remPct = (remDist / bid1) * 100;
      if (consumed > 0.5 || remPct < effectiveMinSlPct) {
        return {
          ok: false,
          reason: `ENTRY_DRIFT_TOWARD_SL: SHORT price drifted ${(consumed * 100).toFixed(1)}% toward SL`,
        };
      }
    }
    const iocFloor = roundToTick(Math.max(minAllowedPrice, bid1 * (1 - maxSlipFrac * 0.5) - tickSize), tickSize);
    return { ok: true, limitPrice: Math.min(bid1, Math.max(tickSize, iocFloor)) };
  }
}

export function filterClosedBars(
  bars: readonly OhlcvBar[],
  intervalMs: number,
  nowMs: number
): OhlcvBar[] {
  return bars.filter((b) => b.open_time + intervalMs <= nowMs);
}

function mergeAndDeduplicateBars(
  existing: readonly OhlcvBar[],
  incoming: readonly OhlcvBar[],
  maxBars: number
): OhlcvBar[] {
  const byTs = new Map<number, OhlcvBar>();
  for (const b of existing) byTs.set(b.open_time, b);
  for (const b of incoming) byTs.set(b.open_time, b);
  const merged = Array.from(byTs.values()).sort((a, b) => a.open_time - b.open_time);
  return merged.length > maxBars ? merged.slice(merged.length - maxBars) : merged;
}

/**
 * Deterministic Dual-Sleeve Ranker (`v8.0-LEAN`):
 * - [M-14] `S4B_XSEC` is prioritized ahead of `E1_PURE` by default (`s4bFirst = true`) at `00:00 UTC`
 *   (scarcity priority: S4B fires once/24h vs E1 24x/24h).
 * - Within `S4B_XSEC` (`M-11`): (1) directional score (`-score` for SHORT, `+score` for LONG) desc ->
 *   (2) 30d dollar volume desc -> (3) symbol asc (never uses `Math.abs` on wrong-sign scores!).
 * - Within `E1_PURE`: (1) breadthAlignedShare desc -> (2) |wt1| depth desc -> (3) 30d dollar volume desc -> (4) symbol asc.
 */
export function rankCandidates(
  candidates: readonly PureSignalV7[],
  breadth: BreadthSnapshot,
  breadthMode: BreadthMode = breadth.mode,
  options?: { s4bFirst?: boolean }
): RankedCandidate[] {
  const s4bFirst = options?.s4bFirst ?? true;
  const mapped: RankedCandidate[] = candidates.map((signal) => ({
    signal,
    breadthAlignedShare: passesBreadthGate(breadth, signal.action, breadthMode).alignedShare,
    absWt1:
      signal.sleeve === 'S4B_XSEC'
        ? Math.abs(signal.xsecScore ?? signal.wt1)
        : Math.abs(signal.wt1),
    volume30dUsd: signal.volume30dUsd,
  }));

  const sleevePriority = (sig: PureSignalV7): number =>
    s4bFirst ? (sig.sleeve === 'S4B_XSEC' ? 0 : 1) : sig.sleeve === 'S4B_XSEC' ? 1 : 0;

  const directionalS4bScore = (sig: PureSignalV7): number => {
    const raw = sig.xsecScore ?? sig.wt1;
    return sig.action === 'SHORT' ? -raw : raw;
  };

  mapped.sort((a, b) => {
    const prioA = sleevePriority(a.signal);
    const prioB = sleevePriority(b.signal);
    if (prioA !== prioB) {
      return prioA - prioB;
    }
    if ((a.signal.sleeve ?? 'E1_PURE') !== 'S4B_XSEC') {
      if (b.breadthAlignedShare !== a.breadthAlignedShare) {
        return b.breadthAlignedShare - a.breadthAlignedShare;
      }
      if (b.absWt1 !== a.absWt1) {
        return b.absWt1 - a.absWt1;
      }
      if (b.volume30dUsd !== a.volume30dUsd) {
        return b.volume30dUsd - a.volume30dUsd;
      }
      return a.signal.symbol.localeCompare(b.signal.symbol);
    }
    const dirScoreA = directionalS4bScore(a.signal);
    const dirScoreB = directionalS4bScore(b.signal);
    if (dirScoreB !== dirScoreA) {
      return dirScoreB - dirScoreA;
    }
    if (b.volume30dUsd !== a.volume30dUsd) {
      return b.volume30dUsd - a.volume30dUsd;
    }
    return a.signal.symbol.localeCompare(b.signal.symbol);
  });

  return mapped;
}

/**
 * 3-Slot Portfolio Guard:
 * Max `maxOpenSlots` (3) open positions + pending entry limits,
 * max `maxSameDir` (2) in the same direction (LONG/SHORT),
 * max 1 per symbol.
 */
export function checkPortfolioSlots(
  openPositions: readonly Pick<PositionRecord, 'symbol' | 'side'>[],
  pendingOrders: readonly Pick<OrderRecord, 'symbol' | 'side'>[],
  symbol: string,
  side: SignalDirection,
  maxOpenSlots = 3,
  maxSameDir = 2
): PortfolioSlotCheck {
  const normSymbol = normalizeBybitSymbol(symbol);
  const openCount = openPositions.length + pendingOrders.length;
  const sameDirCount =
    openPositions.filter((p) => p.side === side).length +
    pendingOrders.filter((o) => o.side === side).length;

  const hasSymbol =
    openPositions.some((p) => normalizeBybitSymbol(p.symbol) === normSymbol) ||
    pendingOrders.some((o) => normalizeBybitSymbol(o.symbol) === normSymbol);

  if (hasSymbol) {
    return {
      allowed: false,
      reason: `PORTFOLIO_GUARD: ${normSymbol} already has an open position or pending limit order`,
      openCount,
      sameDirCount,
    };
  }
  if (openCount >= maxOpenSlots) {
    return {
      allowed: false,
      reason: `PORTFOLIO_GUARD: max open slots reached (${openCount}/${maxOpenSlots})`,
      openCount,
      sameDirCount,
    };
  }
  if (sameDirCount >= maxSameDir) {
    return {
      allowed: false,
      reason: `PORTFOLIO_GUARD: max same-direction ${side} slots reached (${sameDirCount}/${maxSameDir})`,
      openCount,
      sameDirCount,
    };
  }

  return { allowed: true, reason: null, openCount, sameDirCount };
}

/**
 * Dual-Sleeve Portfolio Slot Guard (Apex v7.1):
 * Enforces BOTH global caps (`maxOpenSlots`/`maxSameDir`, or E1 solo caps when `s4bEnabled=false`)
 * AND per-sleeve caps (`e1MaxSlots`/`e1MaxSameDir`, `s4bMaxSlots`/`s4bMaxSameDir`) plus 1-per-symbol uniqueness.
 */
export function checkDualSleevePortfolioSlots(params: {
  openPositions: readonly Pick<PositionRecord, 'symbol' | 'side' | 'sleeve'>[];
  pendingOrders: readonly Pick<OrderRecord, 'symbol' | 'side' | 'sleeve'>[];
  symbol: string;
  side: SignalDirection;
  sleeve: SleeveId;
  config: Pick<
    RuntimeConfig,
    | 's4bEnabled'
    | 'maxOpenSlots'
    | 'maxSameDir'
    | 'e1MaxSlots'
    | 'e1MaxSameDir'
    | 's4bMaxSlots'
    | 's4bMaxSameDir'
  >;
}): PortfolioSlotCheck {
  const { openPositions, pendingOrders, symbol, side, sleeve, config } = params;
  const effectiveGlobalMaxSlots = config.s4bEnabled
    ? config.maxOpenSlots
    : Math.min(config.maxOpenSlots, config.e1MaxSlots);
  const effectiveGlobalMaxSameDir = config.s4bEnabled
    ? config.maxSameDir
    : Math.min(config.maxSameDir, config.e1MaxSameDir);

  const globalCheck = checkPortfolioSlots(
    openPositions,
    pendingOrders,
    symbol,
    side,
    effectiveGlobalMaxSlots,
    effectiveGlobalMaxSameDir
  );
  if (!globalCheck.allowed) {
    return globalCheck;
  }

  const sleeveMaxSlots =
    sleeve === 'S4B_XSEC'
      ? config.s4bEnabled
        ? config.s4bMaxSlots
        : 0
      : config.e1MaxSlots;
  const sleeveMaxSameDir =
    sleeve === 'S4B_XSEC' ? config.s4bMaxSameDir : config.e1MaxSameDir;

  const sleeveOpenCount =
    openPositions.filter((p) => (p.sleeve ?? 'E1_PURE') === sleeve).length +
    pendingOrders.filter((o) => (o.sleeve ?? 'E1_PURE') === sleeve).length;
  const sleeveSameDirCount =
    openPositions.filter((p) => (p.sleeve ?? 'E1_PURE') === sleeve && p.side === side).length +
    pendingOrders.filter((o) => (o.sleeve ?? 'E1_PURE') === sleeve && o.side === side).length;

  if (sleeveOpenCount >= sleeveMaxSlots) {
    return {
      allowed: false,
      reason: `PORTFOLIO_GUARD: ${sleeve} max sleeve slots reached (${sleeveOpenCount}/${sleeveMaxSlots})`,
      openCount: globalCheck.openCount,
      sameDirCount: globalCheck.sameDirCount,
    };
  }
  if (sleeveSameDirCount >= sleeveMaxSameDir) {
    return {
      allowed: false,
      reason: `PORTFOLIO_GUARD: ${sleeve} max same-direction ${side} slots reached (${sleeveSameDirCount}/${sleeveMaxSameDir})`,
      openCount: globalCheck.openCount,
      sameDirCount: globalCheck.sameDirCount,
    };
  }

  return globalCheck;
}

/**
 * Bybit Server-Side Hardware Chandelier (1.4R):
 * Supports two server-side execution modes via `/v5/position/trading-stop` (`tpslMode: 'Full'`):
 * - `'BAR_1H_MARK'` (Recommended 1:1 Backtest Parity):
 *     Keeps a permanent server-side `MarkPrice` `stopLoss` on Bybit (`1.0R` initially) and ratchets
 *     `stopLoss` server-side on closed 1h bars (`closed1hExtremePrice ∓ 1.4R` once `±0.4R` reached),
 *     eliminating `LastPrice` tick-wick stop-outs and `10001`/`110059` trailingStop conflicts.
 * - `'BYBIT_LASTPRICE_TICK'`:
 *     Uses Bybit's native tick-by-tick `trailingStop` + `activePrice` (validated against `lastPrice` AND `markPrice`).
 */
export async function attachHardwareChandelier(params: {
  client: Pick<BybitV5Client, 'setTradingStop'>;
  symbol: string;
  side: SignalDirection;
  entryPrice: number;
  slPrice: number;
  markPrice?: number;
  lastPrice?: number;
  tickSize: number;
  trailR?: number;
  activationR?: number;
  trailingStopDistOverride?: number;
  activationPriceOverride?: number;
  chandelierMode?: ChandelierMode;
  closed1hExtremePrice?: number | null;
  currentSl?: number | null;
  currentTrailingStop?: number | null;
  forceDisarmTrailingStop?: boolean;
  positionIdx?: number;
}): Promise<ChandelierAttachmentResult> {
  const mode: ChandelierMode = params.chandelierMode ?? 'BAR_1H_MARK';
  const trailR = params.trailR ?? 1.4;
  const activationR = params.activationR ?? 0.4;
  const slAbsDist = Math.abs(params.entryPrice - params.slPrice);
  const markPrice = params.markPrice ?? params.entryPrice;
  const lastPrice = params.lastPrice ?? markPrice;

  // [P2-LF-07] Mirror-Guard: if slPrice is already at/beyond entryPrice (breakeven or profit-trailed),
  // NEVER mirror it back to the loss side via `entryPrice ∓ |entryPrice - slPrice|`!
  const slAlreadyInProfitOrBe =
    params.side === 'LONG'
      ? params.slPrice >= params.entryPrice
      : params.slPrice <= params.entryPrice;
  const rawSl = slAlreadyInProfitOrBe
    ? params.slPrice
    : params.side === 'LONG'
      ? params.entryPrice - slAbsDist
      : params.entryPrice + slAbsDist;
  const candidateActivePrice = roundToTick(
    params.activationPriceOverride ??
      (params.side === 'LONG'
        ? params.entryPrice + activationR * slAbsDist
        : params.entryPrice - activationR * slAbsDist),
    params.tickSize
  );
  const trailingDist = roundToTick(
    params.trailingStopDistOverride ?? trailR * slAbsDist,
    params.tickSize
  );

  let desiredSl = rawSl;
  if (mode === 'BAR_1H_MARK' && typeof params.closed1hExtremePrice === 'number' && params.closed1hExtremePrice > 0) {
    if (params.side === 'LONG' && params.closed1hExtremePrice >= candidateActivePrice - 1e-12) {
      desiredSl = Math.max(desiredSl, params.closed1hExtremePrice - trailingDist);
    } else if (params.side === 'SHORT' && params.closed1hExtremePrice <= candidateActivePrice + 1e-12) {
      desiredSl = Math.min(desiredSl, params.closed1hExtremePrice + trailingDist);
    }
  }

  let stopLoss = roundToTick(desiredSl, params.tickSize);
  try {
    // Preserve tighter existing SL on exchange (never widen!)
    const targetSl =
      params.currentSl !== null &&
      params.currentSl !== undefined &&
      params.currentSl > 0 &&
      (params.side === 'LONG' ? params.currentSl > desiredSl : params.currentSl < desiredSl)
        ? params.currentSl
        : desiredSl;

    const roundedTargetSl = roundToTick(targetSl, params.tickSize);
    const shouldDisarmTrail =
      (params.currentTrailingStop ?? 0) > 0 || params.forceDisarmTrailingStop === true;

    // [P2-LF-05] In BAR_1H_MARK mode, check unchanged exchange SL BEFORE assertNeverWidenSl so a markPrice
    // approaching an already-placed stop does not trigger spurious self-heal errors when no API write is needed.
    if (mode === 'BAR_1H_MARK') {
      const existingSl = params.currentSl ?? 0;
      if (
        existingSl > 0 &&
        !shouldDisarmTrail &&
        Math.abs(existingSl - roundedTargetSl) < params.tickSize * 0.5
      ) {
        return {
          ok: true,
          stopLoss: existingSl,
          activePrice: candidateActivePrice,
          trailingStop: 0,
          skippedUnchanged: true,
          retCode: 0,
          retMsg: 'UNCHANGED',
        };
      }
    }

    stopLoss = assertNeverWidenSl({
      side: params.side,
      currentSl: params.currentSl ?? null,
      newSl: targetSl,
      markPrice,
      tickSize: params.tickSize,
    });

    if (mode === 'BAR_1H_MARK') {
      const res = await params.client.setTradingStop({
        symbol: params.symbol,
        tpslMode: 'Full',
        stopLoss: formatFixedDecimal(stopLoss, params.tickSize),
        ...(shouldDisarmTrail ? { trailingStop: '0' } : {}),
        slTriggerBy: 'MarkPrice',
        positionIdx: params.positionIdx ?? 0,
      });
      return {
        ok: res.retCode === 0 || res.retCode === 34040,
        stopLoss,
        activePrice: candidateActivePrice,
        trailingStop: 0,
        retCode: res.retCode,
        retMsg: res.retMsg,
      };
    }

    // Native BYBIT_LASTPRICE_TICK mode: Bybit validates activePrice against LastPrice (NOT MarkPrice)!
    const refTriggerPrice =
      params.side === 'LONG' ? Math.max(markPrice, lastPrice) : Math.min(markPrice, lastPrice);
    const activePricePassed =
      params.side === 'LONG'
        ? refTriggerPrice >= candidateActivePrice - 1e-12
        : refTriggerPrice <= candidateActivePrice + 1e-12;
    const effectiveActivePrice: number | null = activePricePassed ? null : candidateActivePrice;

    const res = await params.client.setTradingStop({
      symbol: params.symbol,
      tpslMode: 'Full',
      stopLoss: formatFixedDecimal(stopLoss, params.tickSize),
      ...(effectiveActivePrice !== null
        ? { activePrice: formatFixedDecimal(effectiveActivePrice, params.tickSize) }
        : {}),
      trailingStop: formatFixedDecimal(trailingDist, params.tickSize),
      slTriggerBy: 'MarkPrice',
      positionIdx: params.positionIdx ?? 0,
    });
    return {
      ok: res.retCode === 0 || res.retCode === 34040,
      stopLoss,
      activePrice: effectiveActivePrice,
      trailingStop: trailingDist,
      retCode: res.retCode,
      retMsg: res.retMsg,
    };
  } catch (err) {
    return {
      ok: false,
      stopLoss,
      activePrice: mode === 'BAR_1H_MARK' ? candidateActivePrice : null,
      trailingStop: mode === 'BAR_1H_MARK' ? 0 : trailingDist,
      ...(err instanceof BybitApiError ? { retCode: err.retCode, retMsg: err.retMsg } : {}),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

export class ExecutionEngineV7 {
  private readonly store: SqliteStoreV7;
  private readonly client: BybitV5Client;
  private readonly getConfig: () => RuntimeConfig;
  private readonly symbolMutex: SymbolOrderMutex;
  private readonly instrumentCache = new Map<string, BybitInstrumentSpec>();
  private readonly klineCache1h = new Map<string, OhlcvBar[]>();
  private readonly klineCache4h = new Map<string, OhlcvBar[]>();
  private readonly onAlert?: (params: {
    title: string;
    message: string;
    priority?: 'min' | 'low' | 'default' | 'high' | 'urgent';
    tags?: string[];
  }) => void;
  private scanInFlightPromise: Promise<ScanCycleResult> | null = null;
  private scanInFlightMeta: { executeEntries: boolean; hourBucket: number } | null = null;
  private shuttingDown = false;
  private onExchangeWrite?: () => void;

  private readonly persistedSignalIds = new Set<string>();
  private readonly pitRankAlertLastSentByEnv = new Map<string, number>();
  private readonly pitDailyTurnoverPrewarm = new Map<string, Map<number, number>>();
  private pitDailyPrewarmTargetDayOpenMs: number | null = null;
  private cachedPitUniverse: PersistedPitUniverseSnapshot | null = null;
  private cachedPitUniverseEnv: BybitEnvironment | null = null;
  private lastPhantomPruneAtMs = 0;
  private lastHistoricalPruneAtMs = 0;

  constructor(deps: {
    store: SqliteStoreV7;
    client: BybitV5Client;
    getConfig: () => RuntimeConfig;
    symbolMutex?: SymbolOrderMutex;
    onAlert?: (params: {
      title: string;
      message: string;
      priority?: 'min' | 'low' | 'default' | 'high' | 'urgent';
      tags?: string[];
    }) => void;
    onExchangeWrite?: () => void;
  }) {
    this.store = deps.store;
    this.client = deps.client;
    this.getConfig = deps.getConfig;
    this.symbolMutex = deps.symbolMutex ?? new SymbolOrderMutex();
    this.onAlert = deps.onAlert;
    this.onExchangeWrite = deps.onExchangeWrite;
  }

  public setOnExchangeWrite(cb: (() => void) | undefined): void {
    this.onExchangeWrite = cb;
  }

  private getLoadedPitUniverseSnapshot(bybitEnv: BybitEnvironment): PersistedPitUniverseSnapshot | null {
    if (this.cachedPitUniverse && this.cachedPitUniverseEnv === bybitEnv) {
      return this.cachedPitUniverse;
    }
    const loaded = loadPersistedPitUniverseSnapshot(this.store, bybitEnv);
    this.cachedPitUniverse = loaded;
    this.cachedPitUniverseEnv = bybitEnv;
    return loaded;
  }

  /**
   * [M-18] Resolves the currently active Top-40 universe symbols:
   * - When `pitUniverseRotationEnabled` is true (v8.0-LEAN default) and a valid persisted monthly
   *   PIT-40 snapshot (`>= 36` symbols) exists for `config.bybitEnvironment`, returns those symbols.
   * - Otherwise fails safe to the baseline `APEX_V7_UNIVERSE`.
   */
  public getActiveUniverseSymbols(config = this.getConfig()): string[] {
    if (config.pitUniverseRotationEnabled !== false) {
      const snap = this.getLoadedPitUniverseSnapshot(config.bybitEnvironment);
      if (snap && snap.symbols.length >= MIN_PIT_RANK_QUORUM) {
        return [...snap.symbols];
      }
    }
    return [...APEX_V7_UNIVERSE];
  }

  public getActiveUniverseDiagnostics(config = this.getConfig()): ActiveUniverseDiagnostics {
    const pitEnabled = config.pitUniverseRotationEnabled !== false;
    const snap = pitEnabled ? this.getLoadedPitUniverseSnapshot(config.bybitEnvironment) : null;
    return buildActiveUniverseDiagnostics(pitEnabled, snap);
  }

  /**
   * [M-18] Triggers a causal monthly PIT-40 universe refresh against Bybit V5 public endpoints.
   * Idempotent within a UTC calendar month unless `force: true`. Fail-closed on quorum `< 36/40`.
   */
  public async refreshMonthlyPitUniverse(
    nowMs = Date.now(),
    options?: { force?: boolean; concurrency?: number }
  ): Promise<LivePitRefreshResult> {
    const config = this.getConfig();
    if (config.pitUniverseRotationEnabled === false) {
      return {
        refreshed: false,
        snapshot: null,
        fallbackReason: 'PIT_UNIVERSE_ROTATION_DISABLED',
      };
    }

    const res = await refreshMonthlyLivePit40Universe({
      client: this.client,
      store: this.store,
      bybitEnvironment: config.bybitEnvironment,
      nowMs,
      force: options?.force,
      concurrency: options?.concurrency ?? 6,
    });

    if (res.snapshot) {
      this.cachedPitUniverse = res.snapshot;
      this.cachedPitUniverseEnv = config.bybitEnvironment;
    }

    if (res.refreshed && res.snapshot) {
      // Invalidate E1 30d turnover prewarm so newly added symbols are ranked cleanly
      this.pitDailyTurnoverPrewarm.clear();
      this.pitDailyPrewarmTargetDayOpenMs = null;

      if (res.snapshot.added.length > 0 || res.snapshot.removed.length > 0) {
        this.onAlert?.({
          title: `Apex v8.0 PIT-40 Rotation (${res.snapshot.monthKey} · ${config.bybitEnvironment})`,
          message: `Monthly PIT-40 updated (${res.snapshot.symbols.length} coins). +Added (${res.snapshot.added.length}): ${res.snapshot.added.join(', ') || 'none'} | -Removed (${res.snapshot.removed.length}): ${res.snapshot.removed.join(', ') || 'none'}`,
          priority: 'default',
          tags: ['arrows_counterclockwise'],
        });
      }
    }

    return res;
  }

  private notifyPitRankFailClosed(env: BybitEnvironment, nowMs: number, message: string): void {
    const lastMs = this.pitRankAlertLastSentByEnv.get(env) ?? -Infinity;
    if (nowMs - lastMs < PIT_RANK_ALERT_COOLDOWN_MS) return;
    this.pitRankAlertLastSentByEnv.set(env, nowMs);
    this.onAlert?.({
      title: `Apex v7 E1 PIT-Rank Fail-Closed (${env})`,
      message,
      priority: 'high',
      tags: ['warning'],
    });
  }

  /**
   * Off-peak (e.g. 23:55 UTC) pre-warm caching the 29 closed 1D USDT turnovers for the
   * upcoming UTC day (`todayUtcOpenMs + 1d`), keeping strict 30d Zero-Drift parity across the active PIT-40 universe.
   */
  public async prewarmPitRankDailyTurnovers(
    nowMs = Date.now(),
    concurrency = 8
  ): Promise<{ warmedSymbols: number; targetDayOpenMs: number }> {
    const currentDayOpenMs = Math.floor(nowMs / ONE_DAY_MS) * ONE_DAY_MS;
    const targetDayOpenMs = currentDayOpenMs + ONE_DAY_MS;
    const windowStartOpenMs = targetDayOpenMs - PIT_RANK_LOOKBACK_DAYS * ONE_DAY_MS;
    const fullUniverse = this.getActiveUniverseSymbols().map(normalizeBybitSymbol);
    const nextCache = new Map<string, Map<number, number>>();

    await mapWithConcurrency(fullUniverse, Math.max(1, concurrency), async (symbol) => {
      try {
        const raw = await this.client.getKlines(symbol, 'D', 35);
        const dayMap = new Map<number, number>();
        for (const b of raw) {
          if (
            Number.isFinite(b.open_time) &&
            b.open_time >= windowStartOpenMs &&
            b.open_time + ONE_DAY_MS <= currentDayOpenMs &&
            typeof b.turnover === 'number' &&
            Number.isFinite(b.turnover) &&
            b.turnover > 0
          ) {
            dayMap.set(b.open_time, b.turnover);
          }
        }
        if (dayMap.size > 0) {
          nextCache.set(symbol, dayMap);
        }
      } catch {
        // Leave missing; 00:00 UTC falls back cleanly to synchronous 1D fetch
      }
    });

    if (nextCache.size >= MIN_PIT_RANK_QUORUM) {
      this.pitDailyTurnoverPrewarm.clear();
      for (const [sym, map] of nextCache) {
        this.pitDailyTurnoverPrewarm.set(sym, map);
      }
      this.pitDailyPrewarmTargetDayOpenMs = targetDayOpenMs;
    }

    return { warmedSymbols: nextCache.size, targetDayOpenMs };
  }

  private tryResolvePitRanksFromPrewarm(
    todayUtcOpenMs: number,
    expectedLastClosed1dOpenMs: number,
    windowStartOpenMs: number,
    nowMs: number,
    kvKey: string,
    fullUniverse: readonly string[]
  ): { ranks: Map<string, number>; validCount: number } | null {
    if (this.pitDailyPrewarmTargetDayOpenMs !== todayUtcOpenMs) {
      return null;
    }
    const scored: Array<{ symbol: string; medianDailyTurnoverUsd: number }> = [];

    for (const symbol of fullUniverse) {
      const priorDays = this.pitDailyTurnoverPrewarm.get(symbol);
      const bars1h = this.klineCache1h.get(symbol);
      if (!priorDays || !bars1h || bars1h.length < 24) continue;

      // Sum strictly all 24 contiguous closed 1h bars belonging to expectedLastClosed1dOpenMs
      const seenHours = new Set<number>();
      let dayTurnoverSum = 0;
      let day1hValid = true;
      for (let i = bars1h.length - 1; i >= 0; i--) {
        const b = bars1h[i];
        if (b.open_time < expectedLastClosed1dOpenMs) break;
        if (b.open_time >= todayUtcOpenMs) continue;
        if (typeof b.turnover !== 'number' || !Number.isFinite(b.turnover) || b.turnover < 0) {
          day1hValid = false;
          break;
        }
        seenHours.add(b.open_time);
        dayTurnoverSum += b.turnover;
      }
      if (!day1hValid || seenHours.size !== 24 || !(dayTurnoverSum > 0)) continue;

      const validTurnovers: number[] = [dayTurnoverSum];
      for (const [dayTs, t] of priorDays) {
        if (
          dayTs >= windowStartOpenMs &&
          dayTs < expectedLastClosed1dOpenMs &&
          Number.isFinite(t) &&
          t > 0
        ) {
          validTurnovers.push(t);
        }
      }
      if (validTurnovers.length < PIT_RANK_MIN_VALID_DAYS) continue;
      const medianDailyTurnoverUsd = computeMedianPositive(validTurnovers);
      if (medianDailyTurnoverUsd === null || medianDailyTurnoverUsd <= 0) continue;
      scored.push({ symbol, medianDailyTurnoverUsd });
    }

    if (scored.length < MIN_PIT_RANK_QUORUM) {
      return null;
    }

    scored.sort((a, b) => {
      if (b.medianDailyTurnoverUsd !== a.medianDailyTurnoverUsd) {
        return b.medianDailyTurnoverUsd - a.medianDailyTurnoverUsd;
      }
      return a.symbol.localeCompare(b.symbol);
    });

    const rankMap = new Map<string, number>();
    const rankRecord: Record<string, number> = {};
    for (let i = 0; i < scored.length; i++) {
      const rank = i + 1;
      rankMap.set(scored[i].symbol, rank);
      rankRecord[scored[i].symbol] = rank;
    }

    const snapshot: PitRankSnapshotKv = {
      asOfDayOpenMs: todayUtcOpenMs,
      computedAtMs: nowMs,
      validCount: scored.length,
      ranks: rankRecord,
    };
    this.store.setKv(kvKey, snapshot, nowMs);
    return { ranks: rankMap, validCount: scored.length };
  }

  /**
   * Resolves the causal 30d median daily USDT-turnover ranking over the active 40-coin
   * universe, scoped per `bybitEnvironment` in SQLite `kv` (`INV_09`).
   * Returns `null` on quorum failure (`validCount < 36`) or API outage (caller must fail closed).
   */
  public async resolveLivePitRankMap(params: {
    nowMs: number;
    bybitEnvironment: BybitEnvironment;
    universeSymbols?: readonly string[];
    concurrency?: number;
    klineRollRetryDelayMs?: number;
  }): Promise<{ ranks: Map<string, number> | null; reason: string | null; fromCache: boolean; validCount: number }> {
    const { nowMs, bybitEnvironment } = params;
    const todayUtcOpenMs = Math.floor(nowMs / ONE_DAY_MS) * ONE_DAY_MS;
    const expectedLastClosed1dOpenMs = todayUtcOpenMs - ONE_DAY_MS;
    const windowStartOpenMs = todayUtcOpenMs - PIT_RANK_LOOKBACK_DAYS * ONE_DAY_MS;
    const kvKey = `${PIT_RANK_KV_PREFIX}${bybitEnvironment}`;
    const fullUniverse = (params.universeSymbols ?? this.getActiveUniverseSymbols()).map(
      normalizeBybitSymbol
    );
    const fullUniverseSet = new Set(fullUniverse);

    const cached = this.store.getKv<PitRankSnapshotKv>(kvKey);
    if (
      cached &&
      typeof cached === 'object' &&
      cached.asOfDayOpenMs === todayUtcOpenMs &&
      typeof cached.validCount === 'number' &&
      cached.validCount >= MIN_PIT_RANK_QUORUM &&
      cached.ranks &&
      typeof cached.ranks === 'object'
    ) {
      const hydrated = new Map<string, number>();
      let matchedActiveCount = 0;
      for (const [sym, rawRank] of Object.entries(cached.ranks)) {
        if (typeof rawRank === 'number' && Number.isFinite(rawRank) && rawRank >= 1) {
          const normSym = normalizeBybitSymbol(sym);
          hydrated.set(normSym, Math.floor(rawRank));
          if (fullUniverseSet.has(normSym)) matchedActiveCount++;
        }
      }
      // Require cached daily ranks to cover >= quorum of the CURRENT active universe (prevents stale cache after monthly PIT rotation)
      if (hydrated.size >= MIN_PIT_RANK_QUORUM && matchedActiveCount >= Math.min(MIN_PIT_RANK_QUORUM, fullUniverse.length)) {
        return { ranks: hydrated, reason: null, fromCache: true, validCount: hydrated.size };
      }
    }

    // OPT-06A (Zero-Drift 30d): if 23:55 UTC pre-warm + contiguous 24h 1h cache are ready, 0 HTTP calls at 00:00 UTC!
    const prewarmed = this.tryResolvePitRanksFromPrewarm(
      todayUtcOpenMs,
      expectedLastClosed1dOpenMs,
      windowStartOpenMs,
      nowMs,
      kvKey,
      fullUniverse
    );
    if (prewarmed) {
      return { ranks: prewarmed.ranks, reason: null, fromCache: true, validCount: prewarmed.validCount };
    }

    const concurrency = Math.max(1, params.concurrency ?? 8);
    const retryDelayMs = Math.max(0, params.klineRollRetryDelayMs ?? 1_000);
    const barsBySymbol = new Map<string, OhlcvBar[]>();

    const fetchSymbolDaily = async (symbol: string): Promise<void> => {
      try {
        const raw = await this.client.getKlines(symbol, 'D', 35);
        barsBySymbol.set(symbol, raw);
      } catch {
        // Leave missing; quorum guard enforces >= 36/40 valid symbols
      }
    };

    await mapWithConcurrency(fullUniverse, concurrency, fetchSymbolDaily);

    const getClosedWindowBars = (bars: readonly OhlcvBar[] | undefined): OhlcvBar[] => {
      if (!bars || bars.length === 0) return [];
      return bars.filter(
        (b) =>
          Number.isFinite(b.open_time) &&
          b.open_time + ONE_DAY_MS <= todayUtcOpenMs &&
          b.open_time >= windowStartOpenMs
      );
    };

    const getLatestClosedOpenMs = (bars: readonly OhlcvBar[] | undefined): number | null => {
      const closed = getClosedWindowBars(bars);
      if (closed.length === 0) return null;
      let maxOpen = -Infinity;
      for (const b of closed) {
        if (b.open_time > maxOpen) maxOpen = b.open_time;
      }
      return Number.isFinite(maxOpen) ? maxOpen : null;
    };

    // Day-boundary roll guard (e.g. 00:00:25 UTC): retry lagging symbols exactly once
    const laggingSymbols = fullUniverse.filter((symbol) => {
      const raw = barsBySymbol.get(symbol);
      if (!raw) return false; // Hard fetch failure already handled by quorum guard
      const latest = getLatestClosedOpenMs(raw);
      return latest === null || latest < expectedLastClosed1dOpenMs;
    });
    if (laggingSymbols.length > 0) {
      if (retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
      await mapWithConcurrency(laggingSymbols, concurrency, fetchSymbolDaily);
    }

    const scored: Array<{ symbol: string; medianDailyTurnoverUsd: number }> = [];
    for (const symbol of fullUniverse) {
      const closed = getClosedWindowBars(barsBySymbol.get(symbol));
      if (closed.length === 0) continue;

      let latestClosedOpenMs = -Infinity;
      const validTurnovers: number[] = [];
      for (const b of closed) {
        if (b.open_time > latestClosedOpenMs) latestClosedOpenMs = b.open_time;
        if (typeof b.turnover === 'number' && Number.isFinite(b.turnover) && b.turnover > 0) {
          validTurnovers.push(b.turnover);
        }
      }

      if (latestClosedOpenMs !== expectedLastClosed1dOpenMs) continue;
      if (validTurnovers.length < PIT_RANK_MIN_VALID_DAYS) continue;

      const medianDailyTurnoverUsd = computeMedianPositive(validTurnovers);
      if (medianDailyTurnoverUsd === null || medianDailyTurnoverUsd <= 0) continue;

      scored.push({ symbol, medianDailyTurnoverUsd });
    }

    if (scored.length < MIN_PIT_RANK_QUORUM) {
      return {
        ranks: null,
        reason: `valid 1D turnover quorum failed (${scored.length}/${fullUniverse.length} < ${MIN_PIT_RANK_QUORUM}) for day ${new Date(todayUtcOpenMs).toISOString().slice(0, 10)}`,
        fromCache: false,
        validCount: scored.length,
      };
    }

    // Strict descending by median USDT turnover; deterministic alphabetical tie-break; 1-based ordinal ranks
    scored.sort((a, b) => {
      if (b.medianDailyTurnoverUsd !== a.medianDailyTurnoverUsd) {
        return b.medianDailyTurnoverUsd - a.medianDailyTurnoverUsd;
      }
      return a.symbol.localeCompare(b.symbol);
    });

    const rankMap = new Map<string, number>();
    const rankRecord: Record<string, number> = {};
    for (let i = 0; i < scored.length; i++) {
      const rank = i + 1;
      rankMap.set(scored[i].symbol, rank);
      rankRecord[scored[i].symbol] = rank;
    }

    const snapshot: PitRankSnapshotKv = {
      asOfDayOpenMs: todayUtcOpenMs,
      computedAtMs: nowMs,
      validCount: scored.length,
      ranks: rankRecord,
    };
    this.store.setKv(kvKey, snapshot, nowMs);

    return { ranks: rankMap, reason: null, fromCache: false, validCount: scored.length };
  }

  public getSymbolMutex(): SymbolOrderMutex {
    return this.symbolMutex;
  }

  public isScanInFlight(): boolean {
    return this.scanInFlightPromise !== null;
  }

  public beginShutdown(): void {
    this.shuttingDown = true;
  }

  public async waitForIdle(timeoutMs = 15_000): Promise<boolean> {
    const inFlight = this.scanInFlightPromise;
    if (!inFlight) return true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const settled = await Promise.race([
        inFlight.then(
          () => true,
          () => true
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
        }),
      ]);
      return settled;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  public getCachedClosedBars1h(symbol: string): readonly OhlcvBar[] | undefined {
    return this.klineCache1h.get(normalizeBybitSymbol(symbol));
  }

  public clearKlineCaches(): void {
    this.klineCache1h.clear();
    this.klineCache4h.clear();
  }

  /**
   * [P1-CE-02] / [NEW-01] Batch-warms live Bybit instrument specs (tickSize, qtyStep, minQty,
   * minNotionalUsd, maxLeverage, contractStatus, isPreListing, deliveryTimeMs).
   * When `notifyOpenExposure` is true (24h refresh), emits an urgent alert if any open position
   * or pending order becomes non-Trading or receives a scheduled delisting `deliveryTimeMs`.
   */
  public async warmInstrumentSpecs(
    options?: { notifyOpenExposure?: boolean; nowMs?: number }
  ): Promise<number> {
    try {
      const list = await this.client.getInstrumentsInfo();
      let cached = 0;
      for (const item of list) {
        const norm = normalizeBybitSymbol(item.symbol);
        if (norm && item.qtyStep > 0) {
          this.instrumentCache.set(norm, item);
          cached++;
        }
      }
      if (options?.notifyOpenExposure) {
        const cfg = this.getConfig();
        const envScope: BybitEnvironment | undefined =
          cfg.executionMode === 'AUTO_LIVE' ? cfg.bybitEnvironment : undefined;
        const flagged: string[] = [];
        const seenSyms = new Set<string>();
        const checkSym = (sym: string, kind: 'OPEN_POS' | 'PENDING_ORD') => {
          const norm = normalizeBybitSymbol(sym);
          const tag = `${kind}:${norm}`;
          if (seenSyms.has(tag)) return;
          const spec = this.instrumentCache.get(norm);
          if (!spec) return;
          const nonTrading = spec.contractStatus !== undefined && spec.contractStatus !== 'Trading';
          const hasDelivery =
            typeof spec.deliveryTimeMs === 'number' &&
            Number.isFinite(spec.deliveryTimeMs) &&
            spec.deliveryTimeMs > 0;
          if (nonTrading || hasDelivery) {
            seenSyms.add(tag);
            const delivStr = hasDelivery ? new Date(spec.deliveryTimeMs!).toISOString() : 'none';
            flagged.push(`${norm} (${kind}, status=${spec.contractStatus ?? 'unknown'}, deliveryTime=${delivStr})`);
          }
        };
        for (const p of this.store.getOpenPositions(cfg.executionMode, envScope)) {
          checkSym(p.symbol, 'OPEN_POS');
        }
        for (const o of this.store.getPendingOrders(cfg.executionMode, envScope)) {
          checkSym(o.symbol, 'PENDING_ORD');
        }
        if (flagged.length > 0) {
          this.onAlert?.({
            title: `Apex v7.2 Delisting-Warnung (${flagged.length})`,
            message: `Aktive Exposure auf Delisting-/Non-Trading-Kontrakt(en): ${flagged.join('; ')}`,
            priority: 'urgent',
            tags: ['rotating_light', 'warning'],
          });
        }
      }
      return cached;
    } catch {
      return 0;
    }
  }

  public async resolveInstrumentSpec(
    symbol: string,
    overrides?: ReadonlyMap<string, BybitInstrumentSpec>
  ): Promise<BybitInstrumentSpec> {
    const norm = normalizeBybitSymbol(symbol);
    const ov = overrides?.get(norm);
    if (ov) return ov;
    const cached = this.instrumentCache.get(norm);
    if (cached) return cached;

    try {
      const list = await this.client.getInstrumentsInfo(norm);
      const found = list.find((item) => normalizeBybitSymbol(item.symbol) === norm);
      if (found && found.qtyStep > 0) {
        this.instrumentCache.set(norm, found);
        return found;
      }
    } catch {
      // Fall back to verified static instrument specs if public info call fails
    }

    return getInstrumentMinSpec(norm, overrides);
  }

  private resolveShadowEquityUsd(config: RuntimeConfig): number {
    const stored = this.store.getKv<number>('shadow_equity_usd');
    const equity =
      typeof stored === 'number' && Number.isFinite(stored) && stored > 0
        ? stored
        : config.shadowEquityUsd;
    if (!(typeof stored === 'number' && Number.isFinite(stored) && stored > 0)) {
      this.store.setKv('shadow_equity_usd', equity);
    }
    const shadowPeak = this.store.getPeakEquityUsd('SHADOW');
    if (
      shadowPeak === null ||
      (shadowPeak > equity &&
        this.store.getOpenPositions('SHADOW').length === 0 &&
        this.store.getClosedPositions(1, 'SHADOW').length === 0)
    ) {
      // Zero SHADOW trades exist -> a higher peak_equity_usd_shadow is stale (e.g. post-reset $10k -> $700)
      this.store.resetPeakEquityUsd(equity, 'SHADOW');
    }
    return equity;
  }

  /**
   * Fetches and maintains a verified contiguous 2,000+ closed-bar ring buffer per symbol:
   * - Cold boot: fetches up to 2 pages (`2,000` 1h bars -> 99.84% EMA(480) convergence, eliminating the 999-bar seed drift!)
   * - Warm hourly scans: fetches only newly closed delta bars (skipping 4h fetches on intermediate hours via exact closed-bar boundary math)
   * - Delta splice check (`M-08`): checks contiguity only across the splice boundary so old exchange gaps never thrash full resyncs.
   */
  public async fetchConvergedClosedKlines(
    symbol: string,
    interval: '60' | '240',
    nowMs: number
  ): Promise<OhlcvBar[]> {
    const norm = normalizeBybitSymbol(symbol);
    const intervalMs = interval === '60' ? ONE_HOUR_MS : FOUR_HOUR_MS;
    const cacheMap = interval === '60' ? this.klineCache1h : this.klineCache4h;
    const maxCache = interval === '60' ? MAX_KLINE_CACHE_1H : MAX_KLINE_CACHE_4H;
    const existing = cacheMap.get(norm) ?? [];

    if (existing.length >= (interval === '60' ? 480 : 120)) {
      const lastOpen = existing[existing.length - 1].open_time;
      // [P1-EL-01] Compare against latest STRICTLY CLOSED bar boundary (not currently forming bar):
      // eliminates 18h/day x 40 symbols = 720 redundant 4h kline fetches per day!
      const expectedLatestClosedOpen = Math.floor(nowMs / intervalMs) * intervalMs - intervalMs;
      const missingClosedBars = Math.floor((expectedLatestClosedOpen - lastOpen) / intervalMs);
      if (missingClosedBars <= 0) {
        return filterClosedBars(existing, intervalMs, nowMs);
      }
      if (missingClosedBars <= 20) {
        const deltaRaw = await this.client.getKlines(norm, interval, Math.min(50, missingClosedBars + 4));
        const deltaClosed = filterClosedBars(deltaRaw, intervalMs, nowMs);
        if (isDeltaSpliceContiguous(existing, deltaClosed, intervalMs)) {
          const merged = mergeAndDeduplicateBars(existing, deltaClosed, maxCache);
          cacheMap.set(norm, merged);
          return merged;
        }
      }
    }

    // Full initial or recovery fetch (2 pages = 2,000 bars for 1h; 1 page = 300 bars for 4h)
    const firstLimit = interval === '60' ? 1000 : 300;
    const page1 = await this.client.getKlines(norm, interval, firstLimit);
    let combined = page1;

    if (interval === '60' && page1.length >= 900) {
      const earliestOpen = page1[0].open_time;
      if (earliestOpen > intervalMs) {
        try {
          const page2 = await this.client.getKlines(norm, '60', 1000, undefined, earliestOpen - 1);
          combined = mergeAndDeduplicateBars(page2, page1, maxCache);
        } catch {
          // Keep page1 if historical backfill page transiently fails
        }
      }
    }

    const closed = filterClosedBars(combined, intervalMs, nowMs);
    if (closed.length > 0) {
      cacheMap.set(norm, closed);
    }
    return closed;
  }

  public async runHourlyScanCycle(options: ScanCycleOptions = {}): Promise<ScanCycleResult> {
    const incomingNowMs = options.nowMs ?? Date.now();
    const incomingHourBucket = Math.floor(incomingNowMs / ONE_HOUR_MS);
    const incomingExecuteEntries = options.executeEntries ?? true;

    // BUG-04: Upgrade-capable coalescing — never swallow a scheduled executeEntries=true or newer-hour
    // scan behind an in-flight read-only (/api/scan) or stale-hour boot scan!
    while (this.scanInFlightPromise) {
      const activeMeta = this.scanInFlightMeta;
      const mustRerunAfter =
        !activeMeta ||
        (incomingExecuteEntries && !activeMeta.executeEntries) ||
        incomingHourBucket > activeMeta.hourBucket;
      const result = await this.scanInFlightPromise;
      if (!mustRerunAfter || this.shuttingDown) {
        return result;
      }
    }

    if (this.shuttingDown) {
      const nowMs = options.nowMs ?? Date.now();
      const config = this.getConfig();
      return {
        timestampMs: nowMs,
        scannedSymbols: 0,
        breadth: computeCausalBreadthSnapshot(new Map(), undefined, config.breadthMode),
        macroStandDown: evaluateMacroStandDown(nowMs, options.macroEvents),
        allSignals: [],
        freshSignals: [],
        rankedCandidates: [],
        ordersPlaced: [],
        outcomes: [],
        warnings: ['Scan skipped: server shutting down'],
      };
    }

    const promise = this.runHourlyScanCycleInner(options);
    this.scanInFlightPromise = promise;
    this.scanInFlightMeta = {
      executeEntries: incomingExecuteEntries,
      hourBucket: incomingHourBucket,
    };
    try {
      return await promise;
    } finally {
      if (this.scanInFlightPromise === promise) {
        this.scanInFlightPromise = null;
        this.scanInFlightMeta = null;
      }
    }
  }

  private async runHourlyScanCycleInner(options: ScanCycleOptions = {}): Promise<ScanCycleResult> {
    const nowMs = options.nowMs ?? Date.now();
    const config = this.getConfig();
    const envScope: BybitEnvironment | undefined =
      config.executionMode === 'AUTO_LIVE' ? config.bybitEnvironment : undefined;
    const activeUniverse = this.getActiveUniverseSymbols(config).map(normalizeBybitSymbol);
    const symbols = (options.symbols ?? activeUniverse).map(normalizeBybitSymbol);
    const breadthUniverse =
      options.symbols && options.symbols.length >= 32 ? symbols : activeUniverse;
    const fetchSymbolSet = new Set<string>(symbols);
    // [M-18] Keep 1h kline caches hydrated for rotated-out open positions / pending orders so draining & BAR_1H_MARK never stall
    if (!options.bars1hBySymbol) {
      for (const p of this.store.getOpenPositions(config.executionMode, envScope)) {
        fetchSymbolSet.add(normalizeBybitSymbol(p.symbol));
      }
      for (const o of this.store.getPendingOrders(config.executionMode, envScope)) {
        fetchSymbolSet.add(normalizeBybitSymbol(o.symbol));
      }
    }
    const fetchSymbols = Array.from(fetchSymbolSet);
    const concurrency = Math.max(1, options.concurrency ?? 8);
    const executeEntries = options.executeEntries ?? true;
    // Strictly 20m (< 60m) by default so prior-hour blocked signals NEVER zombie-fire an hour late!
    const entryFreshnessMs = options.entryFreshnessMs ?? 20 * 60_000;
    const warnings: string[] = [];

    const currentHourBoundaryMs = Math.floor(nowMs / ONE_HOUR_MS) * ONE_HOUR_MS;
    const expectedClosed1hOpenMs = currentHourBoundaryMs - ONE_HOUR_MS;
    const bars1hBySymbol = new Map<string, OhlcvBar[]>();
    const bars4hBySymbol = new Map<string, OhlcvBar[]>();

    // OPT-02: Fetch/refresh 1h bars first, then synthesize 4h bars locally ONLY when >= 1,200
    // strictly contiguous 1h bars are aligned (else fail-closed fallback to REST 240).
    await mapWithConcurrency(fetchSymbols, concurrency, async (symbol) => {
      try {
        const closed1h = options.bars1hBySymbol?.get(symbol)
          ? filterClosedBars(options.bars1hBySymbol.get(symbol)!, ONE_HOUR_MS, nowMs)
          : await this.fetchConvergedClosedKlines(symbol, '60', nowMs);
        if (closed1h.length > 0) bars1hBySymbol.set(symbol, closed1h);

        let closed4h: OhlcvBar[];
        if (options.bars4hBySymbol?.get(symbol)) {
          closed4h = filterClosedBars(options.bars4hBySymbol.get(symbol)!, FOUR_HOUR_MS, nowMs);
        } else if (
          !options.bars1hBySymbol &&
          closed1h.length >= 1_200 &&
          hasContiguousSpacing(closed1h, ONE_HOUR_MS, 1_200) &&
          closed1h[closed1h.length - 1].open_time === expectedClosed1hOpenMs
        ) {
          closed4h = filterClosedBars(buildCausal4hBarsFrom1h(closed1h), FOUR_HOUR_MS, nowMs);
        } else {
          closed4h = await this.fetchConvergedClosedKlines(symbol, '240', nowMs);
        }
        if (closed4h.length > 0) bars4hBySymbol.set(symbol, closed4h);
      } catch (err) {
        warnings.push(
          `Kline fetch failed for ${symbol}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    });

    // OPT-02: Fix `lagging.length < symbols.length` (40 < 40 blackout bug!) with adaptive closed-bar roll barrier
    // (non-funding: 4s base, funding hours 00/08/16 UTC: 8s base, capped at 25s past hour boundary;
    // when klineRollRetryDelayMs === 0, perform at most 1 immediate retry and stop on stagnation so mock tests stay instant).
    const retryDelayMs = options.klineRollRetryDelayMs ?? 1_000;
    if (
      !options.bars1hBySymbol &&
      bars1hBySymbol.size > 0 &&
      nowMs - currentHourBoundaryMs <= 45_000
    ) {
      const getLagging = (): string[] =>
        symbols.filter((sym) => {
          const b = bars1hBySymbol.get(sym);
          return b && b.length > 0 && b[b.length - 1].open_time < expectedClosed1hOpenMs;
        });

      const snapshotMaxOpenKey = (syms: readonly string[]): string =>
        syms
          .map((sym) => {
            const b = bars1hBySymbol.get(sym);
            return b && b.length > 0 ? String(b[b.length - 1].open_time) : '0';
          })
          .join(',');

      let lagging = getLagging();
      if (lagging.length > 0) {
        const curUtcHour = new Date(currentHourBoundaryMs).getUTCHours();
        const isFundingHour = curUtcHour === 0 || curUtcHour === 8 || curUtcHour === 16;
        const maxRetries = retryDelayMs === 0 ? 1 : 5;
        const barrierDeadlineMs = currentHourBoundaryMs + 25_000;
        const targetInitialWaitMs = isFundingHour ? 8_000 : 4_000;

        for (let attempt = 0; attempt < maxRetries && lagging.length > 0; attempt++) {
          const prevKey = snapshotMaxOpenKey(lagging);
          if (retryDelayMs > 0) {
            const realNowMs = Date.now();
            const remainingBudgetMs = barrierDeadlineMs - realNowMs;
            if (attempt > 0 && remainingBudgetMs <= 0) break;
            const waitMs =
              attempt === 0 && realNowMs >= currentHourBoundaryMs && realNowMs - currentHourBoundaryMs < targetInitialWaitMs
                ? Math.min(retryDelayMs * 2, targetInitialWaitMs - (realNowMs - currentHourBoundaryMs), 3_000)
                : Math.min(retryDelayMs, Math.max(0, remainingBudgetMs));
            if (waitMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, waitMs));
            }
          }
          await mapWithConcurrency(lagging, concurrency, async (symbol) => {
            try {
              const refreshed = await this.fetchConvergedClosedKlines(symbol, '60', nowMs);
              if (refreshed.length > 0) {
                bars1hBySymbol.set(symbol, refreshed);
                // Refresh synthesized 4h if we crossed a 4h boundary cleanly
                if (
                  !options.bars4hBySymbol?.get(symbol) &&
                  refreshed.length >= 1_200 &&
                  hasContiguousSpacing(refreshed, ONE_HOUR_MS, 1_200) &&
                  refreshed[refreshed.length - 1].open_time === expectedClosed1hOpenMs
                ) {
                  const synth4h = filterClosedBars(buildCausal4hBarsFrom1h(refreshed), FOUR_HOUR_MS, nowMs);
                  if (synth4h.length > 0) bars4hBySymbol.set(symbol, synth4h);
                }
              }
            } catch {
              // Keep existing bars if retry fails
            }
          });
          const nextLagging = getLagging();
          if (retryDelayMs === 0 && nextLagging.length === lagging.length && snapshotMaxOpenKey(nextLagging) === prevKey) {
            break; // Deterministic mock stagnation — do not spin
          }
          lagging = nextLagging;
        }
      }
    }

    const alignedCount = symbols.filter((sym) => {
      const b = bars1hBySymbol.get(sym);
      return b !== undefined && b.length > 0 && b[b.length - 1].open_time === expectedClosed1hOpenMs;
    }).length;
    const targetBarOpenTimeMs =
      !options.bars1hBySymbol && alignedCount >= Math.min(32, symbols.length)
        ? expectedClosed1hOpenMs
        : undefined;

    const breadth = computeCausalBreadthSnapshot(
      bars1hBySymbol,
      targetBarOpenTimeMs,
      config.breadthMode,
      breadthUniverse
    );
    this.store.saveBreadthSnapshot(breadth);

    const macroStandDown = evaluateMacroStandDown(nowMs, options.macroEvents);
    if (macroStandDown.scheduleExpired || macroStandDown.scheduleExpiringSoon) {
      warnings.push(macroStandDown.reason);
    }

    const allSignals: PureSignalV7[] = [];
    const e1MaxPitRank = config.e1MaxPitRank ?? 0;
    let resolvedPitRanks: ReadonlyMap<string, number> | null = null;
    let e1BlockedFailClosed = false;

    if (e1MaxPitRank > 0) {
      if (options.pitRankBySymbol === null) {
        // Explicit fail-closed from replay resolver: NEVER fetch live 1D klines
        e1BlockedFailClosed = true;
        const msg = `E1_PIT_RANK_UNAVAILABLE_FAIL_CLOSED: pitRankBySymbol=null (replay fail-closed); scanning 0 E1_PURE symbols`;
        warnings.push(msg);
        this.notifyPitRankFailClosed(config.bybitEnvironment, nowMs, msg);
      } else if (options.pitRankBySymbol !== undefined) {
        resolvedPitRanks = options.pitRankBySymbol;
      } else {
        const liveRank = await this.resolveLivePitRankMap({
          nowMs,
          bybitEnvironment: config.bybitEnvironment,
          universeSymbols: breadthUniverse,
          concurrency,
          klineRollRetryDelayMs: retryDelayMs,
        });
        if (liveRank.ranks) {
          resolvedPitRanks = liveRank.ranks;
        } else {
          e1BlockedFailClosed = true;
          const msg = `E1_PIT_RANK_UNAVAILABLE_FAIL_CLOSED: ${liveRank.reason ?? 'unknown live 1D turnover error'}; scanning 0 E1_PURE symbols`;
          warnings.push(msg);
          this.notifyPitRankFailClosed(config.bybitEnvironment, nowMs, msg);
        }
      }
    }

    if (!e1BlockedFailClosed) {
      for (const symbol of symbols) {
        if (e1MaxPitRank > 0) {
          const rank = resolvedPitRanks?.get(symbol);
          if (rank === undefined || !Number.isFinite(rank) || rank < 1 || rank > e1MaxPitRank) {
            continue;
          }
        }
        const ltfBars = bars1hBySymbol.get(symbol);
        const htfBars = bars4hBySymbol.get(symbol);
        if (!ltfBars || !htfBars || ltfBars.length === 0) continue;

        const sensorLtf = ltfBars.length > 1_000 ? ltfBars.slice(-1_000) : ltfBars;
        const sensorHtf = htfBars.length > 260 ? htfBars.slice(-260) : htfBars;

        const found = scanPureSensorV7({
          symbol,
          ltfBars: sensorLtf,
          htfBars: sensorHtf,
          options: {
            htfSuperTrendFactor: config.htfSuperTrendFactor,
            htfSuperTrendAtrPeriod: config.htfSuperTrendAtrPeriod,
            htfAdxThreshold: config.htfAdxThreshold,
            wt1Threshold: config.wt1Threshold,
            includeRejected: true,
          },
        });
        for (const sig of found) {
          allSignals.push({
            ...sig,
            sleeve: 'E1_PURE',
          });
        }
      }
    }

    if (config.s4bEnabled) {
      const s4bSignals = scanXsecLeaderV7({
        bars1hBySymbol,
        bars4hBySymbol,
        breadth,
        targetBarOpenTimeMs,
        options: {
          rebalanceUtcHour: config.s4bRebalanceUtcHour,
          htfSuperTrendFactor: config.htfSuperTrendFactor,
          htfSuperTrendAtrPeriod: config.htfSuperTrendAtrPeriod,
          s4bMaxSlPct: config.s4bMaxSlPct,
          limitTtlMs: config.s4bLimitTtlMs,
          timeStopHours: config.s4bTimeStopHours,
          trailR: config.s4bTrailR,
          activationR: config.s4bActivationR,
          allowLong: config.s4bAllowLong ?? false,
          includeRejected: true,
          universeSymbols: breadthUniverse,
          requireSignedMomentum: true,
        },
      });
      for (const sig of s4bSignals) {
        allSignals.push(sig);
      }
    }

    const unseenSignals = allSignals.filter((s) => !this.persistedSignalIds.has(s.id));
    if (unseenSignals.length > 0) {
      this.store.upsertSignalsBatch(unseenSignals, nowMs);
      for (const s of unseenSignals) this.persistedSignalIds.add(s.id);
      if (this.persistedSignalIds.size > 20_000) {
        this.persistedSignalIds.clear();
        for (const s of allSignals) this.persistedSignalIds.add(s.id);
      }
    }
    this.store.setKv('last_scan_at_ms', nowMs, nowMs);

    allSignals.sort((a, b) => b.entryTsMs - a.entryTsMs || a.symbol.localeCompare(b.symbol));

    const freshSignals = allSignals.filter(
      (sig) =>
        sig.passesE1Pure &&
        sig.entryTsMs >= nowMs - entryFreshnessMs &&
        sig.entryTsMs <= nowMs
    );

    const freshSensorRejected = allSignals.filter(
      (sig) =>
        !sig.passesE1Pure &&
        sig.rejectReasons.length > 0 &&
        sig.entryTsMs >= nowMs - entryFreshnessMs &&
        sig.entryTsMs <= nowMs
    );

    const breadthBlocked: Array<{ signal: PureSignalV7; reason: string }> = [];
    const breadthEligible = freshSignals.filter((sig) => {
      if (sig.sleeve === 'S4B_XSEC') return true;
      const bg = passesBreadthGate(breadth, sig.action, config.breadthMode);
      if (!bg.passes) {
        breadthBlocked.push({
          signal: sig,
          reason: `BREADTH_GATE_${config.breadthMode}_${(bg.alignedShare * 100).toFixed(1)}PCT`,
        });
        return false;
      }
      return true;
    });

    const ordersPlaced: OrderRecord[] = [];
    const outcomes: OrderPlacementOutcome[] = [];
    const eligibleAfterFunding: PureSignalV7[] = [];
    const executionBlocked: Array<{ signal: PureSignalV7; reason: string }> = [];
    const prefetchedBboBySymbol = new Map<string, BybitTickerBbo>();
    const dynamicSqueezeEnabled = config.dynamicFundingSqueezeVetoEnabled ?? true;
    const needsFundingBatch = breadthEligible.some((sig) => {
      const sigSleeve: SleeveId = sig.sleeve ?? 'E1_PURE';
      const needsE1 =
        sigSleeve === 'E1_PURE' &&
        config.e1AdverseFundingVetoBps > 0 &&
        options.fundingRateBySymbol?.get(sig.symbol) === undefined;
      const needsDynamic =
        dynamicSqueezeEnabled && options.fundingRateBySymbol?.get(sig.symbol) === undefined;
      return needsE1 || needsDynamic;
    });
    if (needsFundingBatch && typeof this.client.getAllTickersBbo === 'function') {
      try {
        const batch = await this.client.getAllTickersBbo();
        for (const [sym, bbo] of batch) {
          prefetchedBboBySymbol.set(sym, bbo);
        }
      } catch {
        // Fallback to per-symbol getTickerBbo below
      }
    }

    // [NEW-02 / M-15] <= 120m Dynamic Funding Squeeze Veto (BOTH sleeves: E1 + S4B)
    // followed by GUARD-2 Rule #1: E1 Crowded-Funding Veto (STRICTLY E1_PURE only!)
    for (const sig of breadthEligible) {
      const sigSleeve: SleeveId = sig.sleeve ?? 'E1_PURE';
      const normSym = normalizeBybitSymbol(sig.symbol);
      const runE1Guard2 = sigSleeve === 'E1_PURE' && config.e1AdverseFundingVetoBps > 0;
      if (dynamicSqueezeEnabled || runE1Guard2) {
        let fundingRateDecimal = options.fundingRateBySymbol?.get(sig.symbol);
        let bboForFunding: BybitTickerBbo | null = prefetchedBboBySymbol.get(normSym) ?? null;
        if (fundingRateDecimal === undefined) {
          const bbo = bboForFunding ?? (await this.client.getTickerBbo(sig.symbol).catch(() => null));
          if (bbo) {
            bboForFunding = bbo;
            prefetchedBboBySymbol.set(normSym, bbo);
            fundingRateDecimal = bbo.fundingRate;
          } else if (runE1Guard2) {
            warnings.push(
              `GUARD-2 funding BBO unavailable for ${sig.symbol}; adverse funding veto could not evaluate`
            );
          }
        }
        const specIntervalMin =
          options.instrumentOverrides?.get(normSym)?.fundingIntervalMin ??
          this.instrumentCache.get(normSym)?.fundingIntervalMin;
        const fundingIntervalMin =
          bboForFunding?.fundingIntervalHour !== undefined && bboForFunding.fundingIntervalHour > 0
            ? bboForFunding.fundingIntervalHour * 60
            : (specIntervalMin ?? 480);

        if (dynamicSqueezeEnabled) {
          const squeezeVeto = evaluateDynamicFundingSqueezeVeto({
            side: sig.action,
            fundingRateDecimal,
            fundingIntervalMin,
            enabled: true,
          });
          if (squeezeVeto.blocked && squeezeVeto.reason) {
            if (squeezeVeto.fundingRateBps !== null) {
              sig.fundingRateBps = squeezeVeto.fundingRateBps;
            }
            sig.passesE1Pure = false;
            if (!sig.rejectReasons.includes(squeezeVeto.reason)) {
              sig.rejectReasons.push(squeezeVeto.reason);
            }
            this.store.upsertSignal(sig, nowMs);
            executionBlocked.push({ signal: sig, reason: squeezeVeto.reason });
            outcomes.push({
              signalId: sig.id,
              sleeve: sigSleeve,
              symbol: sig.symbol,
              action: sig.action,
              placed: false,
              reason: squeezeVeto.reason,
            });
            continue;
          }
        }

        if (runE1Guard2) {
          const veto = evaluateAdverseFundingVeto({
            side: sig.action,
            fundingRateDecimal,
            thresholdBps: config.e1AdverseFundingVetoBps,
            fundingIntervalMin,
          });
          if (veto.fundingRateBps !== null) {
            sig.fundingRateBps = veto.fundingRateBps;
          }
          if (veto.blocked && veto.reason) {
            sig.passesE1Pure = false;
            if (!sig.rejectReasons.includes(veto.reason)) {
              sig.rejectReasons.push(veto.reason);
            }
            this.store.upsertSignal(sig, nowMs);
            executionBlocked.push({ signal: sig, reason: veto.reason });
            outcomes.push({
              signalId: sig.id,
              sleeve: 'E1_PURE',
              symbol: sig.symbol,
              action: sig.action,
              placed: false,
              reason: veto.reason,
            });
            continue;
          }
          if (veto.fundingRateBps !== null) {
            this.store.upsertSignal(sig, nowMs);
          }
        }
      }
      eligibleAfterFunding.push(sig);
    }

    const rankedCandidates = rankCandidates(eligibleAfterFunding, breadth, config.breadthMode, {
      s4bFirst: config.s4bPriorityAt00Utc ?? true,
    });

    const finalize = (): ScanCycleResult => {
      this.updateCounterfactualAttribution({
        nowMs,
        config,
        envScope,
        bars1hBySymbol,
        freshSensorRejected,
        breadthBlocked,
        executionBlocked,
      });
      // [P1-EL-04] 1-GB-VPS protection: prune breadth (>30d) & signals (>90d) at most once per 24h
      if (nowMs - this.lastHistoricalPruneAtMs >= 24 * ONE_HOUR_MS) {
        this.lastHistoricalPruneAtMs = nowMs;
        try {
          this.store.pruneHistoricalTables(nowMs);
        } catch {
          // Best-effort housekeeping; never disrupt scan result
        }
      }
      return {
        timestampMs: nowMs,
        scannedSymbols: bars1hBySymbol.size,
        breadth,
        macroStandDown,
        allSignals,
        freshSignals,
        rankedCandidates,
        ordersPlaced,
        outcomes,
        warnings,
      };
    };

    if (!executeEntries || rankedCandidates.length === 0) {
      return finalize();
    }

    if (macroStandDown.active) {
      warnings.push(macroStandDown.reason);
      for (const c of rankedCandidates) {
        executionBlocked.push({ signal: c.signal, reason: `MACRO_STAND_DOWN:${macroStandDown.reason}` });
      }
      return finalize();
    }

    const killState = this.store.getKillSwitchState(config.executionMode, envScope);
    if (killState.halted) {
      warnings.push(`Kill-switch active: ${killState.reason ?? 'halted'}`);
      for (const c of rankedCandidates) {
        executionBlocked.push({ signal: c.signal, reason: `SAFE04_KILL_SWITCH:${killState.reason ?? 'halted'}` });
      }
      return finalize();
    }

    let equityUsd = this.resolveShadowEquityUsd(config);
    let availableBalanceUsd: number | undefined;
    let livePrecheckData: {
      liveOrders: Awaited<ReturnType<BybitV5Client['getOpenOrders']>>;
      livePositions: Awaited<ReturnType<BybitV5Client['getPositions']>>;
      posMode: Awaited<ReturnType<BybitV5Client['checkOneWayPositionMode']>>;
    } | null = null;

    if (config.executionMode === 'AUTO_LIVE') {
      if (!config.allowDevLiveTrading && !config.liveExecutionPermitted && !isLiveExecutionPermitted()) {
        warnings.push(
          'AUTO_LIVE blocked: live execution is not permitted outside production without ALLOW_DEV_LIVE_TRADING=true'
        );
        return finalize();
      }

      try {
        // [P1-EL-01] & [P1-CE-04]: Parallelize AUTO_LIVE pre-checks and enforce fail-closed One-Way mode check
        const [wallet, liveOrders, livePositions, posMode] = await Promise.all([
          this.client.getWalletBalance('USDT', { useUtaTotalEquity: config.useUtaTotalEquity }),
          this.client.getOpenOrders(),
          this.client.getPositions(),
          this.client.checkOneWayPositionMode('BTCUSDT'),
        ]);
        equityUsd = wallet.totalEquityUsd;
        availableBalanceUsd = wallet.availableBalanceUsd;
        livePrecheckData = { liveOrders, livePositions, posMode };
      } catch (err) {
        const msg = `AUTO_LIVE pre-check failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`;
        warnings.push(msg);
        return finalize();
      }

      if (!Number.isFinite(equityUsd) || equityUsd <= 0) {
        warnings.push(
          `AUTO_LIVE skipped: invalid or zero wallet equity (${equityUsd}); SAFE-04 drawdown check skipped to avoid false kill-switch`
        );
        return finalize();
      }
    }

    this.store.setPeakEquityUsd(equityUsd, config.executionMode, envScope);
    const peakEquityUsd = this.store.getPeakEquityUsd(config.executionMode, envScope) ?? equityUsd;
    const cbResetAtMs = this.store.getCircuitBreakerResetAtMs(config.executionMode, envScope);

    const closed24h = this.store
      .getClosedPositionsSince(nowMs - 24 * 3600_000, config.executionMode, envScope)
      .filter((p) => p.trueR !== null && p.closedAtMs !== null)
      .map((p) => ({
        trueR: p.trueR as number,
        closedAtMs: p.closedAtMs as number,
        realisedPnlUsd: p.realisedPnlUsd,
      }));

    const baseUnitRiskUsd =
      Number.isFinite(equityUsd) && equityUsd > 0
        ? equityUsd * (Math.max(0.1, config.riskPct) / 100)
        : null;

    const safe04 = evaluateSafe04({
      closedTrades24h: closed24h,
      nowMs,
      peakEquityUsd,
      currentEquityUsd: equityUsd,
      baseUnitRiskUsd,
      rolling24hLossCapR: config.rolling24hLossCapR,
      maxEquityDdPct: config.maxEquityDdPct,
      circuitBreakerResetAtMs: cbResetAtMs,
    });
    if (safe04.safeModeHalted) {
      // Permanent SQLite kill-switch ONLY on 25% Equity DD breach; -4.0R 24h cap is a rolling 24h circuit breaker!
      if (safe04.drawdownPct >= config.maxEquityDdPct) {
        this.store.setKillSwitchState(true, safe04.haltReason, nowMs, {
          mode: config.executionMode,
          bybitEnv: envScope,
        });
      }
      warnings.push(safe04.haltReason ?? 'SAFE-04 halted');
      for (const c of rankedCandidates) {
        executionBlocked.push({ signal: c.signal, reason: safe04.haltReason ?? 'SAFE04_HALT' });
      }
      this.onAlert?.({
        title: `Apex v7 SAFE-04 HALT (${config.executionMode}${envScope ? ` · ${envScope}` : ''})`,
        message: safe04.haltReason ?? 'SAFE-04 halted trading',
        priority: 'urgent',
        tags: ['rotating_light'],
      });
      return finalize();
    }

    if (config.executionMode === 'AUTO_LIVE' && livePrecheckData) {
      const { liveOrders, livePositions, posMode } = livePrecheckData;
      if (!posMode.oneWayMode) {
        const hedgeMsg = `AUTO_LIVE blocked: Bybit account is in Hedge Mode (positionIdx=${posMode.detectedPositionIdx.join(',')}); switch to One-Way Mode (positionIdx=0).`;
        warnings.push(hedgeMsg);
        return finalize();
      }

      const knownSymbols = new Set([
        ...this.store.getOpenPositions('AUTO_LIVE', envScope).map((p) => normalizeBybitSymbol(p.symbol)),
        ...this.store.getPendingOrders('AUTO_LIVE', envScope).map((o) => normalizeBybitSymbol(o.symbol)),
        ...this.store.getPlacementIntents('AUTO_LIVE', envScope).map((i) => normalizeBybitSymbol(i.symbol)),
      ]);
      const collision = checkForeignBotCollision(liveOrders, livePositions, knownSymbols);
      if (collision.blockAutoLive) {
        const warnMsg = collision.warning ?? 'AUTO_LIVE blocked by foreign bot collision';
        warnings.push(warnMsg);
        this.onAlert?.({
          title: 'Apex v7 Foreign-Bot Collision',
          message: warnMsg,
          priority: 'high',
          tags: ['warning'],
        });
        return finalize();
      }
    }

    let remainingAvailableBalanceUsd = availableBalanceUsd;

    for (const candidate of rankedCandidates) {
      const sig = candidate.signal;
      const sleeve: SleeveId = sig.sleeve ?? 'E1_PURE';
      // [P1-LF-01] Mode & environment scoped orderLinkId (never collides across SHADOW/DEMO/TESTNET/MAINNET)
      const orderLinkId = buildScopedOrderLinkId(sig.id, config.executionMode, envScope);
      if (
        this.store.getOrderByLinkId(orderLinkId) ||
        this.store.getOrderBySignalId(sig.id, config.executionMode, envScope)
      ) {
        outcomes.push({
          signalId: sig.id,
          sleeve,
          symbol: sig.symbol,
          action: sig.action,
          placed: false,
          reason: `Duplicate order for signal ${sig.id}`,
        });
        continue;
      }

      // BUG-01: Never double-enter a symbol with an unreconciled placement_intent (INV_03)
      if (
        config.executionMode === 'AUTO_LIVE' &&
        this.store
          .getPlacementIntents('AUTO_LIVE', envScope)
          .some((i) => normalizeBybitSymbol(i.symbol) === normalizeBybitSymbol(sig.symbol))
      ) {
        const intentBlock = `PLACEMENT_INTENT_PENDING: ${sig.symbol} awaiting exchange intent reconciliation`;
        executionBlocked.push({ signal: sig, reason: intentBlock });
        outcomes.push({
          signalId: sig.id,
          sleeve,
          symbol: sig.symbol,
          action: sig.action,
          placed: false,
          reason: intentBlock,
        });
        continue;
      }

      const openPositions = this.store.getOpenPositions(config.executionMode, envScope);
      const pendingOrders = this.store.getPendingOrders(config.executionMode, envScope);

      // [NEW-04] S4B Same-Symbol Rollover: if an OPEN S4B_XSEC position already exists on the exact
      // same symbol & direction, monotonically extend its timeStopAnchorMs to sig.entryTsMs without
      // widening SL (INV_04), mutating openedAtMs (INV_08), placing a duplicate order (INV_03),
      // or recording a false missed-fill phantom.
      if (sleeve === 'S4B_XSEC' && (config.s4bRolloverEnabled ?? true)) {
        const normSigSym = normalizeBybitSymbol(sig.symbol);
        const matchingOpenS4b = openPositions.find(
          (p) =>
            normalizeBybitSymbol(p.symbol) === normSigSym &&
            (p.sleeve ?? 'E1_PURE') === 'S4B_XSEC' &&
            p.side === sig.action
        );
        if (matchingOpenS4b) {
          const rolled = this.store.rolloverPositionTimeStopAnchor(
            matchingOpenS4b.id,
            sig.entryTsMs
          );
          outcomes.push({
            signalId: sig.id,
            sleeve,
            symbol: sig.symbol,
            action: sig.action,
            placed: false,
            reason: rolled
              ? `S4B_ROLLOVER_EXTENDED: extended timeStopAnchorMs for ${matchingOpenS4b.id} to ${sig.entryTsMs} (rollover #${rolled.rolloverCount ?? 1}, SL unchanged)`
              : `S4B_ROLLOVER_ALREADY_CURRENT: ${matchingOpenS4b.id} anchor already >= ${sig.entryTsMs}`,
          });
          continue;
        }
      }

      const slotCheck = checkDualSleevePortfolioSlots({
        openPositions,
        pendingOrders,
        symbol: sig.symbol,
        side: sig.action,
        sleeve,
        config,
      });
      if (!slotCheck.allowed) {
        const blockReason = slotCheck.reason ?? 'PORTFOLIO_GUARD: slot blocked';
        executionBlocked.push({ signal: sig, reason: blockReason });
        outcomes.push({
          signalId: sig.id,
          sleeve,
          symbol: sig.symbol,
          action: sig.action,
          placed: false,
          reason: blockReason,
        });
        continue;
      }

      try {
        const outcome = await this.placeOneShotEntry({
          signal: sig,
          equityUsd,
          availableBalanceUsd: remainingAvailableBalanceUsd,
          nowMs,
          config,
          entryOrderType: resolveSleeveEntryOrderType(sleeve, config),
          instrumentOverrides: options.instrumentOverrides,
          postOnlyVerifyDelayMs: options.postOnlyVerifyDelayMs,
          marketVolRatio24v30d: breadth.marketVolRatio24v30d,
          drawdownPct: safe04.drawdownPct,
          // OPT-02: Placed orders ALWAYS fetch fresh per-symbol getTickerBbo (never stale batch snapshot!)
          prefetchedBbo: undefined,
        });
        outcomes.push(outcome);
        if (!outcome.placed) {
          if (outcome.reason.startsWith('POST_ONLY_REJECTED')) {
            try {
              const ph = createMissedFillPhantomFromSignal({
                signal: sig,
                mode: config.executionMode,
                bybitEnv: envScope,
                gateKey: 'EXEC_POSTONLY_REJECTED',
                detail: outcome.reason,
                config,
                nowMs,
              });
              if (ph) {
                this.store.insertPhantomTradesBatch([ph]);
              }
            } catch {
              // Counterfactual attribution is strictly observational
            }
          } else if (
            /IOC_CANCELLED_UNFILLED|ENTRY_DRIFT_TOWARD_SL|IOC_SLIPPAGE_CAP_EXCEEDED|BYBIT_ORDER_REJECTED/i.test(
              outcome.reason
            )
          ) {
            executionBlocked.push({
              signal: sig,
              reason: `EXEC_REJECT (${sig.symbol}, ${sleeve}): ${outcome.reason}`,
            });
          } else if (
            /minQty|minNotional|free margin|qty\s+0|below\s+min|Insufficient\s+free/i.test(
              outcome.reason
            )
          ) {
            const sizingMsg = `SIZING_REJECT (${sig.symbol}, ${sleeve}): ${outcome.reason}`;
            warnings.push(sizingMsg);
            executionBlocked.push({ signal: sig, reason: sizingMsg });
          }
        }
        if (outcome.placed && outcome.order) {
          ordersPlaced.push(outcome.order);
          if (typeof remainingAvailableBalanceUsd === 'number') {
            // [P1-LF-02] Deduct exact sizing requiredMarginUsd (incorporates instrument.maxLeverage)
            const openMarginEstimate =
              typeof outcome.requiredMarginUsd === 'number' &&
              Number.isFinite(outcome.requiredMarginUsd) &&
              outcome.requiredMarginUsd > 0
                ? outcome.requiredMarginUsd
                : ((outcome.order.qty * outcome.order.limitPrice) /
                    computeZeroLiqLeverage(Math.max(0.1, outcome.order.slDistPct))) *
                  1.005;
            remainingAvailableBalanceUsd = Math.max(
              0,
              remainingAvailableBalanceUsd - openMarginEstimate
            );
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Order placement error for ${sig.symbol}: ${msg}`);
        outcomes.push({
          signalId: sig.id,
          sleeve,
          symbol: sig.symbol,
          action: sig.action,
          placed: false,
          reason: `Placement error: ${msg}`,
        });
      }
    }

    return finalize();
  }

  /**
   * Strictly isolated, read-only counterfactual phantom trade tracker.
   * Never touches Bybit APIs and never throws into live execution paths.
   */
  private updateCounterfactualAttribution(params: {
    nowMs: number;
    config: RuntimeConfig;
    envScope?: BybitEnvironment;
    bars1hBySymbol: ReadonlyMap<string, readonly OhlcvBar[]>;
    freshSensorRejected: readonly PureSignalV7[];
    breadthBlocked: ReadonlyArray<{ signal: PureSignalV7; reason: string }>;
    executionBlocked: ReadonlyArray<{ signal: PureSignalV7; reason: string }>;
  }): void {
    try {
      const { nowMs, config, envScope, bars1hBySymbol } = params;
      const toInsert: PhantomTradeRecord[] = [];

      for (const sig of params.freshSensorRejected) {
        const ph = createPhantomFromSignal({
          signal: sig,
          reasons: sig.rejectReasons,
          mode: config.executionMode,
          bybitEnv: envScope,
          config,
          nowMs,
        });
        if (ph) toInsert.push(ph);
      }

      for (const item of params.breadthBlocked) {
        const ph = createPhantomFromSignal({
          signal: item.signal,
          reasons: [item.reason],
          mode: config.executionMode,
          bybitEnv: envScope,
          config,
          nowMs,
        });
        if (ph) toInsert.push(ph);
      }

      for (const item of params.executionBlocked) {
        const ph = createPhantomFromSignal({
          signal: item.signal,
          reasons: [item.reason],
          mode: config.executionMode,
          bybitEnv: envScope,
          config,
          nowMs,
        });
        if (ph) toInsert.push(ph);
      }

      if (toInsert.length > 0) {
        this.store.insertPhantomTradesBatch(toInsert);
      }

      const active = this.store.getActivePhantomTrades(config.executionMode, envScope, 400);
      const changed: PhantomTradeRecord[] = [];
      for (const phantom of active) {
        const bars = bars1hBySymbol.get(normalizeBybitSymbol(phantom.symbol));
        if (!bars || bars.length === 0) continue;
        const step = stepPhantomTrade(phantom, bars, nowMs);
        if (step.changed) {
          changed.push(step.updated);
        }
      }
      if (changed.length > 0) {
        this.store.updatePhantomTradesBatch(changed);
      }

      // 1-GB VPS daily housekeeping: fold settled phantom rows > 180d into per-sleeve rollups
      if (nowMs - this.lastPhantomPruneAtMs >= 24 * ONE_HOUR_MS) {
        this.lastPhantomPruneAtMs = nowMs;
        this.store.pruneOldPhantomTrades(nowMs - PHANTOM_PRUNE_AGE_MS, nowMs);
      }
    } catch {
      // Counterfactual attribution is strictly observational and must never disrupt scan/trading
    }
  }

  public async placeOneShotPostOnlyEntry(params: {
    signal: PureSignalV7;
    equityUsd: number;
    availableBalanceUsd?: number;
    nowMs?: number;
    config?: RuntimeConfig;
    instrumentOverrides?: ReadonlyMap<string, BybitInstrumentSpec>;
    postOnlyVerifyDelayMs?: number;
    marketVolRatio24v30d?: number;
    drawdownPct?: number;
    prefetchedBbo?: BybitTickerBbo;
  }): Promise<OrderPlacementOutcome> {
    return this.placeOneShotEntry({
      ...params,
      entryOrderType: 'POST_ONLY',
    });
  }

  public async placeOneShotEntry(params: {
    signal: PureSignalV7;
    equityUsd: number;
    availableBalanceUsd?: number;
    nowMs?: number;
    config?: RuntimeConfig;
    entryOrderType?: EntryOrderType;
    instrumentOverrides?: ReadonlyMap<string, BybitInstrumentSpec>;
    postOnlyVerifyDelayMs?: number;
    marketVolRatio24v30d?: number;
    drawdownPct?: number;
    prefetchedBbo?: BybitTickerBbo;
  }): Promise<OrderPlacementOutcome> {
    const { signal, equityUsd } = params;
    const sleeve: SleeveId = signal.sleeve ?? 'E1_PURE';
    const nowMs = params.nowMs ?? Date.now();
    const config = params.config ?? this.getConfig();
    const orderStyle: EntryOrderType =
      params.entryOrderType ?? resolveSleeveEntryOrderType(sleeve, config) ?? 'IOC_LIMIT';
    const envScope: BybitEnvironment | undefined =
      config.executionMode === 'AUTO_LIVE' ? config.bybitEnvironment : undefined;
    // [P1-LF-01] Strictly mode- and env-scoped orderLinkId (sh_/d_/t_/m_); never fall back to unscoped legacyLinkId!
    const baseOrderLinkId = buildScopedOrderLinkId(signal.id, config.executionMode, envScope);
    const verifyDelayMs = Math.max(0, params.postOnlyVerifyDelayMs ?? (orderStyle === 'IOC_LIMIT' ? 50 : 150));

    if (
      config.executionMode === 'AUTO_LIVE' &&
      !config.allowDevLiveTrading &&
      !config.liveExecutionPermitted &&
      !isLiveExecutionPermitted()
    ) {
      return {
        signalId: signal.id,
        sleeve,
        symbol: signal.symbol,
        action: signal.action,
        placed: false,
        reason: 'AUTO_LIVE blocked: live execution not permitted outside production without ALLOW_DEV_LIVE_TRADING=true',
      };
    }

    return this.symbolMutex.withLock(signal.symbol, async () => {
      if (
        this.store.getOrderByLinkId(baseOrderLinkId) ||
        this.store.getOrderBySignalId(signal.id, config.executionMode, envScope)
      ) {
        return {
          signalId: signal.id,
          sleeve,
          symbol: signal.symbol,
          action: signal.action,
          placed: false,
          reason: `Duplicate orderLinkId ${baseOrderLinkId}`,
        };
      }

      const currentOpen = this.store.getOpenPositions(config.executionMode, envScope);
      const currentPending = this.store.getPendingOrders(config.executionMode, envScope);
      const slotGuard = checkDualSleevePortfolioSlots({
        openPositions: currentOpen,
        pendingOrders: currentPending,
        symbol: signal.symbol,
        side: signal.action,
        sleeve,
        config,
      });
      if (!slotGuard.allowed) {
        return {
          signalId: signal.id,
          sleeve,
          symbol: signal.symbol,
          action: signal.action,
          placed: false,
          reason: slotGuard.reason ?? 'Portfolio slot guard blocked',
        };
      }

      const effectiveTimeStopHours =
        signal.timeStopHoursOverride ??
        (sleeve === 'S4B_XSEC' ? config.s4bTimeStopHours : config.timeStopHours);

      const instrument = await this.resolveInstrumentSpec(
        signal.symbol,
        params.instrumentOverrides
      );

      // NEW-01: Zero-parameter pre-delisting, non-Trading & isPreListing entry veto
      if (instrument.contractStatus !== undefined && instrument.contractStatus !== 'Trading') {
        return {
          signalId: signal.id,
          sleeve,
          symbol: signal.symbol,
          action: signal.action,
          placed: false,
          reason: `NEW-01_CONTRACT_NOT_TRADING: ${instrument.symbol} status=${instrument.contractStatus}`,
        };
      }
      if (instrument.isPreListing === true) {
        return {
          signalId: signal.id,
          sleeve,
          symbol: signal.symbol,
          action: signal.action,
          placed: false,
          reason: `NEW-01_PRE_LISTING_VETO: ${instrument.symbol} isPreListing=true`,
        };
      }
      if (
        typeof instrument.deliveryTimeMs === 'number' &&
        Number.isFinite(instrument.deliveryTimeMs) &&
        instrument.deliveryTimeMs > 0 &&
        instrument.deliveryTimeMs <= nowMs + effectiveTimeStopHours * ONE_HOUR_MS + 24 * ONE_HOUR_MS
      ) {
        return {
          signalId: signal.id,
          sleeve,
          symbol: signal.symbol,
          action: signal.action,
          placed: false,
          reason: `NEW-01_DELISTING_SOON_VETO: ${instrument.symbol} deliveryTime=${new Date(instrument.deliveryTimeMs).toISOString()}`,
        };
      }
      const tickSize = resolveTickSize(instrument, signal.entryPrice);
      const signalLimitPrice =
        orderStyle === 'POST_ONLY'
          ? roundLimitToMakerSide(signal.entryPrice, signal.action, tickSize)
          : roundToTick(signal.entryPrice, tickSize);
      const slPrice = roundToTick(signal.swing16SlPrice, tickSize);
      const origSlDist = Math.abs(signalLimitPrice - slPrice);

      const baseRiskPct = sleeve === 'S4B_XSEC' ? config.s4bRiskPct : config.riskPct;
      const dynRisk = computeDynamicRiskPct({
        baseRiskPct,
        maxRiskPct: config.maxRiskPct,
        volRatio24v30d: params.marketVolRatio24v30d,
        inverseVolEnabled: config.inverseVolEnabled,
        drawdownPct: params.drawdownPct,
        cppiMode: config.cppiMode,
      });

      // Baseline signal sizing: caps contract qty so adverse price drift NEVER inflates notional into a falling knife!
      const baseSignalSizing = computeOneShotSizing({
        equityUsd,
        riskPct: dynRisk.effectiveRiskPct,
        maxRiskPct: config.maxRiskPct,
        entryPrice: signalLimitPrice,
        slPrice,
        instrument,
        availableBalanceUsd: params.availableBalanceUsd,
      });

      if (!baseSignalSizing.ok) {
        return {
          signalId: signal.id,
          sleeve,
          symbol: signal.symbol,
          action: signal.action,
          placed: false,
          reason: baseSignalSizing.reason,
        };
      }

      let limitPrice = signalLimitPrice;
      let finalQty = baseSignalSizing.qty;
      let finalRiskUsd = baseSignalSizing.riskUsd;
      let finalSlDistPct = baseSignalSizing.slDistPct;
      let finalLeverage = baseSignalSizing.leverage;
      let finalRequiredMarginUsd = baseSignalSizing.requiredMarginUsd;

      let activeOrderLinkId = baseOrderLinkId;
      let bybitOrderId: string | null = null;
      let entrySpreadBps: number | null = null;
      const computeSpreadBps = (bid: number | undefined, ask: number | undefined): number | null => {
        if (
          typeof bid !== 'number' ||
          typeof ask !== 'number' ||
          !Number.isFinite(bid) ||
          !Number.isFinite(ask) ||
          bid <= 0 ||
          ask <= 0 ||
          ask < bid
        ) {
          return null;
        }
        const mid = (bid + ask) / 2;
        if (!(mid > 0)) return null;
        return Number((((ask - bid) / mid) * 10_000).toFixed(2));
      };

      // [P1-LF-02] Compute raw sizing without margin check first, cap qty to baseSignalSizing.qty,
      // then re-validate effectiveMinNotional and free margin on the capped notional & exact leverage.
      const recomputeCappedSizing = (candidatePrice: number) => {
        const raw = computeOneShotSizing({
          equityUsd,
          riskPct: dynRisk.effectiveRiskPct,
          maxRiskPct: config.maxRiskPct,
          entryPrice: candidatePrice,
          slPrice,
          instrument,
        });
        if (!raw.ok) return raw;
        // Cap qty at baseSignalSizing.qty so adverse drift toward SL never inflates contract size
        const cappedQty = Math.min(raw.qty, baseSignalSizing.qty);
        const actualRisk = Number((cappedQty * raw.slAbsDist).toFixed(4));
        if (cappedQty < instrument.minQty || actualRisk <= 0) {
          return { ok: false as const, reason: `Capped qty ${cappedQty} below minQty ${instrument.minQty}` };
        }
        const cappedNotionalUsd = Number((cappedQty * candidatePrice).toFixed(4));
        const effectiveMinNotional = Math.max(5.5, instrument.minNotionalUsd);
        if (cappedNotionalUsd < effectiveMinNotional) {
          return {
            ok: false as const,
            reason: `Capped notional $${cappedNotionalUsd.toFixed(2)} below minNotionalUsd $${effectiveMinNotional} for ${instrument.symbol}`,
          };
        }
        const cappedRequiredMarginUsd = Number(((cappedNotionalUsd / raw.leverage) * 1.005).toFixed(4));
        if (
          typeof params.availableBalanceUsd === 'number' &&
          Number.isFinite(params.availableBalanceUsd) &&
          params.availableBalanceUsd >= 0 &&
          cappedRequiredMarginUsd > params.availableBalanceUsd
        ) {
          return {
            ok: false as const,
            reason: `Insufficient free margin for capped size: need $${cappedRequiredMarginUsd.toFixed(2)}, available $${params.availableBalanceUsd.toFixed(2)} (lev=${raw.leverage}x)`,
          };
        }
        return {
          ...raw,
          qty: cappedQty,
          riskUsd: actualRisk,
          notionalUsd: cappedNotionalUsd,
          requiredMarginUsd: cappedRequiredMarginUsd,
        };
      };

      const clearLiveIntentIfAny = () => {
        if (config.executionMode === 'AUTO_LIVE') {
          this.store.deletePlacementIntent(signal.symbol, 'AUTO_LIVE', config.bybitEnvironment);
        }
      };

      if (config.executionMode === 'AUTO_LIVE') {
        if (orderStyle === 'IOC_LIMIT') {
          let bboBid: number | undefined;
          let bboAsk: number | undefined;
          try {
            const bbo = params.prefetchedBbo ?? (await this.client.getTickerBbo(signal.symbol));
            if (bbo) {
              bboBid = bbo.bid1Price;
              bboAsk = bbo.ask1Price;
              entrySpreadBps = computeSpreadBps(bbo.bid1Price, bbo.ask1Price);
            }
          } catch {
            // Proceed with signal-anchored slippage cap if public ticker transiently unavailable
          }

          const iocRes = computeBoundedIocLimitPrice({
            signalEntryPrice: signal.entryPrice,
            slPrice,
            side: signal.action,
            tickSize,
            bid1Price: bboBid,
            ask1Price: bboAsk,
            maxEntrySlippageBps: config.maxEntrySlippageBps,
          });
          if (!iocRes.ok) {
            return {
              signalId: signal.id,
              sleeve,
              symbol: signal.symbol,
              action: signal.action,
              placed: false,
              reason: iocRes.reason,
            };
          }
          limitPrice = iocRes.limitPrice;

          const sized = recomputeCappedSizing(limitPrice);
          if (!sized.ok) {
            return {
              signalId: signal.id,
              sleeve,
              symbol: signal.symbol,
              action: signal.action,
              placed: false,
              reason: sized.reason,
            };
          }
          finalQty = sized.qty;
          finalRiskUsd = sized.riskUsd;
          finalSlDistPct = sized.slDistPct;
          finalLeverage = sized.leverage;
          finalRequiredMarginUsd = sized.requiredMarginUsd;

          await ensureIsolatedMarginFailClosed(this.client, signal.symbol, finalLeverage);
          await this.client.setLeverage(signal.symbol, finalLeverage);

          // P0-01 Intent/Placement Barrier: persist symbol intent BEFORE exchange request so concurrent
          // reconcileAutoLive never false-flags an instant fill as an unknown foreign-bot position!
          this.store.upsertPlacementIntent({
            symbol: signal.symbol,
            mode: 'AUTO_LIVE',
            bybitEnv: config.bybitEnvironment,
            orderLinkId: activeOrderLinkId,
            createdAtMs: nowMs,
          });

          try {
            const placed = await this.client.placeEntryOrder({
              symbol: signal.symbol,
              side: signal.action === 'LONG' ? 'Buy' : 'Sell',
              qty: formatFixedDecimal(finalQty, instrument.qtyStep),
              price: formatFixedDecimal(limitPrice, tickSize),
              timeInForce: 'IOC',
              orderLinkId: activeOrderLinkId,
              stopLoss: formatFixedDecimal(slPrice, tickSize),
              positionIdx: 0,
            });
            bybitOrderId = placed.orderId || null;
            this.onExchangeWrite?.();
          } catch (err) {
            if (err instanceof BybitApiError && err.retCode === 110072) {
              // BUG-01: 110072 proves orderLinkId EXISTS on Bybit; keep intent on transient miss!
              const existingActive = await this.client
                .getOpenOrders(signal.symbol, {
                  openOnly: 0,
                  orderLinkId: activeOrderLinkId,
                })
                .catch(() => []);
              const matched =
                existingActive.find((o) => o.orderLinkId === activeOrderLinkId) ??
                (
                  await this.client
                    .getOpenOrders(signal.symbol, {
                      openOnly: 1,
                      orderLinkId: activeOrderLinkId,
                    })
                    .catch(() => [])
                ).find((o) => o.orderLinkId === activeOrderLinkId);
              if (matched) {
                bybitOrderId = matched.orderId || null;
                this.onExchangeWrite?.();
              } else {
                throw err;
              }
            } else {
              if (err instanceof BybitApiError) {
                clearLiveIntentIfAny();
              }
              throw err;
            }
          }

          if (verifyDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, verifyDelayMs));
          }
          try {
            const statusList = await this.client.getOpenOrders(signal.symbol, {
              openOnly: 1,
              orderLinkId: activeOrderLinkId,
            });
            const statusItem = statusList.find(
              (o) =>
                o.orderLinkId === activeOrderLinkId ||
                (bybitOrderId !== null && o.orderId === bybitOrderId)
            );
            if (
              statusItem &&
              statusItem.cumExecQty <= 0 &&
              (statusItem.orderStatus === 'Cancelled' || statusItem.orderStatus === 'Rejected')
            ) {
              clearLiveIntentIfAny();
              const reasonCode = statusItem.rejectReason || 'IOC_UNFILLED_WITHIN_SLIPPAGE_CAP';
              return {
                signalId: signal.id,
                sleeve,
                symbol: signal.symbol,
                action: signal.action,
                placed: false,
                reason: `IOC_CANCELLED_UNFILLED (${reasonCode})`,
              };
            }
          } catch {
            // Best-effort immediate check; reconciler tracks live position
          }
        } else {
          // POST_ONLY entry mode with BBO Maker-Clamp + up to 2 volatile-market reprices
          const maxPostOnlyAttempts = 3;
          let lastPreparedLeverage = 0;
          let marginEnsured = false;

          for (let attempt = 0; attempt < maxPostOnlyAttempts; attempt++) {
            try {
              const bbo =
                attempt === 0 && params.prefetchedBbo
                  ? params.prefetchedBbo
                  : await this.client.getTickerBbo(signal.symbol);
              if (bbo) {
                entrySpreadBps = computeSpreadBps(bbo.bid1Price, bbo.ask1Price);
                const clamped = clampPostOnlyLimitToBbo({
                  signalLimitPrice,
                  slPrice,
                  side: signal.action,
                  tickSize,
                  bid1Price: bbo.bid1Price,
                  ask1Price: bbo.ask1Price,
                  // OPT-05: Preserve FIFO queue priority on Retry #1 before stepping 1 tick back on Retry #2
                  extraMakerTicks: attempt <= 1 ? 0 : attempt - 1,
                });
                if (!clamped.ok) {
                  clearLiveIntentIfAny();
                  return {
                    signalId: signal.id,
                    sleeve,
                    symbol: signal.symbol,
                    action: signal.action,
                    placed: false,
                    reason: clamped.reason,
                  };
                }
                limitPrice = clamped.limitPrice;
              }
            } catch {
              // Keep current limitPrice if public ticker lookup fails transiently
            }

            const sized = recomputeCappedSizing(limitPrice);
            if (!sized.ok) {
              clearLiveIntentIfAny();
              return {
                signalId: signal.id,
                sleeve,
                symbol: signal.symbol,
                action: signal.action,
                placed: false,
                reason: sized.reason,
              };
            }
            finalQty = sized.qty;
            finalRiskUsd = sized.riskUsd;
            finalSlDistPct = sized.slDistPct;
            finalLeverage = sized.leverage;
            finalRequiredMarginUsd = sized.requiredMarginUsd;

            if (!marginEnsured) {
              await ensureIsolatedMarginFailClosed(this.client, signal.symbol, finalLeverage);
              marginEnsured = true;
            }
            if (finalLeverage !== lastPreparedLeverage) {
              await this.client.setLeverage(signal.symbol, finalLeverage);
              lastPreparedLeverage = finalLeverage;
            }

            activeOrderLinkId = buildScopedOrderLinkId(
              signal.id,
              config.executionMode,
              envScope,
              attempt
            );

            // P0-01 Intent/Placement Barrier before exchange call
            this.store.upsertPlacementIntent({
              symbol: signal.symbol,
              mode: 'AUTO_LIVE',
              bybitEnv: config.bybitEnvironment,
              orderLinkId: activeOrderLinkId,
              createdAtMs: nowMs,
            });

            let postOnlyRejected = false;
            let rejectReasonText = '';
            try {
              const placed = await this.client.placePostOnlyLimitOrder({
                symbol: signal.symbol,
                side: signal.action === 'LONG' ? 'Buy' : 'Sell',
                qty: formatFixedDecimal(finalQty, instrument.qtyStep),
                price: formatFixedDecimal(limitPrice, tickSize),
                orderLinkId: activeOrderLinkId,
                stopLoss: formatFixedDecimal(slPrice, tickSize),
                positionIdx: 0,
              });
              bybitOrderId = placed.orderId || null;
              this.onExchangeWrite?.();
            } catch (err) {
              if (err instanceof BybitApiError && err.retCode === 110072) {
                // BUG-01: Never delete intent when 110072 proved orderLinkId exists on Bybit!
                const existingOnExchange = await this.client
                  .getOpenOrders(signal.symbol, {
                    openOnly: 0,
                    orderLinkId: activeOrderLinkId,
                  })
                  .catch(() => []);
                const matched =
                  existingOnExchange.find((o) => o.orderLinkId === activeOrderLinkId) ??
                  (
                    await this.client
                      .getOpenOrders(signal.symbol, {
                        openOnly: 1,
                        orderLinkId: activeOrderLinkId,
                      })
                      .catch(() => [])
                  ).find((o) => o.orderLinkId === activeOrderLinkId);
                if (matched) {
                  bybitOrderId = matched.orderId || null;
                  this.onExchangeWrite?.();
                } else {
                  throw err;
                }
              } else if (
                err instanceof BybitApiError &&
                (err.retCode === 170070 || /PostOnly/i.test(err.retMsg))
              ) {
                // OPT-05: Catch synchronous PostOnly rejection (e.g. 170070) inside retry loop
                postOnlyRejected = true;
                rejectReasonText = `${err.retCode}:${err.retMsg}`;
                this.onExchangeWrite?.();
              } else {
                if (err instanceof BybitApiError) {
                  clearLiveIntentIfAny();
                }
                throw err;
              }
            }

            if (!postOnlyRejected) {
              if (verifyDelayMs > 0) {
                await new Promise((resolve) => setTimeout(resolve, verifyDelayMs));
              }
              try {
                const statusList = await this.client.getOpenOrders(signal.symbol, {
                  openOnly: 1,
                  orderLinkId: activeOrderLinkId,
                });
                const statusItem = statusList.find(
                  (o) =>
                    o.orderLinkId === activeOrderLinkId ||
                    (bybitOrderId !== null && o.orderId === bybitOrderId)
                );
                if (
                  statusItem &&
                  statusItem.cumExecQty <= 0 &&
                  (statusItem.orderStatus === 'Cancelled' || statusItem.orderStatus === 'Rejected')
                ) {
                  rejectReasonText = statusItem.rejectReason || statusItem.orderStatus;
                  if (statusItem.rejectReason === 'EC_PostOnlyWillTakeLiquidity') {
                    postOnlyRejected = true;
                    this.onExchangeWrite?.();
                  } else {
                    // Immediate exchange rejection (e.g. EC_InsufficientBalance) -> do NOT insert ghost PENDING_LIMIT!
                    clearLiveIntentIfAny();
                    this.onExchangeWrite?.();
                    return {
                      signalId: signal.id,
                      sleeve,
                      symbol: signal.symbol,
                      action: signal.action,
                      placed: false,
                      reason: `BYBIT_ORDER_REJECTED (${rejectReasonText})`,
                    };
                  }
                }
              } catch {
                // Best-effort verification; reconciler handles subsequent tracking
              }
            }

            if (!postOnlyRejected) {
              break;
            }

            if (attempt === maxPostOnlyAttempts - 1) {
              clearLiveIntentIfAny();
              return {
                signalId: signal.id,
                sleeve,
                symbol: signal.symbol,
                action: signal.action,
                placed: false,
                reason: `POST_ONLY_REJECTED_AFTER_${maxPostOnlyAttempts}_ATTEMPTS (${rejectReasonText})`,
              };
            }
          }
        }
      }

      const effectiveTrailR =
        signal.trailROverride ?? (sleeve === 'S4B_XSEC' ? config.s4bTrailR : config.trailR);
      const effectiveActivationR =
        signal.activationROverride ??
        (sleeve === 'S4B_XSEC' ? config.s4bActivationR : config.activationR);
      const effectiveLimitTtlMs =
        signal.limitTtlMsOverride ??
        (sleeve === 'S4B_XSEC' ? config.s4bLimitTtlMs : config.limitTtlMs);

      // Preserve structural Swing16 / ATR Chandelier distances (never shrink Chandelier on adverse entry drift!)
      const structuralSlDist = origSlDist > 0 ? origSlDist : Math.abs(limitPrice - slPrice);
      const trailingStopDist = roundToTick(effectiveTrailR * structuralSlDist, tickSize);
      const activationPrice = roundToTick(
        signal.action === 'LONG'
          ? limitPrice + effectiveActivationR * structuralSlDist
          : limitPrice - effectiveActivationR * structuralSlDist,
        tickSize
      );

      const order: OrderRecord = {
        id: `ord_${activeOrderLinkId}`,
        orderLinkId: activeOrderLinkId,
        bybitOrderId,
        signalId: signal.id,
        sleeve,
        symbol: signal.symbol,
        side: signal.action,
        qty: finalQty,
        limitPrice,
        slPrice,
        trailingStopDist,
        activationPrice,
        trailR: effectiveTrailR,
        activationR: effectiveActivationR,
        limitTtlMs: effectiveLimitTtlMs,
        timeStopHours: effectiveTimeStopHours,
        riskUsd: finalRiskUsd,
        slDistPct: finalSlDistPct,
        mode: config.executionMode,
        bybitEnv: config.executionMode === 'AUTO_LIVE' ? config.bybitEnvironment : 'ALL',
        status: 'PENDING_LIMIT',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        filledAtMs: null,
        fillPrice: null,
        cancelReason: null,
        entryOrderType: orderStyle,
        entrySpreadBps,
        signalEntryTsMs: signal.entryTsMs,
      };

      this.store.insertOrderAndClearIntent(order);

      return {
        signalId: signal.id,
        sleeve,
        symbol: signal.symbol,
        action: signal.action,
        placed: true,
        reason: `Placed ${config.executionMode} ${orderStyle} (${sleeve}) @ ${formatFixedDecimal(limitPrice, tickSize)} (qty=${formatFixedDecimal(finalQty, instrument.qtyStep)}, risk=$${finalRiskUsd})`,
        order,
        requiredMarginUsd: finalRequiredMarginUsd,
      };
    });
  }
}
