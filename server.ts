import 'dotenv/config';
import type { Server } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type {
  ExecutionMode,
  RuntimeConfig,
} from './src/shared/types.ts';
import {
  isLiveExecutionPermitted,
  loadRuntimeConfigFromEnv,
  mergeRuntimeConfigOverrides,
  resolveBybitEnvironment,
} from './src/server/config/runtimeConfig.ts';
import { SqliteStoreV7 } from './src/server/db/sqliteStoreV7.ts';
import { BybitV5Client } from './src/server/execution/bybitV5Client.ts';
import { ExecutionEngineV7 } from './src/server/execution/executionEngineV7.ts';
import { HeartbeatPinger } from './src/server/execution/heartbeatPinger.ts';
import { hasPathTraversal } from './src/server/execution/ownerPinAuth.ts';
import { ReconcilerWatchdog, sendNtfyNotification } from './src/server/execution/reconcilerWatchdog.ts';
import { BearPennantRadarService } from './src/server/radar/bearPennantRadar.ts';
import { createApiRouter } from './src/server/routes/apiRoutes.ts';

export interface ApexV7ServerOptions {
  dbPath?: string;
  client?: BybitV5Client;
  enableFrontend?: boolean;
  startWatchdog?: boolean;
  runInitialScan?: boolean;
  getOwnerPin?: () => string | undefined;
  getVaultSecret?: () => string | undefined;
  getTotpSecret?: () => string | undefined;
  env?: Record<string, string | undefined>;
}

export interface ApexV7ServerInstance {
  app: Express;
  store: SqliteStoreV7;
  client: BybitV5Client;
  engine: ExecutionEngineV7;
  watchdog: ReconcilerWatchdog;
  radar: BearPennantRadarService;
  heartbeat: HeartbeatPinger;
  getConfig: () => RuntimeConfig;
  setConfig: (next: RuntimeConfig) => void;
  start: (port?: number) => Promise<Server>;
  shutdown: () => Promise<void>;
}

export async function createApexV7Server(
  options: ApexV7ServerOptions = {}
): Promise<ApexV7ServerInstance> {
  const env = options.env ?? process.env;
  const bybitEnvironment = resolveBybitEnvironment(env);
  const envConfig = loadRuntimeConfigFromEnv(env);
  const livePermitted = isLiveExecutionPermitted(env);

  const store = new SqliteStoreV7(options.dbPath ?? env.SQLITE_DB_PATH ?? 'data/apex_v7.sqlite');
  const savedOverrides = store.getRuntimeConfigOverrides(bybitEnvironment);
  if (bybitEnvironment === 'MAINNET' && savedOverrides === null) {
    const legacyUnscoped = store.getKv<Partial<RuntimeConfig>>('runtime_config_overrides');
    if (legacyUnscoped && legacyUnscoped.bybitEnvironment !== 'MAINNET') {
      console.warn(
        '[Apex v7] INV_09 fail-closed: Ignored legacy unscoped runtime_config_overrides when booting MAINNET (requires explicit runtime_config_overrides:MAINNET).'
      );
    }
  }

  const merged = mergeRuntimeConfigOverrides(envConfig, savedOverrides, {
    preserveBaseSleeveEntryOrderTypes: true,
  });
  const effectiveMode: ExecutionMode =
    merged.executionMode === 'AUTO_LIVE' && livePermitted ? 'AUTO_LIVE' : 'SHADOW';

  if (merged.executionMode === 'AUTO_LIVE' && !livePermitted) {
    console.warn(
      '[Apex v7] Saved override requested AUTO_LIVE, but live execution is not permitted (requires NODE_ENV=production or ALLOW_DEV_LIVE_TRADING=true). Forcing SHADOW.'
    );
  }

  let runtimeConfig: RuntimeConfig = {
    ...merged,
    executionMode: effectiveMode,
    allowDevLiveTrading: envConfig.allowDevLiveTrading,
    liveExecutionPermitted: livePermitted,
    bybitEnvironment,
    bybitTestnet: bybitEnvironment === 'TESTNET',
    useUtaTotalEquity: envConfig.useUtaTotalEquity,
  };

  const getConfig = (): RuntimeConfig => runtimeConfig;
  const setConfig = (next: RuntimeConfig): void => {
    runtimeConfig = next;
  };

  const client =
    options.client ??
    new BybitV5Client({
      apiKey: env.BYBIT_API_KEY,
      apiSecret: env.BYBIT_API_SECRET,
      environment: bybitEnvironment,
      testnet: bybitEnvironment === 'TESTNET',
      useUtaTotalEquity: envConfig.useUtaTotalEquity,
    });

  const engine = new ExecutionEngineV7({
    store,
    client,
    getConfig,
    onAlert: (alertParams) => {
      void sendNtfyNotification(alertParams);
    },
  });
  const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig });
  engine.setOnExchangeWrite(() => watchdog.invalidateLiveSnapshot());
  const radar = new BearPennantRadarService({
    store,
    client,
    getConfig,
    env,
    onAlert: sendNtfyNotification,
  });
  const heartbeat = new HeartbeatPinger({
    url: env.HEARTBEAT_URL,
    intervalSec: env.HEARTBEAT_INTERVAL_SEC,
    healthCheck: () => store.ping() && watchdog.isHealthy(),
  });

  const app = express();
  app.disable('x-powered-by');
  const trustProxyRaw = env.TRUST_PROXY?.trim();
  const trustProxyLower = trustProxyRaw?.toLowerCase();
  if (trustProxyLower === 'false' || trustProxyRaw === '0') {
    app.set('trust proxy', false);
  } else if (trustProxyLower === 'true') {
    // [P1-CE-01] Express interprets string 'true' as an IP/subnet and crashes proxy-addr!
    app.set('trust proxy', true);
  } else if (trustProxyRaw && /^\d+$/.test(trustProxyRaw)) {
    app.set('trust proxy', Number(trustProxyRaw));
  } else if (trustProxyRaw) {
    app.set('trust proxy', trustProxyRaw);
  } else {
    app.set('trust proxy', 'loopback');
  }

  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });

  app.use(express.json({ limit: '1mb' }));

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (hasPathTraversal(req.originalUrl || req.url)) {
      res.status(400).json({ ok: false, error: 'Invalid path' });
      return;
    }
    next();
  });

  app.use(
    '/api',
    createApiRouter({
      store,
      client,
      engine,
      watchdog,
      radar,
      getConfig,
      setConfig,
      getOwnerPin: options.getOwnerPin ?? (() => env.OWNER_PIN),
      getVaultSecret: options.getVaultSecret ?? (() => env.APEX_VAULT_SECRET),
      getTotpSecret: options.getTotpSecret ?? (() => env.OWNER_TOTP_SECRET),
      requireAuthForReads: String(env.REQUIRE_AUTH_FOR_READS ?? '').trim().toLowerCase() === 'true',
      k13fSqliteDbPath: (env.K13F_SQLITE_DB_PATH ?? 'data/k13f_sidecar.sqlite').trim() || 'data/k13f_sidecar.sqlite',
      k13fStatusJsonPath: (env.K13F_STATUS_JSON_PATH ?? 'data/k13f_status.json').trim() || 'data/k13f_status.json',
      k13fMinFreeUsdtPct: (() => {
        const raw = env.K13F_MIN_FREE_USDT_PCT?.trim();
        if (!raw) return 35;
        const parsed = Number(raw);
        return Number.isFinite(parsed) && parsed >= 0 && parsed <= 95 ? parsed : 35;
      })(),
    })
  );

  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ ok: false, error: 'API endpoint not found' });
  });

  let viteCloser: (() => Promise<void>) | null = null;
  if (options.enableFrontend !== false) {
    if (env.NODE_ENV === 'production') {
      const distDir = path.resolve(import.meta.dirname, 'dist');
      app.use(express.static(distDir));
      app.get('*', (_req: Request, res: Response) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    } else {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
      viteCloser = () => vite.close();
    }
  }

  // Express JSON error handler (catches malformed JSON payloads cleanly)
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const statusCode =
      typeof err === 'object' &&
      err !== null &&
      'status' in err &&
      typeof (err as { status: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 500;
    const message = err instanceof Error ? err.message : 'Internal server error';
    if (req.originalUrl.startsWith('/api')) {
      res.status(statusCode).json({ ok: false, error: message });
      return;
    }
    res.status(statusCode).send(message);
  });

  let httpServer: Server | null = null;
  let shutdownPromise: Promise<void> | null = null;
  let shuttingDown = false;
  let radarStaggerTimer: ReturnType<typeof setTimeout> | null = null;
  let specRefreshTimer: ReturnType<typeof setInterval> | null = null;
  let pitPrewarmTimer: ReturnType<typeof setInterval> | null = null;
  let lastPrewarmDayBucket = -1;

  const start = async (port = Number(env.PORT ?? 3000)): Promise<Server> => {
    if (options.startWatchdog !== false) {
      // [P1-CE-02] Batch-warm live instrument specs (tickSize/qtyStep/maxLeverage/deliveryTimeMs) on boot
      void engine.warmInstrumentSpecs({ notifyOpenExposure: true }).catch((err) => {
        console.warn('[Apex v8.0] Boot instrument spec warm-up warning:', err);
      });
      // [M-18] Warm or verify monthly causal PIT-40 universe snapshot on boot (non-blocking, idempotent within month)
      void engine.refreshMonthlyPitUniverse().catch((err) => {
        console.warn('[Apex v8.0] Boot PIT-40 universe refresh warning:', err);
      });
      specRefreshTimer = setInterval(() => {
        if (shuttingDown) return;
        void engine.warmInstrumentSpecs({ notifyOpenExposure: true }).catch((err) => {
          console.warn('[Apex v8.0] 24h instrument spec refresh warning:', err);
        });
      }, 24 * 3_600_000);
      specRefreshTimer.unref?.();

      // [OPT-06A] Check every minute for 23:55 UTC pre-warm of 29 closed 1D turnovers (strictly 30d Zero-Drift)
      // and monthly UTC rollover refresh of the causal PIT-40 universe (M-18).
      let lastPitMonthKey = `${new Date().getUTCFullYear()}-${String(new Date().getUTCMonth() + 1).padStart(2, '0')}`;
      pitPrewarmTimer = setInterval(() => {
        if (shuttingDown) return;
        const now = new Date();
        const utcHour = now.getUTCHours();
        const utcMin = now.getUTCMinutes();
        const dayBucket = Math.floor(now.getTime() / 86_400_000);
        const curMonthKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
        if (curMonthKey !== lastPitMonthKey) {
          lastPitMonthKey = curMonthKey;
          void engine.refreshMonthlyPitUniverse(now.getTime()).catch((err) => {
            console.warn('[Apex v8.0] Monthly PIT-40 rollover refresh warning:', err);
          });
        }
        if (utcHour === 23 && utcMin >= 55 && dayBucket !== lastPrewarmDayBucket) {
          lastPrewarmDayBucket = dayBucket;
          void engine
            .prewarmPitRankDailyTurnovers(now.getTime())
            .catch((err) => {
              console.warn('[Apex v8.0] 23:55 UTC PIT pre-warm warning:', err);
            });
        }
      }, 60_000);
      pitPrewarmTimer.unref?.();

      watchdog.start({
        reconcileIntervalMs: 30_000,
        onHourlyScan: async () => {
          await watchdog.reconcileOnce().catch((err) => {
            console.warn('[Apex v8.0] Pre-scan reconcile warning:', err);
          });
          // [M-18] Zero-cost no-op inside current month; ensures fresh monthly PIT-40 before 00:00 UTC on 1st of month
          await engine.refreshMonthlyPitUniverse().catch((err) => {
            console.warn('[Apex v8.0] Pre-scan PIT-40 refresh warning:', err);
          });
          await engine.runHourlyScanCycle();
          if (radarStaggerTimer) clearTimeout(radarStaggerTimer);
          radarStaggerTimer = setTimeout(() => {
            radarStaggerTimer = null;
            if (shuttingDown) return;
            void radar.runScanCycle().catch((err) => {
              console.warn('[Apex Radar] Background 4h pennant scan warning:', err);
            });
          }, 45_000);
          radarStaggerTimer.unref?.();
        },
      });

      // Sync Bybit server clock and run initial reconcile before starting dead-man's-switch heartbeat
      void (async () => {
        await client.syncServerTime().catch((err) => {
          console.warn('[Apex v8.0] Boot server-time sync warning:', err);
        });
        if (!shuttingDown) {
          await watchdog.reconcileOnce().catch((err) => {
            console.warn('[Apex v8.0] Boot reconcile warning:', err);
          });
        }
        if (!shuttingDown) {
          heartbeat.start();
        }
      })();
    }

    if (options.runInitialScan ?? env.RUN_INITIAL_SCAN === 'true') {
      void engine.runHourlyScanCycle().catch((err) => {
        console.error('[Apex v8.0] Initial scan error:', err);
      });
      void radar.runScanCycle().catch((err) => {
        console.warn('[Apex Radar] Initial scan warning:', err);
      });
    }

    return new Promise((resolve) => {
      httpServer = app.listen(port, '0.0.0.0', () => {
        console.log(
          `[Apex v8.0-LEAN] Pure Quant listening on http://0.0.0.0:${port} (env=${runtimeConfig.bybitEnvironment}, mode=${runtimeConfig.executionMode}, equitySource=${runtimeConfig.useUtaTotalEquity ? 'UTA_TOTAL_EQUITY' : 'USDT_COIN_EQUITY'}, pit40=${runtimeConfig.pitUniverseRotationEnabled}, breadth=${runtimeConfig.breadthMode}, s4b=${runtimeConfig.s4bEnabled}, s4bAllowLong=${runtimeConfig.s4bAllowLong}, s4bTtlMin=${Math.round(runtimeConfig.s4bLimitTtlMs / 60_000)}, s4bRollover=${runtimeConfig.s4bRolloverEnabled}, s4bPrio=${runtimeConfig.s4bPriorityAt00Utc}, dynFundingVeto=${runtimeConfig.dynamicFundingSqueezeVetoEnabled}, e1MaxPitRank=${runtimeConfig.e1MaxPitRank}, chandelier=${runtimeConfig.chandelierMode}, risk=${runtimeConfig.riskPct}%/${runtimeConfig.s4bRiskPct}%, invVol=${runtimeConfig.inverseVolEnabled}, cppi=${runtimeConfig.cppiMode})`
        );
        resolve(httpServer as Server);
      });
    });
  };

  // [P1-LF-06] Graceful SIGTERM/SIGINT drain: stop scheduling new cycles, close HTTP, wait for in-flight
  // scan/reconcile/radar work (up to 15s), then checkpoint & close SQLite cleanly.
  const shutdown = async (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      heartbeat.stop();
      if (radarStaggerTimer) {
        clearTimeout(radarStaggerTimer);
        radarStaggerTimer = null;
      }
      if (specRefreshTimer) {
        clearInterval(specRefreshTimer);
        specRefreshTimer = null;
      }
      if (pitPrewarmTimer) {
        clearInterval(pitPrewarmTimer);
        pitPrewarmTimer = null;
      }
      engine.beginShutdown();
      watchdog.stop();
      if (viteCloser) {
        await viteCloser();
        viteCloser = null;
      }
      if (httpServer) {
        const srvToClose = httpServer;
        httpServer = null;
        srvToClose.closeIdleConnections?.();
        let closeTimer: ReturnType<typeof setTimeout> | null = null;
        await Promise.race([
          new Promise<void>((resolve) => srvToClose.close(() => resolve())),
          new Promise<void>((resolve) => {
            closeTimer = setTimeout(() => {
              srvToClose.closeAllConnections?.();
              resolve();
            }, 10_000);
          }),
        ]);
        if (closeTimer) clearTimeout(closeTimer);
      }
      const [watchdogIdle, engineIdle, radarIdle] = await Promise.all([
        watchdog.waitForIdle(15_000),
        engine.waitForIdle(15_000),
        radar.waitForIdle(10_000),
      ]);
      if (!watchdogIdle || !engineIdle || !radarIdle) {
        console.warn(
          `[Apex v7.2] Graceful drain timed out (watchdogIdle=${watchdogIdle}, engineIdle=${engineIdle}, radarIdle=${radarIdle}); closing SQLite.`
        );
      }
      store.close();
    })();
    return shutdownPromise;
  };

  return { app, store, client, engine, watchdog, radar, heartbeat, getConfig, setConfig, start, shutdown };
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution && process.env.APEX_V7_NO_LISTEN !== '1') {
  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.stack ?? reason.message : String(reason);
    console.error('[Apex v7] Unhandled promise rejection (process kept alive):', msg);
    void sendNtfyNotification({
      title: 'Apex v7 UnhandledRejection',
      message: msg.slice(0, 500),
      priority: 'high',
      tags: ['warning'],
    });
  });

  const instance = await createApexV7Server();
  await instance.start();

  let shuttingDownSignal = false;
  const handleSignal = (sig: string) => {
    if (shuttingDownSignal) return;
    shuttingDownSignal = true;
    console.log(`[Apex v7] Received ${sig}, draining in-flight cycles and shutting down cleanly...`);
    void instance.shutdown().finally(() => process.exit(0));
  };
  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));
}
