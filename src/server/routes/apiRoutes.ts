import express, { type Request, type Response, type Router } from 'express';
import type {
  ApiAttributionResponse,
  ApiConfigResponse,
  ApiConfigUpdateRequest,
  ApiPositionsResponse,
  ApiRadarResponse,
  ApiScanResponse,
  ApiStateResponse,
  BybitEnvironment,
  ExecutionMode,
  RadarUserDecision,
  RuntimeConfig,
  SafetyStatus,
  SleeveId,
} from '../../shared/types.ts';
import {
  isLiveExecutionPermitted,
  mergeRuntimeConfigOverrides,
} from '../config/runtimeConfig.ts';
import { APEX_V7_UNIVERSE, BYBIT_BTC_ANCHOR_SYMBOL, normalizeBybitSymbol } from '../../shared/universe.ts';
import type { SqliteStoreV7 } from '../db/sqliteStoreV7.ts';
import type { BybitV5Client } from '../execution/bybitV5Client.ts';
import type { ExecutionEngineV7 } from '../execution/executionEngineV7.ts';
import {
  buildOwnerCookieHeader,
  createOwnerAuthMiddleware,
  DEFAULT_TOKEN_TTL_MS,
  DualPinRateLimiter,
  extractBearerToken,
  isSameOriginForCookieMutation,
  issueOwnerToken,
  isTotpSecretConfigured,
  isTotpSecretMalformed,
  isValidOwnerPinConfig,
  isValidVaultSecretConfig,
  OWNER_COOKIE_NAME,
  parseCookieValue,
  verifyOwnerToken,
  verifyPinConstantTime,
  verifyTotpCode,
} from '../execution/ownerPinAuth.ts';
import type { ReconcilerWatchdog } from '../execution/reconcilerWatchdog.ts';
import { checkForeignBotCollision, evaluateSafe04 } from '../execution/safetyKernel.ts';
import { buildGateScorecard, evaluateLiveDrift } from '../quant/attributionEngine.ts';
import { evaluateMacroStandDown } from '../quant/macroStandDown.ts';
import {
  BearPennantRadarService,
  computeRadarJournalStats,
} from '../radar/bearPennantRadar.ts';
import {
  readK13fSidecarStatus,
  readK13fTaxLedgerCsv,
} from '../sidecars/k13fReadOnlyReader.ts';

export interface ApiRoutesDeps {
  store: SqliteStoreV7;
  client: BybitV5Client;
  engine: ExecutionEngineV7;
  watchdog?: ReconcilerWatchdog;
  radar?: BearPennantRadarService;
  getConfig: () => RuntimeConfig;
  setConfig: (next: RuntimeConfig) => void;
  getOwnerPin?: () => string | undefined;
  getVaultSecret?: () => string | undefined;
  getTotpSecret?: () => string | undefined;
  rateLimiter?: DualPinRateLimiter;
  requireAuthForReads?: boolean;
  k13fSqliteDbPath?: string;
  k13fStatusJsonPath?: string;
  k13fMinFreeUsdtPct?: number;
}

const OWNER_SESSION_REVOKED_KV_KEY = 'owner_session_revoked_before_ms';

function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function isRequestSecure(req: Request): boolean {
  // Rely on Express req.secure which honors `trust proxy` configuration safely
  return Boolean(req.secure);
}

function isAuthConfigured(pin: string | undefined, secret: string | undefined): boolean {
  return isValidOwnerPinConfig(pin) && isValidVaultSecretConfig(secret);
}

function getEnvScope(
  mode: ExecutionMode | undefined,
  config: RuntimeConfig
): BybitEnvironment | undefined {
  return mode === 'AUTO_LIVE' ? config.bybitEnvironment : undefined;
}

export function createApiRouter(deps: ApiRoutesDeps): Router {
  const router = express.Router();
  const getOwnerPin = deps.getOwnerPin ?? (() => process.env.OWNER_PIN);
  const getVaultSecret = deps.getVaultSecret ?? (() => process.env.APEX_VAULT_SECRET);
  const getTotpSecret = deps.getTotpSecret ?? (() => process.env.OWNER_TOTP_SECRET);
  const getRevokedBeforeMs = (): number | null =>
    deps.store.getKv<number>(OWNER_SESSION_REVOKED_KV_KEY);
  const rateLimiter = deps.rateLimiter ?? new DualPinRateLimiter();
  const requireOwnerPin = createOwnerAuthMiddleware({ getVaultSecret, getRevokedBeforeMs });
  const maybeRequireReadAuth: express.RequestHandler = deps.requireAuthForReads
    ? requireOwnerPin
    : (_req, _res, next) => next();

  // Async promise-chain mutex serializing concurrent POST /api/config updates (prevents lost-update race)
  let configMutationTail: Promise<void> = Promise.resolve();
  const withConfigMutex = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = configMutationTail;
    let release!: () => void;
    configMutationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  router.use((_req: Request, res: Response, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });

  router.get('/health', (_req: Request, res: Response) => {
    const config = deps.getConfig();
    const dbOk = deps.store.ping();
    const watchdogOk = deps.watchdog ? deps.watchdog.isHealthy() : true;
    const healthy = dbOk && watchdogOk;
    res.status(healthy ? 200 : 503).json({
      ok: healthy,
      service: 'apex-v7-pure-quant',
      version: '7.2.0',
      appVersion: 'v8.0-LEAN',
      executionMode: config.executionMode,
      bybitEnvironment: config.bybitEnvironment,
      dbOk,
      watchdogOk,
      timestampMs: Date.now(),
    });
  });

  const ALLOWED_KLINE_INTERVALS = new Set([
    '1',
    '3',
    '5',
    '15',
    '30',
    '60',
    '120',
    '240',
    '720',
    'D',
    'W',
  ] as const);

  type AllowedKlineInterval =
    | '1'
    | '3'
    | '5'
    | '15'
    | '30'
    | '60'
    | '120'
    | '240'
    | '720'
    | 'D'
    | 'W';

  const ALLOWED_KLINE_SYMBOLS = new Set<string>([
    ...APEX_V7_UNIVERSE,
    BYBIT_BTC_ANCHOR_SYMBOL,
  ]);
  const KLINES_CACHE_TTL_MS = 8_000;
  const KLINES_MAX_CACHE_ENTRIES = 200;
  const KLINES_RATE_WINDOW_MS = 60_000;
  const KLINES_RATE_MAX_REQ = 60;
  const KLINES_RATE_MAX_IPS = 500;

  interface CachedCandle {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }
  const klinesCache = new Map<string, { fetchedAtMs: number; candles: CachedCandle[] }>();
  const klinesInFlight = new Map<string, Promise<CachedCandle[]>>();
  const klinesRateByIp = new Map<string, { windowStartMs: number; count: number }>();

  router.get('/market/klines/:symbol', async (req: Request, res: Response) => {
    const nowMs = Date.now();
    const clientIp = String(req.ip || req.socket.remoteAddress || 'unknown');
    const rateEntry = klinesRateByIp.get(clientIp);
    if (!rateEntry || nowMs - rateEntry.windowStartMs >= KLINES_RATE_WINDOW_MS) {
      if (klinesRateByIp.size >= KLINES_RATE_MAX_IPS) {
        for (const [ip, entry] of klinesRateByIp.entries()) {
          if (nowMs - entry.windowStartMs >= KLINES_RATE_WINDOW_MS) {
            klinesRateByIp.delete(ip);
          }
        }
        while (klinesRateByIp.size >= KLINES_RATE_MAX_IPS) {
          const oldestIp = klinesRateByIp.keys().next().value;
          if (oldestIp === undefined) break;
          klinesRateByIp.delete(oldestIp);
        }
      }
      klinesRateByIp.set(clientIp, { windowStartMs: nowMs, count: 1 });
    } else if (rateEntry.count >= KLINES_RATE_MAX_REQ) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((rateEntry.windowStartMs + KLINES_RATE_WINDOW_MS - nowMs) / 1000)
      );
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        ok: false,
        error: `Rate limit exceeded for /api/market/klines (max ${KLINES_RATE_MAX_REQ} req/min). Retry in ${retryAfterSec}s.`,
      });
      return;
    } else {
      rateEntry.count++;
    }

    const rawSymbol = String(req.params.symbol ?? '').trim().toUpperCase();
    if (!/^[A-Z0-9]{2,20}(USDT)?$/.test(rawSymbol)) {
      res.status(400).json({ ok: false, error: `Invalid symbol: ${rawSymbol}` });
      return;
    }
    const symbol = normalizeBybitSymbol(rawSymbol);
    const isDynamicAllowed =
      ALLOWED_KLINE_SYMBOLS.has(symbol) ||
      deps.engine.getActiveUniverseSymbols().includes(symbol) ||
      deps.store
        .getOpenPositions()
        .some((p) => normalizeBybitSymbol(p.symbol) === symbol) ||
      deps.store
        .getClosedPositions(100)
        .some((p) => normalizeBybitSymbol(p.symbol) === symbol);
    if (!/^[A-Z0-9]{2,20}USDT$/.test(symbol) || !isDynamicAllowed) {
      res.status(400).json({
        ok: false,
        error: `Symbol not in Apex active universe: ${symbol}`,
      });
      return;
    }

    const rawInterval = String(req.query.interval ?? '60').trim().toUpperCase();
    if (!ALLOWED_KLINE_INTERVALS.has(rawInterval as AllowedKlineInterval)) {
      res.status(400).json({ ok: false, error: `Unsupported interval: ${rawInterval}` });
      return;
    }
    const interval = rawInterval as AllowedKlineInterval;

    const rawLimit = Number(req.query.limit ?? 200);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(1000, Math.floor(rawLimit)))
      : 200;

    // Normalize upstream fetch limit into canonical buckets (200 / 500 / 1000) to prevent limit=1..1000 cache-busting DoS
    const fetchLimit = limit <= 200 ? 200 : limit <= 500 ? 500 : 1000;
    const cacheKey = `${symbol}:${interval}:${fetchLimit}`;
    const cached = klinesCache.get(cacheKey);
    if (cached && nowMs - cached.fetchedAtMs < KLINES_CACHE_TTL_MS) {
      res.json({
        ok: true,
        symbol,
        interval,
        candles: cached.candles.length > limit ? cached.candles.slice(-limit) : cached.candles,
      });
      return;
    }

    try {
      let pending = klinesInFlight.get(cacheKey);
      if (!pending) {
        pending = (async () => {
          const bars = await deps.client.getKlines(symbol, interval, fetchLimit);
          const candles: CachedCandle[] = bars
            .filter((b) => Number.isFinite(b.open_time) && Number.isFinite(b.close))
            .map((b) => ({
              time: Math.floor(b.open_time / 1000),
              open: b.open,
              high: b.high,
              low: b.low,
              close: b.close,
              volume: b.volume,
            }));
          if (klinesCache.size >= KLINES_MAX_CACHE_ENTRIES) {
            const oldestKey = klinesCache.keys().next().value;
            if (oldestKey) klinesCache.delete(oldestKey);
          }
          klinesCache.set(cacheKey, { fetchedAtMs: Date.now(), candles });
          return candles;
        })();
        klinesInFlight.set(cacheKey, pending);
        void pending.finally(() => {
          if (klinesInFlight.get(cacheKey) === pending) {
            klinesInFlight.delete(cacheKey);
          }
        });
      }
      const candles = await pending;
      res.json({
        ok: true,
        symbol,
        interval,
        candles: candles.length > limit ? candles.slice(-limit) : candles,
      });
    } catch (err) {
      res.status(502).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to fetch klines from Bybit',
      });
    }
  });

  router.get('/auth/status', (req: Request, res: Response) => {
    const pin = getOwnerPin();
    const secret = getVaultSecret();
    const totpSecret = getTotpSecret();
    const revokedBeforeMs = getRevokedBeforeMs();
    const nowMs = Date.now();
    const bearer = extractBearerToken(req.headers.authorization);
    const cookieToken = parseCookieValue(req.headers.cookie, OWNER_COOKIE_NAME);
    const authenticated =
      verifyOwnerToken(bearer, secret, nowMs, revokedBeforeMs) ||
      verifyOwnerToken(cookieToken, secret, nowMs, revokedBeforeMs);

    res.json({
      ok: true,
      authenticated,
      authConfigured: isAuthConfigured(pin, secret),
      totpEnabled: isTotpSecretConfigured(totpSecret),
      totpMalformed: isTotpSecretMalformed(totpSecret),
    });
  });

  router.post('/auth/login', (req: Request, res: Response) => {
    // [BUG-14] Reject malformed content-type or cross-origin login attempts BEFORE consuming shared SSH-tunnel rate-limit bucket
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    if (contentType && !contentType.includes('application/json')) {
      res.status(415).json({ ok: false, error: 'Content-Type must be application/json' });
      return;
    }
    const trustForwardedHost = Boolean(req.app?.get?.('trust proxy'));
    const hasOriginOrReferer = Boolean(req.headers.origin || req.headers.referer);
    if (
      hasOriginOrReferer &&
      !isSameOriginForCookieMutation({
        origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
        referer: typeof req.headers.referer === 'string' ? req.headers.referer : undefined,
        host: typeof req.headers.host === 'string' ? req.headers.host : undefined,
        'x-forwarded-host':
          trustForwardedHost && typeof req.headers['x-forwarded-host'] === 'string'
            ? req.headers['x-forwarded-host']
            : undefined,
        expectedProto: req.protocol,
        trustForwardedHost,
      })
    ) {
      res.status(403).json({ ok: false, error: 'CSRF origin check failed' });
      return;
    }

    const clientIp = getClientIp(req);
    const limit = rateLimiter.checkAndConsume(clientIp);
    if (!limit.allowed) {
      res.status(429).json({
        ok: false,
        error: `Rate limit exceeded (${limit.reason})`,
        retryAfterMs: limit.retryAfterMs,
      });
      return;
    }

    const pin = getOwnerPin();
    const secret = getVaultSecret();
    const totpSecret = getTotpSecret();
    if (!isAuthConfigured(pin, secret) || !secret) {
      res.status(503).json({
        ok: false,
        error: 'OWNER_PIN and APEX_VAULT_SECRET must be configured on the server',
      });
      return;
    }

    // Fail-closed 2FA: never silently downgrade a malformed OWNER_TOTP_SECRET to PIN-only login!
    if (isTotpSecretMalformed(totpSecret)) {
      res.status(503).json({
        ok: false,
        error:
          'OWNER_TOTP_SECRET is malformed (invalid Base32 or < 80 bits); refusing fail-open PIN-only login',
      });
      return;
    }

    const body = (req.body ?? {}) as { pin?: unknown; totpCode?: unknown };
    const inputPin = typeof body.pin === 'string' ? body.pin : '';
    const totpRequired = isTotpSecretConfigured(totpSecret);
    const inputTotp = typeof body.totpCode === 'string' ? body.totpCode.trim() : '';

    if (totpRequired && !inputTotp) {
      res.status(401).json({ ok: false, error: '2FA code required (Google Authenticator)' });
      return;
    }

    const pinValid = verifyPinConstantTime(inputPin, pin);
    if (totpRequired) {
      const lastUsedCounter = deps.store.getKv<number>('owner_totp_last_counter');
      const totpCheck = verifyTotpCode(inputTotp, totpSecret, { lastUsedCounter });
      if (!pinValid || !totpCheck.valid || totpCheck.matchedCounter === null) {
        res.status(401).json({ ok: false, error: 'Invalid Owner PIN or 2FA code' });
        return;
      }
      deps.store.setKv('owner_totp_last_counter', totpCheck.matchedCounter, Date.now());
    } else if (!pinValid) {
      res.status(401).json({ ok: false, error: 'Invalid Owner PIN' });
      return;
    }

    rateLimiter.resetIp(clientIp);
    const revokedBeforeMs = getRevokedBeforeMs() ?? 0;
    const issueNowMs = Math.max(Date.now(), revokedBeforeMs + 1);
    const token = issueOwnerToken(secret, DEFAULT_TOKEN_TTL_MS, issueNowMs);
    res.setHeader('Set-Cookie', buildOwnerCookieHeader(token, isRequestSecure(req)));
    res.json({ ok: true, authenticated: true, totpEnabled: totpRequired });
  });

  router.post('/auth/logout', (req: Request, res: Response) => {
    const cookieToken = parseCookieValue(req.headers.cookie, OWNER_COOKIE_NAME);
    const trustForwardedHost = Boolean(req.app?.get?.('trust proxy'));
    if (cookieToken) {
      const sameOrigin = isSameOriginForCookieMutation({
        origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
        referer: typeof req.headers.referer === 'string' ? req.headers.referer : undefined,
        host: typeof req.headers.host === 'string' ? req.headers.host : undefined,
        'x-forwarded-host':
          trustForwardedHost && typeof req.headers['x-forwarded-host'] === 'string'
            ? req.headers['x-forwarded-host']
            : undefined,
        expectedProto: req.protocol,
        trustForwardedHost,
      });
      if (!sameOrigin) {
        res.status(403).json({ ok: false, error: 'CSRF origin check failed' });
        return;
      }
    }
    const secret = getVaultSecret();
    const nowMs = Date.now();
    const revokedBeforeMs = getRevokedBeforeMs();
    const bearer = extractBearerToken(req.headers.authorization);
    if (
      verifyOwnerToken(cookieToken, secret, nowMs, revokedBeforeMs) ||
      verifyOwnerToken(bearer, secret, nowMs, revokedBeforeMs)
    ) {
      deps.store.setKv(OWNER_SESSION_REVOKED_KV_KEY, nowMs, nowMs);
    }
    const secure = isRequestSecure(req);
    const expired = `${OWNER_COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax${secure ? '; Secure' : ''}`;
    res.setHeader('Set-Cookie', expired);
    res.json({ ok: true, authenticated: false });
  });

  router.get('/state', maybeRequireReadAuth, async (_req: Request, res: Response) => {
    const nowMs = Date.now();
    const config = deps.getConfig();
    const envScope = getEnvScope(config.executionMode, config);
    const openPositions = deps.store.getOpenPositions(config.executionMode, envScope);
    const pendingOrders = deps.store.getPendingOrders(config.executionMode, envScope);
    const killState = deps.store.getKillSwitchState(config.executionMode, envScope);

    const shadowEquityUsd =
      deps.store.getKv<number>('shadow_equity_usd') ?? config.shadowEquityUsd;
    let currentEquityUsd = config.executionMode === 'SHADOW' ? shadowEquityUsd : 0;
    let foreignBotDetected = false;
    let foreignBotDetails: string | null = null;
    let isolatedMarginVerified = config.executionMode === 'SHADOW';

    const hasKeys = deps.client.hasCredentials() || config.executionMode === 'AUTO_LIVE';

    let livePositionsForEnrich: Array<{
      symbol: string;
      markPrice: number;
      unrealisedPnl: number;
      trailingStop: number;
      stopLoss: number;
    }> = [];
    let stopOrdersForEnrich: Array<{
      symbol: string;
      stopOrderType?: string;
      triggerPrice?: number;
    }> = [];

    if (hasKeys) {
      try {
        let snapshot = deps.watchdog?.getCachedLiveSnapshot(undefined, nowMs) ?? null;
        if (!snapshot && deps.watchdog) {
          snapshot = await deps.watchdog.refreshLiveSnapshot(false, nowMs);
        }
        if (snapshot) {
          if (config.executionMode === 'AUTO_LIVE' && snapshot.totalEquityUsd > 0) {
            currentEquityUsd = snapshot.totalEquityUsd;
          }
          foreignBotDetected = snapshot.foreignBotDetected;
          foreignBotDetails = snapshot.foreignBotDetails;
          isolatedMarginVerified = snapshot.isolatedMarginVerified;
          livePositionsForEnrich = snapshot.livePositions;
          if (
            snapshot.stopOrders === undefined &&
            config.executionMode === 'AUTO_LIVE' &&
            openPositions.length > 0
          ) {
            stopOrdersForEnrich = await deps.client
              .getOpenOrders(undefined, { orderFilter: 'StopOrder' })
              .catch(() => []);
          } else {
            stopOrdersForEnrich = snapshot.stopOrders ?? [];
          }
        } else {
          const hasOpenLive =
            config.executionMode === 'AUTO_LIVE' && openPositions.length > 0;
          const [liveOrders, livePositions, stopOrders, wallet, accountInfo] = await Promise.all([
            deps.client.getOpenOrders(),
            deps.client.getPositions(),
            hasOpenLive
              ? deps.client.getOpenOrders(undefined, { orderFilter: 'StopOrder' }).catch(() => [])
              : Promise.resolve([]),
            config.executionMode === 'AUTO_LIVE'
              ? deps.client.getWalletBalance('USDT', { useUtaTotalEquity: config.useUtaTotalEquity })
              : Promise.resolve(null),
            deps.client.getAccountInfo().catch(() => null),
          ]);
          livePositionsForEnrich = livePositions;
          stopOrdersForEnrich = stopOrders;
          if (config.executionMode === 'AUTO_LIVE' && wallet && wallet.totalEquityUsd > 0) {
            currentEquityUsd = wallet.totalEquityUsd;
          }
          const knownSymbols = new Set([
            ...deps.store
              .getOpenPositions('AUTO_LIVE', config.bybitEnvironment)
              .map((p) => normalizeBybitSymbol(p.symbol)),
            ...deps.store
              .getPendingOrders('AUTO_LIVE', config.bybitEnvironment)
              .map((o) => normalizeBybitSymbol(o.symbol)),
            ...deps.store
              .getPlacementIntents('AUTO_LIVE', config.bybitEnvironment)
              .map((i) => normalizeBybitSymbol(i.symbol)),
          ]);
          const collision = checkForeignBotCollision(liveOrders, livePositions, knownSymbols);
          foreignBotDetected = collision.collisionDetected;
          foreignBotDetails = collision.warning;

          const marginMode = String(accountInfo?.marginMode ?? '').trim().toUpperCase();
          const utaIsolated = marginMode === 'ISOLATED_MARGIN';
          const classicIsolated =
            marginMode === '' &&
            (accountInfo?.unifiedMarginStatus === undefined || accountInfo.unifiedMarginStatus < 3) &&
            (livePositions.length === 0 || livePositions.every((p) => p.tradeMode === 1));
          isolatedMarginVerified = accountInfo !== null && (utaIsolated || classicIsolated);
        }
      } catch {
        // Keep safe defaults; NEVER overwrite live peak equity with shadow fallback on transient failure!
      }
    }

    const enrichedOpenPositions =
      openPositions.length > 0
        ? openPositions.map((pos) => {
            const normSym = normalizeBybitSymbol(pos.symbol);
            const livePos =
              config.executionMode === 'AUTO_LIVE'
                ? livePositionsForEnrich.find((lp) => normalizeBybitSymbol(lp.symbol) === normSym)
                : undefined;
            const trailingOrder =
              config.executionMode === 'AUTO_LIVE'
                ? stopOrdersForEnrich.find(
                    (so) =>
                      normalizeBybitSymbol(so.symbol) === normSym &&
                      (so.stopOrderType === 'TrailingStop' || so.stopOrderType === 'TrailingProfit')
                  )
                : undefined;
            let liveTrailingStopPrice: number | null = null;
            let liveTrailingStopStatus: 'ACTIVE' | 'ARMED' | null = null;
            if (
              trailingOrder?.stopOrderType === 'TrailingStop' &&
              typeof trailingOrder.triggerPrice === 'number' &&
              Number.isFinite(trailingOrder.triggerPrice) &&
              trailingOrder.triggerPrice > 0
            ) {
              liveTrailingStopPrice = trailingOrder.triggerPrice;
              liveTrailingStopStatus = 'ACTIVE';
            } else if (
              trailingOrder?.stopOrderType === 'TrailingProfit' ||
              (livePos && livePos.trailingStop > 0)
            ) {
              liveTrailingStopStatus = 'ARMED';
            } else {
              // BAR_1H_MARK mode ratchets exchange position stopLoss (and pos.lastActiveStopPrice) directly
              // without creating a legacy TrailingStop order. Detect ratcheted stop vs invariant initial SL!
              const activeStop =
                livePos && livePos.stopLoss > 0
                  ? livePos.stopLoss
                  : typeof pos.lastActiveStopPrice === 'number' &&
                      Number.isFinite(pos.lastActiveStopPrice) &&
                      pos.lastActiveStopPrice > 0
                    ? pos.lastActiveStopPrice
                    : null;
              const initialSlDist =
                pos.qty > 0 && Number.isFinite(pos.riskUsd) && pos.riskUsd > 0
                  ? pos.riskUsd / pos.qty
                  : pos.entryPrice > 0 && Number.isFinite(pos.slDistPct) && pos.slDistPct > 0
                    ? pos.entryPrice * (pos.slDistPct / 100)
                    : Math.abs(pos.entryPrice - pos.slPrice);
              const initialSlRef =
                Number.isFinite(initialSlDist) && initialSlDist > 0
                  ? pos.side === 'LONG'
                    ? pos.entryPrice - initialSlDist
                    : pos.entryPrice + initialSlDist
                  : pos.slPrice;
              const stopRatcheted =
                activeStop !== null &&
                Number.isFinite(initialSlRef) &&
                initialSlRef > 0 &&
                (pos.side === 'LONG'
                  ? activeStop > initialSlRef * (1 + 1e-5)
                  : activeStop < initialSlRef * (1 - 1e-5));
              if (stopRatcheted && activeStop !== null) {
                liveTrailingStopPrice = activeStop;
                liveTrailingStopStatus = 'ACTIVE';
              } else if (config.chandelierMode === 'BAR_1H_MARK' && pos.hardwareStopVerified) {
                liveTrailingStopStatus = 'ARMED';
              }
            }
            return {
              ...pos,
              liveTrailingStopPrice,
              liveTrailingStopStatus,
              liveMarkPrice: livePos && livePos.markPrice > 0 ? livePos.markPrice : null,
              liveUnrealisedPnlUsd:
                livePos && Number.isFinite(livePos.unrealisedPnl) ? livePos.unrealisedPnl : null,
            };
          })
        : openPositions;

    // Strictly read-only GET: compute effective display peak in memory without mutating SQLite KV
    const storedPeakEquityUsd = deps.store.getPeakEquityUsd(config.executionMode, envScope);
    const peakEquityUsd =
      storedPeakEquityUsd !== null
        ? Math.max(storedPeakEquityUsd, currentEquityUsd > 0 ? currentEquityUsd : 0)
        : currentEquityUsd > 0
          ? currentEquityUsd
          : 0;

    const cbResetAtMs = deps.store.getCircuitBreakerResetAtMs(config.executionMode, envScope);
    const closed24h = deps.store
      .getClosedPositionsSince(nowMs - 24 * 3600_000, config.executionMode, envScope)
      .filter((p) => p.trueR !== null && p.closedAtMs !== null)
      .map((p) => ({
        trueR: p.trueR as number,
        closedAtMs: p.closedAtMs as number,
        realisedPnlUsd: p.realisedPnlUsd,
      }));

    const baseUnitRiskUsd =
      Number.isFinite(currentEquityUsd) && currentEquityUsd > 0
        ? currentEquityUsd * (Math.max(0.1, config.riskPct) / 100)
        : null;

    const safe04 = evaluateSafe04({
      closedTrades24h: closed24h,
      nowMs,
      peakEquityUsd,
      currentEquityUsd,
      baseUnitRiskUsd,
      rolling24hLossCapR: config.rolling24hLossCapR,
      maxEquityDdPct: config.maxEquityDdPct,
      circuitBreakerResetAtMs: cbResetAtMs,
    });

    const safety: SafetyStatus = {
      safeModeHalted: killState.halted || safe04.safeModeHalted,
      haltReason: killState.halted
        ? killState.reason ?? 'Manual emergency kill-switch active'
        : safe04.haltReason,
      rolling24hR: safe04.rolling24hR,
      rolling24hLossCapR: config.rolling24hLossCapR,
      peakEquityUsd,
      currentEquityUsd,
      drawdownPct: safe04.drawdownPct,
      maxEquityDdPct: config.maxEquityDdPct,
      foreignBotDetected,
      foreignBotDetails,
      isolatedMarginVerified,
      circuitBreakerResetAtMs: cbResetAtMs,
      equitySource: config.useUtaTotalEquity ? 'UTA_TOTAL_EQUITY' : 'USDT_COIN_EQUITY',
    };

    let e1PitTop15Symbols: string[] | undefined;
    const rawPitSnap = deps.store.getKv<{ ranks?: Record<string, number> }>(
      `e1_pit_rank_snapshot_v1:${config.bybitEnvironment}`
    );
    if (rawPitSnap?.ranks && typeof rawPitSnap.ranks === 'object') {
      const top15 = Object.entries(rawPitSnap.ranks)
        .filter(([, rank]) => typeof rank === 'number' && Number.isFinite(rank) && rank >= 1 && rank <= 15)
        .sort((a, b) => a[1] - b[1])
        .map(([sym]) => normalizeBybitSymbol(sym));
      if (top15.length > 0) {
        e1PitTop15Symbols = top15;
      }
    }

    const payload: ApiStateResponse = {
      ok: true,
      appVersion: 'v8.0-LEAN',
      timestampMs: nowMs,
      config,
      safety,
      diagnostics: deps.watchdog?.getRuntimeDiagnostics(),
      breadth: deps.store.getLatestBreadthSnapshot(),
      ...(e1PitTop15Symbols ? { e1PitTop15Symbols } : {}),
      macroStandDown: evaluateMacroStandDown(nowMs),
      openPositions: enrichedOpenPositions,
      pendingOrders,
      lastScanAtMs: deps.store.getKv<number>('last_scan_at_ms'),
    };
    res.json(payload);
  });

  router.get('/positions', maybeRequireReadAuth, (req: Request, res: Response) => {
    const config = deps.getConfig();
    const rawMode = typeof req.query.mode === 'string' ? req.query.mode.trim().toUpperCase() : '';
    const modeFilter: ExecutionMode | undefined =
      rawMode === 'ALL'
        ? undefined
        : rawMode === 'SHADOW' || rawMode === 'AUTO_LIVE'
          ? rawMode
          : config.executionMode;
    const envFilter = getEnvScope(modeFilter, config);

    const payload: ApiPositionsResponse = {
      ok: true,
      openPositions: deps.store.getOpenPositions(modeFilter, envFilter),
      closedPositions: deps.store.getClosedPositions(100, modeFilter, envFilter),
      pendingOrders: deps.store.getPendingOrders(modeFilter, envFilter),
      recentOrders: deps.store.getRecentOrders(50, modeFilter, envFilter),
    };
    res.json(payload);
  });

  router.get('/signals', maybeRequireReadAuth, (req: Request, res: Response) => {
    const rawLimit = Number(req.query.limit ?? 120);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(300, Math.floor(rawLimit))) : 120;
    res.json({
      ok: true,
      signals: deps.store.getRecentSignals(limit, 'PASSED'),
      rejectedSignals: deps.store.getRecentSignals(limit, 'REJECTED'),
    });
  });

  router.get('/attribution', maybeRequireReadAuth, (req: Request, res: Response) => {
    const nowMs = Date.now();
    const config = deps.getConfig();
    const rawMode = typeof req.query.mode === 'string' ? req.query.mode.trim().toUpperCase() : '';
    const modeFilter: ExecutionMode =
      rawMode === 'SHADOW' || rawMode === 'AUTO_LIVE' ? rawMode : config.executionMode;
    const envFilter = getEnvScope(modeFilter, config);

    const aggregates = deps.store.getPhantomGateAggregates(modeFilter, envFilter);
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
    const openPhantomsCount = aggregates.reduce((acc, a) => acc + a.pendingOrOpenCount, 0);
    const recentPhantoms = deps.store.getRecentPhantomTrades(40, modeFilter, envFilter);
    const closedPositions = deps.store.getClosedPositions(2_000, modeFilter, envFilter);
    const filledOrders = deps.store.getFilledOrdersForAttribution(2_000, modeFilter, envFilter);
    const sleeveStats = deps.store.getSleevePerfStats(modeFilter, envFilter);
    const missedFillStatsBySleeve = deps.store.getMissedFillStatsBySleeve(modeFilter, envFilter);
    const diag = deps.watchdog?.getRuntimeDiagnostics();
    const persistedCounts = deps.store.getAccountingCounts(
      modeFilter,
      envFilter ?? config.bybitEnvironment
    );

    const driftReport = evaluateLiveDrift({
      mode: modeFilter,
      bybitEnv: envFilter,
      closedPositions,
      filledOrders,
      sleeveStats,
      accountingMatchedCount: diag?.accountingMatchedCount ?? persistedCounts.matched,
      accountingFallbackCount: diag?.accountingFallbackCount ?? persistedCounts.fallback,
      missedFillStats,
      missedFillStatsBySleeve,
      nowMs,
    });

    const payload: ApiAttributionResponse = {
      ok: true,
      timestampMs: nowMs,
      mode: modeFilter,
      bybitEnv: envFilter ?? 'ALL',
      gateScorecard,
      openPhantomsCount,
      recentPhantoms,
      driftReport,
    };
    res.json(payload);
  });

  router.get('/export/trades.csv', requireOwnerPin, (req: Request, res: Response) => {
    const fetchSite = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
    if (fetchSite === 'cross-site') {
      res.status(403).json({ ok: false, error: 'Cross-site CSV export blocked' });
      return;
    }
    const config = deps.getConfig();
    const rawMode = typeof req.query.mode === 'string' ? req.query.mode.trim().toUpperCase() : '';
    const modeFilter: ExecutionMode | undefined =
      rawMode === 'ALL'
        ? undefined
        : rawMode === 'SHADOW' || rawMode === 'AUTO_LIVE'
          ? rawMode
          : config.executionMode;

    const rawEnv = typeof req.query.env === 'string' ? req.query.env.trim().toUpperCase() : '';
    const explicitEnv: BybitEnvironment | undefined =
      rawEnv === 'DEMO' || rawEnv === 'TESTNET' || rawEnv === 'MAINNET' ? rawEnv : undefined;
    const envFilter: BybitEnvironment | undefined =
      modeFilter === 'SHADOW'
        ? undefined
        : modeFilter === 'AUTO_LIVE'
          ? rawEnv === 'ALL'
            ? undefined
            : (explicitEnv ?? config.bybitEnvironment)
          : undefined;

    const rawYear = typeof req.query.year === 'string' ? req.query.year.trim() : '';
    if (rawYear !== '' && !/^\d{4}$/.test(rawYear)) {
      res.status(400).json({ ok: false, error: 'Ungültiges year-Format (erwartet YYYY)' });
      return;
    }
    const yearFilter = rawYear !== '' ? Number(rawYear) : null;

    let rows = deps.store.getAllClosedPositionsForExport(modeFilter, envFilter);
    if (modeFilter === undefined && explicitEnv) {
      rows = rows.filter((p) => (p.bybitEnv ?? 'ALL') === explicitEnv);
    }
    if (yearFilter !== null) {
      rows = rows.filter((p) => new Date(p.closedAtMs ?? p.openedAtMs).getUTCFullYear() === yearFilter);
    }

    const csvStr = (val: string | null | undefined): string => {
      const raw = val ?? '';
      const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const csvNum = (val: number | null | undefined): string =>
      val !== null && val !== undefined && Number.isFinite(val) ? String(val) : '';

    const header = [
      'position_id',
      'order_link_id',
      'signal_id',
      'mode',
      'bybit_env',
      'sleeve',
      'symbol',
      'side',
      'opened_at_utc',
      'closed_at_utc',
      'qty',
      'entry_price',
      'exit_price',
      'sl_price',
      'last_active_stop_price',
      'stop_slippage_bps',
      'risk_usd',
      'leverage',
      'gross_pnl_usd',
      'fees_usd',
      'funding_usd',
      'realised_pnl_usd',
      'true_r',
      'close_reason',
    ].join(',');

    const lines = rows.map((p) => {
      const grossPnlUsd =
        p.exitPrice !== null && Number.isFinite(p.exitPrice)
          ? Number(
              ((p.side === 'LONG' ? p.exitPrice - p.entryPrice : p.entryPrice - p.exitPrice) * p.qty).toFixed(4)
            )
          : null;
      return [
        csvStr(p.id),
        csvStr(p.orderLinkId),
        csvStr(p.signalId),
        csvStr(p.mode),
        csvStr(p.bybitEnv ?? 'ALL'),
        csvStr(p.sleeve ?? 'E1_PURE'),
        csvStr(p.symbol),
        csvStr(p.side),
        csvStr(new Date(p.openedAtMs).toISOString()),
        csvStr(p.closedAtMs !== null ? new Date(p.closedAtMs).toISOString() : ''),
        csvNum(p.qty),
        csvNum(p.entryPrice),
        csvNum(p.exitPrice),
        csvNum(p.slPrice),
        csvNum(p.lastActiveStopPrice ?? null),
        csvNum(p.stopSlippageBps ?? null),
        csvNum(p.riskUsd),
        csvNum(p.leverage),
        csvNum(grossPnlUsd),
        csvNum(p.feesUsd),
        csvNum(p.fundingUsd),
        csvNum(p.realisedPnlUsd),
        csvNum(p.trueR),
        csvStr(p.closeReason ?? ''),
      ].join(',');
    });

    const scopeParts = [
      (modeFilter ?? 'all').toLowerCase(),
      ...(envFilter ? [envFilter.toLowerCase()] : explicitEnv ? [explicitEnv.toLowerCase()] : []),
      ...(yearFilter !== null ? [String(yearFilter)] : []),
    ];
    const scopeLabel = scopeParts.join('-').replace(/[^a-z0-9_-]/g, '');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="apex-v7-trades-${scopeLabel}.csv"`);
    res.send([header, ...lines].join('\n'));
  });

  router.post('/scan', requireOwnerPin, async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { executeEntries?: unknown };
      // Safe-by-default: manual UI scan refreshes signals/breadth without placing mid-hour orders unless executeEntries=true
      const executeEntries = body.executeEntries === true;
      const result = await deps.engine.runHourlyScanCycle({ executeEntries });
      const sortedSignals = [...result.allSignals]
        .filter((s) => s.passesE1Pure)
        .sort((a, b) => b.entryTsMs - a.entryTsMs)
        .slice(0, 100);
      const payload: ApiScanResponse = {
        ok: true,
        timestampMs: result.timestampMs,
        scannedSymbols: result.scannedSymbols,
        signalsFound: result.freshSignals.length,
        signals: sortedSignals,
        breadth: result.breadth,
        macroStandDown: result.macroStandDown,
        ordersPlaced: result.ordersPlaced,
        outcomes: result.outcomes.map((o) => {
          const sleeve = (o as { sleeve?: SleeveId }).sleeve;
          return {
            signalId: o.signalId,
            ...(sleeve ? { sleeve } : {}),
            symbol: o.symbol,
            action: o.action,
            placed: o.placed,
            reason: o.reason,
          };
        }),
        warnings: result.warnings,
      };
      res.json(payload);
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/config', requireOwnerPin, async (req: Request, res: Response) => {
    await withConfigMutex(async () => {
      const current = deps.getConfig();
      const body = (req.body ?? {}) as ApiConfigUpdateRequest;

      const merged = mergeRuntimeConfigOverrides(current, body);
      const nextMode: ExecutionMode = merged.executionMode;

      if (nextMode === 'AUTO_LIVE' && !current.liveExecutionPermitted && !isLiveExecutionPermitted()) {
        const resp: ApiConfigResponse = {
          ok: false,
          config: current,
          error:
            'AUTO_LIVE forbidden: requires NODE_ENV=production or ALLOW_DEV_LIVE_TRADING=true',
        };
        res.status(403).json(resp);
        return;
      }

      if (nextMode === 'AUTO_LIVE' && current.executionMode !== 'AUTO_LIVE') {
        try {
          const [liveOrders, livePositions, posMode, accountInfo] = await Promise.all([
            deps.client.getOpenOrders(),
            deps.client.getPositions(),
            deps.client.checkOneWayPositionMode('BTCUSDT', { force: true }),
            deps.client.getAccountInfo({ force: true }),
          ]);
          // [P1-LF-05] Fail-closed Isolated Margin verification before activating AUTO_LIVE
          const marginMode = String(accountInfo?.marginMode ?? '').trim().toUpperCase();
          const utaIsolated = marginMode === 'ISOLATED_MARGIN';
          const classicIsolated =
            marginMode === '' &&
            (accountInfo?.unifiedMarginStatus === undefined || accountInfo.unifiedMarginStatus < 3) &&
            (livePositions.length === 0 || livePositions.every((p) => p.tradeMode === 1));
          const isolatedMarginVerified = accountInfo !== null && (utaIsolated || classicIsolated);
          if (!isolatedMarginVerified) {
            const resp: ApiConfigResponse = {
              ok: false,
              config: current,
              error: `AUTO_LIVE blocked: Bybit account is not in ISOLATED_MARGIN mode (marginMode=${marginMode || 'UNKNOWN'}, unifiedMarginStatus=${accountInfo?.unifiedMarginStatus ?? 'n/a'}); switch to Isolated Margin first`,
            };
            res.status(409).json(resp);
            return;
          }
          if (!posMode.oneWayMode) {
            const resp: ApiConfigResponse = {
              ok: false,
              config: current,
              error: `AUTO_LIVE blocked: Bybit account is in Hedge Mode (positionIdx=${posMode.detectedPositionIdx.join(',')}); switch to One-Way Mode first`,
            };
            res.status(409).json(resp);
            return;
          }
          const knownSymbols = new Set([
            ...deps.store
              .getOpenPositions('AUTO_LIVE', current.bybitEnvironment)
              .map((p) => normalizeBybitSymbol(p.symbol)),
            ...deps.store
              .getPendingOrders('AUTO_LIVE', current.bybitEnvironment)
              .map((o) => normalizeBybitSymbol(o.symbol)),
            ...deps.store
              .getPlacementIntents('AUTO_LIVE', current.bybitEnvironment)
              .map((i) => normalizeBybitSymbol(i.symbol)),
          ]);
          const collision = checkForeignBotCollision(liveOrders, livePositions, knownSymbols);
          if (collision.blockAutoLive) {
            const resp: ApiConfigResponse = {
              ok: false,
              config: current,
              error: collision.warning ?? 'AUTO_LIVE blocked by foreign-bot collision',
            };
            res.status(409).json(resp);
            return;
          }
        } catch (err) {
          const resp: ApiConfigResponse = {
            ok: false,
            config: current,
            error: `Cannot enable AUTO_LIVE: Bybit V5 pre-activation check failed (${err instanceof Error ? err.message : String(err)})`,
          };
          res.status(502).json(resp);
          return;
        }
      }

      const nextConfig: RuntimeConfig = merged;
      const nextEnvScope = getEnvScope(nextConfig.executionMode, nextConfig);
      let peakSeededInRequest = false;

      // [BUG-09] Non-destructive Peak-Equity seeding BEFORE committing AUTO_LIVE mode / saving overrides,
      // so a concurrent reconciler tick never observes AUTO_LIVE with an unseeded peak!
      if (body.resetPeakEquity === true || nextMode !== current.executionMode) {
        if (nextMode === 'AUTO_LIVE') {
          const existingPeak = deps.store.getPeakEquityUsd('AUTO_LIVE', nextConfig.bybitEnvironment);
          if (body.resetPeakEquity === true || existingPeak === null) {
            let liveEquity: number | null = null;
            try {
              const wb = await deps.client.getWalletBalance('USDT', {
                useUtaTotalEquity: nextConfig.useUtaTotalEquity,
              });
              if (wb.totalEquityUsd > 0) liveEquity = wb.totalEquityUsd;
            } catch {
              // Will baseline on first successful wallet sync
            }
            deps.store.resetPeakEquityUsd(liveEquity, 'AUTO_LIVE', nextConfig.bybitEnvironment);
            if (liveEquity !== null) peakSeededInRequest = true;
          }
        } else {
          const existingShadowPeak = deps.store.getPeakEquityUsd('SHADOW');
          const shadowEq =
            deps.store.getKv<number>('shadow_equity_usd') ?? nextConfig.shadowEquityUsd;
          const zeroShadowTrades =
            deps.store.getOpenPositions('SHADOW').length === 0 &&
            deps.store.getClosedPositions(1, 'SHADOW').length === 0;
          const staleShadowPeak =
            zeroShadowTrades &&
            existingShadowPeak !== null &&
            Number.isFinite(shadowEq) &&
            shadowEq > 0 &&
            existingShadowPeak > shadowEq;
          if (body.resetPeakEquity === true || existingShadowPeak === null || staleShadowPeak) {
            deps.store.resetPeakEquityUsd(shadowEq, 'SHADOW');
            if (Number.isFinite(shadowEq) && shadowEq > 0) peakSeededInRequest = true;
          }
        }
      }

      deps.setConfig(nextConfig);
      deps.store.saveRuntimeConfigOverrides(
        {
          executionMode: nextConfig.executionMode,
          entryOrderType: nextConfig.entryOrderType,
          ...(nextConfig.e1EntryOrderType !== undefined
            ? { e1EntryOrderType: nextConfig.e1EntryOrderType }
            : {}),
          ...(nextConfig.s4bEntryOrderType !== undefined
            ? { s4bEntryOrderType: nextConfig.s4bEntryOrderType }
            : {}),
          chandelierMode: nextConfig.chandelierMode,
          breadthMode: nextConfig.breadthMode,
          riskPct: nextConfig.riskPct,
          s4bEnabled: nextConfig.s4bEnabled,
          s4bAllowLong: nextConfig.s4bAllowLong,
          e1MaxPitRank: nextConfig.e1MaxPitRank,
          s4bRiskPct: nextConfig.s4bRiskPct,
          inverseVolEnabled: nextConfig.inverseVolEnabled,
          cppiMode: nextConfig.cppiMode,
          e1AdverseFundingVetoBps: nextConfig.e1AdverseFundingVetoBps,
          s4bMaxSlPct: nextConfig.s4bMaxSlPct,
          htfSuperTrendFactor: nextConfig.htfSuperTrendFactor,
          htfAdxThreshold: nextConfig.htfAdxThreshold,
          ...(nextConfig.s4bRolloverEnabled !== undefined
            ? { s4bRolloverEnabled: nextConfig.s4bRolloverEnabled }
            : {}),
          ...(nextConfig.dynamicFundingSqueezeVetoEnabled !== undefined
            ? { dynamicFundingSqueezeVetoEnabled: nextConfig.dynamicFundingSqueezeVetoEnabled }
            : {}),
          ...(nextConfig.pitUniverseRotationEnabled !== undefined
            ? { pitUniverseRotationEnabled: nextConfig.pitUniverseRotationEnabled }
            : {}),
          ...(nextConfig.s4bPriorityAt00Utc !== undefined
            ? { s4bPriorityAt00Utc: nextConfig.s4bPriorityAt00Utc }
            : {}),
        },
        nextConfig.bybitEnvironment
      );

      if (body.resetCircuitBreaker === true) {
        deps.store.setCircuitBreakerResetAtMs(Date.now(), nextConfig.executionMode, nextEnvScope);
      }

      if (typeof body.safeModeHalted === 'boolean') {
        const isGlobalScope = body.scope === 'GLOBAL';
        const ksScope = isGlobalScope
          ? undefined
          : { mode: nextConfig.executionMode, bybitEnv: nextEnvScope };
        if (!body.safeModeHalted) {
          // [P1-LF-05] Do NOT wipe freshly seeded peak equity back to null in the same request!
          if (!peakSeededInRequest) {
            deps.store.resetPeakEquityUsd(null, nextConfig.executionMode, nextEnvScope);
          }
          deps.store.setCircuitBreakerResetAtMs(Date.now(), nextConfig.executionMode, nextEnvScope);
        }
        deps.store.setKillSwitchState(
          body.safeModeHalted,
          body.safeModeHalted ? 'Halted via Owner Config' : null,
          Date.now(),
          ksScope
        );
      }

      const resp: ApiConfigResponse = { ok: true, config: nextConfig };
      res.json(resp);
    });
  });

  router.post('/kill-switch', requireOwnerPin, (req: Request, res: Response) => {
    const config = deps.getConfig();
    const envScope = getEnvScope(config.executionMode, config);
    const current = deps.store.getKillSwitchState(config.executionMode, envScope);
    const globalKs = deps.store.getKillSwitchState();
    const body = (req.body ?? {}) as {
      halted?: unknown;
      reason?: unknown;
      resetCircuitBreaker?: unknown;
      scope?: unknown;
    };
    const nextHalted = typeof body.halted === 'boolean' ? body.halted : !current.halted;
    // Unlocking when global kill-switch is halted must clear GLOBAL scope (unless explicitly scoped otherwise)
    const isGlobalScope = body.scope === 'GLOBAL' || (!nextHalted && globalKs.halted && body.scope === undefined);
    const ksScope = isGlobalScope
      ? undefined
      : { mode: config.executionMode, bybitEnv: envScope };
    const reason = nextHalted
      ? typeof body.reason === 'string' && body.reason.trim()
        ? body.reason.trim()
        : 'Manual emergency kill-switch activated by Owner'
      : null;

    if (!nextHalted) {
      deps.store.resetPeakEquityUsd(null, config.executionMode, envScope);
      if (body.resetCircuitBreaker !== false) {
        deps.store.setCircuitBreakerResetAtMs(Date.now(), config.executionMode, envScope);
      }
    }
    deps.store.setKillSwitchState(nextHalted, reason, Date.now(), ksScope);
    res.json({
      ok: true,
      killSwitch: deps.store.getKillSwitchState(config.executionMode, envScope),
    });
  });

  // --- Standalone Read-Only Bear Pennant Semi-Auto Radar Endpoints (0% Auto-Execution) ---
  const radarService =
    deps.radar ??
    new BearPennantRadarService({
      store: deps.store,
      client: deps.client,
      getConfig: deps.getConfig,
    });

  router.get('/radar', maybeRequireReadAuth, (req: Request, res: Response) => {
    const rawLimit = Number(req.query.limit ?? 80);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 80;
    const isSummary = req.query.summary === '1' || req.query.summary === 'true';
    const rawSetups = deps.store.listRadarSetups(limit);
    const journalStats = computeRadarJournalStats(rawSetups);
    const setups = isSummary
      ? rawSetups.map((s) => ({
          ...s,
          geometry: { ...s.geometry, candles4h: [] },
        }))
      : rawSetups;
    const payload: ApiRadarResponse = {
      ok: true,
      timestampMs: Date.now(),
      lastScanAtMs: radarService.getLastScanAtMs(),
      geminiConfigured: radarService.isGeminiReady(),
      geminiModel: radarService.getGeminiModel(),
      btcMacroBear: radarService.getCachedBtcMacroBear(),
      activeCount: journalStats.activeCount,
      setups,
      journalStats,
    };
    res.json(payload);
  });

  router.get('/radar/:id', maybeRequireReadAuth, (req: Request, res: Response) => {
    const id = String(req.params.id ?? '').trim();
    if (!/^[A-Za-z0-9_-]{4,80}$/.test(id)) {
      res.status(400).json({ ok: false, error: 'Ungültige Setup-ID' });
      return;
    }
    const setup = deps.store.getRadarSetupById(id);
    if (!setup) {
      res.status(404).json({ ok: false, error: 'Radar-Setup nicht gefunden' });
      return;
    }
    res.json({ ok: true, setup });
  });

  router.post('/radar/scan', requireOwnerPin, async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { lookbackDays?: unknown };
      const rawDays = Number(body.lookbackDays ?? 0);
      const lookbackDays = Number.isFinite(rawDays)
        ? Math.max(0, Math.min(30, Math.floor(rawDays)))
        : 0;
      const result = await radarService.runScanCycle({
        force4hScan: true,
        lookbackDays,
        notifyFresh: lookbackDays === 0,
      });
      res.json({
        ok: true,
        scannedSymbols: result.scannedSymbols,
        newSetupsCount: result.newSetups.length,
        updatedLifecycleCount: result.updatedLifecycleCount,
        btcMacroBear: result.btcMacroBear,
        warnings: result.warnings,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  const ALLOWED_RADAR_DECISIONS = new Set<RadarUserDecision>([
    'UNDECIDED',
    'TAKE_FULL',
    'TAKE_HALF',
    'SKIP',
  ]);

  router.post('/radar/:id/decision', requireOwnerPin, (req: Request, res: Response) => {
    const id = String(req.params.id ?? '').trim();
    if (!/^[A-Za-z0-9_-]{4,80}$/.test(id)) {
      res.status(400).json({ ok: false, error: 'Ungültige Setup-ID' });
      return;
    }
    const existing = deps.store.getRadarSetupById(id);
    if (!existing) {
      res.status(404).json({ ok: false, error: 'Radar-Setup nicht gefunden' });
      return;
    }
    const body = (req.body ?? {}) as { decision?: unknown; note?: unknown };
    const decision = String(body.decision ?? '').trim() as RadarUserDecision;
    if (!ALLOWED_RADAR_DECISIONS.has(decision)) {
      res.status(400).json({
        ok: false,
        error: 'Ungültige Entscheidung (erlaubt: UNDECIDED, TAKE_FULL, TAKE_HALF, SKIP)',
      });
      return;
    }
    const rawNote = typeof body.note === 'string' ? body.note.trim() : '';
    const note = rawNote ? rawNote.slice(0, 240) : null;
    const updated = deps.store.updateRadarUserDecision(id, decision, note, Date.now());
    res.json({ ok: true, setup: updated });
  });

  router.post('/radar/:id/ai-review', requireOwnerPin, async (req: Request, res: Response) => {
    const id = String(req.params.id ?? '').trim();
    if (!/^[A-Za-z0-9_-]{4,80}$/.test(id)) {
      res.status(400).json({ ok: false, error: 'Ungültige Setup-ID' });
      return;
    }
    if (!radarService.isGeminiReady()) {
      res.status(503).json({
        ok: false,
        error: 'GEMINI_API_KEY ist nicht in .env konfiguriert (Ebene 2 optional)',
      });
      return;
    }
    try {
      const updated = await radarService.runAiReviewForSetup(id);
      res.json({ ok: true, setup: updated });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes('nicht gefunden') ? 404 : 502;
      res.status(status).json({ ok: false, error: msg });
    }
  });

  // --- Read-Only K13-F Spot Sidecar Dashboard Endpoints (0% Order Execution) ---
  router.get('/sidecars/k13f/status', maybeRequireReadAuth, (_req: Request, res: Response) => {
    try {
      const statusPayload = readK13fSidecarStatus({
        sqliteDbPath: deps.k13fSqliteDbPath,
        statusJsonPath: deps.k13fStatusJsonPath,
        minFreeUsdtPct: deps.k13fMinFreeUsdtPct,
      });
      res.status(200).json(statusPayload);
    } catch {
      res.status(200).json({
        ok: true,
        available: false,
        reason: 'SIDECAR_NOT_INITIALIZED',
      });
    }
  });

  router.get('/sidecars/k13f/tax-csv', requireOwnerPin, (req: Request, res: Response) => {
    const fetchSite = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
    if (fetchSite === 'cross-site') {
      res.status(403).json({ ok: false, error: 'Cross-site CSV export blocked' });
      return;
    }

    const rawMode = typeof req.query.mode === 'string' ? req.query.mode.trim().toUpperCase() : '';
    let modeFilter: 'SHADOW' | 'DEMO_LIVE' | 'LIVE' | 'ALL' = 'ALL';
    if (rawMode !== '') {
      if (rawMode === 'SHADOW' || rawMode === 'DEMO_LIVE' || rawMode === 'LIVE' || rawMode === 'ALL') {
        modeFilter = rawMode;
      } else {
        res.status(400).json({ ok: false, error: 'Ungültiger mode-Filter (erlaubt: SHADOW, DEMO_LIVE, LIVE, ALL)' });
        return;
      }
    }

    const rawYear = typeof req.query.year === 'string' ? req.query.year.trim() : '';
    if (rawYear !== '' && !/^\d{4}$/.test(rawYear)) {
      res.status(400).json({ ok: false, error: 'Ungültiges year-Format (erwartet YYYY)' });
      return;
    }
    const yearFilter = rawYear !== '' ? Number(rawYear) : undefined;

    const { csv } = readK13fTaxLedgerCsv({
      sqliteDbPath: deps.k13fSqliteDbPath,
      mode: modeFilter,
      year: yearFilter,
    });

    const scopeParts = [
      modeFilter.toLowerCase(),
      ...(yearFilter !== undefined ? [String(yearFilter)] : []),
    ];
    const scopeLabel = scopeParts.join('-').replace(/[^a-z0-9_-]/g, '');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="apex-k13f-tax-ledger-${scopeLabel || 'all'}.csv"`
    );
    res.status(200).send(csv);
  });

  return router;
}
