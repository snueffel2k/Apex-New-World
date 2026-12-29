import crypto from 'node:crypto';
import type { BybitInstrumentSpec, OhlcvBar } from '../../shared/types.ts';
import { APEX_V7_UNIVERSE, BYBIT_INSTRUMENT_MIN_SPECS, normalizeBybitSymbol } from '../../shared/universe.ts';
import type { BybitHttpRequest, BybitHttpResponse, BybitTransport } from '../execution/bybitV5Client.ts';

export interface TwinQuote {
  symbol: string;
  bid1Price: number;
  ask1Price: number;
  lastPrice: number;
  markPrice: number;
}

export interface TwinInternalOrder {
  orderId: string;
  orderLinkId: string;
  symbol: string;
  side: 'Buy' | 'Sell';
  orderType: 'Limit' | 'Market';
  stopOrderType: '' | 'StopLoss' | 'TrailingStop';
  price: number;
  triggerPrice: number;
  qty: number;
  leavesQty: number;
  cumExecQty: number;
  avgPrice: number;
  orderStatus: 'New' | 'PartiallyFilled' | 'Filled' | 'Cancelled' | 'Rejected' | 'Untriggered' | 'Triggered';
  rejectReason: string;
  timeInForce: string;
  reduceOnly: boolean;
  closeOnTrigger: boolean;
  attachedStopLoss: number;
  attachedSlTriggerBy: 'MarkPrice' | 'LastPrice' | 'IndexPrice';
  positionIdx: number;
  createdTime: number;
  updatedTime: number;
}

export interface TwinOpenPosition {
  symbol: string;
  side: 'Buy' | 'Sell';
  size: number;
  avgPrice: number;
  markPrice: number;
  leverage: number;
  tradeMode: 0 | 1;
  stopLoss: number;
  slTriggerBy: 'MarkPrice' | 'LastPrice' | 'IndexPrice';
  trailingStop: number;
  activePrice: number | null;
  trailingActivated: boolean;
  extremeLastPrice: number;
  openFeeRemainingUsd: number;
  accumulatedFundingUsd: number; // positive = received, negative = paid
  cumRealisedPnl: number;
  positionIdx: number;
  openedAtMs: number;
}

export interface TwinClosedPnlRecord {
  symbol: string;
  orderId: string;
  side: 'Buy' | 'Sell';
  qty: number;
  orderPrice: number;
  orderType: string;
  execType: string;
  closedSize: number;
  cumEntryValue: number;
  avgEntryPrice: number;
  cumExitValue: number;
  avgExitPrice: number;
  closedPnl: number;
  openFee: number;
  closeFee: number;
  fillCount: number;
  leverage: number;
  createdTime: number;
  updatedTime: number;
  visibleAtMs: number;
  /** Exact reference price before exit spread/slippage for symmetric 4-way R decomposition. */
  unslippedExitPrice?: number;
}

export interface TwinFundingRecord {
  id: string;
  symbol: string;
  funding: number; // positive = received, negative = paid
  transactionTime: number;
}

export interface TwinFaultRule {
  endpoint?: string;
  symbol?: string;
  kind: 'SOCKET_TIMEOUT' | 'POST_CREATE_SOCKET_DROP' | 'HTTP_500' | 'HTTP_503' | 'HTTP_429' | 'RET_10006_RATELIMIT';
  remainingTriggers: number;
}

export interface TwinDelistingEvent {
  symbol: string;
  tsMs: number;
  settlementPrice: number;
  rawMarkPrice: number;
  slippageBps: number;
  feeRate: number;
  cancelledPendingOrderIds: string[];
  closedPositionQty: number;
  closedPositionSide: 'Buy' | 'Sell' | null;
}

export interface TwinFundingIntervalPoint {
  tsMs: number;
  intervalMin: number;
}

export interface BybitV5DigitalTwinOptions {
  initialEquityUsd?: number;
  apiKey?: string;
  apiSecret?: string;
  enforceAuthSignature?: boolean;
  marginMode?: 'ISOLATED_MARGIN' | 'REGULAR_MARGIN' | 'PORTFOLIO_MARGIN';
  unifiedMarginStatus?: number;
  positionMode?: 'ONE_WAY' | 'HEDGE';
  strictTpslModeRequired?: boolean;
  closedPnlSettlementDelayMs?: number;
  makerFeeRate?: number;
  takerFeeRate?: number;
  /** Optional per-symbol fee/all-in leg cost rate resolver (overrides makerFeeRate/takerFeeRate). */
  feeRateResolver?: (symbol: string, isMaker: boolean) => number;
  marketSlippageBps?: number;
  exitStopSlippageBps?: number;
  postOnlyQueueCrossBps?: number;
  spreadBps?: number;
  delistingSlippageBps?: number;
  delistingFeeRate?: number;
  partialFillFraction?: number | null;
  partialReduceOnlyFillFraction?: number | null;
  partialReduceOnlyRemainingTriggers?: number | null;
  nowMs?: number;
  instruments?: ReadonlyMap<string, BybitInstrumentSpec>;
}

const SEVEN_DAYS_MS = 7 * 24 * 3600 * 1000;

function defaultTickSizeForPrice(price: number): number {
  if (price >= 10_000) return 0.1;
  if (price >= 100) return 0.01;
  if (price >= 10) return 0.001;
  if (price >= 1) return 0.0001;
  if (price >= 0.01) return 0.00001;
  return 0.000001;
}

function isStepAligned(value: number, step: number): boolean {
  if (step <= 0) return true;
  const ratio = value / step;
  return Math.abs(ratio - Math.round(ratio)) <= 1e-5;
}

function roundStep(value: number, step: number): number {
  if (step <= 0) return value;
  const inv = Math.round(value / step);
  return Number((inv * step).toFixed(10));
}

/**
 * Hostile, spec-faithful Bybit V5 Unified Trading Account (UTA) Digital Twin.
 *
 * Designed from official Bybit V5 documentation (NOT from client assumptions) to catch:
 * 1) UTA `ISOLATED_MARGIN` `/v5/account/wallet-balance` returning `""` for `totalAvailableBalance` & `availableToWithdraw`
 * 2) `/v5/position/trading-stop` requiring `tpslMode` (`Full` | `Partial`), validating `activePrice` against `LastPrice`,
 *    and rejecting `110059` when modifying TP/SL while a partially filled open order with attached SL still rests
 * 3) Internal system conditional orders (`stopOrderType: StopLoss/TrailingStop`, `orderLinkId: ""`) appearing in
 *    `GET /v5/order/realtime` when `orderFilter` is omitted
 * 4) Hard `endTime - startTime <= 7 days` validation (`10001`) on `/v5/position/closed-pnl` & `/v5/account/transaction-log`
 * 5) Asynchronous `closed-pnl` settlement lag (`closedPnlSettlementDelayMs`), `110017` zero-position reduceOnly races,
 *    `110072` duplicate `orderLinkId` after socket drops, `EC_PostOnlyWillTakeLiquidity`, queue-priority adverse selection,
 *    and `LastPrice` vs `MarkPrice` wick divergence.
 */
function isOpenOrderStatus(status: TwinInternalOrder['orderStatus']): boolean {
  return status === 'New' || status === 'PartiallyFilled' || status === 'Untriggered';
}

class IndexedTwinOrderMap extends Map<string, TwinInternalOrder> {
  public readonly active = new Map<string, TwinInternalOrder>();

  public override set(key: string, value: TwinInternalOrder): this {
    super.set(key, value);
    if (isOpenOrderStatus(value.orderStatus)) {
      this.active.set(key, value);
    } else {
      this.active.delete(key);
    }
    return this;
  }

  public override delete(key: string): boolean {
    this.active.delete(key);
    return super.delete(key);
  }

  public override clear(): void {
    this.active.clear();
    super.clear();
  }

  public syncStatus(ord: TwinInternalOrder): void {
    if (isOpenOrderStatus(ord.orderStatus)) {
      this.active.set(ord.orderId, ord);
    } else {
      this.active.delete(ord.orderId);
    }
  }
}

export class BybitV5DigitalTwin {
  public nowMs: number;
  public walletBalanceUsd: number;
  public lockedUsd = 0;
  public bonusUsd = 0;
  public marginMode: 'ISOLATED_MARGIN' | 'REGULAR_MARGIN' | 'PORTFOLIO_MARGIN';
  public unifiedMarginStatus: number;
  public positionMode: 'ONE_WAY' | 'HEDGE';

  public readonly apiKey: string;
  public readonly apiSecret: string;
  public readonly enforceAuthSignature: boolean;
  public readonly strictTpslModeRequired: boolean;
  public closedPnlSettlementDelayMs: number;
  public makerFeeRate: number;
  public takerFeeRate: number;
  public feeRateResolver?: (symbol: string, isMaker: boolean) => number;
  public marketSlippageBps: number;
  public exitStopSlippageBps: number;
  public postOnlyQueueCrossBps: number;
  public spreadBps: number;
  public delistingSlippageBps: number;
  public delistingFeeRate: number;
  public partialFillFraction: number | null;
  public partialReduceOnlyFillFraction: number | null;
  public partialReduceOnlyRemainingTriggers: number | null;

  public readonly instruments = new Map<string, BybitInstrumentSpec>();
  public readonly quotes = new Map<string, TwinQuote>();
  public readonly fundingRates = new Map<string, number>();
  public readonly fundingIntervalMinBySymbol = new Map<string, number>();
  public readonly fundingIntervalHistoryBySymbol = new Map<string, TwinFundingIntervalPoint[]>();
  public readonly delistedSymbols = new Set<string>();
  public readonly delistingEvents: TwinDelistingEvent[] = [];
  public readonly klines1h = new Map<string, OhlcvBar[]>();
  public readonly klines4h = new Map<string, OhlcvBar[]>();
  public readonly klines1d = new Map<string, OhlcvBar[]>();
  public readonly markKlines1h = new Map<string, OhlcvBar[]>();
  public readonly leverageBySymbol = new Map<string, number>();
  public readonly tradeModeBySymbol = new Map<string, 0 | 1>();

  public readonly orders = new IndexedTwinOrderMap(); // keyed by orderId
  public readonly orderIdByLinkId = new Map<string, string>();
  public readonly positions = new Map<string, TwinOpenPosition>(); // keyed by symbol
  public readonly closedPnlHistory: TwinClosedPnlRecord[] = [];
  public readonly fundingHistory: TwinFundingRecord[] = [];
  public readonly requestLog: Array<{ tsMs: number; method: string; endpoint: string; retCode: number }> = [];
  private readonly faults: TwinFaultRule[] = [];
  private seq = 1;
  private lastClosedPnlUpdatedTime = -Infinity;
  private closedPnlMonotonic = true;
  private lastFundingTxTime = -Infinity;
  private fundingMonotonic = true;

  public getActiveOrders(): Iterable<TwinInternalOrder> {
    return this.orders.active.values();
  }

  public hasUnsettledClosedPnl(nowMs = this.nowMs): boolean {
    if (this.closedPnlHistory.length === 0) return false;
    if (this.closedPnlSettlementDelayMs <= 0 && this.closedPnlMonotonic) {
      const last = this.closedPnlHistory[this.closedPnlHistory.length - 1];
      if (last.visibleAtMs <= nowMs) return false;
    }
    for (let i = this.closedPnlHistory.length - 1; i >= 0; i--) {
      const rec = this.closedPnlHistory[i];
      if (rec.visibleAtMs > nowMs) return true;
      if (this.closedPnlMonotonic && rec.updatedTime + this.closedPnlSettlementDelayMs <= nowMs) {
        break;
      }
    }
    return false;
  }

  constructor(opts: BybitV5DigitalTwinOptions = {}) {
    this.nowMs = opts.nowMs ?? Date.UTC(2026, 10, 25, 0, 0, 0);
    this.walletBalanceUsd = opts.initialEquityUsd ?? 10_000;
    this.apiKey = opts.apiKey ?? 'twin-key';
    this.apiSecret = opts.apiSecret ?? 'twin-secret';
    this.enforceAuthSignature = opts.enforceAuthSignature ?? true;
    this.marginMode = opts.marginMode ?? 'ISOLATED_MARGIN';
    this.unifiedMarginStatus = opts.unifiedMarginStatus ?? 6;
    this.positionMode = opts.positionMode ?? 'ONE_WAY';
    this.strictTpslModeRequired = opts.strictTpslModeRequired ?? true;
    this.closedPnlSettlementDelayMs = opts.closedPnlSettlementDelayMs ?? 0;
    this.makerFeeRate = opts.makerFeeRate ?? 0.0002;
    this.takerFeeRate = opts.takerFeeRate ?? 0.00055;
    this.feeRateResolver = opts.feeRateResolver;
    this.marketSlippageBps = opts.marketSlippageBps ?? 5;
    this.exitStopSlippageBps = opts.exitStopSlippageBps ?? 5;
    this.postOnlyQueueCrossBps = opts.postOnlyQueueCrossBps ?? 3;
    this.spreadBps = opts.spreadBps ?? 2;
    this.delistingSlippageBps = opts.delistingSlippageBps ?? 50;
    this.delistingFeeRate = opts.delistingFeeRate ?? 0.0005;
    this.partialFillFraction = opts.partialFillFraction ?? null;
    this.partialReduceOnlyFillFraction = opts.partialReduceOnlyFillFraction ?? null;
    this.partialReduceOnlyRemainingTriggers = opts.partialReduceOnlyRemainingTriggers ?? null;

    for (const sym of APEX_V7_UNIVERSE) {
      const base = opts.instruments?.get(sym) ?? BYBIT_INSTRUMENT_MIN_SPECS[sym];
      this.instruments.set(sym, {
        symbol: sym,
        minQty: base?.minQty ?? 0.1,
        qtyStep: base?.qtyStep ?? 0.1,
        tickSize: base?.tickSize ?? 0.0001,
        minNotionalUsd: base?.minNotionalUsd ?? 5.5,
        maxLeverage: base?.maxLeverage ?? 10,
      });
      this.leverageBySymbol.set(sym, 10);
      this.tradeModeBySymbol.set(sym, 1);
    }
    if (opts.instruments) {
      for (const [k, spec] of opts.instruments.entries()) {
        const norm = normalizeBybitSymbol(k);
        this.instruments.set(norm, {
          ...spec,
          symbol: norm,
          tickSize: spec.tickSize ?? 0.0001,
          maxLeverage: spec.maxLeverage ?? 10,
        });
      }
    }
  }

  public injectFault(rule: TwinFaultRule): void {
    this.faults.push({ ...rule });
  }

  public setReduceOnlyPartialFill(fraction: number | null, maxTriggers: number | null = null): void {
    this.partialReduceOnlyFillFraction = fraction;
    this.partialReduceOnlyRemainingTriggers = maxTriggers;
  }

  public setDepositOrWithdrawal(deltaUsd: number): void {
    this.walletBalanceUsd = Math.max(0, Number((this.walletBalanceUsd + deltaUsd).toFixed(6)));
  }

  public setPriceQuote(symbol: string, midOrMarkPrice: number, lastPriceOverride?: number): void {
    const norm = normalizeBybitSymbol(symbol);
    const spec = this.ensureInstrument(norm, midOrMarkPrice);
    const tick = spec.tickSize ?? defaultTickSizeForPrice(midOrMarkPrice);
    const halfSpread = Math.max(tick * 0.5, midOrMarkPrice * (this.spreadBps / 20_000));
    const bid1Price = roundStep(Math.max(tick, midOrMarkPrice - halfSpread), tick);
    const ask1Price = roundStep(Math.max(bid1Price + tick, midOrMarkPrice + halfSpread), tick);
    const lastPrice = roundStep(lastPriceOverride ?? midOrMarkPrice, tick);
    const markPrice = roundStep(midOrMarkPrice, tick);
    this.quotes.set(norm, { symbol: norm, bid1Price, ask1Price, lastPrice, markPrice });

    const pos = this.positions.get(norm);
    if (pos) {
      pos.markPrice = markPrice;
    }
  }

  public setKlines(symbol: string, interval: '60' | '240', bars: readonly OhlcvBar[]): void {
    const norm = normalizeBybitSymbol(symbol);
    const copy = [...bars].sort((a, b) => a.open_time - b.open_time);
    if (interval === '60') {
      this.klines1h.set(norm, copy);
      if (copy.length > 0 && !this.quotes.has(norm)) {
        this.setPriceQuote(norm, copy[copy.length - 1].close);
      }
    } else {
      this.klines4h.set(norm, copy);
    }
  }

  public setMarkPriceKlines(symbol: string, bars: readonly OhlcvBar[]): void {
    const norm = normalizeBybitSymbol(symbol);
    const copy = [...bars].sort((a, b) => a.open_time - b.open_time);
    this.markKlines1h.set(norm, copy);
  }

  private ensureInstrument(symbol: string, refPrice: number): BybitInstrumentSpec {
    const existing = this.instruments.get(symbol);
    const dynamicTick = defaultTickSizeForPrice(refPrice);
    if (existing) {
      if (!existing.tickSize || existing.tickSize <= 0) {
        existing.tickSize = dynamicTick;
      }
      return existing;
    }
    const created: BybitInstrumentSpec = {
      symbol,
      minQty: 0.1,
      qtyStep: 0.1,
      tickSize: dynamicTick,
      minNotionalUsd: 5.5,
      maxLeverage: 10,
    };
    this.instruments.set(symbol, created);
    return created;
  }

  public resolveFeeRate(symbol: string, isMaker: boolean): number {
    if (this.feeRateResolver) {
      const rate = this.feeRateResolver(normalizeBybitSymbol(symbol), isMaker);
      if (Number.isFinite(rate) && rate >= 0) return rate;
    }
    return isMaker ? this.makerFeeRate : this.takerFeeRate;
  }

  public computeAccountMetrics(): {
    walletBalanceUsd: number;
    unrealisedPnlUsd: number;
    totalEquityUsd: number;
    totalPositionImUsd: number;
    totalOrderImUsd: number;
    freeIsolatedBalanceUsd: number;
  } {
    let unrealisedPnlUsd = 0;
    let totalPositionImUsd = 0;
    for (const pos of this.positions.values()) {
      if (pos.size <= 0) continue;
      const upnl =
        pos.side === 'Buy'
          ? (pos.markPrice - pos.avgPrice) * pos.size
          : (pos.avgPrice - pos.markPrice) * pos.size;
      unrealisedPnlUsd += upnl;
      const notional = pos.avgPrice * pos.size;
      const closeFeeReserve = notional * this.resolveFeeRate(pos.symbol, false);
      totalPositionImUsd += notional / Math.max(1, pos.leverage) + closeFeeReserve;
    }

    let totalOrderImUsd = 0;
    for (const ord of this.orders.active.values()) {
      if (ord.stopOrderType !== '' || ord.reduceOnly) continue;
      if (ord.orderStatus !== 'New' && ord.orderStatus !== 'PartiallyFilled') continue;
      if (ord.leavesQty <= 0) continue;
      const lev = this.leverageBySymbol.get(ord.symbol) ?? 10;
      const notional = ord.price * ord.leavesQty;
      totalOrderImUsd += notional / Math.max(1, lev) + notional * this.resolveFeeRate(ord.symbol, false);
    }

    const totalEquityUsd = this.walletBalanceUsd + unrealisedPnlUsd;
    const freeIsolatedBalanceUsd = Math.max(
      0,
      this.walletBalanceUsd - totalPositionImUsd - totalOrderImUsd - this.lockedUsd - this.bonusUsd
    );

    return {
      walletBalanceUsd: Number(this.walletBalanceUsd.toFixed(6)),
      unrealisedPnlUsd: Number(unrealisedPnlUsd.toFixed(6)),
      totalEquityUsd: Number(totalEquityUsd.toFixed(6)),
      totalPositionImUsd: Number(totalPositionImUsd.toFixed(6)),
      totalOrderImUsd: Number(totalOrderImUsd.toFixed(6)),
      freeIsolatedBalanceUsd: Number(freeIsolatedBalanceUsd.toFixed(6)),
    };
  }

  public setFundingRate(symbol: string, fundingRateDecimal: number, fundingIntervalMin?: number): void {
    if (!Number.isFinite(fundingRateDecimal)) return;
    const norm = normalizeBybitSymbol(symbol);
    if (!norm) return;
    this.fundingRates.set(norm, fundingRateDecimal);
    if (
      typeof fundingIntervalMin === 'number' &&
      Number.isFinite(fundingIntervalMin) &&
      fundingIntervalMin > 0
    ) {
      this.fundingIntervalMinBySymbol.set(norm, fundingIntervalMin);
    }
  }

  public setFundingIntervalHistory(
    symbol: string,
    points: readonly TwinFundingIntervalPoint[]
  ): void {
    const norm = normalizeBybitSymbol(symbol);
    if (!norm) return;
    const clean = points
      .filter((p) => Number.isFinite(p.tsMs) && Number.isFinite(p.intervalMin) && p.intervalMin > 0)
      .map((p) => ({ tsMs: p.tsMs, intervalMin: p.intervalMin }))
      .sort((a, b) => a.tsMs - b.tsMs);
    this.fundingIntervalHistoryBySymbol.set(norm, clean);
  }

  public resolveFundingIntervalMin(symbol: string, asOfMs = this.nowMs): number {
    const norm = normalizeBybitSymbol(symbol);
    const history = this.fundingIntervalHistoryBySymbol.get(norm);
    if (history && history.length > 0) {
      let lo = 0;
      let hi = history.length - 1;
      let ans = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (history[mid].tsMs <= asOfMs) {
          ans = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (ans >= 0) return history[ans].intervalMin;
    }
    const dynamic = this.fundingIntervalMinBySymbol.get(norm);
    if (typeof dynamic === 'number' && Number.isFinite(dynamic) && dynamic > 0) {
      return dynamic;
    }
    const instMin = this.instruments.get(norm)?.fundingIntervalMin;
    if (typeof instMin === 'number' && Number.isFinite(instMin) && instMin > 0) {
      return instMin;
    }
    return 480;
  }

  /**
   * Native contract delisting (`deliveryTime`) handler:
   * - Marks contract as `Closed`
   * - Cancels all resting entry/conditional orders with `rejectReason = 'CONTRACT_DELISTED'`
   * - Force-settles any open position via `closePositionInternal` with adverse `delistingSlippageBps`
   *   and `delistingFeeRate` (Bybit default `0.0005` = `0.05%`), keeping wallet/closed-pnl exact for INV_08.
   */
  public delistSymbol(
    symbol: string,
    opts?: {
      tsMs?: number;
      settlementPrice?: number;
      slippageBps?: number;
      feeRate?: number;
    }
  ): TwinDelistingEvent {
    const norm = normalizeBybitSymbol(symbol);
    const tsMs = opts?.tsMs ?? this.nowMs;
    this.nowMs = Math.max(this.nowMs, tsMs);
    this.delistedSymbols.add(norm);

    const inst = this.instruments.get(norm);
    if (inst) {
      inst.contractStatus = 'Closed';
    }

    const slippageBps = opts?.slippageBps ?? this.delistingSlippageBps;
    const feeRate = opts?.feeRate ?? this.delistingFeeRate;
    const cancelledPendingOrderIds: string[] = [];

    for (const ord of Array.from(this.orders.active.values())) {
      if (ord.symbol !== norm) continue;
      if (
        ord.orderStatus === 'New' ||
        ord.orderStatus === 'PartiallyFilled' ||
        ord.orderStatus === 'Untriggered'
      ) {
        ord.orderStatus = 'Cancelled';
        ord.leavesQty = 0;
        ord.rejectReason = 'CONTRACT_DELISTED';
        ord.updatedTime = this.nowMs;
        this.orders.syncStatus(ord);
        if (ord.orderLinkId) {
          cancelledPendingOrderIds.push(ord.orderLinkId);
        }
      }
    }

    const pos = this.positions.get(norm);
    const rawMarkPrice =
      opts?.settlementPrice ??
      this.quotes.get(norm)?.markPrice ??
      pos?.markPrice ??
      pos?.avgPrice ??
      0;

    let settlementPrice = rawMarkPrice;
    let closedPositionQty = 0;
    let closedPositionSide: 'Buy' | 'Sell' | null = null;

    if (pos && pos.size > 0 && rawMarkPrice > 0) {
      const tick = this.ensureInstrument(norm, rawMarkPrice).tickSize ?? defaultTickSizeForPrice(rawMarkPrice);
      const slipFrac = Math.max(0, slippageBps) / 10_000;
      const rawSettle =
        pos.side === 'Buy' ? rawMarkPrice * (1 - slipFrac) : rawMarkPrice * (1 + slipFrac);
      settlementPrice = roundStep(Math.max(tick, rawSettle), tick);
      closedPositionQty = pos.size;
      closedPositionSide = pos.side;
      const explicitCloseFeeUsd = Number(
        (settlementPrice * pos.size * Math.max(0, feeRate)).toFixed(6)
      );
      this.closePositionInternal(
        pos,
        pos.size,
        settlementPrice,
        `sys_delist_${norm}_${this.seq++}`,
        explicitCloseFeeUsd,
        'Settle',
        rawMarkPrice
      );
    }

    const ev: TwinDelistingEvent = {
      symbol: norm,
      tsMs: this.nowMs,
      settlementPrice,
      rawMarkPrice,
      slippageBps,
      feeRate,
      cancelledPendingOrderIds,
      closedPositionQty,
      closedPositionSide,
    };
    this.delistingEvents.push(ev);
    return ev;
  }

  public applyFundingRate(symbol: string, fundingRateDecimal: number, tsMs = this.nowMs): void {
    if (!Number.isFinite(fundingRateDecimal)) return;
    const norm = normalizeBybitSymbol(symbol);
    this.setFundingRate(norm, fundingRateDecimal);
    const pos = this.positions.get(norm);
    if (!pos || pos.size <= 0) return;
    const notional = pos.markPrice * pos.size;
    // Positive fundingRateDecimal: Long pays (-), Short receives (+)
    const signedCashflow =
      pos.side === 'Buy' ? -notional * fundingRateDecimal : notional * fundingRateDecimal;
    const rounded = Number(signedCashflow.toFixed(6));
    if (rounded === 0) return;

    this.walletBalanceUsd = Number((this.walletBalanceUsd + rounded).toFixed(6));
    pos.accumulatedFundingUsd = Number((pos.accumulatedFundingUsd + rounded).toFixed(6));
    pos.cumRealisedPnl = Number((pos.cumRealisedPnl + rounded).toFixed(6));
    if (tsMs < this.lastFundingTxTime) {
      this.fundingMonotonic = false;
    } else {
      this.lastFundingTxTime = tsMs;
    }
    this.fundingHistory.push({
      id: `fund_${norm}_${tsMs}_${this.seq++}`,
      symbol: norm,
      funding: rounded,
      transactionTime: tsMs,
    });
  }

  /**
   * Advances a symbol's market state along an OHLC bar (with optional LastPrice wick noise beyond MarkPrice),
   * matching resting passive Limit orders (requiring `postOnlyQueueCrossBps` cross) and triggering
   * server-side `MarkPrice` StopLoss and `LastPrice` TrailingStop orders in exact causal tick sequence.
   */
  public stepSymbolBar(
    symbol: string,
    bar: OhlcvBar,
    opts?: {
      lastPriceWickBps?: number;
      endTimeMs?: number;
      highFirst?: boolean;
      exitOnlyWick?: boolean;
      intrabarMode?: 'OHLC_DEFAULT' | 'ADVERSE_FIRST' | 'FAVORABLE_FIRST';
    }
  ): void {
    const norm = normalizeBybitSymbol(symbol);
    const endTimeMs = opts?.endTimeMs ?? bar.open_time + 30 * 60_000;
    const wickFrac = (opts?.lastPriceWickBps ?? 0) / 10_000;
    let highFirst = opts?.highFirst;
    if (highFirst === undefined) {
      const mode = opts?.intrabarMode ?? 'OHLC_DEFAULT';
      if (mode === 'ADVERSE_FIRST' || mode === 'FAVORABLE_FIRST') {
        let activeSide: 'Buy' | 'Sell' | null = this.positions.get(norm)?.side ?? null;
        if (!activeSide) {
          for (const ord of this.orders.active.values()) {
            if (
              ord.symbol === norm &&
              ord.stopOrderType === '' &&
              (ord.orderStatus === 'New' || ord.orderStatus === 'PartiallyFilled')
            ) {
              activeSide = ord.side;
              break;
            }
          }
        }
        if (activeSide === 'Buy') {
          highFirst = mode === 'FAVORABLE_FIRST';
        } else if (activeSide === 'Sell') {
          highFirst = mode === 'ADVERSE_FIRST';
        } else {
          highFirst = bar.close < bar.open;
        }
      } else {
        highFirst = bar.close < bar.open;
      }
    }

    const markPoints = highFirst
      ? [bar.open, bar.high, bar.low, bar.close]
      : [bar.open, bar.low, bar.high, bar.close];
    const lastPoints = highFirst
      ? [bar.open, bar.high * (1 + wickFrac), bar.low * (1 - wickFrac), bar.close]
      : [bar.open, bar.low * (1 - wickFrac), bar.high * (1 + wickFrac), bar.close];

    const dt = Math.max(1, Math.floor((endTimeMs - bar.open_time) / 4));
    for (let k = 0; k < 4; k++) {
      this.nowMs = Math.max(this.nowMs, bar.open_time + (k + 1) * dt);
      const entryFillRef = opts?.exitOnlyWick ? markPoints[k] : lastPoints[k];
      this.stepPriceTick(norm, markPoints[k], lastPoints[k], entryFillRef);
    }
    this.nowMs = Math.max(this.nowMs, endTimeMs);
  }

  public stepPriceTick(
    symbol: string,
    markPriceRaw: number,
    lastPriceRaw = markPriceRaw,
    entryFillPriceRaw = lastPriceRaw
  ): void {
    const norm = normalizeBybitSymbol(symbol);
    const spec = this.ensureInstrument(norm, markPriceRaw);
    const tick = spec.tickSize ?? defaultTickSizeForPrice(markPriceRaw);
    const prevQuote = this.quotes.get(norm);
    const markPrice = roundStep(Math.max(tick, markPriceRaw), tick);
    const lastPrice = roundStep(Math.max(tick, lastPriceRaw), tick);
    const entryFillPrice = roundStep(Math.max(tick, entryFillPriceRaw), tick);
    this.setPriceQuote(norm, markPrice, lastPrice);

    // 1. Check resting Limit orders for fill (requires price crossing limitPrice by queueCrossBps)
    const crossFrac = this.postOnlyQueueCrossBps / 10_000;
    for (const ord of Array.from(this.orders.active.values())) {
      if (ord.symbol !== norm || ord.stopOrderType !== '') continue;
      if (ord.orderStatus !== 'New' && ord.orderStatus !== 'PartiallyFilled') continue;
      if (ord.leavesQty <= 0) continue;

      const triggerFillPrice =
        ord.side === 'Buy' ? ord.price * (1 - crossFrac) : ord.price * (1 + crossFrac);
      const crossed =
        ord.side === 'Buy' ? entryFillPrice <= triggerFillPrice : entryFillPrice >= triggerFillPrice;
      if (!crossed) continue;

      let fillQty = ord.leavesQty;
      if (
        this.partialFillFraction !== null &&
        this.partialFillFraction > 0 &&
        this.partialFillFraction < 1 &&
        ord.cumExecQty <= 0
      ) {
        const partial = roundStep(ord.qty * this.partialFillFraction, spec.qtyStep);
        if (partial >= spec.minQty && partial < ord.leavesQty) {
          fillQty = partial;
        }
      }

      this.executeOrderFill(ord, fillQty, ord.price, true);
    }

    // 2. Evaluate open position stops (existing stops checked BEFORE ratcheting new peaks on same tick)
    const pos = this.positions.get(norm);
    if (!pos || pos.size <= 0) return;
    pos.markPrice = markPrice;

    // 2a. Check existing StopLoss (triggers on MarkPrice or LastPrice per slTriggerBy)
    if (pos.stopLoss > 0) {
      const slRefPrice = pos.slTriggerBy === 'LastPrice' ? lastPrice : markPrice;
      const slHit = pos.side === 'Buy' ? slRefPrice <= pos.stopLoss : slRefPrice >= pos.stopLoss;
      if (slHit) {
        const slipFrac = this.exitStopSlippageBps / 10_000;
        const prevRef = prevQuote
          ? pos.slTriggerBy === 'LastPrice'
            ? prevQuote.lastPrice
            : prevQuote.markPrice
          : pos.avgPrice;
        const crossedContinuously =
          pos.side === 'Buy' ? prevRef >= pos.stopLoss : prevRef <= pos.stopLoss;
        const baseTriggerPrice = crossedContinuously
          ? pos.stopLoss
          : pos.side === 'Buy'
            ? Math.min(pos.stopLoss, lastPrice)
            : Math.max(pos.stopLoss, lastPrice);
        const rawExit =
          pos.side === 'Buy'
            ? baseTriggerPrice * (1 - slipFrac)
            : baseTriggerPrice * (1 + slipFrac);
        const exitPrice = roundStep(Math.max(tick, rawExit), tick);
        this.closePositionInternal(
          pos,
          pos.size,
          exitPrice,
          `sys_sl_exec_${this.seq++}`,
          undefined,
          'Trade',
          baseTriggerPrice
        );
        return;
      }
    }

    // 2b. Check existing TrailingStop (ALWAYS tracks and triggers on LastPrice per Bybit spec!)
    if (pos.trailingStop > 0) {
      if (pos.trailingActivated) {
        const trailStopPrice =
          pos.side === 'Buy'
            ? pos.extremeLastPrice - pos.trailingStop
            : pos.extremeLastPrice + pos.trailingStop;
        const tsHit =
          pos.side === 'Buy' ? lastPrice <= trailStopPrice : lastPrice >= trailStopPrice;
        if (tsHit) {
          const slipFrac = this.exitStopSlippageBps / 10_000;
          const prevLp = prevQuote?.lastPrice ?? pos.avgPrice;
          const crossedContinuously =
            pos.side === 'Buy' ? prevLp >= trailStopPrice : prevLp <= trailStopPrice;
          const baseTriggerPrice = crossedContinuously
            ? trailStopPrice
            : pos.side === 'Buy'
              ? Math.min(trailStopPrice, lastPrice)
              : Math.max(trailStopPrice, lastPrice);
          const rawExit =
            pos.side === 'Buy'
              ? baseTriggerPrice * (1 - slipFrac)
              : baseTriggerPrice * (1 + slipFrac);
          const exitPrice = roundStep(Math.max(tick, rawExit), tick);
          this.closePositionInternal(
            pos,
            pos.size,
            exitPrice,
            `sys_ts_exec_${this.seq++}`,
            undefined,
            'Trade',
            baseTriggerPrice
          );
          return;
        }
      }

      // Update LastPrice extreme & activation AFTER surviving stop check on this tick
      if (!pos.trailingActivated) {
        const activated =
          pos.activePrice === null ||
          (pos.side === 'Buy' ? lastPrice >= pos.activePrice : lastPrice <= pos.activePrice);
        if (activated) {
          pos.trailingActivated = true;
          pos.extremeLastPrice = lastPrice;
        }
      } else {
        if (pos.side === 'Buy' && lastPrice > pos.extremeLastPrice) {
          pos.extremeLastPrice = lastPrice;
        } else if (pos.side === 'Sell' && lastPrice < pos.extremeLastPrice) {
          pos.extremeLastPrice = lastPrice;
        }
      }
      this.syncSystemConditionalOrders(norm);
    }
  }

  private executeOrderFill(
    ord: TwinInternalOrder,
    fillQty: number,
    fillPrice: number,
    isMaker: boolean,
    unslippedPrice?: number
  ): void {
    const prevCum = ord.cumExecQty;
    const newCum = Number((prevCum + fillQty).toFixed(10));
    const newAvg =
      newCum > 0 ? Number(((ord.avgPrice * prevCum + fillPrice * fillQty) / newCum).toFixed(8)) : fillPrice;
    ord.cumExecQty = newCum;
    ord.avgPrice = newAvg;
    ord.leavesQty = Math.max(0, Number((ord.qty - newCum).toFixed(10)));
    ord.orderStatus = ord.leavesQty > 1e-9 ? 'PartiallyFilled' : 'Filled';
    ord.updatedTime = this.nowMs;
    this.orders.syncStatus(ord);

    const feeRate = this.resolveFeeRate(ord.symbol, isMaker);
    const execFeeUsd = Number((fillPrice * fillQty * feeRate).toFixed(6));

    const existingPos = this.positions.get(ord.symbol);
    if (ord.reduceOnly || (existingPos && existingPos.side !== ord.side)) {
      if (existingPos && existingPos.size > 0) {
        const closedQty = Math.min(existingPos.size, fillQty);
        this.closePositionInternal(
          existingPos,
          closedQty,
          fillPrice,
          ord.orderId,
          execFeeUsd,
          'Trade',
          unslippedPrice
        );
      }
      return;
    }

    // Opening or increasing same-side position: deduct open fee from walletBalance immediately (Bybit UTA behavior)
    this.walletBalanceUsd = Number((this.walletBalanceUsd - execFeeUsd).toFixed(6));
    const quote = this.quotes.get(ord.symbol);
    const markPrice = quote?.markPrice ?? fillPrice;
    const lev = this.leverageBySymbol.get(ord.symbol) ?? 10;
    const tradeMode = this.tradeModeBySymbol.get(ord.symbol) ?? 1;

    if (!existingPos || existingPos.size <= 0) {
      const pos: TwinOpenPosition = {
        symbol: ord.symbol,
        side: ord.side,
        size: fillQty,
        avgPrice: fillPrice,
        markPrice,
        leverage: lev,
        tradeMode,
        stopLoss: ord.attachedStopLoss > 0 ? ord.attachedStopLoss : 0,
        slTriggerBy: ord.attachedSlTriggerBy,
        trailingStop: 0,
        activePrice: null,
        trailingActivated: false,
        extremeLastPrice: quote?.lastPrice ?? fillPrice,
        openFeeRemainingUsd: execFeeUsd,
        accumulatedFundingUsd: 0,
        cumRealisedPnl: -execFeeUsd,
        positionIdx: ord.positionIdx,
        openedAtMs: this.nowMs,
      };
      this.positions.set(ord.symbol, pos);
    } else {
      const totalSize = Number((existingPos.size + fillQty).toFixed(10));
      existingPos.avgPrice = Number(
        ((existingPos.avgPrice * existingPos.size + fillPrice * fillQty) / totalSize).toFixed(8)
      );
      existingPos.size = totalSize;
      existingPos.openFeeRemainingUsd = Number(
        (existingPos.openFeeRemainingUsd + execFeeUsd).toFixed(6)
      );
      existingPos.cumRealisedPnl = Number((existingPos.cumRealisedPnl - execFeeUsd).toFixed(6));
      if (ord.attachedStopLoss > 0 && existingPos.stopLoss <= 0) {
        existingPos.stopLoss = ord.attachedStopLoss;
        existingPos.slTriggerBy = ord.attachedSlTriggerBy;
      }
    }

    this.syncSystemConditionalOrders(ord.symbol);
  }

  private closePositionInternal(
    pos: TwinOpenPosition,
    closeQty: number,
    exitPrice: number,
    closeOrderId: string,
    explicitCloseFeeUsd?: number,
    execType = 'Trade',
    unslippedExitPrice?: number
  ): void {
    const actualCloseQty = Math.min(pos.size, closeQty);
    if (actualCloseQty <= 0) return;

    const fraction = actualCloseQty / pos.size;
    const proratedOpenFee = Number((pos.openFeeRemainingUsd * fraction).toFixed(6));
    const proratedFunding = Number((pos.accumulatedFundingUsd * fraction).toFixed(6));
    const closeFee =
      explicitCloseFeeUsd ??
      Number((exitPrice * actualCloseQty * this.resolveFeeRate(pos.symbol, false)).toFixed(6));

    const grossPnl =
      pos.side === 'Buy'
        ? (exitPrice - pos.avgPrice) * actualCloseQty
        : (pos.avgPrice - exitPrice) * actualCloseQty;

    // Wallet change on close: grossPnl - closeFee (openFee & funding were already settled to walletBalance at open/settlement!)
    this.walletBalanceUsd = Number((this.walletBalanceUsd + grossPnl - closeFee).toFixed(6));

    // Official Bybit Closed P&L formula: Gross PnL - prorated Open Fee - Close Fee + prorated Funding
    const closedPnl = Number((grossPnl - proratedOpenFee - closeFee + proratedFunding).toFixed(6));
    const closeSide: 'Buy' | 'Sell' = pos.side === 'Buy' ? 'Sell' : 'Buy';

    if (this.nowMs < this.lastClosedPnlUpdatedTime) {
      this.closedPnlMonotonic = false;
    } else {
      this.lastClosedPnlUpdatedTime = this.nowMs;
    }
    this.closedPnlHistory.push({
      symbol: pos.symbol,
      orderId: closeOrderId,
      side: closeSide,
      qty: actualCloseQty,
      orderPrice: exitPrice,
      orderType: 'Market',
      execType,
      closedSize: actualCloseQty,
      cumEntryValue: Number((pos.avgPrice * actualCloseQty).toFixed(6)),
      avgEntryPrice: pos.avgPrice,
      cumExitValue: Number((exitPrice * actualCloseQty).toFixed(6)),
      avgExitPrice: exitPrice,
      closedPnl,
      openFee: proratedOpenFee,
      closeFee,
      fillCount: 1,
      leverage: pos.leverage,
      createdTime: this.nowMs,
      updatedTime: this.nowMs,
      visibleAtMs: this.nowMs + this.closedPnlSettlementDelayMs,
      unslippedExitPrice: unslippedExitPrice ?? exitPrice,
    });

    pos.size = Math.max(0, Number((pos.size - actualCloseQty).toFixed(10)));
    pos.openFeeRemainingUsd = Math.max(0, Number((pos.openFeeRemainingUsd - proratedOpenFee).toFixed(6)));
    pos.accumulatedFundingUsd = Number((pos.accumulatedFundingUsd - proratedFunding).toFixed(6));

    if (pos.size <= 1e-9) {
      this.positions.delete(pos.symbol);
    }
    this.syncSystemConditionalOrders(pos.symbol);
  }

  /**
   * Mirrors Bybit's internal conditional TP/SL order creation (`orderLinkId: ""`, `stopOrderType`).
   * Automatically removes them when the position closes.
   */
  private syncSystemConditionalOrders(symbol: string): void {
    this.orders.delete(`sys_sl_${symbol}`);
    this.orders.delete(`sys_ts_${symbol}`);
    for (const [id, ord] of Array.from(this.orders.active.entries())) {
      if (ord.symbol === symbol && ord.stopOrderType !== '') {
        this.orders.delete(id);
      }
    }

    const pos = this.positions.get(symbol);
    if (!pos || pos.size <= 0) return;
    const closeSide: 'Buy' | 'Sell' = pos.side === 'Buy' ? 'Sell' : 'Buy';

    if (pos.stopLoss > 0) {
      const slOrdId = `sys_sl_${symbol}`;
      this.orders.set(slOrdId, {
        orderId: slOrdId,
        orderLinkId: '', // Real Bybit system conditional orders have empty orderLinkId!
        symbol,
        side: closeSide,
        orderType: 'Market',
        stopOrderType: 'StopLoss',
        price: 0,
        triggerPrice: pos.stopLoss,
        qty: pos.size,
        leavesQty: pos.size,
        cumExecQty: 0,
        avgPrice: 0,
        orderStatus: 'Untriggered',
        rejectReason: '',
        timeInForce: 'IOC',
        reduceOnly: true,
        closeOnTrigger: true,
        attachedStopLoss: 0,
        attachedSlTriggerBy: pos.slTriggerBy,
        positionIdx: pos.positionIdx,
        createdTime: this.nowMs,
        updatedTime: this.nowMs,
      });
    }

    if (pos.trailingStop > 0) {
      const tsOrdId = `sys_ts_${symbol}`;
      const trigger =
        pos.side === 'Buy'
          ? pos.extremeLastPrice - pos.trailingStop
          : pos.extremeLastPrice + pos.trailingStop;
      this.orders.set(tsOrdId, {
        orderId: tsOrdId,
        orderLinkId: '', // Real Bybit system conditional orders have empty orderLinkId!
        symbol,
        side: closeSide,
        orderType: 'Market',
        stopOrderType: 'TrailingStop',
        price: 0,
        triggerPrice: Math.max(0, trigger),
        qty: pos.size,
        leavesQty: pos.size,
        cumExecQty: 0,
        avgPrice: 0,
        orderStatus: 'Untriggered',
        rejectReason: '',
        timeInForce: 'IOC',
        reduceOnly: true,
        closeOnTrigger: true,
        attachedStopLoss: 0,
        attachedSlTriggerBy: 'LastPrice',
        positionIdx: pos.positionIdx,
        createdTime: this.nowMs,
        updatedTime: this.nowMs,
      });
    }
  }

  public createTransport(): BybitTransport {
    return async (req: BybitHttpRequest): Promise<BybitHttpResponse> => {
      const url = new URL(req.url);
      const endpoint = url.pathname;
      const bodyObj: Record<string, unknown> = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
      const reqSymbol = String(
        bodyObj.symbol ?? url.searchParams.get('symbol') ?? ''
      ).toUpperCase();

      // Check programmable fault rules first
      const matchingFault = this.faults.find(
        (f) =>
          f.remainingTriggers > 0 &&
          (!f.endpoint || f.endpoint === endpoint) &&
          (!f.symbol || f.symbol === reqSymbol) &&
          f.kind !== 'POST_CREATE_SOCKET_DROP'
      );
      if (matchingFault) {
        matchingFault.remainingTriggers--;
        if (matchingFault.kind === 'SOCKET_TIMEOUT') {
          throw new Error(`Bybit IPv4 socket idle timeout on ${endpoint}`);
        }
        if (matchingFault.kind === 'HTTP_500') {
          return { statusCode: 500, body: 'Internal Server Error' };
        }
        if (matchingFault.kind === 'HTTP_503') {
          return { statusCode: 503, body: 'Service Unavailable' };
        }
        if (matchingFault.kind === 'HTTP_429') {
          return { statusCode: 429, body: 'Too Many Requests' };
        }
        if (matchingFault.kind === 'RET_10006_RATELIMIT') {
          return this.reply(req.method, endpoint, 10006, 'Too many visits. Exceeded the API Rate Limit.', {});
        }
      }

      // Signed endpoint authentication & clock-skew check
      const isPublic =
        endpoint.startsWith('/v5/market/');
      if (!isPublic && this.enforceAuthSignature) {
        const apiKeyHdr = req.headers['X-BAPI-API-KEY'] ?? '';
        const tsHdr = Number(req.headers['X-BAPI-TIMESTAMP'] ?? '0');
        const recvHdr = Number(req.headers['X-BAPI-RECV-WINDOW'] ?? '5000');
        const signHdr = req.headers['X-BAPI-SIGN'] ?? '';
        if (!apiKeyHdr || apiKeyHdr !== this.apiKey) {
          return this.reply(req.method, endpoint, 10003, 'API key is invalid.', {});
        }
        if (!Number.isFinite(tsHdr) || this.nowMs - tsHdr > recvHdr || tsHdr - this.nowMs > 1000) {
          return this.reply(
            req.method,
            endpoint,
            10002,
            `invalid request, please check your server timestamp or recv_window param. req_timestamp[${tsHdr}],server_timestamp[${this.nowMs}],recv_window[${recvHdr}]`,
            {}
          );
        }
        const rawQuery = url.search.startsWith('?') ? url.search.slice(1) : '';
        const signPayload = req.method === 'GET' ? rawQuery : (req.body ?? '');
        const expected = crypto
          .createHmac('sha256', this.apiSecret)
          .update(`${tsHdr}${apiKeyHdr}${recvHdr}${signPayload}`)
          .digest('hex');
        if (signHdr !== expected) {
          return this.reply(req.method, endpoint, 10004, 'Error sign! origin_string mismatch', {});
        }
      }

      switch (endpoint) {
        case '/v5/market/time':
          return this.reply(req.method, endpoint, 0, 'OK', {
            timeSecond: String(Math.floor(this.nowMs / 1000)),
            timeNano: `${this.nowMs}000000`,
          });

        case '/v5/market/kline':
          return this.handleGetKline(req.method, url);
        case '/v5/market/mark-price-kline':
          return this.handleGetMarkPriceKline(req.method, url);

        case '/v5/market/instruments-info':
          return this.handleGetInstruments(req.method, url);

        case '/v5/market/tickers':
          return this.handleGetTickers(req.method, url);

        case '/v5/account/info':
          return this.reply(req.method, endpoint, 0, 'OK', {
            marginMode: this.marginMode,
            unifiedMarginStatus: this.unifiedMarginStatus,
          });

        case '/v5/account/set-margin-mode': {
          const target = String(bodyObj.setMarginMode ?? '');
          if (
            target !== 'ISOLATED_MARGIN' &&
            target !== 'REGULAR_MARGIN' &&
            target !== 'PORTFOLIO_MARGIN'
          ) {
            return this.reply(req.method, endpoint, 10001, 'Invalid setMarginMode', {});
          }
          if (this.positions.size > 0) {
            return this.reply(req.method, endpoint, 0, 'OK', {
              reasons: [{ reasonCode: '110028', reasonMsg: 'Open positions exist; cannot switch margin mode' }],
            });
          }
          this.marginMode = target;
          return this.reply(req.method, endpoint, 0, 'OK', { reasons: [] });
        }

        case '/v5/position/switch-isolated': {
          // On UTA (unifiedMarginStatus >= 3), Bybit V5 rejects legacy /v5/position/switch-isolated with 10032!
          if (this.unifiedMarginStatus >= 3) {
            return this.reply(
              req.method,
              endpoint,
              10032,
              'Unified account is not supported on switch-isolated endpoint',
              {}
            );
          }
          const sym = normalizeBybitSymbol(String(bodyObj.symbol ?? ''));
          const tm = Number(bodyObj.tradeMode) === 1 ? 1 : 0;
          this.tradeModeBySymbol.set(sym, tm);
          return this.reply(req.method, endpoint, 0, 'OK', {});
        }

        case '/v5/position/set-leverage': {
          const sym = normalizeBybitSymbol(String(bodyObj.symbol ?? ''));
          const buyLev = Number(bodyObj.buyLeverage);
          const sellLev = Number(bodyObj.sellLeverage);
          if (!sym || !Number.isFinite(buyLev) || buyLev < 1 || buyLev !== sellLev) {
            return this.reply(req.method, endpoint, 10001, 'Invalid leverage params', {});
          }
          const prev = this.leverageBySymbol.get(sym);
          if (prev === buyLev) {
            return this.reply(req.method, endpoint, 110043, 'leverage not modified', {});
          }
          this.leverageBySymbol.set(sym, buyLev);
          const openPos = this.positions.get(sym);
          if (openPos) openPos.leverage = buyLev;
          return this.reply(req.method, endpoint, 0, 'OK', {});
        }

        case '/v5/account/wallet-balance':
          return this.handleGetWalletBalance(req.method);

        case '/v5/position/list':
          return this.handleGetPositions(req.method, url);

        case '/v5/order/realtime':
          return this.handleGetOpenOrders(req.method, url);

        case '/v5/order/create':
          return this.handleCreateOrder(req.method, bodyObj);

        case '/v5/order/cancel':
          return this.handleCancelOrder(req.method, bodyObj);

        case '/v5/position/trading-stop':
          return this.handleSetTradingStop(req.method, bodyObj);

        case '/v5/position/closed-pnl':
          return this.handleGetClosedPnl(req.method, url);

        case '/v5/account/transaction-log':
          return this.handleGetTransactionLog(req.method, url);

        default:
          return {
            statusCode: 404,
            body: JSON.stringify({ retCode: 10001, retMsg: `Unknown V5 endpoint ${endpoint}`, result: {} }),
          };
      }
    };
  }

  private reply(
    method: string,
    endpoint: string,
    retCode: number,
    retMsg: string,
    result: Record<string, unknown>
  ): BybitHttpResponse {
    if (this.requestLog.length < 5_000) {
      this.requestLog.push({ tsMs: this.nowMs, method, endpoint, retCode });
    }
    return {
      statusCode: 200,
      body: JSON.stringify({
        retCode,
        retMsg,
        result,
        retExtInfo: {},
        time: this.nowMs,
      }),
    };
  }

  private buildCausalDailyBarsFrom1h(sym: string): OhlcvBar[] {
    const ONE_HOUR_MS = 3_600_000;
    const DAY_MS = 24 * ONE_HOUR_MS;
    const src1h = this.klines1h.get(sym) ?? [];
    if (src1h.length === 0) return [];
    const buckets = new Map<number, OhlcvBar>();
    for (const b of src1h) {
      // Strictly causal: only aggregate 1h bars that have already closed at or before nowMs
      if (b.open_time + ONE_HOUR_MS > this.nowMs) break;
      const dayOpen = Math.floor(b.open_time / DAY_MS) * DAY_MS;
      const barTurnover =
        typeof b.turnover === 'number' && Number.isFinite(b.turnover)
          ? b.turnover
          : b.volume * b.close;
      const cur = buckets.get(dayOpen);
      if (!cur) {
        buckets.set(dayOpen, {
          open_time: dayOpen,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
          volume: b.volume,
          turnover: barTurnover,
        });
      } else {
        if (b.high > cur.high) cur.high = b.high;
        if (b.low < cur.low) cur.low = b.low;
        cur.close = b.close;
        cur.volume += b.volume;
        cur.turnover = (cur.turnover ?? 0) + barTurnover;
      }
    }
    return Array.from(buckets.values()).sort((a, b) => a.open_time - b.open_time);
  }

  private handleGetKline(method: string, url: URL): BybitHttpResponse {
    const ONE_HOUR_MS = 3_600_000;
    const FOUR_HOUR_MS = 4 * ONE_HOUR_MS;
    const DAY_MS = 24 * ONE_HOUR_MS;
    const sym = normalizeBybitSymbol(url.searchParams.get('symbol') ?? '');
    const interval = (url.searchParams.get('interval') ?? '60').trim();
    const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit') ?? '200')));
    const startParam = url.searchParams.get('start');
    const endParam = url.searchParams.get('end');
    const startMs = startParam ? Number(startParam) : -Infinity;
    const endMs = endParam ? Number(endParam) : this.nowMs;

    const isDaily = interval === 'D' || interval === '1D';
    const is4h = interval === '240';
    const barMs = isDaily ? DAY_MS : is4h ? FOUR_HOUR_MS : ONE_HOUR_MS;
    const synthesizedDaily = isDaily && !(this.klines1d.get(sym)?.length);
    const src = isDaily
      ? synthesizedDaily
        ? this.buildCausalDailyBarsFrom1h(sym)
        : (this.klines1d.get(sym) ?? [])
      : is4h
        ? (this.klines4h.get(sym) ?? [])
        : (this.klines1h.get(sym) ?? []);
    const maxOpen = Math.min(this.nowMs, endMs);
    const quote = this.quotes.get(sym);

    // Binary search last index with open_time <= maxOpen
    let lo = 0;
    let hi = src.length - 1;
    let endIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (src[mid].open_time <= maxOpen) {
        endIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    const list: string[][] = [];
    for (let i = endIdx; i >= 0 && list.length < limit; i--) {
      const b = src[i];
      if (b.open_time < startMs) break;
      const isForming = b.open_time + barMs > this.nowMs;
      if (isForming && !synthesizedDaily) {
        // Mask future OHLCV on currently forming candles (zero lookahead in Digital Twin)
        const curPx = this.nowMs === b.open_time ? b.open : (quote?.lastPrice ?? b.open);
        const open = b.open;
        const high = Math.max(open, curPx);
        const low = Math.min(open, curPx);
        list.push([
          String(b.open_time),
          String(open),
          String(high),
          String(low),
          String(curPx),
          '0',
          '0',
        ]);
      } else {
        const turnover =
          typeof b.turnover === 'number' && Number.isFinite(b.turnover)
            ? b.turnover
            : b.volume * b.close;
        list.push([
          String(b.open_time),
          String(b.open),
          String(b.high),
          String(b.low),
          String(b.close),
          String(b.volume),
          String(turnover),
        ]);
      }
    }
    return this.reply(method, '/v5/market/kline', 0, 'OK', { category: 'linear', symbol: sym, list });
  }

  private handleGetMarkPriceKline(method: string, url: URL): BybitHttpResponse {
    const ONE_HOUR_MS = 3_600_000;
    const sym = (url.searchParams.get('symbol') ?? '').trim().toUpperCase();
    const interval = (url.searchParams.get('interval') ?? '60').trim();
    if (interval !== '60') {
      return this.reply(
        method,
        '/v5/market/mark-price-kline',
        10001,
        `DigitalTwin only supports 60m mark klines (got ${interval})`,
        {}
      );
    }
    const rawStart = url.searchParams.get('start');
    const rawEnd = url.searchParams.get('end');
    const rawLimit = url.searchParams.get('limit');
    const startMs =
      rawStart !== null && rawStart !== '' && Number.isFinite(Number(rawStart)) ? Number(rawStart) : 0;
    const requestedEndMs =
      rawEnd !== null && rawEnd !== '' && Number.isFinite(Number(rawEnd))
        ? Number(rawEnd)
        : this.nowMs;
    const maxOpen = Math.min(this.nowMs, requestedEndMs);
    const limit =
      rawLimit !== null && rawLimit !== '' && Number.isFinite(Number(rawLimit))
        ? Math.min(1000, Math.max(1, Math.floor(Number(rawLimit))))
        : 200;
    const src = this.markKlines1h.get(sym) ?? this.klines1h.get(sym) ?? [];
    const quote = this.quotes.get(sym);
    let lo = 0;
    let hi = src.length - 1;
    let endIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (src[mid].open_time <= maxOpen) {
        endIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const list: string[][] = [];
    for (let i = endIdx; i >= 0 && list.length < limit; i--) {
      const b = src[i];
      if (b.open_time < startMs) break;
      if (b.open_time + ONE_HOUR_MS > this.nowMs) {
        const curMark = this.nowMs === b.open_time ? b.open : (quote?.markPrice ?? b.open);
        list.push([
          String(b.open_time),
          String(b.open),
          String(Math.max(b.open, curMark)),
          String(Math.min(b.open, curMark)),
          String(curMark),
        ]);
      } else {
        list.push([
          String(b.open_time),
          String(b.open),
          String(b.high),
          String(b.low),
          String(b.close),
        ]);
      }
    }
    return this.reply(method, '/v5/market/mark-price-kline', 0, 'OK', {
      category: 'linear',
      symbol: sym,
      list,
    });
  }

  private handleGetInstruments(method: string, url: URL): BybitHttpResponse {
    const symParam = url.searchParams.get('symbol');
    const specs = symParam
      ? [this.instruments.get(normalizeBybitSymbol(symParam))].filter(Boolean)
      : Array.from(this.instruments.values());

    const list = specs.map((s) => ({
      symbol: s!.symbol,
      status: s!.contractStatus ?? 'Trading',
      fundingInterval: s!.fundingIntervalMin ?? 480,
      isPreListing: Boolean(s!.isPreListing),
      deliveryTime:
        typeof s!.deliveryTimeMs === 'number' && Number.isFinite(s!.deliveryTimeMs) && s!.deliveryTimeMs > 0
          ? String(s!.deliveryTimeMs)
          : '0',
      lotSizeFilter: {
        minOrderQty: String(s!.minQty),
        qtyStep: String(s!.qtyStep),
        minNotionalValue: String(s!.minNotionalUsd ?? 5),
      },
      priceFilter: {
        tickSize: String(s!.tickSize ?? 0.0001),
      },
      leverageFilter: {
        minLeverage: '1',
        maxLeverage: String(s!.maxLeverage ?? 10),
        leverageStep: '0.01',
      },
    }));
    return this.reply(method, '/v5/market/instruments-info', 0, 'OK', { category: 'linear', list });
  }

  private handleGetTickers(method: string, url: URL): BybitHttpResponse {
    const symParam = url.searchParams.get('symbol')?.trim();
    const resolveFundingIntervalHour = (symbol: string): string => {
      const intervalMin = this.resolveFundingIntervalMin(symbol, this.nowMs);
      return String(Math.max(1, Math.round(intervalMin / 60)));
    };
    const serializeQuote = (q: TwinQuote) => ({
      symbol: q.symbol,
      bid1Price: String(q.bid1Price),
      ask1Price: String(q.ask1Price),
      lastPrice: String(q.lastPrice),
      markPrice: String(q.markPrice),
      fundingRate: String(this.fundingRates.get(q.symbol) ?? 0.0001),
      fundingIntervalHour: resolveFundingIntervalHour(q.symbol),
    });

    if (symParam) {
      const sym = normalizeBybitSymbol(symParam);
      const q = this.quotes.get(sym);
      if (!q) {
        return this.reply(method, '/v5/market/tickers', 0, 'OK', { category: 'linear', list: [] });
      }
      return this.reply(method, '/v5/market/tickers', 0, 'OK', {
        category: 'linear',
        list: [serializeQuote(q)],
      });
    }

    const list: Array<Record<string, string>> = [];
    for (const q of this.quotes.values()) {
      list.push(serializeQuote(q));
    }
    for (const [sym, rate] of this.fundingRates.entries()) {
      if (!this.quotes.has(sym)) {
        list.push({
          symbol: sym,
          bid1Price: '0',
          ask1Price: '0',
          lastPrice: '0',
          markPrice: '0',
          fundingRate: String(rate),
          fundingIntervalHour: resolveFundingIntervalHour(sym),
        });
      }
    }
    return this.reply(method, '/v5/market/tickers', 0, 'OK', {
      category: 'linear',
      list,
    });
  }

  private handleGetWalletBalance(method: string): BybitHttpResponse {
    const m = this.computeAccountMetrics();
    const isIsolated = this.marginMode === 'ISOLATED_MARGIN';
    // Official Bybit V5 UTA docs:
    // 1) In ISOLATED_MARGIN, `totalAvailableBalance` & other account-wide margin fields return `""`!
    // 2) For UNIFIED accounts (since Jan 9, 2025), `coin[].availableToWithdraw` is deprecated and returns `""`!
    return this.reply(method, '/v5/account/wallet-balance', 0, 'OK', {
      list: [
        {
          accountType: 'UNIFIED',
          totalEquity: m.totalEquityUsd.toFixed(6),
          totalWalletBalance: m.walletBalanceUsd.toFixed(6),
          totalAvailableBalance: isIsolated ? '' : m.freeIsolatedBalanceUsd.toFixed(6),
          totalInitialMargin: isIsolated ? '' : (m.totalPositionImUsd + m.totalOrderImUsd).toFixed(6),
          coin: [
            {
              coin: 'USDT',
              equity: m.totalEquityUsd.toFixed(6),
              walletBalance: m.walletBalanceUsd.toFixed(6),
              unrealisedPnl: m.unrealisedPnlUsd.toFixed(6),
              totalPositionIM: m.totalPositionImUsd.toFixed(6),
              totalOrderIM: m.totalOrderImUsd.toFixed(6),
              locked: this.lockedUsd.toFixed(6),
              bonus: this.bonusUsd.toFixed(6),
              availableToWithdraw: '', // Deprecated on UTA since Jan 2025!
            },
          ],
        },
      ],
    });
  }

  private handleGetPositions(method: string, url: URL): BybitHttpResponse {
    const symFilter = url.searchParams.get('symbol');
    const normSym = symFilter ? normalizeBybitSymbol(symFilter) : null;

    const list: Array<Record<string, unknown>> = [];
    for (const pos of this.positions.values()) {
      if (pos.size <= 0) continue;
      if (normSym && pos.symbol !== normSym) continue;
      const upnl =
        pos.side === 'Buy'
          ? (pos.markPrice - pos.avgPrice) * pos.size
          : (pos.avgPrice - pos.markPrice) * pos.size;
      list.push({
        symbol: pos.symbol,
        side: pos.side,
        size: String(pos.size),
        avgPrice: String(pos.avgPrice),
        markPrice: String(pos.markPrice),
        leverage: String(pos.leverage),
        tradeMode: pos.tradeMode,
        stopLoss: pos.stopLoss > 0 ? String(pos.stopLoss) : '',
        trailingStop: pos.trailingStop > 0 ? String(pos.trailingStop) : '0',
        activePrice: pos.activePrice !== null ? String(pos.activePrice) : '',
        unrealisedPnl: upnl.toFixed(6),
        cumRealisedPnl: pos.cumRealisedPnl.toFixed(6),
        positionIdx: pos.positionIdx,
      });
    }

    // In Hedge Mode, querying a specific symbol on Bybit returns empty Buy(idx=1) and Sell(idx=2) slots!
    if (normSym && list.length === 0 && this.positionMode === 'HEDGE') {
      list.push(
        { symbol: normSym, side: '', size: '0', avgPrice: '0', markPrice: '0', leverage: '10', tradeMode: 1, stopLoss: '', trailingStop: '0', unrealisedPnl: '0', cumRealisedPnl: '0', positionIdx: 1 },
        { symbol: normSym, side: '', size: '0', avgPrice: '0', markPrice: '0', leverage: '10', tradeMode: 1, stopLoss: '', trailingStop: '0', unrealisedPnl: '0', cumRealisedPnl: '0', positionIdx: 2 }
      );
    }

    return this.reply(method, '/v5/position/list', 0, 'OK', {
      category: 'linear',
      list,
      nextPageCursor: '',
    });
  }

  private handleGetOpenOrders(method: string, url: URL): BybitHttpResponse {
    const symFilter = url.searchParams.get('symbol');
    const normSym = symFilter ? normalizeBybitSymbol(symFilter) : null;
    const orderLinkId = url.searchParams.get('orderLinkId');
    const orderId = url.searchParams.get('orderId');
    const openOnlyParam = url.searchParams.get('openOnly');
    const orderFilter = url.searchParams.get('orderFilter'); // null | 'Order' | 'StopOrder' | 'tpslOrder'
    const openOnly = openOnlyParam ? Number(openOnlyParam) : 0;

    const serialize = (o: TwinInternalOrder) => ({
      orderId: o.orderId,
      orderLinkId: o.orderLinkId,
      symbol: o.symbol,
      side: o.side,
      orderType: o.orderType,
      stopOrderType: o.stopOrderType,
      price: String(o.price),
      triggerPrice: o.triggerPrice > 0 ? String(o.triggerPrice) : '',
      qty: String(o.qty),
      leavesQty: String(o.leavesQty),
      cumExecQty: String(o.cumExecQty),
      avgPrice: String(o.avgPrice),
      orderStatus: o.orderStatus,
      rejectReason: o.rejectReason,
      timeInForce: o.timeInForce,
      reduceOnly: o.reduceOnly,
      closeOnTrigger: o.closeOnTrigger,
      positionIdx: o.positionIdx,
      createdTime: String(o.createdTime),
      updatedTime: String(o.updatedTime),
    });

    let candidates: Iterable<TwinInternalOrder>;
    if (orderId) {
      const hit = this.orders.get(orderId);
      candidates = hit ? [hit] : [];
    } else if (orderLinkId) {
      const resolved = this.orderIdByLinkId.get(orderLinkId);
      const hit = resolved ? this.orders.get(resolved) : undefined;
      candidates = hit ? [hit] : this.orders.values();
    } else if (openOnly === 1 || openOnly === 2) {
      candidates = this.orders.values();
    } else {
      candidates = this.orders.active.values();
    }

    const filtered: TwinInternalOrder[] = [];
    for (const o of candidates) {
      if (normSym && o.symbol !== normSym) continue;
      if (orderLinkId && o.orderLinkId !== orderLinkId) continue;
      if (orderId && o.orderId !== orderId) continue;

      if (!orderLinkId && !orderId) {
        if (orderFilter === 'Order' && o.stopOrderType !== '') continue;
        if ((orderFilter === 'StopOrder' || orderFilter === 'tpslOrder') && o.stopOrderType === '') {
          continue;
        }
      }

      const isOpen =
        o.orderStatus === 'New' ||
        o.orderStatus === 'PartiallyFilled' ||
        o.orderStatus === 'Untriggered';
      const matches = openOnly === 0 ? isOpen : openOnly === 1 || openOnly === 2 ? !isOpen : isOpen;
      if (matches) filtered.push(o);
    }

    return this.reply(method, '/v5/order/realtime', 0, 'OK', {
      category: 'linear',
      list: filtered.map(serialize),
      nextPageCursor: '',
    });
  }

  private handleCreateOrder(method: string, body: Record<string, unknown>): BybitHttpResponse {
    const endpoint = '/v5/order/create';
    if (body.category !== 'linear') {
      return this.reply(method, endpoint, 10001, 'category must be linear', {});
    }
    const sym = normalizeBybitSymbol(String(body.symbol ?? ''));
    if (this.delistedSymbols.has(sym)) {
      return this.reply(method, endpoint, 10001, `Contract ${sym} is delisted / closed`, {});
    }
    const side = body.side;
    const orderType = body.orderType;
    if (side !== 'Buy' && side !== 'Sell') {
      return this.reply(method, endpoint, 10001, `Invalid side: ${String(side)}`, {});
    }
    if (orderType !== 'Limit' && orderType !== 'Market') {
      return this.reply(method, endpoint, 10001, `Invalid orderType: ${String(orderType)}`, {});
    }

    const posIdx = Number(body.positionIdx ?? 0);
    if (this.positionMode === 'HEDGE' && posIdx === 0) {
      return this.reply(method, endpoint, 10001, 'positionIdx not match position mode (Hedge mode requires 1 or 2)', {});
    }
    if (this.positionMode === 'ONE_WAY' && posIdx !== 0) {
      return this.reply(method, endpoint, 10001, 'positionIdx not match position mode (One-Way mode requires 0)', {});
    }

    const qtyRaw = String(body.qty ?? '');
    const priceRaw = String(body.price ?? '');
    if (/[eE]/.test(qtyRaw) || /[eE]/.test(priceRaw)) {
      return this.reply(method, endpoint, 10001, 'Scientific notation is rejected by Bybit V5', {});
    }

    const qty = Number(qtyRaw);
    if (!Number.isFinite(qty) || qty <= 0) {
      return this.reply(method, endpoint, 110017, 'orderQty will be truncated to zero', {});
    }

    const quote = this.quotes.get(sym);
    if (!quote) {
      return this.reply(method, endpoint, 10001, `No active market quote for ${sym}`, {});
    }
    const spec = this.ensureInstrument(sym, quote.markPrice);
    const tick = spec.tickSize ?? defaultTickSizeForPrice(quote.markPrice);

    if (qty < spec.minQty - 1e-9 || !isStepAligned(qty, spec.qtyStep)) {
      return this.reply(
        method,
        endpoint,
        10001,
        `Order quantity ${qtyRaw} violates minOrderQty ${spec.minQty} or qtyStep ${spec.qtyStep} for ${sym}`,
        {}
      );
    }

    const reduceOnly = body.reduceOnly === true;
    const closeOnTrigger = body.closeOnTrigger === true;
    const orderLinkId = typeof body.orderLinkId === 'string' ? body.orderLinkId : '';
    if (orderLinkId.length > 36) {
      return this.reply(method, endpoint, 10001, 'orderLinkId exceeds 36 characters', {});
    }
    if (orderLinkId && this.orderIdByLinkId.has(orderLinkId)) {
      return this.reply(method, endpoint, 110072, 'OrderLinkedID is duplicate', {});
    }

    if (reduceOnly) {
      const openPos = this.positions.get(sym);
      const expectedPosSide = side === 'Buy' ? 'Sell' : 'Buy';
      if (!openPos || openPos.size <= 0 || openPos.side !== expectedPosSide) {
        return this.reply(
          method,
          endpoint,
          110017,
          'current position is zero, cannot fix reduce-only order qty',
          {}
        );
      }
    }

    let price = orderType === 'Market' ? (side === 'Buy' ? quote.ask1Price : quote.bid1Price) : Number(priceRaw);
    if (!Number.isFinite(price) || price <= 0 || (orderType === 'Limit' && !isStepAligned(price, tick))) {
      return this.reply(method, endpoint, 10001, `Invalid or non-tick-aligned price ${priceRaw} (tick=${tick})`, {});
    }

    const notional = qty * price;
    if (!reduceOnly && notional < 5.0 - 1e-6) {
      return this.reply(method, endpoint, 110094, `Order value ${notional.toFixed(2)} below 5 USDT minimum`, {});
    }

    let attachedStopLoss = 0;
    const slTriggerBy: 'MarkPrice' | 'LastPrice' | 'IndexPrice' =
      body.slTriggerBy === 'LastPrice' || body.slTriggerBy === 'IndexPrice'
        ? body.slTriggerBy
        : 'MarkPrice';
    if (body.stopLoss !== undefined && String(body.stopLoss).trim() !== '' && Number(body.stopLoss) > 0) {
      if (reduceOnly) {
        return this.reply(method, endpoint, 10001, 'When reduceOnly is true, take profit/stop loss cannot be set', {});
      }
      attachedStopLoss = Number(body.stopLoss);
      if (!isStepAligned(attachedStopLoss, tick)) {
        return this.reply(method, endpoint, 10001, `stopLoss ${attachedStopLoss} not tick-aligned`, {});
      }
      if (side === 'Buy' && attachedStopLoss >= price) {
        return this.reply(method, endpoint, 10001, 'Buy stopLoss must be below order price', {});
      }
      if (side === 'Sell' && attachedStopLoss <= price) {
        return this.reply(method, endpoint, 10001, 'Sell stopLoss must be above order price', {});
      }
    }

    // Free Isolated Margin validation (110007)
    if (!reduceOnly && !closeOnTrigger) {
      const lev = this.leverageBySymbol.get(sym) ?? 10;
      const requiredIm = notional / Math.max(1, lev) + notional * this.resolveFeeRate(sym, false);
      const metrics = this.computeAccountMetrics();
      if (requiredIm > metrics.freeIsolatedBalanceUsd + 1e-6) {
        return this.reply(
          method,
          endpoint,
          110007,
          `Available balance is insufficient (required ${requiredIm.toFixed(2)} > free ${metrics.freeIsolatedBalanceUsd.toFixed(2)})`,
          {}
        );
      }
    }

    const orderId = `twin_ord_${this.seq++}`;
    const tif = String(body.timeInForce ?? (orderType === 'Market' ? 'IOC' : 'GTC'));
    const internal: TwinInternalOrder = {
      orderId,
      orderLinkId,
      symbol: sym,
      side,
      orderType,
      stopOrderType: '',
      price,
      triggerPrice: 0,
      qty,
      leavesQty: qty,
      cumExecQty: 0,
      avgPrice: 0,
      orderStatus: 'New',
      rejectReason: '',
      timeInForce: tif,
      reduceOnly,
      closeOnTrigger,
      attachedStopLoss,
      attachedSlTriggerBy: slTriggerBy,
      positionIdx: posIdx,
      createdTime: this.nowMs,
      updatedTime: this.nowMs,
    };

    this.orders.set(orderId, internal);
    if (orderLinkId) {
      this.orderIdByLinkId.set(orderLinkId, orderId);
    }

    // Matching logic by OrderType & TimeInForce
    if (orderType === 'Market') {
      const slipFrac = this.marketSlippageBps / 10_000;
      const rawExec = side === 'Buy' ? quote.ask1Price * (1 + slipFrac) : quote.bid1Price * (1 - slipFrac);
      const execPrice = roundStep(Math.max(tick, rawExec), tick);
      let fillQty = qty;
      if (
        reduceOnly &&
        this.partialReduceOnlyFillFraction !== null &&
        this.partialReduceOnlyFillFraction > 0 &&
        this.partialReduceOnlyFillFraction < 1 &&
        (this.partialReduceOnlyRemainingTriggers === null ||
          this.partialReduceOnlyRemainingTriggers > 0)
      ) {
        const partial = roundStep(qty * this.partialReduceOnlyFillFraction, spec.qtyStep);
        if (partial >= spec.minQty && partial < qty) {
          fillQty = partial;
          if (this.partialReduceOnlyRemainingTriggers !== null) {
            this.partialReduceOnlyRemainingTriggers--;
          }
        }
      }
      this.executeOrderFill(internal, fillQty, execPrice, false, quote.markPrice);
      // Market orders are IOC on Bybit V5: unfilled remainder is cancelled immediately!
      if (internal.leavesQty > 1e-9) {
        internal.orderStatus = 'Cancelled';
        internal.leavesQty = 0;
        internal.updatedTime = this.nowMs;
        this.orders.syncStatus(internal);
      }
    } else if (tif === 'PostOnly') {
      const wouldTake = side === 'Buy' ? price >= quote.ask1Price - 1e-12 : price <= quote.bid1Price + 1e-12;
      if (wouldTake) {
        // Real Bybit V5 accepts HTTP 200 asynchronously and immediately cancels the PostOnly order!
        internal.orderStatus = 'Cancelled';
        internal.leavesQty = 0;
        internal.rejectReason = 'EC_PostOnlyWillTakeLiquidity';
        internal.updatedTime = this.nowMs;
        this.orders.syncStatus(internal);
      }
    } else if (tif === 'IOC') {
      const slipFrac = this.marketSlippageBps / 10_000;
      const mktExec = roundStep(
        Math.max(tick, side === 'Buy' ? quote.ask1Price * (1 + slipFrac) : quote.bid1Price * (1 - slipFrac)),
        tick
      );
      const marketable = side === 'Buy' ? price >= mktExec - 1e-12 : price <= mktExec + 1e-12;
      if (marketable) {
        this.executeOrderFill(internal, qty, mktExec, false, quote.markPrice);
      } else {
        internal.orderStatus = 'Cancelled';
        internal.leavesQty = 0;
        internal.rejectReason = 'EC_NoImmediateQtyToFill';
        internal.updatedTime = this.nowMs;
        this.orders.syncStatus(internal);
      }
    } else {
      // GTC Limit: if marketable right now, fill as taker; else rest on book
      const marketable = side === 'Buy' ? price >= quote.ask1Price - 1e-12 : price <= quote.bid1Price + 1e-12;
      if (marketable) {
        this.executeOrderFill(
          internal,
          qty,
          side === 'Buy' ? quote.ask1Price : quote.bid1Price,
          false,
          quote.markPrice
        );
      }
    }

    // Check programmable post-accept socket drop (triggers 110072 on client retry!)
    const dropFault = this.faults.find(
      (f) => f.remainingTriggers > 0 && f.kind === 'POST_CREATE_SOCKET_DROP' && (!f.symbol || f.symbol === sym)
    );
    if (dropFault) {
      dropFault.remainingTriggers--;
      throw new Error('socket hang up after order accepted by matching engine');
    }

    return this.reply(method, endpoint, 0, 'OK', { orderId, orderLinkId });
  }

  private handleCancelOrder(method: string, body: Record<string, unknown>): BybitHttpResponse {
    const endpoint = '/v5/order/cancel';
    const orderIdParam = typeof body.orderId === 'string' && body.orderId ? body.orderId : null;
    const linkIdParam = typeof body.orderLinkId === 'string' && body.orderLinkId ? body.orderLinkId : null;

    // Official Bybit rule: orderId is prioritized when both are sent
    const resolvedId = orderIdParam ?? (linkIdParam ? (this.orderIdByLinkId.get(linkIdParam) ?? null) : null);
    const ord = resolvedId ? this.orders.get(resolvedId) : undefined;
    if (
      !ord ||
      (ord.orderStatus !== 'New' &&
        ord.orderStatus !== 'PartiallyFilled' &&
        ord.orderStatus !== 'Untriggered')
    ) {
      return this.reply(method, endpoint, 110001, 'order not exists or too late to cancel', {});
    }

    ord.orderStatus = 'Cancelled';
    ord.leavesQty = 0;
    ord.updatedTime = this.nowMs;
    this.orders.syncStatus(ord);
    return this.reply(method, endpoint, 0, 'OK', { orderId: ord.orderId, orderLinkId: ord.orderLinkId });
  }

  private handleSetTradingStop(method: string, body: Record<string, unknown>): BybitHttpResponse {
    const endpoint = '/v5/position/trading-stop';
    if (body.category !== 'linear') {
      return this.reply(method, endpoint, 10001, 'category must be linear', {});
    }
    if (this.strictTpslModeRequired) {
      if (body.tpslMode !== 'Full' && body.tpslMode !== 'Partial') {
        return this.reply(
          method,
          endpoint,
          10001,
          'params error: tpslMode is required and must be Full or Partial',
          {}
        );
      }
    }

    const sym = normalizeBybitSymbol(String(body.symbol ?? ''));
    const pos = this.positions.get(sym);
    if (!pos || pos.size <= 0) {
      return this.reply(method, endpoint, 10001, 'can not set tp/sl/ts for zero position', {});
    }

    const posIdx = Number(body.positionIdx ?? 0);
    if (posIdx !== pos.positionIdx) {
      return this.reply(method, endpoint, 10001, 'positionIdx mismatch', {});
    }

    // Bybit V5 error 110059: cannot modify TP/SL while a partially filled open order with attached SL still rests!
    let hasPartialOpenWithTpSl = false;
    for (const o of this.orders.active.values()) {
      if (
        o.symbol === sym &&
        o.stopOrderType === '' &&
        o.orderStatus === 'PartiallyFilled' &&
        o.leavesQty > 0 &&
        o.attachedStopLoss > 0
      ) {
        hasPartialOpenWithTpSl = true;
        break;
      }
    }
    if (hasPartialOpenWithTpSl) {
      return this.reply(
        method,
        endpoint,
        110059,
        'Not allowed to modify the TP/SL of a partially filled open order',
        {}
      );
    }

    const quote = this.quotes.get(sym);
    const markPrice = quote?.markPrice ?? pos.markPrice;
    const lastPrice = quote?.lastPrice ?? pos.markPrice;
    const spec = this.ensureInstrument(sym, markPrice);
    const tick = spec.tickSize ?? defaultTickSizeForPrice(markPrice);

    let nextSl = pos.stopLoss;
    const slTriggerBy: 'MarkPrice' | 'LastPrice' | 'IndexPrice' =
      body.slTriggerBy === 'LastPrice' || body.slTriggerBy === 'IndexPrice'
        ? body.slTriggerBy
        : 'MarkPrice';

    if (body.stopLoss !== undefined) {
      const slNum = Number(body.stopLoss);
      if (!Number.isFinite(slNum) || slNum < 0 || (slNum > 0 && !isStepAligned(slNum, tick))) {
        return this.reply(method, endpoint, 10001, `Invalid stopLoss ${String(body.stopLoss)}`, {});
      }
      if (slNum > 0) {
        const refPrice = slTriggerBy === 'LastPrice' ? lastPrice : markPrice;
        if (pos.side === 'Buy' && slNum >= refPrice) {
          return this.reply(
            method,
            endpoint,
            10001,
            `StopLoss:${slNum} set for Buy position should be less than ${slTriggerBy}:${refPrice}`,
            {}
          );
        }
        if (pos.side === 'Sell' && slNum <= refPrice) {
          return this.reply(
            method,
            endpoint,
            10001,
            `StopLoss:${slNum} set for Sell position should be greater than ${slTriggerBy}:${refPrice}`,
            {}
          );
        }
      }
      nextSl = slNum;
    }

    let nextTrail = pos.trailingStop;
    let nextActive = pos.activePrice;
    if (body.trailingStop !== undefined) {
      const tsNum = Number(body.trailingStop);
      if (!Number.isFinite(tsNum) || tsNum < 0) {
        return this.reply(method, endpoint, 10001, `Invalid trailingStop ${String(body.trailingStop)}`, {});
      }
      nextTrail = tsNum;
      if (tsNum === 0) {
        nextActive = null;
      }
    }

    if (body.activePrice !== undefined && String(body.activePrice).trim() !== '') {
      const apNum = Number(body.activePrice);
      if (!Number.isFinite(apNum) || apNum <= 0) {
        return this.reply(method, endpoint, 10001, `Invalid activePrice ${String(body.activePrice)}`, {});
      }
      // Official Bybit Help Center & V5 rule: TrailingStop / activePrice ALWAYS validates against LastPrice!
      if (pos.side === 'Buy' && apNum <= lastPrice) {
        return this.reply(
          method,
          endpoint,
          10001,
          `ActivePrice:${apNum} must be greater than LastPrice:${lastPrice} for Buy position`,
          {}
        );
      }
      if (pos.side === 'Sell' && apNum >= lastPrice) {
        return this.reply(
          method,
          endpoint,
          10001,
          `ActivePrice:${apNum} must be less than LastPrice:${lastPrice} for Sell position`,
          {}
        );
      }
      nextActive = apNum;
    } else if (body.trailingStop !== undefined && nextTrail > 0) {
      nextActive = null;
    }

    // Bybit V5 retCode 34040 when parameters are unchanged
    if (
      Math.abs(nextSl - pos.stopLoss) < 1e-9 &&
      Math.abs(nextTrail - pos.trailingStop) < 1e-9 &&
      nextActive === pos.activePrice
    ) {
      return this.reply(method, endpoint, 34040, 'not modified', {});
    }

    pos.stopLoss = nextSl;
    pos.slTriggerBy = slTriggerBy;
    pos.trailingStop = nextTrail;
    pos.activePrice = nextActive;
    if (nextTrail > 0 && nextActive === null && !pos.trailingActivated) {
      pos.trailingActivated = true;
      pos.extremeLastPrice = lastPrice;
    } else if (nextTrail === 0) {
      pos.trailingActivated = false;
    }

    this.syncSystemConditionalOrders(sym);
    return this.reply(method, endpoint, 0, 'OK', {});
  }

  private handleGetClosedPnl(method: string, url: URL): BybitHttpResponse {
    const endpoint = '/v5/position/closed-pnl';
    const symParam = url.searchParams.get('symbol');
    const normSym = symParam ? normalizeBybitSymbol(symParam) : null;
    const startParam = url.searchParams.get('startTime');
    const endParam = url.searchParams.get('endTime');
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? '50')));

    let startMs = this.nowMs - SEVEN_DAYS_MS;
    let endMs = this.nowMs;

    if (startParam && endParam) {
      startMs = Number(startParam);
      endMs = Number(endParam);
      // Official Bybit V5 rule: if both startTime and endTime are passed, endTime - startTime <= 7 days!
      if (endMs - startMs > SEVEN_DAYS_MS) {
        return this.reply(
          method,
          endpoint,
          10001,
          'The time range between startTime and endTime cannot exceed 7 days',
          {}
        );
      }
    } else if (startParam) {
      startMs = Number(startParam);
      endMs = startMs + SEVEN_DAYS_MS;
    } else if (endParam) {
      endMs = Number(endParam);
      startMs = endMs - SEVEN_DAYS_MS;
    }

    const matching: TwinClosedPnlRecord[] = [];
    if (this.closedPnlMonotonic) {
      for (let i = this.closedPnlHistory.length - 1; i >= 0; i--) {
        const c = this.closedPnlHistory[i];
        if (c.updatedTime < startMs) break;
        if (c.visibleAtMs <= this.nowMs && (!normSym || c.symbol === normSym) && c.updatedTime <= endMs) {
          matching.push(c);
          if (matching.length >= limit) break;
        }
      }
      matching.sort((a, b) => b.updatedTime - a.updatedTime);
    } else {
      matching.push(
        ...this.closedPnlHistory
          .filter(
            (c) =>
              c.visibleAtMs <= this.nowMs &&
              (!normSym || c.symbol === normSym) &&
              c.updatedTime >= startMs &&
              c.updatedTime <= endMs
          )
          .sort((a, b) => b.updatedTime - a.updatedTime)
          .slice(0, limit)
      );
    }

    const list = matching.map((c) => ({
      symbol: c.symbol,
      orderId: c.orderId,
      side: c.side,
      qty: String(c.qty),
      orderPrice: String(c.orderPrice),
      orderType: c.orderType,
      execType: c.execType,
      closedSize: String(c.closedSize),
      cumEntryValue: String(c.cumEntryValue),
      avgEntryPrice: String(c.avgEntryPrice),
      cumExitValue: String(c.cumExitValue),
      avgExitPrice: String(c.avgExitPrice),
      closedPnl: String(c.closedPnl),
      openFee: String(c.openFee),
      closeFee: String(c.closeFee),
      fillCount: String(c.fillCount),
      leverage: String(c.leverage),
      createdTime: String(c.createdTime),
      updatedTime: String(c.updatedTime),
    }));

    return this.reply(method, endpoint, 0, 'OK', { category: 'linear', list, nextPageCursor: '' });
  }

  private handleGetTransactionLog(method: string, url: URL): BybitHttpResponse {
    const endpoint = '/v5/account/transaction-log';
    const startParam = url.searchParams.get('startTime');
    const endParam = url.searchParams.get('endTime');
    const typeFilter = url.searchParams.get('type');
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') ?? '20')));
    const cursorParam = url.searchParams.get('cursor');
    const offset =
      cursorParam !== null && cursorParam !== '' && /^\d+$/.test(cursorParam.trim())
        ? Number(cursorParam.trim())
        : 0;

    let startMs = this.nowMs - 24 * 3600_000;
    let endMs = this.nowMs;
    if (startParam && endParam) {
      startMs = Number(startParam);
      endMs = Number(endParam);
      if (endMs - startMs > SEVEN_DAYS_MS) {
        return this.reply(
          method,
          endpoint,
          10001,
          'The time range between startTime and endTime cannot exceed 7 days',
          {}
        );
      }
    }

    if (typeFilter && typeFilter !== 'SETTLEMENT') {
      return this.reply(method, endpoint, 0, 'OK', { list: [], nextPageCursor: '' });
    }

    const allMatching: TwinFundingRecord[] = [];
    if (this.fundingMonotonic) {
      for (let i = this.fundingHistory.length - 1; i >= 0; i--) {
        const f = this.fundingHistory[i];
        if (f.transactionTime < startMs) break;
        if (f.transactionTime <= endMs) {
          allMatching.push(f);
        }
      }
      allMatching.sort((a, b) => b.transactionTime - a.transactionTime || b.id.localeCompare(a.id));
    } else {
      allMatching.push(
        ...this.fundingHistory
          .filter((f) => f.transactionTime >= startMs && f.transactionTime <= endMs)
          .sort((a, b) => b.transactionTime - a.transactionTime || b.id.localeCompare(a.id))
      );
    }
    const matching = allMatching.slice(offset, offset + limit);
    const nextOffset = offset + matching.length;
    const nextPageCursor = nextOffset < allMatching.length ? String(nextOffset) : '';

    const list = matching.map((f) => ({
      id: f.id,
      symbol: f.symbol,
      category: 'linear',
      currency: 'USDT',
      type: 'SETTLEMENT',
      funding: String(f.funding),
      transactionTime: String(f.transactionTime),
    }));

    return this.reply(method, endpoint, 0, 'OK', { list, nextPageCursor });
  }
}
