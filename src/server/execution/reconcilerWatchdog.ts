import type {
  BybitInstrumentSpec,
  OhlcvBar,
  OrderRecord,
  PositionRecord,
  RuntimeConfig,
} from '../../shared/types.ts';
import { normalizeBybitSymbol } from '../config/universe.ts';
import { SqliteStoreV7 } from '../db/sqliteStoreV7.ts';
import { ONE_HOUR_MS } from '../quant/pureSensorV7.ts';
import type { BybitV5Client } from './bybitV5Client.ts';
import {
  attachHardwareChandelier,
  ExecutionEngineV7,
  resolveTickSize,
} from './executionEngineV7.ts';
import {
  buildV7OrderLinkId,
  computeTrueR,
  computeZeroLiqLeverage,
} from './safetyKernel.ts';

export interface NtfyNotificationParams {
  topic?: string;
  baseUrl?: string;
  title: string;
  message: string;
  priority?: 'min' | 'low' | 'default' | 'high' | 'urgent';
  tags?: string[];
}

export async function sendNtfyNotification(params: NtfyNotificationParams): Promise<boolean> {
  const topic = (params.topic ?? process.env.NTFY_TOPIC ?? '').trim();
  if (!topic) return false;

  const baseUrl = (params.baseUrl ?? process.env.NTFY_BASE_URL ?? 'https://ntfy.sh').replace(/\/+$/, '');
  const url = `${baseUrl}/${encodeURIComponent(topic)}`;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Title: params.title,
          Priority: params.priority ?? 'default',
          ...(params.tags && params.tags.length > 0 ? { Tags: params.tags.join(',') } : {}),
        },
        body: params.message,
        signal: controller.signal,
      });
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

/**
 * Computes milliseconds until the next `XX:00:05 UTC` hourly candle-close scan.
 */
export function computeNextHourlyScanDelayMs(nowMs = Date.now()): number {
  const nextHourMs = Math.floor(nowMs / ONE_HOUR_MS) * ONE_HOUR_MS + ONE_HOUR_MS + 5_000;
  return Math.max(1_000, nextHourMs - nowMs);
}

export interface ReconcileOnceOptions {
  nowMs?: number;
  bars1hBySymbol?: ReadonlyMap<string, readonly OhlcvBar[]>;
  instrumentOverrides?: ReadonlyMap<string, BybitInstrumentSpec>;
  ntfyTopic?: string;
}

export interface ReconcileCycleResult {
  timestampMs: number;
  expiredOrderIds: string[];
  filledOrderIds: string[];
  hardwareStopsAttached: string[];
  hardwareStopsHealed: string[];
  closedPositionIds: string[];
  warnings: string[];
}

export class ReconcilerWatchdog {
  private readonly store: SqliteStoreV7;
  private readonly client: BybitV5Client;
  private readonly engine: ExecutionEngineV7;
  private readonly getConfig: () => RuntimeConfig;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private hourlyTimer: ReturnType<typeof setTimeout> | null = null;
  private reconcileInFlight = false;

  constructor(deps: {
    store: SqliteStoreV7;
    client: BybitV5Client;
    engine: ExecutionEngineV7;
    getConfig: () => RuntimeConfig;
  }) {
    this.store = deps.store;
    this.client = deps.client;
    this.engine = deps.engine;
    this.getConfig = deps.getConfig;
  }

  public start(options: {
    reconcileIntervalMs?: number;
    onHourlyScan?: () => Promise<void>;
  } = {}): void {
    const intervalMs = options.reconcileIntervalMs ?? 30_000;
    if (!this.reconcileTimer) {
      this.reconcileTimer = setInterval(() => {
        void this.reconcileOnce().catch(() => undefined);
      }, intervalMs);
    }

    if (options.onHourlyScan && !this.hourlyTimer) {
      const scheduleNext = () => {
        const delay = computeNextHourlyScanDelayMs();
        this.hourlyTimer = setTimeout(async () => {
          this.hourlyTimer = null;
          try {
            await options.onHourlyScan?.();
          } finally {
            if (this.reconcileTimer) {
              scheduleNext();
            }
          }
        }, delay);
      };
      scheduleNext();
    }
  }

  public stop(): void {
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.hourlyTimer) {
      clearTimeout(this.hourlyTimer);
      this.hourlyTimer = null;
    }
  }

  private async getBars1h(
    symbol: string,
    bars1hBySymbol?: ReadonlyMap<string, readonly OhlcvBar[]>
  ): Promise<readonly OhlcvBar[]> {
    const norm = normalizeBybitSymbol(symbol);
    const provided = bars1hBySymbol?.get(norm);
    if (provided) return provided;
    try {
      return await this.client.getKlines(norm, '60', 200);
    } catch {
      return [];
    }
  }

  private updateShadowEquity(realisedPnlUsd: number, config: RuntimeConfig): void {
    const current = this.store.getKv<number>('shadow_equity_usd') ?? config.shadowEquityUsd;
    const next = Math.max(1, Number((current + realisedPnlUsd).toFixed(4)));
    this.store.setKv('shadow_equity_usd', next);
    this.store.setPeakEquityUsd(next);
  }

  private async cancelStalePendingOrders(
    nowMs: number,
    config: RuntimeConfig,
    result: ReconcileCycleResult
  ): Promise<void> {
    const pending = this.store.getPendingOrders();
    for (const order of pending) {
      if (nowMs - order.createdAtMs < config.limitTtlMs) continue;

      if (order.mode === 'AUTO_LIVE') {
        try {
          await this.client.cancelOrder({
            symbol: order.symbol,
            orderLinkId: order.orderLinkId,
            orderId: order.bybitOrderId ?? undefined,
          });
        } catch (err) {
          result.warnings.push(
            `Cancel stale order ${order.orderLinkId} warning: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      this.store.updateOrderStatus({
        orderLinkId: order.orderLinkId,
        status: 'EXPIRED',
        updatedAtMs: nowMs,
        cancelReason: 'LIMIT_TTL_45M_EXPIRED',
      });
      result.expiredOrderIds.push(order.orderLinkId);
    }
  }

  private async reconcileShadow(
    nowMs: number,
    config: RuntimeConfig,
    options: ReconcileOnceOptions,
    result: ReconcileCycleResult
  ): Promise<void> {
    const pendingShadow = this.store
      .getPendingOrders()
      .filter((o) => o.mode === 'SHADOW');

    for (const order of pendingShadow) {
      const bars = await this.getBars1h(order.symbol, options.bars1hBySymbol);
      const eligibleBars = bars.filter(
        (b) => b.open_time + ONE_HOUR_MS > order.createdAtMs && b.open_time <= nowMs
      );

      let fillBar: OhlcvBar | null = null;
      for (const bar of eligibleBars) {
        const touched =
          order.side === 'LONG' ? bar.low <= order.limitPrice : bar.high >= order.limitPrice;
        if (touched) {
          fillBar = bar;
          break;
        }
      }

      if (!fillBar) continue;

      const fillTsMs = Math.min(nowMs, Math.max(order.createdAtMs, fillBar.open_time + ONE_HOUR_MS));
      const fillPrice = order.limitPrice;

      this.store.updateOrderStatus({
        orderLinkId: order.orderLinkId,
        status: 'FILLED',
        updatedAtMs: nowMs,
        filledAtMs: fillTsMs,
        fillPrice,
      });

      const pos: PositionRecord = {
        id: `pos_${order.orderLinkId}`,
        orderLinkId: order.orderLinkId,
        signalId: order.signalId,
        symbol: order.symbol,
        side: order.side,
        qty: order.qty,
        entryPrice: fillPrice,
        slPrice: order.slPrice,
        trailingStopDist: order.trailingStopDist,
        activationPrice: order.activationPrice,
        riskUsd: order.riskUsd,
        slDistPct: order.slDistPct,
        leverage: computeZeroLiqLeverage(order.slDistPct),
        marginMode: 'ISOLATED_MARGIN',
        mode: 'SHADOW',
        status: 'OPEN',
        openedAtMs: fillTsMs,
        closedAtMs: null,
        exitPrice: null,
        realisedPnlUsd: null,
        feesUsd: 0,
        fundingUsd: 0,
        trueR: null,
        closeReason: null,
        hardwareStopVerified: true,
      };
      this.store.insertPosition(pos);
      result.filledOrderIds.push(order.orderLinkId);
      result.hardwareStopsAttached.push(pos.id);
    }

    const openShadow = this.store
      .getOpenPositions()
      .filter((p) => p.mode === 'SHADOW');

    for (const pos of openShadow) {
      const bars = await this.getBars1h(pos.symbol, options.bars1hBySymbol);
      const postEntryBars = bars.filter(
        (b) => b.open_time + ONE_HOUR_MS > pos.openedAtMs && b.open_time <= nowMs
      );

      let exitPrice: number | null = null;
      let closeReason: string | null = null;
      let closedAtMs = nowMs;

      let peak = pos.entryPrice;
      let trough = pos.entryPrice;
      let trailingActive = false;
      let currentStop = pos.slPrice;

      for (const bar of postEntryBars) {
        if (pos.side === 'LONG') {
          if (bar.low <= currentStop) {
            exitPrice = currentStop;
            closeReason = trailingActive ? 'TRAILING_CHANDELIER_1_4R' : 'STOP_LOSS';
            closedAtMs = Math.min(nowMs, bar.open_time + ONE_HOUR_MS);
            break;
          }
          if (bar.high > peak) peak = bar.high;
          if (peak >= pos.activationPrice) {
            trailingActive = true;
            const candidateTrail = peak - pos.trailingStopDist;
            if (candidateTrail > currentStop) currentStop = candidateTrail;
          }
          if (trailingActive && bar.low <= currentStop) {
            exitPrice = currentStop;
            closeReason = 'TRAILING_CHANDELIER_1_4R';
            closedAtMs = Math.min(nowMs, bar.open_time + ONE_HOUR_MS);
            break;
          }
        } else {
          if (bar.high >= currentStop) {
            exitPrice = currentStop;
            closeReason = trailingActive ? 'TRAILING_CHANDELIER_1_4R' : 'STOP_LOSS';
            closedAtMs = Math.min(nowMs, bar.open_time + ONE_HOUR_MS);
            break;
          }
          if (bar.low < trough) trough = bar.low;
          if (trough <= pos.activationPrice) {
            trailingActive = true;
            const candidateTrail = trough + pos.trailingStopDist;
            if (candidateTrail < currentStop) currentStop = candidateTrail;
          }
          if (trailingActive && bar.high >= currentStop) {
            exitPrice = currentStop;
            closeReason = 'TRAILING_CHANDELIER_1_4R';
            closedAtMs = Math.min(nowMs, bar.open_time + ONE_HOUR_MS);
            break;
          }
        }
      }

      const timeStopMs = config.timeStopHours * ONE_HOUR_MS;
      if (exitPrice === null && nowMs - pos.openedAtMs >= timeStopMs) {
        const lastBar = postEntryBars[postEntryBars.length - 1] ?? bars[bars.length - 1];
        exitPrice = lastBar ? lastBar.close : pos.entryPrice;
        closeReason = 'TIME_STOP_140H';
        closedAtMs = nowMs;
      }

      if (exitPrice !== null && closeReason !== null) {
        const grossPnl =
          pos.side === 'LONG'
            ? (exitPrice - pos.entryPrice) * pos.qty
            : (pos.entryPrice - exitPrice) * pos.qty;
        const feesUsd = Number(
          (pos.entryPrice * pos.qty * 0.0002 + exitPrice * pos.qty * 0.00055).toFixed(4)
        );
        const realisedPnlUsd = Number((grossPnl - feesUsd).toFixed(4));
        const trueR = computeTrueR(realisedPnlUsd, pos.riskUsd);

        this.store.closePosition({
          id: pos.id,
          closedAtMs,
          exitPrice,
          realisedPnlUsd,
          feesUsd,
          fundingUsd: 0,
          trueR,
          closeReason,
        });
        this.updateShadowEquity(realisedPnlUsd, config);
        result.closedPositionIds.push(pos.id);
      }
    }
  }

  private async reconcileAutoLive(
    nowMs: number,
    config: RuntimeConfig,
    options: ReconcileOnceOptions,
    result: ReconcileCycleResult
  ): Promise<void> {
    const [openOrders, livePositions, wallet] = await Promise.all([
      this.client.getOpenOrders(),
      this.client.getPositions(),
      this.client.getWalletBalance('USDT'),
    ]);

    if (wallet.totalEquityUsd > 0) {
      this.store.setPeakEquityUsd(wallet.totalEquityUsd);
    }

    const pendingLive = this.store
      .getPendingOrders()
      .filter((o) => o.mode === 'AUTO_LIVE');
    const newlyFilledPositionIds = new Set<string>();

    for (const order of pendingLive) {
      const stillOpen = openOrders.some(
        (o) =>
          o.orderLinkId === order.orderLinkId ||
          (order.bybitOrderId !== null && o.orderId === order.bybitOrderId)
      );
      if (stillOpen) continue;

      const expectedSide = order.side === 'LONG' ? 'Buy' : 'Sell';
      const livePos = livePositions.find(
        (p) =>
          normalizeBybitSymbol(p.symbol) === order.symbol &&
          p.side === expectedSide &&
          p.size > 0
      );

      if (!livePos) {
        this.store.updateOrderStatus({
          orderLinkId: order.orderLinkId,
          status: 'CANCELLED',
          updatedAtMs: nowMs,
          cancelReason: 'EXTERNAL_CANCEL_OR_REJECT',
        });
        continue;
      }

      const fillPrice = livePos.avgPrice > 0 ? livePos.avgPrice : order.limitPrice;
      this.store.updateOrderStatus({
        orderLinkId: order.orderLinkId,
        status: 'FILLED',
        updatedAtMs: nowMs,
        filledAtMs: nowMs,
        fillPrice,
      });
      result.filledOrderIds.push(order.orderLinkId);

      const posId = `pos_${order.orderLinkId}`;
      newlyFilledPositionIds.add(posId);
      const pos: PositionRecord = {
        id: posId,
        orderLinkId: order.orderLinkId,
        signalId: order.signalId,
        symbol: order.symbol,
        side: order.side,
        qty: livePos.size > 0 ? livePos.size : order.qty,
        entryPrice: fillPrice,
        slPrice: order.slPrice,
        trailingStopDist: order.trailingStopDist,
        activationPrice: order.activationPrice,
        riskUsd: order.riskUsd,
        slDistPct: order.slDistPct,
        leverage: livePos.leverage > 0 ? livePos.leverage : computeZeroLiqLeverage(order.slDistPct),
        marginMode: 'ISOLATED_MARGIN',
        mode: 'AUTO_LIVE',
        status: 'OPEN',
        openedAtMs: nowMs,
        closedAtMs: null,
        exitPrice: null,
        realisedPnlUsd: null,
        feesUsd: 0,
        fundingUsd: 0,
        trueR: null,
        closeReason: null,
        hardwareStopVerified: false,
      };
      this.store.insertPosition(pos);

      const spec = await this.engine.resolveInstrumentSpec(
        pos.symbol,
        options.instrumentOverrides
      );
      const tickSize = resolveTickSize(spec, fillPrice);
      const attach = await attachHardwareChandelier({
        client: this.client,
        symbol: pos.symbol,
        side: pos.side,
        entryPrice: fillPrice,
        slPrice: pos.slPrice,
        markPrice: livePos.markPrice > 0 ? livePos.markPrice : fillPrice,
        tickSize,
        trailR: config.trailR,
        activationR: config.activationR,
      });

      if (attach.ok) {
        this.store.markHardwareStopVerified(pos.id, true);
        result.hardwareStopsAttached.push(pos.id);
      } else {
        result.warnings.push(
          `Initial hardware chandelier failed for ${pos.symbol} (${pos.id}), will self-heal: ${attach.error ?? attach.retMsg ?? 'unknown'}`
        );
      }
    }

    const openLive = this.store
      .getOpenPositions()
      .filter((p) => p.mode === 'AUTO_LIVE');

    for (const pos of openLive) {
      const expectedSide = pos.side === 'LONG' ? 'Buy' : 'Sell';
      const livePos = livePositions.find(
        (p) =>
          normalizeBybitSymbol(p.symbol) === pos.symbol &&
          p.side === expectedSide &&
          p.size > 0
      );

      if (!livePos) {
        const bars = await this.getBars1h(pos.symbol, options.bars1hBySymbol);
        const lastClose = bars.length > 0 ? bars[bars.length - 1].close : pos.slPrice;
        const grossPnl =
          pos.side === 'LONG'
            ? (lastClose - pos.entryPrice) * pos.qty
            : (pos.entryPrice - lastClose) * pos.qty;
        const feesUsd = Number(
          (pos.entryPrice * pos.qty * 0.0002 + lastClose * pos.qty * 0.00055).toFixed(4)
        );
        const realisedPnlUsd = Number((grossPnl - feesUsd).toFixed(4));
        const trueR = computeTrueR(realisedPnlUsd, pos.riskUsd);

        this.store.closePosition({
          id: pos.id,
          closedAtMs: nowMs,
          exitPrice: lastClose,
          realisedPnlUsd,
          feesUsd,
          fundingUsd: 0,
          trueR,
          closeReason: 'BYBIT_HARDWARE_EXIT',
        });
        result.closedPositionIds.push(pos.id);
        continue;
      }

      if (
        !newlyFilledPositionIds.has(pos.id) &&
        (!pos.hardwareStopVerified || livePos.stopLoss <= 0 || livePos.trailingStop <= 0)
      ) {
        const spec = await this.engine.resolveInstrumentSpec(
          pos.symbol,
          options.instrumentOverrides
        );
        const tickSize = resolveTickSize(spec, pos.entryPrice);
        const heal = await attachHardwareChandelier({
          client: this.client,
          symbol: pos.symbol,
          side: pos.side,
          entryPrice: pos.entryPrice,
          slPrice: pos.slPrice,
          markPrice: livePos.markPrice > 0 ? livePos.markPrice : pos.entryPrice,
          tickSize,
          trailR: config.trailR,
          activationR: config.activationR,
        });

        if (heal.ok) {
          this.store.markHardwareStopVerified(pos.id, true);
          result.hardwareStopsHealed.push(pos.id);
        } else {
          result.warnings.push(
            `Self-heal chandelier failed for ${pos.symbol} (${pos.id}): ${heal.error ?? heal.retMsg ?? 'unknown'}`
          );
        }
      }

      const timeStopMs = config.timeStopHours * ONE_HOUR_MS;
      if (nowMs - pos.openedAtMs >= timeStopMs) {
        const closeSide = pos.side === 'LONG' ? 'Sell' : 'Buy';
        await this.client.placeMarketReduceOnlyOrder({
          symbol: pos.symbol,
          side: closeSide,
          qty: String(livePos.size),
          orderLinkId: buildV7OrderLinkId(`ts_${pos.signalId}`),
        });
        const exitPrice = livePos.markPrice > 0 ? livePos.markPrice : pos.entryPrice;
        const grossPnl =
          pos.side === 'LONG'
            ? (exitPrice - pos.entryPrice) * pos.qty
            : (pos.entryPrice - exitPrice) * pos.qty;
        const feesUsd = Number(
          (pos.entryPrice * pos.qty * 0.0002 + exitPrice * pos.qty * 0.00055).toFixed(4)
        );
        const realisedPnlUsd = Number((grossPnl - feesUsd).toFixed(4));
        const trueR = computeTrueR(realisedPnlUsd, pos.riskUsd);

        this.store.closePosition({
          id: pos.id,
          closedAtMs: nowMs,
          exitPrice,
          realisedPnlUsd,
          feesUsd,
          fundingUsd: 0,
          trueR,
          closeReason: 'TIME_STOP_140H',
        });
        result.closedPositionIds.push(pos.id);
      }
    }
  }

  public async reconcileOnce(options: ReconcileOnceOptions = {}): Promise<ReconcileCycleResult> {
    if (this.reconcileInFlight) {
      return {
        timestampMs: options.nowMs ?? Date.now(),
        expiredOrderIds: [],
        filledOrderIds: [],
        hardwareStopsAttached: [],
        hardwareStopsHealed: [],
        closedPositionIds: [],
        warnings: ['Reconcile skipped: previous cycle still in flight'],
      };
    }

    this.reconcileInFlight = true;
    try {
      const nowMs = options.nowMs ?? Date.now();
      const config = this.getConfig();
      const result: ReconcileCycleResult = {
        timestampMs: nowMs,
        expiredOrderIds: [],
        filledOrderIds: [],
        hardwareStopsAttached: [],
        hardwareStopsHealed: [],
        closedPositionIds: [],
        warnings: [],
      };

      await this.cancelStalePendingOrders(nowMs, config, result);
      await this.reconcileShadow(nowMs, config, options, result);

      if (config.executionMode === 'AUTO_LIVE') {
        await this.reconcileAutoLive(nowMs, config, options, result);
      }

      if (
        (result.filledOrderIds.length > 0 || result.closedPositionIds.length > 0) &&
        (options.ntfyTopic ?? process.env.NTFY_TOPIC)
      ) {
        void sendNtfyNotification({
          topic: options.ntfyTopic,
          title: `Apex v7 (${config.executionMode})`,
          message: `Fills: ${result.filledOrderIds.length}, Closed: ${result.closedPositionIds.length}, Healed: ${result.hardwareStopsHealed.length}`,
        });
      }

      return result;
    } finally {
      this.reconcileInFlight = false;
    }
  }
}
