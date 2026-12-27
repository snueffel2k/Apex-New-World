import type {
  AltcoinGate1Metrics,
  AttributionGateKey,
  BybitEnvironment,
  DriftAttributionReport,
  DriftConfidenceBand,
  ExecutionMode,
  ExecutionPhysicsCheck,
  GateScorecardRow,
  HealthSeverity,
  OhlcvBar,
  OrderRecord,
  PhantomTradeRecord,
  PositionRecord,
  PureSignalV7,
  RuntimeConfig,
  SignalDirection,
  SleeveDriftReport,
  SleeveId,
  SleevePerfStats,
} from '../../shared/types.ts';
import { ONE_HOUR_MS } from './pureSensorV7.ts';

const POST_ONLY_QUEUE_CROSS_FRAC = 0.0002; // Exact parity with reconcilerWatchdog.ts SHADOW
const MAKER_FEE_RATE = 0.0002;
const TAKER_FEE_RATE = 0.00055;

export const PHANTOM_PRUNE_AGE_MS = 180 * 24 * ONE_HOUR_MS; // 180 days raw retention (folded into rollups)

export const GATE_LABELS: Readonly<Record<AttributionGateKey, string>> = {
  E1_HTF_TREND: 'E1 · 4h SuperTrend / ADX ≥ 20',
  E1_WT1_SAME_SIDE: 'E1 · Same-Side WT1 ±24',
  E1_LONDON_SWEEP: 'E1 · London Sweep Block (07–13 UTC)',
  E1_BREADTH_20D: 'E1 · 20d Market Breadth (EMA 480)',
  E1_GUARD2_FUNDING: 'E1 · GUARD-2 Crowded Funding',
  S4B_HTF_TREND: 'S4B · 4h SuperTrend-Gate',
  S4B_GUARD2_MAX_SL: 'S4B · GUARD-2 Max-SL ≤ 4.5%',
  PORTFOLIO_SYMBOL_LOCK: 'Portfolio · 1-pro-Symbol',
  PORTFOLIO_SAME_DIR: 'Portfolio · Same-Dir Cap',
  PORTFOLIO_SLOT_CAP: 'Portfolio · Slot-Limit',
  MACRO_STAND_DOWN: 'GATE-01 · US-Makro Stand-Down',
  SAFE04_HALT: 'SAFE-04 · 24h-Cap / Kill-Switch',
  EXEC_POSTONLY_EXPIRED: 'Exec · PostOnly TTL abgelaufen (Missed-Fill)',
  EXEC_POSTONLY_REJECTED: 'Exec · PostOnly abgelehnt (BBO-Runaway)',
  OTHER_GATE: 'Sonstiges Gate',
};

export interface SleeveFullStackReference {
  avgTrueR: number;
  winRatePct: number;
  fillRatePct: number;
  avgFundingR: number;
  /** Exact 10,000-trial bootstrap confidence knots calibrated on the 22.3M full-stack replay. */
  bands: ReadonlyArray<DriftConfidenceBand>;
}

/**
 * Reference expectations calibrated on the verified 48M PIT Truth-Engine `H3_EQUAL_RISK_700`
 * (`C1_VIP0_BASE`, `docs/research/trial_register.json`, N=1,152, 0 violations).
 * Note: `fillRatePct` and N-dependent bootstrap `bands` remain inherited from the
 * 22.3M Full-Stack Replay (`N=600`) until a 48M bootstrap pass is committed.
 */
export const FULLSTACK_48M_H3_REFERENCE: {
  source: string;
  sleeves: Record<SleeveId | 'ALL', SleeveFullStackReference>;
} = {
  source: '48M PIT H3_EQUAL_RISK_700 C1 (N=1,152 · 0 Violations; Bands/Fill-Ref aus 22,3M)',
  sleeves: {
    ALL: {
      avgTrueR: 0.100,
      winRatePct: 38.0,
      fillRatePct: 94.3,
      avgFundingR: -0.0012,
      bands: [
        { sampleN: 15, p05AvgR: -0.457, p10AvgR: -0.357, p50AvgR: 0.062, p90AvgR: 0.605, p05WinPct: 20.0, p90WinPct: 53.3 },
        { sampleN: 25, p05AvgR: -0.344, p10AvgR: -0.261, p50AvgR: 0.076, p90AvgR: 0.482, p05WinPct: 24.0, p90WinPct: 52.0 },
        { sampleN: 40, p05AvgR: -0.259, p10AvgR: -0.189, p50AvgR: 0.085, p90AvgR: 0.403, p05WinPct: 27.5, p90WinPct: 50.0 },
        { sampleN: 60, p05AvgR: -0.197, p10AvgR: -0.132, p50AvgR: 0.093, p90AvgR: 0.346, p05WinPct: 30.0, p90WinPct: 48.3 },
        { sampleN: 100, p05AvgR: -0.131, p10AvgR: -0.082, p50AvgR: 0.092, p90AvgR: 0.287, p05WinPct: 32.0, p90WinPct: 46.0 },
      ],
    },
    E1_PURE: {
      avgTrueR: 0.113,
      winRatePct: 38.0,
      fillRatePct: 99.0,
      avgFundingR: -0.0026,
      bands: [
        { sampleN: 15, p05AvgR: -0.452, p10AvgR: -0.346, p50AvgR: 0.079, p90AvgR: 0.577, p05WinPct: 20.0, p90WinPct: 53.3 },
        { sampleN: 25, p05AvgR: -0.343, p10AvgR: -0.258, p50AvgR: 0.084, p90AvgR: 0.486, p05WinPct: 24.0, p90WinPct: 52.0 },
        { sampleN: 40, p05AvgR: -0.248, p10AvgR: -0.177, p50AvgR: 0.092, p90AvgR: 0.404, p05WinPct: 27.5, p90WinPct: 50.0 },
        { sampleN: 60, p05AvgR: -0.19, p10AvgR: -0.129, p50AvgR: 0.097, p90AvgR: 0.339, p05WinPct: 30.0, p90WinPct: 48.3 },
        { sampleN: 100, p05AvgR: -0.127, p10AvgR: -0.081, p50AvgR: 0.098, p90AvgR: 0.285, p05WinPct: 32.0, p90WinPct: 46.0 },
      ],
    },
    S4B_XSEC: {
      avgTrueR: 0.092,
      winRatePct: 38.0,
      fillRatePct: 90.5,
      avgFundingR: -0.0003,
      bands: [
        { sampleN: 15, p05AvgR: -0.462, p10AvgR: -0.366, p50AvgR: 0.065, p90AvgR: 0.593, p05WinPct: 20.0, p90WinPct: 53.3 },
        { sampleN: 25, p05AvgR: -0.347, p10AvgR: -0.261, p50AvgR: 0.082, p90AvgR: 0.49, p05WinPct: 24.0, p90WinPct: 52.0 },
        { sampleN: 40, p05AvgR: -0.263, p10AvgR: -0.198, p50AvgR: 0.087, p90AvgR: 0.402, p05WinPct: 27.5, p90WinPct: 50.0 },
        { sampleN: 60, p05AvgR: -0.199, p10AvgR: -0.141, p50AvgR: 0.09, p90AvgR: 0.342, p05WinPct: 28.3, p90WinPct: 46.7 },
        { sampleN: 100, p05AvgR: -0.142, p10AvgR: -0.094, p50AvgR: 0.091, p90AvgR: 0.285, p05WinPct: 31.0, p90WinPct: 46.0 },
      ],
    },
  },
};

export function classifyGateReason(sleeve: SleeveId, rawReason: string): AttributionGateKey {
  const r = rawReason.trim();
  const upper = r.toUpperCase();
  if (upper.startsWith('HTF_TREND_')) {
    return sleeve === 'S4B_XSEC' ? 'S4B_HTF_TREND' : 'E1_HTF_TREND';
  }
  if (upper.startsWith('WT1_SAME_SIDE_FAIL')) {
    return 'E1_WT1_SAME_SIDE';
  }
  if (upper === 'LONDON_SWEEP_WINDOW') {
    return 'E1_LONDON_SWEEP';
  }
  if (upper.startsWith('BREADTH_GATE')) {
    return 'E1_BREADTH_20D';
  }
  if (upper.startsWith('GUARD2_ADVERSE_FUNDING_VETO')) {
    return 'E1_GUARD2_FUNDING';
  }
  if (upper.startsWith('GUARD2_S4B_WIDE_SL')) {
    return 'S4B_GUARD2_MAX_SL';
  }
  if (upper.startsWith('MACRO_STAND_DOWN') || upper.includes('GATE-01')) {
    return 'MACRO_STAND_DOWN';
  }
  if (upper.startsWith('SAFE-04') || upper.startsWith('SAFE04') || upper.includes('KILL-SWITCH')) {
    return 'SAFE04_HALT';
  }
  if (upper.startsWith('PORTFOLIO_GUARD')) {
    if (upper.includes('ALREADY HAS')) return 'PORTFOLIO_SYMBOL_LOCK';
    if (upper.includes('SAME-DIRECTION')) return 'PORTFOLIO_SAME_DIR';
    return 'PORTFOLIO_SLOT_CAP';
  }
  if (upper.startsWith('LIMIT_TTL_') || upper.includes('EXEC_POSTONLY_EXPIRED')) {
    return 'EXEC_POSTONLY_EXPIRED';
  }
  if (upper.startsWith('POST_ONLY_REJECTED') || upper.includes('EXEC_POSTONLY_REJECTED')) {
    return 'EXEC_POSTONLY_REJECTED';
  }
  return 'OTHER_GATE';
}

const GATE_PIPELINE_ORDER: readonly AttributionGateKey[] = [
  'E1_HTF_TREND',
  'S4B_HTF_TREND',
  'E1_WT1_SAME_SIDE',
  'E1_LONDON_SWEEP',
  'S4B_GUARD2_MAX_SL',
  'E1_BREADTH_20D',
  'E1_GUARD2_FUNDING',
  'MACRO_STAND_DOWN',
  'SAFE04_HALT',
  'PORTFOLIO_SYMBOL_LOCK',
  'PORTFOLIO_SAME_DIR',
  'PORTFOLIO_SLOT_CAP',
  'EXEC_POSTONLY_EXPIRED',
  'EXEC_POSTONLY_REJECTED',
  'OTHER_GATE',
];

export function selectPrimaryGate(
  sleeve: SleeveId,
  reasons: readonly string[]
): { gateKey: AttributionGateKey; gateDetail: string; singleGate: boolean } {
  if (reasons.length === 0) {
    return { gateKey: 'OTHER_GATE', gateDetail: 'UNKNOWN', singleGate: true };
  }
  const mapped = reasons.map((raw) => ({
    raw,
    key: classifyGateReason(sleeve, raw),
  }));
  mapped.sort(
    (a, b) => GATE_PIPELINE_ORDER.indexOf(a.key) - GATE_PIPELINE_ORDER.indexOf(b.key)
  );
  return {
    gateKey: mapped[0].key,
    gateDetail: mapped.map((m) => m.raw).join(' | ').slice(0, 240),
    singleGate: reasons.length === 1,
  };
}

export function createPhantomFromSignal(params: {
  signal: PureSignalV7;
  reasons: readonly string[];
  mode: ExecutionMode;
  bybitEnv?: BybitEnvironment;
  config: Pick<
    RuntimeConfig,
    | 'trailR'
    | 'activationR'
    | 'limitTtlMs'
    | 'timeStopHours'
    | 's4bTrailR'
    | 's4bActivationR'
    | 's4bLimitTtlMs'
    | 's4bTimeStopHours'
  >;
  nowMs: number;
}): PhantomTradeRecord | null {
  const { signal, reasons, mode, config, nowMs } = params;
  const entryPrice = signal.entryPrice;
  const slPrice = signal.swing16SlPrice;
  if (
    !Number.isFinite(entryPrice) ||
    entryPrice <= 0 ||
    !Number.isFinite(slPrice) ||
    slPrice <= 0 ||
    Math.abs(entryPrice - slPrice) <= 0
  ) {
    return null;
  }

  const sleeve: SleeveId = signal.sleeve === 'S4B_XSEC' ? 'S4B_XSEC' : 'E1_PURE';
  let envScope: BybitEnvironment | 'ALL' = 'ALL';
  if (mode === 'AUTO_LIVE') {
    if (
      params.bybitEnv !== 'DEMO' &&
      params.bybitEnv !== 'TESTNET' &&
      params.bybitEnv !== 'MAINNET'
    ) {
      throw new Error(
        `createPhantomFromSignal rejected (INV_09 fail-closed): AUTO_LIVE requires explicit bybitEnv in DEMO|TESTNET|MAINNET (got "${String(params.bybitEnv)}")`
      );
    }
    envScope = params.bybitEnv;
  }
  const { gateKey, gateDetail, singleGate } = selectPrimaryGate(sleeve, reasons);

  const trailR = signal.trailROverride ?? (sleeve === 'S4B_XSEC' ? config.s4bTrailR : config.trailR);
  const activationR =
    signal.activationROverride ?? (sleeve === 'S4B_XSEC' ? config.s4bActivationR : config.activationR);
  const limitTtlMs =
    signal.limitTtlMsOverride ?? (sleeve === 'S4B_XSEC' ? config.s4bLimitTtlMs : config.limitTtlMs);
  const timeStopHours =
    signal.timeStopHoursOverride ??
    (sleeve === 'S4B_XSEC' ? config.s4bTimeStopHours : config.timeStopHours);

  return {
    id: `ph_${mode}_${envScope}_${signal.id}_${gateKey}`,
    signalId: signal.id,
    sleeve,
    symbol: signal.symbol,
    side: signal.action,
    gateKey,
    gateDetail,
    singleGate,
    entryPrice,
    slPrice,
    trailR,
    activationR,
    limitTtlMs,
    timeStopHours,
    signalTsMs: signal.entryTsMs,
    mode,
    bybitEnv: envScope,
    status: 'PENDING',
    openedAtMs: null,
    closedAtMs: null,
    lastBarOpenMs: null,
    extremePrice: null,
    trailingActive: false,
    currentStop: slPrice,
    exitPrice: null,
    trueR: null,
    closeReason: null,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  };
}

export function computeStopSlippageBps(
  side: SignalDirection,
  triggerStopPrice: number | null | undefined,
  exitPrice: number | null | undefined,
  closeReason?: string | null
): number | null {
  if (closeReason) {
    const upper = closeReason.toUpperCase();
    if (
      upper.startsWith('TIME_STOP') ||
      upper === 'CONTRACT_DELISTED' ||
      upper.endsWith('_FALLBACK')
    ) {
      return null;
    }
  }
  if (
    triggerStopPrice === null ||
    triggerStopPrice === undefined ||
    !Number.isFinite(triggerStopPrice) ||
    triggerStopPrice <= 0 ||
    exitPrice === null ||
    exitPrice === undefined ||
    !Number.isFinite(exitPrice) ||
    exitPrice <= 0
  ) {
    return null;
  }
  const rawBps =
    side === 'LONG'
      ? ((triggerStopPrice - exitPrice) / triggerStopPrice) * 10_000
      : ((exitPrice - triggerStopPrice) / triggerStopPrice) * 10_000;
  return Number(rawBps.toFixed(2));
}

export function createMissedFillPhantomFromOrder(params: {
  order: Pick<
    OrderRecord,
    | 'signalId'
    | 'orderLinkId'
    | 'sleeve'
    | 'symbol'
    | 'side'
    | 'limitPrice'
    | 'slPrice'
    | 'trailR'
    | 'activationR'
    | 'limitTtlMs'
    | 'timeStopHours'
    | 'createdAtMs'
    | 'mode'
    | 'bybitEnv'
  >;
  bybitEnv?: BybitEnvironment;
  gateKey: 'EXEC_POSTONLY_EXPIRED' | 'EXEC_POSTONLY_REJECTED';
  detail: string;
  nowMs: number;
}): PhantomTradeRecord | null {
  const { order, gateKey, detail, nowMs } = params;
  const entryPrice = order.limitPrice;
  const slPrice = order.slPrice;
  if (
    !Number.isFinite(entryPrice) ||
    entryPrice <= 0 ||
    !Number.isFinite(slPrice) ||
    slPrice <= 0 ||
    Math.abs(entryPrice - slPrice) <= 0
  ) {
    return null;
  }

  const sleeve: SleeveId = order.sleeve === 'S4B_XSEC' ? 'S4B_XSEC' : 'E1_PURE';
  const explicitOrderEnv =
    order.bybitEnv && order.bybitEnv !== 'ALL' ? order.bybitEnv : undefined;
  const envScope: BybitEnvironment | 'ALL' =
    order.mode === 'AUTO_LIVE'
      ? (params.bybitEnv ?? explicitOrderEnv ?? 'ALL')
      : 'ALL';
  if (order.mode === 'AUTO_LIVE' && envScope === 'ALL') {
    return null;
  }

  const openedAtMs = Math.floor(order.createdAtMs / ONE_HOUR_MS) * ONE_HOUR_MS;

  return {
    id: `ph_${order.mode}_${envScope}_${order.signalId}_${gateKey}`,
    signalId: order.signalId,
    sleeve,
    symbol: order.symbol,
    side: order.side,
    gateKey,
    gateDetail: detail.slice(0, 240),
    singleGate: true,
    entryPrice,
    slPrice,
    trailR: order.trailR ?? (sleeve === 'S4B_XSEC' ? 1.6 : 1.4),
    activationR: order.activationR ?? (sleeve === 'S4B_XSEC' ? 0.6 : 0.4),
    limitTtlMs: order.limitTtlMs ?? (sleeve === 'S4B_XSEC' ? 120 * 60_000 : 45 * 60_000),
    timeStopHours: order.timeStopHours ?? (sleeve === 'S4B_XSEC' ? 120 : 140),
    signalTsMs: order.createdAtMs,
    mode: order.mode,
    bybitEnv: envScope,
    status: 'OPEN',
    openedAtMs,
    closedAtMs: null,
    lastBarOpenMs: null,
    extremePrice: entryPrice,
    trailingActive: false,
    currentStop: slPrice,
    exitPrice: null,
    trueR: null,
    closeReason: null,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  };
}

export function createMissedFillPhantomFromSignal(params: {
  signal: PureSignalV7;
  mode: ExecutionMode;
  bybitEnv?: BybitEnvironment;
  gateKey: 'EXEC_POSTONLY_EXPIRED' | 'EXEC_POSTONLY_REJECTED';
  detail: string;
  config: Pick<
    RuntimeConfig,
    | 'trailR'
    | 'activationR'
    | 'limitTtlMs'
    | 'timeStopHours'
    | 's4bTrailR'
    | 's4bActivationR'
    | 's4bLimitTtlMs'
    | 's4bTimeStopHours'
  >;
  nowMs: number;
}): PhantomTradeRecord | null {
  const { signal, mode, gateKey, detail, config, nowMs } = params;
  const entryPrice = signal.entryPrice;
  const slPrice = signal.swing16SlPrice;
  if (
    !Number.isFinite(entryPrice) ||
    entryPrice <= 0 ||
    !Number.isFinite(slPrice) ||
    slPrice <= 0 ||
    Math.abs(entryPrice - slPrice) <= 0
  ) {
    return null;
  }

  const sleeve: SleeveId = signal.sleeve === 'S4B_XSEC' ? 'S4B_XSEC' : 'E1_PURE';
  const envScope: BybitEnvironment | 'ALL' =
    mode === 'AUTO_LIVE' && params.bybitEnv ? params.bybitEnv : 'ALL';
  if (mode === 'AUTO_LIVE' && envScope === 'ALL') {
    return null;
  }

  const trailR = signal.trailROverride ?? (sleeve === 'S4B_XSEC' ? config.s4bTrailR : config.trailR);
  const activationR =
    signal.activationROverride ?? (sleeve === 'S4B_XSEC' ? config.s4bActivationR : config.activationR);
  const limitTtlMs =
    signal.limitTtlMsOverride ?? (sleeve === 'S4B_XSEC' ? config.s4bLimitTtlMs : config.limitTtlMs);
  const timeStopHours =
    signal.timeStopHoursOverride ??
    (sleeve === 'S4B_XSEC' ? config.s4bTimeStopHours : config.timeStopHours);
  const openedAtMs = Math.floor(signal.entryTsMs / ONE_HOUR_MS) * ONE_HOUR_MS;

  return {
    id: `ph_${mode}_${envScope}_${signal.id}_${gateKey}`,
    signalId: signal.id,
    sleeve,
    symbol: signal.symbol,
    side: signal.action,
    gateKey,
    gateDetail: detail.slice(0, 240),
    singleGate: true,
    entryPrice,
    slPrice,
    trailR,
    activationR,
    limitTtlMs,
    timeStopHours,
    signalTsMs: signal.entryTsMs,
    mode,
    bybitEnv: envScope,
    status: 'OPEN',
    openedAtMs,
    closedAtMs: null,
    lastBarOpenMs: null,
    extremePrice: entryPrice,
    trailingActive: false,
    currentStop: slPrice,
    exitPrice: null,
    trueR: null,
    closeReason: null,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  };
}

function computePhantomNetTrueR(
  side: 'LONG' | 'SHORT',
  entryPrice: number,
  exitPrice: number,
  slAbsDist: number
): number {
  const gross = side === 'LONG' ? exitPrice - entryPrice : entryPrice - exitPrice;
  const fees = entryPrice * MAKER_FEE_RATE + exitPrice * TAKER_FEE_RATE;
  return Number(((gross - fees) / slAbsDist).toFixed(4));
}

/**
 * Advances a single phantom trade causally against closed 1h bars using exact SHADOW fill/exit
 * parity (2 bp PostOnly queue-cross, same-bar SL anti-mirage, conservative SL-before-ratchet order,
 * per-sleeve Chandelier + Time-Stop, Maker 2 bp + Taker 5.5 bp fees).
 */
export function stepPhantomTrade(
  phantom: PhantomTradeRecord,
  bars1h: readonly OhlcvBar[],
  nowMs: number
): { updated: PhantomTradeRecord; changed: boolean } {
  if (phantom.status === 'CLOSED' || phantom.status === 'EXPIRED') {
    return { updated: phantom, changed: false };
  }

  const slAbsDist = Math.abs(phantom.entryPrice - phantom.slPrice);
  if (!Number.isFinite(slAbsDist) || slAbsDist <= 0) {
    return {
      updated: {
        ...phantom,
        status: 'EXPIRED',
        closedAtMs: nowMs,
        trueR: 0,
        closeReason: 'INVALID_SL_DIST',
        updatedAtMs: nowMs,
      },
      changed: true,
    };
  }

  const closedBars = bars1h
    .filter((b) => b.open_time + ONE_HOUR_MS <= nowMs)
    .sort((a, b) => a.open_time - b.open_time);

  let next: PhantomTradeRecord = { ...phantom };
  let changed = false;

  // 1. PENDING -> check passive PostOnly fill (2 bp queue-cross) or TTL expiry
  if (next.status === 'PENDING') {
    const eligibleFillBars = closedBars.filter(
      (b) =>
        b.open_time + ONE_HOUR_MS > next.signalTsMs &&
        b.open_time < next.signalTsMs + next.limitTtlMs
    );

    const triggerPrice =
      next.side === 'LONG'
        ? next.entryPrice * (1 - POST_ONLY_QUEUE_CROSS_FRAC)
        : next.entryPrice * (1 + POST_ONLY_QUEUE_CROSS_FRAC);

    let fillBar: OhlcvBar | null = null;
    for (const bar of eligibleFillBars) {
      const crossed = next.side === 'LONG' ? bar.low <= triggerPrice : bar.high >= triggerPrice;
      if (crossed) {
        fillBar = bar;
        break;
      }
    }

    if (!fillBar) {
      const expiryTsMs = next.signalTsMs + next.limitTtlMs;
      // [P2-LF-02] Wait until the 1h bar overlapping the TTL window (e.g. 10:00..11:00 for 45m E1 TTL) has closed
      const requiredBarCloseMs = Math.ceil(expiryTsMs / ONE_HOUR_MS) * ONE_HOUR_MS;
      const latestClosedBarCloseMs =
        closedBars.length > 0 ? closedBars[closedBars.length - 1].open_time + ONE_HOUR_MS : 0;
      if (nowMs >= requiredBarCloseMs && latestClosedBarCloseMs >= requiredBarCloseMs) {
        next = {
          ...next,
          status: 'EXPIRED',
          closedAtMs: Math.min(nowMs, expiryTsMs),
          trueR: 0,
          closeReason: 'LIMIT_EXPIRED',
          updatedAtMs: nowMs,
        };
        return { updated: next, changed: true };
      }
      return { updated: next, changed: false };
    }

    const fillBarCloseMs = fillBar.open_time + ONE_HOUR_MS;
    next = {
      ...next,
      status: 'OPEN',
      openedAtMs: fillBarCloseMs,
      lastBarOpenMs: fillBar.open_time,
      extremePrice: next.entryPrice,
      trailingActive: false,
      currentStop: next.slPrice,
      updatedAtMs: nowMs,
    };
    changed = true;

    // Anti-Mirage same-bar stop-out guard (matches reconcilerWatchdog.ts)
    const fillBarHitSl =
      next.side === 'LONG' ? fillBar.low <= next.slPrice : fillBar.high >= next.slPrice;
    if (fillBarHitSl) {
      next = {
        ...next,
        status: 'CLOSED',
        closedAtMs: fillBarCloseMs,
        exitPrice: next.slPrice,
        trueR: computePhantomNetTrueR(next.side, next.entryPrice, next.slPrice, slAbsDist),
        closeReason: 'STOP_LOSS',
        updatedAtMs: nowMs,
      };
      return { updated: next, changed: true };
    }
  }

  // 2. OPEN -> step incrementally through newly closed 1h bars since `lastBarOpenMs`
  if (next.status === 'OPEN' && next.openedAtMs !== null) {
    const activationPrice =
      next.side === 'LONG'
        ? next.entryPrice + next.activationR * slAbsDist
        : next.entryPrice - next.activationR * slAbsDist;
    const trailDist = next.trailR * slAbsDist;
    const minBarOpenMs =
      next.lastBarOpenMs !== null ? next.lastBarOpenMs + ONE_HOUR_MS : next.openedAtMs;

    const postBars = closedBars.filter((b) => b.open_time >= minBarOpenMs);
    let extreme = next.extremePrice ?? next.entryPrice;
    let trailingActive = next.trailingActive;
    let currentStop = next.currentStop;
    let lastProcessedOpen = next.lastBarOpenMs;
    const timeStopMs = next.timeStopHours * ONE_HOUR_MS;

    for (const bar of postBars) {
      const barCloseMs = bar.open_time + ONE_HOUR_MS;
      lastProcessedOpen = bar.open_time;
      changed = true;

      if (next.side === 'LONG') {
        if (bar.low <= currentStop) {
          const exitPrice = Math.min(bar.open, currentStop);
          return {
            updated: {
              ...next,
              status: 'CLOSED',
              closedAtMs: barCloseMs,
              lastBarOpenMs: lastProcessedOpen,
              extremePrice: extreme,
              trailingActive,
              currentStop,
              exitPrice,
              trueR: computePhantomNetTrueR(next.side, next.entryPrice, exitPrice, slAbsDist),
              closeReason: trailingActive ? `CHANDELIER_${next.trailR.toFixed(1)}R` : 'STOP_LOSS',
              updatedAtMs: nowMs,
            },
            changed: true,
          };
        }
        if (bar.high > extreme) extreme = bar.high;
        if (extreme >= activationPrice) {
          trailingActive = true;
          const candidateTrail = extreme - trailDist;
          if (candidateTrail > currentStop) currentStop = candidateTrail;
        }
      } else {
        if (bar.high >= currentStop) {
          const exitPrice = Math.max(bar.open, currentStop);
          return {
            updated: {
              ...next,
              status: 'CLOSED',
              closedAtMs: barCloseMs,
              lastBarOpenMs: lastProcessedOpen,
              extremePrice: extreme,
              trailingActive,
              currentStop,
              exitPrice,
              trueR: computePhantomNetTrueR(next.side, next.entryPrice, exitPrice, slAbsDist),
              closeReason: trailingActive ? `CHANDELIER_${next.trailR.toFixed(1)}R` : 'STOP_LOSS',
              updatedAtMs: nowMs,
            },
            changed: true,
          };
        }
        if (bar.low < extreme) extreme = bar.low;
        if (extreme <= activationPrice) {
          trailingActive = true;
          const candidateTrail = extreme + trailDist;
          if (candidateTrail < currentStop) currentStop = candidateTrail;
        }
      }

      if (barCloseMs - next.openedAtMs >= timeStopMs) {
        const exitPrice = bar.close;
        return {
          updated: {
            ...next,
            status: 'CLOSED',
            closedAtMs: barCloseMs,
            lastBarOpenMs: lastProcessedOpen,
            extremePrice: extreme,
            trailingActive,
            currentStop,
            exitPrice,
            trueR: computePhantomNetTrueR(next.side, next.entryPrice, exitPrice, slAbsDist),
            closeReason: `TIME_STOP_${next.timeStopHours}H`,
            updatedAtMs: nowMs,
          },
          changed: true,
        };
      }
    }

    // Fallback time-stop if no bar arrived after timeStopMs (e.g. gap)
    if (nowMs - next.openedAtMs >= timeStopMs) {
      const latestClosed = closedBars[closedBars.length - 1];
      const exitPrice = latestClosed ? latestClosed.close : next.entryPrice;
      return {
        updated: {
          ...next,
          status: 'CLOSED',
          closedAtMs: nowMs,
          lastBarOpenMs: lastProcessedOpen,
          extremePrice: extreme,
          trailingActive,
          currentStop,
          exitPrice,
          trueR: computePhantomNetTrueR(next.side, next.entryPrice, exitPrice, slAbsDist),
          closeReason: `TIME_STOP_${next.timeStopHours}H`,
          updatedAtMs: nowMs,
        },
        changed: true,
      };
    }

    if (changed) {
      next = {
        ...next,
        lastBarOpenMs: lastProcessedOpen,
        extremePrice: extreme,
        trailingActive,
        currentStop,
        updatedAtMs: nowMs,
      };
    }
  }

  return { updated: next, changed };
}

export function buildGateScorecard(
  aggregates: ReadonlyArray<{
    gateKey: AttributionGateKey;
    totalIntercepted: number;
    pendingOrOpenCount: number;
    expiredCount: number;
    closedCount: number;
    winCount: number;
    sumTrueR: number;
    posR: number;
    negR: number;
  }>
): GateScorecardRow[] {
  const rows: GateScorecardRow[] = aggregates.map((agg) => {
    const phantomTotalR = Number(agg.sumTrueR.toFixed(2));
    const savedR = Number((-agg.sumTrueR).toFixed(2));
    const avgPhantomR =
      agg.closedCount > 0 ? Number((agg.sumTrueR / agg.closedCount).toFixed(3)) : null;
    const winRatePct =
      agg.closedCount > 0 ? Number(((agg.winCount / agg.closedCount) * 100).toFixed(1)) : null;
    const phantomProfitFactor =
      agg.negR > 1e-9
        ? Number((agg.posR / agg.negR).toFixed(2))
        : agg.posR > 0
          ? 9.99
          : agg.closedCount > 0
            ? 0
            : null;

    let verdict: GateScorecardRow['verdict'] = 'CALIBRATING';
    if (agg.closedCount >= 15 && avgPhantomR !== null) {
      if (avgPhantomR <= -0.04 || (phantomProfitFactor !== null && phantomProfitFactor <= 0.92)) {
        verdict = 'PROTECTING';
      } else if (
        agg.closedCount >= 25 &&
        avgPhantomR >= 0.12 &&
        phantomProfitFactor !== null &&
        phantomProfitFactor >= 1.25
      ) {
        verdict = 'REVIEW_LEAK';
      } else {
        verdict = 'NEUTRAL';
      }
    }

    return {
      gateKey: agg.gateKey,
      label: GATE_LABELS[agg.gateKey] ?? agg.gateKey,
      totalIntercepted: agg.totalIntercepted,
      pendingOrOpenCount: agg.pendingOrOpenCount,
      expiredCount: agg.expiredCount,
      closedCount: agg.closedCount,
      winCount: agg.winCount,
      winRatePct,
      phantomTotalR: Object.is(phantomTotalR, -0) ? 0 : phantomTotalR,
      savedR: Object.is(savedR, -0) ? 0 : savedR,
      avgPhantomR,
      phantomProfitFactor,
      verdict,
    };
  });

  rows.sort((a, b) => Math.abs(b.savedR) - Math.abs(a.savedR) || b.totalIntercepted - a.totalIntercepted);
  return rows;
}

export function interpolateDriftBand(
  bands: ReadonlyArray<DriftConfidenceBand>,
  n: number
): DriftConfidenceBand | null {
  if (bands.length === 0 || n < bands[0].sampleN) {
    return null;
  }
  const last = bands[bands.length - 1];
  if (n >= last.sampleN) {
    // Shrink interval width smoothly ~ 1/sqrt(n/nLast) above max knot
    const scale = Math.sqrt(last.sampleN / n);
    const lerp = (val: number, center: number) => Number((center + (val - center) * scale).toFixed(3));
    const winCenter = (last.p05WinPct + last.p90WinPct) / 2;
    return {
      sampleN: n,
      p05AvgR: lerp(last.p05AvgR, last.p50AvgR),
      p10AvgR: lerp(last.p10AvgR, last.p50AvgR),
      p50AvgR: last.p50AvgR,
      p90AvgR: lerp(last.p90AvgR, last.p50AvgR),
      p05WinPct: Number((winCenter + (last.p05WinPct - winCenter) * scale).toFixed(1)),
      p90WinPct: Number((winCenter + (last.p90WinPct - winCenter) * scale).toFixed(1)),
    };
  }
  for (let i = 0; i < bands.length - 1; i++) {
    const a = bands[i];
    const b = bands[i + 1];
    if (n >= a.sampleN && n <= b.sampleN) {
      const t = (n - a.sampleN) / Math.max(1, b.sampleN - a.sampleN);
      const mix = (x: number, y: number, digits = 3) => Number((x + (y - x) * t).toFixed(digits));
      return {
        sampleN: n,
        p05AvgR: mix(a.p05AvgR, b.p05AvgR),
        p10AvgR: mix(a.p10AvgR, b.p10AvgR),
        p50AvgR: mix(a.p50AvgR, b.p50AvgR),
        p90AvgR: mix(a.p90AvgR, b.p90AvgR),
        p05WinPct: mix(a.p05WinPct, b.p05WinPct, 1),
        p90WinPct: mix(a.p90WinPct, b.p90WinPct, 1),
      };
    }
  }
  return last;
}

const SEVERITY_RANK: Record<HealthSeverity, number> = {
  CALIBRATING: 0,
  OK: 1,
  WARN: 2,
  ALERT: 3,
};

interface MissedFillStatsInput {
  closedCount: number;
  winCount: number;
  sumTrueR: number;
}

function computeMissStats(
  subsetClosed: readonly PositionRecord[],
  missed?: MissedFillStatsInput
): {
  liveWins: number;
  liveLosses: number;
  missedWinsCount: number;
  missedLossesCount: number;
  potentialWinsCount: number;
  potentialLossesCount: number;
  winnerMissRatePct: number | null;
  loserMissRatePct: number | null;
} {
  const liveWins = subsetClosed.filter((p) => (p.trueR ?? 0) > 0).length;
  const liveLosses = subsetClosed.length - liveWins;
  const missedWinsCount = missed?.winCount ?? 0;
  const missedClosed = missed?.closedCount ?? 0;
  const missedLossesCount = Math.max(0, missedClosed - missedWinsCount);
  const potentialWinsCount = liveWins + missedWinsCount;
  const potentialLossesCount = liveLosses + missedLossesCount;
  const winnerMissRatePct =
    potentialWinsCount > 0 ? Number(((missedWinsCount / potentialWinsCount) * 100).toFixed(1)) : null;
  const loserMissRatePct =
    potentialLossesCount > 0 ? Number(((missedLossesCount / potentialLossesCount) * 100).toFixed(1)) : null;
  return {
    liveWins,
    liveLosses,
    missedWinsCount,
    missedLossesCount,
    potentialWinsCount,
    potentialLossesCount,
    winnerMissRatePct,
    loserMissRatePct,
  };
}

export const GATE1_MAJOR_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'] as const;
const GATE1_MAJOR_SET = new Set<string>(GATE1_MAJOR_SYMBOLS);

function computeMedianBps(sorted: readonly number[]): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  const mid = n >>> 1;
  const raw = n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Number(raw.toFixed(2));
}

function computeMeanBps(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sum = values.reduce((a, b) => a + b, 0);
  return Number((sum / values.length).toFixed(2));
}

function computeStopSlippageQuantiles(positions: readonly PositionRecord[]): {
  sampleSize: number;
  meanBps: number | null;
  medianBps: number | null;
  p95Bps: number | null;
} {
  const samples = positions
    .filter((p) => (p.closeReason ?? '').toUpperCase() !== 'CONTRACT_DELISTED')
    .filter((p) => !(p.closeReason ?? '').toUpperCase().startsWith('TIME_STOP'))
    .map((p) => p.stopSlippageBps)
    .filter((v): v is number => v !== null && v !== undefined && Number.isFinite(v))
    .sort((a, b) => a - b);
  const n = samples.length;
  if (n === 0) {
    return { sampleSize: 0, meanBps: null, medianBps: null, p95Bps: null };
  }
  return {
    sampleSize: n,
    meanBps: computeMeanBps(samples),
    medianBps: computeMedianBps(samples),
    p95Bps: Number(samples[Math.min(n - 1, Math.ceil(0.95 * n) - 1)].toFixed(2)),
  };
}

export interface AttributionFilledOrder {
  orderLinkId?: string;
  symbol?: string;
  side: 'LONG' | 'SHORT';
  sleeve: SleeveId;
  limitPrice: number;
  fillPrice: number;
}

export function computeAltcoinGate1Metrics(
  positions: readonly PositionRecord[],
  filledOrders: readonly AttributionFilledOrder[] = []
): AltcoinGate1Metrics {
  const orderByLinkId = new Map<string, AttributionFilledOrder>();
  for (const o of filledOrders) {
    if (o.orderLinkId) {
      orderByLinkId.set(o.orderLinkId, o);
    }
  }

  const altStopSamples: number[] = [];
  const altRtCostSamples: number[] = [];
  const bySleeveStop: Record<SleeveId, number[]> = { E1_PURE: [], S4B_XSEC: [] };
  const bySleeveRt: Record<SleeveId, number[]> = { E1_PURE: [], S4B_XSEC: [] };
  let timeStopExcludedCount = 0;
  let delistedExcludedCount = 0;

  for (const p of positions) {
    const sym = String(p.symbol ?? '').trim().toUpperCase();
    if (!sym || GATE1_MAJOR_SET.has(sym)) continue;
    const sleeve: SleeveId = p.sleeve === 'S4B_XSEC' ? 'S4B_XSEC' : 'E1_PURE';

    const reasonUpper = (p.closeReason ?? '').toUpperCase();
    if (reasonUpper === 'CONTRACT_DELISTED') {
      delistedExcludedCount++;
      continue;
    }

    const isTimeStop = reasonUpper.startsWith('TIME_STOP');
    const isFallbackClose = reasonUpper.endsWith('_FALLBACK');
    if (isTimeStop) {
      timeStopExcludedCount++;
    } else if (
      !isFallbackClose &&
      p.stopSlippageBps !== null &&
      p.stopSlippageBps !== undefined &&
      Number.isFinite(p.stopSlippageBps)
    ) {
      altStopSamples.push(p.stopSlippageBps);
      bySleeveStop[sleeve].push(p.stopSlippageBps);
    }

    // Realized all-in round-trip bps without double-counting:
    // feeBps = (feesUsd / (qty * entryPrice)) * 10_000
    // + adverse entrySlippageBps (positive = worse than limit)
    // + stopSlippageBps (for stop/chandelier exits) OR real exit-vs-exitTriggerMarkPrice bps (for TIME_STOP when recorded)
    // Skip *_FALLBACK closes whose exit price is estimated until closed-pnl backfill heals them.
    if (!isFallbackClose && p.qty > 0 && p.entryPrice > 0 && Number.isFinite(p.feesUsd)) {
      const notional = p.qty * p.entryPrice;
      const feeBps = (p.feesUsd / notional) * 10_000;
      const matchedOrder = p.orderLinkId ? orderByLinkId.get(p.orderLinkId) : undefined;
      let entrySlipBps = 0;
      if (matchedOrder && matchedOrder.limitPrice > 0 && matchedOrder.fillPrice > 0) {
        entrySlipBps =
          matchedOrder.side === 'LONG'
            ? ((matchedOrder.fillPrice - matchedOrder.limitPrice) / matchedOrder.limitPrice) * 10_000
            : ((matchedOrder.limitPrice - matchedOrder.fillPrice) / matchedOrder.limitPrice) * 10_000;
      }
      let exitSlipBps = 0;
      if (isTimeStop) {
        if (
          typeof p.exitTriggerMarkPrice === 'number' &&
          Number.isFinite(p.exitTriggerMarkPrice) &&
          p.exitTriggerMarkPrice > 0 &&
          typeof p.exitPrice === 'number' &&
          Number.isFinite(p.exitPrice) &&
          p.exitPrice > 0
        ) {
          exitSlipBps = computeStopSlippageBps(p.side, p.exitTriggerMarkPrice, p.exitPrice) ?? 0;
        }
      } else if (
        p.stopSlippageBps !== null &&
        p.stopSlippageBps !== undefined &&
        Number.isFinite(p.stopSlippageBps)
      ) {
        exitSlipBps = p.stopSlippageBps;
      }
      const rtBps = feeBps + entrySlipBps + exitSlipBps;
      if (Number.isFinite(rtBps)) {
        altRtCostSamples.push(rtBps);
        bySleeveRt[sleeve].push(rtBps);
      }
    }
  }

  altStopSamples.sort((a, b) => a - b);
  altRtCostSamples.sort((a, b) => a - b);
  bySleeveStop.E1_PURE.sort((a, b) => a - b);
  bySleeveStop.S4B_XSEC.sort((a, b) => a - b);
  const stopN = altStopSamples.length;

  return {
    majorSymbolsExcluded: [...GATE1_MAJOR_SYMBOLS],
    stopSlippageSampleSize: stopN,
    stopSlippageMeanBps: computeMeanBps(altStopSamples),
    stopSlippageMedianBps: computeMedianBps(altStopSamples),
    stopSlippageP95Bps:
      stopN > 0 ? Number(altStopSamples[Math.min(stopN - 1, Math.ceil(0.95 * stopN) - 1)].toFixed(2)) : null,
    roundTripCostSampleSize: altRtCostSamples.length,
    roundTripCostMeanBps: computeMeanBps(altRtCostSamples),
    roundTripCostMedianBps: computeMedianBps(altRtCostSamples),
    timeStopExcludedCount,
    delistedExcludedCount,
    bySleeve: {
      E1_PURE: {
        stopSlippageSampleSize: bySleeveStop.E1_PURE.length,
        stopSlippageMeanBps: computeMeanBps(bySleeveStop.E1_PURE),
        stopSlippageMedianBps: computeMedianBps(bySleeveStop.E1_PURE),
        roundTripCostSampleSize: bySleeveRt.E1_PURE.length,
        roundTripCostMeanBps: computeMeanBps(bySleeveRt.E1_PURE),
      },
      S4B_XSEC: {
        stopSlippageSampleSize: bySleeveStop.S4B_XSEC.length,
        stopSlippageMeanBps: computeMeanBps(bySleeveStop.S4B_XSEC),
        stopSlippageMedianBps: computeMedianBps(bySleeveStop.S4B_XSEC),
        roundTripCostSampleSize: bySleeveRt.S4B_XSEC.length,
        roundTripCostMeanBps: computeMeanBps(bySleeveRt.S4B_XSEC),
      },
    },
  };
}

export function evaluateLiveDrift(params: {
  mode: ExecutionMode;
  bybitEnv?: BybitEnvironment;
  closedPositions: readonly PositionRecord[];
  filledOrders: readonly AttributionFilledOrder[];
  sleeveStats: Record<SleeveId, SleevePerfStats>;
  accountingMatchedCount: number;
  accountingFallbackCount: number;
  missedFillStats?: MissedFillStatsInput;
  missedFillStatsBySleeve?: Partial<Record<SleeveId, MissedFillStatsInput>>;
  nowMs?: number;
}): DriftAttributionReport {
  const nowMs = params.nowMs ?? Date.now();
  const envScope: BybitEnvironment | 'ALL' =
    params.mode === 'AUTO_LIVE' && params.bybitEnv ? params.bybitEnv : 'ALL';

  const validClosed = params.closedPositions.filter((p) => p.trueR !== null && Number.isFinite(p.trueR));

  // ---------- TIER 1: Fast Execution-Physics Health (low variance, valid from N >= 10) ----------
  const totalFilled =
    params.sleeveStats.E1_PURE.filledOrdersCount + params.sleeveStats.S4B_XSEC.filledOrdersCount;
  const totalExpired =
    params.sleeveStats.E1_PURE.expiredOrdersCount + params.sleeveStats.S4B_XSEC.expiredOrdersCount;
  const fillDenom = totalFilled + totalExpired;
  const fillRatePct = fillDenom > 0 ? Number(((totalFilled / fillDenom) * 100).toFixed(1)) : null;
  const refFill = FULLSTACK_48M_H3_REFERENCE.sleeves.ALL.fillRatePct;

  let fillSeverity: HealthSeverity = 'CALIBRATING';
  let fillDetail = `Benötigt ≥ 10 Orders (aktuell ${fillDenom}).`;
  if (fillDenom >= 10 && fillRatePct !== null) {
    if (fillRatePct < Math.min(65, refFill - 20)) {
      fillSeverity = 'ALERT';
      fillDetail = `Fill-Rate stark abgefallen (${fillRatePct}% vs. Ref ${refFill}%) — BBO-Clamp / Spread prüfen.`;
    } else if (fillRatePct < refFill - 12) {
      fillSeverity = 'WARN';
      fillDetail = `Fill-Rate leicht unter Backtest-Ref (${fillRatePct}% vs. ${refFill}%).`;
    } else {
      fillSeverity = 'OK';
      fillDetail = `Gesunde PostOnly-Fill-Rate (${totalFilled} gefüllt / ${totalExpired} abgelaufen).`;
    }
  }

  // Entry Slippage (adverse bps: positive = worse than limit, negative/0 = Maker price improvement)
  const slipSamples = params.filledOrders
    .filter((o) => o.limitPrice > 0 && o.fillPrice > 0)
    .map((o) =>
      o.side === 'LONG'
        ? ((o.fillPrice - o.limitPrice) / o.limitPrice) * 10_000
        : ((o.limitPrice - o.fillPrice) / o.limitPrice) * 10_000
    );
  const avgSlipBps =
    slipSamples.length > 0
      ? Number((slipSamples.reduce((a, b) => a + b, 0) / slipSamples.length).toFixed(2))
      : null;

  let slipSeverity: HealthSeverity = 'CALIBRATING';
  let slipDetail = `Benötigt ≥ 10 Fills (aktuell ${slipSamples.length}).`;
  if (slipSamples.length >= 10 && avgSlipBps !== null) {
    if (avgSlipBps > 8) {
      slipSeverity = 'ALERT';
      slipDetail = `Erhöhte Entry-Slippage (${avgSlipBps > 0 ? '+' : ''}${avgSlipBps} bp) — Order-Typ / Spread prüfen.`;
    } else if (avgSlipBps > 3) {
      slipSeverity = 'WARN';
      slipDetail = `Leicht erhöhte Entry-Slippage (${avgSlipBps > 0 ? '+' : ''}${avgSlipBps} bp).`;
    } else {
      slipSeverity = 'OK';
      slipDetail = `Saubere Maker-Ausführung ohne negative Drift (${avgSlipBps > 0 ? '+' : ''}${avgSlipBps} bp).`;
    }
  }

  // Funding Drag in R (signed: negative = paid funding cost, positive = received)
  const fundSamples = validClosed
    .filter((p) => p.riskUsd > 0 && Number.isFinite(p.fundingUsd))
    .map((p) => p.fundingUsd / p.riskUsd);
  const avgFundR =
    fundSamples.length > 0
      ? Number((fundSamples.reduce((a, b) => a + b, 0) / fundSamples.length).toFixed(4))
      : null;
  const refFundR = FULLSTACK_48M_H3_REFERENCE.sleeves.ALL.avgFundingR;

  let fundSeverity: HealthSeverity = 'CALIBRATING';
  let fundDetail = `Benötigt ≥ 10 geschlossene Trades (aktuell ${fundSamples.length}).`;
  if (fundSamples.length >= 10 && avgFundR !== null) {
    if (avgFundR < -0.08) {
      fundSeverity = 'ALERT';
      fundDetail = `Hoher Funding-Drag (${avgFundR.toFixed(3)}R/Trade) — GUARD-2 Funding-Veto prüfen.`;
    } else if (avgFundR < -0.04) {
      fundSeverity = 'WARN';
      fundDetail = `Erhöhter Funding-Drag (${avgFundR.toFixed(3)}R/Trade vs. Ref ${refFundR.toFixed(3)}R).`;
    } else {
      fundSeverity = 'OK';
      fundDetail = `Funding-Cashflow im normalen Korridor (${avgFundR >= 0 ? '+' : ''}${avgFundR.toFixed(3)}R/Trade).`;
    }
  }

  // Exchange Closed-PnL Accounting Match Rate
  const acctDenom = params.accountingMatchedCount + params.accountingFallbackCount;
  const acctMatchPct =
    acctDenom > 0 ? Number(((params.accountingMatchedCount / acctDenom) * 100).toFixed(1)) : null;
  let acctSeverity: HealthSeverity = params.mode === 'SHADOW' ? 'OK' : 'CALIBRATING';
  let acctDetail =
    params.mode === 'SHADOW'
      ? 'SHADOW-Modus (lokale Simulation ohne Exchange-Settlement).'
      : `Benötigt ≥ 5 Live-Exits (aktuell ${acctDenom}).`;
  if (params.mode === 'AUTO_LIVE' && acctDenom >= 5 && acctMatchPct !== null) {
    if (acctMatchPct < 85) {
      acctSeverity = 'ALERT';
      acctDetail = `Viele closed-pnl Fallbacks (${acctMatchPct}% Match) — Bybit API/Grace prüfen.`;
    } else if (acctMatchPct < 95) {
      acctSeverity = 'WARN';
      acctDetail = `Vereinzelt closed-pnl Fallbacks (${acctMatchPct}% Match).`;
    } else {
      acctSeverity = 'OK';
      acctDetail = `Exakte Bybit closed-pnl Zuordnung (${params.accountingMatchedCount}/${acctDenom}).`;
    }
  }

  // Asymmetric Winner-Miss Rate (Counterfactual PostOnly Adverse Selection / Winner's Curse)
  const resolvedGlobalMissed: MissedFillStatsInput | undefined =
    params.missedFillStats ??
    (params.missedFillStatsBySleeve
      ? {
          closedCount:
            (params.missedFillStatsBySleeve.E1_PURE?.closedCount ?? 0) +
            (params.missedFillStatsBySleeve.S4B_XSEC?.closedCount ?? 0),
          winCount:
            (params.missedFillStatsBySleeve.E1_PURE?.winCount ?? 0) +
            (params.missedFillStatsBySleeve.S4B_XSEC?.winCount ?? 0),
          sumTrueR:
            (params.missedFillStatsBySleeve.E1_PURE?.sumTrueR ?? 0) +
            (params.missedFillStatsBySleeve.S4B_XSEC?.sumTrueR ?? 0),
        }
      : undefined);

  const globalMiss = computeMissStats(validClosed, resolvedGlobalMissed);
  const missedWins = globalMiss.missedWinsCount;
  const missedLosses = globalMiss.missedLossesCount;
  const potWins = globalMiss.potentialWinsCount;
  const potLosses = globalMiss.potentialLossesCount;
  const winnerMissPct = globalMiss.winnerMissRatePct;
  const loserMissPct = globalMiss.loserMissRatePct;

  let winnerMissSeverity: HealthSeverity = 'CALIBRATING';
  let winnerMissDetail =
    winnerMissPct !== null
      ? `Benötigt ≥ 10 potenzielle Gewinner (aktuell ${potWins}; Winner-Miss ${winnerMissPct.toFixed(1)}% [${missedWins}/${potWins}] vs. Verlierer-Miss ${loserMissPct !== null ? `${loserMissPct.toFixed(1)}% [${missedLosses}/${potLosses}]` : '—'}).`
      : `Benötigt ≥ 10 potenzielle Gewinner (aktuell ${potWins}).`;
  if (potWins >= 10 && winnerMissPct !== null) {
    const rateSummary = `Winner-Miss ${winnerMissPct.toFixed(1)}% (${missedWins}/${potWins}) vs. Verlierer-Miss ${loserMissPct !== null ? `${loserMissPct.toFixed(1)}% (${missedLosses}/${potLosses})` : '—'}`;
    if (loserMissPct !== null && potLosses >= 10) {
      const asymPp = Number((winnerMissPct - loserMissPct).toFixed(1));
      if (asymPp > 8) {
        winnerMissSeverity = 'ALERT';
        winnerMissDetail = `Asymmetrische Adverse Selection erkannt (+${asymPp.toFixed(1)} pp): ${rateSummary} (> +8 pp-Schwelle!).`;
      } else if (asymPp > 6) {
        winnerMissSeverity = 'WARN';
        winnerMissDetail = `Leichte Gewinner-Miss-Asymmetrie (+${asymPp.toFixed(1)} pp): ${rateSummary} (Warnschwelle +6 pp).`;
      } else {
        winnerMissSeverity = 'OK';
        winnerMissDetail = `Gesunde Fill-Symmetrie (${asymPp >= 0 ? '+' : ''}${asymPp.toFixed(1)} pp): ${rateSummary}.`;
      }
    } else if (winnerMissPct > 15) {
      winnerMissSeverity = 'ALERT';
      winnerMissDetail = `Asymmetrische Adverse Selection erkannt: ${rateSummary} (> 15%-Schwelle!).`;
    } else if (winnerMissPct > 12) {
      winnerMissSeverity = 'WARN';
      winnerMissDetail = `Leichte Gewinner-Miss-Asymmetrie: ${rateSummary} (S4B-Grenze 12%).`;
    } else {
      winnerMissSeverity = 'OK';
      winnerMissDetail = `Gesunde Fill-Symmetrie: ${rateSummary}.`;
    }
  }

  // Market-Stop Slippage (exec exitPrice vs. last active triggerStopPrice; post-RPI Dec 2026 health)
  const altcoinGate1: AltcoinGate1Metrics | undefined =
    params.mode === 'AUTO_LIVE'
      ? computeAltcoinGate1Metrics(validClosed, params.filledOrders)
      : undefined;
  const globalStopSlip =
    params.mode === 'AUTO_LIVE'
      ? computeStopSlippageQuantiles(validClosed)
      : { sampleSize: 0, meanBps: null, medianBps: null, p95Bps: null };
  const stopSlipMedian: number | null = globalStopSlip.medianBps;
  const stopSlipP95: number | null = globalStopSlip.p95Bps;
  let stopSlipSeverity: HealthSeverity = params.mode === 'SHADOW' ? 'OK' : 'CALIBRATING';
  let stopSlipDetail =
    params.mode === 'SHADOW'
      ? 'SHADOW-Modus (keine reale Orderbuch-Stop-Slippage).'
      : `Benötigt ≥ 5 Stop-/Chandelier-Exits (aktuell ${globalStopSlip.sampleSize}).`;
  let stopSlipFormatted = params.mode === 'SHADOW' ? 'N/A (Shadow)' : '—';

  if (
    params.mode === 'AUTO_LIVE' &&
    globalStopSlip.sampleSize >= 5 &&
    stopSlipMedian !== null &&
    stopSlipP95 !== null
  ) {
    const n = globalStopSlip.sampleSize;
    stopSlipFormatted = `Med ${stopSlipMedian >= 0 ? '+' : ''}${stopSlipMedian.toFixed(1)} / P95 ${stopSlipP95 >= 0 ? '+' : ''}${stopSlipP95.toFixed(1)} bp`;
    if (stopSlipMedian > 10 || stopSlipP95 > 35) {
      stopSlipSeverity = 'ALERT';
      stopSlipDetail = `Erhöhte Stop-Slippage (${stopSlipFormatted}, N=${n}) — Orderbuch-Tiefe / BAR_1H_MARK prüfen.`;
    } else if (stopSlipMedian > 6 || stopSlipP95 > 20) {
      stopSlipSeverity = 'WARN';
      stopSlipDetail = `Leicht erhöhte Stop-Slippage (${stopSlipFormatted}, N=${n}).`;
    } else {
      stopSlipSeverity = 'OK';
      stopSlipDetail = `Saubere Market-Stop-Ausführung (${stopSlipFormatted}, N=${n}).`;
    }
  }

  const executionPhysics: ExecutionPhysicsCheck[] = [
    {
      id: 'fill_rate',
      label: 'PostOnly Fill-Rate',
      sampleSize: fillDenom,
      minSample: 10,
      actualValue: fillRatePct,
      actualFormatted: fillRatePct !== null ? `${fillRatePct.toFixed(1)}%` : '—',
      referenceFormatted: `~${refFill.toFixed(0)}%`,
      severity: fillSeverity,
      detail: fillDetail,
    },
    {
      id: 'entry_slippage',
      label: 'Entry-Slippage (vs. Limit)',
      sampleSize: slipSamples.length,
      minSample: 10,
      actualValue: avgSlipBps,
      actualFormatted:
        avgSlipBps !== null ? `${avgSlipBps >= 0 ? '+' : ''}${avgSlipBps.toFixed(1)} bp` : '—',
      referenceFormatted: '≤ +2.0 bp',
      severity: slipSeverity,
      detail: slipDetail,
    },
    {
      id: 'funding_drag',
      label: 'Ø Funding-Cashflow / Trade',
      sampleSize: fundSamples.length,
      minSample: 10,
      actualValue: avgFundR,
      actualFormatted:
        avgFundR !== null ? `${avgFundR >= 0 ? '+' : ''}${avgFundR.toFixed(3)}R` : '—',
      referenceFormatted: `${refFundR.toFixed(3)}R`,
      severity: fundSeverity,
      detail: fundDetail,
    },
    {
      id: 'accounting_match',
      label: 'Bybit closed-pnl Match',
      sampleSize: acctDenom,
      minSample: 5,
      actualValue: acctMatchPct,
      actualFormatted:
        params.mode === 'SHADOW' ? 'N/A (Shadow)' : acctMatchPct !== null ? `${acctMatchPct.toFixed(1)}%` : '—',
      referenceFormatted: '≥ 95%',
      severity: acctSeverity,
      detail: acctDetail,
    },
    {
      id: 'winner_miss_rate',
      label: 'Asymmetrische Winner-Miss-Rate',
      sampleSize: potWins,
      minSample: 10,
      actualValue: winnerMissPct,
      actualFormatted: winnerMissPct !== null ? `${winnerMissPct.toFixed(1)}%` : '—',
      referenceFormatted: 'Δ ≤ +6 pp (Alert > +8 pp)',
      severity: winnerMissSeverity,
      detail: winnerMissDetail,
    },
    {
      id: 'stop_slippage',
      label: 'Market-Stop-Slippage',
      sampleSize: globalStopSlip.sampleSize,
      minSample: 5,
      actualValue: params.mode === 'SHADOW' ? null : stopSlipMedian,
      actualFormatted: stopSlipFormatted,
      referenceFormatted: 'Med ≤ 10 / P95 ≤ 35 bp',
      severity: stopSlipSeverity,
      detail: stopSlipDetail,
    },
  ];

  // ---------- TIER 2: Statistical Edge Corridor (Anti-False-Alarm, N-dependent Bootstrap Bands) ----------
  const buildSleeveReport = (scope: SleeveId | 'ALL', label: string): SleeveDriftReport => {
    const ref = FULLSTACK_48M_H3_REFERENCE.sleeves[scope];
    const subset =
      scope === 'ALL'
        ? validClosed
        : validClosed.filter((p) => (p.sleeve ?? 'E1_PURE') === scope);
    const n = subset.length;
    const totalTrueR = Number(subset.reduce((s, p) => s + (p.trueR ?? 0), 0).toFixed(3));
    const avgTrueR = n > 0 ? Number((totalTrueR / n).toFixed(3)) : null;
    const wins = subset.filter((p) => (p.trueR ?? 0) > 0).length;
    const winRatePct = n > 0 ? Number(((wins / n) * 100).toFixed(1)) : null;
    const avgFundingR =
      n > 0
        ? Number(
            (subset.reduce((s, p) => s + (p.riskUsd > 0 ? p.fundingUsd / p.riskUsd : 0), 0) / n).toFixed(4)
          )
        : null;
    const sleeveFillRate =
      scope === 'ALL' ? fillRatePct : params.sleeveStats[scope].fillRatePct;

    const missedInput =
      scope === 'ALL' ? resolvedGlobalMissed : params.missedFillStatsBySleeve?.[scope];
    const missStats = computeMissStats(subset, missedInput);
    const stopSlip =
      params.mode === 'AUTO_LIVE'
        ? computeStopSlippageQuantiles(subset)
        : { sampleSize: 0, meanBps: null, medianBps: null, p95Bps: null };

    const band = interpolateDriftBand(ref.bands, n);
    let status: SleeveDriftReport['status'] = 'CALIBRATING';
    let summary = `Sammle Stichprobe (${n}/15 Trades) — noch keine statistische Aussage.`;

    if (n >= 15 && avgTrueR !== null && band !== null) {
      if (avgTrueR >= band.p05AvgR) {
        status = 'IN_BAND';
        summary = `Im normalen 90%-Korridor [${band.p05AvgR >= 0 ? '+' : ''}${band.p05AvgR.toFixed(2)}R .. +${band.p90AvgR.toFixed(2)}R] für N=${n}.`;
      } else if (n < 50) {
        status = 'WATCH';
        summary = `Unter p05 (${band.p05AvgR.toFixed(2)}R), aber kleines N=${n} (<50) — nur beobachten, nicht überreagieren.`;
      } else {
        status = 'DRIFT_ALERT';
        summary = `Signifikanter Edge-Drift: Ø ${avgTrueR.toFixed(3)}R liegt bei N=${n} unter p05 (${band.p05AvgR.toFixed(3)}R)!`;
      }
    }

    return {
      scope,
      label,
      closedCount: n,
      winRatePct,
      avgTrueR,
      totalTrueR: Object.is(totalTrueR, -0) ? 0 : totalTrueR,
      avgFundingR,
      fillRatePct: sleeveFillRate,
      winnerMissRatePct: missStats.winnerMissRatePct,
      loserMissRatePct: missStats.loserMissRatePct,
      missedWinsCount: missStats.missedWinsCount,
      potentialWinsCount: missStats.potentialWinsCount,
      stopSlippageMedianBps: stopSlip.medianBps,
      stopSlippageP95Bps: stopSlip.p95Bps,
      stopSlippageSampleSize: stopSlip.sampleSize,
      referenceAvgR: ref.avgTrueR,
      referenceWinRatePct: ref.winRatePct,
      referenceFillRatePct: ref.fillRatePct,
      band,
      status,
      summary,
    };
  };

  const sleeves: SleeveDriftReport[] = [
    buildSleeveReport('ALL', 'Gesamt (Dual-Sleeve)'),
    buildSleeveReport('E1_PURE', 'Sleeve 1 · E1_PURE'),
    buildSleeveReport('S4B_XSEC', 'Sleeve 2 · S4B_XSEC'),
  ];

  let overallStatus: HealthSeverity = 'CALIBRATING';
  for (const check of executionPhysics) {
    if (SEVERITY_RANK[check.severity] > SEVERITY_RANK[overallStatus]) {
      overallStatus = check.severity;
    }
  }
  for (const sl of sleeves) {
    const mapped: HealthSeverity =
      sl.status === 'DRIFT_ALERT'
        ? 'ALERT'
        : sl.status === 'WATCH'
          ? 'WARN'
          : sl.status === 'IN_BAND'
            ? 'OK'
            : 'CALIBRATING';
    if (SEVERITY_RANK[mapped] > SEVERITY_RANK[overallStatus]) {
      overallStatus = mapped;
    }
  }

  return {
    generatedAtMs: nowMs,
    mode: params.mode,
    bybitEnv: envScope,
    referenceSource: FULLSTACK_48M_H3_REFERENCE.source,
    overallStatus,
    executionPhysics,
    sleeves,
    ...(altcoinGate1 ? { altcoinGate1 } : {}),
  };
}

export function formatWeeklyQuantReportText(params: {
  driftReport: DriftAttributionReport;
  gateScorecard: readonly GateScorecardRow[];
}): string {
  const { driftReport, gateScorecard } = params;
  const lines: string[] = [];
  lines.push(
    `Apex v7.2 Quant-Report (${driftReport.mode}${driftReport.bybitEnv !== 'ALL' ? ` · ${driftReport.bybitEnv}` : ''}) — Status: ${driftReport.overallStatus}`
  );
  lines.push('');
  lines.push('1) Sleeve Edge-Korridor (Live vs. 48M H3_EQUAL_RISK_700 C1 Ref):');
  for (const s of driftReport.sleeves) {
    const avg = s.avgTrueR !== null ? `${s.avgTrueR >= 0 ? '+' : ''}${s.avgTrueR.toFixed(3)}R` : '—';
    const wr = s.winRatePct !== null ? `${s.winRatePct.toFixed(1)}%` : '—';
    const band = s.band ? `[${s.band.p05AvgR.toFixed(2)}R .. +${s.band.p90AvgR.toFixed(2)}R]` : '[N<15]';
    const missTxt =
      s.winnerMissRatePct !== null
        ? ` | W-Miss ${s.winnerMissRatePct.toFixed(1)}% (${s.missedWinsCount}/${s.potentialWinsCount})`
        : '';
    const slipTxt =
      s.stopSlippageMedianBps !== null && s.stopSlippageP95Bps !== null
        ? ` | Stop-Slip Med ${s.stopSlippageMedianBps >= 0 ? '+' : ''}${s.stopSlippageMedianBps.toFixed(1)}/P95 ${s.stopSlippageP95Bps >= 0 ? '+' : ''}${s.stopSlippageP95Bps.toFixed(1)}bp (N=${s.stopSlippageSampleSize})`
        : '';
    lines.push(
      `  • ${s.label}: N=${s.closedCount} | Total ${s.totalTrueR >= 0 ? '+' : ''}${s.totalTrueR.toFixed(2)}R | Ø ${avg} (Ref +${s.referenceAvgR.toFixed(2)}R, 90%-Band ${band}) | WR ${wr}${missTxt}${slipTxt} → ${s.status}`
    );
  }
  lines.push('');
  lines.push('2) Execution-Physik (Tier 1):');
  for (const c of driftReport.executionPhysics) {
    lines.push(`  • ${c.label}: ${c.actualFormatted} (Ref ${c.referenceFormatted}, N=${c.sampleSize}) → ${c.severity}`);
  }
  if (driftReport.altcoinGate1) {
    const g1 = driftReport.altcoinGate1;
    lines.push(
      `  • Gate #1 Altcoin (ex-BTC/ETH/SOL): Stop-Slip Mean ${g1.stopSlippageMeanBps ?? '—'} / Med ${g1.stopSlippageMedianBps ?? '—'} / P95 ${g1.stopSlippageP95Bps ?? '—'} bp (N=${g1.stopSlippageSampleSize}) | All-In RT Mean ${g1.roundTripCostMeanBps ?? '—'} / Med ${g1.roundTripCostMedianBps ?? '—'} bp (N=${g1.roundTripCostSampleSize}, TIME_STOP=${g1.timeStopExcludedCount}, DELISTED=${g1.delistedExcludedCount})`
    );
  }
  if (gateScorecard.length > 0) {
    lines.push('');
    lines.push('3) Counterfactual Gate-ROI (Top Gates):');
    for (const g of gateScorecard.slice(0, 6)) {
      const saved = `${g.savedR >= 0 ? '+' : ''}${g.savedR.toFixed(2)}R`;
      lines.push(
        `  • ${g.label}: ${g.closedCount} gefüllt / ${g.totalIntercepted} geblockt | Saved ${saved} | PF ${g.phantomProfitFactor ?? '—'} → ${g.verdict}`
      );
    }
  }
  return lines.join('\n');
}
