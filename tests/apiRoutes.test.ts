import assert from 'node:assert/strict';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { createApexV7Server } from '../server.ts';
import { BybitV5Client, type BybitTransport } from '../src/server/execution/bybitV5Client.ts';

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
    testnet: true,
    transport,
  });
}

test('API routes enforce Owner PIN, clamp riskPct <= 2.5%, toggle kill-switch, and block AUTO_LIVE on foreign-bot collision', async () => {
  let foreignOrder = true;
  const mockClient = makeMockBybitClient({ foreignOrder: true });
  // Override getOpenOrders dynamically to test both blocked and clean states
  const origGetOpenOrders = mockClient.getOpenOrders.bind(mockClient);
  mockClient.getOpenOrders = async () => (foreignOrder ? origGetOpenOrders() : []);

  const srv = await createApexV7Server({
    dbPath: ':memory:',
    client: mockClient,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    getOwnerPin: () => '998877',
    getVaultSecret: () => 'super-strong-test-vault-secret-123456',
  });

  const httpSrv = await srv.start(0);
  const { port } = httpSrv.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health & State
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { ok: boolean; executionMode: string };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.executionMode, 'SHADOW');

    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const stateJson = (await stateRes.json()) as { ok: boolean; config: { riskPct: number } };
    assert.equal(stateJson.ok, true);
    assert.equal(stateJson.config.riskPct, 1.0);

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

    // 6. Clean account allows AUTO_LIVE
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

    // 7. Kill-switch toggle
    const ksRes = await fetch(`${baseUrl}/api/kill-switch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: baseUrl,
      },
      body: JSON.stringify({}),
    });
    assert.equal(ksRes.status, 200);
    const ksJson = (await ksRes.json()) as { ok: boolean; killSwitch: { halted: boolean } };
    assert.equal(ksJson.killSwitch.halted, true);

    // 8. Logout
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: baseUrl },
    });
    assert.equal(logoutRes.status, 200);
  } finally {
    await srv.shutdown();
  }
});
