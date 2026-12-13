import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { createApexV7Server } from '../server.ts';
import { BybitV5Client, type BybitTransport } from '../src/server/execution/bybitV5Client.ts';
import { computeTotpCode, generateTotpSecret } from '../src/server/execution/ownerPinAuth.ts';

function makeMockBybitClient(opts: { foreignOrder?: boolean; unknownPosition?: boolean } = {}): BybitV5Client {
  const transport: BybitTransport = async (req) => {
    const url = new URL(req.url);
    if (url.pathname === '/v5/order/realtime') {
      const list = opts.foreignOrder
        ? [
            {
              orderId: 'legacy-1',
              orderLinkId: 'apex-legacy-123',
              symbol: 'BTCUSDT',
              side: 'Buy',
              orderType: 'Limit',
              price: '60000',
              qty: '0.01',
              leavesQty: '0.01',
              cumExecQty: '0',
              avgPrice: '0',
              orderStatus: 'New',
              timeInForce: 'PostOnly',
              createdTime: String(Date.now()),
              updatedTime: String(Date.now()),
            },
          ]
        : [];
      return { statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list } }) };
    }
    if (url.pathname === '/v5/position/list') {
      const list = opts.unknownPosition
        ? [
            {
              symbol: 'ETHUSDT',
              side: 'Buy',
              size: '0.5',
              avgPrice: '3000',
              markPrice: '3010',
              leverage: '5',
              tradeMode: 1,
              stopLoss: '2900',
              trailingStop: '0',
              unrealisedPnl: '5',
              cumRealisedPnl: '0',
              positionIdx: 0,
            },
          ]
        : [];
      return { statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list } }) };
    }
    if (url.pathname === '/v5/account/info') {
      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: { marginMode: 'ISOLATED_MARGIN', unifiedMarginStatus: 6 },
        }),
      };
    }
    if (url.pathname === '/v5/account/wallet-balance') {
      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: { list: [{ totalEquity: '10000', coin: [{ coin: 'USDT', walletBalance: '10000', equity: '10000' }] }] },
        }),
      };
    }
    if (url.pathname === '/v5/market/kline') {
      return {
        statusCode: 200,
        body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }),
      };
    }
    return { statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }) };
  };

  return new BybitV5Client({
    apiKey: 'test-key',
    apiSecret: 'test-secret',
    environment: 'DEMO',
    transport,
  });
}

test('API routes enforce Owner PIN, liveExecutionPermitted, BYBIT_ENV, isolatedMarginVerified, kill-switch persistence, and JSON 404/400', async () => {
  let foreignOrder = true;
  let accountMarginMode = 'REGULAR_MARGIN';
  const mockClient = makeMockBybitClient({ foreignOrder: true });
  // Override getOpenOrders & getAccountInfo dynamically to test blocked/clean states & real margin check
  const origGetOpenOrders = mockClient.getOpenOrders.bind(mockClient);
  mockClient.getOpenOrders = async () => (foreignOrder ? origGetOpenOrders() : []);
  mockClient.getAccountInfo = async () => ({
    marginMode: accountMarginMode,
    unifiedMarginStatus: 6,
  });

  // P0-8: First start in development mode WITHOUT ALLOW_DEV_LIVE_TRADING -> POST /api/config AUTO_LIVE must return 403!
  const devSrv = await createApexV7Server({
    dbPath: ':memory:',
    client: mockClient,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    getOwnerPin: () => '998877',
    getVaultSecret: () => 'super-strong-test-vault-secret-123456',
    env: { NODE_ENV: 'development', BYBIT_ENV: 'DEMO', ALLOW_DEV_LIVE_TRADING: 'false' },
  });
  const devHttp = await devSrv.start(0);
  const devUrl = `http://127.0.0.1:${(devHttp.address() as AddressInfo).port}`;
  try {
    const loginRes = await fetch(`${devUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '998877' }),
    });
    const devCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];
    const forbiddenLive = await fetch(`${devUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devCookie, Origin: devUrl },
      body: JSON.stringify({ executionMode: 'AUTO_LIVE' }),
    });
    assert.equal(forbiddenLive.status, 403);
  } finally {
    await devSrv.shutdown();
  }

  // Now start in production mode with BYBIT_ENV=DEMO (ALLOW_DEV_LIVE_TRADING=false MUST still permit AUTO_LIVE in production!)
  const srv = await createApexV7Server({
    dbPath: ':memory:',
    client: mockClient,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    getOwnerPin: () => '998877',
    getVaultSecret: () => 'super-strong-test-vault-secret-123456',
    env: { NODE_ENV: 'production', BYBIT_ENV: 'DEMO', ALLOW_DEV_LIVE_TRADING: 'false' },
  });

  const httpSrv = await srv.start(0);
  const { port } = httpSrv.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health & State (exposes version 7.1.0, bybitEnvironment, v7.1 Dual-Sleeve defaults, real isolatedMarginVerified=false for REGULAR_MARGIN)
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      version: string;
      executionMode: string;
      bybitEnvironment: string;
    };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.version, '7.1.0');
    assert.equal(healthJson.executionMode, 'SHADOW');
    assert.equal(healthJson.bybitEnvironment, 'DEMO');

    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const stateJson = (await stateRes.json()) as {
      ok: boolean;
      config: {
        riskPct: number;
        s4bEnabled: boolean;
        s4bRiskPct: number;
        maxOpenSlots: number;
        maxSameDir: number;
        e1MaxSlots: number;
        e1MaxSameDir: number;
        s4bMaxSlots: number;
        s4bMaxSameDir: number;
        inverseVolEnabled: boolean;
        cppiMode: string;
        e1AdverseFundingVetoBps: number;
        s4bMaxSlPct: number;
        bybitEnvironment: string;
        liveExecutionPermitted: boolean;
      };
      safety: { isolatedMarginVerified: boolean; foreignBotDetected: boolean };
    };
    assert.equal(stateJson.ok, true);
    assert.equal(stateJson.config.riskPct, 0.75);
    assert.equal(stateJson.config.s4bEnabled, true);
    assert.equal(stateJson.config.s4bRiskPct, 0.75);
    assert.equal(stateJson.config.maxOpenSlots, 5);
    assert.equal(stateJson.config.maxSameDir, 3);
    assert.equal(stateJson.config.e1MaxSlots, 3);
    assert.equal(stateJson.config.e1MaxSameDir, 2);
    assert.equal(stateJson.config.s4bMaxSlots, 2);
    assert.equal(stateJson.config.s4bMaxSameDir, 2);
    assert.equal(stateJson.config.inverseVolEnabled, true);
    assert.equal(stateJson.config.cppiMode, 'OFF');
    assert.equal(stateJson.config.e1AdverseFundingVetoBps, 2.0);
    assert.equal(stateJson.config.s4bMaxSlPct, 4.5);
    assert.equal(stateJson.config.bybitEnvironment, 'DEMO');
    assert.equal(stateJson.config.liveExecutionPermitted, true);
    assert.equal(stateJson.safety.foreignBotDetected, true);
    assert.equal(stateJson.safety.isolatedMarginVerified, false);

    // P3-2: Unknown API path returns JSON 404, invalid JSON body returns JSON 400
    const notFoundRes = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(notFoundRes.status, 404);
    const notFoundJson = (await notFoundRes.json()) as { ok: boolean };
    assert.equal(notFoundJson.ok, false);

    const badJsonRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    assert.equal(badJsonRes.status, 400);
    const badJson = (await badJsonRes.json()) as { ok: boolean };
    assert.equal(badJson.ok, false);

    const posRes = await fetch(`${baseUrl}/api/positions`);
    assert.equal(posRes.status, 200);

    // 2. Protected routes reject unauthenticated calls
    const unauthCfg = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ riskPct: 2.0 }),
    });
    assert.equal(unauthCfg.status, 401);

    // 3. Wrong PIN -> 401, Correct PIN -> 200 + cookie
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '000000' }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '998877' }),
    });
    assert.equal(goodLogin.status, 200);
    const setCookie = goodLogin.headers.get('set-cookie');
    assert.ok(setCookie && setCookie.includes('apex_v7_owner='));
    const cookiePair = setCookie.split(';')[0];

    // 4. Config clamps v7.1 controls (upper/lower bounds + explicit 0 disable) and persists across /api/state
    const cfgUpperClamp = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: baseUrl,
      },
      body: JSON.stringify({
        riskPct: 9.0,
        s4bEnabled: false,
        s4bRiskPct: 8.5,
        inverseVolEnabled: false,
        cppiMode: 'STD',
        e1AdverseFundingVetoBps: 99.0,
        s4bMaxSlPct: 12.0,
        breadthMode: 'MAJ10_50PCT',
      }),
    });
    assert.equal(cfgUpperClamp.status, 200);
    const cfgUpperJson = (await cfgUpperClamp.json()) as {
      ok: boolean;
      config: {
        riskPct: number;
        s4bEnabled: boolean;
        s4bRiskPct: number;
        inverseVolEnabled: boolean;
        cppiMode: string;
        e1AdverseFundingVetoBps: number;
        s4bMaxSlPct: number;
        breadthMode: string;
      };
    };
    assert.equal(cfgUpperJson.config.riskPct, 2.5);
    assert.equal(cfgUpperJson.config.s4bEnabled, false);
    assert.equal(cfgUpperJson.config.s4bRiskPct, 2.5);
    assert.equal(cfgUpperJson.config.inverseVolEnabled, false);
    assert.equal(cfgUpperJson.config.cppiMode, 'STD');
    assert.equal(cfgUpperJson.config.e1AdverseFundingVetoBps, 25.0);
    assert.equal(cfgUpperJson.config.s4bMaxSlPct, 8.0);
    assert.equal(cfgUpperJson.config.breadthMode, 'MAJ10_50PCT');

    // Verify lower clamping & explicit 0 disable
    const cfgLowerClamp = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: baseUrl,
      },
      body: JSON.stringify({
        s4bRiskPct: 0.01,
        e1AdverseFundingVetoBps: 0.1,
        s4bMaxSlPct: 1.0,
      }),
    });
    assert.equal(cfgLowerClamp.status, 200);
    const cfgLowerJson = (await cfgLowerClamp.json()) as {
      config: { s4bRiskPct: number; e1AdverseFundingVetoBps: number; s4bMaxSlPct: number };
    };
    assert.equal(cfgLowerJson.config.s4bRiskPct, 0.1);
    assert.equal(cfgLowerJson.config.e1AdverseFundingVetoBps, 0.5);
    assert.equal(cfgLowerJson.config.s4bMaxSlPct, 2.0);

    const cfgDisableGuards = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: baseUrl,
      },
      body: JSON.stringify({
        s4bEnabled: true,
        s4bRiskPct: 1.1,
        inverseVolEnabled: false,
        cppiMode: 'STD',
        e1AdverseFundingVetoBps: 0,
        s4bMaxSlPct: 0,
      }),
    });
    assert.equal(cfgDisableGuards.status, 200);
    const cfgDisableJson = (await cfgDisableGuards.json()) as {
      config: { e1AdverseFundingVetoBps: number; s4bMaxSlPct: number };
    };
    assert.equal(cfgDisableJson.config.e1AdverseFundingVetoBps, 0);
    assert.equal(cfgDisableJson.config.s4bMaxSlPct, 0);

    // Apply custom v7.1 values and verify persistence in GET /api/state + SQLite kv overrides
    const cfgUpdate = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: baseUrl,
      },
      body: JSON.stringify({
        riskPct: 1.25,
        s4bEnabled: false,
        s4bRiskPct: 0.9,
        inverseVolEnabled: false,
        cppiMode: 'STD',
        e1AdverseFundingVetoBps: 3.25,
        s4bMaxSlPct: 5.5,
        breadthMode: 'MAJ10_50PCT',
      }),
    });
    assert.equal(cfgUpdate.status, 200);

    const stateAfterCfgRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateAfterCfgRes.status, 200);
    const stateAfterCfg = (await stateAfterCfgRes.json()) as {
      config: {
        riskPct: number;
        s4bEnabled: boolean;
        s4bRiskPct: number;
        inverseVolEnabled: boolean;
        cppiMode: string;
        e1AdverseFundingVetoBps: number;
        s4bMaxSlPct: number;
        breadthMode: string;
      };
    };
    assert.equal(stateAfterCfg.config.riskPct, 1.25);
    assert.equal(stateAfterCfg.config.s4bEnabled, false);
    assert.equal(stateAfterCfg.config.s4bRiskPct, 0.9);
    assert.equal(stateAfterCfg.config.inverseVolEnabled, false);
    assert.equal(stateAfterCfg.config.cppiMode, 'STD');
    assert.equal(stateAfterCfg.config.e1AdverseFundingVetoBps, 3.25);
    assert.equal(stateAfterCfg.config.s4bMaxSlPct, 5.5);
    assert.equal(stateAfterCfg.config.breadthMode, 'MAJ10_50PCT');

    const savedOverrides = srv.store.getRuntimeConfigOverrides();
    assert.equal(savedOverrides?.s4bEnabled, false);
    assert.equal(savedOverrides?.s4bRiskPct, 0.9);
    assert.equal(savedOverrides?.inverseVolEnabled, false);
    assert.equal(savedOverrides?.cppiMode, 'STD');
    assert.equal(savedOverrides?.e1AdverseFundingVetoBps, 3.25);
    assert.equal(savedOverrides?.s4bMaxSlPct, 5.5);

    // 5a. [P1-LF-05] Non-isolated account (REGULAR_MARGIN) blocks AUTO_LIVE with 409
    const blockedMargin = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: baseUrl,
      },
      body: JSON.stringify({ executionMode: 'AUTO_LIVE' }),
    });
    assert.equal(blockedMargin.status, 409);
    const blockedMarginJson = (await blockedMargin.json()) as { ok: boolean; error: string };
    assert.equal(blockedMarginJson.ok, false);
    assert.match(blockedMarginJson.error, /ISOLATED_MARGIN/);

    // 5b. Foreign-bot collision blocks AUTO_LIVE with 409 even when account is ISOLATED_MARGIN
    accountMarginMode = 'ISOLATED_MARGIN';
    const blockedLive = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: baseUrl,
      },
      body: JSON.stringify({ executionMode: 'AUTO_LIVE' }),
    });
    assert.equal(blockedLive.status, 409);
    const blockedJson = (await blockedLive.json()) as { ok: boolean; error: string };
    assert.equal(blockedJson.ok, false);
    assert.match(blockedJson.error, /apex-legacy-123/);

    // 6. Clean account allows AUTO_LIVE; verify isolatedMarginVerified becomes true when UTA returns ISOLATED_MARGIN
    foreignOrder = false;
    const allowedLive = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: baseUrl,
      },
      body: JSON.stringify({ executionMode: 'AUTO_LIVE' }),
    });
    assert.equal(allowedLive.status, 200);
    const allowedJson = (await allowedLive.json()) as { config: { executionMode: string } };
    assert.equal(allowedJson.config.executionMode, 'AUTO_LIVE');

    await srv.watchdog.refreshLiveSnapshot(true);
    const liveStateRes = await fetch(`${baseUrl}/api/state`);
    const liveState = (await liveStateRes.json()) as {
      safety: { isolatedMarginVerified: boolean; foreignBotDetected: boolean };
    };
    assert.equal(liveState.safety.isolatedMarginVerified, true);
    assert.equal(liveState.safety.foreignBotDetected, false);

    // 7. Kill-switch toggle AND verify mode switch does NOT implicitly clear kill-switch (P1-9)
    const ksRes = await fetch(`${baseUrl}/api/kill-switch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: baseUrl,
      },
      body: JSON.stringify({ halted: true }),
    });
    assert.equal(ksRes.status, 200);
    const ksJson = (await ksRes.json()) as { ok: boolean; killSwitch: { halted: boolean } };
    assert.equal(ksJson.killSwitch.halted, true);

    await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: baseUrl,
      },
      body: JSON.stringify({ executionMode: 'SHADOW' }),
    });
    assert.equal(
      srv.store.getKillSwitchState('AUTO_LIVE', srv.getConfig().bybitEnvironment).halted,
      true,
      'Mode switch must NOT clear active AUTO_LIVE scoped kill-switch'
    );

    // 8. POST /api/scan returns warnings & outcomes
    const scanRes = await fetch(`${baseUrl}/api/scan`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: baseUrl,
      },
      body: JSON.stringify({}),
    });
    assert.equal(scanRes.status, 200);
    const scanJson = (await scanRes.json()) as {
      ok: boolean;
      warnings: string[];
      outcomes: unknown[];
    };
    assert.equal(scanJson.ok, true);
    assert.ok(Array.isArray(scanJson.warnings));
    assert.ok(Array.isArray(scanJson.outcomes));

    // 9. Logout
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: baseUrl },
    });
    assert.equal(logoutRes.status, 200);
  } finally {
    await srv.shutdown();
  }
});

test('API auth enforces Google Authenticator TOTP 2FA when OWNER_TOTP_SECRET is configured and blocks code replay', async () => {
  const totpSecret = generateTotpSecret(20);
  const srv = await createApexV7Server({
    dbPath: ':memory:',
    client: makeMockBybitClient(),
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    env: { NODE_ENV: 'production', BYBIT_ENV: 'DEMO' },
    getOwnerPin: () => 'StrongOwnerPin2026!',
    getVaultSecret: () => 'super-strong-test-vault-secret-123456',
    getTotpSecret: () => totpSecret,
  });

  const httpSrv = await srv.start(0);
  const { port } = httpSrv.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const statusRes = await fetch(`${baseUrl}/api/auth/status`);
    const statusJson = (await statusRes.json()) as {
      authenticated: boolean;
      authConfigured: boolean;
      totpEnabled: boolean;
    };
    assert.equal(statusJson.authConfigured, true);
    assert.equal(statusJson.totpEnabled, true);
    assert.equal(statusJson.authenticated, false);

    // Missing TOTP code -> 401
    const missingTotp = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: 'StrongOwnerPin2026!' }),
    });
    assert.equal(missingTotp.status, 401);

    // Wrong TOTP code -> 401
    const wrongTotp = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: 'StrongOwnerPin2026!', totpCode: '000000' }),
    });
    assert.equal(wrongTotp.status, 401);

    // Valid PIN + valid TOTP code -> 200 + session cookie
    const currentCounter = Math.floor(Date.now() / 1000 / 30);
    const validCode = computeTotpCode(totpSecret, currentCounter);
    const okLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: 'StrongOwnerPin2026!', totpCode: validCode }),
    });
    assert.equal(okLogin.status, 200);
    assert.ok(okLogin.headers.get('set-cookie')?.includes('apex_v7_owner='));

    // Immediate replay of same 6-digit code -> 401
    const replayLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: 'StrongOwnerPin2026!', totpCode: validCode }),
    });
    assert.equal(replayLogin.status, 401);
  } finally {
    await srv.shutdown();
  }
});

test('POST /api/config v7.1 controls persist across full SQLite server restart', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-v71-api-cfg-'));
  const dbPath = path.join(tmpDir, 'apex_v71.sqlite');
  const commonOpts = {
    dbPath,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    getOwnerPin: () => '99887766',
    getVaultSecret: () => 'super-strong-test-vault-secret-123456',
    env: { NODE_ENV: 'production', BYBIT_ENV: 'DEMO' },
  };

  try {
    const srv1 = await createApexV7Server({ ...commonOpts, client: makeMockBybitClient() });
    const http1 = await srv1.start(0);
    const url1 = `http://127.0.0.1:${(http1.address() as AddressInfo).port}`;
    try {
      const loginRes = await fetch(`${url1}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '99887766' }),
      });
      const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];
      const postRes = await fetch(`${url1}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: url1 },
        body: JSON.stringify({
          riskPct: 1.0,
          s4bEnabled: false,
          s4bRiskPct: 0.6,
          inverseVolEnabled: false,
          cppiMode: 'STD',
          e1AdverseFundingVetoBps: 4.25,
          s4bMaxSlPct: 5.25,
        }),
      });
      assert.equal(postRes.status, 200);
    } finally {
      await srv1.shutdown();
    }

    const srv2 = await createApexV7Server({ ...commonOpts, client: makeMockBybitClient() });
    const http2 = await srv2.start(0);
    const url2 = `http://127.0.0.1:${(http2.address() as AddressInfo).port}`;
    try {
      const stateRes = await fetch(`${url2}/api/state`);
      assert.equal(stateRes.status, 200);
      const stateJson = (await stateRes.json()) as {
        config: {
          riskPct: number;
          s4bEnabled: boolean;
          s4bRiskPct: number;
          inverseVolEnabled: boolean;
          cppiMode: string;
          e1AdverseFundingVetoBps: number;
          s4bMaxSlPct: number;
        };
      };
      assert.equal(stateJson.config.riskPct, 1.0);
      assert.equal(stateJson.config.s4bEnabled, false);
      assert.equal(stateJson.config.s4bRiskPct, 0.6);
      assert.equal(stateJson.config.inverseVolEnabled, false);
      assert.equal(stateJson.config.cppiMode, 'STD');
      assert.equal(stateJson.config.e1AdverseFundingVetoBps, 4.25);
      assert.equal(stateJson.config.s4bMaxSlPct, 5.25);
    } finally {
      await srv2.shutdown();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GET /api/market/klines/:symbol returns normalized UTC-second candles and validates symbol/interval', async () => {
  const transport: BybitTransport = async (req) => {
    const url = new URL(req.url);
    if (url.pathname === '/v5/market/kline') {
      const symbol = url.searchParams.get('symbol');
      const interval = url.searchParams.get('interval');
      assert.equal(symbol, 'TRXUSDT');
      assert.equal(interval, '60');
      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              ['1700003600000', '0.3005', '0.3020', '0.2990', '0.3010', '1500'],
              ['1700000000000', '0.3000', '0.3015', '0.2985', '0.3005', '1200'],
            ],
          },
        }),
      };
    }
    return { statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }) };
  };

  const client = new BybitV5Client({
    apiKey: 'test-key',
    apiSecret: 'test-secret',
    environment: 'DEMO',
    transport,
  });

  const srv = await createApexV7Server({
    dbPath: ':memory:',
    client,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
  });
  const httpSrv = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}`;
  try {
    const okRes = await fetch(`${baseUrl}/api/market/klines/TRXUSDT?interval=60&limit=50`);
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as {
      ok: boolean;
      symbol: string;
      interval: string;
      candles: Array<{ time: number; open: number; high: number; low: number; close: number }>;
    };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.symbol, 'TRXUSDT');
    assert.equal(okJson.interval, '60');
    assert.equal(okJson.candles.length, 2);
    // Sorted oldest-first and converted to UTC seconds
    assert.equal(okJson.candles[0].time, 1700000000);
    assert.equal(okJson.candles[1].time, 1700003600);
    assert.equal(okJson.candles[1].close, 0.301);

    const badTfRes = await fetch(`${baseUrl}/api/market/klines/TRXUSDT?interval=24`);
    assert.equal(badTfRes.status, 400);

    const badSymRes = await fetch(`${baseUrl}/api/market/klines/INVALID$SYM?interval=60`);
    assert.equal(badSymRes.status, 400);
  } finally {
    await srv.shutdown();
  }
});

test('GET /api/state enriches open AUTO_LIVE positions with live Bybit TrailingStop triggerPrice and uPnL', async () => {
  const transport: BybitTransport = async (req) => {
    const url = new URL(req.url);
    if (url.pathname === '/v5/order/realtime') {
      const filter = url.searchParams.get('orderFilter');
      if (filter === 'StopOrder') {
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 0,
            retMsg: 'OK',
            result: {
              list: [
                {
                  orderId: 'trail-1',
                  orderLinkId: '',
                  symbol: 'TRXUSDT',
                  side: 'Buy',
                  orderType: 'Market',
                  stopOrderType: 'TrailingStop',
                  triggerPrice: '0.3055',
                  price: '0',
                  qty: '313',
                  leavesQty: '313',
                  cumExecQty: '0',
                  avgPrice: '0',
                  orderStatus: 'Untriggered',
                  timeInForce: 'IOC',
                  reduceOnly: true,
                  createdTime: String(Date.now()),
                  updatedTime: String(Date.now()),
                },
              ],
            },
          }),
        };
      }
      return { statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }) };
    }
    if (url.pathname === '/v5/position/list') {
      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              {
                symbol: 'TRXUSDT',
                side: 'Sell',
                size: '313',
                avgPrice: '0.3008',
                markPrice: '0.2976',
                leverage: '10',
                tradeMode: 1,
                stopLoss: '0.3066',
                trailingStop: '0.0093',
                unrealisedPnl: '1.0016',
                cumRealisedPnl: '0',
                positionIdx: 0,
              },
            ],
          },
        }),
      };
    }
    if (url.pathname === '/v5/account/info') {
      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: { marginMode: 'ISOLATED_MARGIN', unifiedMarginStatus: 6 },
        }),
      };
    }
    if (url.pathname === '/v5/account/wallet-balance') {
      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: { list: [{ totalEquity: '300.55', coin: [{ coin: 'USDT', walletBalance: '300.55', equity: '300.55' }] }] },
        }),
      };
    }
    return { statusCode: 200, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }) };
  };

  const client = new BybitV5Client({
    apiKey: 'test-key',
    apiSecret: 'test-secret',
    environment: 'DEMO',
    transport,
  });

  const srv = await createApexV7Server({
    dbPath: ':memory:',
    client,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    env: { NODE_ENV: 'production', BYBIT_ENV: 'DEMO', EXECUTION_MODE: 'AUTO_LIVE' },
  });
  srv.store.insertPosition({
    id: 'pos-trx-live-1',
    orderLinkId: 'v7-trx-1',
    signalId: 'sig-trx-1',
    sleeve: 'S4B_XSEC',
    symbol: 'TRXUSDT',
    side: 'SHORT',
    qty: 313,
    entryPrice: 0.3008,
    slPrice: 0.3066,
    trailingStopDist: 0.0093,
    activationPrice: 0.2973,
    trailR: 1.6,
    activationR: 0.6,
    timeStopHours: 120,
    riskUsd: 1.8154,
    slDistPct: 1.93,
    leverage: 10,
    marginMode: 'ISOLATED_MARGIN',
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    status: 'OPEN',
    openedAtMs: Date.now() - 3600_000,
    closedAtMs: null,
    exitPrice: null,
    realisedPnlUsd: null,
    feesUsd: 0,
    fundingUsd: 0,
    trueR: null,
    closeReason: null,
    hardwareStopVerified: true,
  });

  const httpSrv = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}`;
  try {
    const res = await fetch(`${baseUrl}/api/state`);
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      openPositions: Array<{
        symbol: string;
        liveTrailingStopPrice?: number | null;
        liveTrailingStopStatus?: string | null;
        liveMarkPrice?: number | null;
        liveUnrealisedPnlUsd?: number | null;
      }>;
    };
    assert.equal(json.openPositions.length, 1);
    assert.equal(json.openPositions[0].symbol, 'TRXUSDT');
    assert.equal(json.openPositions[0].liveTrailingStopPrice, 0.3055);
    assert.equal(json.openPositions[0].liveTrailingStopStatus, 'ACTIVE');
    assert.equal(json.openPositions[0].liveMarkPrice, 0.2976);
    assert.equal(json.openPositions[0].liveUnrealisedPnlUsd, 1.0016);
  } finally {
    await srv.shutdown();
  }
});

test('GET /api/attribution returns gateScorecard + 2-tier driftReport with mode/env isolation', async () => {
  const srv = await createApexV7Server({
    dbPath: ':memory:',
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    env: { NODE_ENV: 'production', BYBIT_ENV: 'DEMO', EXECUTION_MODE: 'AUTO_LIVE' },
  });
  const nowMs = Date.now();
  // Seed DEMO phantom (should appear under default AUTO_LIVE DEMO scope)
  srv.store.insertPhantomTradesBatch([
    {
      id: 'ph-demo-1',
      signalId: 'sig-demo-1',
      sleeve: 'E1_PURE',
      symbol: 'ETHUSDT',
      side: 'LONG',
      gateKey: 'E1_GUARD2_FUNDING',
      gateDetail: 'GUARD-2 Funding Veto: +0.025% >= +0.02%',
      singleGate: true,
      entryPrice: 3000,
      slPrice: 2940,
      trailR: 1.4,
      activationR: 0.4,
      limitTtlMs: 2_700_000,
      timeStopHours: 140,
      signalTsMs: nowMs - 6 * 3600_000,
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
      status: 'CLOSED',
      openedAtMs: nowMs - 5 * 3600_000,
      closedAtMs: nowMs - 3 * 3600_000,
      lastBarOpenMs: nowMs - 3 * 3600_000,
      extremePrice: 3010,
      trailingActive: false,
      currentStop: 2940,
      exitPrice: 2940,
      trueR: -1.0375,
      closeReason: 'SL_HIT',
      createdAtMs: nowMs - 6 * 3600_000,
      updatedAtMs: nowMs - 3 * 3600_000,
    },
    // Seed MAINNET phantom (must NOT leak into DEMO scope!)
    {
      id: 'ph-mainnet-1',
      signalId: 'sig-main-1',
      sleeve: 'E1_PURE',
      symbol: 'BTCUSDT',
      side: 'LONG',
      gateKey: 'E1_BREADTH_20D',
      gateDetail: 'Market Breadth below 0.50',
      singleGate: true,
      entryPrice: 90000,
      slPrice: 88200,
      trailR: 1.4,
      activationR: 0.4,
      limitTtlMs: 2_700_000,
      timeStopHours: 140,
      signalTsMs: nowMs - 6 * 3600_000,
      mode: 'AUTO_LIVE',
      bybitEnv: 'MAINNET',
      status: 'CLOSED',
      openedAtMs: nowMs - 5 * 3600_000,
      closedAtMs: nowMs - 2 * 3600_000,
      lastBarOpenMs: nowMs - 2 * 3600_000,
      extremePrice: 95000,
      trailingActive: true,
      currentStop: 92480,
      exitPrice: 92480,
      trueR: 1.34,
      closeReason: 'TRAILING_STOP',
      createdAtMs: nowMs - 6 * 3600_000,
      updatedAtMs: nowMs - 2 * 3600_000,
    },
  ]);

  const httpSrv = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}`;
  try {
    const res = await fetch(`${baseUrl}/api/attribution`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      mode: string;
      bybitEnv: string;
      gateScorecard: Array<{ gateKey: string; closedCount: number; savedR: number; verdict: string }>;
      driftReport: {
        overallStatus: string;
        sleeves: Array<{ scope: string; closedCount: number; status: string }>;
        executionPhysics: Array<{ id: string; severity: string }>;
      };
    };
    assert.equal(body.ok, true);
    assert.equal(body.mode, 'AUTO_LIVE');
    assert.equal(body.bybitEnv, 'DEMO');
    assert.equal(body.gateScorecard.length, 1);
    assert.equal(body.gateScorecard[0].gateKey, 'E1_GUARD2_FUNDING');
    assert.equal(body.gateScorecard[0].closedCount, 1);
    assert.ok(body.gateScorecard[0].savedR > 1.0, 'Blocking a -1.04R loser saves > +1.0R');
    const allSleeve = body.driftReport.sleeves.find((s) => s.scope === 'ALL');
    assert.ok(allSleeve);
    assert.equal(allSleeve.closedCount, 0);
    assert.equal(allSleeve.status, 'CALIBRATING');
    assert.equal(body.driftReport.executionPhysics.length, 6);
    assert.ok(body.driftReport.executionPhysics.some((c) => c.id === 'winner_miss_rate'));
    assert.ok(body.driftReport.executionPhysics.some((c) => c.id === 'stop_slippage'));

    // Explicit SHADOW mode filter must isolate completely from AUTO_LIVE DEMO
    const shadowRes = await fetch(`${baseUrl}/api/attribution?mode=SHADOW`);
    assert.equal(shadowRes.status, 200);
    const shadowBody = (await shadowRes.json()) as { mode: string; gateScorecard: unknown[] };
    assert.equal(shadowBody.mode, 'SHADOW');
    assert.equal(shadowBody.gateScorecard.length, 0);
  } finally {
    await srv.shutdown();
  }
});

test('P0-04 Regression: Scoped /api/kill-switch and /api/config unlocks NEVER wipe MAINNET or global emergency kill-switch (INV_09)', async () => {
  const srv = await createApexV7Server({
    dbPath: ':memory:',
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    getOwnerPin: () => '12345678',
    getVaultSecret: () => 'p0-04-test-vault-secret-32-chars!!',
    env: { NODE_ENV: 'production', BYBIT_ENV: 'DEMO' },
  });

  const httpSrv = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}`;
  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '12345678' }),
    });
    const cookiePair = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];

    const nowMs = Date.now();
    // Seed MAINNET 25% DD halt + DEMO halt + SHADOW halt
    srv.store.setKillSwitchState(true, 'MAINNET 25% DD halt', nowMs, {
      mode: 'AUTO_LIVE',
      bybitEnv: 'MAINNET',
    });
    srv.store.setKillSwitchState(true, 'DEMO halt', nowMs, {
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
    });
    srv.store.setKillSwitchState(true, 'SHADOW halt', nowMs, { mode: 'SHADOW' });

    // 1. Unlocking SHADOW via POST /api/kill-switch { halted: false } MUST NOT wipe MAINNET or DEMO!
    const shadowUnlockKs = await fetch(`${baseUrl}/api/kill-switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair, Origin: baseUrl },
      body: JSON.stringify({ halted: false }),
    });
    assert.equal(shadowUnlockKs.status, 200);
    assert.equal(srv.store.getKillSwitchState('SHADOW').halted, false);
    assert.equal(
      srv.store.getKillSwitchState('AUTO_LIVE', 'DEMO').halted,
      true,
      'SHADOW unlock must NOT wipe AUTO_LIVE DEMO kill-switch'
    );
    assert.equal(
      srv.store.getKillSwitchState('AUTO_LIVE', 'MAINNET').halted,
      true,
      'SHADOW unlock must NOT wipe AUTO_LIVE MAINNET kill-switch'
    );

    // 2. Unlocking SHADOW via POST /api/config { safeModeHalted: false } MUST NOT wipe MAINNET or global emergency halt!
    srv.store.setKillSwitchState(true, 'Global Emergency Kill-Switch', nowMs);
    const shadowUnlockCfg = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair, Origin: baseUrl },
      body: JSON.stringify({ safeModeHalted: false }),
    });
    assert.equal(shadowUnlockCfg.status, 200);
    assert.equal(
      srv.store.getKillSwitchState().halted,
      true,
      'Scoped /api/config unlock must NOT wipe global emergency kill-switch'
    );
    assert.equal(
      srv.store.getKillSwitchState('AUTO_LIVE', 'MAINNET').halted,
      true,
      'Scoped /api/config unlock must NOT wipe MAINNET kill-switch'
    );

    // 3. Explicit scope: 'GLOBAL' unlock clears global emergency halt and scoped halts cleanly
    const globalUnlock = await fetch(`${baseUrl}/api/kill-switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair, Origin: baseUrl },
      body: JSON.stringify({ halted: false, scope: 'GLOBAL' }),
    });
    assert.equal(globalUnlock.status, 200);
    assert.equal(srv.store.getKillSwitchState().halted, false);
    assert.equal(srv.store.getKillSwitchState('AUTO_LIVE', 'MAINNET').halted, false);
    assert.equal(srv.store.getKillSwitchState('AUTO_LIVE', 'DEMO').halted, false);
  } finally {
    await srv.shutdown();
  }
});

test('[P1-EL-03] GET /api/radar?summary=1 strips geometry.candles4h and GET /api/radar/:id returns full detail', async () => {
  const srv = await createApexV7Server({
    dbPath: ':memory:',
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    env: { NODE_ENV: 'test', BYBIT_ENV: 'DEMO', EXECUTION_MODE: 'SHADOW' },
  });
  const httpSrv = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}`;
  try {
    const nowMs = Date.now();
    const setupId = 'ETHUSDT_1796000000000';
    srv.store.insertRadarSetupIfAbsent({
      id: setupId,
      symbol: 'ETHUSDT',
      timeframe: '4h',
      side: 'SHORT',
      signalTsMs: nowMs - 3_600_000,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      grade: 'A',
      score: 4,
      retestLimitPrice: 2000,
      frontRunLimitPrice: 1995,
      slPrice: 2060,
      slDistPct: 3.0,
      tp1Price: 1880,
      tp2RefPrice: 1820,
      runawayPrice: 1880,
      upperInvalidatePrice: 2030,
      expiryTsMs: nowMs + 20 * 3_600_000,
      atr14: 35,
      status: 'ACTIVE',
      statusReason: null,
      shadowEntryPrice: null,
      shadowEntryTsMs: null,
      shadowTp1Hit: false,
      shadowStopPrice: 2060,
      shadowExitPrice: null,
      shadowExitTsMs: null,
      shadowNetR: null,
      userDecision: 'UNDECIDED',
      userNote: null,
      userDecidedAtMs: null,
      factors: {
        btcBear: true,
        coinBelowDailySma20: true,
        tier12: true,
        strongPole: true,
        tightSl: true,
        tier: 1,
        poleAtr: 3.4,
        convergeRatio: 0.45,
        rvol: 1.8,
        clv: 0.85,
        volDry: 0.65,
        fundingBp: 0.5,
        crowdedFundingWarn: false,
        apexOverlap: false,
        strictContained: true,
      },
      geometry: {
        poleHighTime: nowMs - 24 * 3_600_000,
        poleHighPrice: 2150,
        h1: { openTime: nowMs - 12 * 3_600_000, price: 2050 },
        h2: { openTime: nowMs - 8 * 3_600_000, price: 2035 },
        l1: { openTime: nowMs - 12 * 3_600_000, price: 1990 },
        l2: { openTime: nowMs - 8 * 3_600_000, price: 1995 },
        breakdownTime: nowMs - 4 * 3_600_000,
        breakdownClose: 1985,
        upperLineAtBrk: 2028,
        lowerLineAtBrk: 2000,
        dailySupportLevels: [1850],
        candles4h: [
          { openTime: nowMs - 8 * 3_600_000, open: 2010, high: 2035, low: 1995, close: 2020, volume: 1000 },
          { openTime: nowMs - 4 * 3_600_000, open: 2020, high: 2025, low: 1980, close: 1985, volume: 1500 },
        ],
      },
      aiReview: null,
    });

    // 1) summary=1 strips candles4h to [] while keeping activeCount and journalStats intact
    const sumRes = await fetch(`${baseUrl}/api/radar?limit=20&summary=1`);
    assert.equal(sumRes.status, 200);
    const sumJson = (await sumRes.json()) as {
      ok: boolean;
      activeCount: number;
      setups: Array<{ id: string; geometry: { candles4h: unknown[] } }>;
    };
    assert.equal(sumJson.ok, true);
    assert.equal(sumJson.activeCount, 1);
    assert.equal(sumJson.setups.length, 1);
    assert.equal(sumJson.setups[0].id, setupId);
    assert.equal(sumJson.setups[0].geometry.candles4h.length, 0);

    // 2) Full detail endpoint returns full candles4h
    const detailRes = await fetch(`${baseUrl}/api/radar/${encodeURIComponent(setupId)}`);
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as {
      ok: boolean;
      setup: { id: string; geometry: { candles4h: unknown[] } };
    };
    assert.equal(detailJson.ok, true);
    assert.equal(detailJson.setup.id, setupId);
    assert.equal(detailJson.setup.geometry.candles4h.length, 2);

    // 3) Invalid ID returns 400; missing ID returns 404
    const badRes = await fetch(`${baseUrl}/api/radar/bad!id`);
    assert.equal(badRes.status, 400);
    const missingRes = await fetch(`${baseUrl}/api/radar/MISSING_1234567890`);
    assert.equal(missingRes.status, 404);
  } finally {
    await srv.shutdown();
  }
});

test('Track 1 Regression: GET /api/export/trades.csv enforces auth, filters year/scope, and neutralizes CSV formula injection', async () => {
  const srv = await createApexV7Server({
    dbPath: ':memory:',
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    getOwnerPin: () => '12345678',
    getVaultSecret: () => 'csv-export-test-secret-32-chars!!',
    env: { NODE_ENV: 'production', BYBIT_ENV: 'DEMO', EXECUTION_MODE: 'AUTO_LIVE' },
  });

  const httpSrv = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}`;
  try {
    const t2025Open = Date.UTC(2025, 10, 1, 10, 0, 0);
    const t2025Close = Date.UTC(2025, 10, 2, 12, 0, 0);
    const t2026Open = Date.UTC(2026, 11, 5, 10, 0, 0);
    const t2026Close = Date.UTC(2026, 11, 6, 14, 0, 0);

    srv.store.insertPosition({
      id: 'pos_2025',
      orderLinkId: 'v7-d_2025',
      signalId: 'sig_2025',
      sleeve: 'E1_PURE',
      symbol: 'BTCUSDT',
      side: 'LONG',
      qty: 0.01,
      entryPrice: 90_000,
      slPrice: 88_200,
      trailingStopDist: 2_520,
      activationPrice: 90_720,
      riskUsd: 18,
      slDistPct: 2.0,
      leverage: 10,
      marginMode: 'ISOLATED_MARGIN',
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
      status: 'CLOSED',
      openedAtMs: t2025Open,
      closedAtMs: t2025Close,
      exitPrice: 88_100,
      realisedPnlUsd: -19.5,
      feesUsd: 0.68,
      fundingUsd: -0.1,
      trueR: -1.0833,
      closeReason: '=CMD|calc',
      hardwareStopVerified: true,
      lastActiveStopPrice: 88_200,
      stopSlippageBps: 11.34,
    });

    srv.store.insertPosition({
      id: 'pos_2026',
      orderLinkId: 'v7-d_2026',
      signalId: 'sig_2026',
      sleeve: 'S4B_XSEC',
      symbol: 'ETHUSDT',
      side: 'SHORT',
      qty: 0.5,
      entryPrice: 3_000,
      slPrice: 3_090,
      trailingStopDist: 144,
      activationPrice: 2_946,
      riskUsd: 45,
      slDistPct: 3.0,
      leverage: 10,
      marginMode: 'ISOLATED_MARGIN',
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
      status: 'CLOSED',
      openedAtMs: t2026Open,
      closedAtMs: t2026Close,
      exitPrice: 2_850,
      realisedPnlUsd: 73.8,
      feesUsd: 1.1,
      fundingUsd: 0.25,
      trueR: 1.64,
      closeReason: 'CHANDELIER_1_6R',
      hardwareStopVerified: true,
      lastActiveStopPrice: 2_848,
      stopSlippageBps: 7.02,
    });

    // 1. Unauthenticated must return 401
    const unauth = await fetch(`${baseUrl}/api/export/trades.csv`);
    assert.equal(unauth.status, 401);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '12345678' }),
    });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];

    // 2. Invalid year must return 400
    const badYear = await fetch(`${baseUrl}/api/export/trades.csv?year=abc`, {
      headers: { cookie },
    });
    assert.equal(badYear.status, 400);

    // 3. Full authenticated export returns header + 2 rows, formula-safe strings, unprefixed negative numbers
    const allRes = await fetch(`${baseUrl}/api/export/trades.csv`, {
      headers: { cookie },
    });
    assert.equal(allRes.status, 200);
    assert.match(allRes.headers.get('content-type') ?? '', /^text\/csv/);
    assert.match(allRes.headers.get('content-disposition') ?? '', /apex-v7-trades-auto_live-demo\.csv/);
    const csvText = await allRes.text();
    const lines = csvText.trim().split('\n');
    assert.equal(lines.length, 3);
    assert.ok(lines[0].startsWith('position_id,order_link_id,signal_id,mode,bybit_env,'));
    assert.ok(lines[0].includes('last_active_stop_price,stop_slippage_bps'));
    // Formula injection neutralized on close_reason string, negative numbers preserved bare
    assert.ok(lines[1].includes('"\'=CMD|calc"'));
    assert.ok(lines[1].includes(',-19.5,-1.0833,'));

    // 4. Year filter narrows to 2026 only
    const y2026Res = await fetch(`${baseUrl}/api/export/trades.csv?year=2026`, {
      headers: { cookie },
    });
    assert.equal(y2026Res.status, 200);
    const y2026Lines = (await y2026Res.text()).trim().split('\n');
    assert.equal(y2026Lines.length, 2);
    assert.ok(y2026Lines[1].includes('"pos_2026"'));
  } finally {
    await srv.shutdown();
  }
});




