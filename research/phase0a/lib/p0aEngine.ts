/**
 * Phase 0a Read-Only PIT Loader, Metrics, Phase-3 Export Contract Builder, and Gate Evaluators.
 *
 * Strictly isolated under `research/phase0a/` (`GATE_PROD_UNTOUCHED = ACTIVE`).
 * Never opens SQLite in read-write mode; enforces `DatabaseSync(dbPath, { readOnly: true })`.
 */

import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { BybitInstrumentSpec, OhlcvBar, PositionRecord } from '../../../src/shared/types.ts';
import { normalizeBybitSymbol } from '../../../src/shared/universe.ts';
import type { CostPresetId, TradeFourWayR } from '../../../src/server/research/costModel.ts';
import type {
  PitMonthlySchedule,
  PitMonthlyScheduleEntry,
} from '../../../src/server/research/pitUniverse.ts';
import {
  DAY_MS,
  ONE_HOUR_MS,
  assertPitFreshAndCandlesCurrent,
  assertTrueFourWayUsdConservation,
  classifyContractExitReason,
  formatUtcMonthKey,
} from './p5Guards.ts';

export const P0A_G5_SEED = 42; // Identical to `scripts/audit-fallc-k2-native.ts:67`
export const P0A_G5_ITERATIONS = 10_000;
export const P0A_G5_HORIZON_DAYS = 365;
export const P0A_G5_THRESHOLD_DD_PCT = 25.0;
export const P0A_G5_MAX_PROB_PCT = 15.0;

export const ERA1_END_MS = Date.UTC(2024, 10, 30, 23, 59, 59, 999);
export const ERA2_START_MS = Date.UTC(2024, 11, 1, 0, 0, 0, 0);
export const DROUGHT_2023_2024_START_MS = Date.UTC(2023, 0, 1, 0, 0, 0, 0);
export const DROUGHT_2023_2024_END_MS = Date.UTC(2024, 10, 30, 23, 59, 59, 999);
export const DROUGHT_2023_2025H1_START_MS = Date.UTC(2023, 0, 1, 0, 0, 0, 0);
export const DROUGHT_2023_2025H1_END_MS = Date.UTC(2025, 5, 30, 23, 59, 59, 999);

export type P0APresetKey = 'C1_VIP0_BASE' | 'C2_POST_CASCADE';

/**
 * Exact K=2 reference benchmark numbers (`docs/research/trial_register.json:159-227`)
 * for mandatory `LEGACY_CONTROL` regression parity verification.
 */
export const K2_LEGACY_CONTROL_REF: Record<
  P0APresetKey,
  { nTrades: number; netR: number; finalEqUsd: number; maxDdIntrabarPct: number }
> = {
  C1_VIP0_BASE: {
    nTrades: 1152,
    netR: 125.8225,
    finalEqUsd: 1387.4825,
    maxDdIntrabarPct: 18.3615,
  },
  C2_POST_CASCADE: {
    nTrades: 1151,
    netR: 66.487,
    finalEqUsd: 936.4147,
    maxDdIntrabarPct: 21.1996,
  },
};

const NON_CRYPTO_TAXONOMY_RE =
  /^(?:USDC|USDE|FDUSD|TUSD|PYUSD|DAI|USD1|EUR|EURC|GBP|JPY|CHF|AUD|CAD|CNH|HKD|KRW|SGD|PAXG|XAUT|XAU|XAG|XPT|XPD|CL|BRENT|NG|WTI|USO|UKOIL|USOIL|COPPER|SOXL|SOXS|QQQ|SPY|IWM|TLT|KORU|SNXX|NVDA|AAPL|TSLA|MSFT|AMZN|GOOG|GOOGL|META|MSTR|COIN|AMD|INTC|NFLX|PLTR|SNDK|MU|SKHYNIX|SAMSUNG|TSM|AVGO|ASML|QCOM|SMCI|MRVL|BABA|ORCL|HOOD|CRCL|BRKB|NAS100|US30|US500|UK100|GER40|JP225|HK50)USDT$/i;

export function isCryptoEligibleSymbol(symbol: string): boolean {
  const norm = normalizeBybitSymbol(symbol);
  if (norm === 'SPXUSDT') return true;
  return !NON_CRYPTO_TAXONOMY_RE.test(norm);
}

export function formatUtcDayKey(tsMs: number): string {
  const d = new Date(tsMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
    d.getUTCDate()
  ).padStart(2, '0')}`;
}

export function round4(x: number): number {
  return Number.isFinite(x) ? Number(x.toFixed(4)) : 0;
}

export function round6(x: number): number {
  return Number.isFinite(x) ? Number(x.toFixed(6)) : 0;
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================================
// Strict Read-Only SQLite Loader (`DatabaseSync(..., { readOnly: true })`)
// ============================================================================

export interface LoadedPitMarketData {
  symbols: string[];
  bars1hBySymbol: Map<string, OhlcvBar[]>;
  fundingBySymbol: Map<string, Map<number, number>>;
  deliveryTimeBySymbol: Map<string, number>;
  instruments: Map<string, BybitInstrumentSpec>;
  pitSchedule: PitMonthlySchedule;
  startMs: number;
  endMs: number;
}

interface RawInstrumentRow {
  symbol: string;
  contract_type: string;
  quote_coin: string;
  status: string;
  delivery_time_ms: number | null;
  funding_interval_min: number;
  min_qty: number;
  qty_step: number;
  tick_size: number;
  min_notional_usd: number;
  max_leverage: number;
  is_pre_listing: number;
  first_closed_1d_ms: number | null;
  first_closed_1h_ms: number | null;
}

/**
 * Opens `dbPath` strictly read-only (`{ readOnly: true }`) unless `:memory:` is passed
 * (for unit tests with pre-populated in-memory DB instances).
 */
export function openReadOnlyPitSqlite(dbPath: string): DatabaseSync {
  return new DatabaseSync(dbPath, { readOnly: true });
}

export function buildMonthlyPitScheduleFromReadOnlyDb(
  db: DatabaseSync,
  opts: {
    startMs: number;
    endMs: number;
    minMaturityDays?: number;
    medianTurnoverDays?: number;
    enterTopN?: number;
    exitKeepTopN?: number;
  }
): PitMonthlySchedule {
  const minMaturityDays = opts.minMaturityDays ?? 180;
  const medianTurnoverDays = opts.medianTurnoverDays ?? 180;
  const enterTopN = opts.enterTopN ?? 40;
  const exitKeepTopN = opts.exitKeepTopN ?? 50;

  const instruments = db
    .prepare(
      `SELECT symbol, contract_type, quote_coin, status, delivery_time_ms,
              funding_interval_min, min_qty, qty_step, tick_size, min_notional_usd,
              max_leverage, is_pre_listing, first_closed_1d_ms, first_closed_1h_ms
       FROM pit_instruments
       ORDER BY symbol ASC`
    )
    .all() as unknown as RawInstrumentRow[];

  const min1dStmt = db.prepare(
    `SELECT MIN(open_time) AS min_ts FROM pit_klines WHERE symbol = ? AND interval = '1D' AND open_time + ? <= ?`
  );
  const min1hStmt = db.prepare(
    `SELECT MIN(open_time) AS min_ts FROM pit_klines WHERE symbol = ? AND interval = '1h' AND open_time + ? <= ?`
  );
  const turnover1dStmt = db.prepare(
    `SELECT turnover FROM pit_klines
     WHERE symbol = ? AND interval = '1D' AND open_time >= ? AND open_time + ? <= ?
     ORDER BY open_time ASC`
  );
  const turnover1hStmt = db.prepare(
    `SELECT turnover FROM pit_klines
     WHERE symbol = ? AND interval = '1h' AND open_time >= ? AND open_time + ? <= ?
     ORDER BY open_time ASC`
  );

  const startDate = new Date(opts.startMs);
  let curY = startDate.getUTCFullYear();
  let curM = startDate.getUTCMonth();

  const endDate = new Date(opts.endMs);
  const endMonthMs = Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), 1, 0, 0, 0);

  const months: PitMonthlyScheduleEntry[] = [];
  const byMonthKey = new Map<string, string[]>();
  const rankByMonthKey = new Map<string, Map<string, number>>();
  const allSymbolsSet = new Set<string>();
  let prevUniverse: string[] = [];

  while (true) {
    const asOfMs = Date.UTC(curY, curM, 1, 0, 0, 0);
    if (asOfMs > endMonthMs) break;

    const prevSet = new Set(prevUniverse.map(normalizeBybitSymbol));
    const turnoverStartMs = asOfMs - medianTurnoverDays * DAY_MS;
    const candidates: Array<{ symbol: string; medianDailyTurnoverUsd: number }> = [];

    for (const inst of instruments) {
      const sym = normalizeBybitSymbol(inst.symbol);
      if (inst.contract_type !== 'LinearPerpetual' || inst.quote_coin !== 'USDT') continue;
      if (!isCryptoEligibleSymbol(sym)) continue;
      if (inst.delivery_time_ms !== null && inst.delivery_time_ms <= asOfMs) continue;

      let firstCandleMs: number | null = null;
      if (inst.first_closed_1d_ms !== null && inst.first_closed_1d_ms + DAY_MS <= asOfMs) {
        firstCandleMs = inst.first_closed_1d_ms;
      } else if (
        inst.first_closed_1h_ms !== null &&
        inst.first_closed_1h_ms + ONE_HOUR_MS <= asOfMs
      ) {
        firstCandleMs = inst.first_closed_1h_ms;
      } else {
        const r1d = min1dStmt.get(sym, DAY_MS, asOfMs) as { min_ts: number | null } | undefined;
        if (r1d && r1d.min_ts !== null) {
          firstCandleMs = r1d.min_ts;
        } else {
          const r1h = min1hStmt.get(sym, ONE_HOUR_MS, asOfMs) as
            | { min_ts: number | null }
            | undefined;
          if (r1h && r1h.min_ts !== null) firstCandleMs = r1h.min_ts;
        }
      }

      if (firstCandleMs === null) continue;
      const ageDays = (asOfMs - firstCandleMs) / DAY_MS;
      if (ageDays < minMaturityDays) continue;

      const d1Rows = turnover1dStmt.all(sym, turnoverStartMs, DAY_MS, asOfMs) as Array<{
        turnover: number;
      }>;
      let turnovers: number[];
      if (d1Rows.length > 0) {
        turnovers = d1Rows.map((r) => r.turnover);
      } else {
        const h1Rows = turnover1hStmt.all(sym, turnoverStartMs, ONE_HOUR_MS, asOfMs) as Array<{
          turnover: number;
        }>;
        turnovers = h1Rows.map((r) => r.turnover * 24);
      }

      if (turnovers.length === 0) continue;
      candidates.push({ symbol: sym, medianDailyTurnoverUsd: median(turnovers) });
    }

    candidates.sort(
      (a, b) =>
        b.medianDailyTurnoverUsd - a.medianDailyTurnoverUsd || a.symbol.localeCompare(b.symbol)
    );

    const ranked = candidates.map((c, idx) => ({ ...c, rank: idx + 1 }));
    const retained = ranked
      .filter((c) => prevSet.has(c.symbol) && c.rank <= exitKeepTopN)
      .map((c) => c.symbol);
    const selected = new Set<string>(retained.slice(0, enterTopN));
    for (const c of ranked) {
      if (selected.size >= enterTopN) break;
      selected.add(c.symbol);
    }

    const monthKey = formatUtcMonthKey(asOfMs);
    const monthSymbols = Array.from(selected).sort((a, b) => a.localeCompare(b));
    months.push({ monthKey, asOfMs, symbols: monthSymbols });
    byMonthKey.set(monthKey, monthSymbols);

    const rankMap = new Map<string, number>();
    for (const r of ranked) rankMap.set(r.symbol, r.rank);
    rankByMonthKey.set(monthKey, rankMap);

    for (const s of monthSymbols) allSymbolsSet.add(s);
    prevUniverse = monthSymbols;

    curM += 1;
    if (curM >= 12) {
      curM = 0;
      curY += 1;
    }
  }

  return {
    months,
    byMonthKey,
    rankByMonthKey,
    allSymbols: Array.from(allSymbolsSet).sort((a, b) => a.localeCompare(b)),
    scheduleHash: sha256Hex(JSON.stringify(months)),
  };
}

export function loadPitMarketDataFromReadOnlyDb(
  db: DatabaseSync,
  startMs: number,
  endMs: number
): LoadedPitMarketData {
  const pitSchedule = buildMonthlyPitScheduleFromReadOnlyDb(db, {
    startMs,
    endMs,
    minMaturityDays: 180,
    medianTurnoverDays: 180,
    enterTopN: 40,
    exitKeepTopN: 50,
  });

  const rawInstruments = db
    .prepare(
      `SELECT symbol, contract_type, quote_coin, status, delivery_time_ms,
              funding_interval_min, min_qty, qty_step, tick_size, min_notional_usd,
              max_leverage, is_pre_listing, first_closed_1d_ms, first_closed_1h_ms
       FROM pit_instruments`
    )
    .all() as unknown as RawInstrumentRow[];
  const metaBySym = new Map(rawInstruments.map((i) => [normalizeBybitSymbol(i.symbol), i]));

  const warmupStart = startMs - 90 * DAY_MS;
  const klineStmt = db.prepare(
    `SELECT open_time, open, high, low, close, volume, turnover
     FROM pit_klines
     WHERE symbol = ? AND interval = '1h' AND open_time >= ? AND open_time <= ?
     ORDER BY open_time ASC`
  );
  const fundingStmt = db.prepare(
    `SELECT ts_ms, funding_rate
     FROM pit_funding
     WHERE symbol = ? AND ts_ms >= ? AND ts_ms <= ?
     ORDER BY ts_ms ASC`
  );

  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const fundingBySymbol = new Map<string, Map<number, number>>();
  const deliveryTimeBySymbol = new Map<string, number>();
  const instruments = new Map<string, BybitInstrumentSpec>();
  const symbols: string[] = [];

  for (const sym of pitSchedule.allSymbols) {
    const meta = metaBySym.get(sym);
    if (!meta) continue;
    const rawBars = klineStmt.all(sym, warmupStart, endMs) as Array<Record<string, unknown>>;
    if (rawBars.length === 0) continue;

    // Map raw node:sqlite null-prototype rows into monomorphic plain JS objects (prevents V8 LoadIC_Miss)
    const bars: OhlcvBar[] = rawBars.map(
      (r) =>
        ({
          open_time: Number(r.open_time),
          open: Number(r.open),
          high: Number(r.high),
          low: Number(r.low),
          close: Number(r.close),
          volume: Number(r.volume),
          turnover: Number(r.turnover ?? 0),
        }) as OhlcvBar
    );

    symbols.push(sym);
    bars1hBySymbol.set(sym, bars);

    const fundRows = fundingStmt.all(sym, warmupStart, endMs) as Array<Record<string, unknown>>;
    const fundMap = new Map<number, number>();
    for (const f of fundRows) fundMap.set(Number(f.ts_ms), Number(f.funding_rate));
    fundingBySymbol.set(sym, fundMap);

    if (meta.delivery_time_ms !== null) {
      deliveryTimeBySymbol.set(sym, meta.delivery_time_ms);
    }
    instruments.set(sym, {
      symbol: normalizeBybitSymbol(meta.symbol),
      minQty: meta.min_qty,
      qtyStep: meta.qty_step,
      tickSize: meta.tick_size,
      minNotionalUsd: meta.min_notional_usd,
      maxLeverage: meta.max_leverage,
      fundingIntervalMin: meta.funding_interval_min,
      contractStatus: meta.status,
      isPreListing: Boolean(meta.is_pre_listing),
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
}

/**
 * P5.4 fail-closed PIT universe resolver: verifies exact UTC month freshness
 * and optionally filters/asserts fresh closed 1h bars for `passBarsDirectlyToScan: true`.
 */
export function createGuardedPitUniverseResolver(params: {
  schedule: PitMonthlySchedule;
  bars1hBySymbol: ReadonlyMap<string, readonly OhlcvBar[]>;
  enforceCandleFreshness: boolean;
  onStaleSymbolExcluded?: (symbol: string, asOfMs: number) => void;
}): (asOfMs: number) => string[] {
  const monthEntryByKey = new Map<string, PitMonthlyScheduleEntry>();
  for (const m of params.schedule.months) {
    monthEntryByKey.set(m.monthKey, m);
  }

  return (asOfMs: number): string[] => {
    const monthKey = formatUtcMonthKey(asOfMs);
    const entry = monthEntryByKey.get(monthKey);
    if (!entry) {
      throw new Error(
        `P5_4_STALE_PIT_SNAPSHOT: no exact PIT schedule entry for month=${monthKey} at ${new Date(asOfMs).toISOString()}`
      );
    }

    assertPitFreshAndCandlesCurrent({
      asOfMs,
      pitSnapshotAsOfMs: entry.asOfMs,
      passBarsDirectlyToScan: false,
      requireExactUtcMonth: true,
    });

    if (!params.enforceCandleFreshness) {
      return entry.symbols;
    }

    const expectedLatestClosedOpenMs =
      Math.floor(asOfMs / ONE_HOUR_MS) * ONE_HOUR_MS - ONE_HOUR_MS;
    const freshSymbols: string[] = [];

    for (const sym of entry.symbols) {
      const bars = params.bars1hBySymbol.get(sym);
      if (!bars || bars.length === 0) {
        params.onStaleSymbolExcluded?.(sym, asOfMs);
        continue;
      }
      // Binary search latest bar with open_time <= expectedLatestClosedOpenMs
      let lo = 0;
      let hi = bars.length - 1;
      let idx = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (bars[mid].open_time <= expectedLatestClosedOpenMs) {
          idx = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (idx < 0 || bars[idx].open_time < expectedLatestClosedOpenMs) {
        params.onStaleSymbolExcluded?.(sym, asOfMs);
        continue;
      }
      // Assert P5.4 invariant on every symbol passed to scan
      assertPitFreshAndCandlesCurrent({
        asOfMs,
        pitSnapshotAsOfMs: entry.asOfMs,
        passBarsDirectlyToScan: true,
        latestClosed1hBarOpenMs: bars[idx].open_time,
        symbol: sym,
      });
      freshSymbols.push(sym);
    }

    return freshSymbols;
  };
}

// ============================================================================
// Trade Decomposition, P5.1 Conservation & P5.3 Delisting Classification
// ============================================================================

export interface P0ATradeRecord {
  positionId: string;
  symbol: string;
  sleeve: 'E1_PURE' | 'S4B_SHORT' | 'S4B_LONG';
  direction: 'LONG' | 'SHORT';
  entryTsMs: number;
  exitTsMs: number;
  era: 'Era 1' | 'Era 2';
  entryPrice: number;
  exitPrice: number;
  qty: number;
  riskUsd: number;
  targetRiskUsd: number;
  grossUsd: number;
  feeSlipCostUsd: number;
  fundingUsd: number;
  cashflowRealisedPnlUsd: number;
  watchdogRealisedPnlUsd: number;
  cashflowConservationDriftUsd: number;
  watchdogDriftUsd: number;
  grossR: number;
  feeSlipR: number;
  fundingR: number;
  netPortfolioR: number;
  netTradeR: number;
  rawCloseReason: string;
  classifiedExitReason: string;
}

export function buildVerifiedP0ATrades(params: {
  closedPositions: readonly PositionRecord[];
  fourWayTrades: readonly TradeFourWayR[];
  unslippedExitPriceByPosId?: Readonly<Record<string, number>>;
  delistedPositionSymbolsTs?: ReadonlySet<string>;
  deliveryTimeBySymbol: ReadonlyMap<string, number>;
  bars1hBySymbol: ReadonlyMap<string, readonly OhlcvBar[]>;
  endMs: number;
  initialEquityUsd: number;
  e1RiskFraction: number;
  s4bRiskFraction: number;
}): {
  trades: P0ATradeRecord[];
  maxCashflowDriftUsd: number;
  maxWatchdogDriftUsd: number;
  watchdogDriftOver1e3Count: number;
  delistedExitCount: number;
} {
  const byId = new Map<string, TradeFourWayR>();
  for (const t of params.fourWayTrades) byId.set(t.positionId, t);

  const sortedPos = [...params.closedPositions].sort(
    (a, b) => (a.closedAtMs ?? a.openedAtMs) - (b.closedAtMs ?? b.openedAtMs) || a.id.localeCompare(b.id)
  );

  const trades: P0ATradeRecord[] = [];
  let runningEquityUsd = params.initialEquityUsd;
  let maxCashflowDriftUsd = 0;
  let maxWatchdogDriftUsd = 0;
  let watchdogDriftOver1e3Count = 0;
  let delistedExitCount = 0;

  for (const pos of sortedPos) {
    const exitPrice = pos.exitPrice ?? pos.entryPrice;
    const closedAtMs = pos.closedAtMs ?? pos.openedAtMs;
    const unslipped = params.unslippedExitPriceByPosId?.[pos.id];
    const grossExitRef =
      typeof unslipped === 'number' && Number.isFinite(unslipped) && unslipped > 0
        ? unslipped
        : exitPrice;

    const grossUsd =
      pos.side === 'LONG'
        ? (grossExitRef - pos.entryPrice) * pos.qty
        : (pos.entryPrice - grossExitRef) * pos.qty;
    const exitSlipCostUsd =
      pos.side === 'LONG'
        ? (grossExitRef - exitPrice) * pos.qty
        : (exitPrice - grossExitRef) * pos.qty;
    const feeSlipCostUsd = Math.abs(pos.feesUsd) + exitSlipCostUsd;
    const fundingUsd = pos.fundingUsd;
    const cashflowRealisedPnlUsd =
      (pos.side === 'LONG'
        ? (exitPrice - pos.entryPrice) * pos.qty
        : (pos.entryPrice - exitPrice) * pos.qty) -
      Math.abs(pos.feesUsd) +
      fundingUsd;

    // P5.1: Hard fail-closed USD conservation check (<= 1e-6) against independent cashflow PnL
    const p51 = assertTrueFourWayUsdConservation(
      {
        grossUsd,
        feeSlipUsd: feeSlipCostUsd,
        fundingUsd,
        realisedPnlUsd: cashflowRealisedPnlUsd,
        cashflow: {
          side: pos.side,
          qty: pos.qty,
          entryPrice: pos.entryPrice,
          exitPrice,
          unslippedExitPrice: grossExitRef,
          feesUsd: pos.feesUsd,
        },
      },
      1e-6,
      `P0A:${pos.id}:${pos.symbol}`
    );
    if (p51.driftUsd > maxCashflowDriftUsd) maxCashflowDriftUsd = p51.driftUsd;

    const watchdogRealisedPnlUsd = pos.realisedPnlUsd ?? cashflowRealisedPnlUsd;
    const watchdogDriftUsd = Math.abs(cashflowRealisedPnlUsd - watchdogRealisedPnlUsd);
    if (watchdogDriftUsd > maxWatchdogDriftUsd) maxWatchdogDriftUsd = watchdogDriftUsd;
    if (watchdogDriftUsd > 1e-3) watchdogDriftOver1e3Count += 1;

    // P5.3: Deterministic delisting classification (never masked as BYBIT_HARDWARE_EXIT)
    const sym = normalizeBybitSymbol(pos.symbol);
    const deliveryTimeMs = params.deliveryTimeBySymbol.get(sym) ?? null;
    const bars = params.bars1hBySymbol.get(sym);
    const lastBarOpenMs = bars && bars.length > 0 ? bars[bars.length - 1].open_time : null;
    const isAtHardDataEnd =
      lastBarOpenMs !== null &&
      lastBarOpenMs < params.endMs - ONE_HOUR_MS &&
      closedAtMs >= lastBarOpenMs;
    const isDelistEvent = params.delistedPositionSymbolsTs?.has(sym) ?? false;

    const classifiedExitReason = classifyContractExitReason({
      execType: isDelistEvent ? 'Settle' : undefined,
      deliveryTimeMs,
      exitTsMs: closedAtMs,
      isAtHardContractDataEnd: isAtHardDataEnd,
      forcedCloseReason:
        pos.closeReason && pos.closeReason !== 'BYBIT_HARDWARE_EXIT' ? pos.closeReason : null,
    });
    if (classifiedExitReason === 'CONTRACT_DELISTED') {
      delistedExitCount += 1;
    }

    const sleeveLabel: P0ATradeRecord['sleeve'] =
      pos.sleeve === 'S4B_XSEC'
        ? pos.side === 'SHORT'
          ? 'S4B_SHORT'
          : 'S4B_LONG'
        : 'E1_PURE';

    const sleeveRiskFrac = pos.sleeve === 'S4B_XSEC' ? params.s4bRiskFraction : params.e1RiskFraction;
    const targetRiskUsd = Math.max(1e-6, runningEquityUsd * sleeveRiskFrac);

    const fourWay = byId.get(pos.id);
    const riskDenom = fourWay ? fourWay.riskUsd : pos.riskUsd;

    const grossR = grossUsd / riskDenom;
    const feeSlipR = -feeSlipCostUsd / riskDenom;
    const fundingR = fundingUsd / riskDenom;
    const netTradeR = cashflowRealisedPnlUsd / riskDenom;
    const netPortfolioR = cashflowRealisedPnlUsd / targetRiskUsd;

    trades.push({
      positionId: pos.id,
      symbol: sym,
      sleeve: sleeveLabel,
      direction: pos.side,
      entryTsMs: pos.openedAtMs,
      exitTsMs: closedAtMs,
      era: closedAtMs <= ERA1_END_MS ? 'Era 1' : 'Era 2',
      entryPrice: round6(pos.entryPrice),
      exitPrice: round6(exitPrice),
      qty: pos.qty,
      riskUsd: round4(riskDenom),
      targetRiskUsd: round4(targetRiskUsd),
      grossUsd: round6(grossUsd),
      feeSlipCostUsd: round6(feeSlipCostUsd),
      fundingUsd: round6(fundingUsd),
      cashflowRealisedPnlUsd: round6(cashflowRealisedPnlUsd),
      watchdogRealisedPnlUsd: round6(watchdogRealisedPnlUsd),
      cashflowConservationDriftUsd: p51.driftUsd,
      watchdogDriftUsd: round6(watchdogDriftUsd),
      grossR: round6(grossR),
      feeSlipR: round6(feeSlipR),
      fundingR: round6(fundingR),
      netPortfolioR: round6(netPortfolioR),
      netTradeR: round6(netTradeR),
      rawCloseReason: pos.closeReason ?? 'UNKNOWN',
      classifiedExitReason,
    });

    runningEquityUsd = Math.max(1, runningEquityUsd + cashflowRealisedPnlUsd);
  }

  return {
    trades,
    maxCashflowDriftUsd,
    maxWatchdogDriftUsd,
    watchdogDriftOver1e3Count,
    delistedExitCount,
  };
}

// ============================================================================
// Phase-3 Consumer-Compatible Daily Export (`--p0a-daily-c1 / --p0a-daily-c2`)
// ============================================================================

export interface P0ADailyExportRow {
  /** Exact UTC date key `YYYY-MM-DD` required by `research/phase3/lib/metrics.ts:199`. */
  dayKey: string;
  /** Exact decimal daily return required by `research/phase3/lib/metrics.ts:199`. */
  dailyReturn: number;
  /** Exact active symbols held on this UTC day required for `netted_conflict_count` (`metrics.ts:218-224`). */
  activeSymbols: string[];
  dayStartMs: number;
  equityUsd: number;
  netUsd: number;
  netTradeR: number;
  netPortfolioR: number;
  tradeCount: number;
  drawdownPct: number;
}

export interface P0ADailyExportFile {
  meta: {
    variant: string;
    presetKey: P0APresetKey;
    initialEquityUsd: number;
    e1RiskPct: number;
    s4bRiskPct: number;
    startMs: number;
    endMs: number;
    finalEquityUsd: number;
    dailyCloseMaxDdPct: number;
    intrabarMaxDdPct: number;
    totalDays: number;
  };
  days: P0ADailyExportRow[];
}

export function buildP0ADailyExport(params: {
  variant: string;
  presetKey: P0APresetKey;
  initialEquityUsd: number;
  finalEquityUsd: number;
  intrabarMaxDdPct: number;
  e1RiskPct: number;
  s4bRiskPct: number;
  startMs: number;
  endMs: number;
  trades: readonly P0ATradeRecord[];
}): P0ADailyExportFile {
  const byDayUsd = new Map<number, number>();
  const byDayTradeR = new Map<number, number>();
  const byDayPortR = new Map<number, number>();
  const byDayCount = new Map<number, number>();
  const activeSymsByDay = new Map<number, Set<string>>();

  for (const t of params.trades) {
    const exitDay = Math.floor(t.exitTsMs / DAY_MS) * DAY_MS;
    byDayUsd.set(exitDay, (byDayUsd.get(exitDay) ?? 0) + t.cashflowRealisedPnlUsd);
    byDayTradeR.set(exitDay, (byDayTradeR.get(exitDay) ?? 0) + t.netTradeR);
    byDayPortR.set(exitDay, (byDayPortR.get(exitDay) ?? 0) + t.netPortfolioR);
    byDayCount.set(exitDay, (byDayCount.get(exitDay) ?? 0) + 1);

    // Mark symbol active on every UTC day spanned by [entryTsMs, exitTsMs]
    const entryDay = Math.floor(t.entryTsMs / DAY_MS) * DAY_MS;
    for (let d = entryDay; d <= exitDay; d += DAY_MS) {
      let set = activeSymsByDay.get(d);
      if (!set) {
        set = new Set<string>();
        activeSymsByDay.set(d, set);
      }
      set.add(t.symbol);
    }
  }

  const firstDay = Math.floor(params.startMs / DAY_MS) * DAY_MS;
  const lastDay = Math.floor(params.endMs / DAY_MS) * DAY_MS;
  const days: P0ADailyExportRow[] = [];

  let eqPrev = params.initialEquityUsd;
  let peakEq = params.initialEquityUsd;
  let dailyCloseMaxDdPct = 0;

  for (let d = firstDay; d <= lastDay; d += DAY_MS) {
    const netUsd = byDayUsd.get(d) ?? 0;
    const eqCur = eqPrev + netUsd;
    const dailyReturn = eqPrev > 0 ? (eqCur - eqPrev) / eqPrev : 0;
    if (eqCur > peakEq) peakEq = eqCur;
    const drawdownPct = peakEq > 0 && eqCur < peakEq ? ((peakEq - eqCur) / peakEq) * 100 : 0;
    if (drawdownPct > dailyCloseMaxDdPct) dailyCloseMaxDdPct = drawdownPct;

    days.push({
      dayKey: formatUtcDayKey(d),
      dailyReturn: Number.isFinite(dailyReturn) ? Number(dailyReturn.toFixed(8)) : 0,
      activeSymbols: Array.from(activeSymsByDay.get(d) ?? []).sort((a, b) => a.localeCompare(b)),
      dayStartMs: d,
      equityUsd: round4(eqCur),
      netUsd: round4(netUsd),
      netTradeR: round6(byDayTradeR.get(d) ?? 0),
      netPortfolioR: round6(byDayPortR.get(d) ?? 0),
      tradeCount: byDayCount.get(d) ?? 0,
      drawdownPct: round4(drawdownPct),
    });

    eqPrev = eqCur;
  }

  return {
    meta: {
      variant: params.variant,
      presetKey: params.presetKey,
      initialEquityUsd: params.initialEquityUsd,
      e1RiskPct: params.e1RiskPct,
      s4bRiskPct: params.s4bRiskPct,
      startMs: params.startMs,
      endMs: params.endMs,
      finalEquityUsd: round4(params.finalEquityUsd),
      dailyCloseMaxDdPct: round4(dailyCloseMaxDdPct),
      intrabarMaxDdPct: round4(params.intrabarMaxDdPct),
      totalDays: days.length,
    },
    days,
  };
}

// ============================================================================
// Statistical Metrics, G5 Block-Bootstrap & Control Parity Gate
// ============================================================================

export function computeProfitFactor(rs: readonly number[]): number {
  let pos = 0;
  let neg = 0;
  for (const r of rs) {
    if (r > 0) pos += r;
    else if (r < 0) neg += Math.abs(r);
  }
  if (neg <= 1e-12) return pos > 0 ? 999 : 0;
  return pos / neg;
}

export function computeDailySharpe(dailyReturns: readonly number[], periodsPerYear = 365): number {
  const n = dailyReturns.length;
  if (n < 3) return 0;
  const mean = dailyReturns.reduce((s, x) => s + x, 0) / n;
  let m2 = 0;
  for (const x of dailyReturns) {
    const d = x - mean;
    m2 += d * d;
  }
  const std = Math.sqrt(Math.max(0, m2 / (n - 1)));
  return std > 1e-15 ? (mean / std) * Math.sqrt(periodsPerYear) : 0;
}

export function computeNeweyWestHacT(series: readonly number[], explicitLag?: number): number {
  const n = series.length;
  if (n <= 1) return 0;
  const mean = series.reduce((s, x) => s + x, 0) / n;
  const autoLag = Math.min(n - 1, Math.max(0, Math.floor(4 * Math.pow(n / 100, 2 / 9))));
  const lag =
    explicitLag !== undefined && Number.isFinite(explicitLag)
      ? Math.min(n - 1, Math.max(0, Math.trunc(explicitLag)))
      : autoLag;

  const resid = series.map((x) => x - mean);
  let gamma0 = 0;
  for (let t = 0; t < n; t++) gamma0 += resid[t] * resid[t];
  gamma0 /= n;

  let omega = gamma0;
  for (let l = 1; l <= lag; l++) {
    let cov = 0;
    for (let t = l; t < n; t++) cov += resid[t] * resid[t - l];
    cov /= n;
    omega += 2 * (1 - l / (lag + 1)) * cov;
  }

  const safeOmega = omega > 0 && Number.isFinite(omega) ? omega : Math.max(0, gamma0);
  const se = Math.sqrt(safeOmega / n);
  return se > 1e-15 ? mean / se : 0;
}

export function runCircularBlockBootstrapG5(params: {
  dailyReturns: readonly number[];
  blockSize: number;
  intrabarScaleFactor?: number;
  iterations?: number;
  horizonDays?: number;
  seed?: number;
}): { probDd25Pct: number; probScaledDd25Pct: number } {
  const n = params.dailyReturns.length;
  if (n === 0) return { probDd25Pct: 0, probScaledDd25Pct: 0 };

  const iterations = Math.max(1, Math.trunc(params.iterations ?? P0A_G5_ITERATIONS));
  const blockSize = Math.max(1, Math.min(n, Math.trunc(params.blockSize)));
  const horizonDays = Math.max(1, Math.trunc(params.horizonDays ?? P0A_G5_HORIZON_DAYS));
  const scale = Math.max(1.0, params.intrabarScaleFactor ?? 1.0);
  const rng = mulberry32(params.seed ?? P0A_G5_SEED);

  const blocksNeeded = Math.ceil(horizonDays / blockSize);
  let countDd25 = 0;
  let countScaledDd25 = 0;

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

    if (maxDd >= P0A_G5_THRESHOLD_DD_PCT) countDd25 += 1;
    if (maxDd * scale >= P0A_G5_THRESHOLD_DD_PCT) countScaledDd25 += 1;
  }

  return {
    probDd25Pct: round4((countDd25 / iterations) * 100),
    probScaledDd25Pct: round4((countScaledDd25 / iterations) * 100),
  };
}

export interface SlicePerfSummary {
  n_trades: number;
  gross_r: number;
  fee_slip_r: number;
  funding_r: number;
  net_portfolio_r: number;
  net_trade_r: number;
  pf: number;
}

function summarizeTradeSlice(trades: readonly P0ATradeRecord[]): SlicePerfSummary {
  return {
    n_trades: trades.length,
    gross_r: round4(trades.reduce((s, t) => s + t.grossR, 0)),
    fee_slip_r: round4(trades.reduce((s, t) => s + t.feeSlipR, 0)),
    funding_r: round4(trades.reduce((s, t) => s + t.fundingR, 0)),
    net_portfolio_r: round4(trades.reduce((s, t) => s + t.netPortfolioR, 0)),
    net_trade_r: round4(trades.reduce((s, t) => s + t.netTradeR, 0)),
    pf: round4(computeProfitFactor(trades.map((t) => t.netPortfolioR))),
  };
}

export interface P0AGateVerdicts {
  G1_SIGNIFICANCE: 'PASS' | 'FAIL';
  G2_REGIME_24M: 'PASS' | 'FAIL';
  G3_DUAL_SLEEVE: 'PASS' | 'FAIL';
  G4_MARGIN: 'PASS' | 'FAIL';
  G5_TAIL_RISK_1Y: 'PASS' | 'FAIL';
  passed_count: number;
}

export interface P0ARunMetrics {
  variant: string;
  preset: P0APresetKey;
  initial_equity_usd: number;
  e1_risk_pct: number;
  s4b_risk_pct: number;
  n_trades: number;
  final_eq_usd: number;
  gross_r: number;
  fee_slip_r: number;
  funding_r: number;
  net_portfolio_r: number;
  net_trade_r: number;
  avg_net_portfolio_r: number;
  pf: number;
  sharpe_daily: number;
  hac_t: number;
  max_dd_close_pct: number;
  max_dd_intrabar_pct: number;
  g5_mc_b5_pct: number;
  g5_mc_b30_pct: number;
  g5_mc_intrabar_pct: number;
  safe04_triggered: boolean;
  lot_reject_count: number;
  delisted_exit_count: number;
  p5_1_max_cashflow_drift_usd: number;
  p5_1_max_watchdog_drift_usd: number;
  p5_1_watchdog_drift_gt_1e3_count: number;
  p5_4_stale_symbol_exclusions: number;
  oracle_violations: number;
  sleeve_split: {
    E1_PURE: SlicePerfSummary;
    S4B_SHORT: SlicePerfSummary;
  };
  era_split: {
    era1_le_2024_11_30: SlicePerfSummary;
    era2_ge_2024_12_01: SlicePerfSummary;
  };
  drought_windows: {
    window_2023_01_01_to_2024_11_30: SlicePerfSummary;
    window_2023_01_01_to_2025_06_30: SlicePerfSummary;
  };
  gates: P0AGateVerdicts;
}

export function buildP0ARunMetrics(params: {
  variant: string;
  preset: P0APresetKey;
  initialEquityUsd: number;
  finalEquityUsd: number;
  e1RiskPct: number;
  s4bRiskPct: number;
  trades: readonly P0ATradeRecord[];
  dailyExport: P0ADailyExportFile;
  maxDdIntrabarPct: number;
  safe04Triggered: boolean;
  lotRejectCount: number;
  delistedExitCount: number;
  maxCashflowDriftUsd: number;
  maxWatchdogDriftUsd: number;
  watchdogDriftOver1e3Count: number;
  staleSymbolExclusions: number;
  oracleViolations: number;
  bootstrapIterations?: number;
}): P0ARunMetrics {
  const nTrades = params.trades.length;
  const grossR = params.trades.reduce((s, t) => s + t.grossR, 0);
  const feeSlipR = params.trades.reduce((s, t) => s + t.feeSlipR, 0);
  const fundingR = params.trades.reduce((s, t) => s + t.fundingR, 0);
  const netPortfolioR = params.trades.reduce((s, t) => s + t.netPortfolioR, 0);
  const netTradeR = params.trades.reduce((s, t) => s + t.netTradeR, 0);
  const avgNetPortfolioR = nTrades > 0 ? netPortfolioR / nTrades : 0;
  const pf = computeProfitFactor(params.trades.map((t) => t.netPortfolioR));

  const dailyReturns = params.dailyExport.days.map((d) => d.dailyReturn);
  const sharpeDaily = computeDailySharpe(dailyReturns);
  const hacT = computeNeweyWestHacT(dailyReturns);
  const maxDdClosePct = params.dailyExport.meta.dailyCloseMaxDdPct;
  const intrabarScaleFactor =
    maxDdClosePct > 0 ? Math.max(1.0, params.maxDdIntrabarPct / maxDdClosePct) : 1.0;

  const g5B5 = runCircularBlockBootstrapG5({
    dailyReturns,
    blockSize: 5,
    intrabarScaleFactor,
    iterations: params.bootstrapIterations ?? P0A_G5_ITERATIONS,
    horizonDays: P0A_G5_HORIZON_DAYS,
    seed: P0A_G5_SEED,
  });
  const g5B30 = runCircularBlockBootstrapG5({
    dailyReturns,
    blockSize: 30,
    intrabarScaleFactor,
    iterations: params.bootstrapIterations ?? P0A_G5_ITERATIONS,
    horizonDays: P0A_G5_HORIZON_DAYS,
    seed: P0A_G5_SEED,
  });

  const e1Trades = params.trades.filter((t) => t.sleeve === 'E1_PURE');
  const s4bTrades = params.trades.filter((t) => t.sleeve === 'S4B_SHORT');
  const era1Trades = params.trades.filter((t) => t.exitTsMs <= ERA1_END_MS);
  const era2Trades = params.trades.filter((t) => t.exitTsMs >= ERA2_START_MS);
  const drought1Trades = params.trades.filter(
    (t) => t.exitTsMs >= DROUGHT_2023_2024_START_MS && t.exitTsMs <= DROUGHT_2023_2024_END_MS
  );
  const drought2Trades = params.trades.filter(
    (t) => t.exitTsMs >= DROUGHT_2023_2025H1_START_MS && t.exitTsMs <= DROUGHT_2023_2025H1_END_MS
  );

  const e1Summary = summarizeTradeSlice(e1Trades);
  const s4bSummary = summarizeTradeSlice(s4bTrades);
  const era1Summary = summarizeTradeSlice(era1Trades);
  const era2Summary = summarizeTradeSlice(era2Trades);

  const g1: 'PASS' | 'FAIL' = hacT >= 2.0 ? 'PASS' : 'FAIL';
  const g2: 'PASS' | 'FAIL' =
    era1Summary.pf >= 1.15 && era2Summary.pf >= 1.15 ? 'PASS' : 'FAIL';
  const g3: 'PASS' | 'FAIL' =
    e1Summary.net_portfolio_r > 0 &&
    e1Summary.pf >= 1.1 &&
    s4bSummary.net_portfolio_r > 0 &&
    s4bSummary.pf >= 1.1
      ? 'PASS'
      : 'FAIL';
  const g4: 'PASS' | 'FAIL' = !params.safe04Triggered && pf >= 1.15 ? 'PASS' : 'FAIL';
  const g5: 'PASS' | 'FAIL' = g5B5.probDd25Pct <= P0A_G5_MAX_PROB_PCT ? 'PASS' : 'FAIL';
  const passedCount = [g1, g2, g3, g4, g5].filter((v) => v === 'PASS').length;

  return {
    variant: params.variant,
    preset: params.preset,
    initial_equity_usd: params.initialEquityUsd,
    e1_risk_pct: params.e1RiskPct,
    s4b_risk_pct: params.s4bRiskPct,
    n_trades: nTrades,
    final_eq_usd: round4(params.finalEquityUsd),
    gross_r: round4(grossR),
    fee_slip_r: round4(feeSlipR),
    funding_r: round4(fundingR),
    net_portfolio_r: round4(netPortfolioR),
    net_trade_r: round4(netTradeR),
    avg_net_portfolio_r: round4(avgNetPortfolioR),
    pf: round4(pf),
    sharpe_daily: round4(sharpeDaily),
    hac_t: round4(hacT),
    max_dd_close_pct: round4(maxDdClosePct),
    max_dd_intrabar_pct: round4(params.maxDdIntrabarPct),
    g5_mc_b5_pct: g5B5.probDd25Pct,
    g5_mc_b30_pct: g5B30.probDd25Pct,
    g5_mc_intrabar_pct: g5B5.probScaledDd25Pct,
    safe04_triggered: params.safe04Triggered,
    lot_reject_count: params.lotRejectCount,
    delisted_exit_count: params.delistedExitCount,
    p5_1_max_cashflow_drift_usd: params.maxCashflowDriftUsd,
    p5_1_max_watchdog_drift_usd: round6(params.maxWatchdogDriftUsd),
    p5_1_watchdog_drift_gt_1e3_count: params.watchdogDriftOver1e3Count,
    p5_4_stale_symbol_exclusions: params.staleSymbolExclusions,
    oracle_violations: params.oracleViolations,
    sleeve_split: {
      E1_PURE: e1Summary,
      S4B_SHORT: s4bSummary,
    },
    era_split: {
      era1_le_2024_11_30: era1Summary,
      era2_ge_2024_12_01: era2Summary,
    },
    drought_windows: {
      window_2023_01_01_to_2024_11_30: summarizeTradeSlice(drought1Trades),
      window_2023_01_01_to_2025_06_30: summarizeTradeSlice(drought2Trades),
    },
    gates: {
      G1_SIGNIFICANCE: g1,
      G2_REGIME_24M: g2,
      G3_DUAL_SLEEVE: g3,
      G4_MARGIN: g4,
      G5_TAIL_RISK_1Y: g5,
      passed_count: passedCount,
    },
  };
}

export interface ControlParityCheckResult {
  preset: P0APresetKey;
  passed: boolean;
  refTrades: number;
  actualTrades: number;
  deltaTrades: number;
  refNetR: number;
  actualNetR: number;
  deltaNetR: number;
  refFinalEqUsd: number;
  actualFinalEqUsd: number;
  deltaFinalEqUsd: number;
}

/**
 * Mandatory `LEGACY_CONTROL` regression gate against K=2 reference (`a24169d`).
 * Fails closed (`CONTROL_PARITY_FAIL`) if `|deltaTrades| > 1` or `|deltaNetR| > 0.5`.
 */
export function evaluateLegacyControlParity(
  preset: P0APresetKey,
  metrics: Pick<P0ARunMetrics, 'n_trades' | 'net_trade_r' | 'final_eq_usd'>
): ControlParityCheckResult {
  const ref = K2_LEGACY_CONTROL_REF[preset];
  const deltaTrades = metrics.n_trades - ref.nTrades;
  const deltaNetR = round4(metrics.net_trade_r - ref.netR);
  const deltaFinalEqUsd = round4(metrics.final_eq_usd - ref.finalEqUsd);
  const passed = Math.abs(deltaTrades) <= 1 && Math.abs(deltaNetR) <= 0.5;
  return {
    preset,
    passed,
    refTrades: ref.nTrades,
    actualTrades: metrics.n_trades,
    deltaTrades,
    refNetR: ref.netR,
    actualNetR: metrics.net_trade_r,
    deltaNetR,
    refFinalEqUsd: ref.finalEqUsd,
    actualFinalEqUsd: metrics.final_eq_usd,
    deltaFinalEqUsd,
  };
}

export function getCostPresetId(presetKey: P0APresetKey): CostPresetId {
  return presetKey;
}
