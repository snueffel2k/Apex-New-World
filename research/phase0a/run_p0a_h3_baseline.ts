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

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      db: { type: 'string', default: DEFAULT_DB_PATH },
      'out-dir': { type: 'string', default: DEFAULT_OUT_DIR },
      'trial-register': { type: 'string', default: DEFAULT_TRIAL_REGISTER_PATH },
      from: { type: 'string', default: '2022-12-01' },
      to: { type: 'string', default: '2026-12-01' },
      'update-register': { type: 'boolean', default: false },
    },
    strict: true,
  });

  const dbPath = String(values.db);
  const outDir = String(values['out-dir']);
  const trialRegisterPath = String(values['trial-register']);
  const startMs = parseDateMs(String(values.from), '2022-12-01');
  const endMs = parseDateMs(String(values.to), '2026-12-01');
  const shouldUpdateRegister = Boolean(values['update-register']);

  if (!fs.existsSync(dbPath)) {
    throw new Error(
      `PIT_SQLITE_NOT_FOUND: ${dbPath} does not exist. ` +
        `Phase 0a requires the local 48M PIT SQLite database (strictly read-only; no rebuild).`
    );
  }

  console.log(`[Phase 0a] Opening ${dbPath} strictly read-only...`);
  const db = openReadOnlyPitSqlite(dbPath);
  let data: LoadedPitMarketData;
  try {
    data = loadPitMarketDataFromReadOnlyDb(db, startMs, endMs);
  } finally {
    db.close();
  }
  console.log(
    `[Phase 0a] Loaded ${data.symbols.length} PIT symbols across ${data.pitSchedule.months.length} months.`
  );

  const runs: Record<string, Record<P0APresetKey, P0ARunMetrics>> = {};
  const controlParity = {} as Record<P0APresetKey, ControlParityCheckResult>;

  // 1. Mandatory LEGACY_CONTROL regression gate first!
  const legacySpec = RUN_SPECS[0];
  runs[legacySpec.id] = {} as Record<P0APresetKey, P0ARunMetrics>;
  for (const preset of PRESETS) {
    console.log(`[Phase 0a] Running ${legacySpec.id} (${preset})...`);
    const metrics = await executeSingleRun({ spec: legacySpec, preset, data, outDir });
    runs[legacySpec.id][preset] = metrics;

    const parity = evaluateLegacyControlParity(preset, metrics);
    controlParity[preset] = parity;
    console.log(
      `[Phase 0a] Control Parity (${preset}): trades=${parity.actualTrades} (ref ${parity.refTrades}, Δ=${parity.deltaTrades}), ` +
        `netR=${parity.actualNetR} (ref ${parity.refNetR}, Δ=${parity.deltaNetR}), ` +
        `finalEq=$${parity.actualFinalEqUsd} (ref $${parity.refFinalEqUsd}) -> ${parity.passed ? 'PASS' : 'FAIL'}`
    );
    if (!parity.passed) {
      throw new Error(
        `CONTROL_PARITY_FAIL [${preset}]: Δtrades=${parity.deltaTrades} (max 1), ΔnetR=${parity.deltaNetR} (max 0.5). Aborting before H3 runs.`
      );
    }
  }

  // 2. H3_EQUAL_RISK & H3_VOL_PARITY ($700 and $1500)
  for (const spec of RUN_SPECS.slice(1)) {
    runs[spec.id] = {} as Record<P0APresetKey, P0ARunMetrics>;
    for (const preset of PRESETS) {
      console.log(`[Phase 0a] Running ${spec.id} (${preset})...`);
      const metrics = await executeSingleRun({ spec, preset, data, outDir });
      runs[spec.id][preset] = metrics;
      console.log(
        `[Phase 0a] ${spec.id} (${preset}): n=${metrics.n_trades}, eq=$${metrics.final_eq_usd}, ` +
          `netPortR=${metrics.net_portfolio_r}, PF=${metrics.pf}, Sharpe=${metrics.sharpe_daily}, ` +
          `hacT=${metrics.hac_t}, G5(b5)=${metrics.g5_mc_b5_pct}%, DD=${metrics.max_dd_intrabar_pct}%`
      );
    }
  }

  fs.mkdirSync(outDir, { recursive: true });
  const summaryPath = path.join(outDir, 'p0a_h3_summary.json');
  const summaryPayload = {
    generated_at_utc: new Date().toISOString(),
    db_path: dbPath,
    window_start_iso: new Date(startMs).toISOString(),
    window_end_iso: new Date(endMs).toISOString(),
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
  console.log(`[Phase 0a] Summary written to ${summaryPath}`);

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
