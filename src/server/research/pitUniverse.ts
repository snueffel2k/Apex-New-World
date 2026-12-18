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
  /^(?:USDC|USDE|FDUSD|TUSD|PYUSD|DAI|USD1|EUR|EURC|GBP|JPY|CHF|AUD|CAD|CNH|HKD|KRW|SGD|PAXG|XAUT|XAU|XAG|XPT|XPD|CL|BRENT|NG|WTI|USO|UKOIL|USOIL|COPPER|SOXL|SOXS|QQQ|SPY|IWM|TLT|KORU|SNXX|NVDA|AAPL|TSLA|MSFT|AMZN|GOOG|GOOGL|META|MSTR|COIN|AMD|INTC|NFLX|PLTR|SNDK|NAS100|US30|US500|UK100|GER40|JP225|HK50)USDT$/i;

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
  universe: string[];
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
  const snapshotId = `${params.snapshotIdPrefix}_${universeHash.slice(0, 8)}_${specsHash.slice(0, 8)}`;
  const createdAtMs = params.createdAtMs ?? Date.now();

  const manifest: BenchmarkManifest = {
    pit_snapshot_id: snapshotId,
    created_at_ms: createdAtMs,
    start_ms: params.startMs,
    end_ms: params.endMs,
    universe_hash: universeHash,
    specs_hash: specsHash,
    universe: sortedUniverse,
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
    });
  }
  return map;
}
