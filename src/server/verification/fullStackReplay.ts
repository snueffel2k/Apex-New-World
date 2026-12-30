import { DEFAULT_RUNTIME_CONFIG, resolveSleeveEntryOrderType } from '../config/runtimeConfig.ts';
import { APEX_V7_UNIVERSE, normalizeBybitSymbol } from '../../shared/universe.ts';
import { SqliteStoreV7 } from '../db/sqliteStoreV7.ts';
import { BybitV5Client } from '../execution/bybitV5Client.ts';
import { ExecutionEngineV7 } from '../execution/executionEngineV7.ts';
import { ReconcilerWatchdog } from '../execution/reconcilerWatchdog.ts';
import { buildCausal4hBarsFrom1h } from '../quant/barSynthesis.ts';
import { FOUR_HOUR_MS, ONE_HOUR_MS } from '../quant/pureSensorV7.ts';
import type {
  BybitInstrumentSpec,
  MacroEventEntry,
  OhlcvBar,
  PositionRecord,
  RuntimeConfig,
  SleeveId,
  SleevePerfStats,
} from '../../shared/types.ts';
import {
  BybitV5DigitalTwin,
  type BybitV5DigitalTwinOptions,
  type TwinDelistingEvent,
  type TwinFundingIntervalPoint,
} from './bybitV5DigitalTwin.ts';
import { FormalInvariantOracle, type InvariantViolation } from './invariantOracle.ts';
import {
  COST_PRESETS,
  type CostPresetId,
  createTwinFeeRateResolver,
  decomposeReplayPositions,
  type FourWayRSummary,
  type TradeFourWayR,
} from '../research/costModel.ts';
import { formatUtcMonthKey } from '../research/pitUniverse.ts';
import { deriveCausalFundingIntervalMin } from '../research/researchPitStore.ts';

export { buildCausal4hBarsFrom1h };

export interface FullStackReplayOptions {
  symbols: readonly string[];
  /** Optional causal PIT universe resolver returning eligible symbols for new scans at `tsMs`. */
  pitUniverseResolver?: (tsMs: number) => readonly string[];
  /** Optional causal monthly PIT turnover rank resolver (`symbol -> 1-based rank`, or `null` for fail-closed) for `tsMs`. */
  pitRankResolver?: (tsMs: number) => ReadonlyMap<string, number> | null;
  /** Optional monthly PIT universe map keyed by UTC `'YYYY-MM'` (fallback when no resolver passed). */
  activeSymbolsByMonth?: ReadonlyMap<string, readonly string[]>;
  bars1hBySymbol: ReadonlyMap<string, readonly OhlcvBar[]>;
  bars4hBySymbol?: ReadonlyMap<string, readonly OhlcvBar[]>;
  fundingBySymbol?: ReadonlyMap<string, ReadonlyMap<number, number>>;
  /** Optional explicit causal fundingIntervalMin timeline overrides keyed by settlement tsMs. */
  fundingIntervalBySymbol?: ReadonlyMap<string, ReadonlyMap<number, number>>;
  /** Optional contract delisting deliveryTime timestamps (ms) for native settlement. */
  deliveryTimeBySymbol?: ReadonlyMap<string, number>;
  delistingSlippageBps?: number;
  delistingFeeRate?: number;
  exitOnlyWick?: boolean;
  intrabarMode?: 'OHLC_DEFAULT' | 'ADVERSE_FIRST' | 'FAVORABLE_FIRST';
  slippagePreset?: CostPresetId;
  instruments?: ReadonlyMap<string, BybitInstrumentSpec>;
  macroEvents?: readonly MacroEventEntry[];
  startMs: number;
  endMs: number;
  initialEquityUsd?: number;
  lastPriceWickBps?: number;
  configOverrides?: Partial<RuntimeConfig>;
  twinOptions?: Omit<BybitV5DigitalTwinOptions, 'initialEquityUsd' | 'nowMs' | 'instruments'>;
  closeRemainingAtEnd?: boolean;
  passBarsDirectlyToScan?: boolean;
  activeSignalHours?: ReadonlySet<number>;
}

export interface ReplayKillSwitchEvent {
  triggered: boolean;
  tsMs: number;
  iso: string;
  closedTradesAtTrigger: number;
  equityUsd: number;
  peakEquityUsd: number;
  drawdownPct: number;
  reason: string | null;
}

export interface FullStackReplayResult {
  mode: RuntimeConfig['executionMode'];
  entryOrderType: RuntimeConfig['entryOrderType'];
  chandelierMode: RuntimeConfig['chandelierMode'];
  slippagePreset?: CostPresetId;
  initialEquityUsd: number;
  finalEquityUsd: number;
  netPnlUsd: number;
  returnPct: number;
  maxDrawdownPct: number;
  totalTrades: number;
  winRatePct: number;
  totalTrueR: number;
  avgTrueR: number;
  profitFactorR: number;
  filledOrdersCount: number;
  expiredOrdersCount: number;
  fillRatePct: number | null;
  walletDbDriftUsd: number;
  violations: InvariantViolation[];
  closedPositions: PositionRecord[];
  delistingEvents: TwinDelistingEvent[];
  unslippedExitPriceByPosId?: Record<string, number>;
  fourWayTrades?: TradeFourWayR[];
  fourWayR?: FourWayRSummary;
  sleeveStats?: Record<SleeveId, SleevePerfStats>;
  killSwitchEvent?: ReplayKillSwitchEvent | null;
}

function binarySearchBarAtOrBefore(bars: readonly OhlcvBar[], openTimeMs: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid].open_time <= openTimeMs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

let pitUniverseScopeTail: Promise<void> = Promise.resolve();

/**
 * Serializes temporary scoping of `APEX_V7_UNIVERSE` to the active causal PIT symbols
 * during research replays so `computeCausalBreadthSnapshot`, `computeCausalMarketVolRatio`,
 * and `scanXsecLeaderV7` evaluate the exact PIT Top-40 universe without modifying prod files
 * (`GATE_PROD_UNTOUCHED`). Always restores the original array in `finally`.
 */
async function withPitUniverseScope<T>(
  activeSymbols: readonly string[],
  fn: () => Promise<T>
): Promise<T> {
  const prevTail = pitUniverseScopeTail;
  let release!: () => void;
  pitUniverseScopeTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prevTail;
  const mutableUniverse = APEX_V7_UNIVERSE as string[];
  const saved = [...mutableUniverse];
  try {
    mutableUniverse.splice(0, mutableUniverse.length, ...activeSymbols);
    return await fn();
  } finally {
    mutableUniverse.splice(0, mutableUniverse.length, ...saved);
    release();
  }
}

export interface ParityGateResult {
  tradeDiffs: number;
  equityDriftUsd: number;
  ok: boolean;
  gate: 'PASS' | 'FAIL';
  reason: string | null;
}

/**
 * Compares two `runFullStackReplay` outputs for exact bit-parity.
 * Fail-closed: NEVER returns `PASS` when either run has `closedPositions.length === 0`
 * (prevents trivial `0 == 0` false-positive parity locks).
 */
export function evaluateParityGate(
  a: Pick<FullStackReplayResult, 'closedPositions' | 'finalEquityUsd' | 'violations'>,
  b: Pick<FullStackReplayResult, 'closedPositions' | 'finalEquityUsd' | 'violations'>,
  pitScheduleHash?: string | null
): ParityGateResult {
  let tradeDiffs = Math.abs(a.closedPositions.length - b.closedPositions.length);
  const len = Math.min(a.closedPositions.length, b.closedPositions.length);
  for (let i = 0; i < len; i++) {
    const pa = a.closedPositions[i];
    const pb = b.closedPositions[i];
    if (
      pa.symbol !== pb.symbol ||
      pa.side !== pb.side ||
      pa.openedAtMs !== pb.openedAtMs ||
      pa.closedAtMs !== pb.closedAtMs ||
      Math.abs((pa.realisedPnlUsd ?? 0) - (pb.realisedPnlUsd ?? 0)) > 1e-6 ||
      Math.abs((pa.trueR ?? 0) - (pb.trueR ?? 0)) > 1e-6
    ) {
      tradeDiffs += 1;
    }
  }
  const equityDriftUsd = Number(Math.abs(a.finalEquityUsd - b.finalEquityUsd).toFixed(6));
  const hasTrades = a.closedPositions.length > 0 && b.closedPositions.length > 0;
  const hasSchedule = Boolean(pitScheduleHash);
  const hasViolations = a.violations.length > 0 || b.violations.length > 0;

  let reason: string | null = null;
  if (!hasTrades) reason = 'ZERO_TRADES';
  else if (tradeDiffs !== 0) reason = `TRADE_DIFFS:${tradeDiffs}`;
  else if (equityDriftUsd !== 0) reason = `EQUITY_DRIFT:${equityDriftUsd}`;
  else if (hasViolations) reason = `ORACLE_VIOLATIONS:${a.violations.length}/${b.violations.length}`;
  else if (!hasSchedule) reason = 'MISSING_PIT_SCHEDULE_HASH';

  const ok = hasTrades && tradeDiffs === 0 && equityDriftUsd === 0 && !hasViolations;
  return {
    tradeDiffs,
    equityDriftUsd,
    ok,
    gate: ok && hasSchedule ? 'PASS' : 'FAIL',
    reason,
  };
}

/**
 * Full-Stack Time-Machine Replay Runner.
 *
 * Drives the ACTUAL production `ExecutionEngineV7` + `ReconcilerWatchdog` + `SqliteStoreV7` +
 * `BybitV5Client` against `BybitV5DigitalTwin` and asserts all 10 `FormalInvariantOracle` laws
 * on every simulated hour.
 */
export async function runFullStackReplay(
  opts: FullStackReplayOptions
): Promise<FullStackReplayResult> {
  const initialEquityUsd = opts.initialEquityUsd ?? 10_000;
  const symbols = opts.symbols.map(normalizeBybitSymbol);
  const presetCal = opts.slippagePreset ? COST_PRESETS[opts.slippagePreset].twinCalibration : undefined;
  const presetFeeResolver = opts.slippagePreset
    ? createTwinFeeRateResolver(opts.slippagePreset)
    : undefined;
  const lastPriceWickBps = opts.lastPriceWickBps ?? presetCal?.lastPriceWickBps ?? 0;
  const exitOnlyWick = opts.exitOnlyWick ?? presetCal?.exitOnlyWick;

  const deliveryMap = new Map<string, number>();
  if (opts.deliveryTimeBySymbol) {
    for (const [k, v] of opts.deliveryTimeBySymbol.entries()) {
      if (Number.isFinite(v) && v > 0) deliveryMap.set(normalizeBybitSymbol(k), v);
    }
  }
  const alignedStart = Math.ceil(opts.startMs / ONE_HOUR_MS) * ONE_HOUR_MS;
  const alignedEnd = Math.floor(opts.endMs / ONE_HOUR_MS) * ONE_HOUR_MS;

  // Causal instrument specs: a contract whose snapshot status is 'Closed' today but whose
  // `deliveryTimeMs` lies strictly in the future relative to `alignedStart` WAS actively
  // `'Trading'` until `deliveryTimeMs`. Passing future `'Closed'` status into `ExecutionEngineV7`
  // retroactively triggers `NEW-01_CONTRACT_NOT_TRADING` years before delisting (survivorship bias).
  const causalInstruments = opts.instruments ? new Map<string, BybitInstrumentSpec>() : undefined;
  if (opts.instruments && causalInstruments) {
    for (const [rawSym, spec] of opts.instruments.entries()) {
      const sym = normalizeBybitSymbol(rawSym);
      const deliveryMs = deliveryMap.get(sym);
      const causallyTrading =
        spec.contractStatus === 'Closed' &&
        deliveryMs !== undefined &&
        deliveryMs > alignedStart;
      causalInstruments.set(sym, causallyTrading ? { ...spec, contractStatus: 'Trading' } : { ...spec });
    }
  }

  const twin = new BybitV5DigitalTwin({
    ...(presetCal
      ? {
          makerFeeRate: presetCal.makerFeeRate,
          takerFeeRate: presetCal.takerFeeRate,
          marketSlippageBps: presetCal.marketSlippageBps,
          exitStopSlippageBps: presetCal.exitStopSlippageBps,
          postOnlyQueueCrossBps: presetCal.postOnlyQueueCrossBps,
          spreadBps: presetCal.spreadBps,
          ...(presetFeeResolver ? { feeRateResolver: presetFeeResolver } : {}),
        }
      : {}),
    ...(opts.delistingSlippageBps !== undefined
      ? { delistingSlippageBps: opts.delistingSlippageBps }
      : {}),
    ...(opts.delistingFeeRate !== undefined ? { delistingFeeRate: opts.delistingFeeRate } : {}),
    ...opts.twinOptions,
    initialEquityUsd,
    nowMs: opts.startMs,
    instruments: causalInstruments,
  });

  const barIndexMap1h = new Map<string, Map<number, OhlcvBar>>();
  const sorted1hMap = new Map<string, OhlcvBar[]>();
  const sorted4hMap = new Map<string, OhlcvBar[]>();

  for (const sym of symbols) {
    const raw1h = opts.bars1hBySymbol.get(sym) ?? [];
    const copy1h = [...raw1h].sort((a, b) => a.open_time - b.open_time);
    sorted1hMap.set(sym, copy1h);
    twin.setKlines(sym, '60', copy1h);

    const byTs = new Map<number, OhlcvBar>();
    for (const b of copy1h) byTs.set(b.open_time, b);
    barIndexMap1h.set(sym, byTs);

    const raw4h = opts.bars4hBySymbol?.get(sym);
    const copy4h = raw4h
      ? [...raw4h].sort((a, b) => a.open_time - b.open_time)
      : buildCausal4hBarsFrom1h(copy1h);
    sorted4hMap.set(sym, copy4h);
    twin.setKlines(sym, '240', copy4h);
  }

  const store = new SqliteStoreV7(':memory:');
  store.setKv('shadow_equity_usd', initialEquityUsd);

  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: 'AUTO_LIVE',
    allowDevLiveTrading: true,
    liveExecutionPermitted: true,
    bybitEnvironment: 'DEMO',
    shadowEquityUsd: initialEquityUsd,
    ...opts.configOverrides,
  };

  if ((config.e1MaxPitRank ?? 0) > 0 && !opts.pitRankResolver) {
    throw new Error(
      `e1MaxPitRank=${config.e1MaxPitRank} requires a causal pitRankResolver in runFullStackReplay (fail-closed).`
    );
  }

  const client = new BybitV5Client({
    apiKey: twin.apiKey,
    apiSecret: twin.apiSecret,
    environment: config.bybitEnvironment,
    transport: twin.createTransport(),
    nowFn: () => twin.nowMs,
    retryDelayMs: 0,
  });

  const alertTimestampsByKey = new Map<string, number[]>();
  const engine = new ExecutionEngineV7({
    store,
    client,
    getConfig: () => config,
    onAlert: (a) => {
      const arr = alertTimestampsByKey.get(a.title) ?? [];
      arr.push(twin.nowMs);
      alertTimestampsByKey.set(a.title, arr);
    },
  });
  const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => config });
  const oracle = new FormalInvariantOracle();

  let peakEq = initialEquityUsd;
  let maxDrawdownPct = 0;

  const trackDrawdown = (eq: number) => {
    if (eq > peakEq) peakEq = eq;
    if (peakEq > 0) {
      const dd = ((peakEq - eq) / peakEq) * 100;
      if (dd > maxDrawdownPct) maxDrawdownPct = dd;
    }
  };
  let killSwitchEvent: ReplayKillSwitchEvent | null = null;
  const captureKillSwitchIfTriggered = (tsMs: number, equityUsd: number): void => {
    if (killSwitchEvent !== null) return;
    const envScope = config.executionMode === 'AUTO_LIVE' ? config.bybitEnvironment : undefined;
    const ks = store.getKillSwitchState(config.executionMode, envScope);
    if (!ks.halted) return;
    const closedCount = store.getClosedPositions(50_000, config.executionMode, envScope).length;
    const recordedPeak =
      store.getPeakEquityUsd(config.executionMode, envScope) ?? Math.max(peakEq, equityUsd);
    const ddPct =
      recordedPeak > 0 && equityUsd < recordedPeak
        ? ((recordedPeak - equityUsd) / recordedPeak) * 100
        : 0;
    const triggerTs = ks.updatedAtMs && ks.updatedAtMs > 0 ? ks.updatedAtMs : tsMs;
    killSwitchEvent = {
      triggered: true,
      tsMs: triggerTs,
      iso: new Date(triggerTs).toISOString(),
      closedTradesAtTrigger: closedCount,
      equityUsd: Number(equityUsd.toFixed(4)),
      peakEquityUsd: Number(recordedPeak.toFixed(4)),
      drawdownPct: Number(ddPct.toFixed(4)),
      reason: ks.reason ?? null,
    };
  };

  // Helper to build causal visible 1h bars slice (including forming bar at currentOpenMs if available)
  const buildVisibleBarsMap = (
    activeSyms: Iterable<string>,
    nowMs: number,
    formingStage: 'OPEN' | 'FULL_BAR'
  ): Map<string, readonly OhlcvBar[]> => {
    const out = new Map<string, readonly OhlcvBar[]>();
    const curHourOpen = Math.floor(nowMs / ONE_HOUR_MS) * ONE_HOUR_MS;
    const envScopeSlice = config.executionMode === 'AUTO_LIVE' ? config.bybitEnvironment : undefined;
    let oldestOpenAgeHours = 0;
    for (const p of store.getOpenPositions(config.executionMode, envScopeSlice)) {
      const ageH = Math.ceil(Math.max(0, nowMs - p.openedAtMs) / ONE_HOUR_MS);
      if (ageH > oldestOpenAgeHours) oldestOpenAgeHours = ageH;
    }
    const maxHoldHours = Math.max(
      config.timeStopHours ?? 140,
      config.s4bTimeStopHours ?? 120,
      oldestOpenAgeHours
    );
    const windowBars = Math.max(240, maxHoldHours + 24);
    for (const sym of activeSyms) {
      const all = sorted1hMap.get(sym);
      if (!all || all.length === 0) continue;
      const idx = binarySearchBarAtOrBefore(all, curHourOpen);
      if (idx < 0) continue;
      const startIdx = Math.max(0, idx - windowBars);
      const slice = all.slice(startIdx, idx + 1);
      if (formingStage === 'OPEN' && slice.length > 0) {
        const last = slice[slice.length - 1];
        if (last.open_time === curHourOpen) {
          slice[slice.length - 1] = {
            open_time: last.open_time,
            open: last.open,
            high: last.open,
            low: last.open,
            close: last.open,
            volume: 0,
          };
        }
      }
      out.set(sym, slice);
    }
    return out;
  };

  // Track latest causal funding rate & interval per symbol (default +1.0 bp = 0.0001, 480m) across the replay timeline
  const lastFundingBySymbol = new Map<string, number>();
  const lastIntervalMinBySymbol = new Map<string, number>();
  const delistedSet = new Set<string>();

  for (const sym of symbols) {
    let seedRate = 0.0001;
    let seedIntervalMin = causalInstruments?.get(sym)?.fundingIntervalMin ?? 480;
    const derivedIntervalPoints: TwinFundingIntervalPoint[] = [];

    const symFunding = opts.fundingBySymbol?.get(sym);
    if (symFunding) {
      const sortedEntries = Array.from(symFunding.entries())
        .filter(([ts, rate]) => Number.isFinite(ts) && Number.isFinite(rate))
        .sort((a, b) => a[0] - b[0]);
      for (let i = 0; i < sortedEntries.length; i++) {
        const [ts, rate] = sortedEntries[i];
        if (i > 0) {
          const dtMin = deriveCausalFundingIntervalMin(ts - sortedEntries[i - 1][0]);
          if (dtMin !== null) {
            derivedIntervalPoints.push({ tsMs: ts, intervalMin: dtMin });
            if (ts <= alignedStart) seedIntervalMin = dtMin;
          }
        }
        if (ts <= alignedStart) {
          seedRate = rate;
        }
      }
    }

    const explicitIntervals = opts.fundingIntervalBySymbol?.get(sym);
    if (explicitIntervals && explicitIntervals.size > 0) {
      const explicitPts = Array.from(explicitIntervals.entries())
        .filter(([ts, mins]) => Number.isFinite(ts) && Number.isFinite(mins) && mins > 0)
        .sort((a, b) => a[0] - b[0])
        .map(([ts, mins]) => ({ tsMs: ts, intervalMin: mins }));
      twin.setFundingIntervalHistory(sym, explicitPts);
      for (const pt of explicitPts) {
        if (pt.tsMs <= alignedStart) seedIntervalMin = pt.intervalMin;
      }
    } else if (derivedIntervalPoints.length > 0) {
      twin.setFundingIntervalHistory(sym, derivedIntervalPoints);
    }

    lastFundingBySymbol.set(sym, seedRate);
    lastIntervalMinBySymbol.set(sym, seedIntervalMin);
    twin.setFundingRate(sym, seedRate, seedIntervalMin);
  }

  const envScopeStatic = config.executionMode === 'AUTO_LIVE' ? config.bybitEnvironment : undefined;

  try {
    for (let hourOpenMs = alignedStart; hourOpenMs <= alignedEnd; hourOpenMs += ONE_HOUR_MS) {
      twin.nowMs = hourOpenMs;
      const prevBarOpenMs = hourOpenMs - ONE_HOUR_MS;

      // 1a. Native deliveryTime delisting settlement (check only symbols with scheduled deliveryTimeMs)
      if (deliveryMap.size > 0) {
        for (const [sym, deliveryMs] of deliveryMap.entries()) {
          if (delistedSet.has(sym) || hourOpenMs < deliveryMs) continue;
          const prevBar = barIndexMap1h.get(sym)?.get(prevBarOpenMs);
          const curBar = barIndexMap1h.get(sym)?.get(hourOpenMs);
          const refPrice = prevBar?.close ?? curBar?.open;
          if (refPrice !== undefined && refPrice > 0) {
            twin.setPriceQuote(sym, refPrice, refPrice);
          }
          delistedSet.add(sym);
          const curSpec = causalInstruments?.get(sym);
          if (curSpec && causalInstruments) {
            causalInstruments.set(sym, { ...curSpec, contractStatus: 'Closed' });
          }
          if (config.executionMode === 'AUTO_LIVE') {
            twin.delistSymbol(sym, {
              tsMs: hourOpenMs,
              settlementPrice: refPrice,
              slippageBps: opts.delistingSlippageBps,
              feeRate: opts.delistingFeeRate,
            });
          }
          for (const ord of store.getPendingOrders(config.executionMode, envScopeStatic)) {
            if (normalizeBybitSymbol(ord.symbol) === sym) {
              store.updateOrderStatus({
                orderLinkId: ord.orderLinkId,
                status: 'CANCELLED',
                updatedAtMs: hourOpenMs,
                cancelReason: 'CONTRACT_DELISTED',
              });
            }
          }
        }
      }

      // Check whether this hour needs quotes/funding synced into Digital Twin
      const openPosStart = store.getOpenPositions(config.executionMode, envScopeStatic);
      const pendingStart = store.getPendingOrders(config.executionMode, envScopeStatic);
      const hasActiveState =
        openPosStart.length > 0 || pendingStart.length > 0 || twin.positions.size > 0;
      const isS4bRebalanceHourEarly =
        config.s4bEnabled &&
        new Date(hourOpenMs).getUTCHours() === config.s4bRebalanceUtcHour;
      const needsTwinSync =
        hasActiveState ||
        !opts.activeSignalHours ||
        opts.activeSignalHours.has(hourOpenMs) ||
        isS4bRebalanceHourEarly;

      // 1b. Set exact hour-boundary quotes when active or scanning
      if (needsTwinSync) {
        for (const sym of symbols) {
          if (delistedSet.has(sym)) continue;
          const prevBar = barIndexMap1h.get(sym)?.get(prevBarOpenMs);
          const curBar = barIndexMap1h.get(sym)?.get(hourOpenMs);
          const refPrice = prevBar?.close ?? curBar?.open;
          if (refPrice !== undefined && refPrice > 0) {
            twin.setPriceQuote(sym, refPrice, refPrice);
          }
        }
      }

      // 2. Causally track historical funding rates & intervals, apply settlements on open positions,
      //    and sync ticker fundingRate/fundingIntervalHour into Digital Twin whenever active or scanning
      for (const sym of symbols) {
        if (delistedSet.has(sym)) continue;
        const explicitIv = opts.fundingIntervalBySymbol?.get(sym)?.get(hourOpenMs);
        if (explicitIv !== undefined && Number.isFinite(explicitIv) && explicitIv > 0) {
          lastIntervalMinBySymbol.set(sym, explicitIv);
        }
        const hourRate = opts.fundingBySymbol?.get(sym)?.get(hourOpenMs);
        if (hourRate !== undefined && Number.isFinite(hourRate)) {
          lastFundingBySymbol.set(sym, hourRate);
        }
        if (needsTwinSync) {
          const causalIv =
            explicitIv ??
            twin.resolveFundingIntervalMin(sym, hourOpenMs) ??
            lastIntervalMinBySymbol.get(sym) ??
            480;
          lastIntervalMinBySymbol.set(sym, causalIv);
          const effectiveRate =
            hourRate !== undefined && Number.isFinite(hourRate)
              ? hourRate
              : (lastFundingBySymbol.get(sym) ?? 0.0001);
          twin.setFundingRate(sym, effectiveRate, causalIv);
          if (
            hourRate !== undefined &&
            Number.isFinite(hourRate) &&
            config.executionMode === 'AUTO_LIVE' &&
            twin.positions.has(sym) &&
            hourRate !== 0
          ) {
            twin.applyFundingRate(sym, hourRate, hourOpenMs);
          }
        }
      }

      // 3. At XX:00:03 UTC: Reconcile closed-1h-bar BAR_1H_MARK Chandelier ratchets & Time-Stops BEFORE new scan!
      twin.nowMs = hourOpenMs + 3_000;
      const activeForMorningRec = new Set<string>([
        ...openPosStart.map((p) => p.symbol),
        ...pendingStart.map((o) => o.symbol),
        ...twin.positions.keys(),
      ]);
      if (activeForMorningRec.size > 0) {
        const visMorning = buildVisibleBarsMap(activeForMorningRec, twin.nowMs, 'OPEN');
        await watchdog.reconcileOnce({
          nowMs: twin.nowMs,
          bars1hBySymbol: visMorning,
          instrumentOverrides: causalInstruments,
        });
      }

      // 4. At XX:00:05 UTC: Run the actual production Hourly Scan Cycle!
      //    Apply causal PIT universe rotation (monthly Top-40/50 + >=180d first-candle maturity)
      //    strictly to new scans/entries; already open positions continue to be reconciled & exited.
      const nonDelistedSet = new Set<string>(
        delistedSet.size > 0 ? symbols.filter((s) => !delistedSet.has(s)) : symbols
      );
      let activeSymbols: string[];
      if (opts.pitUniverseResolver) {
        const resolved = opts.pitUniverseResolver(hourOpenMs);
        activeSymbols = Array.from(new Set(resolved.map(normalizeBybitSymbol))).filter((s) =>
          nonDelistedSet.has(s)
        );
      } else if (opts.activeSymbolsByMonth) {
        const monthKey = formatUtcMonthKey(hourOpenMs);
        const monthly = opts.activeSymbolsByMonth.get(monthKey) ?? [];
        activeSymbols = Array.from(new Set(monthly.map(normalizeBybitSymbol))).filter((s) =>
          nonDelistedSet.has(s)
        );
      } else {
        activeSymbols = Array.from(nonDelistedSet);
      }
      const isS4bRebalanceHour =
        config.s4bEnabled &&
        new Date(hourOpenMs).getUTCHours() === config.s4bRebalanceUtcHour;
      const shouldRunScan =
        activeSymbols.length > 0 &&
        (!opts.activeSignalHours ||
          opts.activeSignalHours.has(hourOpenMs) ||
          isS4bRebalanceHour);
      if (shouldRunScan) {
        twin.nowMs = hourOpenMs + 5_000;
        let direct1h: Map<string, readonly OhlcvBar[]> | undefined;
        let direct4h: Map<string, readonly OhlcvBar[]> | undefined;
        if (opts.passBarsDirectlyToScan) {
          direct1h = new Map();
          direct4h = new Map();
          for (const sym of activeSymbols) {
            const a1 = sorted1hMap.get(sym);
            if (a1 && a1.length > 0) {
              const idx1 = binarySearchBarAtOrBefore(a1, prevBarOpenMs);
              if (idx1 >= 0) direct1h.set(sym, a1.slice(Math.max(0, idx1 - 2_050), idx1 + 1));
            }
            const a4 = sorted4hMap.get(sym);
            if (a4 && a4.length > 0) {
              const idx4 = binarySearchBarAtOrBefore(a4, hourOpenMs - FOUR_HOUR_MS);
              if (idx4 >= 0) direct4h.set(sym, a4.slice(Math.max(0, idx4 - 300), idx4 + 1));
            }
          }
        }

        const pitRankBySymbol =
          (config.e1MaxPitRank ?? 0) > 0 && opts.pitRankResolver
            ? (opts.pitRankResolver(hourOpenMs) ?? null)
            : undefined;
        const runScan = () =>
          engine.runHourlyScanCycle({
            nowMs: twin.nowMs,
            symbols: activeSymbols,
            bars1hBySymbol: direct1h,
            bars4hBySymbol: direct4h,
            macroEvents: opts.macroEvents,
            instrumentOverrides: causalInstruments,
            pitRankBySymbol,
            klineRollRetryDelayMs: 0,
            postOnlyVerifyDelayMs: 0,
          });
        const usePitScope = Boolean(opts.pitUniverseResolver || opts.activeSymbolsByMonth);
        const scanRes = usePitScope
          ? await withPitUniverseScope(activeSymbols, runScan)
          : await runScan();

        // 5. If IOC_LIMIT filled immediately at XX:00:05, run immediate post-scan reconcile at XX:00:15
        if (config.executionMode === 'AUTO_LIVE' && scanRes.ordersPlaced.length > 0) {
          twin.nowMs = hourOpenMs + 15_000;
          const activePostScan = new Set<string>([
            ...scanRes.ordersPlaced.map((o) => o.symbol),
            ...twin.positions.keys(),
          ]);
          await watchdog.reconcileOnce({
            nowMs: twin.nowMs,
            bars1hBySymbol: buildVisibleBarsMap(activePostScan, twin.nowMs, 'OPEN'),
            instrumentOverrides: causalInstruments,
          });
          oracle.assertPostReconcileInvariants({
            twin,
            store,
            watchdog,
            config,
            initialEquityUsd,
            alertTimestampsByKey,
            incrementalClosedCheck: true,
          });
        }
      }

      // 5b. At XX:00:30 UTC: Expire any multi-hour TTL pending orders (e.g. S4B 120m placed 2h prior at 00:00:05)
      //     BEFORE stepping the new hour's intrabar range so they cannot leak into a 3rd hour!
      const envScopeLoop = config.executionMode === 'AUTO_LIVE' ? config.bybitEnvironment : undefined;
      const pendingBefore30 = store.getPendingOrders(config.executionMode, envScopeLoop);
      const expiringAtBoundary = pendingBefore30.filter((o) => {
        const orderTtlMs =
          o.limitTtlMs ?? (o.sleeve === 'S4B_XSEC' ? config.s4bLimitTtlMs : config.limitTtlMs);
        return hourOpenMs + 30_000 - o.createdAtMs >= orderTtlMs;
      });
      if (expiringAtBoundary.length > 0) {
        twin.nowMs = hourOpenMs + 30_000;
        const expiringSyms = new Set<string>(expiringAtBoundary.map((o) => o.symbol));
        await watchdog.reconcileOnce({
          nowMs: twin.nowMs,
          bars1hBySymbol: buildVisibleBarsMap(expiringSyms, twin.nowMs, 'OPEN'),
          instrumentOverrides: causalInstruments,
        });
        if (config.executionMode === 'AUTO_LIVE') {
          oracle.assertPostReconcileInvariants({
            twin,
            store,
            watchdog,
            config,
            initialEquityUsd,
            alertTimestampsByKey,
            incrementalClosedCheck: true,
          });
        }
      }

      // 6. Step intrabar OHLC progression across active symbols (`XX:00:30 .. XX:35:00`)
      const openDbPreStep = store.getOpenPositions(config.executionMode, envScopeLoop);
      const pendingPreStep =
        expiringAtBoundary.length > 0
          ? store.getPendingOrders(config.executionMode, envScopeLoop)
          : pendingBefore30;
      const activeIntrabar = new Set<string>([
        ...openDbPreStep.map((p) => p.symbol),
        ...pendingPreStep.map((o) => o.symbol),
        ...twin.positions.keys(),
      ]);
      for (const ord of twin.getActiveOrders()) {
        if (ord.stopOrderType === '' && (ord.orderStatus === 'New' || ord.orderStatus === 'PartiallyFilled')) {
          activeIntrabar.add(ord.symbol);
        }
      }

      if (activeIntrabar.size > 0) {
        if (config.executionMode === 'AUTO_LIVE') {
          for (const sym of activeIntrabar) {
            if (delistedSet.has(sym)) continue;
            const curBar = barIndexMap1h.get(sym)?.get(hourOpenMs);
            if (curBar) {
              // Note: in 1h replay, stepSymbolBar advances the full 1h OHLC across [XX:00..XX:35]
              // before XX:46 TTL cancellation. Exact 45m intrabar gating requires sub-hourly (15m/5m) bars.
              twin.stepSymbolBar(sym, curBar, {
                lastPriceWickBps,
                endTimeMs: hourOpenMs + 35 * 60_000,
                ...(exitOnlyWick !== undefined ? { exitOnlyWick } : {}),
                ...(opts.intrabarMode !== undefined ? { intrabarMode: opts.intrabarMode } : {}),
              });
            }
          }
        }
        twin.nowMs = hourOpenMs + 35 * 60_000;
        const visFullBar = buildVisibleBarsMap(activeIntrabar, twin.nowMs, 'FULL_BAR');
        await watchdog.reconcileOnce({
          nowMs: twin.nowMs,
          bars1hBySymbol: visFullBar,
          instrumentOverrides: causalInstruments,
        });
        if (config.executionMode === 'AUTO_LIVE') {
          oracle.assertPostReconcileInvariants({
            twin,
            store,
            watchdog,
            config,
            initialEquityUsd,
            alertTimestampsByKey,
            incrementalClosedCheck: true,
          });
        }

        // 7. At XX:46:00 UTC (> 45m TTL): Cancel stale resting POST_ONLY orders & settle delayed closed-pnl.
        //    Fast-skip ONLY when provably a no-op (zero pending orders, zero active exchange entry orders,
        //    zero unsettled closed-pnl, DB/exchange position counts equal, zero forced exits, zero imminent time-stop).
        const ts46Ms = hourOpenMs + 46 * 60_000;
        const pendingAfter35 = store.getPendingOrders(config.executionMode, envScopeLoop);
        const openAfter35 = store.getOpenPositions(config.executionMode, envScopeLoop);
        let hasActiveExEntry = false;
        if (config.executionMode === 'AUTO_LIVE') {
          for (const ord of twin.getActiveOrders()) {
            if (
              ord.stopOrderType === '' &&
              !ord.reduceOnly &&
              (ord.orderStatus === 'New' || ord.orderStatus === 'PartiallyFilled')
            ) {
              hasActiveExEntry = true;
              break;
            }
          }
        }
        const hasImminentTimeStop = openAfter35.some((p) => {
          const tsHours =
            p.timeStopHours ??
            (p.sleeve === 'S4B_XSEC' ? config.s4bTimeStopHours : config.timeStopHours);
          if (!tsHours || tsHours <= 0) return false;
          const anchor = p.timeStopAnchorMs && p.timeStopAnchorMs > 0 ? p.timeStopAnchorMs : p.openedAtMs;
          return anchor + tsHours * ONE_HOUR_MS <= ts46Ms;
        });
        const needs46Reconcile =
          pendingAfter35.length > 0 ||
          hasActiveExEntry ||
          hasImminentTimeStop ||
          openAfter35.some((p) => watchdog.hasActiveForcedExit(p.id)) ||
          (config.executionMode === 'AUTO_LIVE' &&
            (openAfter35.length !== twin.positions.size || twin.hasUnsettledClosedPnl(ts46Ms)));

        twin.nowMs = ts46Ms;
        if (needs46Reconcile) {
          await watchdog.reconcileOnce({
            nowMs: twin.nowMs,
            bars1hBySymbol: visFullBar,
            instrumentOverrides: causalInstruments,
          });
          if (config.executionMode === 'AUTO_LIVE') {
            oracle.assertPostReconcileInvariants({
              twin,
              store,
              watchdog,
              config,
              initialEquityUsd,
              alertTimestampsByKey,
              incrementalClosedCheck: true,
            });
          }
        }
      }

      const curEq =
        config.executionMode === 'AUTO_LIVE'
          ? twin.computeAccountMetrics().totalEquityUsd
          : (store.getKv<number>('shadow_equity_usd') ?? initialEquityUsd);
      trackDrawdown(curEq);
      captureKillSwitchIfTriggered(twin.nowMs, curEq);
    }

    // Optional clean close at end of replay so exact PnL conservation (`INV_08`) and SHADOW parity compare flat accounts
    if (opts.closeRemainingAtEnd !== false) {
      if (config.executionMode === 'AUTO_LIVE') {
        const envScope = config.bybitEnvironment;
        for (const ord of store.getPendingOrders('AUTO_LIVE', envScope)) {
          await client.cancelOrder({ symbol: ord.symbol, orderLinkId: ord.orderLinkId }).catch(() => null);
          store.updateOrderStatus({
            orderLinkId: ord.orderLinkId,
            status: 'CANCELLED',
            updatedAtMs: twin.nowMs,
            cancelReason: 'END_OF_REPLAY_CLEANUP',
          });
        }
        for (const [sym, exPos] of Array.from(twin.positions.entries())) {
          if (exPos.size > 0) {
            await client.placeMarketReduceOnlyOrder({
              symbol: sym,
              side: exPos.side === 'Buy' ? 'Sell' : 'Buy',
              qty: String(exPos.size),
              orderLinkId: `v7-eof-${sym}-${twin.nowMs}`.slice(0, 36),
            });
          }
        }
        twin.nowMs += Math.max(5_000, twin.closedPnlSettlementDelayMs + 2_000);
        await watchdog.reconcileOnce({
          nowMs: twin.nowMs,
          instrumentOverrides: causalInstruments,
        });
        oracle.assertPostReconcileInvariants({
          twin,
          store,
          watchdog,
          config,
          initialEquityUsd,
          alertTimestampsByKey,
          checkExactPnlConservation: true,
        });
      } else {
        for (const ord of store.getPendingOrders('SHADOW')) {
          store.updateOrderStatus({
            orderLinkId: ord.orderLinkId,
            status: 'CANCELLED',
            updatedAtMs: twin.nowMs,
            cancelReason: 'END_OF_REPLAY_CLEANUP',
          });
        }
        for (const pos of store.getOpenPositions('SHADOW')) {
          const posOrderType = resolveSleeveEntryOrderType(pos.sleeve, config);
          const entryFeeRate = posOrderType === 'IOC_LIMIT' ? 0.00055 : 0.0002;
          const lastBar = sorted1hMap.get(pos.symbol)?.filter((b) => b.open_time <= alignedEnd).pop();
          const exitPrice = lastBar ? lastBar.close : pos.entryPrice;
          const grossPnl =
            pos.side === 'LONG'
              ? (exitPrice - pos.entryPrice) * pos.qty
              : (pos.entryPrice - exitPrice) * pos.qty;
          const feesUsd = Number(
            (pos.entryPrice * pos.qty * entryFeeRate + exitPrice * pos.qty * 0.00055).toFixed(4)
          );
          const realisedPnlUsd = Number((grossPnl - feesUsd).toFixed(4));
          const trueR = Number((realisedPnlUsd / pos.riskUsd).toFixed(4));
          store.closePosition({
            id: pos.id,
            closedAtMs: twin.nowMs,
            exitPrice,
            realisedPnlUsd,
            feesUsd,
            fundingUsd: 0,
            trueR,
            closeReason: 'END_OF_REPLAY_CLEANUP',
          });
          const curShadow = store.getKv<number>('shadow_equity_usd') ?? initialEquityUsd;
          store.setKv('shadow_equity_usd', Number((curShadow + realisedPnlUsd).toFixed(4)));
        }
      }
    }

    const envScope = config.executionMode === 'AUTO_LIVE' ? config.bybitEnvironment : undefined;
    const closedPositions = store
      .getClosedPositions(50_000, config.executionMode, envScope)
      .reverse();
    const totalTrades = closedPositions.length;
    const wins = closedPositions.filter((p) => (p.trueR ?? 0) > 0).length;
    const winRatePct = totalTrades > 0 ? (wins / totalTrades) * 100 : 0;
    const totalTrueR = closedPositions.reduce((s, p) => s + (p.trueR ?? 0), 0);
    const avgTrueR = totalTrades > 0 ? totalTrueR / totalTrades : 0;
    const posR = closedPositions
      .filter((p) => (p.trueR ?? 0) > 0)
      .reduce((s, p) => s + (p.trueR ?? 0), 0);
    const negR = Math.abs(
      closedPositions
        .filter((p) => (p.trueR ?? 0) < 0)
        .reduce((s, p) => s + (p.trueR ?? 0), 0)
    );
    const profitFactorR = negR > 0 ? posR / negR : posR > 0 ? Infinity : 0;

    const dbSumPnl = closedPositions.reduce((s, p) => s + (p.realisedPnlUsd ?? 0), 0);
    const finalEquityUsd =
      config.executionMode === 'AUTO_LIVE'
        ? twin.computeAccountMetrics().totalEquityUsd
        : (store.getKv<number>('shadow_equity_usd') ?? initialEquityUsd);
    trackDrawdown(finalEquityUsd);
    captureKillSwitchIfTriggered(twin.nowMs, finalEquityUsd);

    const walletDbDriftUsd =
      config.executionMode === 'AUTO_LIVE' && twin.positions.size === 0
        ? Math.abs(twin.walletBalanceUsd - (initialEquityUsd + dbSumPnl))
        : 0;

    const orderStats = store.getOrderOutcomesStats(config.executionMode, envScope);
    const fillDenom = orderStats.filled + orderStats.expired;
    const fillRatePct =
      fillDenom > 0 ? Number(((orderStats.filled / fillDenom) * 100).toFixed(1)) : null;
    const sleeveStats = store.getSleevePerfStats(config.executionMode, envScope);
    const activePreset: CostPresetId = opts.slippagePreset ?? 'PHASE1A_0BP_PARITY';
    const nativeFeesBooked = Boolean(COST_PRESETS[activePreset].twinCalibration.useNativeTierFeeResolver);

    // Match each closed SQLite position 1:1 against Twin closedPnlHistory to extract exact unslipped exit reference
    const unslippedExitPriceByPosId: Record<string, number> = {};
    if (config.executionMode === 'AUTO_LIVE' && twin.closedPnlHistory.length > 0) {
      const usedIdx = new Set<number>();
      for (const pos of closedPositions) {
        if (pos.exitPrice === null || pos.exitPrice <= 0) continue;
        const posSym = normalizeBybitSymbol(pos.symbol);
        const closedAt = pos.closedAtMs ?? Number.POSITIVE_INFINITY;
        let bestIdx = -1;
        let bestScore = Number.POSITIVE_INFINITY;
        for (let i = 0; i < twin.closedPnlHistory.length; i++) {
          if (usedIdx.has(i)) continue;
          const rec = twin.closedPnlHistory[i];
          if (rec.symbol !== posSym) continue;
          if (rec.updatedTime < pos.openedAtMs - 1_000 || rec.updatedTime > closedAt + 60_000) continue;
          const pxErr = Math.abs(rec.avgExitPrice - pos.exitPrice) / pos.exitPrice;
          if (pxErr > 0.01) continue;
          const dtErr = Math.abs(rec.updatedTime - closedAt) / 1_000;
          const score = pxErr * 10_000 + dtErr;
          if (score < bestScore) {
            bestScore = score;
            bestIdx = i;
          }
        }
        if (bestIdx >= 0) {
          usedIdx.add(bestIdx);
          const unslipped = twin.closedPnlHistory[bestIdx].unslippedExitPrice;
          if (typeof unslipped === 'number' && Number.isFinite(unslipped) && unslipped > 0) {
            unslippedExitPriceByPosId[pos.id] = unslipped;
          }
        }
      }
    }

    const decomp = decomposeReplayPositions(closedPositions, activePreset, {
      unslippedExitPriceByPosId,
      nativeFeesBooked,
    });

    return {
      mode: config.executionMode,
      entryOrderType: config.entryOrderType,
      chandelierMode: config.chandelierMode,
      slippagePreset: activePreset,
      initialEquityUsd,
      finalEquityUsd,
      netPnlUsd: finalEquityUsd - initialEquityUsd,
      returnPct: ((finalEquityUsd - initialEquityUsd) / initialEquityUsd) * 100,
      maxDrawdownPct,
      totalTrades,
      winRatePct,
      totalTrueR,
      avgTrueR,
      profitFactorR,
      filledOrdersCount: orderStats.filled,
      expiredOrdersCount: orderStats.expired,
      fillRatePct,
      walletDbDriftUsd,
      violations: [...oracle.violations],
      closedPositions,
      delistingEvents: [...twin.delistingEvents],
      unslippedExitPriceByPosId,
      fourWayTrades: decomp.trades,
      fourWayR: decomp.summary,
      sleeveStats,
      killSwitchEvent,
    };
  } finally {
    store.close();
  }
}
