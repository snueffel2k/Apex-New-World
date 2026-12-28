import type { ActiveUniverseDiagnostics, BybitEnvironment, BybitInstrumentSpec } from '../../shared/types.ts';
import { APEX_V7_UNIVERSE, normalizeBybitSymbol } from '../../shared/universe.ts';
import type { SqliteStoreV7 } from '../db/sqliteStoreV7.ts';
import type { BybitV5Client } from '../execution/bybitV5Client.ts';
import { formatUtcMonthKey, isCryptoEligibleSymbol } from '../research/pitUniverse.ts';

export const DAY_MS = 86_400_000;
export const PIT_UNIVERSE_MIN_MATURITY_DAYS = 180;
export const PIT_UNIVERSE_MEDIAN_TURNOVER_DAYS = 180;
export const PIT_UNIVERSE_ENTER_TOP_N = 40;
export const PIT_UNIVERSE_EXIT_KEEP_TOP_N = 50;
export const PIT_UNIVERSE_MIN_QUORUM = 36;
export const PIT_UNIVERSE_MIN_DAILY_BARS = 120;
export const PIT_UNIVERSE_PREFILTER_TOP_N = 100;

export interface LivePitCandidateMetrics {
  symbol: string;
  /** Earliest closed 1D bar open_time (ms) strictly before monthStartMs */
  firstCandleOpenMs: number | null;
  /** Strictly causal closed daily USDT turnovers (`row[6]`) inside `[monthStartMs - 180d, monthStartMs)` */
  dailyTurnoversUsd: readonly number[];
  /** Latest closed 1D bar open_time (ms) strictly before monthStartMs (optional freshness guard) */
  latestCandleOpenMs?: number | null;
  contractStatus?: string;
  isPreListing?: boolean;
  deliveryTimeMs?: number | null;
}

export interface SelectMonthlyPit40Options {
  monthStartMs: number;
  prevUniverse?: readonly string[];
  minMaturityDays?: number;
  enterTopN?: number;
  exitKeepTopN?: number;
  minQuorum?: number;
  minDailyBars?: number;
  maxLatestBarStalenessDays?: number;
}

export interface LivePitRankedEntry {
  symbol: string;
  rank: number;
  ageDays: number;
  medianDailyTurnoverUsd: number;
}

export interface LivePitUniverseSelectionResult {
  ok: boolean;
  reason: string | null;
  monthKey: string;
  monthStartMs: number;
  symbols: string[];
  added: string[];
  removed: string[];
  ranked: LivePitRankedEntry[];
  eligibleCount: number;
  excludedNonCrypto: string[];
  excludedImmature: string[];
  excludedDelisted: string[];
}

export interface PersistedPitUniverseSnapshot {
  version: 1;
  monthKey: string;
  monthStartMs: number;
  computedAtMs: number;
  bybitEnvironment: BybitEnvironment;
  symbols: string[];
  added: string[];
  removed: string[];
  eligibleCount: number;
  top15: string[];
}

export interface LivePitRefreshResult {
  refreshed: boolean;
  snapshot: PersistedPitUniverseSnapshot | null;
  fallbackReason: string | null;
}

export function getUtcMonthStartMs(tsMs: number): number {
  const d = new Date(tsMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0);
}

export function pitUniverseKvKey(bybitEnvironment: BybitEnvironment): string {
  return `pit_universe_v8_${bybitEnvironment}`;
}

function medianPositive(vals: readonly number[]): number {
  const clean = vals.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (clean.length === 0) return 0;
  const mid = clean.length >>> 1;
  return clean.length % 2 === 1 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
}

/**
 * Pure, strictly causal monthly PIT-40/50 universe selector (`M-18`).
 * - Excludes non-crypto TradFi/equity/ETF/commodity/stablecoin perps (`isCryptoEligibleSymbol`).
 * - Excludes inactive, pre-listing, or delisting-scheduled contracts (`deliveryTimeMs > 0`).
 * - Requires `>= 180d` first-candle maturity strictly from closed `1D` bars (NEVER `launchTime`).
 * - Ranks by 180d median closed daily USDT turnover (`row[6]`) with 40/50 hysteresis.
 * - Fails closed if `< minQuorum` (36) symbols qualify so a partial API outage NEVER shrinks the universe.
 */
export function selectMonthlyPit40Universe(
  candidates: readonly LivePitCandidateMetrics[],
  opts: SelectMonthlyPit40Options
): LivePitUniverseSelectionResult {
  const monthStartMs = opts.monthStartMs;
  const monthKey = formatUtcMonthKey(monthStartMs);
  const minMaturityDays = opts.minMaturityDays ?? PIT_UNIVERSE_MIN_MATURITY_DAYS;
  const enterTopN = opts.enterTopN ?? PIT_UNIVERSE_ENTER_TOP_N;
  const exitKeepTopN = opts.exitKeepTopN ?? PIT_UNIVERSE_EXIT_KEEP_TOP_N;
  const minQuorum = opts.minQuorum ?? PIT_UNIVERSE_MIN_QUORUM;
  const minDailyBars = opts.minDailyBars ?? Math.min(minMaturityDays, PIT_UNIVERSE_MIN_DAILY_BARS);
  const maxStalenessMs = (opts.maxLatestBarStalenessDays ?? 7) * DAY_MS;

  const prevList = Array.from(new Set((opts.prevUniverse ?? []).map(normalizeBybitSymbol)));
  const prevSet = new Set(prevList);

  const excludedNonCrypto: string[] = [];
  const excludedImmature: string[] = [];
  const excludedDelisted: string[] = [];
  const seen = new Set<string>();

  const eligible: Array<{ symbol: string; ageDays: number; medianDailyTurnoverUsd: number }> = [];

  for (const cand of candidates) {
    const sym = normalizeBybitSymbol(cand.symbol);
    if (!sym || !sym.endsWith('USDT') || seen.has(sym)) continue;
    seen.add(sym);

    if (!isCryptoEligibleSymbol(sym)) {
      excludedNonCrypto.push(sym);
      continue;
    }

    if (
      (cand.contractStatus !== undefined && cand.contractStatus !== 'Trading') ||
      cand.isPreListing === true ||
      (cand.deliveryTimeMs !== null &&
        cand.deliveryTimeMs !== undefined &&
        Number.isFinite(cand.deliveryTimeMs) &&
        cand.deliveryTimeMs > 0)
    ) {
      excludedDelisted.push(sym);
      continue;
    }

    if (
      cand.firstCandleOpenMs === null ||
      !Number.isFinite(cand.firstCandleOpenMs) ||
      cand.firstCandleOpenMs >= monthStartMs
    ) {
      excludedImmature.push(sym);
      continue;
    }

    const ageDays = (monthStartMs - cand.firstCandleOpenMs) / DAY_MS;
    if (!Number.isFinite(ageDays) || ageDays < minMaturityDays) {
      excludedImmature.push(sym);
      continue;
    }

    if (
      cand.latestCandleOpenMs !== undefined &&
      cand.latestCandleOpenMs !== null &&
      Number.isFinite(cand.latestCandleOpenMs) &&
      monthStartMs - (cand.latestCandleOpenMs + DAY_MS) > maxStalenessMs
    ) {
      excludedDelisted.push(sym);
      continue;
    }

    const validTurnovers = cand.dailyTurnoversUsd.filter((v) => Number.isFinite(v) && v > 0);
    if (validTurnovers.length < minDailyBars) {
      excludedImmature.push(sym);
      continue;
    }

    const medTurnover = medianPositive(validTurnovers);
    if (!Number.isFinite(medTurnover) || medTurnover <= 0) {
      excludedImmature.push(sym);
      continue;
    }

    eligible.push({
      symbol: sym,
      ageDays: Number(ageDays.toFixed(2)),
      medianDailyTurnoverUsd: medTurnover,
    });
  }

  eligible.sort(
    (a, b) =>
      b.medianDailyTurnoverUsd - a.medianDailyTurnoverUsd || a.symbol.localeCompare(b.symbol)
  );

  const ranked: LivePitRankedEntry[] = eligible.map((item, idx) => ({
    ...item,
    rank: idx + 1,
  }));

  const retained = ranked
    .filter((item) => prevSet.has(item.symbol) && item.rank <= exitKeepTopN)
    .map((item) => item.symbol);

  const selectedSet = new Set<string>(retained.slice(0, enterTopN));
  for (const item of ranked) {
    if (selectedSet.size >= enterTopN) break;
    selectedSet.add(item.symbol);
  }

  const symbols = Array.from(selectedSet).sort((a, b) => a.localeCompare(b));
  const added = prevList.length > 0 ? symbols.filter((s) => !prevSet.has(s)) : [];
  const removed = prevList.length > 0 ? prevList.filter((s) => !selectedSet.has(s)).sort() : [];

  if (symbols.length < minQuorum) {
    return {
      ok: false,
      reason: `PIT_UNIVERSE_QUORUM_FAILED_${symbols.length}_OF_${minQuorum}`,
      monthKey,
      monthStartMs,
      symbols: [],
      added: [],
      removed: [],
      ranked,
      eligibleCount: ranked.length,
      excludedNonCrypto: excludedNonCrypto.sort(),
      excludedImmature: excludedImmature.sort(),
      excludedDelisted: excludedDelisted.sort(),
    };
  }

  return {
    ok: true,
    reason: null,
    monthKey,
    monthStartMs,
    symbols,
    added,
    removed,
    ranked,
    eligibleCount: ranked.length,
    excludedNonCrypto: excludedNonCrypto.sort(),
    excludedImmature: excludedImmature.sort(),
    excludedDelisted: excludedDelisted.sort(),
  };
}

export function loadPersistedPitUniverseSnapshot(
  store: SqliteStoreV7,
  bybitEnvironment: BybitEnvironment
): PersistedPitUniverseSnapshot | null {
  const saved = store.getKv<PersistedPitUniverseSnapshot>(pitUniverseKvKey(bybitEnvironment));
  if (
    !saved ||
    saved.version !== 1 ||
    !Array.isArray(saved.symbols) ||
    saved.symbols.length < PIT_UNIVERSE_MIN_QUORUM
  ) {
    return null;
  }
  return saved;
}

export function buildActiveUniverseDiagnostics(
  pitEnabled: boolean,
  snapshot: PersistedPitUniverseSnapshot | null
): ActiveUniverseDiagnostics {
  if (pitEnabled && snapshot && snapshot.symbols.length >= PIT_UNIVERSE_MIN_QUORUM) {
    return {
      mode: 'PIT_40',
      monthKey: snapshot.monthKey,
      computedAtMs: snapshot.computedAtMs,
      count: snapshot.symbols.length,
      symbols: [...snapshot.symbols],
      added: [...(snapshot.added ?? [])],
      removed: [...(snapshot.removed ?? [])],
    };
  }
  return {
    mode: 'STATIC_40',
    monthKey: null,
    computedAtMs: null,
    count: APEX_V7_UNIVERSE.length,
    symbols: [...APEX_V7_UNIVERSE],
    added: [],
    removed: [],
  };
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));

  async function loop(): Promise<void> {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => loop()));
  return results;
}

/**
 * Refreshes the monthly causal PIT-40 universe snapshot against Bybit V5 public endpoints (`M-18`).
 * - Runs at most once per UTC calendar month (persisted in SQLite `kv` per `bybitEnvironment`) unless `force: true`.
 * - Pre-filters with 1 `getAllTickersBbo()` call: Top-100 24h-turnover USDT crypto perps ∪ previous universe ∪ `APEX_V7_UNIVERSE`.
 * - Fetches 200 closed `1D` klines strictly before `monthStartMs` (Zero Lookahead, `row[6]` USDT turnover only).
 * - Fail-closed: if quorum `< 36/40` or network errors occur, preserves the previous valid snapshot untouched.
 */
export async function refreshMonthlyLivePit40Universe(params: {
  client: Pick<BybitV5Client, 'getInstrumentsInfo' | 'getAllTickersBbo' | 'getKlines'>;
  store: SqliteStoreV7;
  bybitEnvironment: BybitEnvironment;
  nowMs?: number;
  force?: boolean;
  concurrency?: number;
  minQuorum?: number;
  minDailyBars?: number;
}): Promise<LivePitRefreshResult> {
  const nowMs = params.nowMs ?? Date.now();
  const monthStartMs = getUtcMonthStartMs(nowMs);
  const monthKey = formatUtcMonthKey(monthStartMs);
  const minQuorum = params.minQuorum ?? PIT_UNIVERSE_MIN_QUORUM;
  const existing = loadPersistedPitUniverseSnapshot(params.store, params.bybitEnvironment);

  if (!params.force && existing && existing.monthKey === monthKey && existing.symbols.length >= minQuorum) {
    return {
      refreshed: false,
      snapshot: existing,
      fallbackReason: null,
    };
  }

  let instruments: BybitInstrumentSpec[];
  try {
    instruments = await params.client.getInstrumentsInfo();
  } catch (err) {
    return {
      refreshed: false,
      snapshot: existing,
      fallbackReason: `PIT_INSTRUMENTS_FETCH_FAILED: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const instBySym = new Map<string, BybitInstrumentSpec>();
  for (const inst of instruments) {
    const sym = normalizeBybitSymbol(inst.symbol);
    if (!sym.endsWith('USDT')) continue;
    if (!isCryptoEligibleSymbol(sym)) continue;
    if (inst.contractStatus && inst.contractStatus !== 'Trading') continue;
    if (inst.isPreListing) continue;
    if (inst.deliveryTimeMs && inst.deliveryTimeMs > 0) continue;
    instBySym.set(sym, inst);
  }

  let tickers = new Map<string, { turnover24h?: number }>();
  try {
    tickers = await params.client.getAllTickersBbo();
  } catch {
    // Non-fatal: fall back to previous universe + baseline 40 + first N instruments
  }

  const rankedBy24h = Array.from(instBySym.keys()).sort((a, b) => {
    const ta = tickers.get(a)?.turnover24h ?? 0;
    const tb = tickers.get(b)?.turnover24h ?? 0;
    return tb - ta || a.localeCompare(b);
  });

  const prevUniverse = existing?.symbols ?? [...APEX_V7_UNIVERSE];
  const candidateSet = new Set<string>(rankedBy24h.slice(0, PIT_UNIVERSE_PREFILTER_TOP_N));
  for (const sym of prevUniverse) {
    if (instBySym.has(sym)) candidateSet.add(sym);
  }
  for (const sym of APEX_V7_UNIVERSE) {
    if (instBySym.has(sym)) candidateSet.add(sym);
  }

  const candidateSymbols = Array.from(candidateSet).sort();
  const turnoverWindowStartMs = monthStartMs - PIT_UNIVERSE_MEDIAN_TURNOVER_DAYS * DAY_MS;

  const candidateMetrics = await runWithConcurrency(
    candidateSymbols,
    params.concurrency ?? 6,
    async (sym): Promise<LivePitCandidateMetrics | null> => {
      const inst = instBySym.get(sym);
      if (!inst) return null;
      try {
        // Request 200 closed daily bars strictly before monthStartMs (end = monthStartMs - 1)
        const bars = await params.client.getKlines(sym, 'D', 200, undefined, monthStartMs - 1);
        const closed = bars.filter((b) => b.open_time + DAY_MS <= monthStartMs);
        if (closed.length === 0) {
          return {
            symbol: sym,
            firstCandleOpenMs: null,
            latestCandleOpenMs: null,
            dailyTurnoversUsd: [],
            contractStatus: inst.contractStatus,
            isPreListing: inst.isPreListing,
            deliveryTimeMs: inst.deliveryTimeMs ?? null,
          };
        }

        const firstCandleOpenMs = closed[0].open_time;
        const latestCandleOpenMs = closed[closed.length - 1].open_time;
        const dailyTurnoversUsd: number[] = [];
        for (const bar of closed) {
          if (bar.open_time < turnoverWindowStartMs) continue;
          // Strictly require row[6] USDT turnover (never coin-volume proxy)
          if (typeof bar.turnover === 'number' && Number.isFinite(bar.turnover) && bar.turnover > 0) {
            dailyTurnoversUsd.push(bar.turnover);
          }
        }

        return {
          symbol: sym,
          firstCandleOpenMs,
          latestCandleOpenMs,
          dailyTurnoversUsd,
          contractStatus: inst.contractStatus,
          isPreListing: inst.isPreListing,
          deliveryTimeMs: inst.deliveryTimeMs ?? null,
        };
      } catch {
        return null;
      }
    }
  );

  const validMetrics = candidateMetrics.filter((m): m is LivePitCandidateMetrics => m !== null);
  const selection = selectMonthlyPit40Universe(validMetrics, {
    monthStartMs,
    prevUniverse,
    minQuorum,
    minDailyBars: params.minDailyBars,
  });

  if (!selection.ok) {
    return {
      refreshed: false,
      snapshot: existing,
      fallbackReason: selection.reason,
    };
  }

  const snapshot: PersistedPitUniverseSnapshot = {
    version: 1,
    monthKey,
    monthStartMs,
    computedAtMs: nowMs,
    bybitEnvironment: params.bybitEnvironment,
    symbols: selection.symbols,
    added: selection.added,
    removed: selection.removed,
    eligibleCount: selection.eligibleCount,
    top15: selection.ranked.slice(0, 15).map((r) => r.symbol),
  };

  params.store.setKv(pitUniverseKvKey(params.bybitEnvironment), snapshot);

  return {
    refreshed: true,
    snapshot,
    fallbackReason: null,
  };
}
