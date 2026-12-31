#!/usr/bin/env node
/**
 * Apex v8.0-LEAN — Canonical Full-Stack Parity, 48M Matrix & Era-0 Cross-Check Runner
 * ===================================================================================
 * Drives the ACTUAL production `ExecutionEngineV7` + `ReconcilerWatchdog` + `SqliteStoreV7` +
 * `BybitV5Client` + `BybitV5DigitalTwin` + `FormalInvariantOracle` via `runFullStackReplay`.
 *
 * Modes:
 *   --mode 4m-parity   : Runs unskipped vs activeSignalHours fastpath on 2025-01-01..2025-05-01
 *                        ($2000, C1_VIP0_BASE), asserts 0-diff parity via `evaluateParityGate`,
 *                        and exports trades for 1-to-1 diff against Lockbox CSV.
 *   --mode full48m     : Runs full 6-cell 48M matrix ($2000 & $700 x C1, C2, REALISTIC) via
 *                        proven activeSignalHours fastpath, checks G1-G5 (10k block-bootstrap)
 *                        & 0 Oracle violations, and writes canonical Kit CSVs.
 *   --mode era0        : Runs 23M Era-0 Binance (2021-01-01..2022-11-30, $2000, C1_VIP0_BASE)
 *                        with both s4bPriorityAt00Utc=true (v8.0-LEAN) and false (B0+M-11)
 *                        to separate simulator artifacts vs market physics and verify M-14 delta.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { BybitInstrumentSpec, OhlcvBar, PositionRecord, RuntimeConfig } from '../../src/shared/types.ts';
import { DEFAULT_RUNTIME_CONFIG } from '../../src/server/config/runtimeConfig.ts';
import { buildCausal4hBarsFrom1h } from '../../src/server/quant/barSynthesis.ts';
import { computeCausalBreadthSnapshot } from '../../src/server/quant/breadthEngine.ts';
import { ONE_HOUR_MS, scanPureSensorV7 } from '../../src/server/quant/pureSensorV7.ts';
import { type CostPresetId, type TradeFourWayR } from '../../src/server/research/costModel.ts';
import {
  buildMonthlyPitUniverseSchedule,
  formatUtcMonthKey,
  type PitMonthlySchedule,
  resolvePitRankMapForTs,
  resolvePitUniverseForTs,
} from '../../src/server/research/pitUniverse.ts';
import {
  DAY_MS,
  DEFAULT_RESEARCH_PIT_DB_PATH,
  ResearchPitStore,
} from '../../src/server/research/researchPitStore.ts';
import {
  buildDailyNetSeries,
  computeNeweyWestHacT,
  computePsrDsr,
  evaluateMainnetGatesG1ToG5,
  extractSleeveDailyRSeries,
} from '../../src/server/research/statsV2.ts';
import {
  evaluateParityGate,
  type FullStackReplayResult,
  runFullStackReplay,
} from '../../src/server/verification/fullStackReplay.ts';

function parseDateMs(raw: string): number {
  const iso = raw.includes('T') ? raw : `${raw}T00:00:00Z`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`Invalid date: ${raw}`);
  return ms;
}

interface LoadedPitDataset {
  symbols: string[];
  bars1hBySymbol: Map<string, OhlcvBar[]>;
  bars4hBySymbol: Map<string, OhlcvBar[]>;
  fundingBySymbol: Map<string, Map<number, number>>;
  deliveryTimeBySymbol: Map<string, number>;
  instruments: Map<string, BybitInstrumentSpec>;
  pitSchedule: PitMonthlySchedule;
  startMs: number;
  endMs: number;
}

function loadPitDataset(
  dbPath: string,
  startMs: number,
  endMs: number,
  minMaturityDays: number,
  scheduleStartMs?: number,
  medianTurnoverDays = 180
): LoadedPitDataset {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`PIT DB not found: ${dbPath}`);
  }
  const store = new ResearchPitStore(dbPath);
  try {
    const pitSchedule = buildMonthlyPitUniverseSchedule(store, {
      startMs: scheduleStartMs ?? startMs,
      endMs,
      minMaturityDays,
      medianTurnoverDays,
      enterTopN: 40,
      exitKeepTopN: 50,
    });
    const scheduledSet = new Set<string>(pitSchedule.allSymbols);
    const rawInstruments = store.getInstruments();
    const metaBySym = new Map(rawInstruments.map((i) => [i.symbol, i]));
    const warmupStart = startMs - 90 * DAY_MS;

    const bars1hBySymbol = new Map<string, OhlcvBar[]>();
    const bars4hBySymbol = new Map<string, OhlcvBar[]>();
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
      bars4hBySymbol.set(sym, buildCausal4hBarsFrom1h(bars));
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
      bars4hBySymbol,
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

/**
 * Computes a guaranteed superset of all hourly timestamps where ANY PIT Top-15 symbol
 * can produce a passing `E1_PURE` signal. Uses a generous `-0.5` safety buffer on both
 * `wt1Threshold` and `htfAdxThreshold` so EMA truncation boundary effects in 1000-bar
 * slices inside `ExecutionEngineV7` can never cause a missed signal.
 */
function buildActiveSignalHoursSuperset(
  data: LoadedPitDataset,
  config: Partial<RuntimeConfig>
): Set<number> {
  const wtThresh = Math.max(0, (config.wt1Threshold ?? DEFAULT_RUNTIME_CONFIG.wt1Threshold) - 1.0);
  const adxThresh = Math.max(0, (config.htfAdxThreshold ?? DEFAULT_RUNTIME_CONFIG.htfAdxThreshold) - 1.0);
  const maxRank = config.e1MaxPitRank ?? DEFAULT_RUNTIME_CONFIG.e1MaxPitRank;
  const hours = new Set<number>();

  for (const sym of data.symbols) {
    const ltfBars = data.bars1hBySymbol.get(sym);
    const htfBars = data.bars4hBySymbol.get(sym);
    if (!ltfBars || !htfBars || ltfBars.length === 0) continue;

    const sigs = scanPureSensorV7({
      symbol: sym,
      ltfBars,
      htfBars,
      options: {
        htfSuperTrendFactor: config.htfSuperTrendFactor ?? DEFAULT_RUNTIME_CONFIG.htfSuperTrendFactor,
        htfSuperTrendAtrPeriod: config.htfSuperTrendAtrPeriod ?? DEFAULT_RUNTIME_CONFIG.htfSuperTrendAtrPeriod,
        htfAdxThreshold: adxThresh,
        wt1Threshold: wtThresh,
        includeRejected: false,
      },
    });
    for (const s of sigs) {
      if (s.entryTsMs < data.startMs || s.entryTsMs > data.endMs) continue;
      if (maxRank > 0) {
        const rankMap = resolvePitRankMapForTs(data.pitSchedule, s.entryTsMs);
        const rank = rankMap?.get(sym);
        if (rank === undefined || rank > maxRank) continue;
      }
      hours.add(s.entryTsMs);
    }
  }
  return hours;
}

function buildV80LeanConfig(overrides: Partial<RuntimeConfig> = {}): Partial<RuntimeConfig> {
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

function calcPf(vals: readonly number[]): number {
  let pos = 0;
  let neg = 0;
  for (const r of vals) {
    if (r > 0) pos += r;
    else if (r < 0) neg += Math.abs(r);
  }
  return neg > 0 ? pos / neg : pos > 0 ? 99 : 0;
}

function runBlockBootstrapG5(dailyRet: readonly number[], iterations = 10_000, blockSize = 5, seed = 42): number {
  const n = dailyRet.length;
  if (n < 30) return 0;
  // Deterministic Mulberry32 PRNG
  let state = seed >>> 0;
  const rand = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const nBlocks = Math.ceil(365 / blockSize);
  let hits = 0;
  for (let it = 0; it < iterations; it++) {
    let eq = 1.0;
    let peak = 1.0;
    let breached = false;
    let days = 0;
    for (let b = 0; b < nBlocks; b++) {
      const start = Math.floor(rand() * n);
      for (let off = 0; off < blockSize && days < 365; off++) {
        const r = dailyRet[(start + off) % n];
        eq *= Math.max(0.01, 1 + r);
        if (eq > peak) peak = eq;
        else if (peak - eq >= 0.25 * peak) {
          breached = true;
          break;
        }
        days++;
      }
      if (breached || days >= 365) break;
    }
    if (breached) hits++;
  }
  return Number(((hits / iterations) * 100).toFixed(2));
}

function classifyRegimeBucket(bullShare: number): string {
  if (bullShare > 0.55) return 'BULL_HIGH_BREADTH';
  if (bullShare > 0.40) return 'NEUTRAL_CHOP';
  return 'BEAR_LOW_BREADTH';
}

function classifyEra(tsMs: number, datasetTag: '48M' | 'ERA0'): string {
  if (datasetTag === 'ERA0') return 'ERA0_2021_2022';
  const splitMs = Date.parse('2024-12-01T00:00:00Z');
  return tsMs < splitMs ? 'ERA1_2022_2024' : 'ERA2_2024_2026';
}

function buildDailyRegimeMap(
  data: LoadedPitDataset,
  cachePath?: string
): Map<string, { bullShare: number; btcClose: number; btcRet1d: number; btcRet7d: number; btcRet30d: number }> {
  if (cachePath && fs.existsSync(cachePath)) {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Record<
      string,
      { bullShare: number; btcClose: number; btcRet1d: number; btcRet7d: number; btcRet30d: number }
    >;
    return new Map(Object.entries(raw));
  }
  const out = new Map<string, { bullShare: number; btcClose: number; btcRet1d: number; btcRet7d: number; btcRet30d: number }>();
  const btcBars = data.bars1hBySymbol.get('BTCUSDT') ?? [];
  const btcCloseByTs = new Map<number, number>();
  for (const b of btcBars) btcCloseByTs.set(b.open_time, b.close);

  const firstDay = Math.floor(data.startMs / DAY_MS) * DAY_MS;
  const lastDay = Math.floor(data.endMs / DAY_MS) * DAY_MS;

  for (let dayMs = firstDay; dayMs <= lastDay; dayMs += DAY_MS) {
    const active = resolvePitUniverseForTs(data.pitSchedule, dayMs);
    const barMap = new Map<string, readonly OhlcvBar[]>();
    for (const sym of active) {
      const bars = data.bars1hBySymbol.get(sym);
      if (!bars) continue;
      let lo = 0;
      let hi = bars.length - 1;
      let ans = -1;
      const target = dayMs - ONE_HOUR_MS;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (bars[mid].open_time <= target) {
          ans = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (ans >= 0) {
        barMap.set(sym, bars.slice(Math.max(0, ans - 720), ans + 1));
      }
    }
    const snap = computeCausalBreadthSnapshot(barMap, dayMs, 'ALL40_40PCT', active);
    const btcNow = btcCloseByTs.get(dayMs - ONE_HOUR_MS) ?? 0;
    const btc1d = btcCloseByTs.get(dayMs - ONE_HOUR_MS - DAY_MS) ?? 0;
    const btc7d = btcCloseByTs.get(dayMs - ONE_HOUR_MS - 7 * DAY_MS) ?? 0;
    const btc30d = btcCloseByTs.get(dayMs - ONE_HOUR_MS - 30 * DAY_MS) ?? 0;
    const dateUtc = new Date(dayMs).toISOString().slice(0, 10);
    out.set(dateUtc, {
      bullShare: Number(snap.all40BullShare.toFixed(4)),
      btcClose: Number(btcNow.toFixed(2)),
      btcRet1d: btc1d > 0 ? Number((((btcNow - btc1d) / btc1d) * 100).toFixed(4)) : 0,
      btcRet7d: btc7d > 0 ? Number((((btcNow - btc7d) / btc7d) * 100).toFixed(4)) : 0,
      btcRet30d: btc30d > 0 ? Number((((btcNow - btc30d) / btc30d) * 100).toFixed(4)) : 0,
    });
  }
  if (cachePath) {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(Object.fromEntries(out.entries())), 'utf8');
  }
  return out;
}

function exportCanonicalTradesCsv(
  outPath: string,
  res: FullStackReplayResult,
  regimeMap: Map<string, { bullShare: number }>,
  datasetTag: '48M' | 'ERA0',
  riskPct = 0.5
): Map<string, number> {
  const fwByPosId = new Map<string, TradeFourWayR>(
    (res.fourWayTrades ?? []).map((t) => [t.positionId, t])
  );
  const header = [
    'trade_id',
    'era',
    'sleeve',
    'symbol',
    'side',
    'opened_utc',
    'closed_utc',
    'opened_at_ms',
    'closed_at_ms',
    'hold_hours',
    'rollover_count',
    'entry_price',
    'exit_price',
    'sl_dist_pct',
    'leverage',
    'qty',
    'risk_usd',
    'base_unit_risk_usd',
    'gross_price_usd',
    'fee_slip_usd',
    'funding_usd',
    'realised_pnl_usd',
    'true_r',
    'portfolio_r',
    'exit_reason',
    'entry_all40_bull_share',
    'entry_regime_bucket',
  ];

  // Track running equity at trade open to compute exact base_unit_risk_usd & portfolio_r
  const sorted = [...res.closedPositions].sort((a, b) => a.openedAtMs - b.openedAtMs);
  const closeEvents = [...res.closedPositions]
    .filter((p) => p.closedAtMs !== null)
    .sort((a, b) => (a.closedAtMs ?? 0) - (b.closedAtMs ?? 0));
  let eqAtCheck = res.initialEquityUsd;
  let cIdx = 0;

  const portRByPosId = new Map<string, number>();
  const lines = [header.join(',')];
  let seq = 0;
  for (const p of sorted) {
    seq += 1;
    while (cIdx < closeEvents.length && (closeEvents[cIdx].closedAtMs ?? 0) <= p.openedAtMs) {
      eqAtCheck += closeEvents[cIdx].realisedPnlUsd ?? 0;
      cIdx++;
    }
    const baseUnitRiskUsd = Math.max(1e-6, eqAtCheck * (riskPct / 100));
    const fw = fwByPosId.get(p.id);
    const closedMs = p.closedAtMs ?? p.openedAtMs;
    const holdHours = Math.max(0, (closedMs - p.openedAtMs) / ONE_HOUR_MS);
    const slDistPct = Number.isFinite(p.slDistPct)
      ? p.slDistPct
      : p.entryPrice > 0
        ? (Math.abs(p.entryPrice - p.slPrice) / p.entryPrice) * 100
        : 0;
    const realisedPnl = p.realisedPnlUsd ?? 0;
    const grossPriceUsd = fw ? fw.grossPriceUsd : realisedPnl + (p.feesUsd ?? 0) - (p.fundingUsd ?? 0);
    const feeSlipUsd = fw ? -fw.feeSlippageUsd : p.feesUsd ?? 0;
    const fundingUsd = fw ? fw.fundingUsd : p.fundingUsd ?? 0;
    const trueR = p.trueR ?? 0;
    const portR = realisedPnl / baseUnitRiskUsd;
    portRByPosId.set(p.id, portR);
    const entryDay = new Date(p.openedAtMs).toISOString().slice(0, 10);
    const bullShare = regimeMap.get(entryDay)?.bullShare ?? 0.5;
    const bucket = classifyRegimeBucket(bullShare);
    const row = [
      `fs_${seq}`,
      classifyEra(p.openedAtMs, datasetTag),
      p.sleeve ?? 'E1_PURE',
      p.symbol,
      p.side,
      new Date(p.openedAtMs).toISOString(),
      new Date(closedMs).toISOString(),
      String(p.openedAtMs),
      String(closedMs),
      holdHours.toFixed(2),
      String(p.rolloverCount ?? 0),
      p.entryPrice.toFixed(6),
      (p.exitPrice ?? p.entryPrice).toFixed(6),
      slDistPct.toFixed(4),
      String(p.leverage),
      String(p.qty),
      p.riskUsd.toFixed(4),
      baseUnitRiskUsd.toFixed(4),
      grossPriceUsd.toFixed(4),
      feeSlipUsd.toFixed(4),
      fundingUsd.toFixed(4),
      realisedPnl.toFixed(4),
      trueR.toFixed(4),
      portR.toFixed(4),
      p.closeReason ?? 'UNKNOWN',
      bullShare.toFixed(4),
      bucket,
    ];
    lines.push(row.join(','));
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
  return portRByPosId;
}

function computeTradePortRMap(res: FullStackReplayResult, riskPct = 0.5): Map<string, number> {
  const sorted = [...res.closedPositions].sort((a, b) => a.openedAtMs - b.openedAtMs);
  const closeEvents = [...res.closedPositions]
    .filter((p) => p.closedAtMs !== null)
    .sort((a, b) => (a.closedAtMs ?? 0) - (b.closedAtMs ?? 0));
  let eqAtCheck = res.initialEquityUsd;
  let cIdx = 0;
  const out = new Map<string, number>();
  for (const p of sorted) {
    while (cIdx < closeEvents.length && (closeEvents[cIdx].closedAtMs ?? 0) <= p.openedAtMs) {
      eqAtCheck += closeEvents[cIdx].realisedPnlUsd ?? 0;
      cIdx++;
    }
    const baseUnitRiskUsd = Math.max(1e-6, eqAtCheck * (riskPct / 100));
    out.set(p.id, (p.realisedPnlUsd ?? 0) / baseUnitRiskUsd);
  }
  return out;
}

function exportCanonicalDailyCsv(
  outPath: string,
  res: FullStackReplayResult,
  regimeMap: Map<string, { bullShare: number; btcClose: number; btcRet1d: number; btcRet7d: number; btcRet30d: number }>,
  startMs: number,
  endMs: number,
  datasetTag: '48M' | 'ERA0',
  riskPct = 0.5
): void {
  const header = [
    'date_utc',
    'era',
    'equity_usd',
    'peak_equity_usd',
    'drawdown_pct',
    'daily_pnl_usd',
    'daily_return_pct',
    'daily_port_r',
    'e1_port_r',
    's4b_port_r',
    'trades_closed',
    'e1_closed',
    's4b_closed',
    'open_slots_eod',
    'e1_open_eod',
    's4b_open_eod',
    'all40_bull_share',
    'btc_close',
    'btc_ret_1d_pct',
    'btc_ret_7d_pct',
    'btc_ret_30d_pct',
    'regime_bucket',
  ];

  const portRByPosId = computeTradePortRMap(res, riskPct);
  const byCloseDay = new Map<string, PositionRecord[]>();
  for (const p of res.closedPositions) {
    const d = new Date(p.closedAtMs ?? p.openedAtMs).toISOString().slice(0, 10);
    const arr = byCloseDay.get(d) ?? [];
    arr.push(p);
    byCloseDay.set(d, arr);
  }

  let eq = res.initialEquityUsd;
  let peak = eq;
  const lines = [header.join(',')];

  const firstDay = Math.floor(startMs / DAY_MS) * DAY_MS;
  const lastDay = Math.floor(endMs / DAY_MS) * DAY_MS;

  for (let dayMs = firstDay; dayMs <= lastDay; dayMs += DAY_MS) {
    const dateUtc = new Date(dayMs).toISOString().slice(0, 10);
    const eodMs = dayMs + DAY_MS - 1;
    const closed = byCloseDay.get(dateUtc) ?? [];
    const startEq = eq;

    let dailyPnl = 0;
    let dailyPortR = 0;
    let e1PortR = 0;
    let s4bPortR = 0;
    let e1Closed = 0;
    let s4bClosed = 0;
    for (const p of closed) {
      const pnl = p.realisedPnlUsd ?? 0;
      const pr = portRByPosId.get(p.id) ?? 0;
      dailyPnl += pnl;
      dailyPortR += pr;
      if (p.sleeve === 'S4B_XSEC') {
        s4bPortR += pr;
        s4bClosed += 1;
      } else {
        e1PortR += pr;
        e1Closed += 1;
      }
    }
    eq = startEq + dailyPnl;
    if (eq > peak) peak = eq;
    const ddPct = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
    const dailyRetPct = startEq > 0 ? (dailyPnl / startEq) * 100 : 0;

    let e1Open = 0;
    let s4bOpen = 0;
    for (const p of res.closedPositions) {
      if (p.openedAtMs <= eodMs && (p.closedAtMs ?? Number.POSITIVE_INFINITY) > eodMs) {
        if (p.sleeve === 'S4B_XSEC') s4bOpen += 1;
        else e1Open += 1;
      }
    }
    const reg = regimeMap.get(dateUtc) ?? {
      bullShare: 0.5,
      btcClose: 0,
      btcRet1d: 0,
      btcRet7d: 0,
      btcRet30d: 0,
    };

    lines.push(
      [
        dateUtc,
        classifyEra(dayMs, datasetTag),
        eq.toFixed(4),
        peak.toFixed(4),
        ddPct.toFixed(4),
        dailyPnl.toFixed(4),
        dailyRetPct.toFixed(6),
        dailyPortR.toFixed(4),
        e1PortR.toFixed(4),
        s4bPortR.toFixed(4),
        String(closed.length),
        String(e1Closed),
        String(s4bClosed),
        String(e1Open + s4bOpen),
        String(e1Open),
        String(s4bOpen),
        reg.bullShare.toFixed(4),
        reg.btcClose.toFixed(2),
        reg.btcRet1d.toFixed(4),
        reg.btcRet7d.toFixed(4),
        reg.btcRet30d.toFixed(4),
        classifyRegimeBucket(reg.bullShare),
      ].join(',')
    );
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
}

function summarizeCell(
  label: string,
  res: FullStackReplayResult,
  startMs: number,
  endMs: number,
  initialEquityUsd: number,
  presetId: CostPresetId,
  trialK = 7,
  bootIters = 10_000
): Record<string, unknown> {
  const fwTrades = res.fourWayTrades ?? [];
  const fwByPos = new Map(fwTrades.map((t) => [t.positionId, t]));
  const daily = buildDailyNetSeries(res.closedPositions, fwTrades, startMs, endMs, initialEquityUsd);
  const riskFrac = 0.005;
  const netPortR = daily.dailyReturn.reduce((a, b) => a + b, 0) / riskFrac;
  const avgNetPortR = res.totalTrades > 0 ? netPortR / res.totalTrades : 0;
  const hac = computeNeweyWestHacT(daily.dailyReturn);
  const psrDsr = computePsrDsr(daily.dailyReturn, trialK);
  const g5Prob = runBlockBootstrapG5(daily.dailyReturn, bootIters, 5, 42);

  const splitMs = Date.parse('2024-12-01T00:00:00Z');
  const era1R = res.closedPositions
    .filter((p) => (p.closedAtMs ?? p.openedAtMs) < splitMs)
    .map((p) => fwByPos.get(p.id)?.net_true_R ?? p.trueR ?? 0);
  const era2R = res.closedPositions
    .filter((p) => (p.closedAtMs ?? p.openedAtMs) >= splitMs)
    .map((p) => fwByPos.get(p.id)?.net_true_R ?? p.trueR ?? 0);
  const e1Pos = res.closedPositions.filter((p) => p.sleeve !== 'S4B_XSEC');
  const s4bPos = res.closedPositions.filter((p) => p.sleeve === 'S4B_XSEC');
  const e1R = e1Pos.map((p) => fwByPos.get(p.id)?.net_true_R ?? p.trueR ?? 0);
  const s4bR = s4bPos.map((p) => fwByPos.get(p.id)?.net_true_R ?? p.trueR ?? 0);

  const gates = evaluateMainnetGatesG1ToG5({
    sharpeAnnualized: psrDsr.sharpeAnnualized,
    psrVsZeroPct: psrDsr.psrVsZero * 100,
    hacT: hac.tStat,
    era1Pf: calcPf(era1R),
    era2Pf: calcPf(era2R),
    e1Pf: calcPf(e1R),
    s4bPf: calcPf(s4bR),
    avgNetTrueR: res.fourWayR?.avgNetTrueR ?? res.avgTrueR,
    avgNetPortfolioR: avgNetPortR,
    presetId: presetId === 'C1_MAKER_TAKER_REALISTIC' ? undefined : presetId,
    mc1yProbDd25Pct: g5Prob,
  });

  // Compute max underwater days on daily equity
  let eq = 1.0;
  let peak = 1.0;
  let curUw = 0;
  let maxUw = 0;
  let closeMaxDd = 0;
  for (const r of daily.dailyReturn) {
    eq *= Math.max(0.01, 1 + r);
    if (eq >= peak) {
      peak = eq;
      curUw = 0;
    } else {
      curUw += 1;
      if (curUw > maxUw) maxUw = curUw;
      const dd = ((peak - eq) / peak) * 100;
      if (dd > closeMaxDd) closeMaxDd = dd;
    }
  }

  return {
    label,
    presetId,
    initialEquityUsd,
    finalEquityUsd: Number(res.finalEquityUsd.toFixed(2)),
    returnPct: Number(res.returnPct.toFixed(2)),
    maxDrawdownPct: Number(res.maxDrawdownPct.toFixed(2)),
    closeMaxDdPct: Number(closeMaxDd.toFixed(2)),
    maxUnderwaterDays: maxUw,
    totalTrades: res.totalTrades,
    e1Trades: e1Pos.length,
    s4bTrades: s4bPos.length,
    e1NetTrueR: Number(e1R.reduce((a, b) => a + b, 0).toFixed(2)),
    s4bNetTrueR: Number(s4bR.reduce((a, b) => a + b, 0).toFixed(2)),
    e1Pf: Number(calcPf(e1R).toFixed(3)),
    s4bPf: Number(calcPf(s4bR).toFixed(3)),
    era1NetTrueR: Number(era1R.reduce((a, b) => a + b, 0).toFixed(2)),
    era1Pf: Number(calcPf(era1R).toFixed(3)),
    era2NetTrueR: Number(era2R.reduce((a, b) => a + b, 0).toFixed(2)),
    era2Pf: Number(calcPf(era2R).toFixed(3)),
    totalTrueR: Number(res.totalTrueR.toFixed(2)),
    avgTrueR: Number(res.avgTrueR.toFixed(4)),
    netPortfolioR: Number(netPortR.toFixed(2)),
    avgNetPortfolioR: Number(avgNetPortR.toFixed(4)),
    profitFactorR: Number(res.profitFactorR.toFixed(3)),
    winRatePct: Number(res.winRatePct.toFixed(2)),
    sharpeAnn: Number(psrDsr.sharpeAnnualized.toFixed(3)),
    hacT: Number(hac.tStat.toFixed(3)),
    psrPct: Number((psrDsr.psrVsZero * 100).toFixed(2)),
    dsrK7Pct: Number((psrDsr.dsr * 100).toFixed(2)),
    g5ProbDd25Pct: g5Prob,
    gates,
    fillRatePct: res.fillRatePct,
    filledOrders: res.filledOrdersCount,
    expiredOrders: res.expiredOrdersCount,
    walletDbDriftUsd: Number(res.walletDbDriftUsd.toFixed(6)),
    oracleViolations: res.violations.length,
    delistingEvents: res.delistingEvents.length,
    killSwitchTriggered: Boolean(res.killSwitchEvent?.triggered),
    fourWayR: res.fourWayR,
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string', default: '4m-parity' },
      db: { type: 'string', default: DEFAULT_RESEARCH_PIT_DB_PATH },
      'out-dir': { type: 'string', default: 'scratch_fullstack' },
      cells: { type: 'string', default: '' },
    },
  });

  const mode = values.mode ?? '4m-parity';
  const outDir = values['out-dir'] ?? 'scratch_fullstack';
  fs.mkdirSync(outDir, { recursive: true });

  if (mode === '4m-parity') {
    const startMs = parseDateMs('2025-01-01');
    const endMs = parseDateMs('2025-05-01');
    console.log(`[4M-PARITY] Loading ${values.db} (2025-01-01..2025-05-01, full 48M PIT hysteresis)...`);
    const data = loadPitDataset(
      values.db ?? DEFAULT_RESEARCH_PIT_DB_PATH,
      startMs,
      endMs,
      180,
      parseDateMs('2022-12-01')
    );
    const cfg = buildV80LeanConfig();

    const tPre = Date.now();
    const activeSignalHours = buildActiveSignalHoursSuperset(data, cfg);
    console.log(
      `[4M-PARITY] Precomputed activeSignalHours=${activeSignalHours.size} in ${((Date.now() - tPre) / 1000).toFixed(2)}s`
    );

    const shared = {
      symbols: data.symbols,
      pitUniverseResolver: (tsMs: number) => resolvePitUniverseForTs(data.pitSchedule, tsMs),
      pitRankResolver: (tsMs: number) => resolvePitRankMapForTs(data.pitSchedule, tsMs),
      bars1hBySymbol: data.bars1hBySymbol,
      bars4hBySymbol: data.bars4hBySymbol,
      fundingBySymbol: data.fundingBySymbol,
      deliveryTimeBySymbol: data.deliveryTimeBySymbol,
      instruments: data.instruments,
      startMs,
      endMs,
      initialEquityUsd: 2000,
      slippagePreset: 'C1_VIP0_BASE' as CostPresetId,
      passBarsDirectlyToScan: true,
      exitOnlyWick: true,
      configOverrides: cfg,
    };

    const t1 = Date.now();
    const unskipped = await runFullStackReplay(shared);
    const dtUnskipped = ((Date.now() - t1) / 1000).toFixed(2);
    console.log(
      `[4M-PARITY] UNSKIPPED: elapsed=${dtUnskipped}s trades=${unskipped.totalTrades} eq=$${unskipped.finalEquityUsd.toFixed(2)} trueR=${unskipped.totalTrueR.toFixed(2)}R pf=${unskipped.profitFactorR.toFixed(3)} dd=${unskipped.maxDrawdownPct.toFixed(2)}% violations=${unskipped.violations.length} drift=$${unskipped.walletDbDriftUsd.toFixed(6)}`
    );

    const t2 = Date.now();
    const fastpath = await runFullStackReplay({ ...shared, activeSignalHours });
    const dtFast = ((Date.now() - t2) / 1000).toFixed(2);
    console.log(
      `[4M-PARITY] FASTPATH:  elapsed=${dtFast}s trades=${fastpath.totalTrades} eq=$${fastpath.finalEquityUsd.toFixed(2)} trueR=${fastpath.totalTrueR.toFixed(2)}R pf=${fastpath.profitFactorR.toFixed(3)} dd=${fastpath.maxDrawdownPct.toFixed(2)}% violations=${fastpath.violations.length} drift=$${fastpath.walletDbDriftUsd.toFixed(6)}`
    );

    const parity = evaluateParityGate(unskipped, fastpath, data.pitSchedule.scheduleHash);
    console.log(`[4M-PARITY] GATE: ${JSON.stringify(parity)}`);

    const regimeMap = buildDailyRegimeMap(data);
    exportCanonicalTradesCsv(path.join(outDir, 'fullstack_4m_trades.csv'), unskipped, regimeMap, '48M');
    fs.writeFileSync(
      path.join(outDir, 'fullstack_4m_summary.json'),
      JSON.stringify(
        {
          dtUnskippedSec: Number(dtUnskipped),
          dtFastpathSec: Number(dtFast),
          speedup: Number((Number(dtUnskipped) / Math.max(0.01, Number(dtFast))).toFixed(2)),
          activeSignalHoursCount: activeSignalHours.size,
          parity,
          unskipped: summarizeCell('4M_UNSKIPPED', unskipped, startMs, endMs, 2000, 'C1_VIP0_BASE', 7, 1000),
          fastpath: summarizeCell('4M_FASTPATH', fastpath, startMs, endMs, 2000, 'C1_VIP0_BASE', 7, 1000),
        },
        null,
        2
      )
    );
    if (!parity.ok) {
      console.error('[4M-PARITY] FATAL: activeSignalHours fastpath did NOT achieve 0-diff parity!');
      process.exit(1);
    }
    return;
  }

  if (mode === 'era0') {
    const startMs = parseDateMs('2021-01-01');
    const endMs = parseDateMs('2022-11-30T23:00:00Z');
    const results: Record<string, unknown> = {};

    const allEra0Specs = [
      { tag: 'med90_m14_on', medDays: 90, prio: true, exportKit: true },
      { tag: 'med90_m14_off', medDays: 90, prio: false, exportKit: false },
      { tag: 'med180_m14_on', medDays: 180, prio: true, exportKit: false },
    ];
    const era0Filter = values.cells
      ? new Set(values.cells.split(',').map((s) => s.trim()).filter(Boolean))
      : null;
    const era0Specs = era0Filter
      ? allEra0Specs.filter((s) => era0Filter.has(s.tag))
      : allEra0Specs;
    const era0SummaryPath = path.join(
      outDir,
      `era0_fullstack_${era0Filter ? Array.from(era0Filter).join('_') : 'all'}.json`
    );

    for (const runSpec of era0Specs) {
      console.log(`[ERA0 ${runSpec.tag}] Loading ${values.db} (minMat=90d, medTurn=${runSpec.medDays}d)...`);
      const data = loadPitDataset(
        values.db ?? 'data/research_era0_binance_2021.sqlite',
        startMs,
        endMs,
        90,
        undefined,
        runSpec.medDays
      );
      const regimeMap = buildDailyRegimeMap(data);
      const cfg = buildV80LeanConfig({ s4bPriorityAt00Utc: runSpec.prio });
      const activeSignalHours = buildActiveSignalHoursSuperset(data, cfg);
      const t0 = Date.now();
      const res = await runFullStackReplay({
        symbols: data.symbols,
        pitUniverseResolver: (tsMs: number) => resolvePitUniverseForTs(data.pitSchedule, tsMs),
        pitRankResolver: (tsMs: number) => resolvePitRankMapForTs(data.pitSchedule, tsMs),
        bars1hBySymbol: data.bars1hBySymbol,
        bars4hBySymbol: data.bars4hBySymbol,
        fundingBySymbol: data.fundingBySymbol,
        deliveryTimeBySymbol: data.deliveryTimeBySymbol,
        instruments: data.instruments,
        startMs,
        endMs,
        initialEquityUsd: 2000,
        slippagePreset: 'C1_VIP0_BASE',
        passBarsDirectlyToScan: true,
        exitOnlyWick: true,
        activeSignalHours,
        configOverrides: cfg,
      });
      const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(2));
      const summary = summarizeCell(`ERA0_${runSpec.tag}`, res, startMs, endMs, 2000, 'C1_VIP0_BASE', 7, 10_000);
      results[runSpec.tag] = { ...summary, elapsedSec };
      console.log(
        `[ERA0 ${runSpec.tag}] elapsed=${elapsedSec}s trades=${res.totalTrades} (E1=${summary.e1Trades}:${summary.e1NetTrueR}R/PF${summary.e1Pf} / S4B=${summary.s4bTrades}:${summary.s4bNetTrueR}R/PF${summary.s4bPf}) portR=${summary.netPortfolioR}R eq=$${res.finalEquityUsd.toFixed(2)} dd=${res.maxDrawdownPct.toFixed(2)}% delist=${res.delistingEvents.length} violations=${res.violations.length}`
      );
      if (runSpec.exportKit) {
        exportCanonicalTradesCsv(
          path.join(outDir, 'v80_lean_trades_era0_2021_c1.csv'),
          res,
          regimeMap,
          'ERA0'
        );
        exportCanonicalDailyCsv(
          path.join(outDir, 'v80_lean_daily_returns_era0_2021_c1.csv'),
          res,
          regimeMap,
          startMs,
          endMs,
          'ERA0'
        );
      }
      fs.writeFileSync(era0SummaryPath, JSON.stringify(results, null, 2));
    }
    return;
  }

  if (mode === 'era0-med180') {
    const startMs = parseDateMs('2021-01-01');
    const endMs = parseDateMs('2022-11-30T23:00:00Z');
    console.log(`[ERA0-MED180] Loading ${values.db} (minMat=90d, medTurn=180d, M-14 ON)...`);
    const data = loadPitDataset(
      values.db ?? 'data/research_era0_binance_2021.sqlite',
      startMs,
      endMs,
      90,
      undefined,
      180
    );
    const regimeMap = buildDailyRegimeMap(data);
    const cfg = buildV80LeanConfig({ s4bPriorityAt00Utc: true });
    const activeSignalHours = buildActiveSignalHoursSuperset(data, cfg);
    console.log(`[ERA0-MED180] Symbols=${data.symbols.length} activeSignalHours=${activeSignalHours.size}`);

    const allCells: Array<{ eq: number; preset: CostPresetId; tag: string; fileTag: string }> = [
      { eq: 2000, preset: 'C1_VIP0_BASE', tag: 'era0_med180_2000_c1', fileTag: 'c1' },
      { eq: 2000, preset: 'C2_POST_CASCADE', tag: 'era0_med180_2000_c2', fileTag: 'c2' },
      { eq: 700, preset: 'C1_VIP0_BASE', tag: 'era0_med180_700_c1', fileTag: 'c1_700' },
      { eq: 700, preset: 'C2_POST_CASCADE', tag: 'era0_med180_700_c2', fileTag: 'c2_700' },
    ];
    const filterSet = values.cells
      ? new Set(values.cells.split(',').map((s) => s.trim()).filter(Boolean))
      : null;
    const cells = filterSet ? allCells.filter((c) => filterSet.has(c.tag)) : allCells;
    const results: Record<string, unknown> = {
      generatedAtUtc: new Date().toISOString(),
      scheduleHash: data.pitSchedule.scheduleHash,
      universeCount: data.symbols.length,
      activeSignalHoursCount: activeSignalHours.size,
      cells: {},
    };
    const summaryPath = path.join(outDir, 'era0_med180_matrix_summary.json');

    for (const cell of cells) {
      const t0 = Date.now();
      const res = await runFullStackReplay({
        symbols: data.symbols,
        pitUniverseResolver: (tsMs: number) => resolvePitUniverseForTs(data.pitSchedule, tsMs),
        pitRankResolver: (tsMs: number) => resolvePitRankMapForTs(data.pitSchedule, tsMs),
        bars1hBySymbol: data.bars1hBySymbol,
        bars4hBySymbol: data.bars4hBySymbol,
        fundingBySymbol: data.fundingBySymbol,
        deliveryTimeBySymbol: data.deliveryTimeBySymbol,
        instruments: data.instruments,
        startMs,
        endMs,
        initialEquityUsd: cell.eq,
        slippagePreset: cell.preset,
        passBarsDirectlyToScan: true,
        exitOnlyWick: true,
        activeSignalHours,
        configOverrides: cfg,
      });
      const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(2));
      const summary = summarizeCell(cell.tag, res, startMs, endMs, cell.eq, cell.preset, 15, 10_000);
      (results.cells as Record<string, unknown>)[cell.tag] = { ...summary, elapsedSec };
      console.log(
        `[ERA0-MED180 ${cell.tag}] elapsed=${elapsedSec}s trades=${res.totalTrades} (E1=${summary.e1Trades}:${summary.e1NetTrueR}R/PF${summary.e1Pf} / S4B=${summary.s4bTrades}:${summary.s4bNetTrueR}R/PF${summary.s4bPf}) portR=${summary.netPortfolioR}R SR=${summary.sharpeAnn} eq=$${res.finalEquityUsd.toFixed(2)} dd=${res.maxDrawdownPct.toFixed(2)}% G5=${summary.g5ProbDd25Pct}% violations=${res.violations.length}`
      );
      exportCanonicalTradesCsv(
        path.join(outDir, `v80_lean_trades_era0_med180_${cell.fileTag}.csv`),
        res,
        regimeMap,
        'ERA0'
      );
      exportCanonicalDailyCsv(
        path.join(outDir, `v80_lean_daily_returns_era0_med180_${cell.fileTag}.csv`),
        res,
        regimeMap,
        startMs,
        endMs,
        'ERA0'
      );
      fs.writeFileSync(summaryPath, JSON.stringify(results, null, 2));
    }
    return;
  }

  if (mode === 'full48m') {
    const startMs = parseDateMs('2022-12-01');
    const endMs = parseDateMs('2026-12-01');
    console.log(`[FULL48M] Loading ${values.db} (2022-12-01..2026-12-01, minMaturity=180d)...`);
    const data = loadPitDataset(values.db ?? DEFAULT_RESEARCH_PIT_DB_PATH, startMs, endMs, 180);
    const cfg = buildV80LeanConfig();
    const activeSignalHours = buildActiveSignalHoursSuperset(data, cfg);
    console.log(`[FULL48M] Symbols=${data.symbols.length} activeSignalHours=${activeSignalHours.size}`);
    const regimeMap = buildDailyRegimeMap(data, path.join(outDir, 'regime_map_48m.json'));

    const allMatrix: Array<{ eq: number; preset: CostPresetId; tag: string; exportKey?: string }> = [
      { eq: 2000, preset: 'C1_VIP0_BASE', tag: '48m_2000_c1', exportKey: 'c1' },
      { eq: 2000, preset: 'C2_POST_CASCADE', tag: '48m_2000_c2', exportKey: 'c2' },
      { eq: 2000, preset: 'C1_MAKER_TAKER_REALISTIC', tag: '48m_2000_realistic', exportKey: 'realistic' },
      { eq: 700, preset: 'C1_VIP0_BASE', tag: '48m_700_c1' },
      { eq: 700, preset: 'C2_POST_CASCADE', tag: '48m_700_c2' },
      { eq: 700, preset: 'C1_MAKER_TAKER_REALISTIC', tag: '48m_700_realistic' },
    ];
    const filterSet = values.cells
      ? new Set(values.cells.split(',').map((s) => s.trim()).filter(Boolean))
      : null;
    const matrix = filterSet ? allMatrix.filter((c) => filterSet.has(c.tag)) : allMatrix;

    const summaryPath = path.join(outDir, `full48m_matrix_${filterSet ? Array.from(filterSet).join('_') : 'all'}.json`);
    const allSummaries: Record<string, unknown> = {
      generatedAtUtc: new Date().toISOString(),
      scheduleHash: data.pitSchedule.scheduleHash,
      universeCount: data.symbols.length,
      activeSignalHoursCount: activeSignalHours.size,
      cells: {},
    };

    for (const cell of matrix) {
      const t0 = Date.now();
      const res = await runFullStackReplay({
        symbols: data.symbols,
        pitUniverseResolver: (tsMs: number) => resolvePitUniverseForTs(data.pitSchedule, tsMs),
        pitRankResolver: (tsMs: number) => resolvePitRankMapForTs(data.pitSchedule, tsMs),
        bars1hBySymbol: data.bars1hBySymbol,
        bars4hBySymbol: data.bars4hBySymbol,
        fundingBySymbol: data.fundingBySymbol,
        deliveryTimeBySymbol: data.deliveryTimeBySymbol,
        instruments: data.instruments,
        startMs,
        endMs,
        initialEquityUsd: cell.eq,
        slippagePreset: cell.preset,
        passBarsDirectlyToScan: true,
        exitOnlyWick: true,
        activeSignalHours,
        configOverrides: cfg,
      });
      const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(2));
      const summary = summarizeCell(cell.tag, res, startMs, endMs, cell.eq, cell.preset, 7, 10_000);
      (allSummaries.cells as Record<string, unknown>)[cell.tag] = { ...summary, elapsedSec };
      const g = summary.gates as { passedCount: number; evaluatedCount: number };
      console.log(
        `[FULL48M ${cell.tag}] elapsed=${elapsedSec}s eq=$${res.finalEquityUsd.toFixed(2)} portR=${summary.netPortfolioR}R avgPortR=${summary.avgNetPortfolioR}R SR=${summary.sharpeAnn} HAC=${summary.hacT} DD=${res.maxDrawdownPct.toFixed(2)}% G5=${summary.g5ProbDd25Pct}% gates=${g.passedCount}/${g.evaluatedCount} trades=${res.totalTrades} (E1=${summary.e1Trades}:${summary.e1NetTrueR}R/PF${summary.e1Pf}, S4B=${summary.s4bTrades}:${summary.s4bNetTrueR}R/PF${summary.s4bPf}) delist=${res.delistingEvents.length} viol=${res.violations.length} drift=$${res.walletDbDriftUsd.toFixed(6)}`
      );

      if (cell.exportKey) {
        exportCanonicalDailyCsv(
          path.join(outDir, `v80_lean_daily_returns_48m_${cell.exportKey}.csv`),
          res,
          regimeMap,
          startMs,
          endMs,
          '48M'
        );
        if (cell.exportKey === 'c1') {
          exportCanonicalTradesCsv(
            path.join(outDir, 'v80_lean_trades_48m_c1.csv'),
            res,
            regimeMap,
            '48M'
          );
        }
      }
      fs.writeFileSync(summaryPath, JSON.stringify(allSummaries, null, 2));
    }
    return;
  }

  throw new Error(`Unknown --mode: ${mode}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
