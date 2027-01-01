import fs from 'node:fs';
import { BybitSpotClient } from './bybitSpotClient.ts';
import { loadK13fConfig } from './config.ts';
import { K13fNotifier } from './notifier.ts';
import { K13fSidecarRunner } from './runner.ts';
import { computeNextWednesdayRunUtcMs, K13fScheduler } from './scheduler.ts';
import { K13fSqliteStore } from './sqliteStore.ts';

if (fs.existsSync('.env')) {
  process.loadEnvFile?.('.env');
}

function parseCliArgs(argv: string[]): {
  runOnce: boolean;
  dryRun: boolean;
  showStatus: boolean;
  showHelp: boolean;
  dateOverride?: string;
} {
  let runOnce = false;
  let dryRun = false;
  let showStatus = false;
  let showHelp = false;
  let dateOverride: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--run-once') runOnce = true;
    else if (arg === '--dry-run') {
      dryRun = true;
      runOnce = true;
    } else if (arg === '--status') showStatus = true;
    else if (arg === '--help' || arg === '-h') showHelp = true;
    else if (arg === '--date' && argv[i + 1]) {
      dateOverride = argv[++i];
    } else if (arg.startsWith('--date=')) {
      dateOverride = arg.slice('--date='.length);
    }
  }

  return { runOnce, dryRun, showStatus, showHelp, dateOverride };
}

function printHelp(): void {
  console.log(`
Apex v8.0-LEAN — Isolated K13-F Weekly Spot Sidecar (BTCUSDT / XAUTUSDT / USDT)

Usage:
  npm run sidecar:k13f                          Start Wednesday 00:02 UTC scheduler daemon
  npm run sidecar:k13f -- --run-once            Execute one idempotent rebalance cycle immediately
  npm run sidecar:k13f -- --run-once --dry-run  Evaluate signal & plan without DB/order writes
  npm run sidecar:k13f -- --status              Print latest persisted status JSON & exit
  npm run sidecar:k13f -- --run-once --date YYYY-MM-DD  Override rebalance date key

Modes (K13F_MODE):
  SHADOW     (hard default) Real market data + optional read-only UTA check, simulated C1 fills (0 orders)
  DEMO_LIVE  Real Bybit V5 Spot orders against api-demo.bybit.com (requires K13F_BYBIT_API_KEY/SECRET)
  LIVE       Real Bybit V5 Spot orders (requires K13F_MODE=LIVE AND K13F_CONFIRM_LIVE=YES + Spot-Only key)
`);
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.showHelp) {
    printHelp();
    return;
  }

  const config = loadK13fConfig(process.env);
  const store = new K13fSqliteStore(config.sqliteDbPath);

  if (args.showStatus) {
    const latest = store.getLatestRebalance(config.mode);
    const ledger = store.getLocalLedger(config.mode, config.shadowEquityUsd);
    const hwm = store.getHwmEquityUsd(config.mode) ?? 0;
    console.log(
      JSON.stringify(
        {
          mode: config.mode,
          btcSymbol: config.btcSymbol,
          goldSymbol: config.goldSymbol,
          dbPath: config.sqliteDbPath,
          nextScheduledRunUtc: new Date(computeNextWednesdayRunUtcMs(Date.now())).toISOString(),
          hwmEquityUsd: hwm,
          localLedger: ledger,
          lastRebalance: latest,
        },
        null,
        2
      )
    );
    store.close();
    return;
  }

  const client = new BybitSpotClient({
    baseUrl: config.bybitBaseUrl,
    apiKey: config.bybitApiKey,
    apiSecret: config.bybitApiSecret,
    allowOrderSubmission: config.mode === 'DEMO_LIVE' || (config.mode === 'LIVE' && config.confirmLive),
  });

  const notifier = new K13fNotifier({
    ntfyTopic: config.ntfyTopic,
    ntfyBaseUrl: config.ntfyBaseUrl,
    webhookUrl: config.webhookUrl,
  });

  const runner = new K13fSidecarRunner({
    config,
    store,
    client,
    notifier,
  });

  console.log(
    `[K13-F Sidecar] Initialized mode=${config.mode} symbols=${config.btcSymbol}/${config.goldSymbol} baseUrl=${config.bybitBaseUrl} db=${config.sqliteDbPath} allowOrders=${client.allowOrderSubmission}`
  );
  if (config.usingShadowReadOnlyFallbackKey) {
    console.log('[K13-F Sidecar] SHADOW mode using read-only fallback credentials from BYBIT_API_KEY.');
  }

  if (args.runOnce) {
    try {
      const res = await runner.runOnce({
        dryRun: args.dryRun,
        rebalanceDateOverride: args.dateOverride,
      });
      if (res.outcome === 'FAILED') {
        process.exitCode = 1;
      }
    } finally {
      store.close();
    }
    return;
  }

  const scheduler = new K13fScheduler({
    catchUpWindowMinutes: config.catchUpWindowMinutes,
    onTick: async (nowMs) => {
      await runner.runOnce({ nowMs });
    },
  });

  const shutdown = (signal: string) => {
    console.log(`[K13-F Sidecar] Received ${signal} — shutting down gracefully.`);
    scheduler.stop();
    store.close();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  scheduler.start();
}

void main().catch((err) => {
  console.error(`[K13-F Sidecar] Fatal error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
