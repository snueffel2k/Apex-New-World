import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { evaluateDiscoveryGates1500, loadP0ADailyDump } from './lib/metrics.ts';
import {
  assertDiscoveryPreconditions,
  assertHoldoutLock,
  buildCausalMonthlyPitSchedule,
  DEFAULT_PREREGISTRATION_PATH,
  loadFundingBounded,
  loadInstruments,
  loadKlinesBounded,
  openReadOnlyPitDb,
  recordPhase3DiscoveryConsumption,
  runDryRunSchema,
  verifyPitDatabaseSchema,
} from './lib/pitLoader.ts';
import { runStrategySimulation } from './lib/strategies.ts';
import {
  DAY_MS,
  DISCOVERY_END_MS,
  DISCOVERY_START_MS,
  type Bar1h,
  type CostPresetId,
  type DiscoveryGateEvaluation,
  type EntryFillMode,
  type FundingEvent,
  type P0ADailyDump,
  type RunMetrics,
  type StrategyId,
} from './lib/types.ts';

export { evaluateDiscoveryGates1500, loadP0ADailyDump };

const DEFAULT_DB_PATH = path.join('data', 'research_pit_48m.sqlite');
const DEFAULT_TRIAL_REGISTER_PATH = path.join('docs', 'research', 'trial_register.json');
const DEFAULT_OUT_DIR = path.join('artifacts', 'phase3');

const ALL_STRATEGIES: readonly StrategyId[] = [
  'S2A_DONCHIAN20_LONG_V1',
  'S2B_NEGFUND_SQUEEZE_V1',
];

const INITIAL_EQUITIES = [1500, 700] as const;
const COST_PRESETS: readonly CostPresetId[] = ['T1_VIP0_BASE', 'T2_STRESS_CASCADE'];

export function resolveTargetStrategies(rawStrategy: string): StrategyId[] {
  const norm = rawStrategy.trim().toUpperCase();
  if (norm === 'ALL') return [...ALL_STRATEGIES];
  if (norm === 'S2A' || norm === 'S2-A' || norm === 'S2A_DONCHIAN20_LONG_V1') {
    return ['S2A_DONCHIAN20_LONG_V1'];
  }
  if (norm === 'S2B' || norm === 'S2-B' || norm === 'S2B_NEGFUND_SQUEEZE_V1') {
    return ['S2B_NEGFUND_SQUEEZE_V1'];
  }
  throw new Error(
    `Invalid --strategy="${rawStrategy}". Expected S2A | S2B | ALL.`
  );
}

function main(): void {
  const { values } = parseArgs({
    options: {
      'dry-run-schema': { type: 'boolean', default: false },
      'execute-discovery': { type: 'boolean', default: false },
      'unlock-holdout': { type: 'boolean', default: false },
      strategy: { type: 'string', default: 'ALL' },
      'p0a-daily-c1': { type: 'string' },
      'p0a-daily-c2': { type: 'string' },
      db: { type: 'string', default: DEFAULT_DB_PATH },
      'trial-register': { type: 'string', default: DEFAULT_TRIAL_REGISTER_PATH },
      preregistration: { type: 'string', default: DEFAULT_PREREGISTRATION_PATH },
      'out-dir': { type: 'string', default: DEFAULT_OUT_DIR },
      'end-iso': { type: 'string' },
    },
    strict: true,
  });

  const isDryRun = Boolean(values['dry-run-schema']);
  const isExecute = Boolean(values['execute-discovery']);
  if (!isDryRun && !isExecute) {
    throw new Error(
      'Specify exactly one mode: --dry-run-schema OR --execute-discovery'
    );
  }
  if (isDryRun && isExecute) {
    throw new Error('Cannot combine --dry-run-schema and --execute-discovery');
  }

  const dbPath = String(values.db);
  const trialRegisterPath = String(values['trial-register']);
  const preregistrationPath = String(values.preregistration);
  const outDir = String(values['out-dir']);
  const unlockHoldout = Boolean(values['unlock-holdout']);
  const targetStrategies = resolveTargetStrategies(String(values.strategy));

  const startMs = DISCOVERY_START_MS;
  const endMs = values['end-iso'] ? Date.parse(values['end-iso']) : DISCOVERY_END_MS;
  if (!Number.isFinite(endMs) || endMs < startMs) {
    throw new Error(`Invalid --end-iso: ${values['end-iso']}`);
  }

  // Hard Holdout Lock before opening DB or reading any rows
  assertHoldoutLock({
    endMs,
    unlockHoldout,
    trialRegisterPath,
    trialIds: targetStrategies,
  });

  // P0-04: Fail-closed spec_sha256 & k_eff budget verification before --execute-discovery
  if (isExecute) {
    assertDiscoveryPreconditions({
      trialRegisterPath,
      preregistrationPath,
      trialIds: targetStrategies,
      requireBudget: !unlockHoldout,
    });
  }

  const db = openReadOnlyPitDb(dbPath);
  try {
    if (isDryRun) {
      const report = runDryRunSchema(db, { dbPath, startMs, endMs });
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    // --execute-discovery
    verifyPitDatabaseSchema(db);
    const maxAllowedTsMs = unlockHoldout ? endMs : DISCOVERY_END_MS;
    const instruments = loadInstruments(db);
    const pitSchedule = buildCausalMonthlyPitSchedule(db, {
      startMs,
      endMs,
      maxAllowedTsMs,
    });

    const bars1hBySymbol = new Map<string, Bar1h[]>();
    const fundingBySymbol = new Map<string, FundingEvent[]>();

    for (const sym of pitSchedule.top30SymbolsAllMonths) {
      const bars = loadKlinesBounded(db, sym, '1h', startMs, endMs, maxAllowedTsMs);
      if (bars.length > 0) {
        bars1hBySymbol.set(sym, bars);
      }
      const fund = loadFundingBounded(db, sym, startMs - DAY_MS, endMs, maxAllowedTsMs);
      fundingBySymbol.set(sym, fund);
    }

    const p0aC1 = loadP0ADailyDump(values['p0a-daily-c1']);
    const p0aC2 = loadP0ADailyDump(values['p0a-daily-c2']);

    fs.mkdirSync(outDir, { recursive: true });

    const summaryRuns: Record<string, Record<string, RunMetrics>> = {};
    const gatesByStrategy: Record<string, DiscoveryGateEvaluation> = {};

    for (const strategyId of targetStrategies) {
      summaryRuns[strategyId] = {};
      const runConfigs: Array<{
        key: string;
        equity: number;
        preset: CostPresetId;
        fillMode: EntryFillMode;
        p0a: P0ADailyDump | null;
      }> = [];

      for (const eq of INITIAL_EQUITIES) {
        for (const preset of COST_PRESETS) {
          runConfigs.push({
            key: `${preset}_${eq}_OPEN`,
            equity: eq,
            preset,
            fillMode: 'OPEN',
            p0a: preset === 'T1_VIP0_BASE' ? p0aC1 : p0aC2,
          });
        }
      }
      // Post-Discovery-Drift-Diagnose (not a strategy parameter)
      runConfigs.push({
        key: 'T1_VIP0_BASE_1500_DRIFT_MID_OH',
        equity: 1500,
        preset: 'T1_VIP0_BASE',
        fillMode: 'DRIFT_MID_OH',
        p0a: p0aC1,
      });

      for (const cfg of runConfigs) {
        const res = runStrategySimulation({
          strategyId,
          costPreset: cfg.preset,
          entryFillMode: cfg.fillMode,
          initialEquityUsd: cfg.equity,
          startMs,
          endMs,
          bars1hBySymbol,
          fundingBySymbol,
          specsBySymbol: instruments,
          pitRankByMonth: pitSchedule.rankByMonth,
          p0aDump: cfg.p0a,
        });
        summaryRuns[strategyId][cfg.key] = res.metrics;

        const detailPath = path.join(outDir, `${strategyId}_${cfg.key}.json`);
        fs.writeFileSync(
          detailPath,
          JSON.stringify(
            {
              generated_at_utc: new Date().toISOString(),
              metrics: res.metrics,
              trades: res.trades,
              daily_series: res.dailySeries,
            },
            null,
            2
          )
        );
      }

      gatesByStrategy[strategyId] = evaluateDiscoveryGates1500(
        summaryRuns[strategyId]['T1_VIP0_BASE_1500_OPEN'],
        summaryRuns[strategyId]['T2_STRESS_CASCADE_1500_OPEN']
      );
    }

    // P0-04: Record consumed Phase 3 discovery trials in trial_register.json
    let kEffConsumedAfter: number | null = null;
    if (!unlockHoldout) {
      kEffConsumedAfter = recordPhase3DiscoveryConsumption({
        trialRegisterPath,
        trialIds: targetStrategies,
      });
    }

    const reportPath = path.join(outDir, 'phase3_discovery_summary.json');
    const summaryPayload = {
      generated_at_utc: new Date().toISOString(),
      window_start_iso: new Date(startMs).toISOString(),
      window_end_iso: new Date(endMs).toISOString(),
      strategies: targetStrategies,
      holdout_unlocked: unlockHoldout,
      k_eff_phase3_consumed_after: kEffConsumedAfter,
      runs: summaryRuns,
      discovery_gates_1500: gatesByStrategy,
    };
    fs.writeFileSync(reportPath, JSON.stringify(summaryPayload, null, 2));
    console.log(`Discovery summary written to ${reportPath}`);
  } finally {
    db.close();
  }
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  main();
}
