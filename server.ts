import 'dotenv/config';
import type { Server } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { RuntimeConfig } from './src/shared/types.ts';
import { clampRiskPct, loadRuntimeConfigFromEnv } from './src/server/config/runtimeConfig.ts';
import { SqliteStoreV7 } from './src/server/db/sqliteStoreV7.ts';
import { BybitV5Client, type BybitEnvironment } from './src/server/execution/bybitV5Client.ts';
import { ExecutionEngineV7 } from './src/server/execution/executionEngineV7.ts';
import { hasPathTraversal } from './src/server/execution/ownerPinAuth.ts';
import { ReconcilerWatchdog } from './src/server/execution/reconcilerWatchdog.ts';
import { createApiRouter } from './src/server/routes/apiRoutes.ts';

export interface ApexV7ServerOptions {
  dbPath?: string;
  client?: BybitV5Client;
  enableFrontend?: boolean;
  startWatchdog?: boolean;
  runInitialScan?: boolean;
  getOwnerPin?: () => string | undefined;
  getVaultSecret?: () => string | undefined;
}

export interface ApexV7ServerInstance {
  app: Express;
  store: SqliteStoreV7;
  client: BybitV5Client;
  engine: ExecutionEngineV7;
  watchdog: ReconcilerWatchdog;
  getConfig: () => RuntimeConfig;
  setConfig: (next: RuntimeConfig) => void;
  start: (port?: number) => Promise<Server>;
  shutdown: () => Promise<void>;
}

export async function createApexV7Server(
  options: ApexV7ServerOptions = {}
): Promise<ApexV7ServerInstance> {
  const store = new SqliteStoreV7(options.dbPath ?? process.env.SQLITE_DB_PATH ?? 'data/apex_v7.sqlite');
  const envConfig = loadRuntimeConfigFromEnv();
  const savedOverrides = store.getRuntimeConfigOverrides();
  let runtimeConfig: RuntimeConfig = {
    ...envConfig,
    ...(savedOverrides ?? {}),
    riskPct: clampRiskPct(
      savedOverrides?.riskPct ?? envConfig.riskPct,
      envConfig.maxRiskPct
    ),
  };

  const getConfig = (): RuntimeConfig => runtimeConfig;
  const setConfig = (next: RuntimeConfig): void => {
    runtimeConfig = next;
  };

  const rawBybitEnv = process.env.BYBIT_ENV?.trim().toUpperCase();
  const bybitEnvironment: BybitEnvironment | undefined =
    rawBybitEnv === 'DEMO' || rawBybitEnv === 'TESTNET' || rawBybitEnv === 'MAINNET'
      ? rawBybitEnv
      : undefined;

  const client =
    options.client ??
    new BybitV5Client({
      apiKey: process.env.BYBIT_API_KEY,
      apiSecret: process.env.BYBIT_API_SECRET,
      environment: bybitEnvironment,
      testnet: runtimeConfig.bybitTestnet,
    });

  const engine = new ExecutionEngineV7({ store, client, getConfig });
  const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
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
      getConfig,
      setConfig,
      getOwnerPin: options.getOwnerPin,
      getVaultSecret: options.getVaultSecret,
    })
  );

  let viteCloser: (() => Promise<void>) | null = null;
  if (options.enableFrontend !== false) {
    if (process.env.NODE_ENV === 'production') {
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

  let httpServer: Server | null = null;

  const start = async (port = Number(process.env.PORT ?? 3000)): Promise<Server> => {
    if (options.startWatchdog !== false) {
      watchdog.start({
        reconcileIntervalMs: 30_000,
        onHourlyScan: async () => {
          await engine.runHourlyScanCycle();
        },
      });
    }

    if (options.runInitialScan ?? process.env.RUN_INITIAL_SCAN === 'true') {
      void engine.runHourlyScanCycle().catch((err) => {
        console.error('[Apex v7] Initial scan error:', err);
      });
    }

    return new Promise((resolve) => {
      httpServer = app.listen(port, '0.0.0.0', () => {
        console.log(
          `[Apex v7] Pure Quant listening on http://0.0.0.0:${port} (mode=${runtimeConfig.executionMode}, breadth=${runtimeConfig.breadthMode})`
        );
        resolve(httpServer as Server);
      });
    });
  };

  const shutdown = async (): Promise<void> => {
    watchdog.stop();
    if (viteCloser) {
      await viteCloser();
      viteCloser = null;
    }
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer?.close(() => resolve()));
      httpServer = null;
    }
    store.close();
  };

  return { app, store, client, engine, watchdog, getConfig, setConfig, start, shutdown };
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution && process.env.APEX_V7_NO_LISTEN !== '1') {
  const instance = await createApexV7Server();
  await instance.start();

  const handleSignal = (sig: string) => {
    console.log(`[Apex v7] Received ${sig}, shutting down cleanly...`);
    void instance.shutdown().finally(() => process.exit(0));
  };
  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));
}
