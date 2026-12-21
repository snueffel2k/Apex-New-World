/**
 * Read-only diagnostic script (GATE_PROD_UNTOUCHED = ACTIVE, K stays 2):
 *  1) Post-MFE Break-Even (BE) Counterfactual on 1h closed klines (strictly causal, zero lookahead)
 *     over a fixed grid: triggerR in [0.8, 1.0, 1.2], stopOffsetR in [0.0, 0.1].
 *  2) 1Y Block-Bootstrap Monte Carlo proxy for Gate G5 (P(maxDD >= 25%) <= 15%).
 *
 * Strictly does NOT modify strategy, replay, benchmark scripts, or trial_register.json.
 *
 * Usage (full dataset on VPS / local):
 *   node --no-warnings scripts/diagnose-k2-exit-and-g5.ts
 *   node --no-warnings scripts/diagnose-k2-exit-and-g5.ts --trades /tmp/k1_e1.json,/tmp/k1_e2.json --db data/research_pit_48m.sqlite
 *   node --no-warnings scripts/diagnose-k2-exit-and-g5.ts --trades artifacts/fallc_baseline_trades_48m_noks.json --db data/research_pit_48m.sqlite
 *
 * Synthetic smoke verification (no external SQLite DB required):
 *   node --no-warnings scripts/diagnose-k2-exit-and-g5.ts --smoke --out-md /tmp/k2_exit_be_smoke.md
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { OhlcvBar } from '../src/shared/types.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import {
  buildMonthlyPitUniverseSchedule,
  formatUtcMonthKey,
  resolvePitRankMapForTs,
  type PitMonthlySchedule,
} from '../src/server/research/pitUniverse.ts';
import {
  DAY_MS,
  DEFAULT_RESEARCH_PIT_DB_PATH,
  ResearchPitStore,
} from '../src/server/research/researchPitStore.ts';

const TRIGGER_GRID: readonly number[] = [0.8, 1.0, 1.2];
const STOP_OFFSET_GRID: readonly number[] = [0.0, 0.1];
const DEFAULT_K1_E1_PATH = '/tmp/k1_e1.json';
const DEFAULT_K1_E2_PATH = '/tmp/k1_e2.json';
const DEFAULT_K0_FALLBACK_PATH = 'artifacts/fallc_baseline_trades_48m_noks.json';
const DEFAULT_OUT_MD = 'artifacts/k2_exit_be_counterfactual.md';
const TRIAL_K_FIXED = 2;

type SleeveBucket = 'E1_PURE' | 'S4B_SHORT';
type EraBucket = 'Era 1' | 'Era 2';

interface RawTradeDumpRow {
  positionId?: string;
  id?: string;
  symbol: string;
  sleeve?: string;
  rawSleeve?: string;
  side: string;
  openedAtMs: number;
  closedAtMs: number;
  entryDate?: string;
  exitDate?: string;
  halfYear?: string;
  era?: string;
  costTier?: string;
  rawCloseReason?: string;
  exitBucket?: string;
  entryPrice: number;
  initialSlPrice: number;
  exitPrice?: number | null;
  oneR?: number;
  slDistPct?: number;
  holdHours?: number;
  grossR?: number;
  feeSlipR?: number;
  fundingR?: number;
  netR?: number;
  net_true_R?: number;
  mfeR?: number;
  maeR?: number;
}

interface NormalizedTrade {
  positionId: string;
  symbol: string;
  sleeve: SleeveBucket;
  rawSleeve: string;
  side: 'LONG' | 'SHORT';
  openedAtMs: number;
  closedAtMs: number;
  era: EraBucket;
  exitBucket: string;
  rawCloseReason: string;
  entryPrice: number;
  initialSlPrice: number;
  oneR: number;
  holdHours: number;
  grossR: number;
  feeSlipR: number; // stored as <= 0 adverse cost
  fundingR: number;
  netR: number;
  pitRank: number | null;
}

interface TradeBeOutcome {
  trade: NormalizedTrade;
  cfNetR: number;
  cfExitReason: 'ORIG' | 'BE_STOP';
  armedAtMs: number | null;
  exitedAtMs: number;
  barsEvaluated: number;
  isSavedLoss: boolean; // original SL bucket (or netR < 0) rescued strictly better by BE
  isSavedSlBucket: boolean; // strictly exitBucket === 'SL' && BE fired && cfNetR > origNetR
  isChokedWinner: boolean; // original netR > 0 and BE fired with cfNetR < origNetR
  deltaR: number;
}

interface BucketMetrics {
  n: number;
  origTotalR: number;
  cfTotalR: number;
  netDeltaR: number;
  newAvgR: number;
  origAvgR: number;
  newPf: number | 'INF';
  origPf: number | 'INF';
  newWinRatePct: number;
  savedLossesCount: number;
  savedLossesDeltaR: number;
  savedSlCount: number;
  savedSlDeltaR: number;
  chokedWinnersCount: number;
  chokedWinnersDeltaR: number;
  beTriggeredCount: number;
  missingBarsCount: number;
}

interface DailyCurveMetrics {
  totalDays: number;
  sharpeAnn: number;
  dailyStdPct: number;
  dailyMeanPct: number;
  maxDdPct: number;
  maxDdR: number;
  endEquityUsd: number;
  dailyReturns: number[];
}

interface GridCellReport {
  id: string;
  triggerR: number | null;
  stopOffsetR: number | null;
  total: BucketMetrics;
  era1: BucketMetrics;
  era2: BucketMetrics;
  e1: BucketMetrics;
  s4b: BucketMetrics;
  curve: DailyCurveMetrics;
}

interface Mc1yResult {
  iterations: number;
  horizonDays: number;
  blockDays: number;
  seed: number;
  riskPct: number;
  probDd25Pct: number;
  probDd20Pct: number;
  probDd15Pct: number;
  ddMedianPct: number;
  ddP95Pct: number;
  ddP99Pct: number;
  retP05Pct: number;
  retMedianPct: number;
  retP95Pct: number;
  g5ThresholdPct: number;
  g5Status: 'PASS' | 'FAIL';
}

interface FilterSummary {
  sourceFiles: string[];
  sourceMode: 'EXPLICIT' | 'AUTO_K1_E1_E2' | 'AUTO_K0_FALLBACK' | 'SMOKE_SYNTHETIC';
  totalInput: number;
  dedupedCount: number;
  droppedS4bLong: number;
  droppedE1RankGtMax: number;
  droppedE1Unranked: number;
  droppedInvalid: number;
  keptCount: number;
  keptEra1: number;
  keptEra2: number;
  keptE1: number;
  keptS4b: number;
  eraSplitMs: number;
  startMs: number;
  endMs: number;
  k2DumpLabel: 'EXPLICIT_DUMP' | 'PROXY_FROM_FILTERED_K0_DUMP' | 'SMOKE_SYNTHETIC';
}

function round(val: number, digits = 4): number {
  if (!Number.isFinite(val)) return 0;
  const p = 10 ** digits;
  return Math.round(val * p) / p;
}

function fmtNum(val: number, digits = 2): string {
  if (!Number.isFinite(val)) return 'n/a';
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(digits)}`;
}

function fmtPlain(val: number, digits = 2): string {
  if (!Number.isFinite(val)) return 'n/a';
  return val.toFixed(digits);
}

function fmtPf(pf: number | 'INF'): string {
  if (pf === 'INF') return 'INF';
  return pf.toFixed(2);
}

function fmtDateUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function parseDateMs(raw: string, fallback: string): number {
  const s = (raw || fallback).trim();
  const ms = Date.parse(`${s}T00:00:00Z`);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid UTC date string: ${raw}`);
  }
  return ms;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const pos = Math.max(0, Math.min(1, q)) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  const w = pos - lo;
  return sorted[lo] * (1 - w) + sorted[hi] * w;
}

function isS4bRaw(row: RawTradeDumpRow): boolean {
  const s = (row.rawSleeve ?? row.sleeve ?? '').toUpperCase();
  return s.includes('S4B');
}

function extractTradeArray(parsed: unknown, filePath: string): RawTradeDumpRow[] {
  if (Array.isArray(parsed)) return parsed as RawTradeDumpRow[];
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.trades)) return obj.trades as RawTradeDumpRow[];
    if (Array.isArray(obj.positions)) return obj.positions as RawTradeDumpRow[];
  }
  throw new Error(`Unsupported trade JSON format in ${filePath}: expected array or { trades: [] }`);
}

function resolveDefaultTradeInputs(explicitRaw: string | undefined): {
  files: string[];
  mode: FilterSummary['sourceMode'];
} {
  if (explicitRaw && explicitRaw.trim().length > 0) {
    const files = explicitRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return { files, mode: 'EXPLICIT' };
  }
  if (fs.existsSync(DEFAULT_K1_E1_PATH) && fs.existsSync(DEFAULT_K1_E2_PATH)) {
    return { files: [DEFAULT_K1_E1_PATH, DEFAULT_K1_E2_PATH], mode: 'AUTO_K1_E1_E2' };
  }
  return { files: [DEFAULT_K0_FALLBACK_PATH], mode: 'AUTO_K0_FALLBACK' };
}

function computeProfitFactor(values: readonly number[]): number | 'INF' {
  let winSum = 0;
  let lossSum = 0;
  for (const v of values) {
    if (v > 0) winSum += v;
    else if (v < 0) lossSum += v;
  }
  const absLoss = Math.abs(lossSum);
  if (absLoss <= 1e-12) return winSum > 0 ? 'INF' : 0;
  return winSum / absLoss;
}

/**
 * Strictly causal post-MFE break-even simulation on closed 1h klines.
 *
 * Rules (conservative, zero intrabar lookahead):
 * 1) Only closed 1h bars whose interval overlaps [openedAtMs, closedAtMs] are evaluated.
 * 2) If BE stop is already armed from a PRIOR closed bar, check BE stop hit FIRST
 *    (before any HWM/TP assumption on the same bar). If hit, exit at `stopOffsetR`.
 * 3) If BE stop is NOT yet armed:
 *    - If bar adverse extreme hits original SL (<= -1.0R), original SL wins on this bar; do not arm.
 *    - Else if bar favorable extreme reaches >= triggerR, arm BE effective from the NEXT closed bar.
 * 4) BE exit net R = stopOffsetR + feeSlipCostR (<= 0) + proratedFundingR.
 * 5) Trades never stopped by BE retain their exact original realized netR.
 */
function simulateTradeBe(
  trade: NormalizedTrade,
  bars: readonly OhlcvBar[],
  triggerR: number | null,
  stopOffsetR: number | null
): TradeBeOutcome {
  if (triggerR === null || stopOffsetR === null) {
    return {
      trade,
      cfNetR: trade.netR,
      cfExitReason: 'ORIG',
      armedAtMs: null,
      exitedAtMs: trade.closedAtMs,
      barsEvaluated: 0,
      isSavedLoss: false,
      isSavedSlBucket: false,
      isChokedWinner: false,
      deltaR: 0,
    };
  }

  // Filter strictly to closed 1h bars overlapping [openedAtMs, closedAtMs]
  const relevant: OhlcvBar[] = [];
  for (const b of bars) {
    const barCloseMs = b.open_time + ONE_HOUR_MS;
    if (barCloseMs <= trade.openedAtMs) continue;
    if (b.open_time >= trade.closedAtMs) break;
    relevant.push(b);
  }

  const isLong = trade.side === 'LONG';
  const entry = trade.entryPrice;
  const oneR = trade.oneR;
  let armedAtMs: number | null = null;

  for (const b of relevant) {
    const barCloseMs = b.open_time + ONE_HOUR_MS;
    const barFavR = isLong ? (b.high - entry) / oneR : (entry - b.low) / oneR;
    const barAdvR = isLong ? (b.low - entry) / oneR : (entry - b.high) / oneR;

    // Conservative rule: BE/SL check comes BEFORE updating HWM/TP on the same bar.
    if (armedAtMs !== null) {
      if (barAdvR <= stopOffsetR) {
        const beExitMs = Math.min(barCloseMs, trade.closedAtMs);
        const beHoldHours = Math.max(0, (beExitMs - trade.openedAtMs) / ONE_HOUR_MS);
        const fundingProratedR =
          trade.holdHours > 0
            ? trade.fundingR * Math.min(1, beHoldHours / trade.holdHours)
            : trade.fundingR;
        const cfNetR = stopOffsetR + trade.feeSlipR + fundingProratedR;
        const deltaR = cfNetR - trade.netR;
        const isSavedLoss = trade.netR < 0 && cfNetR > trade.netR;
        const isSavedSlBucket = trade.exitBucket === 'SL' && cfNetR > trade.netR;
        const isChokedWinner = trade.netR > 0 && cfNetR < trade.netR;
        return {
          trade,
          cfNetR,
          cfExitReason: 'BE_STOP',
          armedAtMs,
          exitedAtMs: beExitMs,
          barsEvaluated: relevant.length,
          isSavedLoss,
          isSavedSlBucket,
          isChokedWinner,
          deltaR,
        };
      }
      continue;
    }

    // Not armed yet: original SL wins if touched on this bar (no same-bar rescue).
    if (barAdvR <= -1.0) {
      break;
    }
    // Arm BE strictly after bar close (takes effect on the next closed bar).
    if (barFavR >= triggerR) {
      armedAtMs = barCloseMs;
    }
  }

  return {
    trade,
    cfNetR: trade.netR,
    cfExitReason: 'ORIG',
    armedAtMs,
    exitedAtMs: trade.closedAtMs,
    barsEvaluated: relevant.length,
    isSavedLoss: false,
    isSavedSlBucket: false,
    isChokedWinner: false,
    deltaR: 0,
  };
}

function summarizeBucket(outcomes: readonly TradeBeOutcome[]): BucketMetrics {
  const n = outcomes.length;
  if (n === 0) {
    return {
      n: 0,
      origTotalR: 0,
      cfTotalR: 0,
      netDeltaR: 0,
      newAvgR: 0,
      origAvgR: 0,
      newPf: 0,
      origPf: 0,
      newWinRatePct: 0,
      savedLossesCount: 0,
      savedLossesDeltaR: 0,
      savedSlCount: 0,
      savedSlDeltaR: 0,
      chokedWinnersCount: 0,
      chokedWinnersDeltaR: 0,
      beTriggeredCount: 0,
      missingBarsCount: 0,
    };
  }

  let origTotalR = 0;
  let cfTotalR = 0;
  let wins = 0;
  let savedLossesCount = 0;
  let savedLossesDeltaR = 0;
  let savedSlCount = 0;
  let savedSlDeltaR = 0;
  let chokedWinnersCount = 0;
  let chokedWinnersDeltaR = 0;
  let beTriggeredCount = 0;
  let missingBarsCount = 0;
  const origArr: number[] = [];
  const cfArr: number[] = [];

  for (const o of outcomes) {
    origTotalR += o.trade.netR;
    cfTotalR += o.cfNetR;
    origArr.push(o.trade.netR);
    cfArr.push(o.cfNetR);
    if (o.cfNetR > 0) wins += 1;
    if (o.cfExitReason === 'BE_STOP') beTriggeredCount += 1;
    if (o.barsEvaluated === 0) missingBarsCount += 1;
    if (o.isSavedLoss) {
      savedLossesCount += 1;
      savedLossesDeltaR += o.deltaR;
    }
    if (o.isSavedSlBucket) {
      savedSlCount += 1;
      savedSlDeltaR += o.deltaR;
    }
    if (o.isChokedWinner) {
      chokedWinnersCount += 1;
      chokedWinnersDeltaR += o.deltaR;
    }
  }

  return {
    n,
    origTotalR: round(origTotalR, 4),
    cfTotalR: round(cfTotalR, 4),
    netDeltaR: round(cfTotalR - origTotalR, 4),
    newAvgR: round(cfTotalR / n, 4),
    origAvgR: round(origTotalR / n, 4),
    newPf: computeProfitFactor(cfArr),
    origPf: computeProfitFactor(origArr),
    newWinRatePct: round((wins / n) * 100, 2),
    savedLossesCount,
    savedLossesDeltaR: round(savedLossesDeltaR, 4),
    savedSlCount,
    savedSlDeltaR: round(savedSlDeltaR, 4),
    chokedWinnersCount,
    chokedWinnersDeltaR: round(chokedWinnersDeltaR, 4),
    beTriggeredCount,
    missingBarsCount,
  };
}

function buildDailyCurve(
  outcomes: readonly TradeBeOutcome[],
  startMs: number,
  endMs: number,
  riskPct: number,
  initialEquityUsd: number
): DailyCurveMetrics {
  const byDayR = new Map<number, number>();
  for (const o of outcomes) {
    const dayKey = Math.floor(o.exitedAtMs / DAY_MS) * DAY_MS;
    byDayR.set(dayKey, (byDayR.get(dayKey) ?? 0) + o.cfNetR);
  }

  const firstDay = Math.floor(startMs / DAY_MS) * DAY_MS;
  const lastDay = Math.floor(endMs / DAY_MS) * DAY_MS;
  const dailyReturns: number[] = [];

  let equity = initialEquityUsd;
  let peakEquity = initialEquityUsd;
  let maxDdPct = 0;

  let cumR = 0;
  let peakR = 0;
  let maxDdR = 0;

  for (let d = firstDay; d <= lastDay; d += DAY_MS) {
    const r = byDayR.get(d) ?? 0;
    const ret = (r * riskPct) / 100;
    dailyReturns.push(ret);

    equity *= 1 + ret;
    if (equity > peakEquity) peakEquity = equity;
    const ddPct = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
    if (ddPct > maxDdPct) maxDdPct = ddPct;

    cumR += r;
    if (cumR > peakR) peakR = cumR;
    const ddR = peakR - cumR;
    if (ddR > maxDdR) maxDdR = ddR;
  }

  const n = dailyReturns.length;
  const mean = n > 0 ? dailyReturns.reduce((s, x) => s + x, 0) / n : 0;
  let varSum = 0;
  for (const x of dailyReturns) varSum += (x - mean) * (x - mean);
  const std = n > 1 ? Math.sqrt(varSum / (n - 1)) : 0;
  const sharpeAnn = std > 1e-12 ? (mean / std) * Math.sqrt(365) : 0;

  return {
    totalDays: n,
    sharpeAnn: round(sharpeAnn, 4),
    dailyStdPct: round(std * 100, 4),
    dailyMeanPct: round(mean * 100, 4),
    maxDdPct: round(maxDdPct, 2),
    maxDdR: round(maxDdR, 2),
    endEquityUsd: round(equity, 2),
    dailyReturns,
  };
}

function run1yBlockBootstrapMc(
  dailyReturns: readonly number[],
  opts: {
    iterations: number;
    horizonDays: number;
    blockDays: number;
    seed: number;
    riskPct: number;
  }
): Mc1yResult {
  const n = dailyReturns.length;
  const iterations = Math.max(100, Math.trunc(opts.iterations));
  const horizonDays = Math.max(30, Math.trunc(opts.horizonDays));
  const blockDays = Math.max(1, Math.min(Math.max(1, n), Math.trunc(opts.blockDays)));
  const rng = mulberry32(opts.seed);

  if (n === 0) {
    return {
      iterations,
      horizonDays,
      blockDays,
      seed: opts.seed,
      riskPct: opts.riskPct,
      probDd25Pct: 0,
      probDd20Pct: 0,
      probDd15Pct: 0,
      ddMedianPct: 0,
      ddP95Pct: 0,
      ddP99Pct: 0,
      retP05Pct: 0,
      retMedianPct: 0,
      retP95Pct: 0,
      g5ThresholdPct: 15.0,
      g5Status: 'PASS',
    };
  }

  const maxDds = new Float64Array(iterations);
  const rets = new Float64Array(iterations);
  let hit25 = 0;
  let hit20 = 0;
  let hit15 = 0;

  for (let it = 0; it < iterations; it++) {
    let eq = 1.0;
    let peak = 1.0;
    let maxDd = 0;
    let day = 0;

    while (day < horizonDays) {
      const startIdx = Math.floor(rng() * n);
      for (let j = 0; j < blockDays && day < horizonDays; j++) {
        const ret = dailyReturns[(startIdx + j) % n];
        eq *= Math.max(0.01, 1 + ret);
        if (eq > peak) peak = eq;
        const dd = peak > 0 ? (peak - eq) / peak : 0;
        if (dd > maxDd) maxDd = dd;
        day += 1;
      }
    }

    const ddPct = maxDd * 100;
    maxDds[it] = ddPct;
    rets[it] = (eq - 1) * 100;
    if (ddPct >= 25.0) hit25 += 1;
    if (ddPct >= 20.0) hit20 += 1;
    if (ddPct >= 15.0) hit15 += 1;
  }

  const sortedDd = Array.from(maxDds).sort((a, b) => a - b);
  const sortedRet = Array.from(rets).sort((a, b) => a - b);
  const probDd25Pct = round((hit25 / iterations) * 100, 2);

  return {
    iterations,
    horizonDays,
    blockDays,
    seed: opts.seed,
    riskPct: opts.riskPct,
    probDd25Pct,
    probDd20Pct: round((hit20 / iterations) * 100, 2),
    probDd15Pct: round((hit15 / iterations) * 100, 2),
    ddMedianPct: round(quantileSorted(sortedDd, 0.5), 2),
    ddP95Pct: round(quantileSorted(sortedDd, 0.95), 2),
    ddP99Pct: round(quantileSorted(sortedDd, 0.99), 2),
    retP05Pct: round(quantileSorted(sortedRet, 0.05), 2),
    retMedianPct: round(quantileSorted(sortedRet, 0.5), 2),
    retP95Pct: round(quantileSorted(sortedRet, 0.95), 2),
    g5ThresholdPct: 15.0,
    g5Status: probDd25Pct <= 15.0 ? 'PASS' : 'FAIL',
  };
}

function buildSmokeFixtures(startMs: number, endMs: number): {
  trades: NormalizedTrade[];
  barsBySymbol: Map<string, OhlcvBar[]>;
  filterSummary: FilterSummary;
} {
  const midMs = startMs + (endMs - startMs) / 2;
  const barsBySymbol = new Map<string, OhlcvBar[]>();
  const trades: NormalizedTrade[] = [];

  const mkBars = (
    sym: string,
    openMs: number,
    closePrices: Array<{ h: number; l: number; c: number }>
  ): void => {
    const existing = barsBySymbol.get(sym) ?? [];
    for (let i = 0; i < closePrices.length; i++) {
      const p = closePrices[i];
      existing.push({
        open_time: openMs + i * ONE_HOUR_MS,
        open: i === 0 ? 100 : closePrices[i - 1].c,
        high: p.h,
        low: p.l,
        close: p.c,
        volume: 1000,
      });
    }
    barsBySymbol.set(sym, existing);
  };

  // Trade 1 (Era 1, E1_PURE LONG): reaches +1.05R then hits SL -> saved by BE(0.8/1.0)
  const t1Open = startMs + 5 * DAY_MS;
  mkBars('BTCUSDT', t1Open, [
    { h: 103.2, l: 99.6, c: 102.5 }, // +1.07R (oneR=3) -> arms BE 0.8 & 1.0
    { h: 102.8, l: 99.0, c: 99.5 },  // pulls back below 0.0R & 0.1R -> BE stop triggers
    { h: 99.5, l: 96.8, c: 97.0 },   // original SL (-1.0R)
  ]);
  trades.push({
    positionId: 'smoke-1',
    symbol: 'BTCUSDT',
    sleeve: 'E1_PURE',
    rawSleeve: 'E1_PURE',
    side: 'LONG',
    openedAtMs: t1Open,
    closedAtMs: t1Open + 3 * ONE_HOUR_MS,
    era: t1Open + 3 * ONE_HOUR_MS < midMs ? 'Era 1' : 'Era 2',
    exitBucket: 'SL',
    rawCloseReason: 'SL',
    entryPrice: 100,
    initialSlPrice: 97,
    oneR: 3,
    holdHours: 3,
    grossR: -1.0,
    feeSlipR: -0.05,
    fundingR: -0.01,
    netR: -1.06,
    pitRank: 1,
  });

  // Trade 2 (Era 1, S4B_SHORT SHORT): drops to +1.3R, retests entry, then wins +2.2R -> choked by BE
  const t2Open = startMs + 15 * DAY_MS;
  mkBars('ETHUSDT', t2Open, [
    { h: 100.5, l: 96.0, c: 97.2 },  // +1.33R fav (oneR=3) -> arms all triggers
    { h: 100.4, l: 97.0, c: 98.5 },  // retests +0.13R adverse -> chokes BE(0.0/0.1)
    { h: 98.5, l: 93.4, c: 93.6 },   // original winner +2.2R
  ]);
  trades.push({
    positionId: 'smoke-2',
    symbol: 'ETHUSDT',
    sleeve: 'S4B_SHORT',
    rawSleeve: 'S4B_XSEC',
    side: 'SHORT',
    openedAtMs: t2Open,
    closedAtMs: t2Open + 3 * ONE_HOUR_MS,
    era: t2Open + 3 * ONE_HOUR_MS < midMs ? 'Era 1' : 'Era 2',
    exitBucket: 'Trail/Chandelier',
    rawCloseReason: 'CHANDELIER',
    entryPrice: 100,
    initialSlPrice: 103,
    oneR: 3,
    holdHours: 3,
    grossR: 2.2,
    feeSlipR: -0.06,
    fundingR: 0.02,
    netR: 2.16,
    pitRank: 2,
  });

  // Trade 3 (Era 2, E1_PURE LONG): immediate SL, never triggers BE
  const t3Open = midMs + 10 * DAY_MS;
  mkBars('SOLUSDT', t3Open, [
    { h: 101.0, l: 96.5, c: 96.8 },  // immediate SL before trigger
  ]);
  trades.push({
    positionId: 'smoke-3',
    symbol: 'SOLUSDT',
    sleeve: 'E1_PURE',
    rawSleeve: 'E1_PURE',
    side: 'LONG',
    openedAtMs: t3Open,
    closedAtMs: t3Open + ONE_HOUR_MS,
    era: 'Era 2',
    exitBucket: 'SL',
    rawCloseReason: 'SL',
    entryPrice: 100,
    initialSlPrice: 97,
    oneR: 3,
    holdHours: 1,
    grossR: -1.0,
    feeSlipR: -0.06,
    fundingR: 0,
    netR: -1.06,
    pitRank: 3,
  });

  // Trade 4 (Era 2, S4B_SHORT SHORT): reaches +0.95R then hits SL -> saved only by trigger 0.8
  const t4Open = midMs + 25 * DAY_MS;
  mkBars('XRPUSDT', t4Open, [
    { h: 100.3, l: 97.15, c: 98.0 }, // +0.95R fav -> arms 0.8 only
    { h: 100.5, l: 98.2, c: 100.2 }, // BE 0.8 triggers
    { h: 103.2, l: 100.0, c: 103.0 },
  ]);
  trades.push({
    positionId: 'smoke-4',
    symbol: 'XRPUSDT',
    sleeve: 'S4B_SHORT',
    rawSleeve: 'S4B_XSEC',
    side: 'SHORT',
    openedAtMs: t4Open,
    closedAtMs: t4Open + 3 * ONE_HOUR_MS,
    era: 'Era 2',
    exitBucket: 'SL',
    rawCloseReason: 'SL',
    entryPrice: 100,
    initialSlPrice: 103,
    oneR: 3,
    holdHours: 3,
    grossR: -1.0,
    feeSlipR: -0.08,
    fundingR: 0.01,
    netR: -1.07,
    pitRank: 4,
  });

  // Trade 5 (Era 2, E1_PURE LONG): clean winner without pullback
  const t5Open = midMs + 40 * DAY_MS;
  mkBars('BTCUSDT', t5Open, [
    { h: 103.5, l: 100.2, c: 103.2 },
    { h: 106.5, l: 102.8, c: 106.0 },
  ]);
  trades.push({
    positionId: 'smoke-5',
    symbol: 'BTCUSDT',
    sleeve: 'E1_PURE',
    rawSleeve: 'E1_PURE',
    side: 'LONG',
    openedAtMs: t5Open,
    closedAtMs: t5Open + 2 * ONE_HOUR_MS,
    era: 'Era 2',
    exitBucket: 'Trail/Chandelier',
    rawCloseReason: 'CHANDELIER',
    entryPrice: 100,
    initialSlPrice: 97,
    oneR: 3,
    holdHours: 2,
    grossR: 2.0,
    feeSlipR: -0.05,
    fundingR: -0.01,
    netR: 1.94,
    pitRank: 1,
  });

  const filterSummary: FilterSummary = {
    sourceFiles: ['<synthetic-smoke>'],
    sourceMode: 'SMOKE_SYNTHETIC',
    totalInput: trades.length,
    dedupedCount: trades.length,
    droppedS4bLong: 0,
    droppedE1RankGtMax: 0,
    droppedE1Unranked: 0,
    droppedInvalid: 0,
    keptCount: trades.length,
    keptEra1: trades.filter((t) => t.era === 'Era 1').length,
    keptEra2: trades.filter((t) => t.era === 'Era 2').length,
    keptE1: trades.filter((t) => t.sleeve === 'E1_PURE').length,
    keptS4b: trades.filter((t) => t.sleeve === 'S4B_SHORT').length,
    eraSplitMs: midMs,
    startMs,
    endMs,
    k2DumpLabel: 'SMOKE_SYNTHETIC',
  };

  return { trades, barsBySymbol, filterSummary };
}

function loadFromDiskAndPitStore(opts: {
  tradeFiles: string[];
  sourceMode: FilterSummary['sourceMode'];
  dbPath: string;
  startMs: number;
  endMs: number;
  e1MaxPitRank: number;
}): {
  trades: NormalizedTrade[];
  barsBySymbol: Map<string, OhlcvBar[]>;
  filterSummary: FilterSummary;
} {
  for (const fp of opts.tradeFiles) {
    if (!fs.existsSync(fp)) {
      throw new Error(`Trade dump not found: ${fp}`);
    }
  }
  if (!fs.existsSync(opts.dbPath)) {
    throw new Error(`Research PIT SQLite DB not found: ${opts.dbPath}`);
  }

  const rawRows: RawTradeDumpRow[] = [];
  for (const fp of opts.tradeFiles) {
    const text = fs.readFileSync(fp, 'utf8');
    const parsed: unknown = JSON.parse(text);
    rawRows.push(...extractTradeArray(parsed, fp));
  }

  const seenIds = new Set<string>();
  const deduped: RawTradeDumpRow[] = [];
  for (const r of rawRows) {
    const key =
      r.positionId ?? r.id ?? `${r.symbol}:${r.side}:${r.openedAtMs}:${r.closedAtMs}`;
    if (seenIds.has(key)) continue;
    seenIds.add(key);
    deduped.push(r);
  }

  const store = new ResearchPitStore(opts.dbPath);
  const barsBySymbol = new Map<string, OhlcvBar[]>();
  const trades: NormalizedTrade[] = [];
  let droppedS4bLong = 0;
  let droppedE1RankGtMax = 0;
  let droppedE1Unranked = 0;
  let droppedInvalid = 0;
  const eraSplitMs = opts.startMs + (opts.endMs - opts.startMs) / 2;

  try {
    const pitSchedule: PitMonthlySchedule = buildMonthlyPitUniverseSchedule(store, {
      startMs: opts.startMs,
      endMs: opts.endMs,
      minMaturityDays: 180,
      medianTurnoverDays: 180,
      enterTopN: 40,
      exitKeepTopN: 50,
    });

    const minMaxBySymbol = new Map<string, { minOpen: number; maxClose: number }>();

    for (const r of deduped) {
      const posId = String(
        r.positionId ?? r.id ?? `${r.symbol}:${r.side}:${r.openedAtMs}:${r.closedAtMs}`
      );
      const sideUpper = String(r.side ?? '').toUpperCase();
      if (sideUpper !== 'LONG' && sideUpper !== 'SHORT') {
        droppedInvalid += 1;
        continue;
      }

      const isS4b = isS4bRaw(r);
      // K=2 filter rule #1: drop S4B LONG
      if (isS4b && sideUpper === 'LONG') {
        droppedS4bLong += 1;
        continue;
      }

      const rankMap = resolvePitRankMapForTs(pitSchedule, r.openedAtMs);
      const pitRank = rankMap.get(r.symbol) ?? null;

      // K=2 filter rule #2: for E1_PURE enforce PIT-Rank <= 15
      if (!isS4b) {
        if (pitRank === null) {
          droppedE1Unranked += 1;
          continue;
        }
        if (pitRank > opts.e1MaxPitRank) {
          droppedE1RankGtMax += 1;
          continue;
        }
      }

      const entryPrice = Number(r.entryPrice);
      const initialSlPrice = Number(r.initialSlPrice);
      const rawOneR = Number(r.oneR);
      const oneR =
        Number.isFinite(rawOneR) && rawOneR > 0
          ? rawOneR
          : Math.abs(entryPrice - initialSlPrice);
      const netR = Number(r.netR ?? r.net_true_R);
      const openedAtMs = Number(r.openedAtMs);
      const closedAtMs = Number(r.closedAtMs);

      if (
        !Number.isFinite(entryPrice) ||
        entryPrice <= 0 ||
        !Number.isFinite(oneR) ||
        oneR <= 0 ||
        !Number.isFinite(netR) ||
        !Number.isFinite(openedAtMs) ||
        !Number.isFinite(closedAtMs)
      ) {
        droppedInvalid += 1;
        continue;
      }

      const holdHours =
        Number.isFinite(Number(r.holdHours)) && Number(r.holdHours) >= 0
          ? Number(r.holdHours)
          : Math.max(0, (closedAtMs - openedAtMs) / ONE_HOUR_MS);
      const feeSlipR = -Math.abs(Number.isFinite(Number(r.feeSlipR)) ? Number(r.feeSlipR) : 0);
      const fundingR = Number.isFinite(Number(r.fundingR)) ? Number(r.fundingR) : 0;
      const grossR = Number.isFinite(Number(r.grossR)) ? Number(r.grossR) : netR - feeSlipR - fundingR;
      const era: EraBucket =
        r.era === 'Era 1' || r.era === 'Era 2'
          ? r.era
          : closedAtMs < eraSplitMs
            ? 'Era 1'
            : 'Era 2';

      const prevRange = minMaxBySymbol.get(r.symbol);
      if (!prevRange) {
        minMaxBySymbol.set(r.symbol, { minOpen: openedAtMs, maxClose: closedAtMs });
      } else {
        if (openedAtMs < prevRange.minOpen) prevRange.minOpen = openedAtMs;
        if (closedAtMs > prevRange.maxClose) prevRange.maxClose = closedAtMs;
      }

      trades.push({
        positionId: posId,
        symbol: r.symbol,
        sleeve: isS4b ? 'S4B_SHORT' : 'E1_PURE',
        rawSleeve: r.rawSleeve ?? r.sleeve ?? (isS4b ? 'S4B_XSEC' : 'E1_PURE'),
        side: sideUpper,
        openedAtMs,
        closedAtMs,
        era,
        exitBucket: r.exitBucket ?? 'Sonstige',
        rawCloseReason: r.rawCloseReason ?? '',
        entryPrice,
        initialSlPrice,
        oneR,
        holdHours,
        grossR,
        feeSlipR,
        fundingR,
        netR,
        pitRank,
      });
    }

    trades.sort((a, b) => a.closedAtMs - b.closedAtMs || a.positionId.localeCompare(b.positionId));

    // Read-only bulk kline load per symbol covering its active trade window
    for (const [sym, range] of minMaxBySymbol.entries()) {
      const klines = store.getKlines(
        sym,
        '1h',
        range.minOpen - 2 * ONE_HOUR_MS,
        range.maxClose + 2 * ONE_HOUR_MS
      );
      barsBySymbol.set(sym, klines);
    }

    const filterSummary: FilterSummary = {
      sourceFiles: opts.tradeFiles,
      sourceMode: opts.sourceMode,
      totalInput: rawRows.length,
      dedupedCount: deduped.length,
      droppedS4bLong,
      droppedE1RankGtMax,
      droppedE1Unranked,
      droppedInvalid,
      keptCount: trades.length,
      keptEra1: trades.filter((t) => t.era === 'Era 1').length,
      keptEra2: trades.filter((t) => t.era === 'Era 2').length,
      keptE1: trades.filter((t) => t.sleeve === 'E1_PURE').length,
      keptS4b: trades.filter((t) => t.sleeve === 'S4B_SHORT').length,
      eraSplitMs,
      startMs: opts.startMs,
      endMs: opts.endMs,
      k2DumpLabel:
        opts.sourceMode === 'AUTO_K0_FALLBACK' ||
        (droppedS4bLong > 0 || droppedE1RankGtMax > 0)
          ? 'PROXY_FROM_FILTERED_K0_DUMP'
          : 'EXPLICIT_DUMP',
    };

    // Keep unused import reference valid via month key metadata sanity if needed
    void formatUtcMonthKey(opts.startMs);

    return { trades, barsBySymbol, filterSummary };
  } finally {
    store.close();
  }
}

function renderMarkdown(args: {
  filter: FilterSummary;
  reports: readonly GridCellReport[];
  mcBase: Mc1yResult;
  mcBest: { cell: GridCellReport; mc: Mc1yResult };
  dbPath: string;
  riskPct: number;
  initialEquityUsd: number;
  e1MaxPitRank: number;
  elapsedSec: string;
}): string {
  const { filter, reports, mcBase, mcBest } = args;
  const baseline = reports[0];
  const gridOnly = reports.slice(1);
  const bothPos = gridOnly.filter((r) => r.era1.netDeltaR > 0 && r.era2.netDeltaR > 0 && r.total.netDeltaR > 0);
  const e1Pos = gridOnly.filter((r) => r.era1.netDeltaR > 0);
  const e2Pos = gridOnly.filter((r) => r.era2.netDeltaR > 0);
  const deltas = gridOnly.map((r) => r.total.netDeltaR).sort((a, b) => a - b);
  const medianDelta = quantileSorted(deltas, 0.5);

  const plateauVerdict =
    bothPos.length >= 4
      ? 'BROAD_ERA_SYMMETRIC_PLATEAU'
      : bothPos.length >= 2
        ? 'PARTIAL_SYMMETRIC_CLUSTER'
        : bothPos.length === 1
          ? 'ISOLATED_SPIKE_WARN'
          : 'NO_ERA_SYMMETRIC_GAIN';

  const lines: string[] = [
    '# K=2 Exit-BE Counterfactual & G5 Proxy Diagnostic',
    '',
    `- **Governance:** \`GATE_PROD_UNTOUCHED = ACTIVE\` | \`K = ${TRIAL_K_FIXED}\` (unverändert) | Read-Only Post-Processing`,
    `- **Quelle:** \`${filter.sourceMode}\` (${filter.sourceFiles.map((f) => `\`${f}\``).join(', ')})`,
    `- **PIT-DB:** \`${args.dbPath}\` | **Zeitraum:** \`${fmtDateUtc(filter.startMs)}\` .. \`${fmtDateUtc(filter.endMs)}\` | **Era-Split:** \`${fmtDateUtc(filter.eraSplitMs)}\``,
    `- **Data-Status (K=2):** \`${filter.k2DumpLabel}\``,
    `- **Filter (` + `\`K=2\`: kein \`S4B LONG\`, \`E1_PURE PIT-Rank <= ${args.e1MaxPitRank}\`` + `):** input=\`${filter.totalInput}\`, deduped=\`${filter.dedupedCount}\`, droppedS4bLong=\`${filter.droppedS4bLong}\`, droppedE1RankGtMax=\`${filter.droppedE1RankGtMax}\`, droppedE1Unranked=\`${filter.droppedE1Unranked}\`, droppedInvalid=\`${filter.droppedInvalid}\` -> **kept=\`${filter.keptCount}\`** (\`Era1=${filter.keptEra1}\`, \`Era2=${filter.keptEra2}\`, \`E1=${filter.keptE1}\`, \`S4B=${filter.keptS4b}\`)`,
    `- **Kurven-Parameter:** \`riskPct=${args.riskPct}%\`, \`initialEquity=$${args.initialEquityUsd}\`, **Laufzeit:** \`${args.elapsedSec}s\``,
    '',
    '> **Kausalitäts-Regel (Zero Lookahead):** BE wird ausschließlich nach Schluss einer `1h`-Kerze scharfgeschaltet (wirksam ab der *nächsten* Kerze). Ist auf einer Kerze sowohl `SL (-1.0R)` als auch `triggerR` erreicht, gewinnt `SL` (keine Same-Bar-Rettung). Ist BE bereits scharfgeschaltet, wird der BE-Stop **vor** jedem weiteren HWM/TP geprüft. Ausstiegskosten nutzen `-Math.abs(feeSlipR)` plus zeitanteilig proratiertes `fundingR`.',
    '',
    '## 1. Gesamt-Raster (`E1_PURE` + `S4B_SHORT`)',
    '',
    '| Regel | BE-Exits | SavedLoss (n / ΔR) | SavedSL (n / ΔR) | ChokedWin (n / ΔR) | Net ΔR | Total R | Avg R | PF | Win% | MaxDD% (Δ) | DailyStd% | Sharpe (Δ) |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];

  for (const r of reports) {
    const dDd = r.curve.maxDdPct - baseline.curve.maxDdPct;
    const dSh = r.curve.sharpeAnn - baseline.curve.sharpeAnn;
    lines.push(
      `| \`${r.id}\` | ${r.total.beTriggeredCount} | ${r.total.savedLossesCount} / ${fmtNum(r.total.savedLossesDeltaR)} | ${r.total.savedSlCount} / ${fmtNum(r.total.savedSlDeltaR)} | ${r.total.chokedWinnersCount} / ${fmtNum(r.total.chokedWinnersDeltaR)} | ${fmtNum(r.total.netDeltaR)} | ${fmtPlain(r.total.cfTotalR)} | ${fmtNum(r.total.newAvgR, 4)} | ${fmtPf(r.total.newPf)} | ${fmtPlain(r.total.newWinRatePct, 1)}% | ${fmtPlain(r.curve.maxDdPct)}% (${fmtNum(dDd)}%) | ${fmtPlain(r.curve.dailyStdPct, 3)}% | ${fmtPlain(r.curve.sharpeAnn, 2)} (${fmtNum(dSh, 2)}) |`
    );
  }

  lines.push(
    '',
    `- **Plateau-Diagnose:** \`${plateauVerdict}\` — \`${bothPos.length}/${gridOnly.length}\` Rasterpunkte in **beiden** Eras positiv (\`Era1 > 0: ${e1Pos.length}/${gridOnly.length}\`, \`Era2 > 0: ${e2Pos.length}/${gridOnly.length}\`), Median ΔR=\`${fmtNum(medianDelta)}\`, Range=\`[${fmtNum(deltas[0] ?? 0)}, ${fmtNum(deltas[deltas.length - 1] ?? 0)}]\`.`,
    '',
    '## 2. Era-Split (`Era 1` vs. `Era 2`)',
    '',
    '| Regel | Era1 Saved / Choked | Era 1 ΔR | Era 1 AvgR | Era 1 PF | Era2 Saved / Choked | Era 2 ΔR | Era 2 AvgR | Era 2 PF |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
  );

  for (const r of reports) {
    lines.push(
      `| \`${r.id}\` | ${r.era1.savedLossesCount} / ${r.era1.chokedWinnersCount} | ${fmtNum(r.era1.netDeltaR)} | ${fmtNum(r.era1.newAvgR, 4)} | ${fmtPf(r.era1.newPf)} | ${r.era2.savedLossesCount} / ${r.era2.chokedWinnersCount} | ${fmtNum(r.era2.netDeltaR)} | ${fmtNum(r.era2.newAvgR, 4)} | ${fmtPf(r.era2.newPf)} |`
    );
  }

  lines.push(
    '',
    '## 3. Sleeve-Split (`E1_PURE` vs. `S4B_SHORT`)',
    '',
    '| Regel | E1 Saved / Choked | E1 ΔR | E1 AvgR | E1 PF | S4B Saved / Choked | S4B ΔR | S4B AvgR | S4B PF |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
  );

  for (const r of reports) {
    lines.push(
      `| \`${r.id}\` | ${r.e1.savedLossesCount} / ${r.e1.chokedWinnersCount} | ${fmtNum(r.e1.netDeltaR)} | ${fmtNum(r.e1.newAvgR, 4)} | ${fmtPf(r.e1.newPf)} | ${r.s4b.savedLossesCount} / ${r.s4b.chokedWinnersCount} | ${fmtNum(r.s4b.netDeltaR)} | ${fmtNum(r.s4b.newAvgR, 4)} | ${fmtPf(r.s4b.newPf)} |`
    );
  }

  const missingBarsCount = gridOnly[0]?.total.missingBarsCount ?? 0;
  if (missingBarsCount > 0) {
    lines.push(
      '',
      `> **Hinweis:** \`${missingBarsCount}\` Trades hatten \`0\` überlappende \`1h\`-Kerzen im Store (unverändert auf Original-R belassen).`
    );
  }

  lines.push(
    '',
    '## 4. `G5` (1Y Block-Bootstrap Monte Carlo)',
    '',
    `- **Hinweis:** Im Repo existiert keine eingebaute 1Y-Monte-Carlo-Funktion (\`statsV2.ts\` enthält \`runBlockBootstrapMeanR\`, und \`evaluateMainnetGatesG1ToG5\` erhält \`mc1yProbDd25Pct: null\`).`,
    `- **Wertung:** **\`${filter.k2DumpLabel}\`** — bei gefiltertem \`K=0\`-Dump ausdrücklich **nicht** als offizielles \`G5\`-Ergebnis werten (Slot-/Cross-Sleeve-Interaktionen eines nativen \`K=2\`-Replays fehlen).`,
    `- **Methodik:** Zirkulärer Moving-Block-Bootstrap (\`mulberry32\`, Seed \`${mcBase.seed}\`, \`${mcBase.iterations}\` Pfade, Horizont \`${mcBase.horizonDays}d\`, Block \`${mcBase.blockDays}d\`, \`riskPct=${mcBase.riskPct}%\`).`,
    '',
    '| Variante | P(DD >= 25%) | G5 (<= 15.0%) | P(DD >= 20%) | P(DD >= 15%) | DD Median | DD P95 | DD P99 | 1Y Ret P05 / Med / P95 |',
    '| :--- | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| \`${baseline.id}\` | ${fmtPlain(mcBase.probDd25Pct)}% | \`${mcBase.g5Status}\` | ${fmtPlain(mcBase.probDd20Pct)}% | ${fmtPlain(mcBase.probDd15Pct)}% | ${fmtPlain(mcBase.ddMedianPct)}% | ${fmtPlain(mcBase.ddP95Pct)}% | ${fmtPlain(mcBase.ddP99Pct)}% | ${fmtNum(mcBase.retP05Pct, 1)}% / ${fmtNum(mcBase.retMedianPct, 1)}% / ${fmtNum(mcBase.retP95Pct, 1)}% |`,
    `| \`${mcBest.cell.id}\` | ${fmtPlain(mcBest.mc.probDd25Pct)}% | \`${mcBest.mc.g5Status}\` | ${fmtPlain(mcBest.mc.probDd20Pct)}% | ${fmtPlain(mcBest.mc.probDd15Pct)}% | ${fmtPlain(mcBest.mc.ddMedianPct)}% | ${fmtPlain(mcBest.mc.ddP95Pct)}% | ${fmtPlain(mcBest.mc.ddP99Pct)}% | ${fmtNum(mcBest.mc.retP05Pct, 1)}% / ${fmtNum(mcBest.mc.retMedianPct, 1)}% / ${fmtNum(mcBest.mc.retP95Pct, 1)}% |`,
    '',
    '## 5. Hinweis zu offenen / nicht ausgeführten Änderungen',
    '',
    '- Keine Strategie-, Replay-, Benchmark- oder `trial_register.json`-Änderungen durchgeführt (`GATE_PROD_UNTOUCHED = ACTIVE`, `K` bleibt `2`).',
    ''
  );

  return lines.join('\n');
}

async function main(): Promise<void> {
  const t0 = Date.now();
  const { values } = parseArgs({
    options: {
      smoke: { type: 'boolean', default: false },
      trades: { type: 'string', default: '' },
      db: { type: 'string', default: DEFAULT_RESEARCH_PIT_DB_PATH },
      from: { type: 'string', default: '2022-12-01' },
      to: { type: 'string', default: '2026-12-01' },
      'out-md': { type: 'string', default: DEFAULT_OUT_MD },
      'e1-max-pit-rank': { type: 'string', default: '15' },
      'risk-pct': { type: 'string', default: '0.5' },
      'initial-equity': { type: 'string', default: '700' },
      'mc-iters': { type: 'string', default: '10000' },
      'mc-block-days': { type: 'string', default: '5' },
      'mc-seed': { type: 'string', default: '42' },
    },
  });

  const isSmoke = Boolean(values.smoke);
  const startMs = parseDateMs(values.from ?? '2022-12-01', '2022-12-01');
  const endMs = parseDateMs(values.to ?? '2026-12-01', '2026-12-01');
  const e1MaxPitRank = Math.max(1, Number.parseInt(values['e1-max-pit-rank'] ?? '15', 10) || 15);
  const riskPct = Number.parseFloat(values['risk-pct'] ?? '0.5') || 0.5;
  const initialEquityUsd = Number.parseFloat(values['initial-equity'] ?? '700') || 700;
  const mcIters = isSmoke ? 500 : Math.max(100, Number.parseInt(values['mc-iters'] ?? '10000', 10) || 10000);
  const mcBlockDays = Math.max(1, Number.parseInt(values['mc-block-days'] ?? '5', 10) || 5);
  const mcSeed = Number.parseInt(values['mc-seed'] ?? '42', 10) || 42;
  const dbPath = (values.db ?? DEFAULT_RESEARCH_PIT_DB_PATH).trim();
  const outMdPath = (values['out-md'] ?? DEFAULT_OUT_MD).trim();

  const fixture = isSmoke
    ? buildSmokeFixtures(startMs, endMs)
    : (() => {
        const resolved = resolveDefaultTradeInputs(values.trades);
        return loadFromDiskAndPitStore({
          tradeFiles: resolved.files,
          sourceMode: resolved.mode,
          dbPath,
          startMs,
          endMs,
          e1MaxPitRank,
        });
      })();

  const configs: Array<{ id: string; triggerR: number | null; stopOffsetR: number | null }> = [
    { id: 'BASE_NO_BE', triggerR: null, stopOffsetR: null },
  ];
  for (const trig of TRIGGER_GRID) {
    for (const off of STOP_OFFSET_GRID) {
      configs.push({
        id: `BE_${trig.toFixed(1)}R_SL${off >= 0 ? '+' : ''}${off.toFixed(1)}R`,
        triggerR: trig,
        stopOffsetR: off,
      });
    }
  }

  const reports: GridCellReport[] = configs.map((cfg) => {
    const outcomes = fixture.trades.map((tr) =>
      simulateTradeBe(tr, fixture.barsBySymbol.get(tr.symbol) ?? [], cfg.triggerR, cfg.stopOffsetR)
    );
    const total = summarizeBucket(outcomes);
    const era1 = summarizeBucket(outcomes.filter((o) => o.trade.era === 'Era 1'));
    const era2 = summarizeBucket(outcomes.filter((o) => o.trade.era === 'Era 2'));
    const e1 = summarizeBucket(outcomes.filter((o) => o.trade.sleeve === 'E1_PURE'));
    const s4b = summarizeBucket(outcomes.filter((o) => o.trade.sleeve === 'S4B_SHORT'));
    const curve = buildDailyCurve(outcomes, startMs, endMs, riskPct, initialEquityUsd);
    return {
      id: cfg.id,
      triggerR: cfg.triggerR,
      stopOffsetR: cfg.stopOffsetR,
      total,
      era1,
      era2,
      e1,
      s4b,
      curve,
    };
  });

  const baseline = reports[0];
  const bestCell = reports
    .slice(1)
    .reduce((best, cur) => (cur.total.netDeltaR > best.total.netDeltaR ? cur : best), reports[1]);

  const mcOpts = {
    iterations: mcIters,
    horizonDays: 365,
    blockDays: mcBlockDays,
    seed: mcSeed,
    riskPct,
  };
  const mcBase = run1yBlockBootstrapMc(baseline.curve.dailyReturns, mcOpts);
  const mcBest = run1yBlockBootstrapMc(bestCell.curve.dailyReturns, mcOpts);
  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(2);

  const md = renderMarkdown({
    filter: fixture.filterSummary,
    reports,
    mcBase,
    mcBest: { cell: bestCell, mc: mcBest },
    dbPath: isSmoke ? '<synthetic-smoke>' : dbPath,
    riskPct,
    initialEquityUsd,
    e1MaxPitRank,
    elapsedSec,
  });

  fs.mkdirSync(path.dirname(outMdPath), { recursive: true });
  fs.writeFileSync(outMdPath, md, 'utf8');

  const bothPosCount = reports
    .slice(1)
    .filter((r) => r.era1.netDeltaR > 0 && r.era2.netDeltaR > 0 && r.total.netDeltaR > 0).length;

  console.log(
    [
      `[K2-DIAG] mode=${fixture.filterSummary.sourceMode} label=${fixture.filterSummary.k2DumpLabel} K=${TRIAL_K_FIXED} GATE_PROD_UNTOUCHED=ACTIVE elapsed=${elapsedSec}s`,
      `[FILTER] in=${fixture.filterSummary.totalInput} kept=${fixture.filterSummary.keptCount} (E1=${fixture.filterSummary.keptE1}, S4B=${fixture.filterSummary.keptS4b}, Era1=${fixture.filterSummary.keptEra1}, Era2=${fixture.filterSummary.keptEra2})`,
      `[BASE] n=${baseline.total.n} totalR=${fmtPlain(baseline.total.cfTotalR)} avgR=${fmtNum(baseline.total.newAvgR, 4)} pf=${fmtPf(baseline.total.newPf)} maxDD=${fmtPlain(baseline.curve.maxDdPct)}% sharpe=${fmtPlain(baseline.curve.sharpeAnn, 2)}`,
      `[BEST_BE] ${bestCell.id} netDeltaR=${fmtNum(bestCell.total.netDeltaR)} savedLoss=${bestCell.total.savedLossesCount}(${fmtNum(bestCell.total.savedLossesDeltaR)}) chokedWin=${bestCell.total.chokedWinnersCount}(${fmtNum(bestCell.total.chokedWinnersDeltaR)}) bothErasPos=${bothPosCount}/${reports.length - 1}`,
      `[G5_PROXY] base P(DD>=25%)=${fmtPlain(mcBase.probDd25Pct)}% (${mcBase.g5Status}) | best=${fmtPlain(mcBest.probDd25Pct)}% (${mcBest.g5Status}) iters=${mcBase.iterations}`,
      `[OUT] ${outMdPath}`,
    ].join('\n')
  );
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
