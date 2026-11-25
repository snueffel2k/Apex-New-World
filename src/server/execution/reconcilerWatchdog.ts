import https from 'node:https';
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
import {
  type BybitClosedPnlItem,
  type BybitOpenOrderItem,
  type BybitPositionItem,
  type BybitV5Client,
} from './bybitV5Client.ts';
import {
  attachHardwareChandelier,
  ExecutionEngineV7,
  resolveTickSize,
} from './executionEngineV7.ts';
import {
  buildV7OrderLinkId,
  checkForeignBotCollision,
  computeTrueR,
  computeZeroLiqLeverage,
  formatFixedDecimal,
} from './safetyKernel.ts';

export interface NtfyNotificationParams {
  topic?: string;
  baseUrl?: string;
  title: string;
  message: string;
  priority?: 'min' | 'low' | 'default' | 'high' | 'urgent';
  tags?: string[];
}

export interface LiveAccountSnapshot {
  fetchedAtMs: number;
  openOrders: BybitOpenOrderItem[];
  livePositions: BybitPositionItem[];
  totalEquityUsd: number;
  availableBalanceUsd: number;
  marginMode: string;
  isolatedMarginVerified: boolean;
  foreignBotDetected: boolean;
  foreignBotDetails: string | null;
}

const ntfyIpv4Agent = new https.Agent({
  keepAlive: false,
  family: 4,
});

function sanitizeHeaderValue(val: string): string {
  // Use RFC-2047 UTF-8 Base64 encoding if non-ASCII characters are present, otherwise strip control chars
  const cleaned = val.replace(/[\r\n]/g, ' ').trim();
  if (/^[\x20-\x7e]*$/.test(cleaned)) {
    return cleaned;
  }
  return `=?UTF-8?B?${Buffer.from(cleaned, 'utf8').toString('base64')}?=`;
}

export async function sendNtfyNotification(params: NtfyNotificationParams): Promise<boolean> {
  const topic = (params.topic ?? process.env.NTFY_TOPIC ?? '').trim();
  if (!topic) return false;

  const baseUrl = (params.baseUrl ?? process.env.NTFY_BASE_URL ?? 'https://ntfy.sh').replace(/\/+$/, '');
  const url = `${baseUrl}/${encodeURIComponent(topic)}`;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(ok);
    };

    try {
      const parsed = new URL(url);
      const headers: Record<string, string> = {
        'Content-Type': 'text/plain; charset=utf-8',
        Title: sanitizeHeaderValue(params.title),
        Priority: params.priority ?? 'default',
      };
      if (params.tags && params.tags.length > 0) {
        headers.Tags = sanitizeHeaderValue(params.tags.join(','));
      }

      const req = https.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || 443,
          path: `${parsed.pathname}${parsed.search}`,
          method: 'POST',
          headers,
          family: 4,
          agent: ntfyIpv4Agent,
          timeout: 5_000,
        },
        (res) => {
          res.resume();
          res.on('end', () => finish((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300));
          res.on('error', () => finish(false));
        }
      );

      timer = setTimeout(() => {
        req.destroy(new Error('ntfy IPv4 request timeout'));
        finish(false);
      }, 6_000);

      req.on('timeout', () => {
        req.destroy(new Error('ntfy socket timeout'));
        finish(false);
      });
      req.on('error', () => finish(false));

      req.write(params.message);
      req.end();
    } catch {
      finish(false);
    }
  });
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
  private consecutiveReconcileErrors = 0;
  private consecutiveHourlyScanErrors = 0;
  private cachedLiveSnapshot: LiveAccountSnapshot | null = null;
  private refreshLiveSnapshotInFlight: Promise<LiveAccountSnapshot | null> | null = null;
  private readonly liveSnapshotTtlMs = 15_000;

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

  public getCachedLiveSnapshot(maxAgeMs = this.liveSnapshotTtlMs, nowMs = Date.now()): LiveAccountSnapshot | null {
    if (!this.cachedLiveSnapshot) return null;
    if (nowMs - this.cachedLiveSnapshot.fetchedAtMs > maxAgeMs) return null;
    return this.cachedLiveSnapshot;
  }

  public async refreshLiveSnapshot(
    force = false,
    nowMs = Date.now()
  ): Promise<LiveAccountSnapshot | null> {
    if (!force) {
      const cached = this.getCachedLiveSnapshot(this.liveSnapshotTtlMs, nowMs);
      if (cached) return cached;
      if (this.refreshLiveSnapshotInFlight) {
        return this.refreshLiveSnapshotInFlight;
      }
    }

    const work = (async (): Promise<LiveAccountSnapshot | null> => {
      const config = this.getConfig();
      const [openOrders, livePositions, wallet, accountInfo] = await Promise.all([
        this.client.getOpenOrders(),
        this.client.getPositions(),
        config.executionMode === 'AUTO_LIVE'
          ? this.client.getWalletBalance('USDT')
          : Promise.resolve(null),
        this.client.getAccountInfo().catch(() => null),
      ]);

      const knownSymbols = new Set([
        ...this.store.getOpenPositions('AUTO_LIVE').map((p) => normalizeBybitSymbol(p.symbol)),
        ...this.store.getPendingOrders('AUTO_LIVE').map((o) => normalizeBybitSymbol(o.symbol)),
      ]);
      const collision = checkForeignBotCollision(openOrders, livePositions, knownSymbols);

      const marginMode = String(accountInfo?.marginMode ?? '').trim().toUpperCase();
      const utaIsolated = marginMode === 'ISOLATED_MARGIN';
      const classicIsolated =
        marginMode === '' &&
        (accountInfo?.unifiedMarginStatus === undefined || accountInfo.unifiedMarginStatus < 3) &&
        (livePositions.length === 0 || livePositions.every((p) => p.tradeMode === 1));
      const isolatedMarginVerified =
        accountInfo !== null && (utaIsolated || classicIsolated);

      const snapshot: LiveAccountSnapshot = {
        fetchedAtMs: nowMs,
        openOrders,
        livePositions,
        totalEquityUsd: wallet?.totalEquityUsd ?? 0,
        availableBalanceUsd: wallet?.availableBalanceUsd ?? 0,
        marginMode,
        isolatedMarginVerified,
        foreignBotDetected: collision.collisionDetected,
        foreignBotDetails: collision.warning,
      };
      this.cachedLiveSnapshot = snapshot;
      return snapshot;
    })();

    if (!force) {
      this.refreshLiveSnapshotInFlight = work;
    }
    try {
      return await work;
    } finally {
      if (this.refreshLiveSnapshotInFlight === work) {
        this.refreshLiveSnapshotInFlight = null;
      }
    }
  }

  public start(options: {
    reconcileIntervalMs?: number;
    onHourlyScan?: () => Promise<void>;
  } = {}): void {
    const intervalMs = options.reconcileIntervalMs ?? 30_000;
    if (!this.reconcileTimer) {
      this.reconcileTimer = setInterval(() => {
        void this.reconcileOnce()
          .then((res) => {
            this.consecutiveReconcileErrors = 0;
            if (res.warnings.length > 0) {
              console.warn(`[Apex v7 Reconciler] Warnings: ${res.warnings.join(' | ')}`);
            }
          })
          .catch((err) => {
            this.consecutiveReconcileErrors++;
            const msg = err instanceof Error ? err.message : String(err);
            console.error(
              `[Apex v7 Reconciler] Cycle error #${this.consecutiveReconcileErrors}:`,
              msg
            );
            if (this.consecutiveReconcileErrors === 3 || this.consecutiveReconcileErrors % 10 === 0) {
              void sendNtfyNotification({
                title: 'Apex v7 Reconciler Error',
                message: `Consecutive errors: ${this.consecutiveReconcileErrors} · ${msg}`,
                priority: 'high',
                tags: ['warning'],
              });
            }
          });
      }, intervalMs);
    }

    if (options.onHourlyScan && !this.hourlyTimer) {
      const scheduleNext = () => {
        const delay = computeNextHourlyScanDelayMs();
        this.hourlyTimer = setTimeout(async () => {
          this.hourlyTimer = null;
          try {
            await options.onHourlyScan?.();
            this.consecutiveHourlyScanErrors = 0;
          } catch (err) {
            this.consecutiveHourlyScanErrors++;
            const msg = err instanceof Error ? err.message : String(err);
            console.error(
              `[Apex v7 HourlyScan] Scan error #${this.consecutiveHourlyScanErrors}:`,
              msg
            );
            void sendNtfyNotification({
              title: 'Apex v7 Hourly Scan Error',
              message: `Scan failed (#${this.consecutiveHourlyScanErrors}): ${msg}`,
              priority: 'high',
              tags: ['rotating_light'],
            });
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
    this.store.setPeakEquityUsd(next, 'SHADOW');
  }

  private async fetchRealizedExitAccounting(params: {
    pos: PositionRecord;
    nowMs: number;
    fallbackExitPrice: number;
  }): Promise<{
    exitPrice: number;
    realisedPnlUsd: number;
    feesUsd: number;
    fundingUsd: number;
    trueR: number;
    matchedExchange: boolean;
  }> {
    const { pos, nowMs, fallbackExitPrice } = params;
    const searchStartMs = Math.max(0, pos.openedAtMs - 10_000);
    const expectedCloseSide = pos.side === 'LONG' ? 'Sell' : 'Buy';

    let closedRecords: BybitClosedPnlItem[] = [];
    try {
      closedRecords = await this.client.getClosedPnl(pos.symbol, searchStartMs, nowMs + 60_000, 50);
    } catch {
      closedRecords = [];
    }

    const matching = closedRecords
      .filter((c) => {
        const ts = c.updatedTime || c.createdTime;
        if (ts < searchStartMs) return false;
        if (c.side && c.side !== expectedCloseSide) return false;
        return c.closedSize > 0 || c.avgExitPrice > 0;
      })
      .sort((a, b) => (b.updatedTime || b.createdTime) - (a.updatedTime || a.createdTime));

    let fundingUsd = 0;
    try {
      const settlements = await this.client.getFundingSettlements(
        pos.symbol,
        pos.openedAtMs,
        nowMs
      );
      for (const s of settlements) {
        fundingUsd += s.funding;
      }
      fundingUsd = Number(fundingUsd.toFixed(4));
    } catch {
      fundingUsd = 0;
    }

    if (matching.length > 0) {
      // Aggregate partial closing records if a position closed in multiple fills within the trade lifetime
      let totalClosedSize = 0;
      let weightedExitSum = 0;
      let totalClosedPnl = 0;
      let totalFees = 0;
      let hasExplicitFees = false;

      for (const rec of matching) {
        totalClosedPnl += rec.closedPnl;
        const sz = rec.closedSize > 0 ? rec.closedSize : pos.qty;
        if (rec.avgExitPrice > 0) {
          totalClosedSize += sz;
          weightedExitSum += rec.avgExitPrice * sz;
        }
        if (rec.openFee !== null || rec.closeFee !== null) {
          hasExplicitFees = true;
          totalFees += (rec.openFee ?? 0) + (rec.closeFee ?? 0);
        }
        // Stop aggregating once we've covered the full position size
        if (totalClosedSize >= pos.qty * 0.999) break;
      }

      const exitPrice =
        totalClosedSize > 0
          ? Number((weightedExitSum / totalClosedSize).toFixed(8))
          : matching[0].avgExitPrice > 0
            ? matching[0].avgExitPrice
            : fallbackExitPrice;

      const feesUsd = hasExplicitFees
        ? Number(totalFees.toFixed(4))
        : Number((pos.entryPrice * pos.qty * 0.0002 + exitPrice * pos.qty * 0.00055).toFixed(4));

      // Bybit V5 closedPnl already equals net PnL after fees & funding (when closedPnl != 0);
      // if closedPnl is explicitly returned, use it directly as realisedPnlUsd.
      const realisedPnlUsd = Number(totalClosedPnl.toFixed(4));
      const trueR = computeTrueR(realisedPnlUsd, pos.riskUsd);

      return {
        exitPrice,
        realisedPnlUsd,
        feesUsd,
        fundingUsd,
        trueR,
        matchedExchange: true,
      };
    }

    const grossPnl =
      pos.side === 'LONG'
        ? (fallbackExitPrice - pos.entryPrice) * pos.qty
        : (pos.entryPrice - fallbackExitPrice) * pos.qty;
    const feesUsd = Number(
      (pos.entryPrice * pos.qty * 0.0002 + fallbackExitPrice * pos.qty * 0.00055).toFixed(4)
    );
    const realisedPnlUsd = Number((grossPnl - feesUsd + fundingUsd).toFixed(4));
    const trueR = computeTrueR(realisedPnlUsd, pos.riskUsd);

    return {
      exitPrice: fallbackExitPrice,
      realisedPnlUsd,
      feesUsd,
      fundingUsd,
      trueR,
      matchedExchange: false,
    };
  }

  private async cancelStalePendingOrders(
    nowMs: number,
    config: RuntimeConfig,
    result: ReconcileCycleResult
  ): Promise<void> {
    const pending = this.store.getPendingOrders();
    const staleShadow = pending.filter(
      (o) => o.mode === 'SHADOW' && nowMs - o.createdAtMs >= config.limitTtlMs
    );
    for (const order of staleShadow) {
      this.store.updateOrderStatus({
        orderLinkId: order.orderLinkId,
        status: 'EXPIRED',
        updatedAtMs: nowMs,
        cancelReason: 'LIMIT_TTL_45M_EXPIRED',
      });
      result.expiredOrderIds.push(order.orderLinkId);
    }

    const staleLive = pending.filter(
      (o) => o.mode === 'AUTO_LIVE' && nowMs - o.createdAtMs >= config.limitTtlMs
    );
    if (staleLive.length === 0) return;

    let liveOrders: BybitOpenOrderItem[] = [];
    let livePositions: BybitPositionItem[] = [];
    try {
      [liveOrders, livePositions] = await Promise.all([
        this.client.getOpenOrders(),
        this.client.getPositions(),
      ]);
    } catch (err) {
      result.warnings.push(
        `Skipped stale live order cancel: Bybit status check failed (${err instanceof Error ? err.message : String(err)})`
      );
      return;
    }

    for (const order of staleLive) {
      await this.engine.getSymbolMutex().withLock(order.symbol, async () => {
        const currentOrder = this.store.getOrderByLinkId(order.orderLinkId);
        if (!currentOrder || currentOrder.status !== 'PENDING_LIMIT') return;

        const remoteOrder = liveOrders.find(
          (o) =>
            o.orderLinkId === order.orderLinkId ||
            (order.bybitOrderId !== null && o.orderId === order.bybitOrderId)
        );
        const expectedSide = order.side === 'LONG' ? 'Buy' : 'Sell';
        const livePos = livePositions.find(
          (p) =>
            normalizeBybitSymbol(p.symbol) === order.symbol &&
            p.side === expectedSide &&
            p.size > 0
        );

        // If already filled or partially filled on Bybit, NEVER mark EXPIRED blindly!
        if (livePos || (remoteOrder && remoteOrder.cumExecQty > 0)) {
          if (remoteOrder) {
            try {
              await this.client.cancelOrder({
                symbol: order.symbol,
                orderLinkId: order.orderLinkId,
                orderId: order.bybitOrderId ?? remoteOrder.orderId,
              });
            } catch (err) {
              result.warnings.push(
                `Cancel remainder for partially filled ${order.orderLinkId} failed: ${err instanceof Error ? err.message : String(err)}`
              );
              return;
            }
          }
          // Re-check live position after cancelling remainder and adopt into positions table
          const refreshedPos =
            livePos ??
            (await this.client.getPositions(order.symbol)).find(
              (p) =>
                normalizeBybitSymbol(p.symbol) === order.symbol &&
                p.side === expectedSide &&
                p.size > 0
            );
          if (refreshedPos) {
            const adopted = await this.adoptFilledLiveOrder(
              order,
              refreshedPos,
              nowMs,
              config,
              undefined,
              result
            );
            if (adopted) return;
          }
          // If no position yet despite partial fill claim, leave for next reconcile tick instead of marking EXPIRED
          result.warnings.push(
            `Stale order ${order.orderLinkId} had live position/partial fill; deferred EXPIRED until verified`
          );
          return;
        }

        if (!remoteOrder) {
          // Order disappeared without a live position (already filled+closed or externally cancelled)
          // Check closed-pnl/order history on next reconcile or mark CANCELLED if confirmed absent
          this.store.updateOrderStatus({
            orderLinkId: order.orderLinkId,
            status: 'CANCELLED',
            updatedAtMs: nowMs,
            cancelReason: 'LIMIT_TTL_ALREADY_CLOSED_ON_EXCHANGE',
          });
          return;
        }

        // Order is confirmed open with cumExecQty === 0 -> cancel it cleanly; only mark EXPIRED if cancel succeeds
        try {
          await this.client.cancelOrder({
            symbol: order.symbol,
            orderLinkId: order.orderLinkId,
            orderId: order.bybitOrderId ?? remoteOrder.orderId,
          });
        } catch (err) {
          result.warnings.push(
            `Cancel stale order ${order.orderLinkId} failed (kept PENDING_LIMIT for retry): ${err instanceof Error ? err.message : String(err)}`
          );
          return;
        }

        // Verify cancel did not race with a last-millisecond fill before marking EXPIRED
        try {
          const postCancelPositions = await this.client.getPositions(order.symbol);
          const racePos = postCancelPositions.find(
            (p) =>
              normalizeBybitSymbol(p.symbol) === order.symbol &&
              p.side === expectedSide &&
              p.size > 0
          );
          if (racePos) {
            await this.adoptFilledLiveOrder(order, racePos, nowMs, config, undefined, result);
            return;
          }
        } catch {
          // Proceed carefully; cancel succeeded and no prior position existed
        }

        this.store.updateOrderStatus({
          orderLinkId: order.orderLinkId,
          status: 'EXPIRED',
          updatedAtMs: nowMs,
          cancelReason: 'LIMIT_TTL_45M_EXPIRED',
        });
        result.expiredOrderIds.push(order.orderLinkId);
      });
    }
  }

  private async adoptFilledLiveOrder(
    order: OrderRecord,
    livePos: BybitPositionItem,
    nowMs: number,
    config: RuntimeConfig,
    options: ReconcileOnceOptions | undefined,
    result: ReconcileCycleResult
  ): Promise<string | null> {
    const posId = `pos_${order.orderLinkId}`;
    const alreadyOpen = this.store
      .getOpenPositions('AUTO_LIVE')
      .some((p) => p.id === posId || p.orderLinkId === order.orderLinkId);
    if (alreadyOpen) {
      return posId;
    }

    const fillPrice = livePos.avgPrice > 0 ? livePos.avgPrice : order.limitPrice;
    const actualQty = livePos.size > 0 ? livePos.size : order.qty;
    const actualSlDist = Math.abs(fillPrice - order.slPrice);
    const actualRiskUsd =
      actualQty > 0 && actualSlDist > 0
        ? Number((actualQty * actualSlDist).toFixed(4))
        : order.riskUsd;
    const pos: PositionRecord = {
      id: posId,
      orderLinkId: order.orderLinkId,
      signalId: order.signalId,
      symbol: order.symbol,
      side: order.side,
      qty: actualQty,
      entryPrice: fillPrice,
      slPrice: order.slPrice,
      trailingStopDist: order.trailingStopDist,
      activationPrice: order.activationPrice,
      riskUsd: actualRiskUsd > 0 ? actualRiskUsd : order.riskUsd,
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

    this.store.fillOrderAndInsertPosition({
      orderLinkId: order.orderLinkId,
      updatedAtMs: nowMs,
      filledAtMs: nowMs,
      fillPrice,
      bybitOrderId: order.bybitOrderId,
      position: pos,
    });
    result.filledOrderIds.push(order.orderLinkId);

    const spec = await this.engine.resolveInstrumentSpec(
      pos.symbol,
      options?.instrumentOverrides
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
      currentSl: livePos.stopLoss > 0 ? livePos.stopLoss : null,
      positionIdx: livePos.positionIdx,
    });

    if (attach.ok) {
      this.store.markHardwareStopVerified(pos.id, true);
      result.hardwareStopsAttached.push(pos.id);
    } else {
      const warnMsg = `Initial hardware chandelier failed for ${pos.symbol} (${pos.id}), will self-heal: ${attach.error ?? attach.retMsg ?? 'unknown'}`;
      result.warnings.push(warnMsg);
      void sendNtfyNotification({
        topic: options?.ntfyTopic,
        title: `Apex v7 Chandelier Attach Warning (${pos.symbol})`,
        message: warnMsg,
        priority: 'high',
        tags: ['warning'],
      });
    }

    return posId;
  }

  private async reconcileShadow(
    nowMs: number,
    config: RuntimeConfig,
    options: ReconcileOnceOptions,
    result: ReconcileCycleResult
  ): Promise<void> {
    const pendingShadow = this.store.getPendingOrders('SHADOW');

    for (const order of pendingShadow) {
      const bars = await this.getBars1h(order.symbol, options.bars1hBySymbol);
      // Evaluate 1h bars overlapping [order.createdAtMs, min(nowMs, createdAtMs + limitTtlMs)).
      // Forming-bar touch can fill within the 45m TTL; closed-bar fill sets fillTsMs to bar close.
      const eligibleBars = bars.filter(
        (b) =>
          b.open_time + ONE_HOUR_MS > order.createdAtMs &&
          b.open_time <= nowMs &&
          b.open_time < order.createdAtMs + config.limitTtlMs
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

      const fillBarCloseMs = fillBar.open_time + ONE_HOUR_MS;
      const fillTsMs =
        fillBarCloseMs <= nowMs
          ? Math.max(order.createdAtMs, fillBarCloseMs)
          : Math.max(order.createdAtMs, nowMs === fillBar.open_time ? fillBar.open_time + 1 : nowMs);
      const fillPrice = order.limitPrice;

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
      this.store.fillOrderAndInsertPosition({
        orderLinkId: order.orderLinkId,
        updatedAtMs: nowMs,
        filledAtMs: fillTsMs,
        fillPrice,
        position: pos,
      });
      result.filledOrderIds.push(order.orderLinkId);
      result.hardwareStopsAttached.push(pos.id);
    }

    const openShadow = this.store.getOpenPositions('SHADOW');

    for (const pos of openShadow) {
      const bars = await this.getBars1h(pos.symbol, options.bars1hBySymbol);
      // Anti-Schönwetter Law #1: Only evaluate closed bars strictly AFTER the fill bar
      const firstPostEntryBarOpenMs =
        pos.openedAtMs % ONE_HOUR_MS === 0
          ? pos.openedAtMs
          : Math.floor(pos.openedAtMs / ONE_HOUR_MS) * ONE_HOUR_MS + ONE_HOUR_MS;
      const postEntryBars = bars.filter(
        (b) => b.open_time >= firstPostEntryBarOpenMs && b.open_time + ONE_HOUR_MS <= nowMs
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
          // 1. Worst-case Intrabar: Check existing stop carried in from prior bars FIRST (zero same-candle lookback!)
          if (bar.low <= currentStop) {
            exitPrice = currentStop;
            closeReason = trailingActive ? 'TRAILING_CHANDELIER_1_4R' : 'STOP_LOSS';
            closedAtMs = Math.min(nowMs, bar.open_time + ONE_HOUR_MS);
            break;
          }
          // 2. Only update peak & chandelier trailing stop AFTER surviving bar `t` -> applies from bar `t + 1` onwards
          if (bar.high > peak) peak = bar.high;
          if (peak >= pos.activationPrice) {
            trailingActive = true;
            const candidateTrail = peak - pos.trailingStopDist;
            if (candidateTrail > currentStop) currentStop = candidateTrail;
          }
        } else {
          // 1. Worst-case Intrabar: Check existing stop carried in from prior bars FIRST
          if (bar.high >= currentStop) {
            exitPrice = currentStop;
            closeReason = trailingActive ? 'TRAILING_CHANDELIER_1_4R' : 'STOP_LOSS';
            closedAtMs = Math.min(nowMs, bar.open_time + ONE_HOUR_MS);
            break;
          }
          // 2. Update trough & chandelier trailing stop for bar `t + 1` onwards
          if (bar.low < trough) trough = bar.low;
          if (trough <= pos.activationPrice) {
            trailingActive = true;
            const candidateTrail = trough + pos.trailingStopDist;
            if (candidateTrail < currentStop) currentStop = candidateTrail;
          }
        }
      }

      const timeStopMs = config.timeStopHours * ONE_HOUR_MS;
      if (exitPrice === null && nowMs - pos.openedAtMs >= timeStopMs) {
        const lastBar =
          postEntryBars[postEntryBars.length - 1] ??
          bars.filter((b) => b.open_time + ONE_HOUR_MS <= nowMs).pop();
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
    const [openOrders, livePositions, wallet, accountInfo] = await Promise.all([
      this.client.getOpenOrders(),
      this.client.getPositions(),
      this.client.getWalletBalance('USDT'),
      this.client.getAccountInfo().catch(() => null),
    ]);

    if (wallet.totalEquityUsd > 0) {
      this.store.setPeakEquityUsd(wallet.totalEquityUsd, 'AUTO_LIVE');
    }

    const knownSymbols = new Set([
      ...this.store.getOpenPositions('AUTO_LIVE').map((p) => normalizeBybitSymbol(p.symbol)),
      ...this.store.getPendingOrders('AUTO_LIVE').map((o) => normalizeBybitSymbol(o.symbol)),
    ]);
    const collision = checkForeignBotCollision(openOrders, livePositions, knownSymbols);
    const marginMode = String(accountInfo?.marginMode ?? '').trim().toUpperCase();
    const utaIsolated = marginMode === 'ISOLATED_MARGIN';
    const classicIsolated =
      marginMode === '' &&
      (accountInfo?.unifiedMarginStatus === undefined || accountInfo.unifiedMarginStatus < 3) &&
      (livePositions.length === 0 || livePositions.every((p) => p.tradeMode === 1));
    this.cachedLiveSnapshot = {
      fetchedAtMs: nowMs,
      openOrders,
      livePositions,
      totalEquityUsd: wallet.totalEquityUsd,
      availableBalanceUsd: wallet.availableBalanceUsd,
      marginMode,
      isolatedMarginVerified: accountInfo !== null && (utaIsolated || classicIsolated),
      foreignBotDetected: collision.collisionDetected,
      foreignBotDetails: collision.warning,
    };

    const pendingLive = this.store.getPendingOrders('AUTO_LIVE');
    const newlyFilledPositionIds = new Set<string>();

    for (const order of pendingLive) {
      await this.engine.getSymbolMutex().withLock(order.symbol, async () => {
        const remoteOrder = openOrders.find(
          (o) =>
            o.orderLinkId === order.orderLinkId ||
            (order.bybitOrderId !== null && o.orderId === order.bybitOrderId)
        );
        const expectedSide = order.side === 'LONG' ? 'Buy' : 'Sell';
        const livePos = livePositions.find(
          (p) =>
            normalizeBybitSymbol(p.symbol) === order.symbol &&
            p.side === expectedSide &&
            p.size > 0
        );

        // P0-2: If order is still open with zero execution, wait for fill or TTL expiry
        if (remoteOrder && remoteOrder.cumExecQty <= 0 && !livePos) {
          return;
        }

        // P0-2: PartiallyFilled order with resting remainder still open on Bybit:
        // Protect the partial live position with Hardware Chandelier immediately,
        // while keeping the order PENDING_LIMIT so cancelStalePendingOrders() cancels the remainder at 45m TTL (or full fill completes cleanly).
        if (livePos && remoteOrder && remoteOrder.leavesQty > 0) {
          if (livePos.stopLoss <= 0 || livePos.trailingStop <= 0) {
            const spec = await this.engine.resolveInstrumentSpec(
              order.symbol,
              options.instrumentOverrides
            );
            const fillPrice = livePos.avgPrice > 0 ? livePos.avgPrice : order.limitPrice;
            const tickSize = resolveTickSize(spec, fillPrice);
            await attachHardwareChandelier({
              client: this.client,
              symbol: order.symbol,
              side: order.side,
              entryPrice: fillPrice,
              slPrice: order.slPrice,
              markPrice: livePos.markPrice > 0 ? livePos.markPrice : fillPrice,
              tickSize,
              trailR: config.trailR,
              activationR: config.activationR,
              currentSl: livePos.stopLoss > 0 ? livePos.stopLoss : null,
              positionIdx: livePos.positionIdx,
            });
          }
          return;
        }

        // Fully filled order (no resting remainder) -> adopt into positions table & attach Hardware Chandelier
        if (livePos) {
          const adoptedPosId = await this.adoptFilledLiveOrder(
            order,
            livePos,
            nowMs,
            config,
            options,
            result
          );
          if (adoptedPosId) {
            newlyFilledPositionIds.add(adoptedPosId);
          }
          return;
        }

        if (remoteOrder) {
          // Partially filled flag without position (transient), wait for next tick
          return;
        }

        // Neither in openOrders nor in livePositions -> check if it filled AND closed within the same tick via closed-pnl
        let closedMatches: BybitClosedPnlItem[] = [];
        try {
          closedMatches = await this.client.getClosedPnl(
            order.symbol,
            Math.max(0, order.createdAtMs - 10_000),
            nowMs + 60_000,
            20
          );
        } catch {
          closedMatches = [];
        }
        const matchedClosed = closedMatches.find((c) => {
          const ts = c.updatedTime || c.createdTime;
          return ts >= order.createdAtMs - 10_000 && c.closedSize > 0;
        });

        if (matchedClosed) {
          const fillPrice = matchedClosed.avgEntryPrice > 0 ? matchedClosed.avgEntryPrice : order.limitPrice;
          const exitPrice = matchedClosed.avgExitPrice > 0 ? matchedClosed.avgExitPrice : fillPrice;
          const posId = `pos_${order.orderLinkId}`;
          const pos: PositionRecord = {
            id: posId,
            orderLinkId: order.orderLinkId,
            signalId: order.signalId,
            symbol: order.symbol,
            side: order.side,
            qty: matchedClosed.closedSize > 0 ? matchedClosed.closedSize : order.qty,
            entryPrice: fillPrice,
            slPrice: order.slPrice,
            trailingStopDist: order.trailingStopDist,
            activationPrice: order.activationPrice,
            riskUsd: order.riskUsd,
            slDistPct: order.slDistPct,
            leverage: matchedClosed.leverage > 0 ? matchedClosed.leverage : computeZeroLiqLeverage(order.slDistPct),
            marginMode: 'ISOLATED_MARGIN',
            mode: 'AUTO_LIVE',
            status: 'OPEN',
            openedAtMs: order.createdAtMs,
            closedAtMs: null,
            exitPrice: null,
            realisedPnlUsd: null,
            feesUsd: 0,
            fundingUsd: 0,
            trueR: null,
            closeReason: null,
            hardwareStopVerified: true,
          };
          this.store.fillOrderAndInsertPosition({
            orderLinkId: order.orderLinkId,
            updatedAtMs: nowMs,
            filledAtMs: order.createdAtMs,
            fillPrice,
            bybitOrderId: order.bybitOrderId,
            position: pos,
          });
          result.filledOrderIds.push(order.orderLinkId);

          const feesUsd =
            matchedClosed.openFee !== null || matchedClosed.closeFee !== null
              ? Number(((matchedClosed.openFee ?? 0) + (matchedClosed.closeFee ?? 0)).toFixed(4))
              : Number((fillPrice * pos.qty * 0.0002 + exitPrice * pos.qty * 0.00055).toFixed(4));
          const realisedPnlUsd = Number(matchedClosed.closedPnl.toFixed(4));
          const trueR = computeTrueR(realisedPnlUsd, pos.riskUsd);
          this.store.closePosition({
            id: posId,
            closedAtMs: matchedClosed.updatedTime || nowMs,
            exitPrice,
            realisedPnlUsd,
            feesUsd,
            fundingUsd: 0,
            trueR,
            closeReason: 'BYBIT_HARDWARE_EXIT',
          });
          result.closedPositionIds.push(posId);
          return;
        }

        let cancelReason = 'EXTERNAL_CANCEL_OR_REJECT';
        try {
          const history = await this.client.getOpenOrders(order.symbol, {
            openOnly: 1,
            orderLinkId: order.orderLinkId,
          });
          const histMatch = history.find(
            (o) =>
              o.orderLinkId === order.orderLinkId ||
              (order.bybitOrderId !== null && o.orderId === order.bybitOrderId)
          );
          if (histMatch?.rejectReason) {
            cancelReason = `BYBIT_REJECT:${histMatch.rejectReason}`;
          }
        } catch {
          // Best-effort forensic enrichment
        }

        this.store.updateOrderStatus({
          orderLinkId: order.orderLinkId,
          status: 'CANCELLED',
          updatedAtMs: nowMs,
          cancelReason,
        });
      });
    }

    const openLive = this.store.getOpenPositions('AUTO_LIVE');

    for (const pos of openLive) {
      await this.engine.getSymbolMutex().withLock(pos.symbol, async () => {
        const expectedSide = pos.side === 'LONG' ? 'Buy' : 'Sell';
        const livePos = livePositions.find(
          (p) =>
            normalizeBybitSymbol(p.symbol) === pos.symbol &&
            p.side === expectedSide &&
            p.size > 0
        );

        if (!livePos) {
          const bars = await this.getBars1h(pos.symbol, options.bars1hBySymbol);
          const closedBars = bars.filter((b) => b.open_time + ONE_HOUR_MS <= nowMs);
          const fallbackExitPrice =
            closedBars.length > 0 ? closedBars[closedBars.length - 1].close : pos.slPrice;

          const acct = await this.fetchRealizedExitAccounting({
            pos,
            nowMs,
            fallbackExitPrice,
          });

          this.store.closePosition({
            id: pos.id,
            closedAtMs: nowMs,
            exitPrice: acct.exitPrice,
            realisedPnlUsd: acct.realisedPnlUsd,
            feesUsd: acct.feesUsd,
            fundingUsd: acct.fundingUsd,
            trueR: acct.trueR,
            closeReason: 'BYBIT_HARDWARE_EXIT',
          });
          result.closedPositionIds.push(pos.id);
          return;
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
            currentSl: livePos.stopLoss > 0 ? livePos.stopLoss : null,
            positionIdx: livePos.positionIdx,
          });

          if (heal.ok) {
            this.store.markHardwareStopVerified(pos.id, true);
            result.hardwareStopsHealed.push(pos.id);
          } else {
            const warnMsg = `Self-heal chandelier failed for ${pos.symbol} (${pos.id}): ${heal.error ?? heal.retMsg ?? 'unknown'}`;
            result.warnings.push(warnMsg);
            void sendNtfyNotification({
              topic: options.ntfyTopic,
              title: `Apex v7 Self-Heal Failed (${pos.symbol})`,
              message: warnMsg,
              priority: 'urgent',
              tags: ['rotating_light'],
            });
          }
        }

        const timeStopMs = config.timeStopHours * ONE_HOUR_MS;
        if (nowMs - pos.openedAtMs >= timeStopMs) {
          const closeSide = pos.side === 'LONG' ? 'Sell' : 'Buy';
          const spec = await this.engine.resolveInstrumentSpec(
            pos.symbol,
            options.instrumentOverrides
          );
          await this.client.placeMarketReduceOnlyOrder({
            symbol: pos.symbol,
            side: closeSide,
            qty: formatFixedDecimal(livePos.size, spec.qtyStep),
            orderLinkId: buildV7OrderLinkId(`ts_${pos.signalId}`),
            positionIdx: livePos.positionIdx,
          });

          const fallbackExitPrice = livePos.markPrice > 0 ? livePos.markPrice : pos.entryPrice;
          const acct = await this.fetchRealizedExitAccounting({
            pos: { ...pos, qty: livePos.size > 0 ? livePos.size : pos.qty },
            nowMs,
            fallbackExitPrice,
          });

          this.store.closePosition({
            id: pos.id,
            closedAtMs: nowMs,
            exitPrice: acct.exitPrice,
            realisedPnlUsd: acct.realisedPnlUsd,
            feesUsd: acct.feesUsd,
            fundingUsd: acct.fundingUsd,
            trueR: acct.trueR,
            closeReason: 'TIME_STOP_140H',
          });
          result.closedPositionIds.push(pos.id);
        }
      });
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

      // P0-1 & P1-4: Always check live fills/positions FIRST before cancelling stale pending orders!
      // Also keep reconciling AUTO_LIVE whenever mode === 'AUTO_LIVE' OR open AUTO_LIVE positions/pending orders exist.
      const hasLiveWork =
        config.executionMode === 'AUTO_LIVE' ||
        this.store.getOpenPositions('AUTO_LIVE').length > 0 ||
        this.store.getPendingOrders('AUTO_LIVE').length > 0;

      if (hasLiveWork) {
        await this.reconcileAutoLive(nowMs, config, options, result);
      }

      await this.reconcileShadow(nowMs, config, options, result);
      await this.cancelStalePendingOrders(nowMs, config, result);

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
