import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { aggregateUtcDayFrom1h, computeCausal24hFunding } from './aggregation.ts';
import {
  DAY_MS,
  DISCOVERY_END_MS,
  DISCOVERY_START_MS,
  ONE_HOUR_MS,
  S2B_MIN_ENTRY_MS,
  type Bar1h,
  type DryRunSchemaReport,
  type FundingEvent,
  type InstrumentSpec,
  type StrategyId,
} from './types.ts';

export const DEFAULT_PREREGISTRATION_PATH = path.join('docs', 'research', 'phase3_preregistration.md');

/**
 * Deterministic ex-ante Non-Crypto taxonomy exclusion matching `src/server/research/pitUniverse.ts`.
 * Explicitly retains `SPXUSDT` (crypto memecoin).
 */
const NON_CRYPTO_TAXONOMY_RE =
  /^(?:USDC|USDE|FDUSD|TUSD|PYUSD|DAI|USD1|EUR|EURC|GBP|JPY|CHF|AUD|CAD|CNH|HKD|KRW|SGD|PAXG|XAUT|XAU|XAG|XPT|XPD|CL|BRENT|NG|WTI|USO|UKOIL|USOIL|COPPER|SOXL|SOXS|QQQ|SPY|IWM|TLT|KORU|SNXX|NVDA|AAPL|TSLA|MSFT|AMZN|GOOG|GOOGL|META|MSTR|COIN|AMD|INTC|NFLX|PLTR|SNDK|MU|SKHYNIX|SAMSUNG|TSM|AVGO|ASML|QCOM|SMCI|MRVL|BABA|ORCL|HOOD|CRCL|BRKB|NAS100|US30|US500|UK100|GER40|JP225|HK50)USDT$/i;

export function isCryptoEligibleSymbol(symbol: string): boolean {
  const norm = symbol.trim().toUpperCase();
  if (norm === 'SPXUSDT') return true;
  return !NON_CRYPTO_TAXONOMY_RE.test(norm);
}

export function formatUtcMonthKey(tsMs: number): string {
  const d = new Date(tsMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function formatUtcDayKey(tsMs: number): string {
  const d = new Date(tsMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
    d.getUTCDate()
  ).padStart(2, '0')}`;
}

export function computeFileSha256(filePath: string): string {
  if (!fs.existsSync(filePath)) {
    throw new Error(`PREREGISTRATION_NOT_FOUND: File not found at ${filePath}.`);
  }
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

interface TrialRegisterDoc {
  updated_at?: string;
  k_eff_accounting?: {
    k_eff_phase3_budget_max?: unknown;
    k_eff_phase3_consumed?: unknown;
    [k: string]: unknown;
  };
  trials?: Array<{
    trial_id?: string;
    holdout_unlocked?: unknown;
    spec_sha256?: unknown;
    [k: string]: unknown;
  }>;
  [k: string]: unknown;
}

/**
 * Fail-closed Discovery Pre-Registration & K_eff Budget check (`P0-04`).
 * Verifies:
 * 1) `sha256(preregistrationPath) === entry.spec_sha256` for every target strategy, and
 * 2) `k_eff_phase3_consumed < k_eff_phase3_budget_max` (and enough remaining budget for `trialIds.length`).
 */
export function assertDiscoveryPreconditions(params: {
  trialRegisterPath: string;
  preregistrationPath?: string;
  trialIds: readonly StrategyId[];
  requireBudget?: boolean;
}): { specSha256: string; kEffConsumed: number; kEffBudgetMax: number } {
  const preregistrationPath = params.preregistrationPath ?? DEFAULT_PREREGISTRATION_PATH;
  if (!fs.existsSync(params.trialRegisterPath)) {
    throw new Error(
      `DISCOVERY_PRECONDITION_FAILED: trial_register.json not found at ${params.trialRegisterPath}.`
    );
  }
  if (params.trialIds.length === 0) {
    throw new Error('DISCOVERY_PRECONDITION_FAILED: trialIds must be non-empty.');
  }

  const actualSha256 = computeFileSha256(preregistrationPath);
  const raw = JSON.parse(fs.readFileSync(params.trialRegisterPath, 'utf8')) as TrialRegisterDoc;
  const acct = raw.k_eff_accounting;
  const kEffConsumed = Number(acct?.k_eff_phase3_consumed);
  const kEffBudgetMax = Number(acct?.k_eff_phase3_budget_max);

  if (
    !Number.isFinite(kEffConsumed) ||
    !Number.isFinite(kEffBudgetMax) ||
    kEffConsumed < 0 ||
    kEffBudgetMax <= 0
  ) {
    throw new Error(
      `DISCOVERY_PRECONDITION_FAILED: Invalid k_eff_accounting in ${params.trialRegisterPath}.`
    );
  }

  if (params.requireBudget !== false) {
    if (kEffConsumed >= kEffBudgetMax || kEffConsumed + params.trialIds.length > kEffBudgetMax) {
      throw new Error(
        `K_EFF_BUDGET_EXCEEDED: k_eff_phase3_consumed=${kEffConsumed}, requested=${params.trialIds.length}, ` +
          `k_eff_phase3_budget_max=${kEffBudgetMax}.`
      );
    }
  }

  const trials = raw.trials ?? [];
  for (const tid of params.trialIds) {
    const entry = trials.find((t) => t.trial_id === tid);
    if (!entry) {
      throw new Error(
        `DISCOVERY_PRECONDITION_FAILED: Trial ${tid} not registered in ${params.trialRegisterPath}.`
      );
    }
    if (typeof entry.spec_sha256 !== 'string' || entry.spec_sha256 !== actualSha256) {
      throw new Error(
        `SPEC_SHA256_MISMATCH: Trial ${tid} spec_sha256="${String(entry.spec_sha256)}" !== ` +
          `sha256(${preregistrationPath})="${actualSha256}".`
      );
    }
  }

  return { specSha256: actualSha256, kEffConsumed, kEffBudgetMax };
}

/**
 * Increments `k_eff_accounting.k_eff_phase3_consumed` atomically in `trial_register.json`
 * upon execution of `--execute-discovery` (`P0-04`).
 */
export function recordPhase3DiscoveryConsumption(params: {
  trialRegisterPath: string;
  trialIds: readonly StrategyId[];
  consumedDelta?: number;
  nowIso?: string;
}): number {
  const raw = JSON.parse(fs.readFileSync(params.trialRegisterPath, 'utf8')) as TrialRegisterDoc;
  if (!raw.k_eff_accounting) {
    throw new Error(
      `DISCOVERY_ACCOUNTING_FAILED: Missing k_eff_accounting in ${params.trialRegisterPath}.`
    );
  }
  const prev = Number(raw.k_eff_accounting.k_eff_phase3_consumed);
  const maxBudget = Number(raw.k_eff_accounting.k_eff_phase3_budget_max);
  const delta = params.consumedDelta ?? params.trialIds.length;
  if (!Number.isFinite(prev) || !Number.isFinite(maxBudget) || !Number.isFinite(delta) || delta <= 0) {
    throw new Error('DISCOVERY_ACCOUNTING_FAILED: Invalid k_eff values for consumption update.');
  }
  const next = prev + delta;
  if (next > maxBudget) {
    throw new Error(`K_EFF_BUDGET_EXCEEDED: Cannot record consumed=${next} > max=${maxBudget}.`);
  }
  raw.k_eff_accounting.k_eff_phase3_consumed = next;
  raw.updated_at = params.nowIso ?? new Date().toISOString();
  fs.writeFileSync(params.trialRegisterPath, `${JSON.stringify(raw, null, 2)}\n`);
  return next;
}

/**
 * Hard Holdout Lock enforcement.
 * Throws a fatal error if `endMs > DISCOVERY_END_MS` unless BOTH:
 * 1) `--unlock-holdout` was explicitly passed, AND
 * 2) `trial_register.json` verifies `holdout_unlocked === true` for all target trials.
 */
export function assertHoldoutLock(params: {
  endMs: number;
  unlockHoldout: boolean;
  trialRegisterPath: string;
  trialIds: readonly StrategyId[];
}): void {
  if (params.endMs <= DISCOVERY_END_MS) {
    return;
  }

  if (!params.unlockHoldout) {
    throw new Error(
      `HOLDOUT_LOCK_VIOLATION: Requested endMs=${new Date(params.endMs).toISOString()} exceeds ` +
        `DISCOVERY_END_MS=${new Date(DISCOVERY_END_MS).toISOString()} without --unlock-holdout.`
    );
  }

  if (!fs.existsSync(params.trialRegisterPath)) {
    throw new Error(
      `HOLDOUT_LOCK_VIOLATION: trial_register.json not found at ${params.trialRegisterPath}.`
    );
  }

  const raw = JSON.parse(fs.readFileSync(params.trialRegisterPath, 'utf8')) as TrialRegisterDoc;
  const trials = raw.trials ?? [];

  for (const tid of params.trialIds) {
    const entry = trials.find((t) => t.trial_id === tid);
    if (!entry || entry.holdout_unlocked !== true) {
      throw new Error(
        `HOLDOUT_LOCK_VIOLATION: Trial ${tid} does not have holdout_unlocked === true in ${params.trialRegisterPath}.`
      );
    }
  }
}

export function openReadOnlyPitDb(dbPath: string): DatabaseSync {
  return new DatabaseSync(dbPath, { readOnly: true });
}

const REQUIRED_SCHEMA: Record<string, string[]> = {
  pit_instruments: [
    'symbol',
    'contract_type',
    'quote_coin',
    'status',
    'delivery_time_ms',
    'funding_interval_min',
    'min_qty',
    'qty_step',
    'tick_size',
    'min_notional_usd',
    'max_leverage',
  ],
  pit_klines: ['symbol', 'interval', 'open_time', 'open', 'high', 'low', 'close', 'volume', 'turnover'],
  pit_funding: ['symbol', 'ts_ms', 'funding_rate'],
};

/**
 * Verifies exact SQLite table & column schema via `sqlite_master` and `PRAGMA table_info(...)`.
 * Fail-closed: throws immediately if any required table or column is missing.
 */
export function verifyPitDatabaseSchema(db: DatabaseSync): string[] {
  const existingTables = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name)
  );

  const verified: string[] = [];
  for (const [tableName, reqCols] of Object.entries(REQUIRED_SCHEMA)) {
    if (!existingTables.has(tableName)) {
      throw new Error(`SCHEMA_VALIDATION_FAILED: Missing required table "${tableName}".`);
    }
    const cols = new Set(
      (
        db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>
      ).map((c) => c.name)
    );
    for (const col of reqCols) {
      if (!cols.has(col)) {
        throw new Error(
          `SCHEMA_VALIDATION_FAILED: Table "${tableName}" missing required column "${col}".`
        );
      }
    }
    verified.push(tableName);
  }
  return verified;
}

function requirePositiveSpecNumber(symbol: string, fieldName: string, raw: unknown): number {
  const val = Number(raw);
  if (!Number.isFinite(val) || val <= 0) {
    throw new Error(
      `INVALID_INSTRUMENT_SPEC: ${symbol}.${fieldName} must be finite and > 0 (got ${String(raw)}).`
    );
  }
  return val;
}

export function loadInstruments(db: DatabaseSync): Map<string, InstrumentSpec> {
  const rows = db
    .prepare(
      `SELECT symbol, contract_type, quote_coin, status, delivery_time_ms,
              funding_interval_min, min_qty, qty_step, tick_size, min_notional_usd, max_leverage
       FROM pit_instruments
       ORDER BY symbol ASC`
    )
    .all() as Array<Record<string, unknown>>;

  const out = new Map<string, InstrumentSpec>();
  for (const r of rows) {
    const symbol = String(r.symbol).trim().toUpperCase();
    const rawDelivery =
      r.delivery_time_ms === null || r.delivery_time_ms === undefined
        ? null
        : Number(r.delivery_time_ms);
    const deliveryTimeMs =
      rawDelivery !== null && Number.isFinite(rawDelivery) && rawDelivery > 0
        ? rawDelivery
        : null;

    out.set(symbol, {
      symbol,
      contractType: String(r.contract_type),
      quoteCoin: String(r.quote_coin),
      status: String(r.status),
      deliveryTimeMs,
      fundingIntervalMin: Number(r.funding_interval_min),
      minQty: requirePositiveSpecNumber(symbol, 'min_qty', r.min_qty),
      qtyStep: requirePositiveSpecNumber(symbol, 'qty_step', r.qty_step),
      tickSize: requirePositiveSpecNumber(symbol, 'tick_size', r.tick_size),
      minNotionalUsd: requirePositiveSpecNumber(symbol, 'min_notional_usd', r.min_notional_usd),
      maxLeverage: Number(r.max_leverage),
    });
  }
  return out;
}

/**
 * Loads 1h klines with hard SQL `open_time <= maxAllowedTsMs` lock in the WHERE clause.
 */
export function loadKlinesBounded(
  db: DatabaseSync,
  symbol: string,
  interval: '1h' | '1D',
  startMs: number,
  endMs: number,
  maxAllowedTsMs: number
): Bar1h[] {
  const clampedEndMs = Math.min(endMs, maxAllowedTsMs);
  const rows = db
    .prepare(
      `SELECT open_time, open, high, low, close, volume, turnover
       FROM pit_klines
       WHERE symbol = ?
         AND interval = ?
         AND open_time >= ?
         AND open_time <= ?
       ORDER BY open_time ASC`
    )
    .all(symbol, interval, startMs, clampedEndMs) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    open_time: Number(r.open_time),
    open: Number(r.open),
    high: Number(r.high),
    low: Number(r.low),
    close: Number(r.close),
    volume: Number(r.volume),
    turnover: Number(r.turnover),
  }));
}

/**
 * Loads funding events with hard SQL `ts_ms <= maxAllowedTsMs` lock in the WHERE clause.
 */
export function loadFundingBounded(
  db: DatabaseSync,
  symbol: string,
  startMs: number,
  endMs: number,
  maxAllowedTsMs: number
): FundingEvent[] {
  const clampedEndMs = Math.min(endMs, maxAllowedTsMs);
  const rows = db
    .prepare(
      `SELECT ts_ms, funding_rate
       FROM pit_funding
       WHERE symbol = ?
         AND ts_ms >= ?
         AND ts_ms <= ?
       ORDER BY ts_ms ASC`
    )
    .all(symbol, startMs, clampedEndMs) as Array<{ ts_ms: number; funding_rate: number }>;

  return rows.map((r) => ({
    tsMs: Number(r.ts_ms),
    fundingRate: Number(r.funding_rate),
  }));
}

function median(vals: readonly number[]): number {
  if (vals.length === 0) return 0;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface CausalPitSchedule {
  months: string[];
  rankByMonth: Map<string, Map<string, number>>;
  top30SymbolsAllMonths: string[];
}

/**
 * Builds strictly causal monthly PIT ranks (`symbol -> 1-based rank`) over `[startMs, endMs]`,
 * matching `src/server/research/pitUniverse.ts` and strictly enforcing `open_time <= maxAllowedTsMs`
 * in every SQL WHERE clause.
 */
export function buildCausalMonthlyPitSchedule(
  db: DatabaseSync,
  opts: {
    startMs: number;
    endMs: number;
    maxAllowedTsMs: number;
    minMaturityDays?: number;
    medianTurnoverDays?: number;
  }
): CausalPitSchedule {
  const minMaturityDays = opts.minMaturityDays ?? 180;
  const medianTurnoverDays = opts.medianTurnoverDays ?? 180;
  const instruments = loadInstruments(db);

  const firstCandleStmt = db.prepare(
    `SELECT interval, MIN(open_time) AS min_ts
     FROM pit_klines
     WHERE symbol = ? AND interval IN ('1D', '1h') AND open_time <= ?
     GROUP BY interval`
  );

  const firstCandleBySymbol = new Map<string, number | null>();
  for (const sym of instruments.keys()) {
    const rows = firstCandleStmt.all(sym, opts.maxAllowedTsMs) as Array<{
      interval: string;
      min_ts: number | null;
    }>;
    let first1d: number | null = null;
    let first1h: number | null = null;
    for (const r of rows) {
      if (r.interval === '1D' && r.min_ts !== null) first1d = Number(r.min_ts);
      if (r.interval === '1h' && r.min_ts !== null) first1h = Number(r.min_ts);
    }
    firstCandleBySymbol.set(sym, first1d ?? first1h);
  }

  const startDate = new Date(opts.startMs);
  let curY = startDate.getUTCFullYear();
  let curM = startDate.getUTCMonth();

  const endDate = new Date(Math.min(opts.endMs, opts.maxAllowedTsMs));
  const endMonthMs = Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), 1, 0, 0, 0);

  const months: string[] = [];
  const rankByMonth = new Map<string, Map<string, number>>();
  const top30Set = new Set<string>();

  while (true) {
    const asOfMs = Date.UTC(curY, curM, 1, 0, 0, 0);
    if (asOfMs > endMonthMs) break;

    const turnoverStartMs = asOfMs - medianTurnoverDays * DAY_MS;
    const candidates: Array<{ symbol: string; medianDailyTurnoverUsd: number }> = [];

    for (const inst of instruments.values()) {
      if (inst.contractType !== 'LinearPerpetual' || inst.quoteCoin !== 'USDT') continue;
      if (!isCryptoEligibleSymbol(inst.symbol)) continue;
      if (inst.deliveryTimeMs !== null && inst.deliveryTimeMs <= asOfMs) continue;

      const firstMs = firstCandleBySymbol.get(inst.symbol) ?? null;
      if (firstMs === null || asOfMs < firstMs) continue;
      const ageDays = (asOfMs - firstMs) / DAY_MS;
      if (ageDays < minMaturityDays) continue;

      const d1Bars = loadKlinesBounded(
        db,
        inst.symbol,
        '1D',
        turnoverStartMs,
        asOfMs - DAY_MS,
        opts.maxAllowedTsMs
      ).filter((b) => b.open_time + DAY_MS <= asOfMs);

      const turnovers =
        d1Bars.length > 0
          ? d1Bars.map((b) => b.turnover)
          : loadKlinesBounded(
              db,
              inst.symbol,
              '1h',
              turnoverStartMs,
              asOfMs - ONE_HOUR_MS,
              opts.maxAllowedTsMs
            )
              .filter((b) => b.open_time + ONE_HOUR_MS <= asOfMs)
              .map((b) => b.turnover * 24);

      if (turnovers.length === 0) continue;
      candidates.push({
        symbol: inst.symbol,
        medianDailyTurnoverUsd: median(turnovers),
      });
    }

    candidates.sort(
      (a, b) =>
        b.medianDailyTurnoverUsd - a.medianDailyTurnoverUsd || a.symbol.localeCompare(b.symbol)
    );

    const monthKey = formatUtcMonthKey(asOfMs);
    months.push(monthKey);
    const rankMap = new Map<string, number>();
    candidates.forEach((c, idx) => {
      const rank = idx + 1;
      rankMap.set(c.symbol, rank);
      if (rank <= 30) top30Set.add(c.symbol);
    });
    rankByMonth.set(monthKey, rankMap);

    curM += 1;
    if (curM >= 12) {
      curM = 0;
      curY += 1;
    }
  }

  return {
    months,
    rankByMonth,
    top30SymbolsAllMonths: Array.from(top30Set).sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * Read-only `--dry-run-schema` inspection over the Discovery window.
 * Verifies SQLite tables/columns, PIT rank coverage, 1D bar validity rate,
 * and counts `cumFund24h <= -0.0010` hours on PIT Top-30 (0 trades, 0 PnL, 0 K_eff).
 */
export function runDryRunSchema(
  db: DatabaseSync,
  opts?: {
    dbPath?: string;
    startMs?: number;
    endMs?: number;
    minMaturityDays?: number;
    medianTurnoverDays?: number;
  }
): DryRunSchemaReport {
  const startMs = opts?.startMs ?? DISCOVERY_START_MS;
  const endMs = opts?.endMs ?? DISCOVERY_END_MS;
  if (endMs > DISCOVERY_END_MS) {
    throw new Error(
      `HOLDOUT_LOCK_VIOLATION: --dry-run-schema cannot inspect beyond DISCOVERY_END_MS (${new Date(
        DISCOVERY_END_MS
      ).toISOString()}).`
    );
  }

  const tablesVerified = verifyPitDatabaseSchema(db);
  const instruments = loadInstruments(db);
  let closedInstrumentsCount = 0;
  for (const inst of instruments.values()) {
    if (inst.status.trim().toUpperCase() === 'CLOSED') {
      closedInstrumentsCount += 1;
    }
  }
  const schedule = buildCausalMonthlyPitSchedule(db, {
    startMs,
    endMs,
    maxAllowedTsMs: DISCOVERY_END_MS,
    minMaturityDays: opts?.minMaturityDays ?? 180,
    medianTurnoverDays: opts?.medianTurnoverDays ?? 180,
  });

  let monthsWithTop15 = 0;
  let monthsWithTop30 = 0;
  for (const m of schedule.months) {
    const rMap = schedule.rankByMonth.get(m);
    const sz = rMap ? rMap.size : 0;
    if (sz >= 15) monthsWithTop15 += 1;
    if (sz >= 30) monthsWithTop30 += 1;
  }

  let d1Total = 0;
  let d1Valid = 0;
  let negFundHoursTop30 = 0;
  let totalValidFundHoursTop30 = 0;
  const distinctNegFundDays = new Set<string>();
  let distinctSymbolEpisodes24h = 0;

  const firstDayMs = Math.floor(startMs / DAY_MS) * DAY_MS;
  const lastDayMs = Math.floor(endMs / DAY_MS) * DAY_MS;

  for (const sym of schedule.top30SymbolsAllMonths) {
    const bars1h = loadKlinesBounded(db, sym, '1h', startMs, endMs, DISCOVERY_END_MS);
    const funding = loadFundingBounded(
      db,
      sym,
      startMs - DAY_MS,
      endMs,
      DISCOVERY_END_MS
    );

    const barsByDay = new Map<number, Bar1h[]>();
    for (const b of bars1h) {
      const dayKeyMs = Math.floor(b.open_time / DAY_MS) * DAY_MS;
      const list = barsByDay.get(dayKeyMs);
      if (list) list.push(b);
      else barsByDay.set(dayKeyMs, [b]);
    }

    for (let dayMs = firstDayMs; dayMs <= lastDayMs; dayMs += DAY_MS) {
      const monthKey = formatUtcMonthKey(dayMs);
      const rank = schedule.rankByMonth.get(monthKey)?.get(sym);
      if (rank === undefined || rank > 30) continue;

      d1Total += 1;
      const dayBars = barsByDay.get(dayMs) ?? [];
      const bar1d = aggregateUtcDayFrom1h(dayBars, dayMs, dayMs + DAY_MS);
      if (bar1d.valid) d1Valid += 1;
    }

    let lastEpisodeStartMs: number | null = null;
    for (const b of bars1h) {
      const asOfMs = b.open_time + ONE_HOUR_MS;
      if (asOfMs < S2B_MIN_ENTRY_MS || asOfMs > DISCOVERY_END_MS + 1) continue;
      const monthKey = formatUtcMonthKey(asOfMs);
      const rank = schedule.rankByMonth.get(monthKey)?.get(sym);
      if (rank === undefined || rank > 30) continue;

      const fRes = computeCausal24hFunding(funding, asOfMs);
      if (fRes.valid) {
        totalValidFundHoursTop30 += 1;
        if (fRes.cumFund24h <= -0.001 && fRes.lastFundingRate < 0) {
          negFundHoursTop30 += 1;
          distinctNegFundDays.add(formatUtcDayKey(asOfMs));
          if (lastEpisodeStartMs === null || asOfMs - lastEpisodeStartMs >= DAY_MS) {
            distinctSymbolEpisodes24h += 1;
            lastEpisodeStartMs = asOfMs;
          }
        }
      }
    }
  }

  return {
    db_path: opts?.dbPath ?? 'data/research_pit_48m.sqlite',
    window_start_iso: new Date(startMs).toISOString(),
    window_end_iso: new Date(endMs).toISOString(),
    schema_ok: true,
    tables_verified: tablesVerified,
    instrument_count: instruments.size,
    closed_instruments_count: closedInstrumentsCount,
    pit_months_count: schedule.months.length,
    pit_months_with_top15: monthsWithTop15,
    pit_months_with_top30: monthsWithTop30,
    pit_coverage_pct:
      schedule.months.length > 0
        ? Number(((monthsWithTop30 / schedule.months.length) * 100).toFixed(2))
        : 0,
    unique_top30_symbols: schedule.top30SymbolsAllMonths.length,
    d1_total_symbol_days: d1Total,
    d1_valid_symbol_days: d1Valid,
    d1_validity_pct: d1Total > 0 ? Number(((d1Valid / d1Total) * 100).toFixed(2)) : 0,
    s2b_neg_fund_hours_top30: negFundHoursTop30,
    s2b_total_valid_fund_hours_top30: totalValidFundHoursTop30,
    s2b_distinct_neg_fund_days_top30: distinctNegFundDays.size,
    s2b_distinct_symbol_episodes_24h_top30: distinctSymbolEpisodes24h,
    trades_simulated: 0,
    pnl_computed: false,
    k_eff_consumed: 0,
  };
}
