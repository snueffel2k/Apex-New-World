import crypto from 'node:crypto';
import type { BybitInstrumentSpec } from '../../shared/types.ts';
import { normalizeBybitSymbol } from '../../shared/universe.ts';
import type { PitInstrumentMeta } from './bybitPublicPitClient.ts';
import { DAY_MS, type ResearchPitStore, type StoredPitManifest } from './researchPitStore.ts';

/**
 * Deterministic ex-ante Non-Crypto taxonomy exclusion matching Phase 1A (`H1`):
 * Excludes stablecoins, FX, precious metals, energy/commodities, ETFs, equities, and index perps.
 * Explicitly RETAINS `SPXUSDT` (crypto memecoin).
 */
export const NON_CRYPTO_TAXONOMY_RE =
  /^(?:USDC|USDE|FDUSD|TUSD|PYUSD|DAI|USD1|RLUSD|EUR|EURC|GBP|JPY|CHF|AUD|CAD|CNH|HKD|KRW|SGD|PAXG|XAUT|XAU|XAG|XPT|XPD|XCU|CL|BRENT|NG|WTI|USO|UKOIL|USOIL|COPPER|SOXL|SOXS|QQQ|TQQQ|SQQQ|SPY|IVV|IWM|TLT|TBT|EWZ|KORU|SNXX|MSTU|NVDA|AAPL|TSLA|MSFT|AMZN|GOOG|GOOGL|META|MSTR|COIN|AMD|INTC|NFLX|PLTR|SNDK|MU|SKHYNIX|SAMSUNG|TSM|AVGO|ASML|QCOM|SMCI|MRVL|BABA|BILI|ORCL|HOOD|CRCL|BRKB|WMT|KO|PG|BAC|SONY|GEV|MPWR|ASTS|ANTA|CRM|GILD|HPE|VIST|NAS100|US30|US500|UK100|GER40|JP225|HK50)USDT$/i;

export function isCryptoEligibleSymbol(symbol: string): boolean {
  const norm = normalizeBybitSymbol(symbol);
  if (norm === 'SPXUSDT') return true;
  return !NON_CRYPTO_TAXONOMY_RE.test(norm);
}

export interface PitUniverseBuildOptions {
  asOfMs: number;
  minMaturityDays?: number; // default 180
  medianTurnoverDays?: number; // default 180
  enterTopN?: number; // default 40
  exitKeepTopN?: number; // default 50
  prevUniverse?: readonly string[];
}

export interface PitUniverseSnapshot {
  asOfMs: number;
  symbols: string[];
  ranked: Array<{
    symbol: string;
    rank: number;
    ageDays: number;
    medianDailyTurnoverUsd: number;
    status: string;
    deliveryTimeMs: number | null;
  }>;
  excludedNonCrypto: string[];
  excludedImmature: string[];
  excludedDelisted: string[];
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Builds a strictly causal, survivorship-free PIT Top-40/50 universe snapshot.
 * Maturity (`>= 180d`) is computed strictly from the earliest closed `1D`/`1h` kline —
 * NEVER from Bybit `launchTime` metadata (eliminates +1024d/+1078d legacy sentinels).
 */
export function buildCausalPitUniverse(
  store: ResearchPitStore,
  opts: PitUniverseBuildOptions
): PitUniverseSnapshot {
  const minMaturityDays = opts.minMaturityDays ?? 180;
  const medianTurnoverDays = opts.medianTurnoverDays ?? 180;
  const enterTopN = opts.enterTopN ?? 40;
  const exitKeepTopN = opts.exitKeepTopN ?? 50;
  const prevSet = new Set((opts.prevUniverse ?? []).map(normalizeBybitSymbol));

  const instruments = store.getInstruments();
  const excludedNonCrypto: string[] = [];
  const excludedImmature: string[] = [];
  const excludedDelisted: string[] = [];
  const candidates: Array<{
    symbol: string;
    ageDays: number;
    medianDailyTurnoverUsd: number;
    status: string;
    deliveryTimeMs: number | null;
  }> = [];

  const turnoverStartMs = opts.asOfMs - medianTurnoverDays * DAY_MS;

  for (const inst of instruments) {
    const sym = normalizeBybitSymbol(inst.symbol);
    if (inst.contractType !== 'LinearPerpetual' || inst.quoteCoin !== 'USDT') continue;
    if (!isCryptoEligibleSymbol(sym)) {
      excludedNonCrypto.push(sym);
      continue;
    }
    if (inst.deliveryTimeMs !== null && inst.deliveryTimeMs <= opts.asOfMs) {
      excludedDelisted.push(sym);
      continue;
    }

    const ageDays = store.computeFirstCandleAgeDays(sym, opts.asOfMs);
    if (ageDays === null || ageDays < minMaturityDays) {
      excludedImmature.push(sym);
      continue;
    }

    // Strict Zero-Lookahead: only closed daily bars (open_time + 1D <= asOfMs)
    const dailyBars = store
      .getKlines(sym, '1D', turnoverStartMs, opts.asOfMs)
      .filter((b) => b.open_time + DAY_MS <= opts.asOfMs);

    const turnovers =
      dailyBars.length > 0
        ? dailyBars.map((b) => b.turnover)
        : store
            .getKlines(sym, '1h', turnoverStartMs, opts.asOfMs)
            .filter((b) => b.open_time + 3_600_000 <= opts.asOfMs)
            .map((b) => b.turnover * 24);

    if (turnovers.length === 0) {
      excludedImmature.push(sym);
      continue;
    }

    candidates.push({
      symbol: sym,
      ageDays: Number(ageDays.toFixed(4)),
      medianDailyTurnoverUsd: median(turnovers),
      status: inst.status,
      deliveryTimeMs: inst.deliveryTimeMs,
    });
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

  return {
    asOfMs: opts.asOfMs,
    symbols: Array.from(selected).sort((a, b) => a.localeCompare(b)),
    ranked,
    excludedNonCrypto: excludedNonCrypto.sort(),
    excludedImmature: excludedImmature.sort(),
    excludedDelisted: excludedDelisted.sort(),
  };
}

export interface PitMonthlyScheduleEntry {
  monthKey: string;
  asOfMs: number;
  symbols: string[];
}

export interface PitMonthlySchedule {
  months: PitMonthlyScheduleEntry[];
  byMonthKey: Map<string, string[]>;
  rankByMonthKey?: Map<string, Map<string, number>>;
  allSymbols: string[];
  scheduleHash: string;
}

export function formatUtcMonthKey(tsMs: number): string {
  const d = new Date(tsMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

/**
 * Builds a strictly causal monthly Top-40/50 hysteresis PIT schedule over `[startMs, endMs]`.
 * Each month boundary `YYYY-MM-01T00:00:00Z` evaluates maturity (`>= minMaturityDays` from
 * earliest closed `1D`/`1h` kline) and `medianTurnoverDays` strictly using data closed `<= asOfMs`.
 */
export function buildMonthlyPitUniverseSchedule(
  store: ResearchPitStore,
  opts: {
    startMs: number;
    endMs: number;
    minMaturityDays?: number;
    medianTurnoverDays?: number;
    enterTopN?: number;
    exitKeepTopN?: number;
  }
): PitMonthlySchedule {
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

    const snap = buildCausalPitUniverse(store, {
      asOfMs,
      minMaturityDays: opts.minMaturityDays ?? 180,
      medianTurnoverDays: opts.medianTurnoverDays ?? 180,
      enterTopN: opts.enterTopN ?? 40,
      exitKeepTopN: opts.exitKeepTopN ?? 50,
      prevUniverse,
    });
    const monthKey = formatUtcMonthKey(asOfMs);
    months.push({ monthKey, asOfMs, symbols: snap.symbols });
    byMonthKey.set(monthKey, snap.symbols);
    const rankMap = new Map<string, number>();
    for (const r of snap.ranked) {
      rankMap.set(r.symbol, r.rank);
    }
    rankByMonthKey.set(monthKey, rankMap);
    for (const s of snap.symbols) allSymbolsSet.add(s);
    prevUniverse = snap.symbols;

    curM += 1;
    if (curM >= 12) {
      curM = 0;
      curY += 1;
    }
  }

  const scheduleHash = sha256Hex(JSON.stringify(months));
  return {
    months,
    byMonthKey,
    rankByMonthKey,
    allSymbols: Array.from(allSymbolsSet).sort((a, b) => a.localeCompare(b)),
    scheduleHash,
  };
}

/**
 * Resolves the active PIT universe for a given timestamp strictly causally
 * (uses the exact month entry if present, otherwise the latest month boundary `<= tsMs`).
 */
export function resolvePitUniverseForTs(
  schedule: Pick<PitMonthlySchedule, 'months' | 'byMonthKey'>,
  tsMs: number
): string[] {
  const key = formatUtcMonthKey(tsMs);
  const exact = schedule.byMonthKey.get(key);
  if (exact) return exact;
  let chosen: string[] = [];
  for (const m of schedule.months) {
    if (m.asOfMs <= tsMs) chosen = m.symbols;
    else break;
  }
  return chosen;
}

/**
 * Resolves the causal 1-based PIT turnover rank map (`symbol -> rank`) for `tsMs`
 * with P5.4 month-recency guard (fail-closed: returns `null` when missing, stale, or future-dated).
 */
export function resolvePitRankMapForTs(
  schedule: Pick<PitMonthlySchedule, 'months' | 'rankByMonthKey'>,
  tsMs: number,
  options?: { requireExactUtcMonth?: boolean; maxPitAgeDays?: number }
): ReadonlyMap<string, number> | null {
  const byMonth = schedule.rankByMonthKey;
  if (!byMonth || !Number.isFinite(tsMs)) return null;

  const requireExactUtcMonth = options?.requireExactUtcMonth ?? true;
  const maxPitAgeDays = options?.maxPitAgeDays ?? 31;
  const key = formatUtcMonthKey(tsMs);
  const exact = byMonth.get(key);
  const exactMeta = schedule.months.find((m) => m.monthKey === key);

  if (exact && exact.size > 0) {
    if (exactMeta) {
      if (exactMeta.asOfMs > tsMs) return null; // Lookahead violation
      if (tsMs - exactMeta.asOfMs > maxPitAgeDays * DAY_MS) return null; // Stale snapshot
    }
    return exact;
  }

  if (requireExactUtcMonth) {
    return null;
  }

  let chosenEntry: PitMonthlyScheduleEntry | null = null;
  for (const m of schedule.months) {
    if (m.asOfMs <= tsMs) chosenEntry = m;
    else break;
  }
  if (!chosenEntry) return null;
  if (tsMs - chosenEntry.asOfMs > maxPitAgeDays * DAY_MS) return null;
  const fallback = byMonth.get(chosenEntry.monthKey);
  return fallback && fallback.size > 0 ? fallback : null;
}

export interface BenchmarkManifestSpecEntry {
  symbol: string;
  tickSize: number;
  qtyStep: number;
  minQty: number;
  minNotionalUsd: number;
  maxLeverage: number;
  fundingIntervalMin: number;
  deliveryTimeMs: number | null;
}

export interface BenchmarkManifest {
  pit_snapshot_id: string;
  created_at_ms: number;
  start_ms: number;
  end_ms: number;
  universe_hash: string;
  specs_hash: string;
  pit_schedule_hash?: string;
  universe: string[];
  monthly_schedule?: PitMonthlyScheduleEntry[];
  specs: BenchmarkManifestSpecEntry[];
}

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function buildVersionedManifest(params: {
  snapshotIdPrefix: string;
  startMs: number;
  endMs: number;
  universe: readonly string[];
  instruments: readonly (PitInstrumentMeta | BybitInstrumentSpec)[];
  monthlySchedule?: readonly PitMonthlyScheduleEntry[];
  createdAtMs?: number;
}): { manifest: BenchmarkManifest; stored: StoredPitManifest } {
  const sortedUniverse = Array.from(new Set(params.universe.map(normalizeBybitSymbol))).sort((a, b) =>
    a.localeCompare(b)
  );
  const instMap = new Map<string, PitInstrumentMeta | BybitInstrumentSpec>();
  for (const i of params.instruments) {
    instMap.set(normalizeBybitSymbol(i.symbol), i);
  }

  const specs: BenchmarkManifestSpecEntry[] = sortedUniverse.map((sym) => {
    const raw = instMap.get(sym);
    const delivery =
      raw && 'deliveryTimeMs' in raw && typeof raw.deliveryTimeMs === 'number'
        ? raw.deliveryTimeMs
        : null;
    return {
      symbol: sym,
      tickSize: raw?.tickSize ?? 0.0001,
      qtyStep: raw?.qtyStep ?? 0.1,
      minQty: raw?.minQty ?? 0.1,
      minNotionalUsd: raw?.minNotionalUsd ?? 5,
      maxLeverage: raw?.maxLeverage ?? 10,
      fundingIntervalMin: raw?.fundingIntervalMin ?? 480,
      deliveryTimeMs: delivery,
    };
  });

  const universeHash = sha256Hex(JSON.stringify(sortedUniverse));
  const specsHash = sha256Hex(JSON.stringify(specs));
  const scheduleHash = params.monthlySchedule
    ? sha256Hex(JSON.stringify(params.monthlySchedule))
    : undefined;
  const snapshotId = scheduleHash
    ? `${params.snapshotIdPrefix}_${universeHash.slice(0, 8)}_${specsHash.slice(0, 8)}_${scheduleHash.slice(0, 8)}`
    : `${params.snapshotIdPrefix}_${universeHash.slice(0, 8)}_${specsHash.slice(0, 8)}`;
  const createdAtMs = params.createdAtMs ?? Date.now();

  const manifest: BenchmarkManifest = {
    pit_snapshot_id: snapshotId,
    created_at_ms: createdAtMs,
    start_ms: params.startMs,
    end_ms: params.endMs,
    universe_hash: universeHash,
    specs_hash: specsHash,
    ...(scheduleHash ? { pit_schedule_hash: scheduleHash } : {}),
    universe: sortedUniverse,
    ...(params.monthlySchedule ? { monthly_schedule: [...params.monthlySchedule] } : {}),
    specs,
  };

  return {
    manifest,
    stored: {
      pit_snapshot_id: snapshotId,
      created_at_ms: createdAtMs,
      universe_hash: universeHash,
      specs_hash: specsHash,
      payload_json: JSON.stringify(manifest),
    },
  };
}

export function instrumentsMapFromManifest(
  manifest: BenchmarkManifest
): Map<string, BybitInstrumentSpec> {
  const map = new Map<string, BybitInstrumentSpec>();
  for (const s of manifest.specs) {
    map.set(s.symbol, {
      symbol: s.symbol,
      tickSize: s.tickSize,
      qtyStep: s.qtyStep,
      minQty: s.minQty,
      minNotionalUsd: s.minNotionalUsd,
      maxLeverage: s.maxLeverage,
      fundingIntervalMin: s.fundingIntervalMin,
      contractStatus: 'Trading',
      ...(typeof s.deliveryTimeMs === 'number' &&
      Number.isFinite(s.deliveryTimeMs) &&
      s.deliveryTimeMs > 0
        ? { deliveryTimeMs: s.deliveryTimeMs }
        : {}),
    });
  }
  return map;
}
