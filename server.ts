import 'dotenv/config';
import type { Server } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type {
  ChandelierMode,
  EntryOrderType,
  ExecutionMode,
  RuntimeConfig,
} from './src/shared/types.ts';
import {
  clampAdverseFundingVetoBps,
  clampHtfAdxThreshold,
  clampHtfSuperTrendFactor,
  clampRiskPct,
  clampS4bMaxSlPct,
  isLiveExecutionPermitted,
  loadRuntimeConfigFromEnv,
  normalizeCppiMode,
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
  const savedOverrides = store.getRuntimeConfigOverrides();

  const mergedRequestedMode: ExecutionMode =
    savedOverrides?.executionMode === 'AUTO_LIVE' || savedOverrides?.executionMode === 'SHADOW'
      ? savedOverrides.executionMode
      : envConfig.executionMode;
  const effectiveMode: ExecutionMode =
    mergedRequestedMode === 'AUTO_LIVE' && livePermitted ? 'AUTO_LIVE' : 'SHADOW';

  if (mergedRequestedMode === 'AUTO_LIVE' && !livePermitted) {
    console.warn(
      '[Apex v7] Saved override requested AUTO_LIVE, but live execution is not permitted (requires NODE_ENV=production or ALLOW_DEV_LIVE_TRADING=true). Forcing SHADOW.'
    );
  }

  const mergedEntryOrderType: EntryOrderType =
    savedOverrides?.entryOrderType === 'IOC_LIMIT' || savedOverrides?.entryOrderType === 'POST_ONLY'
      ? savedOverrides.entryOrderType
      : envConfig.entryOrderType;
  const mergedChandelierMode: ChandelierMode =
    savedOverrides?.chandelierMode === 'BAR_1H_MARK' ||
    savedOverrides?.chandelierMode === 'BYBIT_LASTPRICE_TICK'
      ? savedOverrides.chandelierMode
      : envConfig.chandelierMode;

  let runtimeConfig: RuntimeConfig = {
    ...envConfig,
    ...(savedOverrides ?? {}),
    executionMode: effectiveMode,
    entryOrderType: mergedEntryOrderType,
    chandelierMode: mergedChandelierMode,
    allowDevLiveTrading: envConfig.allowDevLiveTrading,
    liveExecutionPermitted: livePermitted,
    bybitEnvironment,
    bybitTestnet: bybitEnvironment === 'TESTNET',
    riskPct: clampRiskPct(
      savedOverrides?.riskPct ?? envConfig.riskPct,
      envConfig.maxRiskPct
    ),
    s4bEnabled:
      typeof savedOverrides?.s4bEnabled === 'boolean'
        ? savedOverrides.s4bEnabled
        : envConfig.s4bEnabled,
    s4bRiskPct: clampRiskPct(
      savedOverrides?.s4bRiskPct ?? envConfig.s4bRiskPct,
      envConfig.maxRiskPct
    ),
    inverseVolEnabled:
      typeof savedOverrides?.inverseVolEnabled === 'boolean'
        ? savedOverrides.inverseVolEnabled
        : envConfig.inverseVolEnabled,
    cppiMode: savedOverrides?.cppiMode
      ? normalizeCppiMode(savedOverrides.cppiMode)
      : envConfig.cppiMode,
    e1AdverseFundingVetoBps: clampAdverseFundingVetoBps(
      savedOverrides?.e1AdverseFundingVetoBps ?? envConfig.e1AdverseFundingVetoBps
    ),
    s4bMaxSlPct: clampS4bMaxSlPct(
      savedOverrides?.s4bMaxSlPct ?? envConfig.s4bMaxSlPct
    ),
    htfSuperTrendFactor: clampHtfSuperTrendFactor(
      savedOverrides?.htfSuperTrendFactor ?? envConfig.htfSuperTrendFactor
    ),
    htfAdxThreshold: clampHtfAdxThreshold(
      savedOverrides?.htfAdxThreshold ?? envConfig.htfAdxThreshold
    ),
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
      getOwnerPin: options.getOwnerPin,
      getVaultSecret: options.getVaultSecret,
      getTotpSecret: options.getTotpSecret ?? (() => env.OWNER_TOTP_SECRET),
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
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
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

  const start = async (port = Number(env.PORT ?? 3000)): Promise<Server> => {
    if (options.startWatchdog !== false) {
      // [P1-CE-02] Batch-warm live instrument specs (tickSize/qtyStep/maxLeverage) on boot non-blockingly
      void engine.warmInstrumentSpecs().catch((err) => {
        console.warn('[Apex v7] Boot instrument spec warm-up warning:', err);
      });
      watchdog.start({
        reconcileIntervalMs: 30_000,
        onHourlyScan: async () => {
          await engine.runHourlyScanCycle();
          void radar.runScanCycle().catch((err) => {
            console.warn('[Apex Radar] Background 4h pennant scan warning:', err);
          });
        },
      });
      heartbeat.start();
    }

    if (options.runInitialScan ?? env.RUN_INITIAL_SCAN === 'true') {
      void engine.runHourlyScanCycle().catch((err) => {
        console.error('[Apex v7] Initial scan error:', err);
      });
      void radar.runScanCycle().catch((err) => {
        console.warn('[Apex Radar] Initial scan warning:', err);
      });
    }

    return new Promise((resolve) => {
      httpServer = app.listen(port, '0.0.0.0', () => {
        console.log(
          `[Apex v7.1] Pure Quant listening on http://0.0.0.0:${port} (env=${runtimeConfig.bybitEnvironment}, mode=${runtimeConfig.executionMode}, breadth=${runtimeConfig.breadthMode}, s4b=${runtimeConfig.s4bEnabled}, invVol=${runtimeConfig.inverseVolEnabled}, cppi=${runtimeConfig.cppiMode})`
        );
        resolve(httpServer as Server);
      });
    });
  };

  // [P1-LF-06] Graceful SIGTERM/SIGINT drain: stop scheduling new cycles, close HTTP, wait for in-flight
  // scan/reconcile work (up to 15s), then checkpoint & close SQLite cleanly.
  const shutdown = async (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      heartbeat.stop();
      engine.beginShutdown();
      watchdog.stop();
      if (viteCloser) {
        await viteCloser();
        viteCloser = null;
      }
      if (httpServer) {
        httpServer.closeIdleConnections?.();
        await new Promise<void>((resolve) => httpServer?.close(() => resolve()));
        httpServer = null;
      }
      const [watchdogIdle, engineIdle] = await Promise.all([
        watchdog.waitForIdle(15_000),
        engine.waitForIdle(15_000),
      ]);
      if (!watchdogIdle || !engineIdle) {
        console.warn(
          `[Apex v7] Graceful drain timed out after 15s (watchdogIdle=${watchdogIdle}, engineIdle=${engineIdle}); closing SQLite.`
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
