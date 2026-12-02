import https from 'node:https';
import type {
  BybitEnvironment,
  BybitInstrumentSpec,
  OhlcvBar,
  OrderRecord,
  PositionRecord,
  RuntimeConfig,
  RuntimeDiagnostics,
} from '../../shared/types.ts';
import { normalizeBybitSymbol } from '../config/universe.ts';
import { SqliteStoreV7 } from '../db/sqliteStoreV7.ts';
import { ONE_HOUR_MS } from '../quant/pureSensorV7.ts';
import {
  BybitApiError,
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
  computeCppiMultiplier,
  computeInverseVolMultiplier,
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
  stopOrders?: BybitOpenOrderItem[];
  livePositions: BybitPositionItem[];
  totalEquityUsd: number;
  availableBalanceUsd: number;
  walletMarginSchemaVerified: boolean;
  oneWayModeVerified: boolean;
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
  closedPnlGraceMs?: number;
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

const SELF_HEAL_ALERT_COOLDOWN_MS = 15 * 60_000;
const DEFAULT_CLOSED_PNL_GRACE_MS = 65_000;

function resolveOrderLimitTtlMs(
  order: Pick<OrderRecord, 'sleeve' | 'limitTtlMs'>,
  config: Pick<RuntimeConfig, 'limitTtlMs' | 's4bLimitTtlMs'>
): number {
  return (
    order.limitTtlMs ??
    (order.sleeve === 'S4B_XSEC' ? config.s4bLimitTtlMs : config.limitTtlMs)
  );
}

function resolvePosTrailR(
  pos: Pick<PositionRecord, 'sleeve' | 'trailR'>,
  config: Pick<RuntimeConfig, 'trailR' | 's4bTrailR'>
): number {
  return pos.trailR ?? (pos.sleeve === 'S4B_XSEC' ? config.s4bTrailR : config.trailR);
}

function resolvePosActivationR(
  pos: Pick<PositionRecord, 'sleeve' | 'activationR'>,
  config: Pick<RuntimeConfig, 'activationR' | 's4bActivationR'>
): number {
  return (
    pos.activationR ??
    (pos.sleeve === 'S4B_XSEC' ? config.s4bActivationR : config.activationR)
  );
}

function resolvePosTimeStopHours(
  pos: Pick<PositionRecord, 'sleeve' | 'timeStopHours'>,
  config: Pick<RuntimeConfig, 'timeStopHours' | 's4bTimeStopHours'>
): number {
  return (
    pos.timeStopHours ??
    (pos.sleeve === 'S4B_XSEC' ? config.s4bTimeStopHours : config.timeStopHours)
  );
}

function formatChandelierCloseReason(trailR: number): string {
  return `TRAILING_CHANDELIER_${String(trailR).replace('.', '_')}R`;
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

  private readonly pendingExitSinceByPos = new Map<string, number>();
  private readonly timeStopSentAtByPos = new Map<string, number>();
  private readonly forcedExitReasonByPos = new Map<string, string>();
  private readonly selfHealAlertLastSentByPos = new Map<string, number>();
  private readonly claimedClosedPnlIds = new Set<string>();
  private claimedIdsLoaded = false;
  private accountingMatchedCount = 0;
  private accountingFallbackCount = 0;
  private invariantViolationsCount = 0;
  private lastInvariantWarning: string | null = null;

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

  private ensureClaimedIdsLoaded(): void {
    if (this.claimedIdsLoaded) return;
    this.claimedIdsLoaded = true;
    const saved = this.store.getKv<string[]>('claimed_closed_pnl_order_ids');
    if (Array.isArray(saved)) {
      for (const id of saved) {
        if (typeof id === 'string' && id) this.claimedClosedPnlIds.add(id);
      }
    }
  }

  private isClosedPnlClaimed(orderId: string, envScope: BybitEnvironment): boolean {
    if (!orderId) return false;
    this.ensureClaimedIdsLoaded();
    return this.claimedClosedPnlIds.has(`${envScope}:${orderId}`);
  }

  private markClosedPnlClaimed(orderIds: readonly string[], envScope: BybitEnvironment): void {
    if (orderIds.length === 0) return;
    this.ensureClaimedIdsLoaded();
    for (const id of orderIds) {
      if (id) this.claimedClosedPnlIds.add(`${envScope}:${id}`);
    }
    const tail = Array.from(this.claimedClosedPnlIds).slice(-2_000);
    this.store.setKv('claimed_closed_pnl_order_ids', tail);
  }

  public getRuntimeDiagnostics(): RuntimeDiagnostics {
    const config = this.getConfig();
    const envScope: BybitEnvironment | undefined =
      config.executionMode === 'AUTO_LIVE' ? config.bybitEnvironment : undefined;
    const stats = this.store.getOrderOutcomesStats(config.executionMode, envScope);
    const denom = stats.filled + stats.expired;
    const fillRatePct = denom > 0 ? Number(((stats.filled / denom) * 100).toFixed(1)) : null;

    const sleeveStats = this.store.getSleevePerfStats(config.executionMode, envScope);
    const latestBreadth = this.store.getLatestBreadthSnapshot();
    const marketVolRatio24v30d = latestBreadth?.marketVolRatio24v30d ?? 1.0;
    const inverseVolMultiplier = computeInverseVolMultiplier(
      marketVolRatio24v30d,
      config.inverseVolEnabled
    );

    const currentEquityUsd =
      config.executionMode === 'SHADOW'
        ? (this.store.getKv<number>('shadow_equity_usd') ?? config.shadowEquityUsd)
        : (this.cachedLiveSnapshot?.totalEquityUsd ?? 0);
    const peakEquityUsd =
      this.store.getPeakEquityUsd(config.executionMode, envScope) ??
      (currentEquityUsd > 0 ? currentEquityUsd : 0);
    const ddPct =
      Number.isFinite(currentEquityUsd) &&
      currentEquityUsd > 0 &&
      Number.isFinite(peakEquityUsd) &&
      peakEquityUsd > 0 &&
      currentEquityUsd < peakEquityUsd
        ? Number((((peakEquityUsd - currentEquityUsd) / peakEquityUsd) * 100).toFixed(4))
        : 0;
    const cppiMultiplier = computeCppiMultiplier(ddPct, config.cppiMode);
    const effectiveRiskMultiplier = Number((inverseVolMultiplier * cppiMultiplier).toFixed(4));

    let riskVsKillSwitchWarning: string | null = null;
    if (
      config.s4bEnabled &&
      config.cppiMode === 'OFF' &&
      Math.max(config.riskPct, config.s4bRiskPct) >= 1.0 &&
      config.maxEquityDdPct <= 25.0
    ) {
      riskVsKillSwitchWarning = `Dual-Sleeve Risiko (E1 ${config.riskPct.toFixed(2)}% / S4B ${config.s4bRiskPct.toFixed(2)}%) ohne CPPI hat erhöhtes 12M Monte-Carlo Kill-Switch-Risiko beim ${config.maxEquityDdPct.toFixed(0)}% SAFE-04 Limit (empfohlen: 0.75% Balanced oder CPPI=STD).`;
    } else if (!config.s4bEnabled && config.riskPct >= 1.8 && config.maxEquityDdPct <= 25.0) {
      riskVsKillSwitchWarning = `Risiko ${config.riskPct.toFixed(1)}%/Trade erzeugt historisch ~${(config.riskPct * 13.5).toFixed(0)}%–${(config.riskPct * 15).toFixed(0)}% MaxDD und kann den ${config.maxEquityDdPct.toFixed(0)}% SAFE-04 Kill-Switch auslösen (empfohlen: 0.75%–1.5%).`;
    }

    return {
      walletMarginSchemaVerified:
        config.executionMode === 'SHADOW'
          ? true
          : (this.cachedLiveSnapshot?.walletMarginSchemaVerified ?? true),
      oneWayModeVerified:
        config.executionMode === 'SHADOW'
          ? true
          : (this.cachedLiveSnapshot?.oneWayModeVerified ?? true),
      accountingMatchedCount: this.accountingMatchedCount,
      accountingFallbackCount: this.accountingFallbackCount,
      pendingExitAccountingCount: this.pendingExitSinceByPos.size,
      filledOrdersCount: stats.filled,
      expiredOrdersCount: stats.expired,
      fillRatePct,
      invariantViolationsCount: this.invariantViolationsCount,
      lastInvariantWarning: this.lastInvariantWarning,
      riskVsKillSwitchWarning,
      sleeveStats,
      marketVolRatio24v30d,
      inverseVolMultiplier,
      cppiMultiplier,
      effectiveRiskMultiplier,
    };
  }

  private recordRuntimeInvariantViolation(warning: string): void {
    this.invariantViolationsCount++;
    this.lastInvariantWarning = warning;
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
      const envScope = config.bybitEnvironment;
      const openAutoLivePos = this.store.getOpenPositions('AUTO_LIVE', envScope);
      const [openOrders, stopOrders, livePositions, wallet, accountInfo, posMode] = await Promise.all([
        this.client.getOpenOrders(),
        openAutoLivePos.length > 0
          ? this.client.getOpenOrders(undefined, { orderFilter: 'StopOrder' }).catch(() => [])
          : Promise.resolve([]),
        this.client.getPositions(),
        config.executionMode === 'AUTO_LIVE'
          ? this.client.getWalletBalance('USDT')
          : Promise.resolve(null),
        this.client.getAccountInfo().catch(() => null),
        this.client.checkOneWayPositionMode('BTCUSDT').catch(() => ({
          oneWayMode: true,
          detectedPositionIdx: [0],
        })),
      ]);

      const knownSymbols = new Set([
        ...openAutoLivePos.map((p) => normalizeBybitSymbol(p.symbol)),
        ...this.store.getPendingOrders('AUTO_LIVE', envScope).map((o) => normalizeBybitSymbol(o.symbol)),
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
        stopOrders,
        livePositions,
        totalEquityUsd: wallet?.totalEquityUsd ?? 0,
        availableBalanceUsd: wallet?.availableBalanceUsd ?? 0,
        walletMarginSchemaVerified: wallet?.marginSchemaVerified ?? true,
        oneWayModeVerified: posMode.oneWayMode,
        marginMode,
        isolatedMarginVerified,
        foreignBotDetected: collision.collisionDetected || !posMode.oneWayMode,
        foreignBotDetails: !posMode.oneWayMode
          ? `AUTO_LIVE blocked: Bybit account is in Hedge Mode (positionIdx=${posMode.detectedPositionIdx.join(',')}); switch to One-Way Mode.`
          : collision.warning,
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
    const cached = this.engine.getCachedClosedBars1h(norm);
    if (cached && cached.length > 0) return cached;
    try {
      return await this.client.getKlines(norm, '60', 200);
    } catch {
      return [];
    }
  }

  private computeClosed1hExtremeSinceEntry(
    bars: readonly OhlcvBar[],
    side: 'LONG' | 'SHORT',
    openedAtMs: number,
    nowMs: number,
    entryPrice: number
  ): number {
    const entryBarOpenMs = Math.floor(openedAtMs / ONE_HOUR_MS) * ONE_HOUR_MS;
    const firstPostEntryBarOpenMs =
      openedAtMs - entryBarOpenMs <= 60_000 ? entryBarOpenMs : entryBarOpenMs + ONE_HOUR_MS;
    let extreme = entryPrice;
    for (const b of bars) {
      if (b.open_time < firstPostEntryBarOpenMs) continue;
      if (b.open_time + ONE_HOUR_MS > nowMs) continue;
      if (side === 'LONG') {
        if (b.high > extreme) extreme = b.high;
      } else {
        if (b.low < extreme) extreme = b.low;
      }
    }
    return extreme;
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
    envScope: BybitEnvironment;
  }): Promise<{
    exitPrice: number;
    realisedPnlUsd: number;
    feesUsd: number;
    fundingUsd: number;
    trueR: number;
    matchedExchange: boolean;
    claimedOrderIds: string[];
  }> {
    const { pos, nowMs, fallbackExitPrice, envScope } = params;
    const origOrder = this.store.getOrderByLinkId(pos.orderLinkId);
    const minCausalMs = Math.max(
      0,
      Math.min(pos.openedAtMs, origOrder?.createdAtMs ?? pos.openedAtMs)
    );
    const expectedCloseSide = pos.side === 'LONG' ? 'Sell' : 'Buy';

    let closedRecords: BybitClosedPnlItem[] = [];
    try {
      closedRecords = await this.client.getClosedPnl(pos.symbol, minCausalMs, nowMs + 60_000, 50);
    } catch {
      closedRecords = [];
    }

    const matching = closedRecords
      .filter((c) => {
        const ts = c.updatedTime || c.createdTime;
        if (ts < minCausalMs) return false;
        if (c.side && c.side !== expectedCloseSide) return false;
        if (c.orderId && this.isClosedPnlClaimed(c.orderId, envScope)) return false;
        return c.closedSize > 0 || c.avgExitPrice > 0;
      })
      .sort((a, b) => (a.updatedTime || a.createdTime) - (b.updatedTime || b.createdTime));

    let fundingUsd = 0;
    try {
      const settlements = await this.client.getFundingSettlements(
        pos.symbol,
        minCausalMs,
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
      let totalClosedSize = 0;
      let weightedExitSum = 0;
      let totalClosedPnl = 0;
      let totalFees = 0;
      let hasExplicitFees = false;
      const claimedOrderIds: string[] = [];

      for (const rec of matching) {
        totalClosedPnl += rec.closedPnl;
        if (rec.orderId) claimedOrderIds.push(rec.orderId);
        const sz = rec.closedSize > 0 ? rec.closedSize : pos.qty;
        if (rec.avgExitPrice > 0) {
          totalClosedSize += sz;
          weightedExitSum += rec.avgExitPrice * sz;
        }
        if (rec.openFee !== null || rec.closeFee !== null) {
          hasExplicitFees = true;
          totalFees += (rec.openFee ?? 0) + (rec.closeFee ?? 0);
        }
      }

      const exitPrice =
        totalClosedSize > 0
          ? Number((weightedExitSum / totalClosedSize).toFixed(8))
          : matching[0].avgExitPrice > 0
            ? matching[0].avgExitPrice
            : fallbackExitPrice;

      const effectiveQty = Math.max(pos.qty, totalClosedSize);
      const effectiveRiskUsd =
        effectiveQty > pos.qty * 1.001 && pos.qty > 0
          ? Number(((pos.riskUsd * effectiveQty) / pos.qty).toFixed(4))
          : pos.riskUsd;

      const feesUsd = hasExplicitFees
        ? Number(totalFees.toFixed(4))
        : Number((pos.entryPrice * effectiveQty * 0.0002 + exitPrice * effectiveQty * 0.00055).toFixed(4));

      // Official Bybit V5 USDT Perpetual Closed P&L already includes trading fees and pro-rated funding fees
      const realisedPnlUsd = Number(totalClosedPnl.toFixed(4));
      const trueR = computeTrueR(realisedPnlUsd, effectiveRiskUsd);

      return {
        exitPrice,
        realisedPnlUsd,
        feesUsd,
        fundingUsd,
        trueR,
        matchedExchange: true,
        claimedOrderIds,
      };
    }

    const grossPnl =
      pos.side === 'LONG'
        ? (fallbackExitPrice - pos.entryPrice) * pos.qty
        : (pos.entryPrice - fallbackExitPrice) * pos.qty;
    const feesUsd = Number(
      (pos.entryPrice * pos.qty * 0.00055 + fallbackExitPrice * pos.qty * 0.00055).toFixed(4)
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
      claimedOrderIds: [],
    };
  }

  private async cancelStalePendingOrders(
    nowMs: number,
    config: RuntimeConfig,
    result: ReconcileCycleResult
  ): Promise<void> {
    const envScope = config.bybitEnvironment;
    const staleShadow = this.store
      .getPendingOrders('SHADOW')
      .filter((o) => nowMs - o.createdAtMs >= resolveOrderLimitTtlMs(o, config));
    for (const order of staleShadow) {
      const ttlMin = Math.round(resolveOrderLimitTtlMs(order, config) / 60_000);
      this.store.updateOrderStatus({
        orderLinkId: order.orderLinkId,
        status: 'EXPIRED',
        updatedAtMs: nowMs,
        cancelReason: `LIMIT_TTL_${ttlMin}M_EXPIRED`,
      });
      result.expiredOrderIds.push(order.orderLinkId);
    }

    const staleLive = this.store
      .getPendingOrders('AUTO_LIVE', envScope)
      .filter((o) => nowMs - o.createdAtMs >= resolveOrderLimitTtlMs(o, config));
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
      try {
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
            result.warnings.push(
              `Stale order ${order.orderLinkId} had partial fill without open position; will reconcile closed-pnl`
            );
            return;
          }

          if (!remoteOrder) {
            this.store.updateOrderStatus({
              orderLinkId: order.orderLinkId,
              status: 'CANCELLED',
              updatedAtMs: nowMs,
              cancelReason: 'LIMIT_TTL_ALREADY_CLOSED_ON_EXCHANGE',
            });
            return;
          }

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
            // Proceed safely; cancel succeeded and no prior position existed
          }

          const ttlMin = Math.round(resolveOrderLimitTtlMs(order, config) / 60_000);
          this.store.updateOrderStatus({
            orderLinkId: order.orderLinkId,
            status: 'EXPIRED',
            updatedAtMs: nowMs,
            cancelReason: `LIMIT_TTL_${ttlMin}M_EXPIRED`,
          });
          result.expiredOrderIds.push(order.orderLinkId);
        });
      } catch (err) {
        result.warnings.push(
          `Stale order error on ${order.symbol}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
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
      .getOpenPositions('AUTO_LIVE', config.bybitEnvironment)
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
    const sleeve = order.sleeve ?? 'E1_PURE';
    const pos: PositionRecord = {
      id: posId,
      orderLinkId: order.orderLinkId,
      signalId: order.signalId,
      sleeve,
      symbol: order.symbol,
      side: order.side,
      qty: actualQty,
      entryPrice: fillPrice,
      slPrice: order.slPrice,
      trailingStopDist: order.trailingStopDist,
      activationPrice: order.activationPrice,
      trailR: resolvePosTrailR(order, config),
      activationR: resolvePosActivationR(order, config),
      timeStopHours: resolvePosTimeStopHours(order, config),
      riskUsd: actualRiskUsd > 0 ? actualRiskUsd : order.riskUsd,
      slDistPct: order.slDistPct,
      leverage: livePos.leverage > 0 ? livePos.leverage : computeZeroLiqLeverage(order.slDistPct),
      marginMode: 'ISOLATED_MARGIN',
      mode: 'AUTO_LIVE',
      bybitEnv: order.bybitEnv ?? config.bybitEnvironment,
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
    let tickerLastPrice: number | undefined;
    if (config.chandelierMode === 'BYBIT_LASTPRICE_TICK') {
      const bbo = await this.client.getTickerBbo(pos.symbol).catch(() => null);
      tickerLastPrice = bbo?.lastPrice;
    }

    const attach = await attachHardwareChandelier({
      client: this.client,
      symbol: pos.symbol,
      side: pos.side,
      entryPrice: fillPrice,
      slPrice: pos.slPrice,
      markPrice: livePos.markPrice > 0 ? livePos.markPrice : fillPrice,
      lastPrice: tickerLastPrice,
      tickSize,
      trailR: resolvePosTrailR(pos, config),
      activationR: resolvePosActivationR(pos, config),
      trailingStopDistOverride: pos.trailingStopDist,
      activationPriceOverride: pos.activationPrice,
      chandelierMode: config.chandelierMode,
      closed1hExtremePrice: fillPrice,
      currentSl: livePos.stopLoss > 0 ? livePos.stopLoss : null,
      currentTrailingStop: livePos.trailingStop > 0 ? livePos.trailingStop : null,
      positionIdx: livePos.positionIdx,
    });

    if (attach.ok) {
      this.store.markHardwareStopVerified(pos.id, true);
      this.store.updatePositionSlPrice(pos.id, attach.stopLoss);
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
    const isIocMode = config.entryOrderType === 'IOC_LIMIT';
    // Realistic 2 bps passive queue-cross requirement for SHADOW PostOnly (prevents 100% open-touch mirage)
    const postOnlyCrossFrac = 0.0002;

    for (const order of pendingShadow) {
      const bars = await this.getBars1h(order.symbol, options.bars1hBySymbol);
      const orderLimitTtlMs = resolveOrderLimitTtlMs(order, config);
      const eligibleBars = bars.filter(
        (b) =>
          b.open_time + ONE_HOUR_MS > order.createdAtMs &&
          b.open_time <= nowMs &&
          b.open_time < order.createdAtMs + orderLimitTtlMs
      );

      let fillBar: OhlcvBar | null = null;
      let fillPrice = order.limitPrice;

      if (isIocMode && eligibleBars.length > 0) {
        fillBar = eligibleBars[0];
        fillPrice = order.limitPrice;
      } else {
        for (const bar of eligibleBars) {
          const triggerPrice =
            order.side === 'LONG'
              ? order.limitPrice * (1 - postOnlyCrossFrac)
              : order.limitPrice * (1 + postOnlyCrossFrac);
          const crossed =
            order.side === 'LONG' ? bar.low <= triggerPrice : bar.high >= triggerPrice;
          if (crossed) {
            fillBar = bar;
            break;
          }
        }
      }

      if (!fillBar) continue;

      const fillBarCloseMs = fillBar.open_time + ONE_HOUR_MS;
      const fillTsMs = isIocMode
        ? order.createdAtMs
        : fillBarCloseMs <= nowMs
          ? Math.max(order.createdAtMs, fillBarCloseMs)
          : Math.max(order.createdAtMs, nowMs === fillBar.open_time ? fillBar.open_time + 1 : nowMs);

      const sleeve = order.sleeve ?? 'E1_PURE';
      const pos: PositionRecord = {
        id: `pos_${order.orderLinkId}`,
        orderLinkId: order.orderLinkId,
        signalId: order.signalId,
        sleeve,
        symbol: order.symbol,
        side: order.side,
        qty: order.qty,
        entryPrice: fillPrice,
        slPrice: order.slPrice,
        trailingStopDist: order.trailingStopDist,
        activationPrice: order.activationPrice,
        trailR: resolvePosTrailR(order, config),
        activationR: resolvePosActivationR(order, config),
        timeStopHours: resolvePosTimeStopHours(order, config),
        riskUsd: order.riskUsd,
        slDistPct: order.slDistPct,
        leverage: computeZeroLiqLeverage(order.slDistPct),
        marginMode: 'ISOLATED_MARGIN',
        mode: 'SHADOW',
        bybitEnv: 'ALL',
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

      // Anti-Mirage Fix: For passive mid-bar fills, if the fill bar itself crashed through initial SL, record same-hour stop-out!
      const fillBarHitSl =
        order.side === 'LONG' ? fillBar.low <= order.slPrice : fillBar.high >= order.slPrice;
      if (!isIocMode && fillBarHitSl && fillBarCloseMs <= nowMs) {
        const entryFeeRate = 0.0002;
        const exitPrice = order.slPrice;
        const grossPnl =
          pos.side === 'LONG'
            ? (exitPrice - pos.entryPrice) * pos.qty
            : (pos.entryPrice - exitPrice) * pos.qty;
        const feesUsd = Number(
          (pos.entryPrice * pos.qty * entryFeeRate + exitPrice * pos.qty * 0.00055).toFixed(4)
        );
        const realisedPnlUsd = Number((grossPnl - feesUsd).toFixed(4));
        const trueR = computeTrueR(realisedPnlUsd, pos.riskUsd);
        this.store.closePosition({
          id: pos.id,
          closedAtMs: Math.min(nowMs, fillBarCloseMs),
          exitPrice,
          realisedPnlUsd,
          feesUsd,
          fundingUsd: 0,
          trueR,
          closeReason: 'STOP_LOSS',
        });
        this.updateShadowEquity(realisedPnlUsd, config);
        result.closedPositionIds.push(pos.id);
      }
    }

    const openShadow = this.store.getOpenPositions('SHADOW');

    for (const pos of openShadow) {
      const bars = await this.getBars1h(pos.symbol, options.bars1hBySymbol);
      const entryBarOpenMs = Math.floor(pos.openedAtMs / ONE_HOUR_MS) * ONE_HOUR_MS;
      const firstPostEntryBarOpenMs =
        pos.openedAtMs - entryBarOpenMs <= 60_000 ? entryBarOpenMs : entryBarOpenMs + ONE_HOUR_MS;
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

      const posTrailReason = formatChandelierCloseReason(resolvePosTrailR(pos, config));
      const isBarCloseTrail = config.chandelierMode === 'BAR_1H_MARK';
      for (const bar of postEntryBars) {
        if (pos.side === 'LONG') {
          if (bar.low <= currentStop) {
            exitPrice = isBarCloseTrail ? Math.min(bar.open, currentStop) : currentStop;
            closeReason = trailingActive ? posTrailReason : 'STOP_LOSS';
            closedAtMs = Math.min(nowMs, bar.open_time + ONE_HOUR_MS);
            break;
          }
          if (bar.high > peak) peak = bar.high;
          if (peak >= pos.activationPrice) {
            trailingActive = true;
            const candidateTrail = peak - pos.trailingStopDist;
            if (candidateTrail > currentStop) currentStop = candidateTrail;
          }
        } else {
          if (bar.high >= currentStop) {
            exitPrice = isBarCloseTrail ? Math.max(bar.open, currentStop) : currentStop;
            closeReason = trailingActive ? posTrailReason : 'STOP_LOSS';
            closedAtMs = Math.min(nowMs, bar.open_time + ONE_HOUR_MS);
            break;
          }
          if (bar.low < trough) trough = bar.low;
          if (trough <= pos.activationPrice) {
            trailingActive = true;
            const candidateTrail = trough + pos.trailingStopDist;
            if (candidateTrail < currentStop) currentStop = candidateTrail;
          }
        }
      }

      const posTimeStopHours = resolvePosTimeStopHours(pos, config);
      const timeStopMs = posTimeStopHours * ONE_HOUR_MS;
      if (exitPrice === null && nowMs - pos.openedAtMs >= timeStopMs) {
        const lastBar =
          postEntryBars[postEntryBars.length - 1] ??
          bars.filter((b) => b.open_time + ONE_HOUR_MS <= nowMs).pop();
        exitPrice = lastBar ? lastBar.close : pos.entryPrice;
        closeReason = `TIME_STOP_${posTimeStopHours}H`;
        closedAtMs = nowMs;
      }

      if (exitPrice !== null && closeReason !== null) {
        const entryFeeRate = isIocMode ? 0.00055 : 0.0002;
        const grossPnl =
          pos.side === 'LONG'
            ? (exitPrice - pos.entryPrice) * pos.qty
            : (pos.entryPrice - exitPrice) * pos.qty;
        const feesUsd = Number(
          (pos.entryPrice * pos.qty * entryFeeRate + exitPrice * pos.qty * 0.00055).toFixed(4)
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
    const envScope = config.bybitEnvironment;
    const graceMs = options.closedPnlGraceMs ?? DEFAULT_CLOSED_PNL_GRACE_MS;

    const openAutoLivePos = this.store.getOpenPositions('AUTO_LIVE', envScope);
    const [openOrders, stopOrders, livePositions, wallet, accountInfo, posMode] = await Promise.all([
      this.client.getOpenOrders(),
      openAutoLivePos.length > 0
        ? this.client.getOpenOrders(undefined, { orderFilter: 'StopOrder' }).catch(() => [])
        : Promise.resolve([]),
      this.client.getPositions(),
      this.client.getWalletBalance('USDT'),
      this.client.getAccountInfo().catch(() => null),
      this.client.checkOneWayPositionMode('BTCUSDT').catch(() => ({
        oneWayMode: true,
        detectedPositionIdx: [0],
      })),
    ]);

    if (wallet.totalEquityUsd > 0) {
      this.store.setPeakEquityUsd(wallet.totalEquityUsd, 'AUTO_LIVE', envScope);
    }

    // Runtime self-audit check: if live positions/orders exist on UTA Isolated, availableBalance should reflect margin lock!
    if (
      (livePositions.length > 0 || openOrders.length > 0) &&
      !wallet.marginSchemaVerified
    ) {
      const warn =
        'WALLET_SCHEMA_DRIFT: Bybit /v5/account/wallet-balance returned no explicit Isolated Margin deduction fields while positions/orders are open.';
      this.recordRuntimeInvariantViolation(warn);
      result.warnings.push(warn);
    }

    const knownSymbols = new Set([
      ...openAutoLivePos.map((p) => normalizeBybitSymbol(p.symbol)),
      ...this.store.getPendingOrders('AUTO_LIVE', envScope).map((o) => normalizeBybitSymbol(o.symbol)),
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
      stopOrders,
      livePositions,
      totalEquityUsd: wallet.totalEquityUsd,
      availableBalanceUsd: wallet.availableBalanceUsd,
      walletMarginSchemaVerified: wallet.marginSchemaVerified,
      oneWayModeVerified: posMode.oneWayMode,
      marginMode,
      isolatedMarginVerified: accountInfo !== null && (utaIsolated || classicIsolated),
      foreignBotDetected: collision.collisionDetected || !posMode.oneWayMode,
      foreignBotDetails: !posMode.oneWayMode
        ? `AUTO_LIVE blocked: Bybit account is in Hedge Mode (positionIdx=${posMode.detectedPositionIdx.join(',')}); switch to One-Way Mode.`
        : collision.warning,
    };

    const pendingLive = this.store.getPendingOrders('AUTO_LIVE', envScope);
    const newlyFilledPositionIds = new Set<string>();

    for (const order of pendingLive) {
      try {
        await this.engine.getSymbolMutex().withLock(order.symbol, async () => {
          const remoteOrder = openOrders.find(
            (o) =>
              o.orderLinkId === order.orderLinkId ||
              (order.bybitOrderId !== null && o.orderId === order.bybitOrderId)
          );
          const expectedSide = order.side === 'LONG' ? 'Buy' : 'Sell';
          const expectedCloseSide = order.side === 'LONG' ? 'Sell' : 'Buy';
          const livePos = livePositions.find(
            (p) =>
              normalizeBybitSymbol(p.symbol) === order.symbol &&
              p.side === expectedSide &&
              p.size > 0
          );

          // Order still resting with zero execution
          if (remoteOrder && remoteOrder.cumExecQty <= 0 && !livePos) {
            return;
          }

          // PartiallyFilled order with live position AND resting remainder still open on Bybit:
          if (livePos && remoteOrder && remoteOrder.leavesQty > 0) {
            const needsInitialStop = livePos.stopLoss <= 0;
            const needsTickTrail =
              config.chandelierMode === 'BYBIT_LASTPRICE_TICK' && livePos.trailingStop <= 0;

            if (needsInitialStop || needsTickTrail) {
              const spec = await this.engine.resolveInstrumentSpec(
                order.symbol,
                options.instrumentOverrides
              );
              const fillPrice = livePos.avgPrice > 0 ? livePos.avgPrice : order.limitPrice;
              const tickSize = resolveTickSize(spec, fillPrice);
              const attachRes = await attachHardwareChandelier({
                client: this.client,
                symbol: order.symbol,
                side: order.side,
                entryPrice: fillPrice,
                slPrice: order.slPrice,
                markPrice: livePos.markPrice > 0 ? livePos.markPrice : fillPrice,
                tickSize,
                trailR: resolvePosTrailR(order, config),
                activationR: resolvePosActivationR(order, config),
                trailingStopDistOverride: order.trailingStopDist,
                activationPriceOverride: order.activationPrice,
                chandelierMode: config.chandelierMode,
                currentSl: livePos.stopLoss > 0 ? livePos.stopLoss : null,
                currentTrailingStop: livePos.trailingStop > 0 ? livePos.trailingStop : null,
                positionIdx: livePos.positionIdx,
              });
              // Bybit 110059/110060 forbids modifying TP/SL while a partially filled order with attached SL is open;
              // if order/create already set livePos.stopLoss > 0, the partial fill is already hardware-protected!
              if (!attachRes.ok && livePos.stopLoss <= 0) {
                result.warnings.push(
                  `Partial-fill SL attach warning on ${order.symbol}: ${attachRes.error ?? attachRes.retMsg ?? 'unknown'}`
                );
              }
            }
            return;
          }

          // Partial fill whose partial position ALREADY hit SL & closed while resting remainder is STILL open on Bybit!
          // Immediately cancel the resting remainder so it can NEVER fill a second entry after stopping out!
          if (!livePos && remoteOrder && remoteOrder.cumExecQty > 0 && remoteOrder.leavesQty > 0) {
            try {
              await this.client.cancelOrder({
                symbol: order.symbol,
                orderLinkId: order.orderLinkId,
                orderId: order.bybitOrderId ?? remoteOrder.orderId,
              });
            } catch (err) {
              result.warnings.push(
                `Failed to cancel orphan partial remainder ${order.orderLinkId}: ${err instanceof Error ? err.message : String(err)}`
              );
              return;
            }
            // Fall through to closed-pnl accounting below to record the closed partial fill!
          }

          // Fully filled order (or partial after remainder cancelled with livePos) -> adopt into positions table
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

          if (remoteOrder && remoteOrder.cumExecQty <= 0) {
            return;
          }

          // Inspect Bybit order history FIRST so cancelled 0-fill IOC/PostOnly orders NEVER claim a prior trade's closed-pnl!
          let histMatch: BybitOpenOrderItem | undefined;
          try {
            const history = await this.client.getOpenOrders(order.symbol, {
              openOnly: 1,
              orderLinkId: order.orderLinkId,
            });
            histMatch = history.find(
              (o) =>
                o.orderLinkId === order.orderLinkId ||
                (order.bybitOrderId !== null && o.orderId === order.bybitOrderId)
            );
          } catch {
            histMatch = undefined;
          }

          const executedQty = Math.max(remoteOrder?.cumExecQty ?? 0, histMatch?.cumExecQty ?? 0);
          if (histMatch && executedQty <= 0) {
            const cancelReason = histMatch.rejectReason
              ? `BYBIT_REJECT:${histMatch.rejectReason}`
              : 'ZERO_FILL_CANCELLED';
            this.store.updateOrderStatus({
              orderLinkId: order.orderLinkId,
              status: 'CANCELLED',
              updatedAtMs: nowMs,
              cancelReason,
            });
            return;
          }

          // Order genuinely executed (or history unavailable) and position already closed -> match unclaimed closed-pnl causally!
          let closedMatches: BybitClosedPnlItem[] = [];
          try {
            closedMatches = await this.client.getClosedPnl(
              order.symbol,
              order.createdAtMs,
              nowMs + 60_000,
              20
            );
          } catch {
            closedMatches = [];
          }
          const matchingClosedList = closedMatches
            .filter((c) => {
              const ts = c.updatedTime || c.createdTime;
              if (ts < order.createdAtMs) return false;
              if (c.side && c.side !== expectedCloseSide) return false;
              if (c.orderId && this.isClosedPnlClaimed(c.orderId, envScope)) return false;
              return c.closedSize > 0;
            })
            .sort((a, b) => (a.updatedTime || a.createdTime) - (b.updatedTime || b.createdTime));

          if (matchingClosedList.length > 0) {
            const claimedIds = matchingClosedList.map((c) => c.orderId).filter(Boolean);
            this.markClosedPnlClaimed(claimedIds, envScope);
            this.pendingExitSinceByPos.delete(order.orderLinkId);

            let totalSize = 0;
            let weightedEntry = 0;
            let weightedExit = 0;
            let totalPnl = 0;
            let totalFees = 0;
            let hasFees = false;
            let lastUpdated = nowMs;

            for (const c of matchingClosedList) {
              const sz = c.closedSize > 0 ? c.closedSize : order.qty;
              totalSize += sz;
              weightedEntry += (c.avgEntryPrice > 0 ? c.avgEntryPrice : order.limitPrice) * sz;
              weightedExit += (c.avgExitPrice > 0 ? c.avgExitPrice : order.limitPrice) * sz;
              totalPnl += c.closedPnl;
              if (c.openFee !== null || c.closeFee !== null) {
                hasFees = true;
                totalFees += (c.openFee ?? 0) + (c.closeFee ?? 0);
              }
              if (c.updatedTime > 0) lastUpdated = c.updatedTime;
            }

            const actualQty = totalSize > 0 ? Number(totalSize.toFixed(10)) : order.qty;
            const fillPrice =
              totalSize > 0 ? Number((weightedEntry / totalSize).toFixed(8)) : order.limitPrice;
            const exitPrice =
              totalSize > 0 ? Number((weightedExit / totalSize).toFixed(8)) : fillPrice;
            const actualSlDist = Math.abs(fillPrice - order.slPrice);
            const scaledRiskUsd =
              actualQty > 0 && actualSlDist > 0
                ? Number((actualQty * actualSlDist).toFixed(4))
                : order.riskUsd;
            const posId = `pos_${order.orderLinkId}`;
            const firstMatch = matchingClosedList[0];
            const sleeve = order.sleeve ?? 'E1_PURE';
            const pos: PositionRecord = {
              id: posId,
              orderLinkId: order.orderLinkId,
              signalId: order.signalId,
              sleeve,
              symbol: order.symbol,
              side: order.side,
              qty: actualQty,
              entryPrice: fillPrice,
              slPrice: order.slPrice,
              trailingStopDist: order.trailingStopDist,
              activationPrice: order.activationPrice,
              trailR: resolvePosTrailR(order, config),
              activationR: resolvePosActivationR(order, config),
              timeStopHours: resolvePosTimeStopHours(order, config),
              riskUsd: scaledRiskUsd > 0 ? scaledRiskUsd : order.riskUsd,
              slDistPct: order.slDistPct,
              leverage: firstMatch.leverage > 0 ? firstMatch.leverage : computeZeroLiqLeverage(order.slDistPct),
              marginMode: 'ISOLATED_MARGIN',
              mode: 'AUTO_LIVE',
              bybitEnv: order.bybitEnv ?? envScope,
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

            let fundingUsd = 0;
            try {
              const settlements = await this.client.getFundingSettlements(
                order.symbol,
                order.createdAtMs,
                nowMs
              );
              for (const s of settlements) fundingUsd += s.funding;
              fundingUsd = Number(fundingUsd.toFixed(4));
            } catch {
              fundingUsd = 0;
            }

            const feesUsd = hasFees
              ? Number(totalFees.toFixed(4))
              : Number((fillPrice * pos.qty * 0.0002 + exitPrice * pos.qty * 0.00055).toFixed(4));
            const realisedPnlUsd = Number(totalPnl.toFixed(4));
            const trueR = computeTrueR(realisedPnlUsd, pos.riskUsd);
            this.store.closePosition({
              id: posId,
              closedAtMs: lastUpdated,
              exitPrice,
              realisedPnlUsd,
              feesUsd,
              fundingUsd,
              trueR,
              closeReason: 'BYBIT_HARDWARE_EXIT',
            });
            this.accountingMatchedCount++;
            result.closedPositionIds.push(posId);
            return;
          }

          // If order had genuine execution (`executedQty > 0`), wait up to graceMs for async closed-pnl settlement!
          if (executedQty > 0 && graceMs > 0) {
            const firstWait = this.pendingExitSinceByPos.get(order.orderLinkId);
            if (firstWait === undefined) {
              this.pendingExitSinceByPos.set(order.orderLinkId, nowMs);
              return;
            }
            if (nowMs - firstWait < graceMs) {
              return;
            }
            this.pendingExitSinceByPos.delete(order.orderLinkId);
          }

          const cancelReason = histMatch?.rejectReason
            ? `BYBIT_REJECT:${histMatch.rejectReason}`
            : 'EXTERNAL_CANCEL_OR_REJECT';

          this.store.updateOrderStatus({
            orderLinkId: order.orderLinkId,
            status: 'CANCELLED',
            updatedAtMs: nowMs,
            cancelReason,
          });
        });
      } catch (err) {
        result.warnings.push(
          `Reconcile pending order error on ${order.symbol}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    const openLive = this.store.getOpenPositions('AUTO_LIVE', envScope);

    for (const pos of openLive) {
      try {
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
              envScope,
            });

            if (!acct.matchedExchange && graceMs > 0) {
              const firstMissingMs = this.pendingExitSinceByPos.get(pos.id);
              if (firstMissingMs === undefined) {
                this.pendingExitSinceByPos.set(pos.id, nowMs);
                return;
              }
              if (nowMs - firstMissingMs < graceMs) {
                return;
              }
            }

            if (acct.claimedOrderIds.length > 0) {
              this.markClosedPnlClaimed(acct.claimedOrderIds, envScope);
            }
            const wasForcedExitReason = this.forcedExitReasonByPos.get(pos.id);
            const hadTimeStopSent = this.timeStopSentAtByPos.has(pos.id);
            this.pendingExitSinceByPos.delete(pos.id);
            this.timeStopSentAtByPos.delete(pos.id);
            this.forcedExitReasonByPos.delete(pos.id);
            if (acct.matchedExchange) this.accountingMatchedCount++;
            else this.accountingFallbackCount++;

            this.store.closePosition({
              id: pos.id,
              closedAtMs: nowMs,
              exitPrice: acct.exitPrice,
              realisedPnlUsd: acct.realisedPnlUsd,
              feesUsd: acct.feesUsd,
              fundingUsd: acct.fundingUsd,
              trueR: acct.trueR,
              closeReason:
                wasForcedExitReason ??
                (hadTimeStopSent
                  ? `TIME_STOP_${resolvePosTimeStopHours(pos, config)}H`
                  : 'BYBIT_HARDWARE_EXIT'),
            });
            result.closedPositionIds.push(pos.id);
            return;
          }

          // Position is still alive on exchange -> clear any transient missing-position grace state
          this.pendingExitSinceByPos.delete(pos.id);

          // 1. Hardware Stop Self-Heal & BAR_1H_MARK Closed-1h-Bar Chandelier Ratchet / Immediate Breach Exit
          if (!newlyFilledPositionIds.has(pos.id)) {
            const isBar1hMode = config.chandelierMode === 'BAR_1H_MARK';
            let closed1hExtreme = pos.entryPrice;
            if (isBar1hMode) {
              const bars1h = await this.getBars1h(pos.symbol, options.bars1hBySymbol);
              closed1hExtreme = this.computeClosed1hExtremeSinceEntry(
                bars1h,
                pos.side,
                pos.openedAtMs,
                nowMs,
                pos.entryPrice
              );
            }

            const chandelierActivated =
              isBar1hMode &&
              (pos.side === 'LONG'
                ? closed1hExtreme >= pos.activationPrice - 1e-12
                : closed1hExtreme <= pos.activationPrice + 1e-12);
            const candidateChandelierSl =
              pos.side === 'LONG'
                ? closed1hExtreme - pos.trailingStopDist
                : closed1hExtreme + pos.trailingStopDist;

            const needsTickHeal =
              !isBar1hMode &&
              (!pos.hardwareStopVerified || livePos.stopLoss <= 0 || livePos.trailingStop <= 0);
            const needsBar1hSync =
              isBar1hMode &&
              (!pos.hardwareStopVerified ||
                livePos.stopLoss <= 0 ||
                livePos.trailingStop > 0 ||
                (chandelierActivated &&
                  (pos.side === 'LONG'
                    ? candidateChandelierSl > livePos.stopLoss + 1e-9
                    : candidateChandelierSl < livePos.stopLoss - 1e-9)));

            if (needsTickHeal || needsBar1hSync) {
              const spec = await this.engine.resolveInstrumentSpec(
                pos.symbol,
                options.instrumentOverrides
              );
              const tickSize = resolveTickSize(spec, pos.entryPrice);

              // CRITICAL: If a 1h candle pumped past activation and pulled back >1.4R BEFORE closing,
              // `livePos.markPrice` is ALREADY past `candidateChandelierSl` (so Bybit /trading-stop cannot place a resting SL).
              // Execute immediate reduceOnly Market close to lock in the 1.4R Chandelier exit!
              const chandelierAlreadyBreached =
                chandelierActivated &&
                livePos.markPrice > 0 &&
                (pos.side === 'LONG'
                  ? livePos.markPrice <= candidateChandelierSl + 3 * tickSize
                  : livePos.markPrice >= candidateChandelierSl - 3 * tickSize);

              if (chandelierAlreadyBreached) {
                const closeSide = pos.side === 'LONG' ? 'Sell' : 'Buy';
                const posTrailReason = formatChandelierCloseReason(resolvePosTrailR(pos, config));
                if (!this.forcedExitReasonByPos.has(pos.id)) {
                  try {
                    await this.client.placeMarketReduceOnlyOrder({
                      symbol: pos.symbol,
                      side: closeSide,
                      qty: formatFixedDecimal(livePos.size, spec.qtyStep),
                      orderLinkId: buildV7OrderLinkId(`ch_${pos.orderLinkId.slice(3)}`),
                      positionIdx: livePos.positionIdx,
                    });
                    this.forcedExitReasonByPos.set(pos.id, posTrailReason);
                  } catch (err) {
                    if (err instanceof BybitApiError && err.retCode === 110017) {
                      this.forcedExitReasonByPos.set(pos.id, posTrailReason);
                    } else {
                      throw err;
                    }
                  }
                }

                const acct = await this.fetchRealizedExitAccounting({
                  pos: { ...pos, qty: livePos.size > 0 ? livePos.size : pos.qty },
                  nowMs,
                  fallbackExitPrice: livePos.markPrice,
                  envScope,
                });
                if (!acct.matchedExchange && graceMs > 0) {
                  this.pendingExitSinceByPos.set(pos.id, nowMs);
                  return;
                }
                if (acct.claimedOrderIds.length > 0) {
                  this.markClosedPnlClaimed(acct.claimedOrderIds, envScope);
                }
                this.pendingExitSinceByPos.delete(pos.id);
                this.forcedExitReasonByPos.delete(pos.id);
                if (acct.matchedExchange) this.accountingMatchedCount++;
                else this.accountingFallbackCount++;

                this.store.closePosition({
                  id: pos.id,
                  closedAtMs: nowMs,
                  exitPrice: acct.exitPrice,
                  realisedPnlUsd: acct.realisedPnlUsd,
                  feesUsd: acct.feesUsd,
                  fundingUsd: acct.fundingUsd,
                  trueR: acct.trueR,
                  closeReason: posTrailReason,
                });
                result.closedPositionIds.push(pos.id);
                return;
              }

              let tickerLastPrice: number | undefined;
              if (!isBar1hMode) {
                const bbo = await this.client.getTickerBbo(pos.symbol).catch(() => null);
                tickerLastPrice = bbo?.lastPrice;
              }

              const heal = await attachHardwareChandelier({
                client: this.client,
                symbol: pos.symbol,
                side: pos.side,
                entryPrice: pos.entryPrice,
                slPrice: pos.slPrice,
                markPrice: livePos.markPrice > 0 ? livePos.markPrice : pos.entryPrice,
                lastPrice: tickerLastPrice,
                tickSize,
                trailR: resolvePosTrailR(pos, config),
                activationR: resolvePosActivationR(pos, config),
                trailingStopDistOverride: pos.trailingStopDist,
                activationPriceOverride: pos.activationPrice,
                chandelierMode: config.chandelierMode,
                closed1hExtremePrice: closed1hExtreme,
                currentSl: livePos.stopLoss > 0 ? livePos.stopLoss : null,
                currentTrailingStop: livePos.trailingStop > 0 ? livePos.trailingStop : null,
                positionIdx: livePos.positionIdx,
              });

              if (heal.ok) {
                this.store.markHardwareStopVerified(pos.id, true);
                this.store.updatePositionSlPrice(pos.id, heal.stopLoss);
                if (!heal.skippedUnchanged) {
                  result.hardwareStopsHealed.push(pos.id);
                }
              } else {
                const warnMsg = `Self-heal chandelier failed for ${pos.symbol} (${pos.id}): ${heal.error ?? heal.retMsg ?? 'unknown'}`;
                result.warnings.push(warnMsg);
                const lastAlertMs = this.selfHealAlertLastSentByPos.get(pos.id) ?? -Infinity;
                if (nowMs - lastAlertMs >= SELF_HEAL_ALERT_COOLDOWN_MS) {
                  this.selfHealAlertLastSentByPos.set(pos.id, nowMs);
                  void sendNtfyNotification({
                    topic: options.ntfyTopic,
                    title: `Apex v7 Self-Heal Failed (${pos.symbol})`,
                    message: warnMsg,
                    priority: 'urgent',
                    tags: ['rotating_light'],
                  });
                }
              }
            }
          }

          // 2. Per-sleeve Time-Stop (140h E1 / 120h S4B) with 110017 SL-race safety & eventual-consistency closed-pnl grace
          const posTimeStopHours = resolvePosTimeStopHours(pos, config);
          const timeStopReason = `TIME_STOP_${posTimeStopHours}H`;
          const timeStopMs = posTimeStopHours * ONE_HOUR_MS;
          if (nowMs - pos.openedAtMs >= timeStopMs) {
            const closeSide = pos.side === 'LONG' ? 'Sell' : 'Buy';
            const spec = await this.engine.resolveInstrumentSpec(
              pos.symbol,
              options.instrumentOverrides
            );

            if (!this.timeStopSentAtByPos.has(pos.id)) {
              try {
                await this.client.placeMarketReduceOnlyOrder({
                  symbol: pos.symbol,
                  side: closeSide,
                  qty: formatFixedDecimal(livePos.size, spec.qtyStep),
                  orderLinkId: buildV7OrderLinkId(`ts_${pos.orderLinkId.slice(3)}`),
                  positionIdx: livePos.positionIdx,
                });
                this.timeStopSentAtByPos.set(pos.id, nowMs);
                this.forcedExitReasonByPos.set(pos.id, timeStopReason);
              } catch (err) {
                // 110017: Hardware SL/Chandelier closed the position milliseconds before our reduceOnly order arrived!
                if (err instanceof BybitApiError && err.retCode === 110017) {
                  this.timeStopSentAtByPos.set(pos.id, nowMs);
                  this.forcedExitReasonByPos.set(pos.id, timeStopReason);
                } else {
                  throw err;
                }
              }
            }

            const fallbackExitPrice = livePos.markPrice > 0 ? livePos.markPrice : pos.entryPrice;
            const acct = await this.fetchRealizedExitAccounting({
              pos: { ...pos, qty: livePos.size > 0 ? livePos.size : pos.qty },
              nowMs,
              fallbackExitPrice,
              envScope,
            });

            if (!acct.matchedExchange && graceMs > 0) {
              this.pendingExitSinceByPos.set(pos.id, nowMs);
              return;
            }

            if (acct.claimedOrderIds.length > 0) {
              this.markClosedPnlClaimed(acct.claimedOrderIds, envScope);
            }
            this.pendingExitSinceByPos.delete(pos.id);
            this.timeStopSentAtByPos.delete(pos.id);
            this.forcedExitReasonByPos.delete(pos.id);
            if (acct.matchedExchange) this.accountingMatchedCount++;
            else this.accountingFallbackCount++;

            this.store.closePosition({
              id: pos.id,
              closedAtMs: nowMs,
              exitPrice: acct.exitPrice,
              realisedPnlUsd: acct.realisedPnlUsd,
              feesUsd: acct.feesUsd,
              fundingUsd: acct.fundingUsd,
              trueR: acct.trueR,
              closeReason: timeStopReason,
            });
            result.closedPositionIds.push(pos.id);
          }
        });
      } catch (err) {
        result.warnings.push(
          `Reconcile open position error on ${pos.symbol}: ${err instanceof Error ? err.message : String(err)}`
        );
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
      const envScope = config.bybitEnvironment;
      const result: ReconcileCycleResult = {
        timestampMs: nowMs,
        expiredOrderIds: [],
        filledOrderIds: [],
        hardwareStopsAttached: [],
        hardwareStopsHealed: [],
        closedPositionIds: [],
        warnings: [],
      };

      const hasLiveWork =
        config.executionMode === 'AUTO_LIVE' ||
        this.store.getOpenPositions('AUTO_LIVE', envScope).length > 0 ||
        this.store.getPendingOrders('AUTO_LIVE', envScope).length > 0;

      if (hasLiveWork) {
        await this.reconcileAutoLive(nowMs, config, options, result);
      }

      await this.reconcileShadow(nowMs, config, options, result);
      await this.cancelStalePendingOrders(nowMs, config, result);

      if (
        result.filledOrderIds.length > 0 ||
        result.closedPositionIds.length > 0 ||
        result.hardwareStopsHealed.length > 0
      ) {
        const summary = [
          result.filledOrderIds.length ? `Filled: ${result.filledOrderIds.length}` : '',
          result.hardwareStopsAttached.length ? `Chandelier: ${result.hardwareStopsAttached.length}` : '',
          result.hardwareStopsHealed.length ? `Self-Healed: ${result.hardwareStopsHealed.length}` : '',
          result.closedPositionIds.length ? `Closed: ${result.closedPositionIds.length}` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        void sendNtfyNotification({
          topic: options.ntfyTopic,
          title: `Apex v7 (${config.executionMode})`,
          message: summary,
          priority: 'default',
          tags: ['chart_with_upwards_trend'],
        });
      }

      return result;
    } finally {
      this.reconcileInFlight = false;
    }
  }
}
