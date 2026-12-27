import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApexV7Server } from '../server.ts';
import { openSqliteDbReadOnly } from '../src/server/db/readOnlySqlite.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import { BybitV5Client, type BybitHttpResponse, type BybitTransport } from '../src/server/execution/bybitV5Client.ts';
import {
  DualPinRateLimiter,
  isPlaceholderAuthSecret,
  isSameOriginForCookieMutation,
  isTotpSecretMalformed,
  isValidOwnerPinConfig,
  isValidVaultSecretConfig,
  issueOwnerToken,
  verifyOwnerToken,
} from '../src/server/execution/ownerPinAuth.ts';

function jsonRes(body: unknown, statusCode = 200): BybitHttpResponse {
  return { statusCode, body: JSON.stringify(body) };
}

// ============================================================================
// [Wave B-1] Placeholder / Min-Len Auth Validation, Fail-Closed Malformed TOTP, Bounded Rate Limiter & Strict CSRF
// ============================================================================
test('Wave B: ownerPinAuth rejects DEPLOY.md placeholders & short PINs, detects malformed TOTP, bounds rate-limiter Map, and enforces strict CSRF', () => {
  assert.equal(isPlaceholderAuthSecret('REPLACE_WITH_STRONG_8PLUS_PIN'), true);
  assert.equal(isPlaceholderAuthSecret('<64-zeichen-hex-random>'), true);
  assert.equal(isPlaceholderAuthSecret('CHANGE_ME_NOW'), true);
  assert.equal(isValidOwnerPinConfig('1234'), false, '4-char PIN must be rejected');
  assert.equal(isValidOwnerPinConfig('REPLACE_WITH_STRONG_8PLUS_PIN'), false);
  assert.equal(isValidOwnerPinConfig('StrongPin2026!'), true);

  assert.equal(isValidVaultSecretConfig('<64-zeichen-hex-random>'), false);
  assert.equal(isValidVaultSecretConfig('short-secret'), false);
  assert.equal(isValidVaultSecretConfig('strong-vault-secret-32-characters!'), true);

  assert.equal(isTotpSecretMalformed(''), false);
  assert.equal(isTotpSecretMalformed('REPLACE_WITH_TOTP_SECRET'), false);
  assert.equal(isTotpSecretMalformed('NOT!VALID!BASE32'), true);
  assert.equal(isTotpSecretMalformed('JBSWY3DP'), true, '< 10 decoded bytes must be treated as malformed');

  // v2 token supports server-side revocation before timestamp
  const secret = 'strong-vault-secret-32-characters!';
  const t0 = 1_798_000_000_000;
  const tok1 = issueOwnerToken(secret, 60_000, t0);
  assert.ok(tok1.startsWith('v2.'));
  assert.equal(verifyOwnerToken(tok1, secret, t0 + 1_000, null), true);
  assert.equal(verifyOwnerToken(tok1, secret, t0 + 1_000, t0), false, 'Token issued at/before revokedBeforeMs must be rejected');
  assert.equal(verifyOwnerToken(tok1, secret, t0 + 1_000, t0 - 1), true);

  // Bounded DualPinRateLimiter Map (prevents unbounded OOM growth on 1 GB VPS)
  let now = 10_000_000;
  const limiter = new DualPinRateLimiter({
    perIpMax: 5,
    globalMax: 200,
    windowMs: 60_000,
    maxTrackedIps: 15,
    nowFn: () => now,
  });
  for (let i = 0; i < 30; i++) {
    limiter.checkAndConsume(`198.51.100.${i + 1}`);
  }
  assert.ok(limiter.getTrackedIpCount() <= 15, `Expected <= 15 tracked IPs, got ${limiter.getTrackedIpCount()}`);

  // Strict CSRF Origin verification: default ports, scheme match, trustForwardedHost gate
  assert.equal(
    isSameOriginForCookieMutation({
      origin: 'https://apex.example.com',
      host: 'apex.example.com:443',
      expectedProto: 'https',
    }),
    true
  );
  assert.equal(
    isSameOriginForCookieMutation({
      origin: 'http://apex.example.com',
      host: 'apex.example.com',
      expectedProto: 'https',
    }),
    false,
    'HTTP origin must be rejected on HTTPS request'
  );
  assert.equal(
    isSameOriginForCookieMutation({
      origin: 'https://evil.example.com',
      host: 'apex.example.com',
      'x-forwarded-host': 'evil.example.com',
      trustForwardedHost: false,
    }),
    false,
    'Spoofed x-forwarded-host must be ignored when trustForwardedHost=false'
  );
});

// ============================================================================
// [Wave B-2] Fail-Closed Malformed TOTP Login (503), Server-Side Session Revocation & server.ts options.env Forwarding
// ============================================================================
test('Wave B: malformed TOTP blocks login with 503, logout revokes sessions server-side, and server.ts forwards options.env auth secrets', async () => {
  const client = new BybitV5Client({
    transport: async () => jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } }),
    retryDelayMs: 0,
  });

  // 1. Malformed OWNER_TOTP_SECRET MUST fail-closed with HTTP 503 (never silently downgrade to PIN-only!)
  const badTotpSrv = await createApexV7Server({
    dbPath: ':memory:',
    client,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    env: {
      NODE_ENV: 'production',
      BYBIT_ENV: 'DEMO',
      OWNER_PIN: 'WaveBPin2026!',
      APEX_VAULT_SECRET: 'wave-b-secret-key-32-characters!!',
      OWNER_TOTP_SECRET: 'NOT!VALID!BASE32',
    },
  });
  const badHttp = await badTotpSrv.start(0);
  const badUrl = `http://127.0.0.1:${(badHttp.address() as AddressInfo).port}`;
  try {
    const st = (await (await fetch(`${badUrl}/api/auth/status`)).json()) as {
      totpEnabled: boolean;
      totpMalformed: boolean;
    };
    assert.equal(st.totpEnabled, false);
    assert.equal(st.totpMalformed, true);

    const loginRes = await fetch(`${badUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: badUrl },
      body: JSON.stringify({ pin: 'WaveBPin2026!' }),
    });
    assert.equal(loginRes.status, 503);
  } finally {
    await badTotpSrv.shutdown();
  }

  // 2. Server-side session revocation on logout + options.env forwarding (no getOwnerPin/getVaultSecret overrides!)
  const srv = await createApexV7Server({
    dbPath: ':memory:',
    client,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    env: {
      NODE_ENV: 'production',
      BYBIT_ENV: 'DEMO',
      OWNER_PIN: 'WaveBPin2026!',
      APEX_VAULT_SECRET: 'wave-b-secret-key-32-characters!!',
    },
  });
  const httpSrv = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}`;
  try {
    const login1 = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ pin: 'WaveBPin2026!' }),
    });
    assert.equal(login1.status, 200);
    const cookie1 = (login1.headers.get('set-cookie') ?? '').split(';')[0];
    assert.ok(cookie1.includes('apex_v7_owner='));

    const statusBefore = (await (
      await fetch(`${baseUrl}/api/auth/status`, { headers: { Cookie: cookie1 } })
    ).json()) as { authenticated: boolean };
    assert.equal(statusBefore.authenticated, true);

    // Logout revokes cookie1 server-side
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie1, Origin: baseUrl },
    });
    assert.equal(logoutRes.status, 200);

    // Replaying old still-unexpired cookie1 MUST now fail with 401 and authenticated=false!
    const statusAfter = (await (
      await fetch(`${baseUrl}/api/auth/status`, { headers: { Cookie: cookie1 } })
    ).json()) as { authenticated: boolean };
    assert.equal(statusAfter.authenticated, false);

    const replayConfig = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie1, Origin: baseUrl },
      body: JSON.stringify({ riskPct: 0.6 }),
    });
    assert.equal(replayConfig.status, 401);

    // Immediate fresh re-login issues a newer v2 token that succeeds cleanly
    const login2 = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ pin: 'WaveBPin2026!' }),
    });
    assert.equal(login2.status, 200);
    const cookie2 = (login2.headers.get('set-cookie') ?? '').split(';')[0];
    const okConfig = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie2, Origin: baseUrl },
      body: JSON.stringify({ riskPct: 0.6 }),
    });
    assert.equal(okConfig.status, 200);
  } finally {
    await srv.shutdown();
  }
});

// ============================================================================
// [Wave B-3] Read-Only GET /state, POST /config Concurrency Mutex, Global Kill-Switch Unlock, Klines Cache Bucketing, CSV Cross-Site Guard & REQUIRE_AUTH_FOR_READS
// ============================================================================
test('Wave B: GET /state is read-only, POST /config serializes concurrent mutations & unlocks GLOBAL kill-switch, klines buckets cache keys, and cross-site CSV is blocked', async () => {
  let klineFetchCount = 0;
  let walletDelayMs = 0;
  const transport: BybitTransport = async (req) => {
    const url = new URL(req.url);
    if (url.pathname === '/v5/market/kline') {
      klineFetchCount++;
      const limit = Number(url.searchParams.get('limit') ?? 200);
      const list: string[][] = [];
      const baseTs = Date.UTC(2026, 11, 20, 0, 0, 0);
      for (let i = limit - 1; i >= 0; i--) {
        list.push([String(baseTs + i * 3_600_000), '50000', '50100', '49900', '50050', '100', '5005000']);
      }
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { list } });
    }
    if (url.pathname === '/v5/account/wallet-balance') {
      if (walletDelayMs > 0) {
        await new Promise((r) => setTimeout(r, walletDelayMs));
      }
      return jsonRes({
        retCode: 0,
        retMsg: 'OK',
        result: { list: [{ coin: [{ coin: 'USDT', equity: '700', availableToWithdraw: '700', walletBalance: '700' }] }] },
      });
    }
    if (url.pathname === '/v5/account/info') {
      return jsonRes({ retCode: 0, retMsg: 'OK', result: { marginMode: 'ISOLATED_MARGIN', unifiedMarginStatus: 3 } });
    }
    return jsonRes({ retCode: 0, retMsg: 'OK', result: { list: [] } });
  };

  const client = new BybitV5Client({
    apiKey: 'demo-key',
    apiSecret: 'demo-secret',
    environment: 'DEMO',
    transport,
    retryDelayMs: 0,
  });

  const srv = await createApexV7Server({
    dbPath: ':memory:',
    client,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    env: {
      NODE_ENV: 'production',
      BYBIT_ENV: 'DEMO',
      SHADOW_EQUITY_USD: '700',
      OWNER_PIN: 'WaveBPin2026!',
      APEX_VAULT_SECRET: 'wave-b-secret-key-32-characters!!',
    },
  });
  const httpSrv = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}`;

  try {
    // 1. GET /api/state MUST NOT write peak_equity_usd_shadow into SQLite!
    assert.equal(srv.store.getPeakEquityUsd('SHADOW'), null);
    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const stateBody = (await stateRes.json()) as { safety: { peakEquityUsd: number } };
    assert.equal(stateBody.safety.peakEquityUsd, 700);
    assert.equal(srv.store.getPeakEquityUsd('SHADOW'), null, 'GET /api/state must remain strictly read-only');

    // 2. /api/market/klines normalizes limit=199, limit=150, limit=50 onto single 200-bar cache bucket
    const k1 = (await (await fetch(`${baseUrl}/api/market/klines/BTCUSDT?interval=60&limit=199`)).json()) as {
      candles: unknown[];
    };
    const k2 = (await (await fetch(`${baseUrl}/api/market/klines/BTCUSDT?interval=60&limit=150`)).json()) as {
      candles: unknown[];
    };
    const k3 = (await (await fetch(`${baseUrl}/api/market/klines/BTCUSDT?interval=60&limit=50`)).json()) as {
      candles: unknown[];
    };
    assert.equal(k1.candles.length, 199);
    assert.equal(k2.candles.length, 150);
    assert.equal(k3.candles.length, 50);
    assert.equal(klineFetchCount, 1, 'Varying limit <= 200 must hit one canonical cache entry');

    // Authenticate
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ pin: 'WaveBPin2026!' }),
    });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];

    // 3. Sec-Fetch-Site: cross-site blocks CSV export with 403; same-origin succeeds with 200
    const crossSiteCsv = await fetch(`${baseUrl}/api/export/trades.csv`, {
      headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(crossSiteCsv.status, 403);
    const sameOriginCsv = await fetch(`${baseUrl}/api/export/trades.csv`, {
      headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(sameOriginCsv.status, 200);

    // 4. Concurrent POST /api/config serialized via mutex (no lost update!)
    walletDelayMs = 40;
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
        body: JSON.stringify({ executionMode: 'AUTO_LIVE', riskPct: 0.7 }),
      }),
      fetch(`${baseUrl}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
        body: JSON.stringify({ s4bRiskPct: 0.8 }),
      }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(srv.getConfig().executionMode, 'AUTO_LIVE');
    assert.equal(srv.getConfig().riskPct, 0.7);
    assert.equal(srv.getConfig().s4bRiskPct, 0.8);

    // 5. INV_09: Scoped POST /api/config { safeModeHalted: false } preserves GLOBAL halt; explicit scope:'GLOBAL' unlocks it
    srv.store.setKillSwitchState(true, 'Global Emergency Halt', Date.now());
    assert.equal(srv.store.getKillSwitchState().halted, true);
    const scopedUnlockRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ safeModeHalted: false }),
    });
    assert.equal(scopedUnlockRes.status, 200);
    assert.equal(srv.store.getKillSwitchState().halted, true, 'Scoped unlock must NOT wipe GLOBAL emergency halt');

    const globalUnlockRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ safeModeHalted: false, scope: 'GLOBAL' }),
    });
    assert.equal(globalUnlockRes.status, 200);
    assert.equal(srv.store.getKillSwitchState().halted, false);
  } finally {
    await srv.shutdown();
  }

  // 6. Optional REQUIRE_AUTH_FOR_READS=true protects sensitive read endpoints while keeping /health & /auth/status public
  const lockedSrv = await createApexV7Server({
    dbPath: ':memory:',
    client,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    env: {
      NODE_ENV: 'production',
      BYBIT_ENV: 'DEMO',
      OWNER_PIN: 'WaveBPin2026!',
      APEX_VAULT_SECRET: 'wave-b-secret-key-32-characters!!',
      REQUIRE_AUTH_FOR_READS: 'true',
    },
  });
  const lockedHttp = await lockedSrv.start(0);
  const lockedUrl = `http://127.0.0.1:${(lockedHttp.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${lockedUrl}/api/health`)).status, 200);
    assert.equal((await fetch(`${lockedUrl}/api/auth/status`)).status, 200);
    assert.equal((await fetch(`${lockedUrl}/api/state`)).status, 401);
    assert.equal((await fetch(`${lockedUrl}/api/positions`)).status, 401);
    assert.equal((await fetch(`${lockedUrl}/api/attribution`)).status, 401);
    assert.equal((await fetch(`${lockedUrl}/api/radar`)).status, 401);

    const loginRes = await fetch(`${lockedUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: lockedUrl },
      body: JSON.stringify({ pin: 'WaveBPin2026!' }),
    });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];
    assert.equal((await fetch(`${lockedUrl}/api/state`, { headers: { Cookie: cookie } })).status, 200);
    assert.equal((await fetch(`${lockedUrl}/api/radar`, { headers: { Cookie: cookie } })).status, 200);
  } finally {
    await lockedSrv.shutdown();
  }
});

// ============================================================================
// [Wave B-4] Ops & Read-Only SQLite Guard (weekly-quant-report, Dockerfile, deploy.sh)
// ============================================================================
test('Wave B: openSqliteDbReadOnly blocks writes, weekly-quant-report uses read-only opener, and Dockerfile/deploy.sh enforce 1GB VPS guards', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-waveb-ro-'));
  const dbPath = path.join(tmpDir, 'apex_v7.sqlite');
  try {
    const writer = new SqliteStoreV7(dbPath);
    writer.setKv('ro_probe', 'ok');
    writer.close();

    const ro = openSqliteDbReadOnly(dbPath);
    try {
      assert.equal(ro.store.readOnly, true);
      assert.equal(ro.store.getKv<string>('ro_probe'), 'ok');
      assert.throws(() => ro.store.setKv('should_fail', 1));
    } finally {
      ro.cleanup();
    }

    const weeklyScript = fs.readFileSync(path.resolve('scripts/weekly-quant-report.ts'), 'utf8');
    assert.match(weeklyScript, /openSqliteDbReadOnly/);
    assert.doesNotMatch(weeklyScript, /new\s+SqliteStoreV7\s*\(/);

    const dockerfile = fs.readFileSync(path.resolve('Dockerfile'), 'utf8');
    assert.match(dockerfile, /HEALTHCHECK[\s\S]*NODE_OPTIONS=--max-old-space-size=64/);

    const deploySh = fs.readFileSync(path.resolve('scripts/deploy.sh'), 'utf8');
    assert.match(deploySh, /flock\s+-n/);
    assert.match(deploySh, /CURRENT_BRANCH.*!=.*"main"/);
    assert.match(deploySh, /NODE_OPTIONS=--max-old-space-size=64.*node/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
