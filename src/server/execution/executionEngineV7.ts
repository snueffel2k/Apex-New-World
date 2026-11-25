import type {
  BreadthMode,
  BreadthSnapshot,
  BybitInstrumentSpec,
  MacroEventEntry,
  MacroStandDownStatus,
  OhlcvBar,
  OrderRecord,
  PositionRecord,
  PureSignalV7,
  RuntimeConfig,
  SignalDirection,
} from '../../shared/types.ts';
import { isLiveExecutionPermitted } from '../config/runtimeConfig.ts';
import { APEX_V7_UNIVERSE, getInstrumentMinSpec, normalizeBybitSymbol } from '../config/universe.ts';
import { SqliteStoreV7 } from '../db/sqliteStoreV7.ts';
import { computeCausalBreadthSnapshot, passesBreadthGate } from '../quant/breadthEngine.ts';
import { evaluateMacroStandDown } from '../quant/macroStandDown.ts';
import { FOUR_HOUR_MS, ONE_HOUR_MS, scanPureSensorV7 } from '../quant/pureSensorV7.ts';
import { BybitApiError, type BybitV5Client } from './bybitV5Client.ts';
import {
  assertNeverWidenSl,
  buildV7OrderLinkId,
  checkForeignBotCollision,
  computeOneShotSizing,
  computeZeroLiqLeverage,
  ensureIsolatedMarginFailClosed,
  evaluateSafe04,
  formatFixedDecimal,
  roundToTick,
  SymbolOrderMutex,
} from './safetyKernel.ts';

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
  instrumentOverrides?: ReadonlyMap<string, BybitInstrumentSpec>;
  macroEvents?: readonly MacroEventEntry[];
  /** Signals with entryTsMs within this window of nowMs are eligible for execution (default 75m). */
  entryFreshnessMs?: number;
}

export interface OrderPlacementOutcome {
  signalId: string;
  symbol: string;
  action: SignalDirection;
  placed: boolean;
  reason: string;
  order?: OrderRecord;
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

function decimalsForStep(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 8;
  const s = step.toString().toLowerCase();
  if (s.includes('e-')) {
    const exp = Number(s.split('e-')[1]);
    return Number.isFinite(exp) ? exp : 8;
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
 * - SHORT: `max(signalLimitPrice, ask1Price + extraMakerTicks * tickSize)` (only improves entry upwards)
 * - LONG:  `min(signalLimitPrice, bid1Price - extraMakerTicks * tickSize)` (only improves entry downwards)
 * Rejects if price drifted too far toward SL (> 50% of original SL distance consumed, or < 1.0% SL remaining).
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
    if (consumedFrac > maxDriftFrac || remainingSlPct < minSlPct) {
      return {
        ok: false,
        reason: `ENTRY_DRIFT_TOWARD_SL: price drifted ${(consumedFrac * 100).toFixed(1)}% toward SL (remaining SL ${remainingSlPct.toFixed(2)}%)`,
      };
    }
  }

  return { ok: true, limitPrice: target, clampedToBbo };
}

export function filterClosedBars(
  bars: readonly OhlcvBar[],
  intervalMs: number,
  nowMs: number
): OhlcvBar[] {
  return bars.filter((b) => b.open_time + intervalMs <= nowMs);
}

/**
 * Deterministic Ranker:
 * (1) breadthAlignedShare desc -> (2) |wt1| depth desc -> (3) 30d dollar volume desc -> (4) symbol asc.
 */
export function rankCandidates(
  candidates: readonly PureSignalV7[],
  breadth: BreadthSnapshot,
  breadthMode: BreadthMode = breadth.mode
): RankedCandidate[] {
  const mapped: RankedCandidate[] = candidates.map((signal) => ({
    signal,
    breadthAlignedShare: passesBreadthGate(breadth, signal.action, breadthMode).alignedShare,
    absWt1: Math.abs(signal.wt1),
    volume30dUsd: signal.volume30dUsd,
  }));

  mapped.sort((a, b) => {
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
 * Atomic Bybit Hardware Chandelier (1.4R):
 * Single `/v5/position/trading-stop` call setting:
 * - stopLoss = entry ∓ 1.0 * slAbsDist (MarkPrice), never widening existing tighter SL
 * - activePrice = entry ± 0.4 * slAbsDist (omitted if markPrice has already crossed activePrice so Bybit activates immediately instead of rejecting 10001)
 * - trailingStop = 1.4 * slAbsDist
 */
export async function attachHardwareChandelier(params: {
  client: Pick<BybitV5Client, 'setTradingStop'>;
  symbol: string;
  side: SignalDirection;
  entryPrice: number;
  slPrice: number;
  markPrice?: number;
  tickSize: number;
  trailR?: number;
  activationR?: number;
  currentSl?: number | null;
  positionIdx?: number;
}): Promise<ChandelierAttachmentResult> {
  const trailR = params.trailR ?? 1.4;
  const activationR = params.activationR ?? 0.4;
  const slAbsDist = Math.abs(params.entryPrice - params.slPrice);
  const markPrice = params.markPrice ?? params.entryPrice;

  const rawSl =
    params.side === 'LONG' ? params.entryPrice - slAbsDist : params.entryPrice + slAbsDist;
  const candidateActivePrice = roundToTick(
    params.side === 'LONG'
      ? params.entryPrice + activationR * slAbsDist
      : params.entryPrice - activationR * slAbsDist,
    params.tickSize
  );
  const trailingStop = roundToTick(trailR * slAbsDist, params.tickSize);

  // Check if markPrice has already passed activation price; if so, omit activePrice so Bybit activates trailing immediately
  const activePricePassed =
    params.side === 'LONG'
      ? markPrice >= candidateActivePrice - 1e-12
      : markPrice <= candidateActivePrice + 1e-12;
  const effectiveActivePrice: number | null = activePricePassed ? null : candidateActivePrice;

  let stopLoss = roundToTick(rawSl, params.tickSize);
  try {
    // If an existing SL on exchange is already tighter than rawSl, preserve the tighter SL rather than widening
    const targetSl =
      params.currentSl !== null &&
      params.currentSl !== undefined &&
      params.currentSl > 0 &&
      (params.side === 'LONG' ? params.currentSl > rawSl : params.currentSl < rawSl)
        ? params.currentSl
        : rawSl;

    stopLoss = assertNeverWidenSl({
      side: params.side,
      currentSl: params.currentSl ?? null,
      newSl: targetSl,
      markPrice,
      tickSize: params.tickSize,
    });

    const res = await params.client.setTradingStop({
      symbol: params.symbol,
      stopLoss: formatFixedDecimal(stopLoss, params.tickSize),
      ...(effectiveActivePrice !== null
        ? { activePrice: formatFixedDecimal(effectiveActivePrice, params.tickSize) }
        : {}),
      trailingStop: formatFixedDecimal(trailingStop, params.tickSize),
      slTriggerBy: 'MarkPrice',
      positionIdx: params.positionIdx ?? 0,
    });
    return {
      ok: res.retCode === 0 || res.retCode === 34040,
      stopLoss,
      activePrice: effectiveActivePrice,
      trailingStop,
      retCode: res.retCode,
      retMsg: res.retMsg,
    };
  } catch (err) {
    return {
      ok: false,
      stopLoss,
      activePrice: effectiveActivePrice,
      trailingStop,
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
  private readonly onAlert?: (params: {
    title: string;
    message: string;
    priority?: 'min' | 'low' | 'default' | 'high' | 'urgent';
    tags?: string[];
  }) => void;
  private scanInFlightPromise: Promise<ScanCycleResult> | null = null;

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
  }) {
    this.store = deps.store;
    this.client = deps.client;
    this.getConfig = deps.getConfig;
    this.symbolMutex = deps.symbolMutex ?? new SymbolOrderMutex();
    this.onAlert = deps.onAlert;
  }

  public getSymbolMutex(): SymbolOrderMutex {
    return this.symbolMutex;
  }

  public isScanInFlight(): boolean {
    return this.scanInFlightPromise !== null;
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
    if (typeof stored === 'number' && Number.isFinite(stored) && stored > 0) {
      return stored;
    }
    this.store.setKv('shadow_equity_usd', config.shadowEquityUsd);
    return config.shadowEquityUsd;
  }

  public async runHourlyScanCycle(options: ScanCycleOptions = {}): Promise<ScanCycleResult> {
    if (this.scanInFlightPromise) {
      return this.scanInFlightPromise;
    }

    const promise = this.runHourlyScanCycleInner(options);
    this.scanInFlightPromise = promise;
    try {
      return await promise;
    } finally {
      this.scanInFlightPromise = null;
    }
  }

  private async runHourlyScanCycleInner(options: ScanCycleOptions = {}): Promise<ScanCycleResult> {
    const nowMs = options.nowMs ?? Date.now();
    const config = this.getConfig();
    const symbols = (options.symbols ?? APEX_V7_UNIVERSE).map(normalizeBybitSymbol);
    const concurrency = Math.max(1, options.concurrency ?? 8);
    const executeEntries = options.executeEntries ?? true;
    const entryFreshnessMs = options.entryFreshnessMs ?? 75 * 60_000;
    const warnings: string[] = [];

    const bars1hBySymbol = new Map<string, OhlcvBar[]>();
    const bars4hBySymbol = new Map<string, OhlcvBar[]>();

    await mapWithConcurrency(symbols, concurrency, async (symbol) => {
      try {
        const raw1h =
          options.bars1hBySymbol?.get(symbol) ?? (await this.client.getKlines(symbol, '60', 1000));
        const raw4h =
          options.bars4hBySymbol?.get(symbol) ?? (await this.client.getKlines(symbol, '240', 250));
        const closed1h = filterClosedBars(raw1h, ONE_HOUR_MS, nowMs);
        const closed4h = filterClosedBars(raw4h, FOUR_HOUR_MS, nowMs);
        if (closed1h.length > 0) bars1hBySymbol.set(symbol, closed1h);
        if (closed4h.length > 0) bars4hBySymbol.set(symbol, closed4h);
      } catch (err) {
        warnings.push(
          `Kline fetch failed for ${symbol}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    });

    const breadth = computeCausalBreadthSnapshot(bars1hBySymbol, undefined, config.breadthMode);
    this.store.saveBreadthSnapshot(breadth);

    const macroStandDown = evaluateMacroStandDown(nowMs, options.macroEvents);
    if (macroStandDown.scheduleExpired || macroStandDown.scheduleExpiringSoon) {
      warnings.push(macroStandDown.reason);
    }

    const allSignals: PureSignalV7[] = [];

    for (const symbol of symbols) {
      const ltfBars = bars1hBySymbol.get(symbol);
      const htfBars = bars4hBySymbol.get(symbol);
      if (!ltfBars || !htfBars || ltfBars.length === 0) continue;

      const found = scanPureSensorV7({
        symbol,
        ltfBars,
        htfBars,
        options: {
          htfSuperTrendFactor: config.htfSuperTrendFactor,
          htfSuperTrendAtrPeriod: config.htfSuperTrendAtrPeriod,
          htfAdxThreshold: config.htfAdxThreshold,
          wt1Threshold: config.wt1Threshold,
          includeRejected: true,
        },
      });
      for (const sig of found) {
        allSignals.push(sig);
      }
    }

    this.store.upsertSignalsBatch(allSignals, nowMs);
    this.store.setKv('last_scan_at_ms', nowMs, nowMs);

    allSignals.sort((a, b) => b.entryTsMs - a.entryTsMs || a.symbol.localeCompare(b.symbol));

    const freshSignals = allSignals.filter(
      (sig) =>
        sig.passesE1Pure &&
        sig.entryTsMs >= nowMs - entryFreshnessMs &&
        sig.entryTsMs <= nowMs
    );

    const breadthEligible = freshSignals.filter(
      (sig) => passesBreadthGate(breadth, sig.action, config.breadthMode).passes
    );
    const rankedCandidates = rankCandidates(breadthEligible, breadth, config.breadthMode);

    const ordersPlaced: OrderRecord[] = [];
    const outcomes: OrderPlacementOutcome[] = [];

    if (!executeEntries || rankedCandidates.length === 0) {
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
    }

    if (macroStandDown.active) {
      warnings.push(macroStandDown.reason);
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
    }

    const killState = this.store.getKillSwitchState();
    if (killState.halted) {
      warnings.push(`Kill-switch active: ${killState.reason ?? 'halted'}`);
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
    }

    let equityUsd = this.resolveShadowEquityUsd(config);
    let availableBalanceUsd: number | undefined;

    if (config.executionMode === 'AUTO_LIVE') {
      if (!config.allowDevLiveTrading && !config.liveExecutionPermitted && !isLiveExecutionPermitted()) {
        warnings.push(
          'AUTO_LIVE blocked: live execution is not permitted outside production without ALLOW_DEV_LIVE_TRADING=true'
        );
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
      }

      try {
        const wallet = await this.client.getWalletBalance('USDT');
        equityUsd = wallet.totalEquityUsd;
        availableBalanceUsd = wallet.availableBalanceUsd;
      } catch (err) {
        const msg = `AUTO_LIVE wallet fetch failed: ${err instanceof Error ? err.message : String(err)}`;
        warnings.push(msg);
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
      }

      if (!Number.isFinite(equityUsd) || equityUsd <= 0) {
        warnings.push(
          `AUTO_LIVE skipped: invalid or zero wallet equity (${equityUsd}); SAFE-04 drawdown check skipped to avoid false kill-switch`
        );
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
      }
    }

    this.store.setPeakEquityUsd(equityUsd, config.executionMode);
    const peakEquityUsd = this.store.getPeakEquityUsd(config.executionMode) ?? equityUsd;
    const cbResetAtMs = this.store.getCircuitBreakerResetAtMs(config.executionMode);

    const closed24h = this.store
      .getClosedPositionsSince(nowMs - 24 * 3600_000, config.executionMode)
      .filter((p) => p.trueR !== null && p.closedAtMs !== null)
      .map((p) => ({ trueR: p.trueR as number, closedAtMs: p.closedAtMs as number }));

    const safe04 = evaluateSafe04({
      closedTrades24h: closed24h,
      nowMs,
      peakEquityUsd,
      currentEquityUsd: equityUsd,
      rolling24hLossCapR: config.rolling24hLossCapR,
      maxEquityDdPct: config.maxEquityDdPct,
      circuitBreakerResetAtMs: cbResetAtMs,
    });
    if (safe04.safeModeHalted) {
      this.store.setKillSwitchState(true, safe04.haltReason, nowMs);
      warnings.push(safe04.haltReason ?? 'SAFE-04 halted');
      this.onAlert?.({
        title: `Apex v7 SAFE-04 HALT (${config.executionMode})`,
        message: safe04.haltReason ?? 'SAFE-04 halted trading',
        priority: 'urgent',
        tags: ['rotating_light'],
      });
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
    }

    if (config.executionMode === 'AUTO_LIVE') {
      try {
        const [liveOrders, livePositions] = await Promise.all([
          this.client.getOpenOrders(),
          this.client.getPositions(),
        ]);
        const knownSymbols = new Set([
          ...this.store.getOpenPositions('AUTO_LIVE').map((p) => normalizeBybitSymbol(p.symbol)),
          ...this.store.getPendingOrders('AUTO_LIVE').map((o) => normalizeBybitSymbol(o.symbol)),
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
        }
      } catch (err) {
        warnings.push(
          `AUTO_LIVE collision pre-check failed: ${err instanceof Error ? err.message : String(err)}`
        );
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
      }
    }

    let remainingAvailableBalanceUsd = availableBalanceUsd;

    for (const candidate of rankedCandidates) {
      const sig = candidate.signal;
      const orderLinkId = buildV7OrderLinkId(sig.id);
      if (this.store.getOrderByLinkId(orderLinkId) || this.store.getOrderBySignalId(sig.id)) {
        outcomes.push({
          signalId: sig.id,
          symbol: sig.symbol,
          action: sig.action,
          placed: false,
          reason: `Duplicate order for signal ${sig.id}`,
        });
        continue;
      }

      const openPositions = this.store.getOpenPositions(config.executionMode);
      const pendingOrders = this.store.getPendingOrders(config.executionMode);
      const slotCheck = checkPortfolioSlots(
        openPositions,
        pendingOrders,
        sig.symbol,
        sig.action,
        config.maxOpenSlots,
        config.maxSameDir
      );
      if (!slotCheck.allowed) {
        outcomes.push({
          signalId: sig.id,
          symbol: sig.symbol,
          action: sig.action,
          placed: false,
          reason: slotCheck.reason ?? 'Portfolio slot guard blocked',
        });
        continue;
      }

      try {
        const outcome = await this.placeOneShotPostOnlyEntry({
          signal: sig,
          equityUsd,
          availableBalanceUsd: remainingAvailableBalanceUsd,
          nowMs,
          config,
          instrumentOverrides: options.instrumentOverrides,
        });
        outcomes.push(outcome);
        if (outcome.placed && outcome.order) {
          ordersPlaced.push(outcome.order);
          if (typeof remainingAvailableBalanceUsd === 'number') {
            const estLev = computeZeroLiqLeverage(Math.max(0.1, outcome.order.slDistPct));
            const openMarginEstimate =
              ((outcome.order.qty * outcome.order.limitPrice) / estLev) * 1.005;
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
          symbol: sig.symbol,
          action: sig.action,
          placed: false,
          reason: `Placement error: ${msg}`,
        });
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
  }

  public async placeOneShotPostOnlyEntry(params: {
    signal: PureSignalV7;
    equityUsd: number;
    availableBalanceUsd?: number;
    nowMs?: number;
    config?: RuntimeConfig;
    instrumentOverrides?: ReadonlyMap<string, BybitInstrumentSpec>;
    postOnlyVerifyDelayMs?: number;
  }): Promise<OrderPlacementOutcome> {
    const { signal, equityUsd } = params;
    const nowMs = params.nowMs ?? Date.now();
    const config = params.config ?? this.getConfig();
    const baseOrderLinkId = buildV7OrderLinkId(signal.id);
    const verifyDelayMs = Math.max(0, params.postOnlyVerifyDelayMs ?? 150);

    if (
      config.executionMode === 'AUTO_LIVE' &&
      !config.allowDevLiveTrading &&
      !config.liveExecutionPermitted &&
      !isLiveExecutionPermitted()
    ) {
      return {
        signalId: signal.id,
        symbol: signal.symbol,
        action: signal.action,
        placed: false,
        reason: 'AUTO_LIVE blocked: live execution not permitted outside production without ALLOW_DEV_LIVE_TRADING=true',
      };
    }

    return this.symbolMutex.withLock(signal.symbol, async () => {
      if (this.store.getOrderByLinkId(baseOrderLinkId) || this.store.getOrderBySignalId(signal.id)) {
        return {
          signalId: signal.id,
          symbol: signal.symbol,
          action: signal.action,
          placed: false,
          reason: `Duplicate orderLinkId ${baseOrderLinkId}`,
        };
      }

      const instrument = await this.resolveInstrumentSpec(
        signal.symbol,
        params.instrumentOverrides
      );
      const tickSize = resolveTickSize(instrument, signal.entryPrice);
      const signalLimitPrice = roundLimitToMakerSide(signal.entryPrice, signal.action, tickSize);
      const slPrice = roundToTick(signal.swing16SlPrice, tickSize);

      let limitPrice = signalLimitPrice;
      let sizing = computeOneShotSizing({
        equityUsd,
        riskPct: config.riskPct,
        maxRiskPct: config.maxRiskPct,
        entryPrice: limitPrice,
        slPrice,
        instrument,
        availableBalanceUsd: params.availableBalanceUsd,
      });

      if (!sizing.ok) {
        return {
          signalId: signal.id,
          symbol: signal.symbol,
          action: signal.action,
          placed: false,
          reason: sizing.reason,
        };
      }

      let activeOrderLinkId = baseOrderLinkId;
      let bybitOrderId: string | null = null;

      if (config.executionMode === 'AUTO_LIVE') {
        const maxPostOnlyAttempts = 3; // initial + up to 2 volatile-market reprices
        let lastPreparedLeverage = 0;
        let marginEnsured = false;

        for (let attempt = 0; attempt < maxPostOnlyAttempts; attempt++) {
          // Fetch fresh live BBO and clamp strictly to passive Maker side (never chasing!)
          try {
            const bbo = await this.client.getTickerBbo(signal.symbol);
            if (bbo) {
              const clamped = clampPostOnlyLimitToBbo({
                signalLimitPrice,
                slPrice,
                side: signal.action,
                tickSize,
                bid1Price: bbo.bid1Price,
                ask1Price: bbo.ask1Price,
                extraMakerTicks: attempt,
              });
              if (!clamped.ok) {
                return {
                  signalId: signal.id,
                  symbol: signal.symbol,
                  action: signal.action,
                  placed: false,
                  reason: clamped.reason,
                };
              }
              limitPrice = clamped.limitPrice;
            }
          } catch {
            // If public ticker lookup fails transiently, keep current limitPrice
          }

          sizing = computeOneShotSizing({
            equityUsd,
            riskPct: config.riskPct,
            maxRiskPct: config.maxRiskPct,
            entryPrice: limitPrice,
            slPrice,
            instrument,
            availableBalanceUsd: params.availableBalanceUsd,
          });
          if (!sizing.ok) {
            return {
              signalId: signal.id,
              symbol: signal.symbol,
              action: signal.action,
              placed: false,
              reason: sizing.reason,
            };
          }

          if (!marginEnsured) {
            await ensureIsolatedMarginFailClosed(this.client, signal.symbol, sizing.leverage);
            marginEnsured = true;
          }
          if (sizing.leverage !== lastPreparedLeverage) {
            await this.client.setLeverage(signal.symbol, sizing.leverage);
            lastPreparedLeverage = sizing.leverage;
          }

          activeOrderLinkId =
            attempt === 0 ? baseOrderLinkId : buildV7OrderLinkId(`${signal.id}_r${attempt}`);

          try {
            const placed = await this.client.placePostOnlyLimitOrder({
              symbol: signal.symbol,
              side: signal.action === 'LONG' ? 'Buy' : 'Sell',
              qty: formatFixedDecimal(sizing.qty, instrument.qtyStep),
              price: formatFixedDecimal(limitPrice, tickSize),
              orderLinkId: activeOrderLinkId,
              stopLoss: formatFixedDecimal(slPrice, tickSize),
              positionIdx: 0,
            });
            bybitOrderId = placed.orderId || null;
          } catch (err) {
            // P1-3: Handle 110072 duplicate orderLinkId after retryable socket timeout
            if (err instanceof BybitApiError && err.retCode === 110072) {
              const existingOnExchange = await this.client.getOpenOrders(signal.symbol, {
                openOnly: 0,
                orderLinkId: activeOrderLinkId,
              });
              const matched =
                existingOnExchange.find((o) => o.orderLinkId === activeOrderLinkId) ??
                (
                  await this.client.getOpenOrders(signal.symbol, {
                    openOnly: 1,
                    orderLinkId: activeOrderLinkId,
                  })
                ).find((o) => o.orderLinkId === activeOrderLinkId);
              if (matched) {
                bybitOrderId = matched.orderId || null;
              } else {
                throw err;
              }
            } else {
              throw err;
            }
          }

          // Check whether Bybit immediately auto-cancelled the PostOnly order due to volatile price tick
          if (verifyDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, verifyDelayMs));
          }
          let postOnlyRejected = false;
          let rejectReasonText = '';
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
              (statusItem.orderStatus === 'Cancelled' || statusItem.orderStatus === 'Rejected') &&
              statusItem.rejectReason === 'EC_PostOnlyWillTakeLiquidity'
            ) {
              postOnlyRejected = true;
              rejectReasonText = statusItem.rejectReason;
            }
          } catch {
            // Verification lookup is best-effort; reconciler handles subsequent tracking
          }

          if (!postOnlyRejected) {
            break;
          }

          if (attempt === maxPostOnlyAttempts - 1) {
            return {
              signalId: signal.id,
              symbol: signal.symbol,
              action: signal.action,
              placed: false,
              reason: `POST_ONLY_REJECTED_AFTER_${maxPostOnlyAttempts}_ATTEMPTS (${rejectReasonText})`,
            };
          }
        }
      }

      const trailingStopDist = roundToTick(config.trailR * sizing.slAbsDist, tickSize);
      const activationPrice = roundToTick(
        signal.action === 'LONG'
          ? limitPrice + config.activationR * sizing.slAbsDist
          : limitPrice - config.activationR * sizing.slAbsDist,
        tickSize
      );

      const order: OrderRecord = {
        id: `ord_${activeOrderLinkId}`,
        orderLinkId: activeOrderLinkId,
        bybitOrderId,
        signalId: signal.id,
        symbol: signal.symbol,
        side: signal.action,
        qty: sizing.qty,
        limitPrice,
        slPrice,
        trailingStopDist,
        activationPrice,
        riskUsd: sizing.riskUsd,
        slDistPct: sizing.slDistPct,
        mode: config.executionMode,
        status: 'PENDING_LIMIT',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        filledAtMs: null,
        fillPrice: null,
        cancelReason: null,
      };

      this.store.insertOrder(order);

      return {
        signalId: signal.id,
        symbol: signal.symbol,
        action: signal.action,
        placed: true,
        reason: `Placed ${config.executionMode} PostOnly limit @ ${formatFixedDecimal(limitPrice, tickSize)} (qty=${formatFixedDecimal(sizing.qty, instrument.qtyStep)}, risk=$${sizing.riskUsd})`,
        order,
      };
    });
  }
}
