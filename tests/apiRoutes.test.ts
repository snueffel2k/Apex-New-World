import assert from 'node:assert/strict';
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
    // 1. Health & State (exposes bybitEnvironment, real isolatedMarginVerified=false for REGULAR_MARGIN)
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      executionMode: string;
      bybitEnvironment: string;
    };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.executionMode, 'SHADOW');
    assert.equal(healthJson.bybitEnvironment, 'DEMO');

    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const stateJson = (await stateRes.json()) as {
      ok: boolean;
      config: { riskPct: number; bybitEnvironment: string; liveExecutionPermitted: boolean };
      safety: { isolatedMarginVerified: boolean; foreignBotDetected: boolean };
    };
    assert.equal(stateJson.ok, true);
    assert.equal(stateJson.config.riskPct, 1.0);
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

    // 4. Config clamps riskPct > 2.5% down to 2.5% and updates breadthMode
    const cfgUpdate = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: baseUrl,
      },
      body: JSON.stringify({ riskPct: 9.0, breadthMode: 'MAJ10_50PCT' }),
    });
    assert.equal(cfgUpdate.status, 200);
    const cfgJson = (await cfgUpdate.json()) as {
      ok: boolean;
      config: { riskPct: number; breadthMode: string };
    };
    assert.equal(cfgJson.config.riskPct, 2.5);
    assert.equal(cfgJson.config.breadthMode, 'MAJ10_50PCT');

    // 5. Foreign-bot collision blocks AUTO_LIVE with 409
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
    accountMarginMode = 'ISOLATED_MARGIN';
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
    assert.equal(srv.store.getKillSwitchState().halted, true, 'Mode switch must NOT clear active kill-switch');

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
