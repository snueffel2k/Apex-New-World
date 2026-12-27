import 'dotenv/config';
import { loadRuntimeConfigFromEnv, resolveBybitEnvironment } from '../src/server/config/runtimeConfig.ts';
import { openSqliteDbReadOnly } from '../src/server/db/readOnlySqlite.ts';
import { sendNtfyNotification } from '../src/server/execution/reconcilerWatchdog.ts';
import {
  buildGateScorecard,
  evaluateLiveDrift,
  formatWeeklyQuantReportText,
} from '../src/server/quant/attributionEngine.ts';
import type { ExecutionMode } from '../src/shared/types.ts';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const getArgVal = (prefix: string): string | undefined => {
    const match = argv.find((a) => a.startsWith(prefix));
    return match ? match.slice(prefix.length).trim() : undefined;
  };
  const pushNtfy = args.has('--ntfy');
  const dbPath = getArgVal('--db=') ?? process.env.SQLITE_DB_PATH ?? 'data/apex_v7.sqlite';
  const envConfig = loadRuntimeConfigFromEnv(process.env);
  const bybitEnv = resolveBybitEnvironment(process.env);

  const dbHandle = openSqliteDbReadOnly(dbPath);
  const { store } = dbHandle;
  try {
    const saved = store.getRuntimeConfigOverrides(bybitEnv);
    const explicitMode = getArgVal('--mode=')?.toUpperCase();
    const mode: ExecutionMode =
      explicitMode === 'SHADOW' || args.has('--shadow')
        ? 'SHADOW'
        : explicitMode === 'AUTO_LIVE' || args.has('--live')
          ? 'AUTO_LIVE'
          : saved?.executionMode === 'AUTO_LIVE' || saved?.executionMode === 'SHADOW'
            ? saved.executionMode
            : envConfig.executionMode;
    const explicitEnv = getArgVal('--env=')?.toUpperCase();
    const resolvedEnv =
      explicitEnv === 'DEMO' || explicitEnv === 'TESTNET' || explicitEnv === 'MAINNET'
        ? explicitEnv
        : explicitEnv === 'ALL'
          ? undefined
          : bybitEnv;
    const envScope = mode === 'AUTO_LIVE' ? resolvedEnv : undefined;

    const aggregates = store.getPhantomGateAggregates(mode, envScope);
    const gateScorecard = buildGateScorecard(aggregates);
    const missedFillStats = aggregates.reduce(
      (acc, a) => {
        if (a.gateKey === 'EXEC_POSTONLY_EXPIRED' || a.gateKey === 'EXEC_POSTONLY_REJECTED') {
          acc.closedCount += a.closedCount;
          acc.winCount += a.winCount;
          acc.sumTrueR += a.sumTrueR;
        }
        return acc;
      },
      { closedCount: 0, winCount: 0, sumTrueR: 0 }
    );
    const closedPositions = store.getClosedPositions(2_000, mode, envScope);
    const filledOrders = store.getFilledOrdersForAttribution(2_000, mode, envScope);
    const sleeveStats = store.getSleevePerfStats(mode, envScope);
    const missedFillStatsBySleeve = store.getMissedFillStatsBySleeve(mode, envScope);
    const accountingCounts = store.getAccountingCounts(mode, envScope ?? bybitEnv);

    const driftReport = evaluateLiveDrift({
      mode,
      bybitEnv: envScope,
      closedPositions,
      filledOrders,
      sleeveStats,
      accountingMatchedCount: accountingCounts.matched,
      accountingFallbackCount: accountingCounts.fallback,
      missedFillStats,
      missedFillStatsBySleeve,
    });

    const reportText = formatWeeklyQuantReportText({ driftReport, gateScorecard });
    console.log(reportText);

    if (pushNtfy) {
      const sent = await sendNtfyNotification({
        title: `Apex v7.2 Wochen-Quant-Report (${mode}${envScope ? ` · ${envScope}` : ''})`,
        message: reportText.slice(0, 3500),
        priority: driftReport.overallStatus === 'ALERT' ? 'high' : 'default',
        tags: driftReport.overallStatus === 'ALERT' ? ['warning'] : ['bar_chart'],
      });
      console.log(`\n[ntfy.sh] Push ${sent ? 'gesendet' : 'übersprungen (kein NTFY_TOPIC oder Fehler)'}.`);
    }
  } finally {
    dbHandle.cleanup();
  }
}

await main();
