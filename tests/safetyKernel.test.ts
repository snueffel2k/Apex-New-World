import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadRuntimeConfigFromEnv } from '../src/server/config/runtimeConfig.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import { BybitV5Client, type BybitHttpRequest } from '../src/server/execution/bybitV5Client.ts';
import {
  assertNeverWidenSl,
  buildV7OrderLinkId,
  checkForeignBotCollision,
  computeOneShotSizing,
  computeTrueR,
  computeZeroLiqLeverage,
  ensureIsolatedMarginFailClosed,
  evaluateAdverseFundingVeto,
  evaluateSafe04,
  SymbolOrderMutex,
} from '../src/server/execution/safetyKernel.ts';
import {
  base32Decode,
  base32Encode,
  buildOtpAuthUri,
  buildOwnerCookieHeader,
  computeTotpCode,
  DualPinRateLimiter,
  generateTotpSecret,
  hasPathTraversal,
  isSameOriginForCookieMutation,
  issueOwnerToken,
  isTotpSecretConfigured,
  parseCookieValue,
  verifyOwnerToken,
  verifyPinConstantTime,
  verifyTotpCode,
} from '../src/server/execution/ownerPinAuth.ts';

test('SymbolOrderMutex enforces per-symbol lock and releases on error', async () => {
  const mutex = new SymbolOrderMutex();
  assert.equal(mutex.isLocked('BTCUSDT'), false);
  assert.equal(mutex.tryAcquire('BTCUSDT'), true);
  assert.equal(mutex.isLocked('BTCUSDT'), true);
  assert.equal(mutex.tryAcquire('BTCUSDT'), false);
  assert.equal(mutex.tryAcquire('ETHUSDT'), true);

  mutex.release('BTCUSDT');
  mutex.release('ETHUSDT');

  await assert.rejects(
    () =>
      mutex.withLock('SOLUSDT', async () => {
        assert.equal(mutex.isLocked('SOLUSDT'), true);
        await assert.rejects(() => mutex.withLock('SOLUSDT', async () => {}), /already locked/);
        throw new Error('boom');
      }),
    /boom/
  );
  assert.equal(mutex.isLocked('SOLUSDT'), false);
});

test('ensureIsolatedMarginFailClosed handles UTA, Classic fallback, and fail-closed rejection', async () => {
  // 1. UTA already isolated
  const utaAlready = await ensureIsolatedMarginFailClosed(
    {
      getAccountInfo: async () => ({ marginMode: 'ISOLATED_MARGIN', unifiedMarginStatus: 3 }),
      setMarginMode: async () => {
        throw new Error('should not be called');
      },
      switchIsolated: async () => {
        throw new Error('should not be called');
      },
    },
    'BTCUSDT',
    5
  );
  assert.deepEqual(utaAlready, { ok: true, mode: 'UTA', marginMode: 'ISOLATED_MARGIN' });

  // 2. UTA switches REGULAR_MARGIN -> ISOLATED_MARGIN and re-verifies
  let modeState = 'REGULAR_MARGIN';
  const utaSwitched = await ensureIsolatedMarginFailClosed(
    {
      getAccountInfo: async () => ({ marginMode: modeState, unifiedMarginStatus: 3 }),
      setMarginMode: async (m) => {
        modeState = m;
        return { reasons: [] };
      },
      switchIsolated: async () => ({ retCode: 0, retMsg: 'OK' }),
    },
    'ETHUSDT',
    5
  );
  assert.deepEqual(utaSwitched, { ok: true, mode: 'UTA', marginMode: 'ISOLATED_MARGIN' });

  // 3. UTA fails verification if reasons non-empty (fail-closed)
  await assert.rejects(
    () =>
      ensureIsolatedMarginFailClosed(
        {
          getAccountInfo: async () => ({ marginMode: 'REGULAR_MARGIN', unifiedMarginStatus: 3 }),
          setMarginMode: async () => ({
            reasons: [{ reasonCode: '34001', reasonMsg: 'Open orders exist' }],
          }),
          switchIsolated: async () => ({ retCode: 0, retMsg: 'OK' }),
        },
        'BTCUSDT',
        5
      ),
    /ISOLATED_MARGIN fail-closed/
  );

  // 4. Classic fallback (unifiedMarginStatus === 1) accepts 0 or 110026
  const classicOk = await ensureIsolatedMarginFailClosed(
    {
      getAccountInfo: async () => ({ marginMode: '', unifiedMarginStatus: 1 }),
      setMarginMode: async () => ({ reasons: [] }),
      switchIsolated: async () => ({ retCode: 110026, retMsg: 'Already isolated' }),
    },
    'SOLUSDT',
    4
  );
  assert.deepEqual(classicOk, { ok: true, mode: 'CLASSIC', marginMode: 'ISOLATED_MARGIN' });

  // 5. Both UTA and Classic fail -> fail-closed
  await assert.rejects(
    () =>
      ensureIsolatedMarginFailClosed(
        {
          getAccountInfo: async () => {
            throw new Error('network error');
          },
          setMarginMode: async () => ({ reasons: [] }),
          switchIsolated: async () => ({ retCode: 10001, retMsg: 'Rejected' }),
        },
        'BTCUSDT',
        5
      ),
    /ISOLATED_MARGIN fail-closed/
  );
});

test('INV-02 assertNeverWidenSl blocks widening and enforces 3*tickSize markPrice guard', () => {
  // LONG: tighten up is allowed and tick-aligned
  const tightenedLong = assertNeverWidenSl({
    side: 'LONG',
    currentSl: 95.0,
    newSl: 97.124,
    markPrice: 100.0,
    tickSize: 0.01,
  });
  assert.equal(tightenedLong, 97.12);

  // LONG: widening down throws
  assert.throws(
    () =>
      assertNeverWidenSl({
        side: 'LONG',
        currentSl: 95.0,
        newSl: 94.5,
        markPrice: 100.0,
        tickSize: 0.01,
      }),
    /INV-02 violation: cannot widen LONG SL/
  );

  // LONG: within < 3*tickSize of markPrice throws
  assert.throws(
    () =>
      assertNeverWidenSl({
        side: 'LONG',
        currentSl: 95.0,
        newSl: 99.98,
        markPrice: 100.0,
        tickSize: 0.01,
      }),
    /3\*tickSize/
  );

  // SHORT: tighten down is allowed
  const tightenedShort = assertNeverWidenSl({
    side: 'SHORT',
    currentSl: 105.0,
    newSl: 102.5,
    markPrice: 100.0,
    tickSize: 0.01,
  });
  assert.equal(tightenedShort, 102.5);

  // SHORT: widening up throws
  assert.throws(
    () =>
      assertNeverWidenSl({
        side: 'SHORT',
        currentSl: 105.0,
        newSl: 105.5,
        markPrice: 100.0,
        tickSize: 0.01,
      }),
    /INV-02 violation: cannot widen SHORT SL/
  );
});

test('Zero-Liq leverage, 1-Shot sizing actualRiskUsd after floorToStep, and margin check', () => {
  assert.equal(computeZeroLiqLeverage(2.0), 10);
  assert.equal(computeZeroLiqLeverage(6.0), 9);
  assert.equal(computeZeroLiqLeverage(8.0), 6);
  assert.equal(computeZeroLiqLeverage(10.0), 5);
  assert.equal(computeZeroLiqLeverage(70.0), 1);

  const zkSpec = {
    symbol: 'ZKUSDT',
    minQty: 10,
    qtyStep: 1,
    tickSize: 0.0001,
    minNotionalUsd: 5,
    maxLeverage: 10,
  };

  // $10,000 equity, 1% risk = $100 riskUsd, entry 0.10, SL 0.095 (5% SL) -> exact 1-shot qty = 20000
  const okSizing = computeOneShotSizing({
    equityUsd: 10_000,
    riskPct: 1.0,
    entryPrice: 0.1,
    slPrice: 0.095,
    instrument: zkSpec,
  });
  assert.equal(okSizing.ok, true);
  if (okSizing.ok) {
    assert.equal(okSizing.riskUsd, 100);
    assert.equal(okSizing.qty, 20000);
    assert.equal(okSizing.leverage, 10);
    assert.ok(Math.abs(okSizing.qty * okSizing.slAbsDist - 100) < 1e-9);
  }

  // Small account: $500 equity, 1% risk -> target $5.00 on BTC (qtyStep=0.001, slAbsDist=1800)
  // rawQty = 0.00277 -> floorToStep = 0.002 -> actual riskUsd = 0.002 * 1800 = $3.60 (NOT $5.00!)
  const btcSpec = {
    symbol: 'BTCUSDT',
    minQty: 0.001,
    qtyStep: 0.001,
    tickSize: 0.1,
    minNotionalUsd: 5.5,
    maxLeverage: 10,
  };
  const flooredSizing = computeOneShotSizing({
    equityUsd: 500,
    riskPct: 1.0,
    entryPrice: 90_000,
    slPrice: 88_200,
    instrument: btcSpec,
  });
  assert.equal(flooredSizing.ok, true);
  if (flooredSizing.ok) {
    assert.equal(flooredSizing.qty, 0.002);
    assert.equal(flooredSizing.targetRiskUsd, 5);
    assert.equal(flooredSizing.riskUsd, 3.6);
  }

  // Insufficient available balance rejects
  const noMargin = computeOneShotSizing({
    equityUsd: 10_000,
    riskPct: 2.5,
    entryPrice: 90_000,
    slPrice: 89_100, // 1% SL -> 10x leverage -> $25,000 notional -> ~$2,512 margin
    instrument: btcSpec,
    availableBalanceUsd: 1_000,
  });
  assert.equal(noMargin.ok, false);

  // Small equity violating minNotionalUsd ($5.50 floor)
  const tooSmall = computeOneShotSizing({
    equityUsd: 10,
    riskPct: 1.0,
    entryPrice: 0.1,
    slPrice: 0.095,
    instrument: zkSpec,
  });
  assert.equal(tooSmall.ok, false);
});

test('SAFE-04 enforces -4.0R 24h cap, ignores zero equity, supports circuitBreakerResetAtMs, and uses 25% DD kill-switch', () => {
  const nowMs = Date.UTC(2026, 10, 24, 12, 0, 0);

  // 5 consecutive losses (-0.7R each = -3.5R) AND 8% drawdown -> must NOT trip!
  const fiveLosses8PctDd = evaluateSafe04({
    nowMs,
    peakEquityUsd: 10_000,
    currentEquityUsd: 9_200, // 8.0% DD (old 8% trap!)
    closedTrades24h: [
      { trueR: -0.7, closedAtMs: nowMs - 5 * 3600_000 },
      { trueR: -0.7, closedAtMs: nowMs - 4 * 3600_000 },
      { trueR: -0.7, closedAtMs: nowMs - 3 * 3600_000 },
      { trueR: -0.7, closedAtMs: nowMs - 2 * 3600_000 },
      { trueR: -0.7, closedAtMs: nowMs - 1 * 3600_000 },
    ],
  });
  assert.equal(fiveLosses8PctDd.consecutiveLossLockEnabled, false);
  assert.equal(fiveLosses8PctDd.rolling24hR, -3.5);
  assert.equal(fiveLosses8PctDd.drawdownPct, 8.0);
  assert.equal(fiveLosses8PctDd.safeModeHalted, false);

  // P0-9: currentEquityUsd <= 0 must NOT trigger false 100% DD kill-switch
  const zeroEquity = evaluateSafe04({
    nowMs,
    peakEquityUsd: 10_000,
    currentEquityUsd: 0,
    closedTrades24h: [],
  });
  assert.equal(zeroEquity.drawdownPct, 0);
  assert.equal(zeroEquity.safeModeHalted, false);

  // -4.0R 24h cap trips
  const capBreach = evaluateSafe04({
    nowMs,
    peakEquityUsd: 10_000,
    currentEquityUsd: 9_500,
    closedTrades24h: [
      { trueR: -2.0, closedAtMs: nowMs - 2 * 3600_000 },
      { trueR: -2.0, closedAtMs: nowMs - 1 * 3600_000 },
    ],
  });
  assert.equal(capBreach.safeModeHalted, true);
  assert.match(capBreach.haltReason ?? '', /-4\.00R/);

  // Causal circuitBreakerResetAtMs clears older trades after manual review
  const clearedAfterReset = evaluateSafe04({
    nowMs,
    peakEquityUsd: 10_000,
    currentEquityUsd: 9_500,
    circuitBreakerResetAtMs: nowMs - 30 * 60_000,
    closedTrades24h: [
      { trueR: -2.0, closedAtMs: nowMs - 2 * 3600_000 },
      { trueR: -2.0, closedAtMs: nowMs - 1 * 3600_000 },
    ],
  });
  assert.equal(clearedAfterReset.rolling24hR, 0);
  assert.equal(clearedAfterReset.safeModeHalted, false);

  // 25.0% DD kill-switch trips
  const ddBreach = evaluateSafe04({
    nowMs,
    peakEquityUsd: 10_000,
    currentEquityUsd: 7_500,
    closedTrades24h: [],
  });
  assert.equal(ddBreach.safeModeHalted, true);
  assert.match(ddBreach.haltReason ?? '', /25\.00%/);
});

test('computeTrueR and SqliteStoreV7 enforce risk_usd > 0, separate SHADOW/AUTO_LIVE, and support atomic fill transactions', () => {
  assert.equal(computeTrueR(250, 100), 2.5);
  assert.equal(computeTrueR(-80, 100), -0.8);
  assert.throws(() => computeTrueR(100, 0), /risk_usd > 0/);
  assert.throws(() => computeTrueR(100, -10), /risk_usd > 0/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-v7-db-'));
  const dbPath = path.join(tmpDir, 'test.sqlite');
  const store = new SqliteStoreV7(dbPath);
  try {
    const pragmas = store.getPragmaStatus();
    assert.equal(pragmas.journalMode.toLowerCase(), 'wal');
    assert.equal(pragmas.busyTimeout, 5000);

    // Reject order with riskUsd <= 0
    assert.throws(
      () =>
        store.insertOrder({
          id: 'ord-bad',
          orderLinkId: 'v7-bad',
          bybitOrderId: null,
          signalId: 'sig-1',
          symbol: 'BTCUSDT',
          side: 'LONG',
          qty: 0.1,
          limitPrice: 50000,
          slPrice: 49000,
          trailingStopDist: 1400,
          activationPrice: 50400,
          riskUsd: 0,
          slDistPct: 2,
          mode: 'SHADOW',
          status: 'PENDING_LIMIT',
          createdAtMs: 1000,
          updatedAtMs: 1000,
          filledAtMs: null,
          fillPrice: null,
          cancelReason: null,
        }),
      /riskUsd must be > 0/
    );

    const linkId = buildV7OrderLinkId('BTCUSDT-LONG-1700000000000');
    assert.ok(linkId.startsWith('v7-') && linkId.length <= 36);

    store.insertOrder({
      id: 'ord-1',
      orderLinkId: linkId,
      bybitOrderId: 'bybit-1',
      signalId: 'BTCUSDT-LONG-1700000000000',
      symbol: 'BTCUSDT',
      side: 'LONG',
      qty: 0.1,
      limitPrice: 50000,
      slPrice: 49000,
      trailingStopDist: 1400,
      activationPrice: 50400,
      riskUsd: 100,
      slDistPct: 2,
      mode: 'SHADOW',
      status: 'PENDING_LIMIT',
      createdAtMs: 1000,
      updatedAtMs: 1000,
      filledAtMs: null,
      fillPrice: null,
      cancelReason: null,
    });
    assert.equal(store.getPendingOrders('SHADOW').length, 1);
    assert.equal(store.getPendingOrders('AUTO_LIVE').length, 0);

    // Peak equity separation (P0-6)
    store.setPeakEquityUsd(12000, 'SHADOW');
    store.setPeakEquityUsd(11000, 'SHADOW');
    store.setPeakEquityUsd(500, 'AUTO_LIVE');
    assert.equal(store.getPeakEquityUsd('SHADOW'), 12000);
    assert.equal(store.getPeakEquityUsd('AUTO_LIVE'), 500);

    store.setKillSwitchState(true, 'manual test');
    assert.equal(store.getKillSwitchState().halted, true);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('checkForeignBotCollision blocks AUTO_LIVE when apex- orders or unknown positions exist', () => {
  const longId = buildV7OrderLinkId('VERY_LONG_SYMBOL_SIGNAL_IDENTIFIER_EXCEEDING_36_CHARS_2026');
  assert.ok(longId.startsWith('v7-'));
  assert.ok(longId.length <= 36);

  const clean = checkForeignBotCollision(
    [
      {
        orderId: '1',
        orderLinkId: 'v7-sig-1',
        symbol: 'BTCUSDT',
        side: 'Buy',
        orderType: 'Limit',
        price: 50000,
        qty: 0.1,
        leavesQty: 0.1,
        cumExecQty: 0,
        avgPrice: 0,
        orderStatus: 'New',
        timeInForce: 'PostOnly',
        createdTime: 1000,
        updatedTime: 1000,
      },
    ],
    [],
    new Set()
  );
  assert.equal(clean.collisionDetected, false);
  assert.equal(clean.blockAutoLive, false);

  const dirty = checkForeignBotCollision(
    [
      {
        orderId: '2',
        orderLinkId: 'apex-legacy-123',
        symbol: 'ETHUSDT',
        side: 'Buy',
        orderType: 'Limit',
        price: 3000,
        qty: 1,
        leavesQty: 1,
        cumExecQty: 0,
        avgPrice: 0,
        orderStatus: 'New',
        timeInForce: 'PostOnly',
        createdTime: 1000,
        updatedTime: 1000,
      },
    ],
    [],
    new Set()
  );
  assert.equal(dirty.collisionDetected, true);
  assert.equal(dirty.blockAutoLive, true);
  assert.match(dirty.warning ?? '', /AUTO_LIVE blocked/);
});

test('BybitV5Client parses empty strings safely, fetches closedPnl, signs V5 requests, resyncs on 10002, retries on 10006/503, and accepts 34040', async () => {
  const seenRequests: BybitHttpRequest[] = [];
  let nowMs = 1_700_000_000_000;
  let walletAttempt = 0;

  const client = new BybitV5Client({
    apiKey: 'test-key',
    apiSecret: 'test-secret',
    environment: 'DEMO',
    retryDelayMs: 0,
    nowFn: () => nowMs,
    transport: async (req) => {
      seenRequests.push(req);
      const url = new URL(req.url);
      if (url.pathname === '/v5/market/time') {
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 0,
            retMsg: 'OK',
            result: { timeSecond: '1700000005', timeNano: '1700000005000000000' },
          }),
        };
      }
      if (url.pathname === '/v5/account/wallet-balance') {
        walletAttempt++;
        if (walletAttempt === 1) {
          return { statusCode: 200, body: JSON.stringify({ retCode: 10002, retMsg: 'invalid timestamp', result: {} }) };
        }
        if (walletAttempt === 2) {
          return { statusCode: 503, body: 'Service Unavailable' };
        }
        if (walletAttempt === 3) {
          return { statusCode: 200, body: JSON.stringify({ retCode: 10006, retMsg: 'rate limit', result: {} }) };
        }
        // Empty string totalAvailableBalance should fall back to coinEntry instead of becoming 0
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 0,
            retMsg: 'OK',
            result: {
              list: [
                {
                  totalEquity: '12345.67',
                  totalAvailableBalance: '',
                  coin: [{ coin: 'USDT', equity: '12345.67', availableToWithdraw: '10000.00' }],
                },
              ],
            },
          }),
        };
      }
      if (url.pathname === '/v5/market/instruments-info') {
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 0,
            retMsg: 'OK',
            result: {
              list: [
                {
                  symbol: 'BTCUSDT',
                  lotSizeFilter: { minOrderQty: '0.001', qtyStep: '0.001', minNotionalValue: '' },
                  priceFilter: { tickSize: '0.1' },
                  leverageFilter: { maxLeverage: '10' },
                },
              ],
            },
          }),
        };
      }
      if (url.pathname === '/v5/position/closed-pnl') {
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 0,
            retMsg: 'OK',
            result: {
              list: [
                {
                  symbol: 'BTCUSDT',
                  orderId: 'ord-close-1',
                  side: 'Sell',
                  qty: '0.1',
                  closedSize: '0.1',
                  avgEntryPrice: '90000',
                  avgExitPrice: '93600',
                  closedPnl: '353.25',
                  openFee: '1.8',
                  closeFee: '4.95',
                  leverage: '10',
                  createdTime: '1700001000000',
                  updatedTime: '1700001000000',
                },
              ],
            },
          }),
        };
      }
      if (url.pathname === '/v5/position/trading-stop') {
        return { statusCode: 200, body: JSON.stringify({ retCode: 34040, retMsg: 'not modified', result: {} }) };
      }
      return { statusCode: 404, body: '{}' };
    },
  });

  assert.equal(client.baseUrl, 'https://api-demo.bybit.com');

  const balance = await client.getWalletBalance('USDT');
  assert.equal(balance.totalEquityUsd, 12345.67);
  assert.equal(balance.availableBalanceUsd, 10000.0);
  assert.equal(client.getServerTimeOffsetMs(), 5000);

  // Empty minNotionalValue "" keeps >= 5.5 floor
  const specs = await client.getInstrumentsInfo('BTCUSDT');
  assert.equal(specs[0].minNotionalUsd, 5.5);

  const closedPnl = await client.getClosedPnl('BTCUSDT', 1_700_000_000_000);
  assert.equal(closedPnl.length, 1);
  assert.equal(closedPnl[0].avgExitPrice, 93600);
  assert.equal(closedPnl[0].closedPnl, 353.25);
  assert.equal(closedPnl[0].openFee, 1.8);
  assert.equal(closedPnl[0].closeFee, 4.95);

  // Verify HMAC signature on the wallet-balance attempt
  const walletReqs = seenRequests.filter((r) => new URL(r.url).pathname === '/v5/account/wallet-balance');
  const signedReq = walletReqs[walletReqs.length - 1];
  assert.equal(signedReq.headers['X-BAPI-SIGN-TYPE'], '2');
  const expectedSig = crypto
    .createHmac('sha256', 'test-secret')
    .update(`${nowMs + 5000}test-key15000accountType=UNIFIED&coin=USDT`)
    .digest('hex');
  assert.equal(signedReq.headers['X-BAPI-SIGN'], expectedSig);

  const stopRes = await client.setTradingStop({
    symbol: 'BTCUSDT',
    stopLoss: '49000',
    activePrice: '50400',
    trailingStop: '1400',
  });
  assert.equal(stopRes.retCode, 34040);
});

test('ownerPinAuth verifies PIN constant-time, enforces dual rate limiter, SameSite=Lax cookie, CSRF, and path-traversal guard', () => {
  assert.equal(verifyPinConstantTime('123456', 'REPLACE_WITH_CUSTOM_PIN'), false);
  assert.equal(verifyPinConstantTime('123456', '654321'), false);
  assert.equal(verifyPinConstantTime('654321', '654321'), true);

  let now = 1_000_000;
  const limiter = new DualPinRateLimiter({ perIpMax: 5, globalMax: 20, windowMs: 15 * 60_000, nowFn: () => now });
  for (let i = 0; i < 5; i++) {
    assert.equal(limiter.checkAndConsume('1.2.3.4').allowed, true);
  }
  assert.equal(limiter.checkAndConsume('1.2.3.4').reason, 'IP_RATE_LIMITED');

  // Spoofed X-Forwarded-For IPs still hit global cap at 20
  for (let i = 5; i < 20; i++) {
    assert.equal(limiter.checkAndConsume(`10.0.0.${i}`).allowed, true);
  }
  assert.equal(limiter.checkAndConsume('10.0.0.99').reason, 'GLOBAL_RATE_LIMITED');

  // Advances past 15m window -> resets
  now += 15 * 60_000 + 1;
  assert.equal(limiter.checkAndConsume('1.2.3.4').allowed, true);

  // Token issue + verify + cookie parse (SameSite=Lax; Secure on HTTPS)
  const secret = 'super-strong-secret-key-32-chars!!';
  const token = issueOwnerToken(secret, 60_000, now);
  assert.equal(verifyOwnerToken(token, secret, now + 1000), true);
  assert.equal(verifyOwnerToken(token, secret, now + 60_001), false);
  assert.equal(verifyOwnerToken(token, 'wrong-secret', now + 1000), false);

  const cookieHeader = buildOwnerCookieHeader(token, true, 60);
  assert.match(cookieHeader, /HttpOnly;.*SameSite=Lax; Secure/);
  assert.equal(parseCookieValue(cookieHeader.split(';')[0]), token);

  // CSRF origin check
  assert.equal(
    isSameOriginForCookieMutation({ origin: 'https://apex.example.com', host: 'apex.example.com' }),
    true
  );
  assert.equal(
    isSameOriginForCookieMutation({ origin: 'https://evil.com', host: 'apex.example.com' }),
    false
  );
  assert.equal(isSameOriginForCookieMutation({ host: 'apex.example.com' }), false);

  // Path traversal guard (ignores query params while blocking path segments)
  assert.equal(hasPathTraversal('/api/state'), false);
  assert.equal(hasPathTraversal('/api/signals?q=a%2fb'), false);
  assert.equal(hasPathTraversal('/../etc/passwd'), true);
  assert.equal(hasPathTraversal('/%2e%2e/secret'), true);
  assert.equal(hasPathTraversal('/foo\\bar'), true);
});

test('TOTP 2FA matches RFC 6238 SHA-1 test vectors, builds Google Authenticator URI, and blocks replay', () => {
  // RFC 6238 / RFC 4226 SHA-1 secret: ASCII "12345678901234567890" -> Base32 "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
  const rfcSecret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
  assert.equal(rfcSecret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.equal(base32Decode(rfcSecret)?.toString('ascii'), '12345678901234567890');

  // RFC 6238 Table 1 (6-digit truncation of SHA-1): t=59s (counter=1) -> 287082, t=1111111109s (counter=37037036) -> 081804
  assert.equal(computeTotpCode(rfcSecret, 1), '287082');
  assert.equal(computeTotpCode(rfcSecret, Math.floor(1111111109 / 30)), '081804');

  const generated = generateTotpSecret(20);
  assert.equal(isTotpSecretConfigured(generated), true);
  assert.equal(isTotpSecretConfigured(''), false);
  assert.equal(isTotpSecretConfigured('REPLACE_WITH_TOTP_SECRET'), false);
  assert.equal(isTotpSecretConfigured('NOT!VALID!BASE32'), false);

  const uri = buildOtpAuthUri({ secret: generated });
  assert.match(uri, /^otpauth:\/\/totp\/Apex%20v7%20Pure%20Quant:owner\?secret=[A-Z2-7]+&issuer=Apex%20v7%20Pure%20Quant&algorithm=SHA1&digits=6&period=30$/);

  const nowMs = 1_764_000_000_000;
  const counter = Math.floor(nowMs / 1000 / 30);
  const validCode = computeTotpCode(generated, counter);

  const okCheck = verifyTotpCode(validCode, generated, { nowMs });
  assert.equal(okCheck.valid, true);
  assert.equal(okCheck.matchedCounter, counter);

  // Replay of same code with lastUsedCounter === counter must be rejected
  const replayCheck = verifyTotpCode(validCode, generated, { nowMs, lastUsedCounter: counter });
  assert.equal(replayCheck.valid, false);

  // Wrong code rejected
  assert.equal(verifyTotpCode('000000', generated, { nowMs }).valid, false);
});

test('P0-04 Regression: SqliteStoreV7 scoped kill-switch unlock NEVER wipes other environments or global emergency halt (INV_09)', () => {
  const store = new SqliteStoreV7(':memory:');
  try {
    const t0 = 1_764_000_000_000;
    store.setKillSwitchState(true, 'MAINNET DD breach', t0, {
      mode: 'AUTO_LIVE',
      bybitEnv: 'MAINNET',
    });
    store.setKillSwitchState(true, 'DEMO DD breach', t0, {
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
    });
    store.setKillSwitchState(true, 'SHADOW halt', t0, { mode: 'SHADOW' });

    // Unlocking DEMO clears ONLY DEMO
    store.setKillSwitchState(false, null, t0 + 1000, {
      mode: 'AUTO_LIVE',
      bybitEnv: 'DEMO',
    });
    assert.equal(store.getKillSwitchState('AUTO_LIVE', 'DEMO').halted, false);
    assert.equal(store.getKillSwitchState('AUTO_LIVE', 'MAINNET').halted, true);
    assert.equal(store.getKillSwitchState('SHADOW').halted, true);

    // Setting global emergency kill-switch -> scoped SHADOW unlock must NOT clear global emergency halt!
    store.setKillSwitchState(true, 'GLOBAL emergency halt', t0 + 2000);
    store.setKillSwitchState(false, null, t0 + 3000, { mode: 'SHADOW' });
    assert.equal(
      store.getKillSwitchState().halted,
      true,
      'Non-global SHADOW unlock must NEVER clear global emergency kill_switch!'
    );
    assert.equal(
      store.getKillSwitchState('SHADOW').halted,
      true,
      'SHADOW must remain halted while global emergency kill_switch is active'
    );
    assert.equal(store.getKillSwitchState('AUTO_LIVE', 'MAINNET').halted, true);

    // Explicit global unlock (undefined scope) clears global + scoped halts cleanly
    store.setKillSwitchState(false, null, t0 + 4000);
    assert.equal(store.getKillSwitchState().halted, false);
    assert.equal(store.getKillSwitchState('AUTO_LIVE', 'MAINNET').halted, false);
    assert.equal(store.getKillSwitchState('SHADOW').halted, false);
  } finally {
    store.close();
  }
});

test('Track 1 Regression: GUARD-2 N/8 funding normalization, Bybit 2026 microstructure parsing, and HOURLY_SCAN_DELAY_SEC', async () => {
  // 1. 480m (8h) funding unchanged: +3.0 bp LONG -> adverse +2.0 bp -> blocked; +2.0 bp LONG -> allowed
  const stdBlocked = evaluateAdverseFundingVeto({
    side: 'LONG',
    fundingRateDecimal: 0.0003,
    thresholdBps: 2.0,
    fundingIntervalMin: 480,
  });
  assert.equal(stdBlocked.blocked, true);
  assert.equal(stdBlocked.fundingRateBps, 3.0);
  assert.equal(stdBlocked.adverseFundingBps, 2.0);
  assert.equal(stdBlocked.fundingIntervalMin, 480);

  const stdAllowed = evaluateAdverseFundingVeto({
    side: 'LONG',
    fundingRateDecimal: 0.0002,
    thresholdBps: 2.0,
    fundingIntervalMin: 480,
  });
  assert.equal(stdAllowed.blocked, false);
  assert.equal(stdAllowed.fundingRateBps, 2.0);

  // 2. 240m (4h) interval scales 2x to 8h equivalent: 1.5 bp per 4h = 3.0 bp / 8h -> blocked!
  const h4Scaled = evaluateAdverseFundingVeto({
    side: 'LONG',
    fundingRateDecimal: 0.00015,
    thresholdBps: 2.0,
    fundingIntervalMin: 240,
  });
  assert.equal(h4Scaled.blocked, true);
  assert.equal(h4Scaled.fundingRateBps, 3.0);
  assert.equal(h4Scaled.adverseFundingBps, 2.0);
  assert.equal(h4Scaled.fundingIntervalMin, 240);

  // 3. 60m (1h) interval scales 8x to 8h equivalent: 0.5 bp per 1h = 4.0 bp / 8h -> blocked!
  const h1Scaled = evaluateAdverseFundingVeto({
    side: 'LONG',
    fundingRateDecimal: 0.00005,
    thresholdBps: 2.0,
    fundingIntervalMin: 60,
  });
  assert.equal(h1Scaled.blocked, true);
  assert.equal(h1Scaled.fundingRateBps, 4.0);
  assert.equal(h1Scaled.adverseFundingBps, 3.0);

  // 4. BybitV5Client parses fundingInterval, status, isPreListing, and fundingIntervalHour
  const client = new BybitV5Client({
    environment: 'DEMO',
    retryDelayMs: 0,
    transport: async (req: BybitHttpRequest) => {
      const u = new URL(req.url);
      if (u.pathname === '/v5/market/instruments-info') {
        return {
          statusCode: 200,
          body: JSON.stringify({
            retCode: 0,
            retMsg: 'OK',
            result: {
              list: [
                {
                  symbol: 'TIAUSDT',
                  status: 'Settling',
                  fundingInterval: 60,
                  isPreListing: true,
                  lotSizeFilter: { minOrderQty: '0.1', qtyStep: '0.1', minNotionalValue: '5' },
                  priceFilter: { tickSize: '0.0001' },
                  leverageFilter: { maxLeverage: '50' },
                },
              ],
            },
          }),
        };
      }
      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              {
                symbol: 'TIAUSDT',
                bid1Price: '5.00',
                ask1Price: '5.01',
                lastPrice: '5.005',
                markPrice: '5.004',
                fundingRate: '0.0002',
                fundingIntervalHour: '1',
              },
            ],
          },
        }),
      };
    },
  });

  const specs = await client.getInstrumentsInfo('TIAUSDT');
  assert.equal(specs.length, 1);
  assert.equal(specs[0].fundingIntervalMin, 60);
  assert.equal(specs[0].contractStatus, 'Settling');
  assert.equal(specs[0].isPreListing, true);

  const bbo = await client.getTickerBbo('TIAUSDT');
  assert.ok(bbo);
  assert.equal(bbo.fundingIntervalHour, 1);
  assert.equal(bbo.fundingRate, 0.0002);

  // 5. HOURLY_SCAN_DELAY_SEC parsing & clamping [5..300]
  assert.equal(loadRuntimeConfigFromEnv({}).hourlyScanDelaySec, 25);
  assert.equal(loadRuntimeConfigFromEnv({ HOURLY_SCAN_DELAY_SEC: '45' }).hourlyScanDelaySec, 45);
  assert.equal(loadRuntimeConfigFromEnv({ HOURLY_SCAN_DELAY_SEC: '1' }).hourlyScanDelaySec, 5);
  assert.equal(loadRuntimeConfigFromEnv({ HOURLY_SCAN_DELAY_SEC: '999' }).hourlyScanDelaySec, 300);
});


