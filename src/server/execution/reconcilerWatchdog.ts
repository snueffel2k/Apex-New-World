import http from 'node:http';
import https from 'node:https';
import type {
  BybitEnvironment,
  BybitInstrumentSpec,
  EquitySource,
  OhlcvBar,
  OrderRecord,
  PositionRecord,
  RuntimeConfig,
  RuntimeDiagnostics,
} from '../../shared/types.ts';
import { normalizeBybitSymbol } from '../../shared/universe.ts';
import {
  clampHourlyScanDelaySec,
  DEFAULT_RUNTIME_CONFIG,
  resolveSleeveEntryOrderType,
} from '../config/runtimeConfig.ts';
import { SqliteStoreV7 } from '../db/sqliteStoreV7.ts';
import { computeStopSlippageBps, createMissedFillPhantomFromOrder } from '../quant/attributionEngine.ts';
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
  roundToTick,
} from './safetyKernel.ts';

export interface NtfyNotificationParams {
  topic?: string;
  baseUrl?: string;
  title: string;
  message: string;
  priority?: 'min' | 'low' | 'default' | 'high' | 'urgent';
  tags?: string[];
  cooldownKey?: string;
  cooldownMs?: number;
  bypassCooldown?: boolean;
  nowMs?: number;
}

export interface LiveAccountSnapshot {
  fetchedAtMs: number;
  openOrders: BybitOpenOrderItem[];
  stopOrders?: BybitOpenOrderItem[];
  livePositions: BybitPositionItem[];
  totalEquityUsd: number;
  availableBalanceUsd: number;
  walletMarginSchemaVerified: boolean;
  equitySource?: EquitySource;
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

const ntfyHttpIpv4Agent = new http.Agent({
  keepAlive: false,
  family: 4,
});

export const GLOBAL_NTFY_ALERT_COOLDOWN_MS = 15 * 60_000;
const DEFAULT_NTFY_DEDUPE_COOLDOWN_MS = 60_000;
const globalNtfyLastSentByKey = new Map<string, number>();

export function resetNtfyCooldownsForTests(): void {
  globalNtfyLastSentByKey.clear();
}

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

  // [P2-GAP-02] Global INV_10 alert-storm cooldown across all callers (engine, watchdog, unhandledRejection)
  if (!params.bypassCooldown) {
    const nowMs = params.nowMs ?? Date.now();
    const isHighOrUrgent = params.priority === 'high' || params.priority === 'urgent';
    const effectiveCooldownMs =
      typeof params.cooldownMs === 'number' && Number.isFinite(params.cooldownMs) && params.cooldownMs >= 0
        ? params.cooldownMs
        : isHighOrUrgent
          ? GLOBAL_NTFY_ALERT_COOLDOWN_MS
          : DEFAULT_NTFY_DEDUPE_COOLDOWN_MS;
    if (effectiveCooldownMs > 0) {
      const key =
        params.cooldownKey ??
        (isHighOrUrgent
          ? `${topic}|${params.title}`
          : `${topic}|${params.title}|${params.message.slice(0, 120)}`);
      const prevMs = globalNtfyLastSentByKey.get(key);
      if (prevMs !== undefined && nowMs - prevMs < effectiveCooldownMs) {
        return false;
      }
      globalNtfyLastSentByKey.set(key, nowMs);
      if (globalNtfyLastSentByKey.size > 500) {
        const oldestKey = globalNtfyLastSentByKey.keys().next().value;
        if (oldestKey !== undefined) globalNtfyLastSentByKey.delete(oldestKey);
      }
    }
  }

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
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        finish(false);
        return;
      }
      const isHttps = parsed.protocol === 'https:';
      const headers: Record<string, string> = {
        'Content-Type': 'text/plain; charset=utf-8',
        Title: sanitizeHeaderValue(params.title),
        Priority: params.priority ?? 'default',
      };
      if (params.tags && params.tags.length > 0) {
        headers.Tags = sanitizeHeaderValue(params.tags.join(','));
      }

      const requestFn = isHttps ? https.request : http.request;
      const req = requestFn(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          method: 'POST',
          headers,
          family: 4,
          agent: isHttps ? ntfyIpv4Agent : ntfyHttpIpv4Agent,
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
 * Computes milliseconds until the next `XX:00:<hourlyScanDelaySec> UTC` hourly candle-close scan
 * (default 25s past the hour to clear the 10s candle-boundary algo burst and 1h kline roll).
 */
export function computeNextHourlyScanDelayMs(
  nowMs = Date.now(),
  delaySec = DEFAULT_RUNTIME_CONFIG.hourlyScanDelaySec
): number {
  const offsetMs = clampHourlyScanDelaySec(delaySec) * 1_000;
  const nextHourMs = Math.floor(nowMs / ONE_HOUR_MS) * ONE_HOUR_MS + ONE_HOUR_MS + offsetMs;
  return Math.max(1_000, nextHourMs - nowMs);
}

export interface ReconcileOnceOptions {
  nowMs?: number;
  bars1hBySymbol?: ReadonlyMap<string, readonly OhlcvBar[]>;
  instrumentOverrides?: ReadonlyMap<string, BybitInstrumentSpec>;
  ntfyTopic?: string;
  closedPnlGraceMs?: number;
  markBarRollRetryDelayMs?: number;
  closedPnlRetryDelayMs?: number;
}

export interface ReconcileCycleResult {
  timestampMs: number;
  expiredOrderIds: string[];
  filledOrderIds: string[];
  hardwareStopsAttached: string[];
  hardwareStopsHealed: string[];
  chandelierRatchetedIds: string[];
  closedPositionIds: string[];
  warnings: string[];
}

const SELF_HEAL_ALERT_COOLDOWN_MS = 15 * 60_000;
const DEFAULT_CLOSED_PNL_GRACE_MS = 65_000;
const FORCED_EXIT_RETRY_COOLDOWN_MS = 15_000;
const MAX_CLAIMED_CLOSED_PNL_IDS = 2_000;
const MARK_BAR_ROLL_RETRY_MS = 1_500;
const MARK_BAR_ROLL_MAX_RETRIES = 3;
const MARK_BAR_ROLL_DEADLINE_OFFSET_MS = 15_000;
const CLOSED_PNL_SINGLE_RETRY_MS = 400;
const FALLBACK_BACKFILL_WINDOW_MS = 7 * 24 * ONE_HOUR_MS;
const FALLBACK_BACKFILL_MIN_AGE_MS = 5_000;
const FALLBACK_BACKFILL_RETRY_INTERVAL_MS = 15_000;

interface ForcedExitAttemptState {
  reason: string;
  prefix: 'ch' | 'ts';
  sentAtMs: number;
  attempts: number;
  exchangeFlatConfirmed: boolean;
  exitTriggerMarkPrice?: number | null;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
  private reconcileInFlightPromise: Promise<ReconcileCycleResult> | null = null;
  private reconcileInFlightStartedAtMs: number | null = null;
  private hourlyScanInFlightPromise: Promise<void> | null = null;
  private shuttingDown = false;
  private startedAtMs: number | null = null;
  private lastReconcileCompletedAtMs: number | null = null;
  private consecutiveReconcileErrors = 0;
  private consecutiveHourlyScanErrors = 0;
  private cachedLiveSnapshot: LiveAccountSnapshot | null = null;
  private refreshLiveSnapshotInFlight: Promise<LiveAccountSnapshot | null> | null = null;
  private readonly liveSnapshotTtlMs = 35_000;

  private readonly pendingExitSinceByPos = new Map<string, number>();
  private readonly lastFallbackBackfillAttemptByPos = new Map<string, number>();
  private readonly forcedExitStateByPos = new Map<string, ForcedExitAttemptState>();
  private forcedExitStateLoadedScope: string | null = null;
  private readonly selfHealAlertLastSentByPos = new Map<string, number>();
  private readonly safe04AlertLastSentByKey = new Map<string, number>();
  private readonly fallbackBars1hCache = new Map<string, { hourBucket: number; bars: OhlcvBar[] }>();
  private readonly markPriceBars1hCache = new Map<string, { hourBucket: number; bars: OhlcvBar[] }>();
  private readonly claimedClosedPnlIds = new Set<string>();
  private readonly claimedFundingIds = new Set<string>();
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

  public invalidateLiveSnapshot(): void {
    this.cachedLiveSnapshot = null;
  }

  public hasActiveForcedExit(positionId: string): boolean {
    const config = this.getConfig();
    this.ensureForcedExitStateLoaded(config.bybitEnvironment);
    return this.forcedExitStateByPos.has(positionId);
  }

  private forcedExitStateKvKey(envScope: BybitEnvironment): string {
    return `forced_exit_state_v1:${envScope}`;
  }

  private ensureForcedExitStateLoaded(envScope: BybitEnvironment): void {
    if (this.forcedExitStateLoadedScope === envScope) return;
    this.forcedExitStateLoadedScope = envScope;
    this.forcedExitStateByPos.clear();
    const saved = this.store.getKv<Record<string, ForcedExitAttemptState>>(
      this.forcedExitStateKvKey(envScope)
    );
    if (saved && typeof saved === 'object') {
      for (const [posId, st] of Object.entries(saved)) {
        if (st && typeof st.reason === 'string' && (st.prefix === 'ch' || st.prefix === 'ts')) {
          this.forcedExitStateByPos.set(posId, {
            reason: st.reason,
            prefix: st.prefix,
            sentAtMs: Number.isFinite(st.sentAtMs) ? st.sentAtMs : 0,
            attempts: Number.isFinite(st.attempts) ? st.attempts : 0,
            exchangeFlatConfirmed: Boolean(st.exchangeFlatConfirmed),
            exitTriggerMarkPrice:
              typeof st.exitTriggerMarkPrice === 'number' &&
              Number.isFinite(st.exitTriggerMarkPrice) &&
              st.exitTriggerMarkPrice > 0
                ? st.exitTriggerMarkPrice
                : null,
          });
        }
      }
    }
  }

  private setForcedExitState(
    posId: string,
    state: ForcedExitAttemptState,
    envScope: BybitEnvironment,
    nowMs = Date.now()
  ): void {
    this.ensureForcedExitStateLoaded(envScope);
    this.forcedExitStateByPos.set(posId, state);
    this.persistForcedExitState(envScope, nowMs);
  }

  private deleteForcedExitState(
    posId: string,
    envScope: BybitEnvironment,
    nowMs = Date.now()
  ): void {
    this.ensureForcedExitStateLoaded(envScope);
    if (this.forcedExitStateByPos.delete(posId)) {
      this.persistForcedExitState(envScope, nowMs);
    }
  }

  private persistForcedExitState(envScope: BybitEnvironment, nowMs = Date.now()): void {
    const obj: Record<string, ForcedExitAttemptState> = {};
    for (const [posId, st] of this.forcedExitStateByPos.entries()) {
      obj[posId] = st;
    }
    this.store.setKv(this.forcedExitStateKvKey(envScope), obj, nowMs);
  }

  private recordAccountingOutcome(
    kind: 'matched' | 'fallback',
    envScope: BybitEnvironment,
    nowMs = Date.now()
  ): void {
    const counts = this.store.incrementAccountingCount('AUTO_LIVE', envScope, kind, nowMs);
    this.accountingMatchedCount = counts.matched;
    this.accountingFallbackCount = counts.fallback;
  }

  private recordFallbackReconciled(envScope: BybitEnvironment, nowMs = Date.now()): void {
    const counts = this.store.promoteFallbackAccountingToMatched('AUTO_LIVE', envScope, nowMs);
    this.accountingMatchedCount = counts.matched;
    this.accountingFallbackCount = counts.fallback;
  }

  /**
   * [P2-GAP-03] Health signal for dead-man's-switch HeartbeatPinger coupling.
   * Returns false if shutting down, after >=5 consecutive reconcile errors, or if reconcile loop stalled > maxStaleMs.
   */
  public isHealthy(nowMs = Date.now(), maxStaleMs = 5 * 60_000): boolean {
    if (this.shuttingDown) return false;
    if (this.consecutiveReconcileErrors >= 5) return false;
    if (this.startedAtMs !== null) {
      const referenceMs = this.lastReconcileCompletedAtMs ?? this.startedAtMs;
      if (nowMs - referenceMs > maxStaleMs) {
        return false;
      }
    }
    return true;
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
    const savedFunding = this.store.getKv<string[]>('claimed_funding_settlement_ids');
    if (Array.isArray(savedFunding)) {
      for (const id of savedFunding) {
        if (typeof id === 'string' && id) this.claimedFundingIds.add(id);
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
    if (this.claimedClosedPnlIds.size > MAX_CLAIMED_CLOSED_PNL_IDS) {
      const tail = Array.from(this.claimedClosedPnlIds).slice(-MAX_CLAIMED_CLOSED_PNL_IDS);
      this.claimedClosedPnlIds.clear();
      for (const id of tail) this.claimedClosedPnlIds.add(id);
      this.store.setKv('claimed_closed_pnl_order_ids', tail);
      return;
    }
    this.store.setKv('claimed_closed_pnl_order_ids', Array.from(this.claimedClosedPnlIds));
  }

  private isFundingIdClaimed(fundingId: string, envScope: BybitEnvironment): boolean {
    if (!fundingId) return false;
    this.ensureClaimedIdsLoaded();
    return this.claimedFundingIds.has(`${envScope}:${fundingId}`);
  }

  private markFundingIdsClaimed(fundingIds: readonly string[], envScope: BybitEnvironment): void {
    if (fundingIds.length === 0) return;
    this.ensureClaimedIdsLoaded();
    for (const id of fundingIds) {
      if (id) this.claimedFundingIds.add(`${envScope}:${id}`);
    }
    if (this.claimedFundingIds.size > MAX_CLAIMED_CLOSED_PNL_IDS) {
      const tail = Array.from(this.claimedFundingIds).slice(-MAX_CLAIMED_CLOSED_PNL_IDS);
      this.claimedFundingIds.clear();
      for (const id of tail) this.claimedFundingIds.add(id);
      this.store.setKv('claimed_funding_settlement_ids', tail);
      return;
    }
    this.store.setKv('claimed_funding_settlement_ids', Array.from(this.claimedFundingIds));
  }

  public getRuntimeDiagnostics(): RuntimeDiagnostics {
    const config = this.getConfig();
    const envScope: BybitEnvironment | undefined =
      config.executionMode === 'AUTO_LIVE' ? config.bybitEnvironment : undefined;
    const stats = this.store.getOrderOutcomesStats(config.executionMode, envScope);
    const denom = stats.filled + stats.expired;
    const fillRatePct = denom > 0 ? Number(((stats.filled / denom) * 100).toFixed(1)) : null;

    const persistedCounts = this.store.getAccountingCounts(
      config.executionMode,
      envScope ?? config.bybitEnvironment
    );
    this.accountingMatchedCount = persistedCounts.matched;
    this.accountingFallbackCount = persistedCounts.fallback;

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
      riskVsKillSwitchWarning = `Dual-Sleeve Risiko (E1 ${config.riskPct.toFixed(2)}% / S4B ${config.s4bRiskPct.toFixed(2)}%) liegt über dem v7.2 H3-Standard (0.50% / 0.50%, CPPI=OFF; CPPI=STD per ADR verworfen) und erhöht das 12M Kill-Switch-Risiko beim ${config.maxEquityDdPct.toFixed(0)}% SAFE-04 Limit.`;
    } else if (!config.s4bEnabled && config.riskPct >= 1.8 && config.maxEquityDdPct <= 25.0) {
      riskVsKillSwitchWarning = `Risiko ${config.riskPct.toFixed(1)}%/Trade erzeugt historisch ~${(config.riskPct * 13.5).toFixed(0)}%–${(config.riskPct * 15).toFixed(0)}% MaxDD und kann den ${config.maxEquityDdPct.toFixed(0)}% SAFE-04 Kill-Switch auslösen (v7.2 H3-Standard: 0.50%–1.0%).`;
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
      accountingMatchedCount: persistedCounts.matched,
      accountingFallbackCount: persistedCounts.fallback,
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
      equitySource: config.useUtaTotalEquity ? 'UTA_TOTAL_EQUITY' : 'USDT_COIN_EQUITY',
      activeUniverse: this.engine.getActiveUniverseDiagnostics(config),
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
      const pendingBefore = this.store.getPendingOrders('AUTO_LIVE', envScope);
      const intentsBefore = this.store.getPlacementIntents('AUTO_LIVE', envScope);
      const [openOrders, stopOrders, livePositions, wallet, accountInfo, posMode] = await Promise.all([
        this.client.getOpenOrders(),
        openAutoLivePos.length > 0
          ? this.client.getOpenOrders(undefined, { orderFilter: 'StopOrder' }).catch(() => [])
          : Promise.resolve([]),
        this.client.getPositions(),
        config.executionMode === 'AUTO_LIVE'
          ? this.client.getWalletBalance('USDT', { useUtaTotalEquity: config.useUtaTotalEquity })
          : Promise.resolve(null),
        this.client.getAccountInfo().catch(() => null),
        // [P1-CE-04] Fail-closed: never assume One-Way Mode if checkOneWayPositionMode fails
        this.client.checkOneWayPositionMode('BTCUSDT').catch((err) => ({
          oneWayMode: false,
          detectedPositionIdx: [] as number[],
          error: err instanceof Error ? err.message : String(err),
        })),
      ]);

      const knownSymbols = new Set([
        ...openAutoLivePos.map((p) => normalizeBybitSymbol(p.symbol)),
        ...this.store.getOpenPositions('AUTO_LIVE', envScope).map((p) => normalizeBybitSymbol(p.symbol)),
        ...pendingBefore.map((o) => normalizeBybitSymbol(o.symbol)),
        ...this.store.getPendingOrders('AUTO_LIVE', envScope).map((o) => normalizeBybitSymbol(o.symbol)),
        ...intentsBefore.map((i) => normalizeBybitSymbol(i.symbol)),
        ...this.store.getPlacementIntents('AUTO_LIVE', envScope).map((i) => normalizeBybitSymbol(i.symbol)),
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

      const posModeError = 'error' in posMode && typeof posMode.error === 'string' ? posMode.error : null;
      const snapshot: LiveAccountSnapshot = {
        fetchedAtMs: nowMs,
        openOrders,
        stopOrders,
        livePositions,
        totalEquityUsd: wallet?.totalEquityUsd ?? 0,
        availableBalanceUsd: wallet?.availableBalanceUsd ?? 0,
        walletMarginSchemaVerified: wallet?.marginSchemaVerified ?? true,
        equitySource:
          wallet?.equitySource ?? (config.useUtaTotalEquity ? 'UTA_TOTAL_EQUITY' : 'USDT_COIN_EQUITY'),
        oneWayModeVerified: posMode.oneWayMode,
        marginMode,
        isolatedMarginVerified,
        foreignBotDetected: collision.collisionDetected || !posMode.oneWayMode,
        foreignBotDetails: !posMode.oneWayMode
          ? posModeError
            ? `AUTO_LIVE blocked (fail-closed): One-Way Mode verification failed (${posModeError})`
            : `AUTO_LIVE blocked: Bybit account is in Hedge Mode (positionIdx=${posMode.detectedPositionIdx.join(',')}); switch to One-Way Mode.`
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
    this.shuttingDown = false;
    this.startedAtMs = Date.now();
    const intervalMs = options.reconcileIntervalMs ?? 30_000;
    if (!this.reconcileTimer) {
      this.reconcileTimer = setInterval(() => {
        if (this.shuttingDown) return;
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
        if (this.shuttingDown) return;
        const delay = computeNextHourlyScanDelayMs(Date.now(), this.getConfig().hourlyScanDelaySec);
        this.hourlyTimer = setTimeout(() => {
          this.hourlyTimer = null;
          if (this.shuttingDown) return;
          const runPromise = (async () => {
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
              if (this.reconcileTimer && !this.shuttingDown) {
                scheduleNext();
              }
            }
          })();
          this.hourlyScanInFlightPromise = runPromise;
          void runPromise.finally(() => {
            if (this.hourlyScanInFlightPromise === runPromise) {
              this.hourlyScanInFlightPromise = null;
            }
          });
        }, delay);
      };
      scheduleNext();
    }
  }

  public stop(): void {
    this.shuttingDown = true;
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.hourlyTimer) {
      clearTimeout(this.hourlyTimer);
      this.hourlyTimer = null;
    }
  }

  /**
   * [P1-LF-06] Waits for any in-flight reconcile cycle, live snapshot refresh, or hourly scan
   * to finish cleanly before SQLite is closed on SIGTERM/SIGINT.
   */
  public async waitForIdle(timeoutMs = 15_000): Promise<boolean> {
    const pending: Array<Promise<unknown>> = [];
    if (this.reconcileInFlightPromise) pending.push(this.reconcileInFlightPromise);
    if (this.hourlyScanInFlightPromise) pending.push(this.hourlyScanInFlightPromise);
    if (this.refreshLiveSnapshotInFlight) pending.push(this.refreshLiveSnapshotInFlight);
    if (pending.length === 0) return true;

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        Promise.allSettled(pending).then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async getBars1h(
    symbol: string,
    bars1hBySymbol?: ReadonlyMap<string, readonly OhlcvBar[]>,
    nowMs = Date.now()
  ): Promise<readonly OhlcvBar[]> {
    const norm = normalizeBybitSymbol(symbol);
    const provided = bars1hBySymbol?.get(norm);
    if (provided) return provided;
    const expectedLatestClosedOpen = Math.floor(nowMs / ONE_HOUR_MS) * ONE_HOUR_MS - ONE_HOUR_MS;
    const cached = this.engine.getCachedClosedBars1h(norm);
    // [P2-LF-05] Only trust klineCache1h when it already covers the latest closed 1h bar!
    if (
      cached &&
      cached.length > 0 &&
      cached[cached.length - 1].open_time >= expectedLatestClosedOpen
    ) {
      return cached;
    }
    const hourBucket = Math.floor(nowMs / ONE_HOUR_MS);
    const fallbackCached = this.fallbackBars1hCache.get(norm);
    if (
      fallbackCached &&
      fallbackCached.hourBucket === hourBucket &&
      fallbackCached.bars.length > 0 &&
      fallbackCached.bars[fallbackCached.bars.length - 1].open_time >= expectedLatestClosedOpen
    ) {
      return fallbackCached.bars;
    }
    try {
      const bars = await this.client.getKlines(norm, '60', 200);
      if (bars.length > 0) {
        if (bars[bars.length - 1].open_time >= expectedLatestClosedOpen) {
          this.fallbackBars1hCache.set(norm, { hourBucket, bars });
        }
        return bars;
      }
    } catch {
      // fall back to stale cache if available rather than returning empty
    }
    return cached && cached.length > 0 ? cached : [];
  }

  private async getMarkPriceBars1h(
    symbol: string,
    bars1hBySymbol?: ReadonlyMap<string, readonly OhlcvBar[]>,
    nowMs = Date.now(),
    retryDelayMs = MARK_BAR_ROLL_RETRY_MS
  ): Promise<readonly OhlcvBar[]> {
    const norm = normalizeBybitSymbol(symbol);
    const provided = bars1hBySymbol?.get(norm);
    if (provided) {
      return provided.filter((b) => b.open_time + ONE_HOUR_MS <= nowMs);
    }
    const currentHourBoundaryMs = Math.floor(nowMs / ONE_HOUR_MS) * ONE_HOUR_MS;
    const expectedLatestClosedOpen = currentHourBoundaryMs - ONE_HOUR_MS;
    const hourBucket = Math.floor(nowMs / ONE_HOUR_MS);
    const markCached = this.markPriceBars1hCache.get(norm);
    if (
      markCached &&
      markCached.hourBucket === hourBucket &&
      markCached.bars.length > 0 &&
      markCached.bars[markCached.bars.length - 1].open_time === expectedLatestClosedOpen
    ) {
      return markCached.bars;
    }
    if (typeof this.client.getMarkPriceKlines === 'function') {
      const deadlineMs = currentHourBoundaryMs + MARK_BAR_ROLL_DEADLINE_OFFSET_MS;
      const maxAttempts = 1 + MARK_BAR_ROLL_MAX_RETRIES;
      let latestClosedBars: OhlcvBar[] = [];
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const rawBars = await this.client.getMarkPriceKlines(norm, '60', 200);
          const closedBars = rawBars
            .filter((b) => b.open_time + ONE_HOUR_MS <= nowMs)
            .sort((a, b) => a.open_time - b.open_time);
          if (closedBars.length > 0) {
            latestClosedBars = closedBars;
            const lastClosed = closedBars[closedBars.length - 1];
            if (lastClosed.open_time + ONE_HOUR_MS === currentHourBoundaryMs) {
              this.markPriceBars1hCache.set(norm, { hourBucket, bars: closedBars });
              return closedBars;
            }
          }
        } catch {
          // Retry within roll window; never fall back to LastPrice klines in BAR_1H_MARK mode.
        }
        if (attempt >= maxAttempts) break;
        if (retryDelayMs > 0) {
          const remainingMs = deadlineMs - Date.now();
          if (remainingMs <= 0) break;
          await sleepMs(Math.min(retryDelayMs, remainingMs));
        } else {
          break;
        }
      }
      if (latestClosedBars.length > 0) {
        return latestClosedBars;
      }
    }
    // Fail-closed in BAR_1H_MARK mode: return prior mark-price cache (if any) or empty, NEVER LastPrice bars!
    return markCached?.bars.filter((b) => b.open_time + ONE_HOUR_MS <= nowMs) ?? [];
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
    closedPnlRetryDelayMs?: number;
    maxCloseTsMs?: number;
  }): Promise<{
    exitPrice: number;
    realisedPnlUsd: number;
    feesUsd: number;
    fundingUsd: number;
    trueR: number;
    matchedExchange: boolean;
    closedPnlFetchFailed: boolean;
    partialSettlementPending: boolean;
    isSettleExit?: boolean;
    claimedOrderIds: string[];
    claimedFundingIds: string[];
  }> {
    const {
      pos,
      nowMs,
      fallbackExitPrice,
      envScope,
      closedPnlRetryDelayMs = CLOSED_PNL_SINGLE_RETRY_MS,
      maxCloseTsMs,
    } = params;
    const origOrder = this.store.getOrderByLinkId(pos.orderLinkId);
    const minCausalMs = Math.max(
      0,
      Math.min(pos.openedAtMs, origOrder?.createdAtMs ?? pos.openedAtMs)
    );
    const queryEndMs =
      typeof maxCloseTsMs === 'number' && Number.isFinite(maxCloseTsMs)
        ? maxCloseTsMs
        : nowMs + 60_000;
    const expectedCloseSide = pos.side === 'LONG' ? 'Sell' : 'Buy';

    const queryClosedPnl = async (): Promise<{
      records: BybitClosedPnlItem[];
      matching: BybitClosedPnlItem[];
      failed: boolean;
    }> => {
      try {
        const records = await this.client.getClosedPnl(pos.symbol, minCausalMs, queryEndMs, 50);
        const matching = records
          .filter((c) => {
            const ts = c.updatedTime || c.createdTime;
            if (ts < minCausalMs) return false;
            if (typeof maxCloseTsMs === 'number' && Number.isFinite(maxCloseTsMs) && ts > maxCloseTsMs) {
              return false;
            }
            if (c.side && c.side !== expectedCloseSide) return false;
            if (c.orderId && this.isClosedPnlClaimed(c.orderId, envScope)) return false;
            return c.closedSize > 0 || c.avgExitPrice > 0;
          })
          .sort((a, b) => (a.updatedTime || a.createdTime) - (b.updatedTime || b.createdTime));
        return { records, matching, failed: false };
      } catch {
        return { records: [], matching: [], failed: true };
      }
    };

    let closedResult = await queryClosedPnl();
    if (!closedResult.failed && closedResult.matching.length === 0 && closedPnlRetryDelayMs >= 0) {
      if (closedPnlRetryDelayMs > 0) {
        await sleepMs(closedPnlRetryDelayMs);
        closedResult = await queryClosedPnl();
      }
    }
    const closedPnlFetchFailed = closedResult.failed;
    const matching = closedResult.matching;

    let fundingUsd = 0;
    const claimedFundingIds: string[] = [];
    const maxMatchedCloseTs = matching.reduce(
      (maxTs, rec) => Math.max(maxTs, rec.updatedTime || rec.createdTime || 0),
      0
    );
    const fundingEndMs =
      maxMatchedCloseTs > 0 ? Math.min(nowMs, Math.max(pos.openedAtMs, maxMatchedCloseTs)) : nowMs;
    try {
      const settlements = await this.client.getFundingSettlements(
        pos.symbol,
        minCausalMs,
        fundingEndMs
      );
      for (const s of settlements) {
        if (s.id && this.isFundingIdClaimed(s.id, envScope)) continue;
        fundingUsd += s.funding;
        if (s.id) claimedFundingIds.push(s.id);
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
      let isSettleExit = false;
      const claimedOrderIds: string[] = [];

      for (const rec of matching) {
        totalClosedPnl += rec.closedPnl;
        if (rec.orderId) claimedOrderIds.push(rec.orderId);
        if (rec.execType === 'Settle') isSettleExit = true;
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
      const partialSettlementPending =
        pos.qty > 0 && totalClosedSize > 0 && totalClosedSize < pos.qty * 0.99;

      return {
        exitPrice,
        realisedPnlUsd,
        feesUsd,
        fundingUsd,
        trueR,
        matchedExchange: true,
        closedPnlFetchFailed,
        partialSettlementPending,
        isSettleExit,
        claimedOrderIds,
        claimedFundingIds,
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
      closedPnlFetchFailed,
      partialSettlementPending: false,
      claimedOrderIds: [],
      claimedFundingIds,
    };
  }

  private async cancelStalePendingOrders(
    nowMs: number,
    config: RuntimeConfig,
    result: ReconcileCycleResult,
    options?: ReconcileOnceOptions,
    stopOrders: readonly BybitOpenOrderItem[] = []
  ): Promise<void> {
    const envScope = config.bybitEnvironment;
    const staleShadow = this.store
      .getPendingOrders('SHADOW')
      .filter((o) => nowMs - o.createdAtMs >= resolveOrderLimitTtlMs(o, config));
    for (const order of staleShadow) {
      const ttlMin = Math.round(resolveOrderLimitTtlMs(order, config) / 60_000);
      const cancelReason = `LIMIT_TTL_${ttlMin}M_EXPIRED`;
      this.store.updateOrderStatus({
        orderLinkId: order.orderLinkId,
        status: 'EXPIRED',
        updatedAtMs: nowMs,
        cancelReason,
      });
      try {
        const phantom = createMissedFillPhantomFromOrder({
          order,
          gateKey: 'EXEC_POSTONLY_EXPIRED',
          detail: cancelReason,
          nowMs,
        });
        if (phantom) this.store.insertPhantomTradesBatch([phantom]);
      } catch {
        // Observational counterfactual tracking must never disrupt reconcile
      }
      result.expiredOrderIds.push(order.orderLinkId);
    }

    const staleLive = this.store
      .getPendingOrders('AUTO_LIVE', envScope)
      .filter((o) => nowMs - o.createdAtMs >= resolveOrderLimitTtlMs(o, config));
    if (staleLive.length === 0) return;

    let liveOrders: BybitOpenOrderItem[] = [];
    let livePositions: BybitPositionItem[] = [];
    if (this.cachedLiveSnapshot && this.cachedLiveSnapshot.fetchedAtMs === nowMs) {
      liveOrders = this.cachedLiveSnapshot.openOrders;
      livePositions = this.cachedLiveSnapshot.livePositions;
    } else {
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
    }

    for (const order of staleLive) {
      if (this.pendingExitSinceByPos.has(order.orderLinkId)) {
        // Order had verified execution and is awaiting async closed-pnl settlement in reconcileAutoLive!
        continue;
      }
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
                this.invalidateLiveSnapshot();
              } catch (err) {
                result.warnings.push(
                  `Cancel remainder for partially filled ${order.orderLinkId} failed: ${err instanceof Error ? err.message : String(err)}`
                );
                return;
              }
            }
            // [BUG-11] ALWAYS re-fetch fresh position after partial cancel (size may have grown during cancel race!)
            let refreshedPos: BybitPositionItem | undefined;
            try {
              const freshPositions = await this.client.getPositions(order.symbol);
              refreshedPos = freshPositions.find(
                (p) =>
                  normalizeBybitSymbol(p.symbol) === order.symbol &&
                  p.side === expectedSide &&
                  p.size > 0
              );
            } catch (err) {
              result.warnings.push(
                `Post-cancel position refresh failed for partially filled ${order.orderLinkId}: ${err instanceof Error ? err.message : String(err)}`
              );
              refreshedPos = livePos;
            }
            if (refreshedPos) {
              const adopted = await this.adoptFilledLiveOrder(
                order,
                refreshedPos,
                nowMs,
                config,
                options,
                result,
                stopOrders
              );
              if (adopted) return;
            }
            result.warnings.push(
              `Stale order ${order.orderLinkId} had partial fill without open position; will reconcile closed-pnl`
            );
            return;
          }

          if (!remoteOrder) {
            // Check order history before cancelling so an executed+stopped order at TTL boundary is never dropped!
            try {
              const hist = await this.client.getOpenOrders(order.symbol, {
                openOnly: 1,
                orderLinkId: order.orderLinkId,
              });
              const histMatch = hist.find(
                (o) =>
                  o.orderLinkId === order.orderLinkId ||
                  (order.bybitOrderId !== null && o.orderId === order.bybitOrderId)
              );
              if (histMatch && (histMatch.cumExecQty > 0 || histMatch.orderStatus === 'Filled')) {
                return;
              }
              if (
                !histMatch ||
                (histMatch.orderStatus !== 'Cancelled' && histMatch.orderStatus !== 'Rejected')
              ) {
                // [BUG-03] Keep PENDING_LIMIT until reconcileAutoLive confirms terminal history past graceMs
                return;
              }
            } catch {
              return;
            }
            this.store.updateOrderStatus({
              orderLinkId: order.orderLinkId,
              status: 'CANCELLED',
              updatedAtMs: nowMs,
              cancelReason: 'LIMIT_TTL_ALREADY_CLOSED_ON_EXCHANGE',
            });
            this.invalidateLiveSnapshot();
            return;
          }

          try {
            await this.client.cancelOrder({
              symbol: order.symbol,
              orderLinkId: order.orderLinkId,
              orderId: order.bybitOrderId ?? remoteOrder.orderId,
            });
            this.invalidateLiveSnapshot();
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
              await this.adoptFilledLiveOrder(
                order,
                racePos,
                nowMs,
                config,
                options,
                result,
                stopOrders
              );
              return;
            }
          } catch {
            // Proceed safely; cancel succeeded and no prior position existed
          }

          const ttlMin = Math.round(resolveOrderLimitTtlMs(order, config) / 60_000);
          const cancelReason = `LIMIT_TTL_${ttlMin}M_EXPIRED`;
          this.store.updateOrderStatus({
            orderLinkId: order.orderLinkId,
            status: 'EXPIRED',
            updatedAtMs: nowMs,
            cancelReason,
          });
          this.invalidateLiveSnapshot();
          try {
            const phantom = createMissedFillPhantomFromOrder({
              order,
              bybitEnv: envScope,
              gateKey: 'EXEC_POSTONLY_EXPIRED',
              detail: cancelReason,
              nowMs,
            });
            if (phantom) this.store.insertPhantomTradesBatch([phantom]);
          } catch {
            // Observational counterfactual tracking must never disrupt reconcile
          }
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
    result: ReconcileCycleResult,
    stopOrders: readonly BybitOpenOrderItem[] = []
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
      timeStopAnchorMs: order.signalEntryTsMs ?? nowMs,
      rolloverCount: 0,
      riskUsd: actualRiskUsd > 0 ? actualRiskUsd : order.riskUsd,
      slDistPct: order.slDistPct,
      leverage: livePos.leverage > 0 ? livePos.leverage : computeZeroLiqLeverage(order.slDistPct),
      marginMode: 'ISOLATED_MARGIN',
      mode: 'AUTO_LIVE',
      bybitEnv: order.bybitEnv && order.bybitEnv !== 'ALL' ? order.bybitEnv : config.bybitEnvironment,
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
    this.invalidateLiveSnapshot();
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

    // NEVER include TrailingProfit.triggerPrice in effectiveCurrentSl (it is an activation price above entry)!
    const matchingTrailOrder = stopOrders.find(
      (so) =>
        normalizeBybitSymbol(so.symbol) === pos.symbol &&
        so.stopOrderType === 'TrailingStop' &&
        typeof so.triggerPrice === 'number' &&
        Number.isFinite(so.triggerPrice) &&
        so.triggerPrice > 0
    );
    const hasExchangeTrail =
      livePos.trailingStop > 0 ||
      stopOrders.some(
        (so) =>
          normalizeBybitSymbol(so.symbol) === pos.symbol &&
          (so.stopOrderType === 'TrailingStop' || so.stopOrderType === 'TrailingProfit')
      );
    const slCandidates = [
      livePos.stopLoss > 0 ? livePos.stopLoss : null,
      matchingTrailOrder?.triggerPrice ?? null,
    ].filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
    const effectiveCurrentSl =
      slCandidates.length > 0
        ? pos.side === 'LONG'
          ? Math.max(...slCandidates)
          : Math.min(...slCandidates)
        : null;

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
      currentSl: effectiveCurrentSl,
      currentTrailingStop: livePos.trailingStop > 0 ? livePos.trailingStop : null,
      forceDisarmTrailingStop: hasExchangeTrail,
      positionIdx: livePos.positionIdx,
    });

    if (attach.ok) {
      this.store.markHardwareStopVerified(pos.id, true);
      if (config.chandelierMode !== 'BAR_1H_MARK') {
        this.store.updatePositionSlPrice(pos.id, attach.stopLoss);
      }
      this.store.updatePositionLastActiveStop(pos.id, attach.stopLoss);
      this.invalidateLiveSnapshot();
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
    // Realistic 2 bps passive queue-cross requirement for SHADOW PostOnly (prevents 100% open-touch mirage)
    const postOnlyCrossFrac = 0.0002;

    for (const order of pendingShadow) {
      const sleeve = order.sleeve ?? 'E1_PURE';
      const orderEntryType = order.entryOrderType ?? resolveSleeveEntryOrderType(sleeve, config);
      const isIocMode = orderEntryType === 'IOC_LIMIT';
      const bars = await this.getBars1h(order.symbol, options.bars1hBySymbol, nowMs);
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
        timeStopAnchorMs: order.signalEntryTsMs ?? fillTsMs,
        rolloverCount: 0,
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
          stopSlippageBps: computeStopSlippageBps(pos.side, order.slPrice, exitPrice, 'STOP_LOSS'),
        });
        this.updateShadowEquity(realisedPnlUsd, config);
        result.closedPositionIds.push(pos.id);
      }
    }

    const openShadow = this.store.getOpenPositions('SHADOW');

    for (const pos of openShadow) {
      const bars = await this.getBars1h(pos.symbol, options.bars1hBySymbol, nowMs);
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
      const timeStopAnchorMs = pos.timeStopAnchorMs ?? pos.openedAtMs;
      if (exitPrice === null && nowMs - timeStopAnchorMs >= timeStopMs) {
        const lastBar =
          postEntryBars[postEntryBars.length - 1] ??
          bars.filter((b) => b.open_time + ONE_HOUR_MS <= nowMs).pop();
        exitPrice = lastBar ? lastBar.close : pos.entryPrice;
        closeReason = `TIME_STOP_${posTimeStopHours}H`;
        closedAtMs = nowMs;
      }

      if (exitPrice !== null && closeReason !== null) {
        const origOrder = this.store.getOrderByLinkId(pos.orderLinkId);
        const posEntryType =
          origOrder?.entryOrderType ?? resolveSleeveEntryOrderType(pos.sleeve ?? 'E1_PURE', config);
        const entryFeeRate = posEntryType === 'IOC_LIMIT' ? 0.00055 : 0.0002;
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
          stopSlippageBps: computeStopSlippageBps(pos.side, currentStop, exitPrice, closeReason),
        });
        this.updateShadowEquity(realisedPnlUsd, config);
        result.closedPositionIds.push(pos.id);
      }
    }
  }

  private async executeForcedReduceOnlyExit(params: {
    pos: PositionRecord;
    livePos: BybitPositionItem;
    spec: BybitInstrumentSpec;
    prefix: 'ch' | 'ts';
    closeReason: string;
    nowMs: number;
    graceMs: number;
    envScope: BybitEnvironment;
    closedPnlRetryDelayMs?: number;
    result: ReconcileCycleResult;
  }): Promise<void> {
    const {
      pos,
      livePos,
      spec,
      prefix,
      closeReason,
      nowMs,
      graceMs,
      envScope,
      closedPnlRetryDelayMs,
      result,
    } = params;
    this.ensureForcedExitStateLoaded(envScope);
    const closeSide = pos.side === 'LONG' ? 'Sell' : 'Buy';
    const expectedSide = pos.side === 'LONG' ? 'Buy' : 'Sell';
    const existingState = this.forcedExitStateByPos.get(pos.id);
    const frozenTriggerMarkPrice =
      existingState?.exitTriggerMarkPrice && existingState.exitTriggerMarkPrice > 0
        ? existingState.exitTriggerMarkPrice
        : livePos.markPrice > 0
          ? livePos.markPrice
          : pos.exitTriggerMarkPrice && pos.exitTriggerMarkPrice > 0
            ? pos.exitTriggerMarkPrice
            : null;
    const shouldSendAttempt =
      !existingState ||
      (!existingState.exchangeFlatConfirmed &&
        nowMs - existingState.sentAtMs >= FORCED_EXIT_RETRY_COOLDOWN_MS);

    if (shouldSendAttempt) {
      const nextAttempt = (existingState?.attempts ?? 0) + 1;
      const attemptLinkId = buildV7OrderLinkId(
        `${prefix}_${pos.orderLinkId.slice(3)}_a${nextAttempt}`
      );
      try {
        await this.client.placeMarketReduceOnlyOrder({
          symbol: pos.symbol,
          side: closeSide,
          qty: formatFixedDecimal(livePos.size, spec.qtyStep),
          orderLinkId: attemptLinkId,
          positionIdx: livePos.positionIdx,
        });
        this.invalidateLiveSnapshot();
        if (frozenTriggerMarkPrice !== null && !existingState?.exitTriggerMarkPrice) {
          this.store.updatePositionExitTriggerMarkPrice(pos.id, frozenTriggerMarkPrice);
          pos.exitTriggerMarkPrice = frozenTriggerMarkPrice;
        }
        this.setForcedExitState(
          pos.id,
          {
            reason: closeReason,
            prefix,
            sentAtMs: nowMs,
            attempts: nextAttempt,
            exchangeFlatConfirmed: false,
            exitTriggerMarkPrice: frozenTriggerMarkPrice,
          },
          envScope,
          nowMs
        );
      } catch (err) {
        // 110017: Hardware SL/Chandelier closed the position milliseconds before our reduceOnly order arrived!
        if (err instanceof BybitApiError && err.retCode === 110017) {
          this.invalidateLiveSnapshot();
          this.setForcedExitState(
            pos.id,
            {
              reason: closeReason,
              prefix,
              sentAtMs: nowMs,
              attempts: nextAttempt,
              exchangeFlatConfirmed: true,
              exitTriggerMarkPrice: frozenTriggerMarkPrice,
            },
            envScope,
            nowMs
          );
        } else {
          throw err;
        }
      }
    }

    // P0-03 Sub-Bug A: ALWAYS verify exchange position is flat (`size === 0`) before closing SQLite!
    let postPositions: BybitPositionItem[];
    try {
      postPositions = await this.client.getPositions(pos.symbol);
    } catch (err) {
      result.warnings.push(
        `Forced exit flat-check failed on ${pos.symbol} (${pos.id}), keeping position OPEN: ${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }

    const residualPos = postPositions.find(
      (p) =>
        normalizeBybitSymbol(p.symbol) === pos.symbol &&
        p.side === expectedSide &&
        p.size > 0
    );
    if (residualPos) {
      const cur = this.forcedExitStateByPos.get(pos.id);
      if (cur && cur.exchangeFlatConfirmed) {
        this.setForcedExitState(pos.id, { ...cur, exchangeFlatConfirmed: false }, envScope, nowMs);
      }
      if (!this.pendingExitSinceByPos.has(pos.id)) {
        this.pendingExitSinceByPos.set(pos.id, nowMs);
      }
      result.warnings.push(
        `Forced exit (${closeReason}) residual size=${residualPos.size} still open on ${pos.symbol}; keeping SQLite OPEN for retry`
      );
      return;
    }

    const curAfterFlat = this.forcedExitStateByPos.get(pos.id);
    const wasNotFlatConfirmed = curAfterFlat ? !curAfterFlat.exchangeFlatConfirmed : false;
    if (curAfterFlat && !curAfterFlat.exchangeFlatConfirmed) {
      this.setForcedExitState(
        pos.id,
        { ...curAfterFlat, exchangeFlatConfirmed: true },
        envScope,
        nowMs
      );
    }
    if (wasNotFlatConfirmed) {
      // [BUG-10] Reset residual-size grace timer once exchange actually confirms flat so closed-pnl gets a full grace window!
      this.pendingExitSinceByPos.delete(pos.id);
      this.invalidateLiveSnapshot();
    }

    const fallbackExitPrice = livePos.markPrice > 0 ? livePos.markPrice : pos.entryPrice;
    const acct = await this.fetchRealizedExitAccounting({
      pos,
      nowMs,
      fallbackExitPrice,
      envScope,
      closedPnlRetryDelayMs,
    });
    if (acct.closedPnlFetchFailed) {
      result.warnings.push(
        `Closed-PnL fetch failed during forced exit on ${pos.symbol} (${pos.id}); waiting for next tick`
      );
      return;
    }
    if ((!acct.matchedExchange || acct.partialSettlementPending) && graceMs > 0) {
      const firstMissingMs = this.pendingExitSinceByPos.get(pos.id);
      if (firstMissingMs === undefined) {
        this.pendingExitSinceByPos.set(pos.id, nowMs);
        return;
      }
      if (nowMs - firstMissingMs < graceMs) {
        return;
      }
    }

    const forcedTriggerMark =
      this.forcedExitStateByPos.get(pos.id)?.exitTriggerMarkPrice ??
      frozenTriggerMarkPrice ??
      pos.exitTriggerMarkPrice ??
      null;
    const triggerStopRef =
      prefix === 'ch' && forcedTriggerMark !== null && forcedTriggerMark > 0
        ? forcedTriggerMark
        : (pos.lastActiveStopPrice ?? pos.slPrice);

    const effectiveCloseReason = acct.matchedExchange ? closeReason : `${closeReason}_FALLBACK`;

    // [BUG-10] Atomically claim closed-pnl IDs, close position, and persist Gate #4 accounting count
    this.store.runInTransaction(() => {
      if (acct.claimedOrderIds.length > 0) {
        this.markClosedPnlClaimed(acct.claimedOrderIds, envScope);
      }
      if (acct.claimedFundingIds.length > 0) {
        this.markFundingIdsClaimed(acct.claimedFundingIds, envScope);
      }
      this.store.closePosition({
        id: pos.id,
        closedAtMs: nowMs,
        exitPrice: acct.exitPrice,
        realisedPnlUsd: acct.realisedPnlUsd,
        feesUsd: acct.feesUsd,
        fundingUsd: acct.fundingUsd,
        trueR: acct.trueR,
        closeReason: effectiveCloseReason,
        stopSlippageBps: computeStopSlippageBps(
          pos.side,
          triggerStopRef,
          acct.exitPrice,
          effectiveCloseReason
        ),
        exitTriggerMarkPrice: forcedTriggerMark,
      });
      this.recordAccountingOutcome(acct.matchedExchange ? 'matched' : 'fallback', envScope, nowMs);
    });
    this.pendingExitSinceByPos.delete(pos.id);
    this.selfHealAlertLastSentByPos.delete(pos.id);
    this.deleteForcedExitState(pos.id, envScope, nowMs);
    this.invalidateLiveSnapshot();
    result.closedPositionIds.push(pos.id);
  }

  /**
   * [BUG-01] Reconciles durable pre-submit `placement_intents` left behind by crashes, timeouts, or 110072 races.
   * Recovers live exchange orders/positions into SQLite `orders` or clears stale intents only after confirming absent past TTL.
   */
  private async reconcilePlacementIntents(
    nowMs: number,
    config: RuntimeConfig,
    result: ReconcileCycleResult
  ): Promise<void> {
    const envScope = config.bybitEnvironment;
    const intents = this.store.getPlacementIntents('AUTO_LIVE', envScope);
    if (intents.length === 0) return;

    for (const intent of intents) {
      try {
        await this.engine.getSymbolMutex().withLock(intent.symbol, async () => {
          const existingOrder = this.store.getOrderByLinkId(intent.orderLinkId);
          if (existingOrder) {
            this.store.deletePlacementIntent(intent.symbol, 'AUTO_LIVE', envScope);
            return;
          }

          let activeMatch: BybitOpenOrderItem | undefined;
          let histMatch: BybitOpenOrderItem | undefined;
          let livePos: BybitPositionItem | undefined;
          try {
            const [activeList, histList, posList] = await Promise.all([
              this.client.getOpenOrders(intent.symbol, {
                openOnly: 0,
                orderLinkId: intent.orderLinkId,
              }),
              this.client.getOpenOrders(intent.symbol, {
                openOnly: 1,
                orderLinkId: intent.orderLinkId,
              }),
              this.client.getPositions(intent.symbol),
            ]);
            activeMatch = activeList.find((o) => o.orderLinkId === intent.orderLinkId);
            histMatch = histList.find((o) => o.orderLinkId === intent.orderLinkId);
            const matchedOrderSide = (activeMatch ?? histMatch)?.side;
            livePos = posList.find(
              (p) =>
                normalizeBybitSymbol(p.symbol) === intent.symbol &&
                p.size > 0 &&
                (!matchedOrderSide || p.side === matchedOrderSide)
            );
          } catch (err) {
            result.warnings.push(
              `Placement intent recovery probe failed for ${intent.orderLinkId} (${intent.symbol}), keeping intent: ${err instanceof Error ? err.message : String(err)}`
            );
            return;
          }

          const foundOrder = activeMatch ?? histMatch;
          const sleeve = /s4b/i.test(intent.orderLinkId) ? 'S4B_XSEC' : 'E1_PURE';
          const orderEntryType = resolveSleeveEntryOrderType(sleeve, config);
          if (foundOrder || livePos) {
            const exchangeSide = foundOrder?.side ?? livePos?.side ?? 'Buy';
            const side = exchangeSide === 'Sell' ? 'SHORT' : 'LONG';
            const qty =
              (foundOrder && foundOrder.qty > 0 ? foundOrder.qty : 0) ||
              (livePos && livePos.size > 0 ? livePos.size : 0);
            const limitPrice =
              (foundOrder && foundOrder.price > 0 ? foundOrder.price : 0) ||
              (foundOrder && foundOrder.avgPrice > 0 ? foundOrder.avgPrice : 0) ||
              (livePos && livePos.avgPrice > 0 ? livePos.avgPrice : 0);
            if (qty <= 0 || limitPrice <= 0) {
              result.warnings.push(
                `Placement intent ${intent.orderLinkId} (${intent.symbol}) found on exchange with non-positive qty/price; keeping intent for manual review`
              );
              return;
            }
            const exchangeSl = livePos && livePos.stopLoss > 0 ? livePos.stopLoss : 0;
            const slPrice =
              exchangeSl > 0
                ? exchangeSl
                : Number((limitPrice * (side === 'LONG' ? 0.96 : 1.04)).toFixed(8));
            const fallbackSlDist = Math.abs(limitPrice - slPrice);
            const slDistPct = (fallbackSlDist / limitPrice) * 100;
            const riskUsd = Math.max(0.01, Number((qty * fallbackSlDist).toFixed(4)));
            const trailR = sleeve === 'S4B_XSEC' ? config.s4bTrailR : config.trailR;
            const activationR =
              sleeve === 'S4B_XSEC' ? config.s4bActivationR : config.activationR;
            const limitTtlMs =
              sleeve === 'S4B_XSEC' ? config.s4bLimitTtlMs : config.limitTtlMs;
            const timeStopHours =
              sleeve === 'S4B_XSEC' ? config.s4bTimeStopHours : config.timeStopHours;

            this.store.runInTransaction(() => {
              this.store.insertOrder({
                id: intent.orderLinkId,
                orderLinkId: intent.orderLinkId,
                bybitOrderId: foundOrder?.orderId ?? null,
                signalId: intent.orderLinkId,
                sleeve,
                symbol: intent.symbol,
                side,
                qty,
                limitPrice,
                slPrice,
                trailingStopDist: fallbackSlDist * trailR,
                activationPrice:
                  side === 'LONG'
                    ? limitPrice + fallbackSlDist * activationR
                    : limitPrice - fallbackSlDist * activationR,
                trailR,
                activationR,
                limitTtlMs,
                timeStopHours,
                riskUsd,
                slDistPct,
                mode: 'AUTO_LIVE',
                bybitEnv: envScope,
                status: 'PENDING_LIMIT',
                entryOrderType: orderEntryType,
                createdAtMs: intent.createdAtMs,
                updatedAtMs: nowMs,
                filledAtMs: null,
                fillPrice: null,
                cancelReason: null,
              });
              this.store.deletePlacementIntent(intent.symbol, 'AUTO_LIVE', envScope);
            });
            this.invalidateLiveSnapshot();
            result.warnings.push(
              `Recovered orphan placement intent ${intent.orderLinkId} (${intent.symbol}) into PENDING_LIMIT for reconciliation${exchangeSl <= 0 ? ' (fallback 4% SL placeholder — verify exchange SL!)' : ''}`
            );
            return;
          }

          const intentTtlMs = Math.max(
            2 * 60_000,
            sleeve === 'S4B_XSEC' ? config.s4bLimitTtlMs : config.limitTtlMs
          );
          if (nowMs - intent.createdAtMs >= intentTtlMs) {
            this.store.deletePlacementIntent(intent.symbol, 'AUTO_LIVE', envScope);
            this.invalidateLiveSnapshot();
            result.warnings.push(
              `Cleared expired placement intent ${intent.orderLinkId} (${intent.symbol}): confirmed absent on Bybit`
            );
          }
        });
      } catch (err) {
        result.warnings.push(
          `Placement intent recovery error on ${intent.symbol}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  private async reconcileAutoLive(
    nowMs: number,
    config: RuntimeConfig,
    options: ReconcileOnceOptions,
    result: ReconcileCycleResult
  ): Promise<BybitOpenOrderItem[]> {
    const envScope = config.bybitEnvironment;
    const graceMs = options.closedPnlGraceMs ?? DEFAULT_CLOSED_PNL_GRACE_MS;
    const closedPnlRetryDelayMs =
      options.closedPnlRetryDelayMs ??
      (options.nowMs !== undefined ? 0 : CLOSED_PNL_SINGLE_RETRY_MS);
    const markBarRollRetryDelayMs =
      options.markBarRollRetryDelayMs ??
      (options.nowMs !== undefined ? 0 : MARK_BAR_ROLL_RETRY_MS);
    this.ensureForcedExitStateLoaded(envScope);

    // [BUG-01] Recover durable pre-submit placement intents before taking exchange snapshots
    await this.reconcilePlacementIntents(nowMs, config, result);

    // P0-01: Read pendingLive & placement intents BEFORE exchange snapshots so concurrent placements
    // during Promise.all are never evaluated against a stale pre-placement snapshot!
    const openAutoLivePos = this.store.getOpenPositions('AUTO_LIVE', envScope);
    const pendingLiveBeforeSnapshot = this.store.getPendingOrders('AUTO_LIVE', envScope);
    const intentsBeforeSnapshot = this.store.getPlacementIntents('AUTO_LIVE', envScope);

    let walletFetchError: string | null = null;
    const [openOrders, stopOrders, livePositions, wallet, accountInfo, posMode] = await Promise.all([
      this.client.getOpenOrders(),
      openAutoLivePos.length > 0
        ? this.client.getOpenOrders(undefined, { orderFilter: 'StopOrder' }).catch(() => [])
        : Promise.resolve([]),
      this.client.getPositions(),
      this.client
        .getWalletBalance('USDT', { useUtaTotalEquity: config.useUtaTotalEquity })
        .catch((err) => {
          walletFetchError = err instanceof Error ? err.message : String(err);
          return null;
        }),
      this.client.getAccountInfo().catch(() => null),
      // [P1-CE-04] Fail-closed: never assume One-Way Mode on API error
      this.client.checkOneWayPositionMode('BTCUSDT').catch((err) => ({
        oneWayMode: false,
        detectedPositionIdx: [] as number[],
        error: err instanceof Error ? err.message : String(err),
      })),
    ]);

    if (wallet === null) {
      result.warnings.push(
        `AUTO_LIVE wallet equity check skipped (fail-closed — HWM preserved): ${walletFetchError ?? 'missing wallet response'}`
      );
    } else if (wallet.totalEquityUsd > 0) {
      this.store.setPeakEquityUsd(wallet.totalEquityUsd, 'AUTO_LIVE', envScope);
      // [P1-GAP-03] Intrabar SAFE-04 25% Equity DD Kill-Switch check every 30s (never wait up to 59m for next hourly scan)
      const peakEquityUsd = this.store.getPeakEquityUsd('AUTO_LIVE', envScope) ?? wallet.totalEquityUsd;
      if (peakEquityUsd > 0 && wallet.totalEquityUsd < peakEquityUsd) {
        const ddPct = Number(
          (((peakEquityUsd - wallet.totalEquityUsd) / peakEquityUsd) * 100).toFixed(4)
        );
        if (ddPct >= config.maxEquityDdPct) {
          const reason = `SAFE-04 Intrabar Watchdog: Equity drawdown ${ddPct.toFixed(2)}% breached kill-switch ${config.maxEquityDdPct.toFixed(2)}% ($${wallet.totalEquityUsd.toFixed(2)} vs peak $${peakEquityUsd.toFixed(2)}, equitySource=${wallet.equitySource})`;
          const ks = this.store.getKillSwitchState('AUTO_LIVE', envScope);
          if (!ks.halted) {
            this.store.setKillSwitchState(true, reason, nowMs, {
              mode: 'AUTO_LIVE',
              bybitEnv: envScope,
            });
          }
          result.warnings.push(reason);
          const alertKey = `safe04_dd_${envScope}`;
          const lastAlertMs = this.safe04AlertLastSentByKey.get(alertKey) ?? -Infinity;
          if (nowMs - lastAlertMs >= SELF_HEAL_ALERT_COOLDOWN_MS) {
            this.safe04AlertLastSentByKey.set(alertKey, nowMs);
            void sendNtfyNotification({
              topic: options.ntfyTopic,
              title: `Apex v7 SAFE-04 INTRABAR KILL-SWITCH (${envScope})`,
              message: reason,
              priority: 'urgent',
              tags: ['rotating_light'],
            });
          }
        }
      }
    }

    // Runtime self-audit check: if live positions/orders exist on UTA Isolated, availableBalance should reflect margin lock!
    if (
      wallet !== null &&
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
      ...this.store.getOpenPositions('AUTO_LIVE', envScope).map((p) => normalizeBybitSymbol(p.symbol)),
      ...pendingLiveBeforeSnapshot.map((o) => normalizeBybitSymbol(o.symbol)),
      ...this.store.getPendingOrders('AUTO_LIVE', envScope).map((o) => normalizeBybitSymbol(o.symbol)),
      ...intentsBeforeSnapshot.map((i) => normalizeBybitSymbol(i.symbol)),
      ...this.store.getPlacementIntents('AUTO_LIVE', envScope).map((i) => normalizeBybitSymbol(i.symbol)),
    ]);
    const collision = checkForeignBotCollision(openOrders, livePositions, knownSymbols);
    const marginMode = String(accountInfo?.marginMode ?? '').trim().toUpperCase();
    const utaIsolated = marginMode === 'ISOLATED_MARGIN';
    const classicIsolated =
      marginMode === '' &&
      (accountInfo?.unifiedMarginStatus === undefined || accountInfo.unifiedMarginStatus < 3) &&
      (livePositions.length === 0 || livePositions.every((p) => p.tradeMode === 1));
    const posModeError = 'error' in posMode && typeof posMode.error === 'string' ? posMode.error : null;
    this.cachedLiveSnapshot = {
      fetchedAtMs: nowMs,
      openOrders,
      stopOrders,
      livePositions,
      totalEquityUsd: wallet ? wallet.totalEquityUsd : (this.cachedLiveSnapshot?.totalEquityUsd ?? 0),
      availableBalanceUsd: wallet ? wallet.availableBalanceUsd : 0,
      walletMarginSchemaVerified: wallet ? wallet.marginSchemaVerified : false,
      equitySource:
        wallet?.equitySource ?? (config.useUtaTotalEquity ? 'UTA_TOTAL_EQUITY' : 'USDT_COIN_EQUITY'),
      oneWayModeVerified: posMode.oneWayMode,
      marginMode,
      isolatedMarginVerified: accountInfo !== null && (utaIsolated || classicIsolated),
      foreignBotDetected: collision.collisionDetected || !posMode.oneWayMode,
      foreignBotDetails: !posMode.oneWayMode
        ? posModeError
          ? `AUTO_LIVE blocked (fail-closed): One-Way Mode verification failed (${posModeError})`
          : `AUTO_LIVE blocked: Bybit account is in Hedge Mode (positionIdx=${posMode.detectedPositionIdx.join(',')}); switch to One-Way Mode.`
        : collision.warning,
    };

    const newlyFilledPositionIds = new Set<string>();

    for (const order of pendingLiveBeforeSnapshot) {
      try {
        await this.engine.getSymbolMutex().withLock(order.symbol, async () => {
          const freshOrder = this.store.getOrderByLinkId(order.orderLinkId);
          if (!freshOrder || freshOrder.status !== 'PENDING_LIMIT') {
            return;
          }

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
              if (attachRes.ok) {
                this.invalidateLiveSnapshot();
              } else if (livePos.stopLoss <= 0) {
                // [BUG-11] Naked partial fill whose initial SL is already breached -> cancel remainder & force reduceOnly close!
                const slBreached =
                  livePos.markPrice > 0 &&
                  order.slPrice > 0 &&
                  (order.side === 'LONG'
                    ? livePos.markPrice <= order.slPrice + 3 * tickSize
                    : livePos.markPrice >= order.slPrice - 3 * tickSize);
                if (slBreached) {
                  try {
                    await this.client.cancelOrder({
                      symbol: order.symbol,
                      orderLinkId: order.orderLinkId,
                      orderId: order.bybitOrderId ?? remoteOrder.orderId,
                    });
                    this.invalidateLiveSnapshot();
                  } catch {
                    // Best-effort cancel before adopting & closing
                  }
                  const adoptedPosId = await this.adoptFilledLiveOrder(
                    order,
                    livePos,
                    nowMs,
                    config,
                    options,
                    result,
                    stopOrders
                  );
                  if (adoptedPosId) {
                    const adoptedPos = this.store
                      .getOpenPositions('AUTO_LIVE', envScope)
                      .find((p) => p.id === adoptedPosId);
                    if (adoptedPos) {
                      await this.executeForcedReduceOnlyExit({
                        pos: adoptedPos,
                        livePos,
                        spec,
                        prefix: 'ch',
                        closeReason: 'INITIAL_SL_BREACH',
                        nowMs,
                        graceMs,
                        envScope,
                        closedPnlRetryDelayMs,
                        result,
                      });
                    }
                  }
                  return;
                }
                result.warnings.push(
                  `Partial-fill SL attach warning on ${order.symbol}: ${attachRes.error ?? attachRes.retMsg ?? 'unknown'}`
                );
              }
            }
            return;
          }

          let cancelledOrphanPartial = false;
          // Partial fill whose partial position ALREADY hit SL & closed while resting remainder is STILL open on Bybit!
          // Immediately cancel the resting remainder so it can NEVER fill a second entry after stopping out!
          if (!livePos && remoteOrder && remoteOrder.cumExecQty > 0 && remoteOrder.leavesQty > 0) {
            try {
              await this.client.cancelOrder({
                symbol: order.symbol,
                orderLinkId: order.orderLinkId,
                orderId: order.bybitOrderId ?? remoteOrder.orderId,
              });
              cancelledOrphanPartial = true;
              this.invalidateLiveSnapshot();
            } catch (err) {
              result.warnings.push(
                `Failed to cancel orphan partial remainder ${order.orderLinkId}: ${err instanceof Error ? err.message : String(err)}`
              );
              return;
            }
            // [BUG-02] ALWAYS re-check live position after cancel — remainder may have filled during the cancel race!
            try {
              const postCancelPosList = await this.client.getPositions(order.symbol);
              const racedPos = postCancelPosList.find(
                (p) =>
                  normalizeBybitSymbol(p.symbol) === order.symbol &&
                  p.side === expectedSide &&
                  p.size > 0
              );
              if (racedPos) {
                const adoptedPosId = await this.adoptFilledLiveOrder(
                  order,
                  racedPos,
                  nowMs,
                  config,
                  options,
                  result,
                  stopOrders
                );
                if (adoptedPosId) newlyFilledPositionIds.add(adoptedPosId);
                return;
              }
            } catch (err) {
              result.warnings.push(
                `Post-cancel position check failed for orphan partial ${order.orderLinkId}, keeping PENDING_LIMIT: ${err instanceof Error ? err.message : String(err)}`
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
              result,
              stopOrders
            );
            if (adoptedPosId) {
              newlyFilledPositionIds.add(adoptedPosId);
            }
            return;
          }

          if (remoteOrder && remoteOrder.cumExecQty <= 0) {
            return;
          }

          // P0-01: Before consulting order history or ever marking CANCELLED, verify live active status (`openOnly: 0`)
          // and fresh exchange position for this symbol so stale bulk snapshots NEVER drop a live order/position!
          let activeMatch: BybitOpenOrderItem | undefined;
          if (!cancelledOrphanPartial) {
            try {
              const activeList = await this.client.getOpenOrders(order.symbol, {
                openOnly: 0,
                orderLinkId: order.orderLinkId,
              });
              activeMatch = activeList.find(
                (o) =>
                  o.orderLinkId === order.orderLinkId ||
                  (order.bybitOrderId !== null && o.orderId === order.bybitOrderId)
              );
            } catch (err) {
              result.warnings.push(
                `Active order check (openOnly=0) failed for ${order.orderLinkId} (${order.symbol}), keeping PENDING_LIMIT: ${err instanceof Error ? err.message : String(err)}`
              );
              return;
            }

            if (
              activeMatch &&
              (activeMatch.orderStatus === 'New' ||
                activeMatch.orderStatus === 'PartiallyFilled' ||
                activeMatch.orderStatus === 'Untriggered')
            ) {
              if (activeMatch.cumExecQty <= 0) {
                return;
              }
              let freshPositionsForPartial: BybitPositionItem[];
              try {
                freshPositionsForPartial = await this.client.getPositions(order.symbol);
              } catch (err) {
                result.warnings.push(
                  `Fresh position check failed for active partial ${order.orderLinkId}, keeping PENDING_LIMIT: ${err instanceof Error ? err.message : String(err)}`
                );
                return;
              }
              const freshPartialPos = freshPositionsForPartial.find(
                (p) =>
                  normalizeBybitSymbol(p.symbol) === order.symbol &&
                  p.side === expectedSide &&
                  p.size > 0
              );
              if (freshPartialPos) {
                if (activeMatch.leavesQty > 0) {
                  return;
                }
                const adoptedPosId = await this.adoptFilledLiveOrder(
                  order,
                  freshPartialPos,
                  nowMs,
                  config,
                  options,
                  result,
                  stopOrders
                );
                if (adoptedPosId) newlyFilledPositionIds.add(adoptedPosId);
                return;
              }
              if (activeMatch.leavesQty > 0) {
                try {
                  await this.client.cancelOrder({
                    symbol: order.symbol,
                    orderLinkId: order.orderLinkId,
                    orderId: order.bybitOrderId ?? activeMatch.orderId,
                  });
                  cancelledOrphanPartial = true;
                  this.invalidateLiveSnapshot();
                } catch (err) {
                  result.warnings.push(
                    `Failed to cancel orphan active partial ${order.orderLinkId}: ${err instanceof Error ? err.message : String(err)}`
                  );
                  return;
                }
                // [BUG-02] ALWAYS re-check live position after cancel!
                try {
                  const postCancelPosList = await this.client.getPositions(order.symbol);
                  const racedPos = postCancelPosList.find(
                    (p) =>
                      normalizeBybitSymbol(p.symbol) === order.symbol &&
                      p.side === expectedSide &&
                      p.size > 0
                  );
                  if (racedPos) {
                    const adoptedPosId = await this.adoptFilledLiveOrder(
                      order,
                      racedPos,
                      nowMs,
                      config,
                      options,
                      result,
                      stopOrders
                    );
                    if (adoptedPosId) newlyFilledPositionIds.add(adoptedPosId);
                    return;
                  }
                } catch (err) {
                  result.warnings.push(
                    `Post-cancel position check failed for active orphan partial ${order.orderLinkId}, keeping PENDING_LIMIT: ${err instanceof Error ? err.message : String(err)}`
                  );
                  return;
                }
              }
            }

            if (!cancelledOrphanPartial) {
              let freshPositions: BybitPositionItem[];
              try {
                freshPositions = await this.client.getPositions(order.symbol);
              } catch (err) {
                result.warnings.push(
                  `Fresh position check failed for ${order.orderLinkId} (${order.symbol}), keeping PENDING_LIMIT: ${err instanceof Error ? err.message : String(err)}`
                );
                return;
              }
              const freshLivePos = freshPositions.find(
                (p) =>
                  normalizeBybitSymbol(p.symbol) === order.symbol &&
                  p.side === expectedSide &&
                  p.size > 0
              );
              if (freshLivePos) {
                const adoptedPosId = await this.adoptFilledLiveOrder(
                  order,
                  freshLivePos,
                  nowMs,
                  config,
                  options,
                  result,
                  stopOrders
                );
                if (adoptedPosId) {
                  newlyFilledPositionIds.add(adoptedPosId);
                }
                return;
              }
            }
          }

          // Inspect Bybit order history (`openOnly: 1`) FIRST; NEVER swallow API errors as missing/cancelled (P0-02)!
          let histMatch: BybitOpenOrderItem | undefined;
          let historyFetchFailed = false;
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
          } catch (err) {
            historyFetchFailed = true;
            result.warnings.push(
              `Order history fetch (openOnly=1) failed for ${order.orderLinkId} (${order.symbol}), keeping PENDING_LIMIT: ${err instanceof Error ? err.message : String(err)}`
            );
          }
          if (historyFetchFailed) {
            return;
          }

          // P0-01: Never cancel an order whose status is still active (e.g. non-standard transport returning New)
          if (
            histMatch &&
            (histMatch.orderStatus === 'New' ||
              histMatch.orderStatus === 'PartiallyFilled' ||
              histMatch.orderStatus === 'Untriggered')
          ) {
            return;
          }

          const executedQty = Math.max(
            remoteOrder?.cumExecQty ?? 0,
            activeMatch?.cumExecQty ?? 0,
            histMatch?.cumExecQty ?? 0
          );
          const wasExecuted = executedQty > 0 || histMatch?.orderStatus === 'Filled';

          // P0-01: Explicitly require terminal Cancelled/Rejected orderStatus before marking ZERO_FILL_CANCELLED
          if (
            histMatch &&
            !wasExecuted &&
            (histMatch.orderStatus === 'Cancelled' || histMatch.orderStatus === 'Rejected')
          ) {
            const cancelReason = histMatch.rejectReason
              ? `BYBIT_REJECT:${histMatch.rejectReason}`
              : 'ZERO_FILL_CANCELLED';
            this.pendingExitSinceByPos.delete(order.orderLinkId);
            this.store.updateOrderStatus({
              orderLinkId: order.orderLinkId,
              status: 'CANCELLED',
              updatedAtMs: nowMs,
              cancelReason,
            });
            this.invalidateLiveSnapshot();
            return;
          }

          // Order genuinely executed (or history unavailable) and position already closed -> match unclaimed closed-pnl causally!
          // P0-02 Path B: Explicitly track closedPnlFetchFailed and keep PENDING_LIMIT on API error!
          let closedMatches: BybitClosedPnlItem[] = [];
          let closedPnlFetchFailed = false;
          try {
            closedMatches = await this.client.getClosedPnl(
              order.symbol,
              order.createdAtMs,
              nowMs + 60_000,
              20
            );
          } catch (err) {
            closedPnlFetchFailed = true;
            result.warnings.push(
              `Closed-PnL fetch failed for ${order.orderLinkId} (${order.symbol}), keeping PENDING_LIMIT: ${err instanceof Error ? err.message : String(err)}`
            );
          }
          if (closedPnlFetchFailed) {
            return;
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
              timeStopAnchorMs: order.signalEntryTsMs ?? order.createdAtMs,
              rolloverCount: 0,
              riskUsd: scaledRiskUsd > 0 ? scaledRiskUsd : order.riskUsd,
              slDistPct: order.slDistPct,
              leverage: firstMatch.leverage > 0 ? firstMatch.leverage : computeZeroLiqLeverage(order.slDistPct),
              marginMode: 'ISOLATED_MARGIN',
              mode: 'AUTO_LIVE',
              bybitEnv: order.bybitEnv && order.bybitEnv !== 'ALL' ? order.bybitEnv : envScope,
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

            // [BUG-10] Await funding BEFORE opening atomic SQLite transaction
            let fundingUsd = 0;
            const claimedFundingIds: string[] = [];
            try {
              const settlements = await this.client.getFundingSettlements(
                order.symbol,
                order.createdAtMs,
                Math.min(nowMs, Math.max(order.createdAtMs, lastUpdated))
              );
              for (const s of settlements) {
                if (s.id && this.isFundingIdClaimed(s.id, envScope)) continue;
                fundingUsd += s.funding;
                if (s.id) claimedFundingIds.push(s.id);
              }
              fundingUsd = Number(fundingUsd.toFixed(4));
            } catch {
              fundingUsd = 0;
            }

            const feesUsd = hasFees
              ? Number(totalFees.toFixed(4))
              : Number((fillPrice * pos.qty * 0.0002 + exitPrice * pos.qty * 0.00055).toFixed(4));
            const realisedPnlUsd = Number(totalPnl.toFixed(4));
            const trueR = computeTrueR(realisedPnlUsd, pos.riskUsd);
            const isSettleExit = matchingClosedList.some((c) => c.execType === 'Settle');
            const fastCloseReason = isSettleExit ? 'CONTRACT_DELISTED' : 'BYBIT_HARDWARE_EXIT';
            const claimedIds = matchingClosedList.map((c) => c.orderId).filter(Boolean);

            this.store.runInTransaction(() => {
              if (claimedIds.length > 0) {
                this.markClosedPnlClaimed(claimedIds, envScope);
              }
              if (claimedFundingIds.length > 0) {
                this.markFundingIdsClaimed(claimedFundingIds, envScope);
              }
              this.store.fillOrderAndInsertPosition({
                orderLinkId: order.orderLinkId,
                updatedAtMs: nowMs,
                filledAtMs: order.createdAtMs,
                fillPrice,
                bybitOrderId: order.bybitOrderId,
                position: pos,
              });
              this.store.closePosition({
                id: posId,
                closedAtMs: lastUpdated,
                exitPrice,
                realisedPnlUsd,
                feesUsd,
                fundingUsd,
                trueR,
                closeReason: fastCloseReason,
                stopSlippageBps: computeStopSlippageBps(
                  pos.side,
                  order.slPrice,
                  exitPrice,
                  fastCloseReason
                ),
              });
              this.recordAccountingOutcome('matched', envScope, nowMs);
            });
            this.pendingExitSinceByPos.delete(order.orderLinkId);
            this.invalidateLiveSnapshot();
            result.filledOrderIds.push(order.orderLinkId);
            result.closedPositionIds.push(posId);
            return;
          }

          // P0-02 Path A: If order had genuine execution (`executedQty > 0` / `Filled`), wait up to graceMs for async
          // closed-pnl settlement. If graceMs expires, NEVER mark CANCELLED (which would bypass SAFE-04 -4.0R cap)!
          // Book filled+closed trade with conservative fallback accounting + urgent ntfy alert!
          if (wasExecuted) {
            if (graceMs > 0) {
              const firstWait = this.pendingExitSinceByPos.get(order.orderLinkId);
              if (firstWait === undefined) {
                this.pendingExitSinceByPos.set(order.orderLinkId, nowMs);
                return;
              }
              if (nowMs - firstWait < graceMs) {
                return;
              }
            }

            const actualQty = executedQty > 0 ? Number(executedQty.toFixed(10)) : order.qty;
            const fillPrice =
              histMatch && histMatch.avgPrice > 0
                ? histMatch.avgPrice
                : activeMatch && activeMatch.avgPrice > 0
                  ? activeMatch.avgPrice
                  : remoteOrder && remoteOrder.avgPrice > 0
                    ? remoteOrder.avgPrice
                    : order.limitPrice;
            const bars = await this.getBars1h(order.symbol, options.bars1hBySymbol, nowMs);
            const closedBars = bars.filter((b) => b.open_time + ONE_HOUR_MS <= nowMs);
            const fallbackExitPrice =
              order.slPrice > 0
                ? order.slPrice
                : closedBars.length > 0
                  ? closedBars[closedBars.length - 1].close
                  : fillPrice;
            const actualSlDist = Math.abs(fillPrice - order.slPrice);
            const scaledRiskUsd =
              actualQty > 0 && actualSlDist > 0
                ? Number((actualQty * actualSlDist).toFixed(4))
                : order.riskUsd;
            const posId = `pos_${order.orderLinkId}`;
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
              timeStopAnchorMs: order.signalEntryTsMs ?? order.createdAtMs,
              rolloverCount: 0,
              riskUsd: scaledRiskUsd > 0 ? scaledRiskUsd : order.riskUsd,
              slDistPct: order.slDistPct,
              leverage: computeZeroLiqLeverage(order.slDistPct),
              marginMode: 'ISOLATED_MARGIN',
              mode: 'AUTO_LIVE',
              bybitEnv: order.bybitEnv && order.bybitEnv !== 'ALL' ? order.bybitEnv : envScope,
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

            let fundingUsd = 0;
            const claimedFundingIds: string[] = [];
            try {
              const settlements = await this.client.getFundingSettlements(
                order.symbol,
                order.createdAtMs,
                nowMs
              );
              for (const s of settlements) {
                if (s.id && this.isFundingIdClaimed(s.id, envScope)) continue;
                fundingUsd += s.funding;
                if (s.id) claimedFundingIds.push(s.id);
              }
              fundingUsd = Number(fundingUsd.toFixed(4));
            } catch {
              fundingUsd = 0;
            }

            const grossPnl =
              pos.side === 'LONG'
                ? (fallbackExitPrice - fillPrice) * actualQty
                : (fillPrice - fallbackExitPrice) * actualQty;
            const feesUsd = Number(
              (fillPrice * actualQty * 0.0002 + fallbackExitPrice * actualQty * 0.00055).toFixed(4)
            );
            const realisedPnlUsd = Number((grossPnl - feesUsd + fundingUsd).toFixed(4));
            const trueR = computeTrueR(realisedPnlUsd, pos.riskUsd);

            this.store.runInTransaction(() => {
              if (claimedFundingIds.length > 0) {
                this.markFundingIdsClaimed(claimedFundingIds, envScope);
              }
              this.store.fillOrderAndInsertPosition({
                orderLinkId: order.orderLinkId,
                updatedAtMs: nowMs,
                filledAtMs: order.createdAtMs,
                fillPrice,
                bybitOrderId: order.bybitOrderId,
                position: pos,
              });
              this.store.closePosition({
                id: posId,
                closedAtMs: nowMs,
                exitPrice: fallbackExitPrice,
                realisedPnlUsd,
                feesUsd,
                fundingUsd,
                trueR,
                closeReason: 'BYBIT_HARDWARE_EXIT_FALLBACK',
                stopSlippageBps: computeStopSlippageBps(
                  pos.side,
                  order.slPrice,
                  fallbackExitPrice,
                  'BYBIT_HARDWARE_EXIT_FALLBACK'
                ),
              });
              this.recordAccountingOutcome('fallback', envScope, nowMs);
            });
            this.pendingExitSinceByPos.delete(order.orderLinkId);
            this.invalidateLiveSnapshot();
            result.filledOrderIds.push(order.orderLinkId);
            result.closedPositionIds.push(posId);

            const warnMsg = `Fallback accounting booked for executed+closed order ${order.orderLinkId} (${order.symbol}): closed-pnl exceeded ${Math.round(graceMs / 1000)}s grace (qty=${actualQty}, entry=${fillPrice}, fallbackExit=${fallbackExitPrice}, trueR=${trueR}R)`;
            result.warnings.push(warnMsg);
            void sendNtfyNotification({
              topic: options.ntfyTopic,
              title: `Apex v7 Fallback Accounting (${order.symbol})`,
              message: warnMsg,
              priority: 'urgent',
              tags: ['rotating_light'],
            });
            return;
          }

          // [BUG-03] When histMatch is undefined (Bybit indexing lag / transient empty history),
          // NEVER drop the order on zero grace — wait at least graceMs before marking EXTERNAL_CANCEL_OR_REJECT!
          if (!histMatch && graceMs > 0) {
            const firstMissingMs = this.pendingExitSinceByPos.get(order.orderLinkId);
            if (firstMissingMs === undefined) {
              this.pendingExitSinceByPos.set(order.orderLinkId, nowMs);
              result.warnings.push(
                `Order ${order.orderLinkId} (${order.symbol}) missing from active & history without closed-pnl; waiting ${Math.round(graceMs / 1000)}s grace before cancelling`
              );
              return;
            }
            if (nowMs - firstMissingMs < graceMs) {
              return;
            }
          }
          this.pendingExitSinceByPos.delete(order.orderLinkId);

          const cancelReason = histMatch?.rejectReason
            ? `BYBIT_REJECT:${histMatch.rejectReason}`
            : 'EXTERNAL_CANCEL_OR_REJECT';

          this.store.updateOrderStatus({
            orderLinkId: order.orderLinkId,
            status: 'CANCELLED',
            updatedAtMs: nowMs,
            cancelReason,
          });
          this.invalidateLiveSnapshot();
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
            const forcedState = this.forcedExitStateByPos.get(pos.id);
            const forcedTriggerMark =
              forcedState?.exitTriggerMarkPrice ?? pos.exitTriggerMarkPrice ?? null;
            const activeStopPrice =
              typeof pos.lastActiveStopPrice === 'number' &&
              Number.isFinite(pos.lastActiveStopPrice) &&
              pos.lastActiveStopPrice > 0
                ? pos.lastActiveStopPrice
                : pos.slPrice;
            let fallbackExitPrice =
              forcedState && forcedTriggerMark !== null && forcedTriggerMark > 0
                ? forcedTriggerMark
                : activeStopPrice;
            if (!Number.isFinite(fallbackExitPrice) || fallbackExitPrice <= 0) {
              const bars = await this.getBars1h(pos.symbol, options.bars1hBySymbol, nowMs);
              const closedBars = bars.filter((b) => b.open_time + ONE_HOUR_MS <= nowMs);
              fallbackExitPrice =
                closedBars.length > 0 ? closedBars[closedBars.length - 1].close : pos.entryPrice;
            }

            const acct = await this.fetchRealizedExitAccounting({
              pos,
              nowMs,
              fallbackExitPrice,
              envScope,
              closedPnlRetryDelayMs,
            });
            if (acct.closedPnlFetchFailed) {
              result.warnings.push(
                `Closed-PnL fetch failed for closed position ${pos.id} (${pos.symbol}); keeping OPEN for retry`
              );
              return;
            }

            if ((!acct.matchedExchange || acct.partialSettlementPending) && graceMs > 0) {
              const firstMissingMs = this.pendingExitSinceByPos.get(pos.id);
              if (firstMissingMs === undefined) {
                this.pendingExitSinceByPos.set(pos.id, nowMs);
                return;
              }
              if (nowMs - firstMissingMs < graceMs) {
                return;
              }
            }

            const baseCloseReason = acct.isSettleExit
              ? 'CONTRACT_DELISTED'
              : (forcedState?.reason ?? 'BYBIT_HARDWARE_EXIT');
            const closeReason = acct.matchedExchange
              ? baseCloseReason
              : `${baseCloseReason}_FALLBACK`;
            const triggerStopRef =
              forcedState?.prefix === 'ch' && forcedTriggerMark !== null && forcedTriggerMark > 0
                ? forcedTriggerMark
                : (pos.lastActiveStopPrice ?? pos.slPrice);

            this.store.runInTransaction(() => {
              if (acct.claimedOrderIds.length > 0) {
                this.markClosedPnlClaimed(acct.claimedOrderIds, envScope);
              }
              if (acct.claimedFundingIds.length > 0) {
                this.markFundingIdsClaimed(acct.claimedFundingIds, envScope);
              }
              this.store.closePosition({
                id: pos.id,
                closedAtMs: nowMs,
                exitPrice: acct.exitPrice,
                realisedPnlUsd: acct.realisedPnlUsd,
                feesUsd: acct.feesUsd,
                fundingUsd: acct.fundingUsd,
                trueR: acct.trueR,
                closeReason,
                stopSlippageBps: computeStopSlippageBps(
                  pos.side,
                  triggerStopRef,
                  acct.exitPrice,
                  closeReason
                ),
                exitTriggerMarkPrice: forcedTriggerMark,
              });
              this.recordAccountingOutcome(
                acct.matchedExchange ? 'matched' : 'fallback',
                envScope,
                nowMs
              );
            });
            this.pendingExitSinceByPos.delete(pos.id);
            this.selfHealAlertLastSentByPos.delete(pos.id);
            this.deleteForcedExitState(pos.id, envScope, nowMs);
            this.invalidateLiveSnapshot();
            result.closedPositionIds.push(pos.id);
            return;
          }

          // [NEW-07] Persist max intrabar unrealized R telemetry using invariant initial 1R distance
          // (immune to pre-PR1A mutated pos.slPrice after Chandelier ratchets!)
          if (livePos.markPrice > 0 && pos.entryPrice > 0) {
            const initialSlDist =
              pos.qty > 0 && Number.isFinite(pos.riskUsd) && pos.riskUsd > 0
                ? pos.riskUsd / pos.qty
                : pos.entryPrice > 0 && Number.isFinite(pos.slDistPct) && pos.slDistPct > 0
                  ? pos.entryPrice * (pos.slDistPct / 100)
                  : Math.abs(pos.entryPrice - pos.slPrice);
            if (Number.isFinite(initialSlDist) && initialSlDist > 0) {
              const unrealizedR =
                pos.side === 'LONG'
                  ? (livePos.markPrice - pos.entryPrice) / initialSlDist
                  : (pos.entryPrice - livePos.markPrice) / initialSlDist;
              if (
                Number.isFinite(unrealizedR) &&
                (pos.maxIntrabarUnrealizedR == null || unrealizedR > pos.maxIntrabarUnrealizedR + 0.01)
              ) {
                const roundedR = Number(unrealizedR.toFixed(4));
                this.store.updatePositionMaxIntrabarUnrealizedR(pos.id, roundedR);
                pos.maxIntrabarUnrealizedR = roundedR;
              }
            }
          }

          // Position is still alive on exchange -> clear transient missing-position grace state
          // ONLY if no forced reduceOnly exit is actively retrying on residual size (P0-03)!
          if (!this.forcedExitStateByPos.has(pos.id)) {
            this.pendingExitSinceByPos.delete(pos.id);
          }

          // Track tightest active hardware/trailing stop price separately from slPrice (INV_01 / INV_04 parity).
          // CRITICAL: matchingTrailOrder MUST match ONLY 'TrailingStop', NEVER 'TrailingProfit' (its triggerPrice
          // is the activation price above entry, not a stop-loss!).
          const matchingTrailOrder = stopOrders.find(
            (so) =>
              normalizeBybitSymbol(so.symbol) === pos.symbol &&
              so.stopOrderType === 'TrailingStop' &&
              typeof so.triggerPrice === 'number' &&
              Number.isFinite(so.triggerPrice) &&
              so.triggerPrice > 0
          );
          const matchingTrailingProfitOrders = stopOrders.filter(
            (so) =>
              normalizeBybitSymbol(so.symbol) === pos.symbol &&
              so.stopOrderType === 'TrailingProfit'
          );
          const hasExchangeTrail =
            livePos.trailingStop > 0 ||
            Boolean(matchingTrailOrder) ||
            matchingTrailingProfitOrders.length > 0;

          const exchangeCandidates = [
            livePos.stopLoss > 0 ? livePos.stopLoss : null,
            matchingTrailOrder?.triggerPrice ?? null,
          ].filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
          if (exchangeCandidates.length > 0) {
            const tightestExchangeStop =
              pos.side === 'LONG'
                ? Math.max(...exchangeCandidates)
                : Math.min(...exchangeCandidates);
            const prevActiveStop = pos.lastActiveStopPrice ?? pos.slPrice;
            const isStrictlyTighter =
              pos.side === 'LONG'
                ? tightestExchangeStop > prevActiveStop + 1e-9
                : tightestExchangeStop < prevActiveStop - 1e-9;
            if (isStrictlyTighter || pos.lastActiveStopPrice == null) {
              this.store.updatePositionLastActiveStop(pos.id, tightestExchangeStop);
              pos.lastActiveStopPrice = tightestExchangeStop;
            }
          }

          // Effective current SL excludes TrailingProfit.triggerPrice (strictly from livePos.stopLoss, TrailingStop, lastActiveStopPrice).
          const effectiveSlCandidates = [
            livePos.stopLoss > 0 ? livePos.stopLoss : null,
            matchingTrailOrder?.triggerPrice ?? null,
            typeof pos.lastActiveStopPrice === 'number' && pos.lastActiveStopPrice > 0
              ? pos.lastActiveStopPrice
              : null,
          ].filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
          const effectiveCurrentSl =
            effectiveSlCandidates.length > 0
              ? pos.side === 'LONG'
                ? Math.max(...effectiveSlCandidates)
                : Math.min(...effectiveSlCandidates)
              : null;

          // 1. Hardware Stop Self-Heal & BAR_1H_MARK Closed-1h-Bar Chandelier Ratchet / Immediate Breach Exit
          if (!newlyFilledPositionIds.has(pos.id)) {
            const isBar1hMode = config.chandelierMode === 'BAR_1H_MARK';
            let closed1hExtreme = pos.entryPrice;
            if (isBar1hMode) {
              const bars1h = await this.getMarkPriceBars1h(
                pos.symbol,
                options.bars1hBySymbol,
                nowMs,
                markBarRollRetryDelayMs
              );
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

            const activeForcedChandelier = this.forcedExitStateByPos.get(pos.id)?.prefix === 'ch';

            const needsTickHeal =
              !isBar1hMode &&
              (!pos.hardwareStopVerified || livePos.stopLoss <= 0 || livePos.trailingStop <= 0);

            let bar1hSpec: BybitInstrumentSpec | null = null;
            let bar1hTickSize = 0;
            let bar1hRatchetAdvancesSl = false;
            if (isBar1hMode && chandelierActivated) {
              bar1hSpec = await this.engine.resolveInstrumentSpec(
                pos.symbol,
                options.instrumentOverrides
              );
              bar1hTickSize = resolveTickSize(bar1hSpec, pos.entryPrice);
              const roundedCandidateSl = roundToTick(candidateChandelierSl, bar1hTickSize);
              const refExistingSl = effectiveCurrentSl ?? livePos.stopLoss;
              // [P2-LF-05] Close 0.5*tickSize rounding dead-zone: only advance when rounded SL strictly improves refExistingSl
              bar1hRatchetAdvancesSl =
                refExistingSl <= 0 ||
                (pos.side === 'LONG'
                  ? roundedCandidateSl >= refExistingSl + bar1hTickSize * 0.5
                  : roundedCandidateSl <= refExistingSl - bar1hTickSize * 0.5);
            }

            const effectiveSlTighterThanExchange =
              effectiveCurrentSl !== null &&
              (livePos.stopLoss <= 0 ||
                (pos.side === 'LONG'
                  ? effectiveCurrentSl > livePos.stopLoss + 1e-9
                  : effectiveCurrentSl < livePos.stopLoss - 1e-9));

            const needsBar1hSync =
              isBar1hMode &&
              (activeForcedChandelier ||
                !pos.hardwareStopVerified ||
                livePos.stopLoss <= 0 ||
                hasExchangeTrail ||
                effectiveSlTighterThanExchange ||
                bar1hRatchetAdvancesSl);

            if (needsTickHeal || needsBar1hSync) {
              const spec =
                bar1hSpec ??
                (await this.engine.resolveInstrumentSpec(pos.symbol, options.instrumentOverrides));
              const tickSize = bar1hTickSize > 0 ? bar1hTickSize : resolveTickSize(spec, pos.entryPrice);

              // Compute effective target SL strictly from (effectiveCurrentSl, candidateChandelierSl when activated).
              // NEVER contains TrailingProfit.triggerPrice!
              const targetSlCandidates = [
                effectiveCurrentSl,
                chandelierActivated ? candidateChandelierSl : null,
              ].filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
              const effectiveTargetSl =
                targetSlCandidates.length > 0
                  ? pos.side === 'LONG'
                    ? Math.max(...targetSlCandidates)
                    : Math.min(...targetSlCandidates)
                  : null;

              // CRITICAL: If a 1h candle pumped past activation and pulled back, OR a migrated TrailingStop
              // sits above/below current markPrice, execute immediate reduceOnly Market close instead of INV-02 throw!
              const chandelierAlreadyBreached =
                activeForcedChandelier ||
                (isBar1hMode &&
                  (bar1hRatchetAdvancesSl || effectiveSlTighterThanExchange) &&
                  effectiveTargetSl !== null &&
                  livePos.markPrice > 0 &&
                  (pos.side === 'LONG'
                    ? livePos.markPrice <= effectiveTargetSl + 3 * tickSize
                    : livePos.markPrice >= effectiveTargetSl - 3 * tickSize));

              if (chandelierAlreadyBreached) {
                const posTrailReason = formatChandelierCloseReason(resolvePosTrailR(pos, config));
                await this.executeForcedReduceOnlyExit({
                  pos,
                  livePos,
                  spec,
                  prefix: 'ch',
                  closeReason: posTrailReason,
                  nowMs,
                  graceMs,
                  envScope,
                  closedPnlRetryDelayMs,
                  result,
                });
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
                currentSl: effectiveCurrentSl,
                currentTrailingStop: livePos.trailingStop > 0 ? livePos.trailingStop : null,
                forceDisarmTrailingStop: isBar1hMode && hasExchangeTrail,
                positionIdx: livePos.positionIdx,
              });

              if (heal.ok) {
                // Fallback cancel path if Bybit UTA returns 34040 while a resting TrailingProfit order remains
                if (isBar1hMode && heal.retCode === 34040 && matchingTrailingProfitOrders.length > 0) {
                  for (const tpOrder of matchingTrailingProfitOrders) {
                    if (!tpOrder.orderId) continue;
                    try {
                      await this.client.cancelOrder({
                        symbol: pos.symbol,
                        orderId: tpOrder.orderId,
                      });
                      this.invalidateLiveSnapshot();
                    } catch (err) {
                      result.warnings.push(
                        `TrailingProfit cancel fallback failed for ${pos.symbol} (${tpOrder.orderId}): ${err instanceof Error ? err.message : String(err)}`
                      );
                    }
                  }
                }
                this.store.markHardwareStopVerified(pos.id, true);
                // [M-10] Keep initial 1R sl_price intact in BAR_1H_MARK mode; track active ratcheted stop in last_active_stop_price!
                if (!isBar1hMode) {
                  this.store.updatePositionSlPrice(pos.id, heal.stopLoss);
                }
                const curActive = pos.lastActiveStopPrice ?? pos.slPrice;
                const healTighter =
                  pos.side === 'LONG'
                    ? heal.stopLoss > curActive + 1e-9
                    : heal.stopLoss < curActive - 1e-9;
                if (healTighter || pos.lastActiveStopPrice == null) {
                  this.store.updatePositionLastActiveStop(pos.id, heal.stopLoss);
                  pos.lastActiveStopPrice = heal.stopLoss;
                }
                if (!heal.skippedUnchanged) {
                  this.invalidateLiveSnapshot();
                  // [NEW-08] Route pure profit-side BAR_1H_MARK ratchets separately from real self-heal repairs
                  const isPureProfitRatchet =
                    isBar1hMode &&
                    bar1hRatchetAdvancesSl &&
                    pos.hardwareStopVerified &&
                    livePos.stopLoss > 0 &&
                    !hasExchangeTrail;
                  if (isPureProfitRatchet) {
                    result.chandelierRatchetedIds.push(pos.id);
                  } else {
                    result.hardwareStopsHealed.push(pos.id);
                  }
                }
              } else {
                if (
                  isBar1hMode &&
                  bar1hRatchetAdvancesSl &&
                  (heal.retCode === 10001 || /StopLoss|MarkPrice|10001/i.test(heal.error ?? heal.retMsg ?? ''))
                ) {
                  const bbo = await this.client.getTickerBbo(pos.symbol).catch(() => null);
                  const freshMark = bbo?.markPrice ?? 0;
                  const threshold =
                    pos.side === 'LONG'
                      ? candidateChandelierSl + 3 * tickSize
                      : candidateChandelierSl - 3 * tickSize;
                  const alreadyBreached =
                    freshMark > 0 && (pos.side === 'LONG' ? freshMark <= threshold : freshMark >= threshold);
                  if (alreadyBreached) {
                    await this.executeForcedReduceOnlyExit({
                      pos,
                      livePos,
                      spec,
                      prefix: 'ch',
                      closeReason: formatChandelierCloseReason(resolvePosTrailR(pos, config)),
                      nowMs,
                      graceMs,
                      envScope,
                      closedPnlRetryDelayMs,
                      result,
                    });
                    return;
                  }
                }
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

          // 2. Per-sleeve Time-Stop (140h E1 / 120h S4B) anchored to signalEntryTsMs / S4B rollover anchor (OPT-03 / NEW-04)
          const posTimeStopHours = resolvePosTimeStopHours(pos, config);
          const timeStopReason = `TIME_STOP_${posTimeStopHours}H`;
          const timeStopMs = posTimeStopHours * ONE_HOUR_MS;
          const timeStopAnchorMs = pos.timeStopAnchorMs ?? pos.openedAtMs;
          if (nowMs - timeStopAnchorMs >= timeStopMs) {
            const spec = await this.engine.resolveInstrumentSpec(
              pos.symbol,
              options.instrumentOverrides
            );
            await this.executeForcedReduceOnlyExit({
              pos,
              livePos,
              spec,
              prefix: 'ts',
              closeReason: timeStopReason,
              nowMs,
              graceMs,
              envScope,
              closedPnlRetryDelayMs,
              result,
            });
          }
        });
      } catch (err) {
        result.warnings.push(
          `Reconcile open position error on ${pos.symbol}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    await this.backfillFallbackClosedPositions(nowMs, envScope, result);

    return stopOrders;
  }

  /**
   * Automatically self-heals closed AUTO_LIVE positions booked under `*_FALLBACK` accounting
   * once Bybit V5 finishes indexing `/v5/position/closed-pnl` (e.g. 90s-110s lag on DEMO).
   * Eliminates permanent PnL drift, restores accurate Gate #2 stop_slippage_bps and SAFE-04 24h R.
   */
  private async backfillFallbackClosedPositions(
    nowMs: number,
    envScope: BybitEnvironment,
    result: ReconcileCycleResult
  ): Promise<void> {
    const fallbackPositions = this.store.getFallbackClosedPositions(
      envScope,
      nowMs - FALLBACK_BACKFILL_WINDOW_MS
    );
    if (fallbackPositions.length === 0) return;

    for (const pos of fallbackPositions) {
      if (pos.closedAtMs !== null && nowMs - pos.closedAtMs < FALLBACK_BACKFILL_MIN_AGE_MS) {
        continue;
      }
      const lastAttemptMs = this.lastFallbackBackfillAttemptByPos.get(pos.id);
      if (
        lastAttemptMs !== undefined &&
        nowMs - lastAttemptMs < FALLBACK_BACKFILL_RETRY_INTERVAL_MS
      ) {
        continue;
      }
      this.lastFallbackBackfillAttemptByPos.set(pos.id, nowMs);

      try {
        await this.engine.getSymbolMutex().withLock(pos.symbol, async () => {
          const fallbackRefPrice =
            pos.exitPrice && pos.exitPrice > 0
              ? pos.exitPrice
              : (pos.lastActiveStopPrice ?? pos.slPrice);
          const maxCloseTsMs =
            pos.closedAtMs !== null ? pos.closedAtMs + 5 * 60_000 : nowMs + 60_000;
          const acct = await this.fetchRealizedExitAccounting({
            pos,
            nowMs,
            fallbackExitPrice: fallbackRefPrice,
            envScope,
            closedPnlRetryDelayMs: 0,
            maxCloseTsMs,
          });
          if (acct.closedPnlFetchFailed || !acct.matchedExchange || acct.partialSettlementPending) {
            return;
          }

          const strippedReason = (pos.closeReason ?? 'BYBIT_HARDWARE_EXIT_FALLBACK').replace(
            /_FALLBACK$/i,
            ''
          );
          const healedCloseReason = acct.isSettleExit
            ? 'CONTRACT_DELISTED'
            : strippedReason || 'BYBIT_HARDWARE_EXIT';
          const triggerStopRef =
            healedCloseReason.startsWith('CHANDELIER') &&
            typeof pos.exitTriggerMarkPrice === 'number' &&
            Number.isFinite(pos.exitTriggerMarkPrice) &&
            pos.exitTriggerMarkPrice > 0
              ? pos.exitTriggerMarkPrice
              : (pos.lastActiveStopPrice ?? pos.slPrice);
          const totalFundingUsd = Number(((pos.fundingUsd ?? 0) + acct.fundingUsd).toFixed(4));

          this.store.runInTransaction(() => {
            if (acct.claimedOrderIds.length > 0) {
              this.markClosedPnlClaimed(acct.claimedOrderIds, envScope);
            }
            if (acct.claimedFundingIds.length > 0) {
              this.markFundingIdsClaimed(acct.claimedFundingIds, envScope);
            }
            const updated = this.store.reconcileFallbackClosedPosition({
              id: pos.id,
              exitPrice: acct.exitPrice,
              realisedPnlUsd: acct.realisedPnlUsd,
              feesUsd: acct.feesUsd,
              fundingUsd: totalFundingUsd,
              trueR: acct.trueR,
              closeReason: healedCloseReason,
              stopSlippageBps: computeStopSlippageBps(
                pos.side,
                triggerStopRef,
                acct.exitPrice,
                healedCloseReason
              ),
            });
            if (updated) {
              this.recordFallbackReconciled(envScope, nowMs);
            }
          });
          this.lastFallbackBackfillAttemptByPos.delete(pos.id);
        });
      } catch (err) {
        result.warnings.push(
          `Fallback closed-pnl backfill error on ${pos.symbol} (${pos.id}): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  public async reconcileOnce(options: ReconcileOnceOptions = {}): Promise<ReconcileCycleResult> {
    if (this.shuttingDown) {
      return {
        timestampMs: options.nowMs ?? Date.now(),
        expiredOrderIds: [],
        filledOrderIds: [],
        hardwareStopsAttached: [],
        hardwareStopsHealed: [],
        chandelierRatchetedIds: [],
        closedPositionIds: [],
        warnings: ['Reconcile skipped: server shutting down'],
      };
    }

    // [OPT-01] Coalesce concurrent callers onto the in-flight promise.
    // If the in-flight cycle started BEFORE the caller's hourOpenMs boundary, await it and immediately run a fresh cycle!
    if (this.reconcileInFlight && this.reconcileInFlightPromise) {
      const callerNowMs = options.nowMs ?? Date.now();
      const callerHourBoundaryMs = Math.floor(callerNowMs / ONE_HOUR_MS) * ONE_HOUR_MS;
      const startedBeforeBoundary =
        this.reconcileInFlightStartedAtMs !== null &&
        this.reconcileInFlightStartedAtMs < callerHourBoundaryMs;
      const inFlightRes = await this.reconcileInFlightPromise;
      if (!startedBeforeBoundary || this.shuttingDown) {
        return inFlightRes;
      }
      return this.reconcileOnce(options);
    }

    this.reconcileInFlight = true;
    const cycleStartedAtMs = options.nowMs ?? Date.now();
    this.reconcileInFlightStartedAtMs = cycleStartedAtMs;
    const work = (async (): Promise<ReconcileCycleResult> => {
      const nowMs = cycleStartedAtMs;
      const config = this.getConfig();
      const envScope = config.bybitEnvironment;
      const result: ReconcileCycleResult = {
        timestampMs: nowMs,
        expiredOrderIds: [],
        filledOrderIds: [],
        hardwareStopsAttached: [],
        hardwareStopsHealed: [],
        chandelierRatchetedIds: [],
        closedPositionIds: [],
        warnings: [],
      };

      const hasLiveWork =
        config.executionMode === 'AUTO_LIVE' ||
        this.store.getOpenPositions('AUTO_LIVE', envScope).length > 0 ||
        this.store.getPendingOrders('AUTO_LIVE', envScope).length > 0 ||
        this.store.getPlacementIntents('AUTO_LIVE', envScope).length > 0 ||
        this.store.getFallbackClosedPositions(envScope, nowMs - FALLBACK_BACKFILL_WINDOW_MS).length > 0;

      let liveStopOrders: BybitOpenOrderItem[] = [];
      if (hasLiveWork) {
        liveStopOrders = await this.reconcileAutoLive(nowMs, config, options, result);
      }

      await this.reconcileShadow(nowMs, config, options, result);
      await this.cancelStalePendingOrders(nowMs, config, result, options, liveStopOrders);

      if (
        result.filledOrderIds.length > 0 ||
        result.closedPositionIds.length > 0 ||
        result.hardwareStopsHealed.length > 0 ||
        result.chandelierRatchetedIds.length > 0
      ) {
        const summary = [
          result.filledOrderIds.length ? `Filled: ${result.filledOrderIds.length}` : '',
          result.hardwareStopsAttached.length ? `Chandelier: ${result.hardwareStopsAttached.length}` : '',
          result.chandelierRatchetedIds.length ? `Trail-Ratchet: ${result.chandelierRatchetedIds.length}` : '',
          result.hardwareStopsHealed.length ? `Self-Healed: ${result.hardwareStopsHealed.length}` : '',
          result.closedPositionIds.length ? `Closed: ${result.closedPositionIds.length}` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        void sendNtfyNotification({
          topic: options.ntfyTopic,
          title: `Apex v7.2 (${config.executionMode})`,
          message: summary,
          priority: 'default',
          tags: ['chart_with_upwards_trend'],
        });
      }

      this.lastReconcileCompletedAtMs = Date.now();
      return result;
    })();

    this.reconcileInFlightPromise = work;
    try {
      return await work;
    } finally {
      this.reconcileInFlight = false;
      this.reconcileInFlightStartedAtMs = null;
      if (this.reconcileInFlightPromise === work) {
        this.reconcileInFlightPromise = null;
      }
    }
  }
}
