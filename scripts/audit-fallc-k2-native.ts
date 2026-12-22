/**
 * Read-only acceptance & audit script for Fall-C Trial K=2 (`K2_E1_TOP15_LIQUIDITY`).
 *
 * Strictly `GATE_PROD_UNTOUCHED = ACTIVE`:
 * - Does NOT modify `src/server/*`, `docs/research/trial_register.json`,
 *   `scripts/benchmark-fallc-k1.ts`, or `scripts/benchmark-fallc-k2.ts`.
 * - Runs ONLY `C1_VIP0_BASE` and `C2_POST_CASCADE` in parallel (`--concurrency 2`),
 *   persists native trade & daily-equity dumps, and emits the 4-section Go/No-Go audit report
 *   including official G5 (1Y circular moving-block bootstrap on native daily equity returns).
 *
 * Usage (full 48M PIT dataset):
 *   node --no-warnings scripts/audit-fallc-k2-native.ts
 *
 * Recompute audit & G5 from existing dumps in seconds:
 *   node --no-warnings scripts/audit-fallc-k2-native.ts --from-dumps
 *
 * Smoke verification (no external SQLite DB required):
 *   node --no-warnings scripts/audit-fallc-k2-native.ts --smoke --dumps-dir /tmp/k2_audit_smoke --out-md /tmp/k2_audit_smoke/report.md --out-json /tmp/k2_audit_smoke/report.json
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type {
  BybitInstrumentSpec,
  OhlcvBar,
  PositionRecord,
  RuntimeConfig,
} from '../src/shared/types.ts';
import { APEX_V7_UNIVERSE, MAJ10_SYMBOLS } from '../src/shared/universe.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import {
  type CostPresetId,
  type FourWayRSummary,
  type TradeFourWayR,
} from '../src/server/research/costModel.ts';
import {
  buildMonthlyPitUniverseSchedule,
  buildVersionedManifest,
  formatUtcMonthKey,
  instrumentsMapFromManifest,
  type PitMonthlySchedule,
  resolvePitRankMapForTs,
  resolvePitUniverseForTs,
} from '../src/server/research/pitUniverse.ts';
import {
  DAY_MS,
  DEFAULT_RESEARCH_PIT_DB_PATH,
  ResearchPitStore,
} from '../src/server/research/researchPitStore.ts';
import {
  type ReplayKillSwitchEvent,
  runFullStackReplay,
} from '../src/server/verification/fullStackReplay.ts';
import type { InvariantViolation } from '../src/server/verification/invariantOracle.ts';

const TRIAL_K = 2;
const TRIAL_ID = 'K2_E1_TOP15_LIQUIDITY';
const E1_MAX_PIT_RANK = 15;
const INITIAL_EQUITY_USD = 700;
const G5_THRESHOLD_DD_PCT = 25.0;
const G5_MAX_PROB_PCT = 15.0;
const G5_HORIZON_DAYS = 365;
const G5_SEED = 42;
const G5_PRIMARY_BLOCK = 5;
const G5_BLOCK_GRID: readonly number[] = [3, 5, 10];

type AuditPresetKey = 'C1_VIP0_BASE' | 'C2_POST_CASCADE';
const AUDIT_PRESETS: readonly AuditPresetKey[] = ['C1_VIP0_BASE', 'C2_POST_CASCADE'];

const PRESET_SLIPPAGE_MAP: Record<AuditPresetKey, CostPresetId> = {
  C1_VIP0_BASE: 'C1_VIP0_BASE',
  C2_POST_CASCADE: 'C2_POST_CASCADE',
};

const PRESET_DUMP_SUFFIX: Record<AuditPresetKey, string> = {
  C1_VIP0_BASE: 'c1_vip0',
  C2_POST_CASCADE: 'c2_cascade',
};

// Official K=2 reference benchmark numbers for side-by-side parity verification
const K2_BENCHMARK_REF: Record<
  AuditPresetKey,
  { n: number; netR: number; finalEq: number; maxDdPct: number }
> = {
  C1_VIP0_BASE: { n: 1152, netR: 125.8225, finalEq: 1387.4825, maxDdPct: 18.3615 },
  C2_POST_CASCADE: { n: 1151, netR: 66.487, finalEq: 936.4147, maxDdPct: 21.1996 },
};

const HALF_YEAR_LIST: readonly string[] = [
  '2022-H2',
  '2023-H1',
  '2023-H2',
  '2024-H1',
  '2024-H2',
  '2025-H1',
  '2025-H2',
  '2026-H1',
  '2026-H2',
];

interface LoadedBenchmarkData {
  symbols: string[];
  bars1hBySymbol: Map<string, OhlcvBar[]>;
  fundingBySymbol: Map<string, Map<number, number>>;
  deliveryTimeBySymbol: Map<string, number>;
  instruments: Map<string, BybitInstrumentSpec>;
  pitSchedule: PitMonthlySchedule;
  startMs: number;
  endMs: number;
}

interface AuditTradeRow {
  positionId: string;
  symbol: string;
  sleeve: 'E1_PURE' | 'S4B_SHORT' | 'S4B_LONG';
  rawSleeve: string;
  side: 'LONG' | 'SHORT';
  openedAtMs: number;
  closedAtMs: number;
  halfYear: string;
  era: 'Era 1' | 'Era 2';
  pitRank: number | null;
  entryPrice: number;
  initialSlPrice: number;
  slDistPct: number;
  coinAtrPct: number | null;
  grossR: number;
  feeSlipR: number;
  fundingR: number;
  netR: number;
  grossPriceUsd: number;
  feeSlippageUsd: number;
  fundingUsd: number;
  netTrueUsd: number;
  riskUsd: number;
  rawCloseReason: string;
}

interface TradeDumpFile {
  meta: {
    presetKey: AuditPresetKey;
    slippagePreset: CostPresetId;
    trialId: string;
    multipleTestingK: number;
    mode: 'smoke' | 'full';
    startMs: number;
    endMs: number;
    midMs: number;
    elapsedSec: number;
    initialEquityUsd: number;
    finalEquityUsd: number;
    replayIntrabarMaxDdPct: number;
    dailyCloseMaxDdPct: number;
    walletDbDriftUsd: number;
    oracleViolations: number;
    violationCodes: string[];
    killSwitchEvent: ReplayKillSwitchEvent | null;
    s4bLongCount: number;
    e1RankGt15Count: number;
    e1UnrankedCount: number;
    fourWayR: FourWayRSummary;
    manifestSnapshotId?: string;
    manifestUniverseSize?: number;
    manifestMonths?: number;
    manifestScheduleHash?: string;
  };
  trades: AuditTradeRow[];
}

interface DailyEquityRow {
  dayTsMs: number;
  date: string;
  tradeCount: number;
  netR: number;
  netUsd: number;
  equityUsd: number;
  dailyRetPct: number;
  drawdownPct: number;
}

interface DailyDumpFile {
  presetKey: AuditPresetKey;
  slippagePreset: CostPresetId;
  mode: 'smoke' | 'full';
  startMs: number;
  endMs: number;
  initialEquityUsd: number;
  finalEquityUsd: number;
  intrabarMaxDdPct: number;
  dailyCloseMaxDdPct: number;
  intrabarRatio: number;
  totalDays: number;
  days: DailyEquityRow[];
}

interface WorkerSummaryAck {
  presetKey: AuditPresetKey;
  elapsedSec: number;
  tradeCount: number;
  netR: number;
  finalEquityUsd: number;
  intrabarMaxDdPct: number;
  dailyCloseMaxDdPct: number;
  s4bLongCount: number;
  e1RankGt15Count: number;
  killSwitchTriggered: boolean;
}

interface G5BootstrapResult {
  presetKey: AuditPresetKey;
  blockSize: number;
  iterations: number;
  horizonDays: number;
  seed: number;
  probDd25Pct: number;
  probDd20Pct: number;
  probDd15Pct: number;
  g5Status: 'PASS' | 'FAIL';
  intrabarRatio: number;
  intrabarScaleFactor: number;
  probScaledDd25Pct: number;
  ddP50Pct: number;
  ddP95Pct: number;
  ddP99Pct: number;
  retP05Pct: number;
  retP50Pct: number;
  retP95Pct: number;
}

interface GroupStats {
  n: number;
  winRatePct: number;
  grossR: number;
  feeSlipR: number;
  fundingR: number;
  netR: number;
  avgNetR: number;
  pf: number | 'INF';
}

interface SymbolStatsRow extends GroupStats {
  symbol: string;
  era1NetR: number;
  era2NetR: number;
}

interface EraSplitBucketRow {
  label: string;
  era1: GroupStats;
  era2: GroupStats;
  total: GroupStats;
}

function round4(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(4)) : 0;
}

function round6(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(6)) : 0;
}

function fmtNum(n: number, digits = 2): string {
  return Number.isFinite(n) ? n.toFixed(digits) : '0';
}

function pfJson(n: number): number | 'INF' {
  return Number.isFinite(n) ? Number(n.toFixed(4)) : n > 0 ? 'INF' : 0;
}

function fmtPf(pf: number | 'INF'): string {
  return pf === 'INF' ? 'INF' : pf.toFixed(2);
}

function calcProfitFactorFromR(values: readonly number[]): number {
  let pos = 0;
  let neg = 0;
  for (const r of values) {
    if (r > 0) pos += r;
    else if (r < 0) neg += Math.abs(r);
  }
  return neg > 0 ? pos / neg : pos > 0 ? Number.POSITIVE_INFINITY : 0;
}

function summarizeGroup(rows: readonly AuditTradeRow[]): GroupStats {
  let grossR = 0;
  let feeSlipR = 0;
  let fundingR = 0;
  let netR = 0;
  let wins = 0;
  const netArr: number[] = [];

  for (const r of rows) {
    grossR += r.grossR;
    feeSlipR += r.feeSlipR;
    fundingR += r.fundingR;
    netR += r.netR;
    netArr.push(r.netR);
    if (r.netR > 0) wins += 1;
  }

  const n = rows.length;
  return {
    n,
    winRatePct: n > 0 ? round4((wins / n) * 100) : 0,
    grossR: round4(grossR),
    feeSlipR: round4(feeSlipR),
    fundingR: round4(fundingR),
    netR: round4(netR),
    avgNetR: n > 0 ? round4(netR / n) : 0,
    pf: pfJson(calcProfitFactorFromR(netArr)),
  };
}

function parseDateMs(raw: string, fallback: string): number {
  const iso = raw.trim() || fallback;
  const full = iso.includes('T') ? iso : `${iso}T00:00:00Z`;
  const ms = Date.parse(full);
  if (!Number.isFinite(ms)) throw new Error(`Invalid date argument: ${raw}`);
  return ms;
}

function formatHalfYearUtc(tsMs: number): string {
  const d = new Date(tsMs);
  const year = d.getUTCFullYear();
  const half = d.getUTCMonth() < 6 ? 'H1' : 'H2';
  return `${year}-${half}`;
}

function getDumpPaths(dumpsDir: string, presetKey: AuditPresetKey): {
  tradesPath: string;
  dailyPath: string;
} {
  const suffix = PRESET_DUMP_SUFFIX[presetKey];
  return {
    tradesPath: path.join(dumpsDir, `fallc_k2_trades_${suffix}.json`),
    dailyPath: path.join(dumpsDir, `fallc_k2_daily_${suffix}.json`),
  };
}

/**
 * Computes strictly causal Wilder ATR(14) / Close (%) using only 1h bars
 * fully closed at or before `entryTsMs` (`open_time + ONE_HOUR_MS <= entryTsMs`).
 */
function computeCausalAtr14Pct(
  bars: readonly OhlcvBar[] | undefined,
  entryTsMs: number,
  period = 14
): number | null {
  if (!bars || bars.length < period + 1) return null;

  // Binary search for the last bar whose close timestamp <= entryTsMs
  let lo = 0;
  let hi = bars.length - 1;
  let endIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].open_time + ONE_HOUR_MS <= entryTsMs) {
      endIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (endIdx < period) return null;

  const startIdx = Math.max(0, endIdx - 250);
  if (endIdx - startIdx < period) return null;

  let atrSum = 0;
  for (let i = startIdx + 1; i <= startIdx + period; i++) {
    const cur = bars[i];
    const prev = bars[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    atrSum += tr;
  }
  let atr = atrSum / period;
  for (let i = startIdx + period + 1; i <= endIdx; i++) {
    const cur = bars[i];
    const prev = bars[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    atr = (atr * (period - 1) + tr) / period;
  }

  const close = bars[endIdx].close;
  if (!Number.isFinite(close) || close <= 0 || !Number.isFinite(atr)) return null;
  return round4((atr / close) * 100);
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

function runNativeDailyBlockBootstrapG5(params: {
  presetKey: AuditPresetKey;
  dailyReturns: readonly number[];
  intrabarRatio: number;
  blockSize: number;
  iterations: number;
  horizonDays: number;
  seed: number;
}): G5BootstrapResult {
  const n = params.dailyReturns.length;
  const iterations = Math.max(1, Math.trunc(params.iterations));
  const blockSize = Math.max(1, Math.min(Math.max(1, n), Math.trunc(params.blockSize)));
  const horizonDays = Math.max(1, Math.trunc(params.horizonDays));
  const intrabarScaleFactor = Math.max(
    1,
    Number.isFinite(params.intrabarRatio) ? params.intrabarRatio : 1
  );

  if (n === 0) {
    return {
      presetKey: params.presetKey,
      blockSize,
      iterations,
      horizonDays,
      seed: params.seed,
      probDd25Pct: 0,
      probDd20Pct: 0,
      probDd15Pct: 0,
      g5Status: 'PASS',
      intrabarRatio: 1,
      intrabarScaleFactor: 1,
      probScaledDd25Pct: 0,
      ddP50Pct: 0,
      ddP95Pct: 0,
      ddP99Pct: 0,
      retP05Pct: 0,
      retP50Pct: 0,
      retP95Pct: 0,
    };
  }

  const rng = mulberry32(params.seed);
  const maxDds = new Float64Array(iterations);
  const endRets = new Float64Array(iterations);
  let countDd25 = 0;
  let countDd20 = 0;
  let countDd15 = 0;
  let countScaledDd25 = 0;
  const blocksNeeded = Math.ceil(horizonDays / blockSize);

  for (let p = 0; p < iterations; p++) {
    let eq = 1.0;
    let peak = 1.0;
    let maxDd = 0;
    let day = 0;

    for (let k = 0; k < blocksNeeded && day < horizonDays; k++) {
      const startIdx = Math.floor(rng() * n);
      for (let j = 0; j < blockSize && day < horizonDays; j++) {
        const ret = params.dailyReturns[(startIdx + j) % n];
        eq = Math.max(0, eq * (1 + ret));
        if (eq > peak) peak = eq;
        const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
        if (dd > maxDd) maxDd = dd;
        day += 1;
      }
    }

    maxDds[p] = maxDd;
    endRets[p] = (eq - 1.0) * 100;
    if (maxDd >= 25.0) countDd25 += 1;
    if (maxDd >= 20.0) countDd20 += 1;
    if (maxDd >= 15.0) countDd15 += 1;
    if (maxDd * intrabarScaleFactor >= G5_THRESHOLD_DD_PCT) countScaledDd25 += 1;
  }

  const sortedDds = Array.from(maxDds).sort((a, b) => a - b);
  const sortedRets = Array.from(endRets).sort((a, b) => a - b);
  const probDd25Pct = (countDd25 / iterations) * 100;
  const probDd20Pct = (countDd20 / iterations) * 100;
  const probDd15Pct = (countDd15 / iterations) * 100;
  const probScaledDd25Pct = (countScaledDd25 / iterations) * 100;

  return {
    presetKey: params.presetKey,
    blockSize,
    iterations,
    horizonDays,
    seed: params.seed,
    probDd25Pct: round4(probDd25Pct),
    probDd20Pct: round4(probDd20Pct),
    probDd15Pct: round4(probDd15Pct),
    g5Status: probDd25Pct <= G5_MAX_PROB_PCT ? 'PASS' : 'FAIL',
    intrabarRatio: round4(params.intrabarRatio),
    intrabarScaleFactor: round4(intrabarScaleFactor),
    probScaledDd25Pct: round4(probScaledDd25Pct),
    ddP50Pct: round4(quantileSorted(sortedDds, 0.5)),
    ddP95Pct: round4(quantileSorted(sortedDds, 0.95)),
    ddP99Pct: round4(quantileSorted(sortedDds, 0.99)),
    retP05Pct: round4(quantileSorted(sortedRets, 0.05)),
    retP50Pct: round4(quantileSorted(sortedRets, 0.5)),
    retP95Pct: round4(quantileSorted(sortedRets, 0.95)),
  };
}

function buildDailyEquitySeriesFromTrades(params: {
  presetKey: AuditPresetKey;
  slippagePreset: CostPresetId;
  mode: 'smoke' | 'full';
  startMs: number;
  endMs: number;
  initialEquityUsd: number;
  finalEquityUsd: number;
  intrabarMaxDdPct: number;
  trades: readonly AuditTradeRow[];
}): DailyDumpFile {
  const byDayUsd = new Map<number, number>();
  const byDayR = new Map<number, number>();
  const byDayCount = new Map<number, number>();

  for (const t of params.trades) {
    const dayTs = Math.floor(t.closedAtMs / DAY_MS) * DAY_MS;
    byDayUsd.set(dayTs, (byDayUsd.get(dayTs) ?? 0) + t.netTrueUsd);
    byDayR.set(dayTs, (byDayR.get(dayTs) ?? 0) + t.netR);
    byDayCount.set(dayTs, (byDayCount.get(dayTs) ?? 0) + 1);
  }

  const firstDay = Math.floor(params.startMs / DAY_MS) * DAY_MS;
  const lastDay = Math.floor(params.endMs / DAY_MS) * DAY_MS;
  const days: DailyEquityRow[] = [];

  let eqPrev = params.initialEquityUsd;
  let peakEq = params.initialEquityUsd;
  let dailyCloseMaxDdPct = 0;

  for (let d = firstDay; d <= lastDay; d += DAY_MS) {
    const netUsd = byDayUsd.get(d) ?? 0;
    const netR = byDayR.get(d) ?? 0;
    const tradeCount = byDayCount.get(d) ?? 0;
    const eqCur = eqPrev + netUsd;
    const dailyRetPct = eqPrev > 0 ? (eqCur - eqPrev) / eqPrev : 0;
    if (eqCur > peakEq) peakEq = eqCur;
    const drawdownPct = peakEq > 0 && eqCur < peakEq ? ((peakEq - eqCur) / peakEq) * 100 : 0;
    if (drawdownPct > dailyCloseMaxDdPct) dailyCloseMaxDdPct = drawdownPct;

    days.push({
      dayTsMs: d,
      date: new Date(d).toISOString().slice(0, 10),
      tradeCount,
      netR: round6(netR),
      netUsd: round4(netUsd),
      equityUsd: round4(eqCur),
      dailyRetPct: Number.isFinite(dailyRetPct) ? Number(dailyRetPct.toFixed(8)) : 0,
      drawdownPct: round4(drawdownPct),
    });

    eqPrev = eqCur;
  }

  const intrabarRatio =
    dailyCloseMaxDdPct > 0 ? params.intrabarMaxDdPct / dailyCloseMaxDdPct : 1.0;

  return {
    presetKey: params.presetKey,
    slippagePreset: params.slippagePreset,
    mode: params.mode,
    startMs: params.startMs,
    endMs: params.endMs,
    initialEquityUsd: params.initialEquityUsd,
    finalEquityUsd: round4(params.finalEquityUsd),
    intrabarMaxDdPct: round4(params.intrabarMaxDdPct),
    dailyCloseMaxDdPct: round4(dailyCloseMaxDdPct),
    intrabarRatio: round4(intrabarRatio),
    totalDays: days.length,
    days,
  };
}

function countE1RankViolations(
  positions: readonly PositionRecord[],
  pitSchedule: PitMonthlySchedule,
  maxRank: number
): { gtMax: number; unranked: number } {
  let gtMax = 0;
  let unranked = 0;
  for (const p of positions) {
    if (p.sleeve === 'S4B_XSEC') continue;
    const rankMap = resolvePitRankMapForTs(pitSchedule, p.openedAtMs);
    const rank = rankMap.get(p.symbol);
    if (rank === undefined) unranked += 1;
    else if (rank > maxRank) gtMax += 1;
  }
  return { gtMax, unranked };
}

/**
 * Deterministic 14-day replay slice (with 680h warmup bars for E1/S4B indicators)
 * identical to `scripts/benchmark-fallc-k2.ts` so `--smoke` exercises `e1MaxPitRank: 15`.
 */
function buildSmokeMarketSlice(): LoadedBenchmarkData {
  const extraAlts = APEX_V7_UNIVERSE.filter((s) => !MAJ10_SYMBOLS.includes(s)).slice(0, 8);
  const symbols = [...MAJ10_SYMBOLS, ...extraAlts];
  const baseOpenMs = Date.UTC(2026, 7, 1, 0, 0, 0);
  const warmupBars = 680;
  const evalBars = 14 * 24;
  const totalBars = warmupBars + evalBars;
  const startMs = baseOpenMs + warmupBars * ONE_HOUR_MS;
  const endMs = baseOpenMs + (totalBars - 2) * ONE_HOUR_MS;

  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const fundingBySymbol = new Map<string, Map<number, number>>();
  const instruments = new Map<string, BybitInstrumentSpec>();
  const deliveryTimeBySymbol = new Map<string, number>();

  deliveryTimeBySymbol.set(symbols[symbols.length - 1], startMs + 9 * DAY_MS);

  symbols.forEach((sym, symIdx) => {
    const bars: OhlcvBar[] = [];
    let p = 100 + symIdx * 20;
    for (let i = 0; i < totalBars; i++) {
      const cyc = (i + symIdx * 3) % 72;
      let r = 0.0045;
      if (cyc >= 14 && cyc <= 15) r = -0.003;
      else if (cyc >= 24 && cyc <= 26) r = -0.0075;
      else if (cyc === 27 || cyc === 28) r = 0.009;
      else if (cyc >= 54 && cyc <= 57) r = -0.017;

      const open = p;
      const close = Math.max(5, open * (1 + r));
      const high = Math.max(open, close) * 1.003;
      const low = Math.min(open, close) * 0.997;
      bars.push({
        open_time: baseOpenMs + i * ONE_HOUR_MS,
        open: Number(open.toFixed(4)),
        high: Number(high.toFixed(4)),
        low: Number(low.toFixed(4)),
        close: Number(close.toFixed(4)),
        volume: Math.max(10_000, 1_000_000 - symIdx * 40_000),
      });
      p = close;
    }
    bars1hBySymbol.set(sym, bars);

    const fundMap = new Map<number, number>();
    const switchAt = startMs + 5 * DAY_MS;
    for (let ts = baseOpenMs; ts <= endMs; ts += ONE_HOUR_MS) {
      const isSwitcher = symIdx === 1;
      const ivHours = isSwitcher && ts >= switchAt ? 4 : 8;
      if (Math.floor(ts / ONE_HOUR_MS) % ivHours === 0) {
        fundMap.set(ts, isSwitcher && ts >= switchAt ? 0.00008 : 0.0001);
      }
    }
    fundingBySymbol.set(sym, fundMap);

    instruments.set(sym, {
      symbol: sym,
      minQty: sym === 'BTCUSDT' ? 0.001 : 0.1,
      qtyStep: sym === 'BTCUSDT' ? 0.001 : 0.1,
      tickSize: 0.001,
      minNotionalUsd: 5,
      maxLeverage: 20,
      fundingIntervalMin: 480,
      contractStatus: 'Trading',
    });
  });

  const monthKeys = Array.from(
    new Set([formatUtcMonthKey(startMs), formatUtcMonthKey(endMs)])
  ).sort();
  const months = monthKeys.map((monthKey) => {
    const [y, m] = monthKey.split('-').map(Number);
    return {
      monthKey,
      asOfMs: Date.UTC(y, m - 1, 1, 0, 0, 0),
      symbols: [...symbols].sort(),
    };
  });
  const byMonthKey = new Map<string, string[]>(months.map((m) => [m.monthKey, m.symbols]));
  const rankByMonthKey = new Map<string, Map<string, number>>();
  for (const m of months) {
    const rm = new Map<string, number>();
    symbols.forEach((sym, idx) => rm.set(sym, idx + 1));
    rankByMonthKey.set(m.monthKey, rm);
  }
  const scheduleHash = crypto.createHash('sha256').update(JSON.stringify(months)).digest('hex');

  return {
    symbols,
    bars1hBySymbol,
    fundingBySymbol,
    deliveryTimeBySymbol,
    instruments,
    pitSchedule: {
      months,
      byMonthKey,
      rankByMonthKey,
      allSymbols: [...symbols].sort(),
      scheduleHash,
    },
    startMs,
    endMs,
  };
}

function loadFullFromPitStore(
  dbPath: string,
  startMs: number,
  endMs: number
): LoadedBenchmarkData {
  if (!fs.existsSync(dbPath)) {
    throw new Error(
      `Research PIT DB not found at ${dbPath}. Run scripts/backfill-pit-48m.ts first.`
    );
  }
  const store = new ResearchPitStore(dbPath);
  try {
    const pitSchedule = buildMonthlyPitUniverseSchedule(store, {
      startMs,
      endMs,
      minMaturityDays: 180,
      medianTurnoverDays: 180,
      enterTopN: 40,
      exitKeepTopN: 50,
    });
    const scheduledSet = new Set<string>(pitSchedule.allSymbols);
    const rawInstruments = store.getInstruments();
    const metaBySym = new Map(rawInstruments.map((i) => [i.symbol, i]));
    const warmupStart = startMs - 90 * DAY_MS;

    const bars1hBySymbol = new Map<string, OhlcvBar[]>();
    const fundingBySymbol = new Map<string, Map<number, number>>();
    const deliveryTimeBySymbol = new Map<string, number>();
    const instruments = new Map<string, BybitInstrumentSpec>();
    const symbols: string[] = [];

    for (const sym of Array.from(scheduledSet).sort((a, b) => a.localeCompare(b))) {
      const meta = metaBySym.get(sym);
      if (!meta) continue;
      const bars = store.getKlines(sym, '1h', warmupStart, endMs);
      if (bars.length === 0) continue;
      symbols.push(sym);
      bars1hBySymbol.set(sym, bars);
      fundingBySymbol.set(sym, store.getFundingMap(sym, warmupStart, endMs));
      if (meta.deliveryTimeMs !== null) {
        deliveryTimeBySymbol.set(sym, meta.deliveryTimeMs);
      }
      instruments.set(sym, {
        symbol: meta.symbol,
        minQty: meta.minQty,
        qtyStep: meta.qtyStep,
        tickSize: meta.tickSize,
        minNotionalUsd: meta.minNotionalUsd,
        maxLeverage: meta.maxLeverage,
        fundingIntervalMin: meta.fundingIntervalMin,
        contractStatus: meta.status,
        isPreListing: meta.isPreListing,
      });
    }

    return {
      symbols,
      bars1hBySymbol,
      fundingBySymbol,
      deliveryTimeBySymbol,
      instruments,
      pitSchedule,
      startMs,
      endMs,
    };
  } finally {
    store.close();
  }
}

function buildK2Config(isSmoke: boolean): Partial<RuntimeConfig> {
  // Exact frozen P1_H1_H2_H3_700 baseline + cumulative K=2 delta + active SAFE-04 kill-switch (25.0%)
  return {
    executionMode: 'AUTO_LIVE',
    breadthMode: isSmoke ? 'MAJ10_50PCT' : 'ALL40_40PCT',
    entryOrderType: 'POST_ONLY',
    chandelierMode: 'BAR_1H_MARK',
    riskPct: 0.5,
    inverseVolEnabled: false,
    cppiMode: 'OFF',
    maxSameDir: 3,
    maxEquityDdPct: 25.0,
    e1AdverseFundingVetoBps: 2.0,
    s4bMaxSlPct: 4.5,
    s4bAllowLong: false,
    e1MaxPitRank: E1_MAX_PIT_RANK,
  };
}

function buildTradeDumpRows(params: {
  positions: readonly PositionRecord[];
  fourWayTrades: readonly TradeFourWayR[];
  bars1hBySymbol: ReadonlyMap<string, readonly OhlcvBar[]>;
  pitSchedule: PitMonthlySchedule;
  midMs: number;
}): AuditTradeRow[] {
  const tradeByPosId = new Map<string, TradeFourWayR>();
  for (const t of params.fourWayTrades) tradeByPosId.set(t.positionId, t);

  const rows: AuditTradeRow[] = [];
  for (const p of params.positions) {
    const t = tradeByPosId.get(p.id);
    const closedAtMs = p.closedAtMs ?? p.openedAtMs;
    const isS4b = p.sleeve === 'S4B_XSEC';
    const sleeve: AuditTradeRow['sleeve'] = isS4b
      ? p.side === 'LONG'
        ? 'S4B_LONG'
        : 'S4B_SHORT'
      : 'E1_PURE';
    const rankMap = resolvePitRankMapForTs(params.pitSchedule, p.openedAtMs);
    const pitRank = rankMap.get(p.symbol) ?? null;
    const initialSlPrice =
      p.side === 'LONG'
        ? p.entryPrice * (1 - p.slDistPct / 100)
        : p.entryPrice * (1 + p.slDistPct / 100);
    const coinAtrPct = computeCausalAtr14Pct(params.bars1hBySymbol.get(p.symbol), p.openedAtMs, 14);

    rows.push({
      positionId: p.id,
      symbol: p.symbol,
      sleeve,
      rawSleeve: p.sleeve ?? 'E1_PURE',
      side: p.side,
      openedAtMs: p.openedAtMs,
      closedAtMs,
      halfYear: formatHalfYearUtc(closedAtMs),
      era: closedAtMs < params.midMs ? 'Era 1' : 'Era 2',
      pitRank,
      entryPrice: round6(p.entryPrice),
      initialSlPrice: round6(initialSlPrice),
      slDistPct: round4(p.slDistPct),
      coinAtrPct,
      grossR: t ? t.gross_price_R : 0,
      feeSlipR: t ? t.fee_slippage_R : 0,
      fundingR: t ? t.funding_R : 0,
      netR: t ? t.net_true_R : 0,
      grossPriceUsd: t ? t.grossPriceUsd : 0,
      feeSlippageUsd: t ? t.feeSlippageUsd : 0,
      fundingUsd: t ? t.fundingUsd : 0,
      netTrueUsd: t ? t.netTrueUsd : 0,
      riskUsd: t ? t.riskUsd : p.riskUsd,
      rawCloseReason: p.closeReason ?? 'UNKNOWN',
    });
  }

  rows.sort((a, b) => a.closedAtMs - b.closedAtMs || a.positionId.localeCompare(b.positionId));
  return rows;
}

async function runWorkerPreset(params: {
  presetKey: AuditPresetKey;
  workerOut: string;
  dumpsDir: string;
  dbPath: string;
  from: string;
  to: string;
  isSmoke: boolean;
  runId: string;
}): Promise<void> {
  const tStart = Date.now();
  const slippagePreset = PRESET_SLIPPAGE_MAP[params.presetKey];
  const data = params.isSmoke
    ? buildSmokeMarketSlice()
    : loadFullFromPitStore(
        params.dbPath,
        parseDateMs(params.from, '2022-12-01'),
        parseDateMs(params.to, '2026-12-01')
      );

  const { manifest } = buildVersionedManifest({
    snapshotIdPrefix: params.runId,
    startMs: data.startMs,
    endMs: data.endMs,
    universe: data.symbols,
    instruments: Array.from(data.instruments.values()),
    monthlySchedule: data.pitSchedule.months,
  });
  const frozenInstruments = instrumentsMapFromManifest(manifest);
  const k2Config = buildK2Config(params.isSmoke);

  const res = await runFullStackReplay({
    symbols: manifest.universe,
    pitUniverseResolver: (tsMs: number) => resolvePitUniverseForTs(data.pitSchedule, tsMs),
    pitRankResolver: (tsMs: number) => resolvePitRankMapForTs(data.pitSchedule, tsMs),
    bars1hBySymbol: data.bars1hBySymbol,
    fundingBySymbol: data.fundingBySymbol,
    deliveryTimeBySymbol: data.deliveryTimeBySymbol,
    instruments: frozenInstruments,
    startMs: data.startMs,
    endMs: data.endMs,
    initialEquityUsd: INITIAL_EQUITY_USD,
    passBarsDirectlyToScan: true,
    exitOnlyWick: true,
    configOverrides: k2Config,
    slippagePreset,
  });

  const midMs = data.startMs + (data.endMs - data.startMs) / 2;
  const s4bLongCount = res.closedPositions.filter(
    (p) => p.sleeve === 'S4B_XSEC' && p.side === 'LONG'
  ).length;
  const rankCheck = countE1RankViolations(res.closedPositions, data.pitSchedule, E1_MAX_PIT_RANK);

  const trades = buildTradeDumpRows({
    positions: res.closedPositions,
    fourWayTrades: res.fourWayTrades ?? [],
    bars1hBySymbol: data.bars1hBySymbol,
    pitSchedule: data.pitSchedule,
    midMs,
  });

  const dailyDump = buildDailyEquitySeriesFromTrades({
    presetKey: params.presetKey,
    slippagePreset,
    mode: params.isSmoke ? 'smoke' : 'full',
    startMs: data.startMs,
    endMs: data.endMs,
    initialEquityUsd: INITIAL_EQUITY_USD,
    finalEquityUsd: res.finalEquityUsd,
    intrabarMaxDdPct: res.maxDrawdownPct,
    trades,
  });

  const elapsedSec = Number(((Date.now() - tStart) / 1000).toFixed(2));
  const tradeDump: TradeDumpFile = {
    meta: {
      presetKey: params.presetKey,
      slippagePreset,
      trialId: TRIAL_ID,
      multipleTestingK: TRIAL_K,
      mode: params.isSmoke ? 'smoke' : 'full',
      startMs: data.startMs,
      endMs: data.endMs,
      midMs,
      elapsedSec,
      initialEquityUsd: INITIAL_EQUITY_USD,
      finalEquityUsd: round4(res.finalEquityUsd),
      replayIntrabarMaxDdPct: round4(res.maxDrawdownPct),
      dailyCloseMaxDdPct: round4(dailyDump.dailyCloseMaxDdPct),
      walletDbDriftUsd: round4(res.walletDbDriftUsd),
      oracleViolations: res.violations.length,
      violationCodes: res.violations.map((v: InvariantViolation) => v.code),
      killSwitchEvent: res.killSwitchEvent ?? null,
      s4bLongCount,
      e1RankGt15Count: rankCheck.gtMax,
      e1UnrankedCount: rankCheck.unranked,
      fourWayR: res.fourWayR!,
      manifestSnapshotId: manifest.pit_snapshot_id,
      manifestUniverseSize: manifest.universe.length,
      manifestMonths: data.pitSchedule.months.length,
      manifestScheduleHash: manifest.pit_schedule_hash,
    },
    trades,
  };

  const { tradesPath, dailyPath } = getDumpPaths(params.dumpsDir, params.presetKey);
  fs.mkdirSync(params.dumpsDir, { recursive: true });
  fs.writeFileSync(tradesPath, JSON.stringify(tradeDump), 'utf8');
  fs.writeFileSync(dailyPath, JSON.stringify(dailyDump), 'utf8');

  const ack: WorkerSummaryAck = {
    presetKey: params.presetKey,
    elapsedSec,
    tradeCount: res.fourWayR?.tradeCount ?? trades.length,
    netR: res.fourWayR?.net_true_R ?? 0,
    finalEquityUsd: res.finalEquityUsd,
    intrabarMaxDdPct: res.maxDrawdownPct,
    dailyCloseMaxDdPct: dailyDump.dailyCloseMaxDdPct,
    s4bLongCount,
    e1RankGt15Count: rankCheck.gtMax,
    killSwitchTriggered: Boolean(res.killSwitchEvent?.triggered),
  };

  fs.mkdirSync(path.dirname(params.workerOut), { recursive: true });
  fs.writeFileSync(params.workerOut, JSON.stringify(ack), 'utf8');
}

function spawnPresetWorker(params: {
  scriptPath: string;
  presetKey: AuditPresetKey;
  workerOut: string;
  dumpsDir: string;
  dbPath: string;
  from: string;
  to: string;
  isSmoke: boolean;
}): Promise<WorkerSummaryAck> {
  return new Promise((resolve, reject) => {
    const args = [
      ...process.execArgv,
      params.scriptPath,
      '--worker-preset',
      params.presetKey,
      '--worker-out',
      params.workerOut,
      '--dumps-dir',
      params.dumpsDir,
      '--db',
      params.dbPath,
      '--from',
      params.from,
      '--to',
      params.to,
    ];
    if (params.isSmoke) args.push('--smoke');

    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    let stderrBuf = '';
    child.stderr.on('data', (chunk) => {
      stderrBuf += String(chunk);
    });
    child.stdout.on('data', () => {
      // Workers remain silent on stdout; parent prints compact live progress lines.
    });
    child.on('error', (err) => reject(err));
    child.on('exit', (code, signal) => {
      if (code !== 0) {
        reject(
          new Error(
            `Worker ${params.presetKey} exited with code=${code} signal=${signal ?? 'none'}${stderrBuf ? `\n${stderrBuf.trim()}` : ''}`
          )
        );
        return;
      }
      try {
        const raw = fs.readFileSync(params.workerOut, 'utf8');
        resolve(JSON.parse(raw) as WorkerSummaryAck);
      } catch (err) {
        reject(
          new Error(
            `Failed reading worker ack for ${params.presetKey} at ${params.workerOut}: ${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
    });
  });
}

async function runPresetsWithConcurrency(params: {
  presetKeys: readonly AuditPresetKey[];
  concurrency: number;
  tmpDir: string;
  dumpsDir: string;
  scriptPath: string;
  dbPath: string;
  from: string;
  to: string;
  isSmoke: boolean;
}): Promise<Map<AuditPresetKey, WorkerSummaryAck>> {
  const results = new Map<AuditPresetKey, WorkerSummaryAck>();
  const total = params.presetKeys.length;
  let nextIdx = 0;
  let completed = 0;

  console.log(
    `[INIT] Launching ${total} preset worker(s) with concurrency=${params.concurrency} (mode=${params.isSmoke ? 'smoke' : 'full'}, SAFE-04=ACTIVE_25PCT)`
  );

  const workerLoop = async (): Promise<void> => {
    while (true) {
      const idx = nextIdx;
      if (idx >= total) return;
      nextIdx += 1;
      const presetKey = params.presetKeys[idx];
      const workerOut = path.join(params.tmpDir, `${presetKey}.ack.json`);
      console.log(`[START] ${presetKey} (${idx + 1}/${total}) spawned...`);
      const ack = await spawnPresetWorker({
        scriptPath: params.scriptPath,
        presetKey,
        workerOut,
        dumpsDir: params.dumpsDir,
        dbPath: params.dbPath,
        from: params.from,
        to: params.to,
        isSmoke: params.isSmoke,
      });
      results.set(presetKey, ack);
      completed += 1;
      console.log(
        `[STEP ${completed}/${total}] ${presetKey} done in ${ack.elapsedSec.toFixed(1)}s | n=${ack.tradeCount} | netR=${ack.netR.toFixed(4)} | maxDD=${ack.intrabarMaxDdPct.toFixed(4)}%`
      );
      try {
        fs.rmSync(workerOut, { force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  };

  const poolSize = Math.max(1, Math.min(params.concurrency, total));
  await Promise.all(Array.from({ length: poolSize }, () => workerLoop()));
  return results;
}

function loadDumpPair(dumpsDir: string, presetKey: AuditPresetKey): {
  tradeDump: TradeDumpFile;
  dailyDump: DailyDumpFile;
} {
  const { tradesPath, dailyPath } = getDumpPaths(dumpsDir, presetKey);
  if (!fs.existsSync(tradesPath)) {
    throw new Error(`Missing trade dump for ${presetKey}: ${tradesPath}`);
  }
  if (!fs.existsSync(dailyPath)) {
    throw new Error(`Missing daily equity dump for ${presetKey}: ${dailyPath}`);
  }
  const tradeDump = JSON.parse(fs.readFileSync(tradesPath, 'utf8')) as TradeDumpFile;
  const dailyDump = JSON.parse(fs.readFileSync(dailyPath, 'utf8')) as DailyDumpFile;
  return { tradeDump, dailyDump };
}

function buildHalfYearTable(trades: readonly AuditTradeRow[]): {
  halfYears: string[];
  rows: Array<{
    halfYear: string;
    total: GroupStats;
    e1: GroupStats;
    s4b: GroupStats;
  }>;
  bestHalfYear: string | null;
  totalAll: { total: GroupStats; e1: GroupStats; s4b: GroupStats };
  totalExBest: { total: GroupStats; e1: GroupStats; s4b: GroupStats };
} {
  const presentSet = new Set<string>(HALF_YEAR_LIST);
  for (const t of trades) presentSet.add(t.halfYear);
  const halfYears = Array.from(presentSet).sort();

  const rows = halfYears.map((hy) => {
    const subset = trades.filter((t) => t.halfYear === hy);
    const e1 = subset.filter((t) => t.sleeve === 'E1_PURE');
    const s4b = subset.filter((t) => t.sleeve === 'S4B_SHORT');
    return {
      halfYear: hy,
      total: summarizeGroup(subset),
      e1: summarizeGroup(e1),
      s4b: summarizeGroup(s4b),
    };
  });

  let bestHalfYear: string | null = null;
  let bestNetR = -Infinity;
  for (const r of rows) {
    if (r.total.n > 0 && r.total.netR > bestNetR) {
      bestNetR = r.total.netR;
      bestHalfYear = r.halfYear;
    }
  }

  const exBestTrades = bestHalfYear ? trades.filter((t) => t.halfYear !== bestHalfYear) : trades;
  return {
    halfYears,
    rows,
    bestHalfYear,
    totalAll: {
      total: summarizeGroup(trades),
      e1: summarizeGroup(trades.filter((t) => t.sleeve === 'E1_PURE')),
      s4b: summarizeGroup(trades.filter((t) => t.sleeve === 'S4B_SHORT')),
    },
    totalExBest: {
      total: summarizeGroup(exBestTrades),
      e1: summarizeGroup(exBestTrades.filter((t) => t.sleeve === 'E1_PURE')),
      s4b: summarizeGroup(exBestTrades.filter((t) => t.sleeve === 'S4B_SHORT')),
    },
  };
}

function buildSymbolConcentration(trades: readonly AuditTradeRow[]): {
  sortedDesc: SymbolStatsRow[];
  top10: SymbolStatsRow[];
  flop5: SymbolStatsRow[];
  exSummary: Array<{ label: string; stats: GroupStats; removedSymbols: string[] }>;
} {
  const bySym = new Map<string, AuditTradeRow[]>();
  for (const t of trades) {
    let arr = bySym.get(t.symbol);
    if (!arr) {
      arr = [];
      bySym.set(t.symbol, arr);
    }
    arr.push(t);
  }

  const symRows: SymbolStatsRow[] = [];
  for (const [symbol, list] of bySym.entries()) {
    const base = summarizeGroup(list);
    let era1NetR = 0;
    let era2NetR = 0;
    for (const t of list) {
      if (t.era === 'Era 1') era1NetR += t.netR;
      else era2NetR += t.netR;
    }
    symRows.push({
      symbol,
      ...base,
      era1NetR: round4(era1NetR),
      era2NetR: round4(era2NetR),
    });
  }

  symRows.sort((a, b) => b.netR - a.netR || a.symbol.localeCompare(b.symbol));
  const top10 = symRows.slice(0, 10);
  const flop5 = [...symRows].sort((a, b) => a.netR - b.netR || a.symbol.localeCompare(b.symbol)).slice(0, 5);

  const makeEx = (label: string, k: number) => {
    const removedSymbols = symRows.slice(0, k).map((r) => r.symbol);
    const remSet = new Set(removedSymbols);
    return {
      label,
      stats: summarizeGroup(trades.filter((t) => !remSet.has(t.symbol))),
      removedSymbols,
    };
  };

  return {
    sortedDesc: symRows,
    top10,
    flop5,
    exSummary: [
      { label: 'All', stats: summarizeGroup(trades), removedSymbols: [] },
      makeEx('exTop1', 1),
      makeEx('exTop3', 3),
      makeEx('exTop5', 5),
    ],
  };
}

function buildEraSplitBuckets(
  trades: readonly AuditTradeRow[],
  buckets: ReadonlyArray<{ label: string; pred: (t: AuditTradeRow) => boolean }>
): EraSplitBucketRow[] {
  return buckets.map(({ label, pred }) => {
    const matched = trades.filter(pred);
    return {
      label,
      era1: summarizeGroup(matched.filter((t) => t.era === 'Era 1')),
      era2: summarizeGroup(matched.filter((t) => t.era === 'Era 2')),
      total: summarizeGroup(matched),
    };
  });
}

function formatKillSwitchLine(ev: ReplayKillSwitchEvent | null | undefined): string {
  if (!ev || !ev.triggered) {
    return 'NOT TRIGGERED (`SAFE-04` 25.0% active)';
  }
  return `TRIGGERED at \`${ev.iso}\` | trade=#${ev.closedTradesAtTrigger} | eq=\`$${ev.equityUsd.toFixed(2)}\` | dd=\`${ev.drawdownPct.toFixed(2)}%\``;
}

function renderSymbolTable(title: string, rows: readonly SymbolStatsRow[]): string[] {
  if (rows.length === 0) return [`#### ${title}`, '', '_No trades._', ''];
  return [
    `#### ${title}`,
    '',
    '| Symbol | n | WR% | Gross R | Fee/Slip R | Net R | Avg R | PF | Era 1 Net R | Era 2 Net R |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...rows.map(
      (r) =>
        `| \`${r.symbol}\` | \`${r.n}\` | \`${fmtNum(r.winRatePct, 1)}\` | \`${fmtNum(r.grossR, 4)}\` | \`${fmtNum(r.feeSlipR, 4)}\` | \`${fmtNum(r.netR, 4)}\` | \`${fmtNum(r.avgNetR, 4)}\` | \`${fmtPf(r.pf)}\` | \`${fmtNum(r.era1NetR, 4)}\` | \`${fmtNum(r.era2NetR, 4)}\` |`
    ),
    '',
  ];
}

function renderEraBucketTable(title: string, rows: readonly EraSplitBucketRow[]): string[] {
  return [
    `### ${title}`,
    '',
    '| Bucket | Era 1 n | Era 1 Gross R | Era 1 Fee R | Era 1 Net R | Era 1 PF | Era 2 n | Era 2 Gross R | Era 2 Fee R | Era 2 Net R | Era 2 PF | Total n | Total Net R | Total PF |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...rows.map(
      (r) =>
        `| \`${r.label}\` | \`${r.era1.n}\` | \`${fmtNum(r.era1.grossR, 2)}\` | \`${fmtNum(r.era1.feeSlipR, 2)}\` | \`${fmtNum(r.era1.netR, 4)}\` | \`${fmtPf(r.era1.pf)}\` | \`${r.era2.n}\` | \`${fmtNum(r.era2.grossR, 2)}\` | \`${fmtNum(r.era2.feeSlipR, 2)}\` | \`${fmtNum(r.era2.netR, 4)}\` | \`${fmtPf(r.era2.pf)}\` | \`${r.total.n}\` | \`${fmtNum(r.total.netR, 4)}\` | \`${fmtPf(r.total.pf)}\` |`
    ),
    '',
  ];
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      from: { type: 'string', default: '2022-12-01' },
      to: { type: 'string', default: '2026-12-01' },
      db: { type: 'string', default: DEFAULT_RESEARCH_PIT_DB_PATH },
      concurrency: { type: 'string', default: '2' },
      'out-md': { type: 'string', default: path.join('artifacts', 'fallc_k2_native_audit.md') },
      'out-json': { type: 'string', default: path.join('artifacts', 'fallc_k2_native_audit.json') },
      'dumps-dir': { type: 'string', default: 'artifacts' },
      mirror: { type: 'string', default: '' },
      'from-dumps': { type: 'boolean', default: false },
      smoke: { type: 'boolean', default: false },
      'worker-preset': { type: 'string', default: '' },
      'worker-out': { type: 'string', default: '' },
    },
  });

  const isSmoke = Boolean(values.smoke);
  const fromDumps = Boolean(values['from-dumps']);
  const dbPath = values.db ?? DEFAULT_RESEARCH_PIT_DB_PATH;
  const from = values.from ?? '2022-12-01';
  const to = values.to ?? '2026-12-01';
  const dumpsDir = values['dumps-dir']?.trim() || 'artifacts';
  const runId = isSmoke ? 'fallc_k2_native_audit_smoke' : 'fallc_k2_native_audit';

  // Isolated child-process worker entrypoint
  const workerPresetRaw = (values['worker-preset'] ?? '').trim();
  if (workerPresetRaw) {
    const workerOut = (values['worker-out'] ?? '').trim();
    if (!workerOut) throw new Error('--worker-out is required when --worker-preset is set.');
    if (!(workerPresetRaw in PRESET_SLIPPAGE_MAP)) {
      throw new Error(`Invalid --worker-preset="${workerPresetRaw}".`);
    }
    await runWorkerPreset({
      presetKey: workerPresetRaw as AuditPresetKey,
      workerOut,
      dumpsDir,
      dbPath,
      from,
      to,
      isSmoke,
      runId,
    });
    return;
  }

  const parsedConcurrency = Number(values.concurrency ?? '2');
  const concurrency = Number.isFinite(parsedConcurrency) ? Math.max(1, Math.floor(parsedConcurrency)) : 2;
  const outMdPath = values['out-md']?.trim() || path.join('artifacts', 'fallc_k2_native_audit.md');
  const outJsonPath = values['out-json']?.trim() || path.join('artifacts', 'fallc_k2_native_audit.json');
  const mirrorPath = values.mirror?.trim() || undefined;
  const t0 = Date.now();

  if (!fromDumps) {
    const scriptPath = fileURLToPath(import.meta.url);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-k2-audit-workers-'));
    try {
      await runPresetsWithConcurrency({
        presetKeys: AUDIT_PRESETS,
        concurrency,
        tmpDir,
        dumpsDir,
        scriptPath,
        dbPath,
        from,
        to,
        isSmoke,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } else {
    console.log(`[INIT] --from-dumps active: skipping replay, loading dumps from ${dumpsDir}`);
  }

  const c1 = loadDumpPair(dumpsDir, 'C1_VIP0_BASE');
  const c2 = loadDumpPair(dumpsDir, 'C2_POST_CASCADE');
  const effectiveMode = c1.tradeDump.meta.mode;
  const mcIterations = isSmoke || effectiveMode === 'smoke' ? 500 : 10_000;

  // --- Section 2: Official G5 1Y Monte Carlo on native dailyRetPct ---
  const g5Results: G5BootstrapResult[] = [];
  for (const pair of [c1, c2]) {
    const dailyReturns = pair.dailyDump.days.map((d) => d.dailyRetPct);
    for (const blockSize of G5_BLOCK_GRID) {
      g5Results.push(
        runNativeDailyBlockBootstrapG5({
          presetKey: pair.dailyDump.presetKey,
          dailyReturns,
          intrabarRatio: pair.dailyDump.intrabarRatio,
          blockSize,
          iterations: mcIterations,
          horizonDays: G5_HORIZON_DAYS,
          seed: G5_SEED,
        })
      );
    }
  }
  const g5PrimaryC1 = g5Results.find(
    (r) => r.presetKey === 'C1_VIP0_BASE' && r.blockSize === G5_PRIMARY_BLOCK
  )!;
  const g5PrimaryC2 = g5Results.find(
    (r) => r.presetKey === 'C2_POST_CASCADE' && r.blockSize === G5_PRIMARY_BLOCK
  )!;

  // --- Section 3: Half-Year Stability & Symbol Concentration (C1_VIP0_BASE native) ---
  const c1Trades = c1.tradeDump.trades;
  const c1E1Trades = c1Trades.filter((t) => t.sleeve === 'E1_PURE');
  const c1S4bTrades = c1Trades.filter((t) => t.sleeve === 'S4B_SHORT');
  const hy = buildHalfYearTable(c1Trades);
  const symTotal = buildSymbolConcentration(c1Trades);
  const symE1 = buildSymbolConcentration(c1E1Trades);
  const symS4b = buildSymbolConcentration(c1S4bTrades);

  // --- Section 4: Deep-Dive on native E1_PURE (Era 1 vs Era 2) ---
  const e1ByRank = buildEraSplitBuckets(c1E1Trades, [
    { label: 'Rank 1-5', pred: (t) => t.pitRank !== null && t.pitRank >= 1 && t.pitRank <= 5 },
    { label: 'Rank 6-10', pred: (t) => t.pitRank !== null && t.pitRank >= 6 && t.pitRank <= 10 },
    { label: 'Rank 11-15', pred: (t) => t.pitRank !== null && t.pitRank >= 11 && t.pitRank <= 15 },
  ]);
  const e1ByAtr = buildEraSplitBuckets(c1E1Trades, [
    { label: '< 0.8%', pred: (t) => t.coinAtrPct !== null && t.coinAtrPct < 0.8 },
    { label: '0.8-1.5%', pred: (t) => t.coinAtrPct !== null && t.coinAtrPct >= 0.8 && t.coinAtrPct < 1.5 },
    { label: '1.5-2.5%', pred: (t) => t.coinAtrPct !== null && t.coinAtrPct >= 1.5 && t.coinAtrPct <= 2.5 },
    { label: '> 2.5%', pred: (t) => t.coinAtrPct !== null && t.coinAtrPct > 2.5 },
  ]);
  const e1BySlDist = buildEraSplitBuckets(c1E1Trades, [
    { label: '<= 2.5%', pred: (t) => t.slDistPct <= 2.5 },
    { label: '2.5-3.5%', pred: (t) => t.slDistPct > 2.5 && t.slDistPct <= 3.5 },
    { label: '3.5-4.5%', pred: (t) => t.slDistPct > 3.5 && t.slDistPct <= 4.5 },
    { label: '> 4.5%', pred: (t) => t.slDistPct > 4.5 },
  ]);

  const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(2));
  const c1DumpPaths = getDumpPaths(dumpsDir, 'C1_VIP0_BASE');
  const c2DumpPaths = getDumpPaths(dumpsDir, 'C2_POST_CASCADE');

  const parityDiff = (pair: typeof c1) => {
    const ref = K2_BENCHMARK_REF[pair.tradeDump.meta.presetKey];
    const fw = pair.tradeDump.meta.fourWayR;
    return {
      dN: fw.tradeCount - ref.n,
      dNetR: round4(fw.net_true_R - ref.netR),
      dEq: round4(pair.tradeDump.meta.finalEquityUsd - ref.finalEq),
      dDd: round4(pair.tradeDump.meta.replayIntrabarMaxDdPct - ref.maxDdPct),
    };
  };
  const c1Diff = parityDiff(c1);
  const c2Diff = parityDiff(c2);

  const mdLines: string[] = [
    `# Fall-C \`K = ${TRIAL_K}\` Native Acceptance & Audit Report (\`${TRIAL_ID}\`)`,
    '',
    '> **GATE_PROD_UNTOUCHED = ACTIVE** | `K = 2` (unverändert) | `s4bAllowLong: false, e1MaxPitRank: 15` | `SAFE-04`: **ACTIVE (`25.0%`)**',
    '',
    `- **Source:** \`${fromDumps ? 'from-dumps' : 'fresh-parallel-replay'}\` | **Mode:** \`${effectiveMode}\` | **Elapsed:** \`${elapsedSec}s\` | **MC Iterations:** \`${mcIterations}\` (Seed \`${G5_SEED}\`, Horizon \`${G5_HORIZON_DAYS}d\`)`,
    `- **Window:** \`${new Date(c1.tradeDump.meta.startMs).toISOString().slice(0, 10)}\` -> \`${new Date(c1.tradeDump.meta.endMs).toISOString().slice(0, 10)}\` | **Dumps:** \`${c1DumpPaths.tradesPath}\`, \`${c2DumpPaths.tradesPath}\`, \`${c1DumpPaths.dailyPath}\`, \`${c2DumpPaths.dailyPath}\``,
    `- **SAFE-04 \`C1_VIP0_BASE\`:** ${formatKillSwitchLine(c1.tradeDump.meta.killSwitchEvent)}`,
    `- **SAFE-04 \`C2_POST_CASCADE\`:** ${formatKillSwitchLine(c2.tradeDump.meta.killSwitchEvent)}`,
    '',
    '## Sektion 1 – Integrität & Paritäts-Abgleich gegen `K = 2`',
    '',
    '| Preset | n | Final Eq ($) | Gross R | Fee/Slip R | Funding R | Net R | Avg Net R | PF | Intrabar MaxDD% | Daily-Close MaxDD% | S4B_LONG | E1 Rank>15 | OracleViol | Max4WayErr | WalletDbDrift ($) |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...[c1, c2].map((p) => {
      const m = p.tradeDump.meta;
      const fw = m.fourWayR;
      const pf = pfJson(calcProfitFactorFromR(p.tradeDump.trades.map((t) => t.netR)));
      return `| \`${m.presetKey}\` | \`${fw.tradeCount}\` | \`${fmtNum(m.finalEquityUsd, 4)}\` | \`${fmtNum(fw.gross_price_R, 4)}\` | \`${fmtNum(fw.fee_slippage_R, 4)}\` | \`${fmtNum(fw.funding_R, 4)}\` | \`${fmtNum(fw.net_true_R, 4)}\` | \`${fmtNum(fw.avgNetTrueR, 4)}\` | \`${fmtPf(pf)}\` | \`${fmtNum(m.replayIntrabarMaxDdPct, 4)}\` | \`${fmtNum(m.dailyCloseMaxDdPct, 4)}\` | \`${m.s4bLongCount}\` | \`${m.e1RankGt15Count}\` | \`${m.oracleViolations}\` | \`${fw.maxConservationErr.toExponential(1)}\` | \`${fmtNum(m.walletDbDriftUsd, 4)}\` |`;
    }),
    '',
    '### Paritäts-Delta gegen offiziellen `K = 2`-Benchmark',
    '',
    '| Preset | Ref n | Δn | Ref Net R | ΔNet R | Ref Final Eq ($) | ΔFinal Eq ($) | Ref MaxDD% | ΔMaxDD% |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| \`C1_VIP0_BASE\` | \`${K2_BENCHMARK_REF.C1_VIP0_BASE.n}\` | \`${c1Diff.dN}\` | \`${fmtNum(K2_BENCHMARK_REF.C1_VIP0_BASE.netR, 4)}\` | \`${fmtNum(c1Diff.dNetR, 4)}\` | \`${fmtNum(K2_BENCHMARK_REF.C1_VIP0_BASE.finalEq, 4)}\` | \`${fmtNum(c1Diff.dEq, 4)}\` | \`${fmtNum(K2_BENCHMARK_REF.C1_VIP0_BASE.maxDdPct, 4)}\` | \`${fmtNum(c1Diff.dDd, 4)}\` |`,
    `| \`C2_POST_CASCADE\` | \`${K2_BENCHMARK_REF.C2_POST_CASCADE.n}\` | \`${c2Diff.dN}\` | \`${fmtNum(K2_BENCHMARK_REF.C2_POST_CASCADE.netR, 4)}\` | \`${fmtNum(c2Diff.dNetR, 4)}\` | \`${fmtNum(K2_BENCHMARK_REF.C2_POST_CASCADE.finalEq, 4)}\` | \`${fmtNum(c2Diff.dEq, 4)}\` | \`${fmtNum(K2_BENCHMARK_REF.C2_POST_CASCADE.maxDdPct, 4)}\` | \`${fmtNum(c2Diff.dDd, 4)}\` |`,
    '',
    '## Sektion 2 – Offizielles `G5` (1Y Monte Carlo Tail-Risk) auf nativen Tages-Equity-Renditen',
    '',
    `Zirkulärer Moving-Block-Bootstrap (\`mulberry32\`, Seed \`${G5_SEED}\`, \`${mcIterations}\` Pfade, Horizont \`${G5_HORIZON_DAYS}\` Tage) direkt auf nativem \`dailyRetPct = (eq[t] - eq[t-1]) / eq[t-1]\`. Offizielles \`G5\` nutzt Primär-Blockgröße \`b = ${G5_PRIMARY_BLOCK}\` (\`P(DD >= 25%) <= ${G5_MAX_PROB_PCT.toFixed(1)}%\`).`,
    '',
    `- **\`C1_VIP0_BASE\` Intrabar-Ratio:** \`${fmtNum(c1.dailyDump.intrabarMaxDdPct, 4)}% / ${fmtNum(c1.dailyDump.dailyCloseMaxDdPct, 4)}% = ${fmtNum(c1.dailyDump.intrabarRatio, 4)}x\` (Skalierungsfaktor \`max(1, ratio) = ${fmtNum(Math.max(1, c1.dailyDump.intrabarRatio), 4)}x\`)`,
    `- **\`C2_POST_CASCADE\` Intrabar-Ratio:** \`${fmtNum(c2.dailyDump.intrabarMaxDdPct, 4)}% / ${fmtNum(c2.dailyDump.dailyCloseMaxDdPct, 4)}% = ${fmtNum(c2.dailyDump.intrabarRatio, 4)}x\` (Skalierungsfaktor \`max(1, ratio) = ${fmtNum(Math.max(1, c2.dailyDump.intrabarRatio), 4)}x\`)`,
    '',
    '| Preset | Block `b` | `P(DD>=25%)` | `G5` | `P(DD>=20%)` | `P(DD>=15%)` | `P(DD*max(1,r)>=25%)` | DD Med / P95 / P99 (%) | 1Y Ret P05 / Med / P95 (%) |',
    '| :--- | ---: | ---: | :---: | ---: | ---: | ---: | :--- | :--- |',
    ...g5Results.map(
      (r) =>
        `| \`${r.presetKey}\` | \`${r.blockSize}${r.blockSize === G5_PRIMARY_BLOCK ? '*' : ''}\` | \`${fmtNum(r.probDd25Pct, 2)}%\` | **\`${r.g5Status}\`** | \`${fmtNum(r.probDd20Pct, 2)}%\` | \`${fmtNum(r.probDd15Pct, 2)}%\` | \`${fmtNum(r.probScaledDd25Pct, 2)}%\` | \`${fmtNum(r.ddP50Pct, 2)} / ${fmtNum(r.ddP95Pct, 2)} / ${fmtNum(r.ddP99Pct, 2)}\` | \`${fmtNum(r.retP05Pct, 2)} / ${fmtNum(r.retP50Pct, 2)} / ${fmtNum(r.retP95Pct, 2)}\` |`
    ),
    '',
    '_(* = offizielle Primär-Blockgröße `b = 5` für `G5`)_',
    '',
    '## Sektion 3 – Halbjahres-Stabilität & Symbol-Konzentration (`C1_VIP0_BASE` nativ)',
    '',
    '### Halbjahres-Stabilität (`2022-H2` bis `2026-H2`)',
    '',
    '| Halbjahr | TOTAL n | WR% | Gross R | Fee R | Net R | PF | E1 n | E1 Net R | E1 PF | S4B_SHORT n | S4B Net R | S4B PF |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...hy.rows.map(
      (r) =>
        `| \`${r.halfYear}\` | \`${r.total.n}\` | \`${fmtNum(r.total.winRatePct, 1)}\` | \`${fmtNum(r.total.grossR, 2)}\` | \`${fmtNum(r.total.feeSlipR, 2)}\` | \`${fmtNum(r.total.netR, 4)}\` | \`${fmtPf(r.total.pf)}\` | \`${r.e1.n}\` | \`${fmtNum(r.e1.netR, 4)}\` | \`${fmtPf(r.e1.pf)}\` | \`${r.s4b.n}\` | \`${fmtNum(r.s4b.netR, 4)}\` | \`${fmtPf(r.s4b.pf)}\` |`
    ),
    `| **\`TOTAL\`** | **\`${hy.totalAll.total.n}\`** | **\`${fmtNum(hy.totalAll.total.winRatePct, 1)}\`** | **\`${fmtNum(hy.totalAll.total.grossR, 2)}\`** | **\`${fmtNum(hy.totalAll.total.feeSlipR, 2)}\`** | **\`${fmtNum(hy.totalAll.total.netR, 4)}\`** | **\`${fmtPf(hy.totalAll.total.pf)}\`** | **\`${hy.totalAll.e1.n}\`** | **\`${fmtNum(hy.totalAll.e1.netR, 4)}\`** | **\`${fmtPf(hy.totalAll.e1.pf)}\`** | **\`${hy.totalAll.s4b.n}\`** | **\`${fmtNum(hy.totalAll.s4b.netR, 4)}\`** | **\`${fmtPf(hy.totalAll.s4b.pf)}\`** |`,
    `| **\`TOTAL ex Best-Halfyear (${hy.bestHalfYear ?? 'N/A'})\`** | **\`${hy.totalExBest.total.n}\`** | **\`${fmtNum(hy.totalExBest.total.winRatePct, 1)}\`** | **\`${fmtNum(hy.totalExBest.total.grossR, 2)}\`** | **\`${fmtNum(hy.totalExBest.total.feeSlipR, 2)}\`** | **\`${fmtNum(hy.totalExBest.total.netR, 4)}\`** | **\`${fmtPf(hy.totalExBest.total.pf)}\`** | **\`${hy.totalExBest.e1.n}\`** | **\`${fmtNum(hy.totalExBest.e1.netR, 4)}\`** | **\`${fmtPf(hy.totalExBest.e1.pf)}\`** | **\`${hy.totalExBest.s4b.n}\`** | **\`${fmtNum(hy.totalExBest.s4b.netR, 4)}\`** | **\`${fmtPf(hy.totalExBest.s4b.pf)}\`** |`,
    '',
    '### Symbol-Konzentration (`All` vs. `exTop1` / `exTop3` / `exTop5`)',
    '',
    '| Scope | TOTAL n | TOTAL Net R | TOTAL Avg R | TOTAL PF | E1 Net R | E1 Avg R | E1 PF | S4B Net R | S4B Avg R | S4B PF |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...[0, 1, 2, 3].map((idx) => {
      const t = symTotal.exSummary[idx];
      const e = symE1.exSummary[idx];
      const s = symS4b.exSummary[idx];
      return `| \`${t.label}\` | \`${t.stats.n}\` | \`${fmtNum(t.stats.netR, 4)}\` | \`${fmtNum(t.stats.avgNetR, 4)}\` | \`${fmtPf(t.stats.pf)}\` | \`${fmtNum(e.stats.netR, 4)}\` | \`${fmtNum(e.stats.avgNetR, 4)}\` | \`${fmtPf(e.stats.pf)}\` | \`${fmtNum(s.stats.netR, 4)}\` | \`${fmtNum(s.stats.avgNetR, 4)}\` | \`${fmtPf(s.stats.pf)}\` |`;
    }),
    '',
    ...renderSymbolTable('TOTAL — Top-10 Gewinner', symTotal.top10),
    ...renderSymbolTable('TOTAL — Flop-5 Verlierer', symTotal.flop5),
    ...renderSymbolTable('E1_PURE — Top-10 Gewinner', symE1.top10),
    ...renderSymbolTable('E1_PURE — Flop-5 Verlierer', symE1.flop5),
    ...renderSymbolTable('S4B_SHORT — Top-10 Gewinner', symS4b.top10),
    ...renderSymbolTable('S4B_SHORT — Flop-5 Verlierer', symS4b.flop5),
    '## Sektion 4 – Deep-Dive auf natives `E1_PURE` (`Era 1` vs. `Era 2`)',
    '',
    ...renderEraBucketTable('PIT-Rang innerhalb Top-15 (`E1_PURE`)', e1ByRank),
    ...renderEraBucketTable('Volatilität: Coin `ATR(14,1h)/Close %` (`E1_PURE`)', e1ByAtr),
    ...renderEraBucketTable('Ungedeckelte SL-Distanz % vs. `s4bMaxSlPct = 4.5%` (`E1_PURE`)', e1BySlDist),
  ];

  const jsonPayload = {
    run_id: runId,
    generated_at_iso: new Date().toISOString(),
    mode: effectiveMode,
    from_dumps: fromDumps,
    multiple_testing_K: TRIAL_K,
    trial_id: TRIAL_ID,
    gate_prod_untouched: 'ACTIVE',
    safe04: 'ACTIVE_25PCT',
    elapsed_sec: elapsedSec,
    section1_parity: {
      C1_VIP0_BASE: {
        meta: c1.tradeDump.meta,
        ref_diff: c1Diff,
      },
      C2_POST_CASCADE: {
        meta: c2.tradeDump.meta,
        ref_diff: c2Diff,
      },
    },
    section2_g5: {
      iterations: mcIterations,
      horizon_days: G5_HORIZON_DAYS,
      seed: G5_SEED,
      primary_block: G5_PRIMARY_BLOCK,
      c1_primary: g5PrimaryC1,
      c2_primary: g5PrimaryC2,
      all_blocks: g5Results,
    },
    section3_stability: {
      best_half_year: hy.bestHalfYear,
      total_all: hy.totalAll,
      total_ex_best: hy.totalExBest,
      half_years: hy.rows,
      concentration_summary: {
        TOTAL: symTotal.exSummary,
        E1_PURE: symE1.exSummary,
        S4B_SHORT: symS4b.exSummary,
      },
      top10_total: symTotal.top10,
      flop5_total: symTotal.flop5,
    },
    section4_e1_deep_dive: {
      pit_rank: e1ByRank,
      coin_atr_pct: e1ByAtr,
      sl_dist_pct: e1BySlDist,
    },
  };

  fs.mkdirSync(path.dirname(outMdPath), { recursive: true });
  fs.mkdirSync(path.dirname(outJsonPath), { recursive: true });
  const mdText = `${mdLines.join('\n').trim()}\n`;
  const jsonText = `${JSON.stringify(jsonPayload, null, 2)}\n`;
  fs.writeFileSync(outMdPath, mdText, 'utf8');
  fs.writeFileSync(outJsonPath, jsonText, 'utf8');
  if (mirrorPath) {
    fs.mkdirSync(path.dirname(mirrorPath), { recursive: true });
    fs.writeFileSync(mirrorPath, mdText, 'utf8');
  }

  console.log(
    [
      `[AUDIT] ${TRIAL_ID} (K=${TRIAL_K}, mode=${effectiveMode}, fromDumps=${fromDumps}, elapsed=${elapsedSec}s)`,
      `[C1] n=${c1.tradeDump.meta.fourWayR.tradeCount} netR=${fmtNum(c1.tradeDump.meta.fourWayR.net_true_R, 4)} eq=$${fmtNum(c1.tradeDump.meta.finalEquityUsd, 4)} dd=${fmtNum(c1.tradeDump.meta.replayIntrabarMaxDdPct, 4)}% closeDD=${fmtNum(c1.tradeDump.meta.dailyCloseMaxDdPct, 4)}% G5(b=5)=${g5PrimaryC1.g5Status}(${fmtNum(g5PrimaryC1.probDd25Pct, 2)}%)`,
      `[C2] n=${c2.tradeDump.meta.fourWayR.tradeCount} netR=${fmtNum(c2.tradeDump.meta.fourWayR.net_true_R, 4)} eq=$${fmtNum(c2.tradeDump.meta.finalEquityUsd, 4)} dd=${fmtNum(c2.tradeDump.meta.replayIntrabarMaxDdPct, 4)}% closeDD=${fmtNum(c2.tradeDump.meta.dailyCloseMaxDdPct, 4)}% G5(b=5)=${g5PrimaryC2.g5Status}(${fmtNum(g5PrimaryC2.probDd25Pct, 2)}%)`,
      `[OUT] md=${outMdPath} json=${outJsonPath}${mirrorPath ? ` mirror=${mirrorPath}` : ''}`,
    ].join('\n')
  );
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
