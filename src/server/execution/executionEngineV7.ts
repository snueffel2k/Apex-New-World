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
import { APEX_V7_UNIVERSE, getInstrumentMinSpec, normalizeBybitSymbol } from '../config/universe.ts';
import { SqliteStoreV7 } from '../db/sqliteStoreV7.ts';
import { computeCausalBreadthSnapshot, passesBreadthGate } from '../quant/breadthEngine.ts';
import { evaluateMacroStandDown } from '../quant/macroStandDown.ts';
import { FOUR_HOUR_MS, ONE_HOUR_MS, scanPureSensorV7 } from '../quant/pureSensorV7.ts';
import type { BybitV5Client } from './bybitV5Client.ts';
import {
  assertNeverWidenSl,
  buildV7OrderLinkId,
  checkForeignBotCollision,
  computeOneShotSizing,
  ensureIsolatedMarginFailClosed,
  evaluateSafe04,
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
  activePrice: number;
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
  /** Signals with entryTsMs within this window of latest closed bar are eligible for execution. */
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
 * - stopLoss = entry ∓ 1.0 * slAbsDist (MarkPrice)
 * - activePrice = entry ± 0.4 * slAbsDist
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
}): Promise<ChandelierAttachmentResult> {
  const trailR = params.trailR ?? 1.4;
  const activationR = params.activationR ?? 0.4;
  const slAbsDist = Math.abs(params.entryPrice - params.slPrice);
  const markPrice = params.markPrice ?? params.entryPrice;

  const rawSl =
    params.side === 'LONG' ? params.entryPrice - slAbsDist : params.entryPrice + slAbsDist;
  const stopLoss = assertNeverWidenSl({
    side: params.side,
    currentSl: params.currentSl ?? null,
    newSl: rawSl,
    markPrice,
    tickSize: params.tickSize,
  });

  const activePrice = roundToTick(
    params.side === 'LONG'
      ? params.entryPrice + activationR * slAbsDist
      : params.entryPrice - activationR * slAbsDist,
    params.tickSize
  );
  const trailingStop = roundToTick(trailR * slAbsDist, params.tickSize);

  try {
    const res = await params.client.setTradingStop({
      symbol: params.symbol,
      stopLoss: String(stopLoss),
      activePrice: String(activePrice),
      trailingStop: String(trailingStop),
      slTriggerBy: 'MarkPrice',
      positionIdx: 0,
    });
    return {
      ok: res.retCode === 0 || res.retCode === 34040,
      stopLoss,
      activePrice,
      trailingStop,
      retCode: res.retCode,
      retMsg: res.retMsg,
    };
  } catch (err) {
    return {
      ok: false,
      stopLoss,
      activePrice,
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

  constructor(deps: {
    store: SqliteStoreV7;
    client: BybitV5Client;
    getConfig: () => RuntimeConfig;
    symbolMutex?: SymbolOrderMutex;
  }) {
    this.store = deps.store;
    this.client = deps.client;
    this.getConfig = deps.getConfig;
    this.symbolMutex = deps.symbolMutex ?? new SymbolOrderMutex();
  }

  public getSymbolMutex(): SymbolOrderMutex {
    return this.symbolMutex;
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
    const nowMs = options.nowMs ?? Date.now();
    const config = this.getConfig();
    const symbols = (options.symbols ?? APEX_V7_UNIVERSE).map(normalizeBybitSymbol);
    const concurrency = Math.max(1, options.concurrency ?? 8);
    const executeEntries = options.executeEntries ?? true;
    const entryFreshnessMs = options.entryFreshnessMs ?? ONE_HOUR_MS;
    const warnings: string[] = [];

    const bars1hBySymbol = new Map<string, OhlcvBar[]>();
    const bars4hBySymbol = new Map<string, OhlcvBar[]>();

    await mapWithConcurrency(symbols, concurrency, async (symbol) => {
      try {
        const raw1h =
          options.bars1hBySymbol?.get(symbol) ?? (await this.client.getKlines(symbol, '60', 600));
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

    const allSignals: PureSignalV7[] = [];
    let latestClosedTsMs = 0;

    for (const symbol of symbols) {
      const ltfBars = bars1hBySymbol.get(symbol);
      const htfBars = bars4hBySymbol.get(symbol);
      if (!ltfBars || !htfBars || ltfBars.length === 0) continue;

      const lastClose = ltfBars[ltfBars.length - 1].open_time + ONE_HOUR_MS;
      if (lastClose > latestClosedTsMs) latestClosedTsMs = lastClose;

      const found = scanPureSensorV7({
        symbol,
        ltfBars,
        htfBars,
        options: {
          htfSuperTrendFactor: config.htfSuperTrendFactor,
          htfSuperTrendAtrPeriod: config.htfSuperTrendAtrPeriod,
          htfAdxThreshold: config.htfAdxThreshold,
          wt1Threshold: config.wt1Threshold,
        },
      });
      for (const sig of found) {
        this.store.upsertSignal(sig, nowMs);
        allSignals.push(sig);
      }
    }

    const freshSignals = allSignals.filter(
      (sig) =>
        sig.passesE1Pure &&
        latestClosedTsMs > 0 &&
        sig.entryTsMs >= latestClosedTsMs - entryFreshnessMs + ONE_HOUR_MS &&
        sig.entryTsMs <= latestClosedTsMs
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
    if (config.executionMode === 'AUTO_LIVE') {
      const wallet = await this.client.getWalletBalance('USDT');
      equityUsd = wallet.totalEquityUsd;
    }
    this.store.setPeakEquityUsd(equityUsd);
    const peakEquityUsd = this.store.getPeakEquityUsd() ?? equityUsd;

    const closed24h = this.store
      .getClosedPositionsSince(nowMs - 24 * 3600_000)
      .filter((p) => p.trueR !== null && p.closedAtMs !== null)
      .map((p) => ({ trueR: p.trueR as number, closedAtMs: p.closedAtMs as number }));

    const safe04 = evaluateSafe04({
      closedTrades24h: closed24h,
      nowMs,
      peakEquityUsd,
      currentEquityUsd: equityUsd,
      rolling24hLossCapR: config.rolling24hLossCapR,
      maxEquityDdPct: config.maxEquityDdPct,
    });
    if (safe04.safeModeHalted) {
      this.store.setKillSwitchState(true, safe04.haltReason, nowMs);
      warnings.push(safe04.haltReason ?? 'SAFE-04 halted');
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
      const [liveOrders, livePositions] = await Promise.all([
        this.client.getOpenOrders(),
        this.client.getPositions(),
      ]);
      const knownSymbols = new Set(this.store.getOpenPositions().map((p) => p.symbol));
      const collision = checkForeignBotCollision(liveOrders, livePositions, knownSymbols);
      if (collision.blockAutoLive) {
        warnings.push(collision.warning ?? 'AUTO_LIVE blocked by foreign bot collision');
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

    for (const candidate of rankedCandidates) {
      const sig = candidate.signal;
      const orderLinkId = buildV7OrderLinkId(sig.id);
      if (this.store.getOrderByLinkId(orderLinkId)) {
        outcomes.push({
          signalId: sig.id,
          symbol: sig.symbol,
          action: sig.action,
          placed: false,
          reason: `Duplicate orderLinkId ${orderLinkId}`,
        });
        continue;
      }

      const openPositions = this.store.getOpenPositions();
      const pendingOrders = this.store.getPendingOrders();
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

      const outcome = await this.placeOneShotPostOnlyEntry({
        signal: sig,
        equityUsd,
        nowMs,
        config,
        instrumentOverrides: options.instrumentOverrides,
      });
      outcomes.push(outcome);
      if (outcome.placed && outcome.order) {
        ordersPlaced.push(outcome.order);
      }
    }

    this.store.setKv('last_scan_at_ms', nowMs, nowMs);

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
    nowMs?: number;
    config?: RuntimeConfig;
    instrumentOverrides?: ReadonlyMap<string, BybitInstrumentSpec>;
  }): Promise<OrderPlacementOutcome> {
    const { signal, equityUsd } = params;
    const nowMs = params.nowMs ?? Date.now();
    const config = params.config ?? this.getConfig();
    const orderLinkId = buildV7OrderLinkId(signal.id);

    return this.symbolMutex.withLock(signal.symbol, async () => {
      const instrument = await this.resolveInstrumentSpec(
        signal.symbol,
        params.instrumentOverrides
      );
      const tickSize = resolveTickSize(instrument, signal.entryPrice);
      const limitPrice = roundLimitToMakerSide(signal.entryPrice, signal.action, tickSize);
      const slPrice = roundToTick(signal.swing16SlPrice, tickSize);

      const sizing = computeOneShotSizing({
        equityUsd,
        riskPct: config.riskPct,
        maxRiskPct: config.maxRiskPct,
        entryPrice: limitPrice,
        slPrice,
        instrument,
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

      const trailingStopDist = roundToTick(config.trailR * sizing.slAbsDist, tickSize);
      const activationPrice = roundToTick(
        signal.action === 'LONG'
          ? limitPrice + config.activationR * sizing.slAbsDist
          : limitPrice - config.activationR * sizing.slAbsDist,
        tickSize
      );

      let bybitOrderId: string | null = null;
      if (config.executionMode === 'AUTO_LIVE') {
        await ensureIsolatedMarginFailClosed(this.client, signal.symbol, sizing.leverage);
        await this.client.setLeverage(signal.symbol, sizing.leverage);
        const placed = await this.client.placePostOnlyLimitOrder({
          symbol: signal.symbol,
          side: signal.action === 'LONG' ? 'Buy' : 'Sell',
          qty: String(sizing.qty),
          price: String(limitPrice),
          orderLinkId,
          stopLoss: String(slPrice),
        });
        bybitOrderId = placed.orderId || null;
      }

      const order: OrderRecord = {
        id: `ord_${orderLinkId}`,
        orderLinkId,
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
        reason: `Placed ${config.executionMode} PostOnly limit @ ${limitPrice} (qty=${sizing.qty}, risk=$${sizing.riskUsd})`,
        order,
      };
    });
  }
}
