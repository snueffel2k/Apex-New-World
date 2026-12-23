/**
 * Phase 0a — Isolated H3 Risk-Parity Baseline & P5-Guarded Runner.
 *
 * Strictly `GATE_PROD_UNTOUCHED = ACTIVE`:
 * - Opens `data/research_pit_48m.sqlite` strictly read-only (`DatabaseSync(..., { readOnly: true })`).
 * - Enforces P5.1 (true 4-way USD conservation), P5.3 (delisting exit labeling),
 *   P5.4 (PIT snapshot recency + stale-candle freeze guard), and H3 fail-closed sleeve risk config.
 * - Executes:
 *   1) LEGACY_CONTROL (0.005 / 0.0075 @ $700) — hard regression gate vs K=2 (`a24169d`)
 *   2) H3_EQUAL_RISK  (0.005 / 0.005  @ $700 & $1500) — primary `P0A_K2_H3_RISK_PARITY_BASELINE`
 *   3) H3_VOL_PARITY  (0.00593 / 0.005 @ $700 & $1500) — vol-parity comparison
 *
 * Usage:
 *   npx tsx research/phase0a/run_p0a_h3_baseline.ts --db=data/research_pit_48m.sqlite --update-register
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { RuntimeConfig } from '../../src/shared/types.ts';
import {
  buildVersionedManifest,
  instrumentsMapFromManifest,
  resolvePitRankMapForTs,
} from '../../src/server/research/pitUniverse.ts';
import { runFullStackReplay } from '../../src/server/verification/fullStackReplay.ts';
import { resolveExplicitSleeveRiskPct } from './lib/p5Guards.ts';
import {
  type ControlParityCheckResult,
  type LoadedPitMarketData,
  type P0APresetKey,
  type P0ARunMetrics,
  buildP0ADailyExport,
  buildP0ARunMetrics,
  buildVerifiedP0ATrades,
  createGuardedPitUniverseResolver,
  evaluateLegacyControlParity,
  getCostPresetId,
  loadPitMarketDataFromReadOnlyDb,
  openReadOnlyPitSqlite,
} from './lib/p0aEngine.ts';

const DEFAULT_DB_PATH = path.join('data', 'research_pit_48m.sqlite');
const DEFAULT_OUT_DIR = path.join('artifacts', 'phase0a');
const DEFAULT_TRIAL_REGISTER_PATH = path.join('docs', 'research', 'trial_register.json');
const EXPECTED_SPEC_SHA256 =
  'b632110d7e9046c9d80e12aef936d4f5955cda2237c9f43e6a9e90e263f69095';

const E1_MAX_PIT_RANK = 15;
const PRESETS: readonly P0APresetKey[] = ['C1_VIP0_BASE', 'C2_POST_CASCADE'];
const PRESET_SUFFIX: Record<P0APresetKey, string> = {
  C1_VIP0_BASE: 'c1_vip0',
  C2_POST_CASCADE: 'c2_cascade',
};

interface RunSpec {
  id: string;
  variant: 'LEGACY_CONTROL' | 'H3_EQUAL_RISK' | 'H3_VOL_PARITY';
  fileTag: 'legacy' | 'equal' | 'volpar';
  initialEquityUsd: number;
  e1RiskPct: number;
  s4bRiskPct: number;
  enforceCandleFreshness: boolean;
  exportPhase3Files: boolean;
}

const RUN_SPECS: readonly RunSpec[] = [
  {
    id: 'LEGACY_CONTROL_700',
    variant: 'LEGACY_CONTROL',
    fileTag: 'legacy',
    initialEquityUsd: 700,
    e1RiskPct: 0.005,
    s4bRiskPct: 0.0075,
    enforceCandleFreshness: false, // Exact K=2 control parity
    exportPhase3Files: false,
  },
  {
    id: 'H3_EQUAL_RISK_700',
    variant: 'H3_EQUAL_RISK',
    fileTag: 'equal',
    initialEquityUsd: 700,
    e1RiskPct: 0.005,
    s4bRiskPct: 0.005,
    enforceCandleFreshness: true,
    exportPhase3Files: true,
  },
  {
    id: 'H3_EQUAL_RISK_1500',
    variant: 'H3_EQUAL_RISK',
    fileTag: 'equal',
    initialEquityUsd: 1500,
    e1RiskPct: 0.005,
    s4bRiskPct: 0.005,
    enforceCandleFreshness: true,
    exportPhase3Files: true,
  },
  {
    id: 'H3_VOL_PARITY_700',
    variant: 'H3_VOL_PARITY',
    fileTag: 'volpar',
    initialEquityUsd: 700,
    e1RiskPct: 0.00593,
    s4bRiskPct: 0.005,
    enforceCandleFreshness: true,
    exportPhase3Files: true,
  },
  {
    id: 'H3_VOL_PARITY_1500',
    variant: 'H3_VOL_PARITY',
    fileTag: 'volpar',
    initialEquityUsd: 1500,
    e1RiskPct: 0.00593,
    s4bRiskPct: 0.005,
    enforceCandleFreshness: true,
    exportPhase3Files: true,
  },
];

function parseDateMs(iso: string, fallback: string): number {
  const raw = (iso || fallback).trim();
  const parsed = Date.parse(raw.includes('T') ? raw : `${raw}T00:00:00Z`);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid date argument: ${iso}`);
  }
  return parsed;
}

function buildPhase0aRuntimeConfig(params: {
  e1RiskPct: number;
  s4bRiskPct: number;
}): Partial<RuntimeConfig> {
  // H3 fail-closed explicit risk resolution (eliminates silent 0.0075 default)
  const resolved = resolveExplicitSleeveRiskPct({
    e1RiskPct: params.e1RiskPct,
    s4bRiskPct: params.s4bRiskPct,
  });

  return {
    executionMode: 'AUTO_LIVE',
    breadthMode: 'ALL40_40PCT',
    entryOrderType: 'POST_ONLY',
    chandelierMode: 'BAR_1H_MARK',
    riskPct: resolved.e1RiskPctConfig,
    s4bRiskPct: resolved.s4bRiskPctConfig,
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

async function executeSingleRun(params: {
  spec: RunSpec;
  preset: P0APresetKey;
  data: LoadedPitMarketData;
  outDir: string;
}): Promise<P0ARunMetrics> {
  const { spec, preset, data, outDir } = params;
  const { manifest } = buildVersionedManifest({
    snapshotIdPrefix: `p0a_${spec.id.toLowerCase()}_${PRESET_SUFFIX[preset]}`,
    startMs: data.startMs,
    endMs: data.endMs,
    universe: data.symbols,
    instruments: Array.from(data.instruments.values()),
    monthlySchedule: data.pitSchedule.months,
  });
  const frozenInstruments = instrumentsMapFromManifest(manifest);
  const configOverrides = buildPhase0aRuntimeConfig({
    e1RiskPct: spec.e1RiskPct,
    s4bRiskPct: spec.s4bRiskPct,
  });

  let staleSymbolExclusions = 0;
  const guardedPitUniverseResolver = createGuardedPitUniverseResolver({
    schedule: data.pitSchedule,
    bars1hBySymbol: data.bars1hBySymbol,
    enforceCandleFreshness: spec.enforceCandleFreshness,
    onStaleSymbolExcluded: () => {
      staleSymbolExclusions += 1;
    },
  });

  const replay = await runFullStackReplay({
    symbols: manifest.universe,
    pitUniverseResolver: guardedPitUniverseResolver,
    pitRankResolver: (tsMs: number) => resolvePitRankMapForTs(data.pitSchedule, tsMs),
    bars1hBySymbol: data.bars1hBySymbol,
    fundingBySymbol: data.fundingBySymbol,
    deliveryTimeBySymbol: data.deliveryTimeBySymbol,
    instruments: frozenInstruments,
    startMs: data.startMs,
    endMs: data.endMs,
    initialEquityUsd: spec.initialEquityUsd,
    passBarsDirectlyToScan: true,
    exitOnlyWick: true,
    configOverrides,
    slippagePreset: getCostPresetId(preset),
  });

  const delistedSymbols = new Set<string>(replay.delistingEvents.map((e) => e.symbol));
  const verified = buildVerifiedP0ATrades({
    closedPositions: replay.closedPositions,
    fourWayTrades: replay.fourWayTrades ?? [],
    unslippedExitPriceByPosId: replay.unslippedExitPriceByPosId,
    delistedPositionSymbolsTs: delistedSymbols,
    deliveryTimeBySymbol: data.deliveryTimeBySymbol,
    bars1hBySymbol: data.bars1hBySymbol,
    endMs: data.endMs,
    initialEquityUsd: spec.initialEquityUsd,
    e1RiskFraction: spec.e1RiskPct,
    s4bRiskFraction: spec.s4bRiskPct,
  });

  const dailyExport = buildP0ADailyExport({
    variant: spec.variant,
    presetKey: preset,
    initialEquityUsd: spec.initialEquityUsd,
    finalEquityUsd: replay.finalEquityUsd,
    intrabarMaxDdPct: replay.maxDrawdownPct,
    e1RiskPct: spec.e1RiskPct,
    s4bRiskPct: spec.s4bRiskPct,
    startMs: data.startMs,
    endMs: data.endMs,
    trades: verified.trades,
  });

  const metrics = buildP0ARunMetrics({
    variant: spec.id,
    preset,
    initialEquityUsd: spec.initialEquityUsd,
    finalEquityUsd: replay.finalEquityUsd,
    e1RiskPct: spec.e1RiskPct,
    s4bRiskPct: spec.s4bRiskPct,
    trades: verified.trades,
    dailyExport,
    maxDdIntrabarPct: replay.maxDrawdownPct,
    safe04Triggered: Boolean(replay.killSwitchEvent?.triggered),
    lotRejectCount: 0, // Native fullStackReplay does not expose separate lot-reject counters
    delistedExitCount: verified.delistedExitCount,
    maxCashflowDriftUsd: verified.maxCashflowDriftUsd,
    maxWatchdogDriftUsd: verified.maxWatchdogDriftUsd,
    watchdogDriftOver1e3Count: verified.watchdogDriftOver1e3Count,
    staleSymbolExclusions,
    oracleViolations: replay.violations.length,
  });

  if (spec.exportPhase3Files) {
    fs.mkdirSync(outDir, { recursive: true });
    const suffix = PRESET_SUFFIX[preset];
    const dailyFilename = `p0a_h3_${spec.fileTag}_daily_${spec.initialEquityUsd}_${suffix}.json`;
    const tradesFilename = `p0a_h3_trades_${spec.fileTag}_${spec.initialEquityUsd}_${suffix}.json`;

    fs.writeFileSync(
      path.join(outDir, dailyFilename),
      JSON.stringify(dailyExport, null, 2),
      'utf8'
    );
    fs.writeFileSync(
      path.join(outDir, tradesFilename),
      JSON.stringify(
        {
          meta: {
            variant: spec.id,
            preset,
            initialEquityUsd: spec.initialEquityUsd,
            e1RiskPct: spec.e1RiskPct,
            s4bRiskPct: spec.s4bRiskPct,
            tradeCount: verified.trades.length,
            delistedExitCount: verified.delistedExitCount,
            maxCashflowDriftUsd: verified.maxCashflowDriftUsd,
            maxWatchdogDriftUsd: verified.maxWatchdogDriftUsd,
          },
          trades: verified.trades,
        },
        null,
        2
      ),
      'utf8'
    );
  }

  return metrics;
}

function updateTrialRegisterP0A(params: {
  trialRegisterPath: string;
  controlParity: Record<P0APresetKey, ControlParityCheckResult>;
  runs: Record<string, Record<P0APresetKey, P0ARunMetrics>>;
}): void {
  const raw = JSON.parse(fs.readFileSync(params.trialRegisterPath, 'utf8')) as {
    updated_at?: string;
    k_eff_accounting?: { k_eff_phase3_consumed?: number };
    trials: Array<Record<string, unknown>>;
  };

  // Hard invariant checks before touching trial_register.json
  if (raw.k_eff_accounting?.k_eff_phase3_consumed !== 0) {
    throw new Error(
      `TRIAL_REGISTER_INVARIANT_FAIL: k_eff_phase3_consumed=${raw.k_eff_accounting?.k_eff_phase3_consumed} !== 0`
    );
  }
  for (const lockedId of ['S2A_DONCHIAN20_LONG_V1', 'S2B_NEGFUND_SQUEEZE_V1']) {
    const locked = raw.trials.find((t) => t.trial_id === lockedId);
    if (!locked || locked.holdout_unlocked !== false || locked.results !== null) {
      throw new Error(`TRIAL_REGISTER_INVARIANT_FAIL: locked Phase-3 entry ${lockedId} mutated!`);
    }
  }

  const entry = raw.trials.find((t) => t.trial_id === 'P0A_K2_H3_RISK_PARITY_BASELINE');
  if (!entry) {
    throw new Error('TRIAL_REGISTER_INVARIANT_FAIL: P0A_K2_H3_RISK_PARITY_BASELINE not found');
  }
  if (entry.spec_sha256 !== EXPECTED_SPEC_SHA256) {
    throw new Error(
      `TRIAL_REGISTER_INVARIANT_FAIL: spec_sha256 mismatch (${String(entry.spec_sha256)})`
    );
  }

  const generatedAt = new Date().toISOString();
  entry.status = 'COMPLETED';
  entry.metrics = {
    source: 'artifacts/phase0a/p0a_h3_summary.json',
    generated_at_iso: generatedAt,
    primary_700: params.runs['H3_EQUAL_RISK_700'],
    reference_1500: params.runs['H3_EQUAL_RISK_1500'],
    vol_parity_700: params.runs['H3_VOL_PARITY_700'],
    vol_parity_1500: params.runs['H3_VOL_PARITY_1500'],
  };
  entry.results = {
    control_parity: params.controlParity,
    primary_c1_700: params.runs['H3_EQUAL_RISK_700'].C1_VIP0_BASE,
    primary_c2_700: params.runs['H3_EQUAL_RISK_700'].C2_POST_CASCADE,
    primary_c1_1500: params.runs['H3_EQUAL_RISK_1500'].C1_VIP0_BASE,
    primary_c2_1500: params.runs['H3_EQUAL_RISK_1500'].C2_POST_CASCADE,
  };
  entry.diagnostics = {
    legacy_control_700: params.runs['LEGACY_CONTROL_700'],
    p5_guards_enforced: ['P5.1_TRUE_USD_CONSERVATION', 'P5.3_DELISTING_LABEL', 'P5.4_PIT_RECENCY_AND_CANDLE_FRESHNESS', 'H3_EXPLICIT_SLEEVE_RISK'],
  };
  raw.updated_at = generatedAt;

  fs.writeFileSync(params.trialRegisterPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
}

const SCRIPT_PATH = fileURLToPath(import.meta.url);

interface CachedSingleRunResult {
  specId: string;
  preset: P0APresetKey;
  from: string;
  to: string;
  elapsedSec: number;
  metrics: P0ARunMetrics;
}

function getSingleRunCachePath(outDir: string, specId: string, preset: P0APresetKey): string {
  return path.join(outDir, '.cache', `${specId}__${preset}.json`);
}

function parseConcurrency(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 16) {
    throw new Error(`INVALID_CONCURRENCY: expected integer in [1, 16], got "${raw}"`);
  }
  return n;
}

function parseTargetH3Specs(raw: string): readonly RunSpec[] {
  const allH3 = RUN_SPECS.slice(1);
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toUpperCase() === 'ALL') return allH3;
  const byId = new Map(allH3.map((s) => [s.id, s]));
  const selected: RunSpec[] = [];
  const seen = new Set<string>();
  for (const part of trimmed.split(',').map((s) => s.trim()).filter(Boolean)) {
    const spec = byId.get(part);
    if (!spec) {
      throw new Error(
        `INVALID_VARIANT: "${part}". Allowed: ALL or comma-separated subset of [${allH3.map((s) => s.id).join(', ')}]`
      );
    }
    if (!seen.has(spec.id)) {
      seen.add(spec.id);
      selected.push(spec);
    }
  }
  if (selected.length === 0) {
    throw new Error('INVALID_VARIANT: empty --variants list');
  }
  return selected;
}

function tryLoadCachedRun(params: {
  outDir: string;
  spec: RunSpec;
  preset: P0APresetKey;
  fromStr: string;
  toStr: string;
}): CachedSingleRunResult | null {
  const cachePath = getSingleRunCachePath(params.outDir, params.spec.id, params.preset);
  if (!fs.existsSync(cachePath)) return null;
  const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as CachedSingleRunResult;
  if (
    parsed.specId !== params.spec.id ||
    parsed.preset !== params.preset ||
    parsed.from !== params.fromStr ||
    parsed.to !== params.toStr ||
    !parsed.metrics
  ) {
    return null;
  }
  if (params.spec.exportPhase3Files) {
    const suffix = PRESET_SUFFIX[params.preset];
    const dailyPath = path.join(
      params.outDir,
      `p0a_h3_${params.spec.fileTag}_daily_${params.spec.initialEquityUsd}_${suffix}.json`
    );
    const tradesPath = path.join(
      params.outDir,
      `p0a_h3_trades_${params.spec.fileTag}_${params.spec.initialEquityUsd}_${suffix}.json`
    );
    if (!fs.existsSync(dailyPath) || !fs.existsSync(tradesPath)) return null;
  }
  return parsed;
}

function spawnSingleRunWorker(params: {
  dbPath: string;
  outDir: string;
  fromStr: string;
  toStr: string;
  spec: RunSpec;
  preset: P0APresetKey;
}): Promise<CachedSingleRunResult> {
  return new Promise((resolve, reject) => {
    const args = [
      '--import',
      'tsx',
      SCRIPT_PATH,
      `--db=${params.dbPath}`,
      `--out-dir=${params.outDir}`,
      `--from=${params.fromStr}`,
      `--to=${params.toStr}`,
      `--single-run=${params.spec.id}:${params.preset}`,
    ];
    const child = spawn(process.execPath, args, {
      stdio: 'inherit',
      env: process.env,
    });
    child.on('error', (err) => reject(err));
    child.on('exit', (code, signal) => {
      if (code !== 0) {
        reject(
          new Error(
            `WORKER_FAILED [${params.spec.id}:${params.preset}]: exitCode=${String(code)} signal=${String(signal)}`
          )
        );
        return;
      }
      const cachePath = getSingleRunCachePath(params.outDir, params.spec.id, params.preset);
      if (!fs.existsSync(cachePath)) {
        reject(new Error(`WORKER_MISSING_OUTPUT [${params.spec.id}:${params.preset}]: ${cachePath}`));
        return;
      }
      try {
        resolve(JSON.parse(fs.readFileSync(cachePath, 'utf8')) as CachedSingleRunResult);
      } catch (err) {
        reject(err);
      }
    });
  });
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  workerFn: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const poolSize = Math.min(concurrency, items.length);
  const runners = Array.from({ length: poolSize }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await workerFn(items[idx]);
    }
  });
  await Promise.all(runners);
  return results;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      db: { type: 'string', default: DEFAULT_DB_PATH },
      'out-dir': { type: 'string', default: DEFAULT_OUT_DIR },
      'trial-register': { type: 'string', default: DEFAULT_TRIAL_REGISTER_PATH },
      from: { type: 'string', default: '2022-12-01' },
      to: { type: 'string', default: '2026-12-01' },
      'update-register': { type: 'boolean', default: false },
      concurrency: { type: 'string', default: '2' },
      variants: { type: 'string', default: 'ALL' },
      resume: { type: 'boolean', default: false },
      'single-run': { type: 'string', default: '' },
    },
    strict: true,
  });

  const dbPath = String(values.db);
  const outDir = String(values['out-dir']);
  const trialRegisterPath = String(values['trial-register']);
  const fromStr = String(values.from);
  const toStr = String(values.to);
  const startMs = parseDateMs(fromStr, '2022-12-01');
  const endMs = parseDateMs(toStr, '2026-12-01');
  const shouldUpdateRegister = Boolean(values['update-register']);
  const resume = Boolean(values.resume);
  const singleRunRaw = String(values['single-run']).trim();

  if (!fs.existsSync(dbPath)) {
    throw new Error(
      `PIT_SQLITE_NOT_FOUND: ${dbPath} does not exist. ` +
        `Phase 0a requires the local 48M PIT SQLite database (strictly read-only; no rebuild).`
    );
  }

  // Worker-Modus: exakt ein (spec, preset)-Lauf isoliert im eigenen Prozess
  if (singleRunRaw) {
    const [specId, presetRaw] = singleRunRaw.split(':');
    const spec = RUN_SPECS.find((s) => s.id === specId);
    const preset = PRESETS.find((p) => p === presetRaw);
    if (!spec || !preset) {
      throw new Error(`INVALID_SINGLE_RUN: "${singleRunRaw}". Expected <specId>:<C1_VIP0_BASE|C2_POST_CASCADE>`);
    }
    const t0 = Date.now();
    const db = openReadOnlyPitSqlite(dbPath);
    let data: LoadedPitMarketData;
    try {
      data = loadPitMarketDataFromReadOnlyDb(db, startMs, endMs);
    } finally {
      db.close();
    }
    console.log(
      `[Phase 0a Worker] Started ${spec.id} (${preset}) | ${data.symbols.length} symbols / ${data.pitSchedule.months.length}m`
    );
    const metrics = await executeSingleRun({ spec, preset, data, outDir });
    const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(1));
    const cachePath = getSingleRunCachePath(outDir, spec.id, preset);
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const payload: CachedSingleRunResult = {
      specId: spec.id,
      preset,
      from: fromStr,
      to: toStr,
      elapsedSec,
      metrics,
    };
    fs.writeFileSync(cachePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    console.log(
      `[Phase 0a Worker] Done ${spec.id} (${preset}) in ${elapsedSec}s: n=${metrics.n_trades}, eq=$${metrics.final_eq_usd}, ` +
        `netPortR=${metrics.net_portfolio_r}, PF=${metrics.pf}, Sharpe=${metrics.sharpe_daily}, ` +
        `hacT=${metrics.hac_t}, G5(b5)=${metrics.g5_mc_b5_pct}%, DD=${metrics.max_dd_intrabar_pct}%`
    );
    return;
  }

  // Orchestrator-Modus
  const concurrency = parseConcurrency(String(values.concurrency));
  const targetH3Specs = parseTargetH3Specs(String(values.variants));
  const isFullSuite = targetH3Specs.length === RUN_SPECS.slice(1).length;
  if (shouldUpdateRegister && !isFullSuite) {
    throw new Error(
      `INVALID_ARGS: --update-register requires --variants=ALL (all 4 H3 variants) to prevent partial register updates.`
    );
  }

  const suiteT0 = Date.now();
  console.log(
    `[Phase 0a] Orchestrator start | db=${dbPath} | window=${fromStr}..${toStr} | concurrency=${concurrency} | resume=${resume} | h3Variants=${targetH3Specs.map((s) => s.id).join(',')}`
  );

  const runs: Record<string, Record<P0APresetKey, P0ARunMetrics>> = {};
  const controlParity = {} as Record<P0APresetKey, ControlParityCheckResult>;

  const runJob = async (spec: RunSpec, preset: P0APresetKey): Promise<CachedSingleRunResult> => {
    if (resume) {
      const cached = tryLoadCachedRun({ outDir, spec, preset, fromStr, toStr });
      if (cached) {
        console.log(`[Phase 0a] Reusing cached ${spec.id} (${preset}) [n=${cached.metrics.n_trades}, eq=$${cached.metrics.final_eq_usd}]`);
        return cached;
      }
    }
    return spawnSingleRunWorker({ dbPath, outDir, fromStr, toStr, spec, preset });
  };

  // Stufe 1: Pflicht-Regressionsgate LEGACY_CONTROL_700 (C1 & C2 parallel)
  const legacySpec = RUN_SPECS[0];
  runs[legacySpec.id] = {} as Record<P0APresetKey, P0ARunMetrics>;
  const legacyResults = await runWithConcurrency(
    PRESETS.map((preset) => ({ spec: legacySpec, preset })),
    Math.min(concurrency, PRESETS.length),
    ({ spec, preset }) => runJob(spec, preset)
  );

  for (const res of legacyResults) {
    runs[legacySpec.id][res.preset] = res.metrics;
    const parity = evaluateLegacyControlParity(res.preset, res.metrics);
    controlParity[res.preset] = parity;
    console.log(
      `[Phase 0a] Control Parity (${res.preset}): trades=${parity.actualTrades} (ref ${parity.refTrades}, Δ=${parity.deltaTrades}), ` +
        `netR=${parity.actualNetR} (ref ${parity.refNetR}, Δ=${parity.deltaNetR}), ` +
        `finalEq=$${parity.actualFinalEqUsd} (ref $${parity.refFinalEqUsd}) -> ${parity.passed ? 'PASS' : 'FAIL'}`
    );
    if (!parity.passed) {
      throw new Error(
        `CONTROL_PARITY_FAIL [${res.preset}]: Δtrades=${parity.deltaTrades} (max 1), ΔnetR=${parity.deltaNetR} (max 0.5). Aborting before H3 runs.`
      );
    }
  }

  // Stufe 2: H3_EQUAL_RISK & H3_VOL_PARITY parallel im Worker-Pool
  const h3Jobs: Array<{ spec: RunSpec; preset: P0APresetKey }> = [];
  for (const spec of targetH3Specs) {
    runs[spec.id] = {} as Record<P0APresetKey, P0ARunMetrics>;
    for (const preset of PRESETS) {
      h3Jobs.push({ spec, preset });
    }
  }

  const h3Results = await runWithConcurrency(h3Jobs, concurrency, ({ spec, preset }) =>
    runJob(spec, preset)
  );
  for (const res of h3Results) {
    runs[res.specId][res.preset] = res.metrics;
  }

  fs.mkdirSync(outDir, { recursive: true });
  const summaryPath = path.join(outDir, 'p0a_h3_summary.json');
  const summaryPayload = {
    generated_at_utc: new Date().toISOString(),
    elapsed_total_sec: Number(((Date.now() - suiteT0) / 1000).toFixed(1)),
    db_path: dbPath,
    window_start_iso: new Date(startMs).toISOString(),
    window_end_iso: new Date(endMs).toISOString(),
    partial_suite: !isFullSuite,
    g5_bootstrap: {
      seed: 42,
      iterations: 10_000,
      horizon_days: 365,
      blocks: [5, 30],
    },
    control_parity: controlParity,
    runs,
  };
  fs.writeFileSync(summaryPath, `${JSON.stringify(summaryPayload, null, 2)}\n`, 'utf8');
  console.log(
    `[Phase 0a] Summary written to ${summaryPath} (total ${summaryPayload.elapsed_total_sec}s)`
  );

  if (shouldUpdateRegister) {
    updateTrialRegisterP0A({
      trialRegisterPath,
      controlParity,
      runs,
    });
    console.log(
      `[Phase 0a] Updated P0A_K2_H3_RISK_PARITY_BASELINE -> COMPLETED in ${trialRegisterPath}`
    );
  }
}

main().catch((err) => {
  console.error('[Phase 0a] FATAL:', err instanceof Error ? err.message : err);
  process.exit(1);
});
