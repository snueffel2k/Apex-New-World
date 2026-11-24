import express, { type Request, type Response, type Router } from 'express';
import type {
  ApiConfigResponse,
  ApiConfigUpdateRequest,
  ApiPositionsResponse,
  ApiScanResponse,
  ApiStateResponse,
  BreadthMode,
  ExecutionMode,
  RuntimeConfig,
  SafetyStatus,
} from '../../shared/types.ts';
import { clampRiskPct } from '../config/runtimeConfig.ts';
import type { SqliteStoreV7 } from '../db/sqliteStoreV7.ts';
import type { BybitV5Client } from '../execution/bybitV5Client.ts';
import type { ExecutionEngineV7 } from '../execution/executionEngineV7.ts';
import {
  buildOwnerCookieHeader,
  createOwnerAuthMiddleware,
  DualPinRateLimiter,
  extractBearerToken,
  issueOwnerToken,
  OWNER_COOKIE_NAME,
  parseCookieValue,
  verifyOwnerToken,
  verifyPinConstantTime,
} from '../execution/ownerPinAuth.ts';
import { checkForeignBotCollision, evaluateSafe04 } from '../execution/safetyKernel.ts';
import { evaluateMacroStandDown } from '../quant/macroStandDown.ts';

export interface ApiRoutesDeps {
  store: SqliteStoreV7;
  client: BybitV5Client;
  engine: ExecutionEngineV7;
  getConfig: () => RuntimeConfig;
  setConfig: (next: RuntimeConfig) => void;
  getOwnerPin?: () => string | undefined;
  getVaultSecret?: () => string | undefined;
  rateLimiter?: DualPinRateLimiter;
}

function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function isRequestSecure(req: Request): boolean {
  return Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
}

function isAuthConfigured(pin: string | undefined, secret: string | undefined): boolean {
  return Boolean(
    pin &&
      pin.trim() !== '' &&
      pin !== 'REPLACE_WITH_CUSTOM_PIN' &&
      secret &&
      secret.trim() !== '' &&
      secret !== 'REPLACE_WITH_STRONG_HMAC_SECRET'
  );
}

export function createApiRouter(deps: ApiRoutesDeps): Router {
  const router = express.Router();
  const getOwnerPin = deps.getOwnerPin ?? (() => process.env.OWNER_PIN);
  const getVaultSecret = deps.getVaultSecret ?? (() => process.env.APEX_VAULT_SECRET);
  const rateLimiter = deps.rateLimiter ?? new DualPinRateLimiter();
  const requireOwnerPin = createOwnerAuthMiddleware({ getVaultSecret });

  router.get('/health', (_req: Request, res: Response) => {
    const config = deps.getConfig();
    res.json({
      ok: true,
      service: 'apex-v7-pure-quant',
      version: '7.0.0',
      executionMode: config.executionMode,
      timestampMs: Date.now(),
    });
  });

  router.get('/auth/status', (req: Request, res: Response) => {
    const pin = getOwnerPin();
    const secret = getVaultSecret();
    const bearer = extractBearerToken(req.headers.authorization);
    const cookieToken = parseCookieValue(req.headers.cookie, OWNER_COOKIE_NAME);
    const authenticated =
      verifyOwnerToken(bearer, secret) || verifyOwnerToken(cookieToken, secret);

    res.json({
      ok: true,
      authenticated,
      authConfigured: isAuthConfigured(pin, secret),
    });
  });

  router.post('/auth/login', (req: Request, res: Response) => {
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
    if (!isAuthConfigured(pin, secret) || !secret) {
      res.status(503).json({
        ok: false,
        error: 'OWNER_PIN and APEX_VAULT_SECRET must be configured on the server',
      });
      return;
    }

    const body = (req.body ?? {}) as { pin?: unknown };
    const inputPin = typeof body.pin === 'string' ? body.pin : '';
    if (!verifyPinConstantTime(inputPin, pin)) {
      res.status(401).json({ ok: false, error: 'Invalid Owner PIN' });
      return;
    }

    rateLimiter.resetIp(clientIp);
    const token = issueOwnerToken(secret);
    res.setHeader('Set-Cookie', buildOwnerCookieHeader(token, isRequestSecure(req)));
    res.json({ ok: true, authenticated: true });
  });

  router.post('/auth/logout', (req: Request, res: Response) => {
    const secure = isRequestSecure(req);
    const expired = `${OWNER_COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0${secure ? '; Secure; SameSite=None; Partitioned' : '; SameSite=Lax'}`;
    res.setHeader('Set-Cookie', expired);
    res.json({ ok: true, authenticated: false });
  });

  router.get('/state', async (_req: Request, res: Response) => {
    const nowMs = Date.now();
    const config = deps.getConfig();
    const openPositions = deps.store.getOpenPositions();
    const pendingOrders = deps.store.getPendingOrders();
    const killState = deps.store.getKillSwitchState();

    let currentEquityUsd =
      deps.store.getKv<number>('shadow_equity_usd') ?? config.shadowEquityUsd;
    let foreignBotDetected = false;
    let foreignBotDetails: string | null = null;
    let isolatedMarginVerified = config.executionMode === 'SHADOW';

    const hasKeys =
      Boolean(process.env.BYBIT_API_KEY && process.env.BYBIT_API_KEY !== 'YOUR_BYBIT_V5_API_KEY') ||
      config.executionMode === 'AUTO_LIVE';

    if (hasKeys) {
      try {
        const [liveOrders, livePositions, wallet] = await Promise.all([
          deps.client.getOpenOrders(),
          deps.client.getPositions(),
          config.executionMode === 'AUTO_LIVE'
            ? deps.client.getWalletBalance('USDT')
            : Promise.resolve(null),
        ]);
        if (wallet && wallet.totalEquityUsd > 0) {
          currentEquityUsd = wallet.totalEquityUsd;
        }
        const knownSymbols = new Set(openPositions.map((p) => p.symbol));
        const collision = checkForeignBotCollision(liveOrders, livePositions, knownSymbols);
        foreignBotDetected = collision.collisionDetected;
        foreignBotDetails = collision.warning;
        isolatedMarginVerified = true;
      } catch {
        // Public/unauthenticated mode or transient network issue; keep safe defaults
      }
    }

    deps.store.setPeakEquityUsd(currentEquityUsd);
    const peakEquityUsd = deps.store.getPeakEquityUsd() ?? currentEquityUsd;

    const closed24h = deps.store
      .getClosedPositionsSince(nowMs - 24 * 3600_000)
      .filter((p) => p.trueR !== null && p.closedAtMs !== null)
      .map((p) => ({ trueR: p.trueR as number, closedAtMs: p.closedAtMs as number }));

    const safe04 = evaluateSafe04({
      closedTrades24h: closed24h,
      nowMs,
      peakEquityUsd,
      currentEquityUsd,
      rolling24hLossCapR: config.rolling24hLossCapR,
      maxEquityDdPct: config.maxEquityDdPct,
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
    };

    const payload: ApiStateResponse = {
      ok: true,
      timestampMs: nowMs,
      config,
      safety,
      breadth: deps.store.getLatestBreadthSnapshot(),
      macroStandDown: evaluateMacroStandDown(nowMs),
      openPositions,
      pendingOrders,
      lastScanAtMs: deps.store.getKv<number>('last_scan_at_ms'),
    };
    res.json(payload);
  });

  router.get('/positions', (_req: Request, res: Response) => {
    const payload: ApiPositionsResponse = {
      ok: true,
      openPositions: deps.store.getOpenPositions(),
      closedPositions: deps.store.getClosedPositions(100),
      pendingOrders: deps.store.getPendingOrders(),
    };
    res.json(payload);
  });

  router.get('/signals', (req: Request, res: Response) => {
    const rawLimit = Number(req.query.limit ?? 120);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(300, Math.floor(rawLimit))) : 120;
    res.json({
      ok: true,
      signals: deps.store.getRecentSignals(limit),
    });
  });

  router.post('/scan', requireOwnerPin, async (_req: Request, res: Response) => {
    try {
      const result = await deps.engine.runHourlyScanCycle();
      const payload: ApiScanResponse = {
        ok: true,
        timestampMs: result.timestampMs,
        scannedSymbols: result.scannedSymbols,
        signalsFound: result.freshSignals.length,
        signals: result.allSignals.filter((s) => s.passesE1Pure).slice(0, 100),
        breadth: result.breadth,
        macroStandDown: result.macroStandDown,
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
    const current = deps.getConfig();
    const body = (req.body ?? {}) as ApiConfigUpdateRequest;

    const nextMode: ExecutionMode =
      body.executionMode === 'AUTO_LIVE' || body.executionMode === 'SHADOW'
        ? body.executionMode
        : current.executionMode;

    const nextBreadth: BreadthMode =
      body.breadthMode === 'ALL40_40PCT' || body.breadthMode === 'MAJ10_50PCT'
        ? body.breadthMode
        : current.breadthMode;

    const nextRiskPct =
      typeof body.riskPct === 'number'
        ? clampRiskPct(body.riskPct, current.maxRiskPct)
        : current.riskPct;

    if (nextMode === 'AUTO_LIVE' && current.executionMode !== 'AUTO_LIVE') {
      try {
        const [liveOrders, livePositions] = await Promise.all([
          deps.client.getOpenOrders(),
          deps.client.getPositions(),
        ]);
        const knownSymbols = new Set(deps.store.getOpenPositions().map((p) => p.symbol));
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
          error: `Cannot enable AUTO_LIVE: Bybit V5 collision check failed (${err instanceof Error ? err.message : String(err)})`,
        };
        res.status(502).json(resp);
        return;
      }
    }

    const nextConfig: RuntimeConfig = {
      ...current,
      executionMode: nextMode,
      breadthMode: nextBreadth,
      riskPct: nextRiskPct,
      htfSuperTrendFactor:
        typeof body.htfSuperTrendFactor === 'number' && body.htfSuperTrendFactor > 0
          ? body.htfSuperTrendFactor
          : current.htfSuperTrendFactor,
      htfAdxThreshold:
        typeof body.htfAdxThreshold === 'number' && body.htfAdxThreshold >= 0
          ? body.htfAdxThreshold
          : current.htfAdxThreshold,
    };

    deps.setConfig(nextConfig);
    deps.store.saveRuntimeConfigOverrides({
      executionMode: nextConfig.executionMode,
      breadthMode: nextConfig.breadthMode,
      riskPct: nextConfig.riskPct,
      htfSuperTrendFactor: nextConfig.htfSuperTrendFactor,
      htfAdxThreshold: nextConfig.htfAdxThreshold,
    });

    if (nextMode !== current.executionMode) {
      let liveEquity: number | null = null;
      if (nextMode === 'AUTO_LIVE') {
        try {
          const wb = await deps.client.getWalletBalance('USDT');
          if (wb.totalEquityUsd > 0) liveEquity = wb.totalEquityUsd;
        } catch {
          // Will re-baseline on first successful wallet sync
        }
      }
      deps.store.resetPeakEquityUsd(liveEquity);
      if (typeof body.safeModeHalted !== 'boolean') {
        deps.store.setKillSwitchState(false, null, Date.now());
      }
    }

    if (typeof body.safeModeHalted === 'boolean') {
      if (!body.safeModeHalted) {
        deps.store.resetPeakEquityUsd(null);
      }
      deps.store.setKillSwitchState(
        body.safeModeHalted,
        body.safeModeHalted ? 'Halted via Owner Config' : null
      );
    }

    const resp: ApiConfigResponse = { ok: true, config: nextConfig };
    res.json(resp);
  });

  router.post('/kill-switch', requireOwnerPin, (req: Request, res: Response) => {
    const current = deps.store.getKillSwitchState();
    const body = (req.body ?? {}) as { halted?: unknown; reason?: unknown };
    const nextHalted = typeof body.halted === 'boolean' ? body.halted : !current.halted;
    const reason = nextHalted
      ? typeof body.reason === 'string' && body.reason.trim()
        ? body.reason.trim()
        : 'Manual emergency kill-switch activated by Owner'
      : null;

    if (!nextHalted) {
      deps.store.resetPeakEquityUsd(null);
    }
    deps.store.setKillSwitchState(nextHalted, reason, Date.now());
    res.json({
      ok: true,
      killSwitch: deps.store.getKillSwitchState(),
    });
  });

  return router;
}
