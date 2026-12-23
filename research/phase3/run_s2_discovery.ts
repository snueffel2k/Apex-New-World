import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  assertHoldoutLock,
  buildCausalMonthlyPitSchedule,
  loadFundingBounded,
  loadInstruments,
  loadKlinesBounded,
  openReadOnlyPitDb,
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
  type EntryFillMode,
  type FundingEvent,
  type P0ADailyDump,
  type RunMetrics,
  type StrategyId,
} from './lib/types.ts';

const DEFAULT_DB_PATH = path.join('data', 'research_pit_48m.sqlite');
const DEFAULT_TRIAL_REGISTER_PATH = path.join('docs', 'research', 'trial_register.json');
const DEFAULT_OUT_DIR = path.join('artifacts', 'phase3');

const STRATEGIES: readonly StrategyId[] = [
  'S2A_DONCHIAN20_LONG_V1',
  'S2B_NEGFUND_SQUEEZE_V1',
];

const INITIAL_EQUITIES = [1500, 700] as const;
const COST_PRESETS: readonly CostPresetId[] = ['T1_VIP0_BASE', 'T2_STRESS_CASCADE'];

function loadP0ADailyDump(filePath: string | undefined): P0ADailyDump | null {
  if (!filePath) return null;
  if (!fs.existsSync(filePath)) {
    throw new Error(`P0A daily dump file not found: ${filePath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as
    | P0ADailyDump
    | Array<{ dayKey: string; dailyReturn: number; activeSymbols?: string[] }>;
  if (Array.isArray(parsed)) {
    return { days: parsed };
  }
  if (!parsed || !Array.isArray(parsed.days)) {
    throw new Error(`Invalid P0A daily dump format in ${filePath}: expected { days: [...] }`);
  }
  return parsed;
}

interface DiscoveryGateEvaluation {
  n_trades_ge_40: boolean;
  t1_net_r_gt_0_and_pf_ge_120: boolean;
  t2_net_r_gt_0_and_pf_ge_105: boolean;
  extop3_t1_net_r_gt_0_and_pf_ge_105: boolean;
  p0a_corr_le_025: boolean | null;
  p0a_combo_sharpe_lift_and_dd: boolean | null;
  all_evaluated_passed: boolean;
}

function evaluateDiscoveryGates1500(t1: RunMetrics, t2: RunMetrics): DiscoveryGateEvaluation {
  const nOk = t1.n_trades >= 40;
  const t1Ok = t1.net_portfolio_r > 0 && t1.pf >= 1.2;
  const t2Ok = t2.net_portfolio_r > 0 && t2.pf >= 1.05;
  const exTop3Ok = t1.exTop3.net_portfolio_r > 0 && t1.exTop3.pf >= 1.05;

  const p0a = t1.p0a_comparison;
  const corrOk = p0a !== null ? p0a.daily_correlation <= 0.25 : null;
  const comboOk =
    p0a !== null
      ? p0a.sharpe_lift >= 0.2 &&
        (p0a.combo_max_dd_pct <= p0a.p0a_max_dd_pct || p0a.combo_max_dd_pct <= 18.0)
      : null;

  const allEvaluated =
    nOk && t1Ok && t2Ok && exTop3Ok && (corrOk ?? true) && (comboOk ?? true);

  return {
    n_trades_ge_40: nOk,
    t1_net_r_gt_0_and_pf_ge_120: t1Ok,
    t2_net_r_gt_0_and_pf_ge_105: t2Ok,
    extop3_t1_net_r_gt_0_and_pf_ge_105: exTop3Ok,
    p0a_corr_le_025: corrOk,
    p0a_combo_sharpe_lift_and_dd: comboOk,
    all_evaluated_passed: allEvaluated,
  };
}

function main(): void {
  const { values } = parseArgs({
    options: {
      'dry-run-schema': { type: 'boolean', default: false },
      'execute-discovery': { type: 'boolean', default: false },
      'unlock-holdout': { type: 'boolean', default: false },
      'p0a-daily-c1': { type: 'string' },
      'p0a-daily-c2': { type: 'string' },
      db: { type: 'string', default: DEFAULT_DB_PATH },
      'trial-register': { type: 'string', default: DEFAULT_TRIAL_REGISTER_PATH },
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
  const outDir = String(values['out-dir']);
  const unlockHoldout = Boolean(values['unlock-holdout']);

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
    trialIds: STRATEGIES,
  });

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

    for (const strategyId of STRATEGIES) {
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

    const reportPath = path.join(outDir, 'phase3_discovery_summary.json');
    const summaryPayload = {
      generated_at_utc: new Date().toISOString(),
      window_start_iso: new Date(startMs).toISOString(),
      window_end_iso: new Date(endMs).toISOString(),
      holdout_unlocked: unlockHoldout,
      runs: summaryRuns,
      discovery_gates_1500: gatesByStrategy,
    };
    fs.writeFileSync(reportPath, JSON.stringify(summaryPayload, null, 2));
    console.log(`Discovery summary written to ${reportPath}`);
  } finally {
    db.close();
  }
}

main();
