#!/usr/bin/env node
/**
 * Apex v8.0-LEAN — Wave-3 Gate-0 Block D1 Diagnostic: E1 GUARD-2 Funding Veto in Bull Regime
 * ===========================================================================================
 * Pure system diagnosis (0 new K, NO production strategy edits, STRICTLY Era 2: 2024-12-01..2026-12-01).
 * Uses the ACTUAL production TypeScript modules:
 *   - `scanPureSensorV7` (src/server/quant/pureSensorV7.ts)
 *   - `computeCausalBreadthSnapshot` (src/server/quant/breadthEngine.ts)
 *   - `evaluateAdverseFundingVeto` & `evaluateDynamicFundingSqueezeVeto` (src/server/execution/safetyKernel.ts)
 *   - `runFullStackReplay` (src/server/verification/fullStackReplay.ts)
 *
 * Isolates all Era-2 E1_PURE LONG signals in Bull regime (`all40BullShare > 0.55`) that failed
 * solely at GUARD-2 adverse funding veto (`adverseFundingBps >= 2.0`, i.e., 8h funding >= +3.0 bp),
 * broken down by `2..4 bp` vs `> 4 bp` (and raw 8h funding `2..4 bp` vs `> 4 bp`), computes
 * unfiltered 0-bps forward drift (+12h, +24h, +72h), and runs diagnostic Era-2 full-stack replays
 * comparing `e1AdverseFundingVetoBps = 2.0` (canonical) vs `4.0` vs `0` (disabled, M-15 intact).
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { BybitInstrumentSpec, OhlcvBar, RuntimeConfig } from '../../src/shared/types.ts';
import { DEFAULT_RUNTIME_CONFIG } from '../../src/server/config/runtimeConfig.ts';
import {
  evaluateAdverseFundingVeto,
  evaluateDynamicFundingSqueezeVeto,
} from '../../src/server/execution/safetyKernel.ts';
import { buildCausal4hBarsFrom1h } from '../../src/server/quant/barSynthesis.ts';
import { computeCausalBreadthSnapshot } from '../../src/server/quant/breadthEngine.ts';
import { ONE_HOUR_MS, scanPureSensorV7 } from '../../src/server/quant/pureSensorV7.ts';
import {
  buildMonthlyPitUniverseSchedule,
  resolvePitRankMapForTs,
  resolvePitUniverseForTs,
} from '../../src/server/research/pitUniverse.ts';
import { DAY_MS, ResearchPitStore } from '../../src/server/research/researchPitStore.ts';
import { runFullStackReplay } from '../../src/server/verification/fullStackReplay.ts';

const ERA2_START_MS = Date.parse('2024-12-01T00:00:00Z');
const ERA2_END_MS = Date.parse('2026-12-01T00:00:00Z');
const SCHEDULE_START_MS = Date.parse('2022-12-01T00:00:00Z'); // Only for canonical PIT-40 monthly hysteresis state

function percentile(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  if (s.length === 1) return s[0];
  const pos = (q / 100) * (s.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(s.length - 1, lo + 1);
  return s[lo] + (pos - lo) * (s[hi] - s[lo]);
}

function summarizeNums(values: readonly number[]) {
  if (values.length === 0) {
    return { n: 0, mean: null, median: null, pctPos: null };
  }
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const pctPos = (100 * values.filter((v) => v > 0).length) / values.length;
  return {
    n: values.length,
    mean: Number(mean.toFixed(4)),
    median: Number((percentile(values, 50) ?? 0).toFixed(4)),
    pctPos: Number(pctPos.toFixed(2)),
  };
}

function latestCausalFunding(
  fundingEntries: ReadonlyArray<{ tsMs: number; rate: number }>,
  intervalEntries: ReadonlyArray<{ tsMs: number; intervalMin: number }>,
  nowMs: number
): { rate: number | null; intervalMin: number } {
  // Binary search for latest entry with tsMs <= nowMs
  let lo = 0;
  let hi = fundingEntries.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fundingEntries[mid].tsMs <= nowMs) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const rate = best >= 0 ? fundingEntries[best].rate : null;

  let ilo = 0;
  let ihi = intervalEntries.length - 1;
  let ibest = -1;
  while (ilo <= ihi) {
    const mid = (ilo + ihi) >> 1;
    if (intervalEntries[mid].tsMs <= nowMs) {
      ibest = mid;
      ilo = mid + 1;
    } else {
      ihi = mid - 1;
    }
  }
  const intervalMin = ibest >= 0 ? intervalEntries[ibest].intervalMin : 480;
  return { rate, intervalMin };
}

function measureForward1h(
  bars: readonly OhlcvBar[],
  entryTsMs: number,
  entryPx: number,
  fundingEntries: ReadonlyArray<{ tsMs: number; rate: number }>,
  deliveryTimeMs: number | null,
  horizonHours: number
): { retPct: number; fundingBps: number } | null {
  const targetEnd = entryTsMs + horizonHours * ONE_HOUR_MS;
  const delisted = deliveryTimeMs !== null && deliveryTimeMs <= targetEnd;
  const effEnd = delisted ? Math.min(targetEnd, deliveryTimeMs!) : targetEnd;

  // Find last bar with openTime + 1h <= effEnd and openTime >= entryTsMs
  let lo = 0;
  let hi = bars.length - 1;
  let endIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].open_time + ONE_HOUR_MS <= effEnd) {
      endIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (endIdx < 0 || bars[endIdx].open_time < entryTsMs) return null;
  if (!delisted && bars[endIdx].open_time + ONE_HOUR_MS < targetEnd) return null;

  const exitPx = bars[endIdx].close;
  const retPct = ((exitPx / entryPx) - 1) * 100;

  let fundBps = 0;
  for (const fe of fundingEntries) {
    if (fe.tsMs > entryTsMs && fe.tsMs <= effEnd) {
      fundBps += -fe.rate * 10_000;
    }
  }
  return { retPct, fundingBps: fundBps };
}

function buildV80Config(overrides: Partial<RuntimeConfig> = {}): Partial<RuntimeConfig> {
  return {
    executionMode: 'AUTO_LIVE',
    allowDevLiveTrading: true,
    liveExecutionPermitted: true,
    bybitEnvironment: 'DEMO',
    entryOrderType: 'POST_ONLY',
    chandelierMode: 'BAR_1H_MARK',
    riskPct: 0.5,
    s4bRiskPct: 0.5,
    breadthMode: 'ALL40_40PCT',
    s4bEnabled: true,
    s4bAllowLong: false,
    e1MaxPitRank: 15,
    s4bRebalanceUtcHour: 0,
    maxOpenSlots: 5,
    maxSameDir: 3,
    e1MaxSlots: 3,
    e1MaxSameDir: 2,
    s4bMaxSlots: 2,
    s4bMaxSameDir: 2,
    limitTtlMs: 2_700_000,
    s4bLimitTtlMs: 3_600_000,
    timeStopHours: 140,
    s4bTimeStopHours: 120,
    trailR: 1.4,
    activationR: 0.4,
    s4bTrailR: 1.6,
    s4bActivationR: 0.6,
    inverseVolEnabled: false,
    cppiMode: 'OFF',
    e1AdverseFundingVetoBps: 2.0,
    s4bMaxSlPct: 4.5,
    rolling24hLossCapR: -4.0,
    maxEquityDdPct: 25,
    s4bRolloverEnabled: true,
    dynamicFundingSqueezeVetoEnabled: true,
    pitUniverseRotationEnabled: true,
    s4bPriorityAt00Utc: true,
    ...overrides,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      db: { type: 'string' },
      out: { type: 'string' },
    },
  });
  const dbPath = values.db;
  const outPath = values.out;
  if (!dbPath || !outPath) {
    throw new Error('Usage: run_wave3_block_d1_e1_funding.ts --db <research_pit_48m.sqlite> --out <out.json>');
  }

  console.log('\n=== RUNNING BLOCK D1: E1 GUARD-2 Funding Veto Diagnosis in Bull Regime (Era 2 ONLY) ===');
  const store = new ResearchPitStore(dbPath);
  const pitSchedule = buildMonthlyPitUniverseSchedule(store, {
    startMs: SCHEDULE_START_MS,
    endMs: ERA2_END_MS,
    minMaturityDays: 180,
    medianTurnoverDays: 180,
    enterTopN: 40,
    exitKeepTopN: 50,
  });

  const warmupStart = ERA2_START_MS - 90 * DAY_MS;
  const rawInstruments = store.getInstruments();
  const metaBySym = new Map(rawInstruments.map((i) => [i.symbol, i]));

  const symbols: string[] = [];
  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const bars4hBySymbol = new Map<string, OhlcvBar[]>();
  const fundingBySymbol = new Map<string, Map<number, number>>();
  const fundingSortedBySym = new Map<string, Array<{ tsMs: number; rate: number }>>();
  const intervalSortedBySym = new Map<string, Array<{ tsMs: number; intervalMin: number }>>();
  const deliveryTimeBySymbol = new Map<string, number>();
  const instruments = new Map<string, BybitInstrumentSpec>();

  for (const sym of Array.from(new Set(pitSchedule.allSymbols)).sort((a, b) => a.localeCompare(b))) {
    const meta = metaBySym.get(sym);
    if (!meta) continue;
    const bars = store.getKlines(sym, '1h', warmupStart, ERA2_END_MS + 4 * DAY_MS);
    if (bars.length === 0) continue;
    symbols.push(sym);
    bars1hBySymbol.set(sym, bars);
    bars4hBySymbol.set(sym, buildCausal4hBarsFrom1h(bars));
    const fmap = store.getFundingMap(sym, warmupStart, ERA2_END_MS + 4 * DAY_MS);
    fundingBySymbol.set(sym, fmap);
    fundingSortedBySym.set(
      sym,
      Array.from(fmap.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([tsMs, rate]) => ({ tsMs, rate }))
    );
    intervalSortedBySym.set(sym, store.getFundingIntervalHistory(sym, warmupStart, ERA2_END_MS + 4 * DAY_MS));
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
  store.close();

  // 1. Scan ALL canonical E1_PURE signals on Era 2 (Top-15 PIT rank)
  interface SignalAuditRow {
    symbol: string;
    entryTsMs: number;
    entryUtc: string;
    side: 'LONG' | 'SHORT';
    entryPrice: number;
    slDistPct: number;
    pitRank: number;
    all40BullShare: number;
    fundingRate8hBps: number | null;
    adverseFundingBps: number | null;
    fundingIntervalMin: number;
    m15Blocked: boolean;
    guard2Blocked: boolean;
    fwd12h: number | null;
    fwd24h: number | null;
    fwd72h: number | null;
    fund72hBps: number | null;
  }

  const allE1Era2: SignalAuditRow[] = [];
  const activeHours = new Set<number>();

  // Cache causal breadth per hourly timestamp
  const breadthCache = new Map<number, number>();
  const getBreadthAt = (tsMs: number): number => {
    const hit = breadthCache.get(tsMs);
    if (hit !== undefined) return hit;
    const activeSyms = resolvePitUniverseForTs(pitSchedule, tsMs);
    const snap = computeCausalBreadthSnapshot(
      bars1hBySymbol,
      tsMs - ONE_HOUR_MS,
      'ALL40_40PCT',
      activeSyms
    );
    breadthCache.set(tsMs, snap.all40BullShare);
    return snap.all40BullShare;
  };

  for (const sym of symbols) {
    const ltfBars = bars1hBySymbol.get(sym)!;
    const htfBars = bars4hBySymbol.get(sym)!;
    const sigs = scanPureSensorV7({
      symbol: sym,
      ltfBars,
      htfBars,
      options: {
        htfSuperTrendFactor: DEFAULT_RUNTIME_CONFIG.htfSuperTrendFactor,
        htfSuperTrendAtrPeriod: DEFAULT_RUNTIME_CONFIG.htfSuperTrendAtrPeriod,
        htfAdxThreshold: DEFAULT_RUNTIME_CONFIG.htfAdxThreshold,
        wt1Threshold: DEFAULT_RUNTIME_CONFIG.wt1Threshold,
        includeRejected: false,
      },
    });
    const fEntries = fundingSortedBySym.get(sym) ?? [];
    const iEntries = intervalSortedBySym.get(sym) ?? [];
    const deliv = deliveryTimeBySymbol.get(sym) ?? null;

    for (const s of sigs) {
      if (s.entryTsMs < ERA2_START_MS || s.entryTsMs >= ERA2_END_MS) continue;
      if (deliv !== null && deliv <= s.entryTsMs) continue;
      const rankMap = resolvePitRankMapForTs(pitSchedule, s.entryTsMs);
      const pitRank = rankMap?.get(sym);
      if (pitRank === undefined || pitRank > 15) continue;

      activeHours.add(s.entryTsMs);

      const all40 = getBreadthAt(s.entryTsMs);
      const { rate, intervalMin } = latestCausalFunding(fEntries, iEntries, s.entryTsMs);
      const m15 = evaluateDynamicFundingSqueezeVeto({
        side: s.action,
        fundingRateDecimal: rate,
        fundingIntervalMin: intervalMin,
        enabled: true,
      });
      const guard2 = evaluateAdverseFundingVeto({
        side: s.action,
        fundingRateDecimal: rate,
        thresholdBps: 2.0,
        fundingIntervalMin: intervalMin,
      });

      const f12 = measureForward1h(ltfBars, s.entryTsMs, s.entryPrice, fEntries, deliv, 12);
      const f24 = measureForward1h(ltfBars, s.entryTsMs, s.entryPrice, fEntries, deliv, 24);
      const f72 = measureForward1h(ltfBars, s.entryTsMs, s.entryPrice, fEntries, deliv, 72);

      allE1Era2.push({
        symbol: sym,
        entryTsMs: s.entryTsMs,
        entryUtc: new Date(s.entryTsMs).toISOString(),
        side: s.action,
        entryPrice: s.entryPrice,
        slDistPct: s.slDistPct,
        pitRank,
        all40BullShare: Number(all40.toFixed(4)),
        fundingRate8hBps: guard2.fundingRateBps,
        adverseFundingBps: guard2.adverseFundingBps,
        fundingIntervalMin: intervalMin,
        m15Blocked: m15.blocked,
        guard2Blocked: guard2.blocked,
        fwd12h: f12 ? Number(f12.retPct.toFixed(4)) : null,
        fwd24h: f24 ? Number(f24.retPct.toFixed(4)) : null,
        fwd72h: f72 ? Number(f72.retPct.toFixed(4)) : null,
        fund72hBps: f72 ? Number(f72.fundingBps.toFixed(2)) : null,
      });
    }
  }

  // Also add slightly relaxed active hours for full-stack replay parity (matching run-v80-fullstack-parity.ts)
  for (const sym of symbols) {
    const ltfBars = bars1hBySymbol.get(sym)!;
    const htfBars = bars4hBySymbol.get(sym)!;
    const sigs = scanPureSensorV7({
      symbol: sym,
      ltfBars,
      htfBars,
      options: {
        htfSuperTrendFactor: DEFAULT_RUNTIME_CONFIG.htfSuperTrendFactor,
        htfSuperTrendAtrPeriod: DEFAULT_RUNTIME_CONFIG.htfSuperTrendAtrPeriod,
        htfAdxThreshold: Math.max(0, DEFAULT_RUNTIME_CONFIG.htfAdxThreshold - 1.0),
        wt1Threshold: Math.max(0, DEFAULT_RUNTIME_CONFIG.wt1Threshold - 1.0),
        includeRejected: false,
      },
    });
    for (const s of sigs) {
      if (s.entryTsMs < ERA2_START_MS || s.entryTsMs >= ERA2_END_MS) continue;
      const rank = resolvePitRankMapForTs(pitSchedule, s.entryTsMs)?.get(sym);
      if (rank !== undefined && rank <= 15) activeHours.add(s.entryTsMs);
    }
  }

  const bullLongs = allE1Era2.filter((r) => r.side === 'LONG' && r.all40BullShare > 0.55 && !r.m15Blocked);
  const bullLongsPassedGuard2 = bullLongs.filter((r) => !r.guard2Blocked);
  const bullLongsVetoedOnlyGuard2 = bullLongs.filter((r) => r.guard2Blocked);

  // Exact GUARD-2 excess buckets (`adverseFundingBps` = funding_8h_bps - 1.0bp baseline):
  const vetoedAdv2to4 = bullLongsVetoedOnlyGuard2.filter(
    (r) => r.adverseFundingBps !== null && r.adverseFundingBps >= 2.0 && r.adverseFundingBps <= 4.0
  );
  const vetoedAdvGt4 = bullLongsVetoedOnlyGuard2.filter(
    (r) => r.adverseFundingBps !== null && r.adverseFundingBps > 4.0
  );

  // Also raw 8h funding buckets (`fundingRate8hBps`: <= 2, 2..4, > 4) for complete clarity
  const rawFundLe2 = bullLongs.filter((r) => r.fundingRate8hBps === null || r.fundingRate8hBps <= 2.0);
  const rawFund2to4 = bullLongs.filter(
    (r) => r.fundingRate8hBps !== null && r.fundingRate8hBps > 2.0 && r.fundingRate8hBps <= 4.0
  );
  const rawFundGt4 = bullLongs.filter((r) => r.fundingRate8hBps !== null && r.fundingRate8hBps > 4.0);

  // Also ALL-regime E1 LONGs (for context!)
  const allLongsNoM15 = allE1Era2.filter((r) => r.side === 'LONG' && !r.m15Blocked);
  const allLongsVetoedGuard2 = allLongsNoM15.filter((r) => r.guard2Blocked);

  function summarizeBucket(rows: readonly SignalAuditRow[]) {
    return {
      n: rows.length,
      fwd12h: summarizeNums(rows.map((r) => r.fwd12h).filter((x): x is number => x !== null)),
      fwd24h: summarizeNums(rows.map((r) => r.fwd24h).filter((x): x is number => x !== null)),
      fwd72h: summarizeNums(rows.map((r) => r.fwd72h).filter((x): x is number => x !== null)),
      fund72hBps: summarizeNums(rows.map((r) => r.fund72hBps).filter((x): x is number => x !== null)),
      symbols: rows.map((r) => `${r.symbol}@${r.entryUtc.slice(0, 13)}Z(f8h=${r.fundingRate8hBps}bp,adv=${r.adverseFundingBps}bp)`),
    };
  }

  console.log(
    `Scanned ${allE1Era2.length} E1 Era-2 signals (${bullLongs.length} Bull LONG M15-clean: ${bullLongsPassedGuard2.length} passed GUARD-2, ${bullLongsVetoedOnlyGuard2.length} vetoed [2..4bp=${vetoedAdv2to4.length}, >4bp=${vetoedAdvGt4.length}]). Running Era-2 replays...`
  );

  // 2. Run ACTUAL production runFullStackReplay on Era 2 ($2,000, C1_VIP0_BASE) under 3 diagnostic GUARD-2 thresholds
  //    (2.0 bp canonical vs 4.0 bp vs 0 disabled) to measure exact simulated Net-R contribution!
  const replayRuns: Record<string, any> = {};
  for (const [label, thresh] of [
    ['canonical_2_0bp', 2.0],
    ['diagnostic_4_0bp', 4.0],
    ['diagnostic_off_0bp', 0.0],
  ] as const) {
    const t0r = Date.now();
    const res = await runFullStackReplay({
      symbols,
      pitUniverseResolver: (tsMs) => resolvePitUniverseForTs(pitSchedule, tsMs),
      pitRankResolver: (tsMs) => resolvePitRankMapForTs(pitSchedule, tsMs),
      bars1hBySymbol,
      bars4hBySymbol,
      fundingBySymbol,
      deliveryTimeBySymbol,
      instruments,
      startMs: ERA2_START_MS,
      endMs: ERA2_END_MS,
      initialEquityUsd: 2000,
      slippagePreset: 'C1_VIP0_BASE',
      passBarsDirectlyToScan: true,
      exitOnlyWick: true,
      configOverrides: buildV80Config({ e1AdverseFundingVetoBps: thresh }),
      activeSignalHours: activeHours,
      closeRemainingAtEnd: true,
    });
    const dtSec = ((Date.now() - t0r) / 1000).toFixed(1);
    console.log(`    (${label} finished in ${dtSec}s)`);

    const e1Trades = res.closedPositions.filter((p) => p.sleeve === 'E1_PURE');
    const e1Longs = e1Trades.filter((p) => p.side === 'LONG');
    const e1Shorts = e1Trades.filter((p) => p.side === 'SHORT');
    const s4bTrades = res.closedPositions.filter((p) => p.sleeve === 'S4B_XSEC');
    const sumTrueR = (arr: typeof e1Trades) =>
      Number(arr.reduce((acc, p) => acc + (p.trueR ?? 0), 0).toFixed(2));
    const bullE1Longs = e1Longs.filter((p) => getBreadthAt(p.openedAtMs) > 0.55);

    replayRuns[label] = {
      e1AdverseFundingVetoBps: thresh,
      finalEquityUsd: Number(res.finalEquityUsd.toFixed(2)),
      returnPct: Number((((res.finalEquityUsd / 2000) - 1) * 100).toFixed(2)),
      maxDrawdownPct: Number(res.maxDrawdownPct.toFixed(2)),
      totalTrades: res.closedPositions.length,
      totalTrueR: sumTrueR(res.closedPositions),
      e1Trades: e1Trades.length,
      e1TrueR: sumTrueR(e1Trades),
      e1LongTrades: e1Longs.length,
      e1LongTrueR: sumTrueR(e1Longs),
      e1BullLongTrades: bullE1Longs.length,
      e1BullLongTrueR: sumTrueR(bullE1Longs),
      e1ShortTrades: e1Shorts.length,
      e1ShortTrueR: sumTrueR(e1Shorts),
      s4bTrades: s4bTrades.length,
      s4bTrueR: sumTrueR(s4bTrades),
      oracleViolations: res.violations.length,
    };
    console.log(
      `  Replay ${label} (thresh=${thresh}bp): eq=$${replayRuns[label].finalEquityUsd} totR=${replayRuns[label].totalTrueR}R | ` +
        `E1=${replayRuns[label].e1Trades} (${replayRuns[label].e1TrueR}R) E1_LONG=${replayRuns[label].e1LongTrades} (${replayRuns[label].e1LongTrueR}R) ` +
        `E1_BULL_LONG=${replayRuns[label].e1BullLongTrades} (${replayRuns[label].e1BullLongTrueR}R) DD=${replayRuns[label].maxDrawdownPct}%`
    );
  }

  const out = {
    era2Window: '2024-12-01..2026-12-01',
    guard2FormulaNote:
      'Production safetyKernel.ts:evaluateAdverseFundingVeto computes adverseFundingBps = fundingRate8hBps - 1.0bp (baseline) for LONG and blocks when adverseFundingBps >= 2.0 (i.e. raw 8h funding >= +3.0 bps). Both exact adverseFundingBps buckets and raw 8h funding buckets are reported.',
    counts: {
      allE1Era2Signals: allE1Era2.length,
      allE1LongNoM15: allLongsNoM15.length,
      allE1LongVetoedGuard2: allLongsVetoedGuard2.length,
      bullE1LongTotalNoM15: bullLongs.length,
      bullE1LongM15Blocked: allE1Era2.filter((r) => r.side === 'LONG' && r.all40BullShare > 0.55 && r.m15Blocked).length,
      bullE1LongPassedGuard2: bullLongsPassedGuard2.length,
      bullE1LongVetoedOnlyGuard2: bullLongsVetoedOnlyGuard2.length,
      bullVetoedAdverse2to4bp: vetoedAdv2to4.length,
      bullVetoedAdverseGt4bp: vetoedAdvGt4.length,
    },
    bullLongForwardDrift_byExactGuard2AdverseBps: {
      passed_lt_2bp_adverse: summarizeBucket(bullLongsPassedGuard2),
      vetoed_all_ge_2bp_adverse: summarizeBucket(bullLongsVetoedOnlyGuard2),
      vetoed_2_to_4bp_adverse: summarizeBucket(vetoedAdv2to4),
      vetoed_gt_4bp_adverse: summarizeBucket(vetoedAdvGt4),
    },
    bullLongForwardDrift_byRaw8hFundingBps: {
      raw_le_2bp: summarizeBucket(rawFundLe2),
      raw_2_to_4bp: summarizeBucket(rawFund2to4),
      raw_gt_4bp: summarizeBucket(rawFundGt4),
    },
    allRegimeLongForwardDrift_vetoedGuard2: summarizeBucket(allLongsVetoedGuard2),
    diagnosticFullStackReplayEra2: replayRuns,
  };

  console.log('\nBull E1 LONG signal counts (all40 > 0.55, M-15 clean):', out.counts);
  console.log('Passed GUARD-2 (+12h/+24h/+72h):', out.bullLongForwardDrift_byExactGuard2AdverseBps.passed_lt_2bp_adverse.fwd12h, out.bullLongForwardDrift_byExactGuard2AdverseBps.passed_lt_2bp_adverse.fwd24h, out.bullLongForwardDrift_byExactGuard2AdverseBps.passed_lt_2bp_adverse.fwd72h);
  console.log('Vetoed GUARD-2 ALL (+12h/+24h/+72h):', out.bullLongForwardDrift_byExactGuard2AdverseBps.vetoed_all_ge_2bp_adverse.fwd12h, out.bullLongForwardDrift_byExactGuard2AdverseBps.vetoed_all_ge_2bp_adverse.fwd24h, out.bullLongForwardDrift_byExactGuard2AdverseBps.vetoed_all_ge_2bp_adverse.fwd72h);
  console.log('Vetoed 2..4bp adverse (+12h/+24h/+72h):', out.bullLongForwardDrift_byExactGuard2AdverseBps.vetoed_2_to_4bp_adverse.fwd12h, out.bullLongForwardDrift_byExactGuard2AdverseBps.vetoed_2_to_4bp_adverse.fwd24h, out.bullLongForwardDrift_byExactGuard2AdverseBps.vetoed_2_to_4bp_adverse.fwd72h);
  console.log('Vetoed >4bp adverse (+12h/+24h/+72h):', out.bullLongForwardDrift_byExactGuard2AdverseBps.vetoed_gt_4bp_adverse.fwd12h, out.bullLongForwardDrift_byExactGuard2AdverseBps.vetoed_gt_4bp_adverse.fwd24h, out.bullLongForwardDrift_byExactGuard2AdverseBps.vetoed_gt_4bp_adverse.fwd72h);

  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`Saved Block D1 JSON to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
