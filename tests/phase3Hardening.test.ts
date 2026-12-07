import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import type { OhlcvBar, PhantomTradeRecord, RadarSetupRecord } from '../src/shared/types.ts';
import { APEX_V7_UNIVERSE } from '../src/shared/universe.ts';
import { BybitV5Client } from '../src/server/execution/bybitV5Client.ts';
import { attachHardwareChandelier } from '../src/server/execution/executionEngineV7.ts';
import { HeartbeatPinger } from '../src/server/execution/heartbeatPinger.ts';
import {
  resetNtfyCooldownsForTests,
  sendNtfyNotification,
} from '../src/server/execution/reconcilerWatchdog.ts';
import { stepPhantomTrade } from '../src/server/quant/attributionEngine.ts';
import { computeCausalBreadthSnapshot } from '../src/server/quant/breadthEngine.ts';
import { evaluateMacroStandDown } from '../src/server/quant/macroStandDown.ts';
import { scanXsecLeaderV7 } from '../src/server/quant/xsecLeaderSensor.ts';
import {
  detectBearPennantSetupsOn4h,
  RADAR_COOLDOWN_MS,
} from '../src/server/radar/bearPennantRadar.ts';
import {
  analyzeSetupWithGemini,
  renderPennantChartPngBufferAsync,
} from '../src/server/radar/geminiDevilsAdvocate.ts';

const HOUR_MS = 3_600_000;
const FOUR_H_MS = 4 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;

function collectFiles(dir: string, exts: RegExp): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full, exts));
    else if (entry.isFile() && exts.test(entry.name)) out.push(full);
  }
  return out;
}

test('[P2-CE-03] Clean src/shared/ boundary: server never imports src/utils/, frontend never imports src/server/', () => {
  const serverFiles = collectFiles(path.resolve(process.cwd(), 'src/server'), /\.tsx?$/);
  for (const file of serverFiles) {
    const src = fs.readFileSync(file, 'utf8');
    assert.equal(
      /from\s+['"][^'"]*\/utils\//.test(src),
      false,
      `Server module ${path.relative(process.cwd(), file)} must not import from src/utils/ (not copied into Docker runner)`
    );
  }

  const componentFiles = collectFiles(path.resolve(process.cwd(), 'src/components'), /\.tsx?$/);
  for (const file of componentFiles) {
    const src = fs.readFileSync(file, 'utf8');
    assert.equal(
      /from\s+['"][^'"]*\/server\//.test(src),
      false,
      `Frontend component ${path.relative(process.cwd(), file)} must not import from src/server/`
    );
  }
});

test('[P2-LF-01] xsecLeaderSensor rejects inverted SL (>40% ATR) and enforces GUARD-2 against unclamped rawSl (>=16.75% ATR)', () => {
  // Align last closed 1h bar to 23:00 UTC (closes at 00:00 UTC -> S4B rebalance hour!)
  const endTs = Date.UTC(2026, 11, 10, 0, 0, 0);
  const targetBarOpenTimeMs = endTs - HOUR_MS;
  const barCount1h = 520;
  const barCount4h = 340;
  const start1h = endTs - barCount1h * HOUR_MS;
  const start4h = endTs - barCount4h * FOUR_H_MS;

  const makeSeries = (
    driftPerBar: number,
    tailAtrFrac: number
  ): { bars1h: OhlcvBar[]; bars4h: OhlcvBar[] } => {
    const bars1h: OhlcvBar[] = [];
    let p = 100;
    for (let i = 0; i < barCount1h; i++) {
      p = Math.max(10, p * (1 + driftPerBar));
      const isTail = i >= barCount1h - 30;
      const halfRange = isTail ? p * (tailAtrFrac * 0.5) : p * 0.005;
      bars1h.push({
        open_time: start1h + i * HOUR_MS,
        open: p,
        high: p + halfRange,
        low: Math.max(1, p - halfRange),
        close: p,
        volume: 5000,
      });
    }
    const bars4h: OhlcvBar[] = [];
    let p4 = 100;
    for (let i = 0; i < barCount4h; i++) {
      p4 = Math.max(10, p4 * (1 + driftPerBar * 4));
      bars4h.push({
        open_time: start4h + i * FOUR_H_MS,
        open: p4,
        high: p4 * 1.01,
        low: p4 * 0.99,
        close: p4,
        volume: 20000,
      });
    }
    return { bars1h, bars4h };
  };

  // Build 25-symbol universe where BTCUSDT has extreme 22% ATR (GUARD-2 bypass trap) and ETHUSDT has 50% ATR (SL inversion trap)
  const symbols = APEX_V7_UNIVERSE.slice(0, 25);
  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const bars4hBySymbol = new Map<string, OhlcvBar[]>();

  symbols.forEach((sym, idx) => {
    const drift = sym === 'BTCUSDT' ? 0.004 : sym === 'ETHUSDT' ? 0.0038 : 0.0002 + idx * 0.00002;
    const atrFrac = sym === 'BTCUSDT' ? 0.22 : sym === 'ETHUSDT' ? 0.50 : 0.01;
    const s = makeSeries(drift, atrFrac);
    bars1hBySymbol.set(sym, s.bars1h);
    bars4hBySymbol.set(sym, s.bars4h);
  });

  const breadth = computeCausalBreadthSnapshot(bars1hBySymbol, targetBarOpenTimeMs, 'ALL40_40PCT');
  const signals = scanXsecLeaderV7({
    bars1hBySymbol,
    bars4hBySymbol,
    breadth,
    targetBarOpenTimeMs,
    options: {
      includeRejected: true,
      s4bMaxSlPct: 4.5,
      topN: 4,
    },
  });

  // ETHUSDT (~50% ATR -> limitPrice < clamped 8% SL) must be completely discarded (signedSlDist <= 0), never inverted!
  const ethLong = signals.find((s) => s.symbol === 'ETHUSDT' && s.action === 'LONG');
  assert.equal(ethLong, undefined, 'Inverted SL signal at >40% ATR must be skipped completely');

  // BTCUSDT (~22% ATR -> clamped 8% SL would appear <4.5% off limitPrice, but unclamped rawSl is >> 4.5%) MUST be rejected by GUARD-2!
  const btcLong = signals.find((s) => s.symbol === 'BTCUSDT' && s.action === 'LONG');
  if (btcLong) {
    assert.equal(btcLong.passesE1Pure, false, 'Extreme ATR >=16.75% must NOT bypass GUARD-2 s4bMaxSlPct');
    assert.ok(
      btcLong.rejectReasons.some((r) => r.startsWith('GUARD2_S4B_WIDE_SL_')),
      `Expected GUARD2_S4B_WIDE_SL rejection, got ${JSON.stringify(btcLong.rejectReasons)}`
    );
  }
});

test('[P2-LF-02] attributionEngine waits until the 1h bar overlapping E1 45m TTL closes before marking LIMIT_EXPIRED', () => {
  const signalTsMs = Date.UTC(2026, 11, 10, 10, 0, 0);
  const phantom: PhantomTradeRecord = {
    id: 'ph_e1_ttl_test',
    signalId: 'sig_e1_ttl_test',
    sleeve: 'E1_PURE',
    symbol: 'SOLUSDT',
    side: 'LONG',
    gateKey: 'E1_HTF_TREND',
    gateDetail: 'HTF_TREND_BEAR_NEQ_BULL',
    singleGate: true,
    entryPrice: 100,
    slPrice: 97,
    trailR: 1.4,
    activationR: 0.4,
    limitTtlMs: 45 * 60_000,
    timeStopHours: 140,
    signalTsMs,
    mode: 'SHADOW',
    bybitEnv: 'ALL',
    status: 'PENDING',
    openedAtMs: null,
    closedAtMs: null,
    lastBarOpenMs: null,
    extremePrice: null,
    trailingActive: false,
    currentStop: 97,
    exitPrice: null,
    trueR: null,
    closeReason: null,
    createdAtMs: signalTsMs,
    updatedAtMs: signalTsMs,
  };

  // At 10:46 UTC (past 45m TTL, but 10:00..11:00 bar NOT closed yet): MUST remain PENDING!
  const at1046 = stepPhantomTrade(phantom, [], signalTsMs + 46 * 60_000);
  assert.equal(at1046.updated.status, 'PENDING');
  assert.equal(at1046.changed, false);

  // At 11:00:05 UTC with 10:00..11:00 bar closed and crossing limit (<= 99.98): MUST fill OPEN!
  const fillingBar: OhlcvBar = {
    open_time: signalTsMs,
    open: 100.5,
    high: 101.0,
    low: 99.5,
    close: 100.2,
    volume: 1000,
  };
  const filledRes = stepPhantomTrade(phantom, [fillingBar], signalTsMs + HOUR_MS + 5_000);
  assert.equal(filledRes.updated.status, 'OPEN');

  // At 11:00:05 UTC with 10:00..11:00 bar closed and NOT crossing limit: cleanly expires LIMIT_EXPIRED!
  const missingBar: OhlcvBar = {
    open_time: signalTsMs,
    open: 101.0,
    high: 102.0,
    low: 100.5,
    close: 101.5,
    volume: 1000,
  };
  const expiredRes = stepPhantomTrade(phantom, [missingBar], signalTsMs + HOUR_MS + 5_000);
  assert.equal(expiredRes.updated.status, 'EXPIRED');
  assert.equal(expiredRes.updated.closeReason, 'LIMIT_EXPIRED');
});

test('[P2-LF-05][P2-LF-07] attachHardwareChandelier preserves profit-locked SL (Mirror-Guard) and skips unchanged BAR_1H_MARK before INV-02 markPrice check', async () => {
  let apiCalls = 0;
  const mockClient = {
    setTradingStop: async () => {
      apiCalls++;
      return { retCode: 0, retMsg: 'OK' };
    },
  };

  // 1) Mirror-Guard: LONG entry=100, already profit-trailed slPrice=104, markPrice=108 -> SL MUST be 104 (NOT mirrored to 96!)
  const mirrorRes = await attachHardwareChandelier({
    client: mockClient,
    symbol: 'SOLUSDT',
    side: 'LONG',
    entryPrice: 100,
    slPrice: 104,
    markPrice: 108,
    tickSize: 0.01,
    chandelierMode: 'BAR_1H_MARK',
    activationPriceOverride: 101.2,
    trailingStopDistOverride: 4.2,
  });
  assert.equal(mirrorRes.ok, true);
  assert.equal(mirrorRes.stopLoss, 104, 'Profit-locked SL must NEVER be mirrored back below entryPrice');
  assert.equal(apiCalls, 1);

  // 2) skippedUnchanged BEFORE assertNeverWidenSl: exchange already holds stopLoss=100, markPrice=100.01 (within 3*tickSize=0.03)
  const unchangedRes = await attachHardwareChandelier({
    client: mockClient,
    symbol: 'SOLUSDT',
    side: 'LONG',
    entryPrice: 103,
    slPrice: 100,
    markPrice: 100.01,
    tickSize: 0.01,
    chandelierMode: 'BAR_1H_MARK',
    currentSl: 100,
    currentTrailingStop: 0,
  });
  assert.equal(unchangedRes.ok, true);
  assert.equal(unchangedRes.skippedUnchanged, true);
  assert.equal(apiCalls, 1, 'Unchanged BAR_1H_MARK SL must skip redundant setTradingStop API call');
});

test('[P2-CE-05][P2-GAP-02] BybitV5Client retries HTTP 500/522 and sendNtfyNotification supports http: + global INV_10 cooldown', async () => {
  let attempts = 0;
  const client = new BybitV5Client({
    apiKey: 'test-key',
    apiSecret: 'test-secret',
    retryDelayMs: 5,
    maxRetries: 3,
    transport: async () => {
      attempts++;
      if (attempts === 1) return { statusCode: 500, body: 'Internal Server Error' };
      if (attempts === 2) return { statusCode: 522, body: 'Cloudflare Connection Timed Out' };
      return {
        statusCode: 200,
        body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }),
      };
    },
  });

  const positions = await client.getPositions();
  assert.deepEqual(positions, []);
  assert.equal(attempts, 3, 'BybitV5Client must retry HTTP 500 and HTTP 522');

  // Local HTTP ntfy mock server
  let received = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      received++;
      res.writeHead(200);
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  resetNtfyCooldownsForTests();
  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    const t0 = 1_796_000_000_000;
    const first = await sendNtfyNotification({
      baseUrl,
      topic: 'test-topic',
      title: 'Apex v7 UnhandledRejection',
      message: 'Boom 1',
      priority: 'high',
      nowMs: t0,
    });
    const secondThrottled = await sendNtfyNotification({
      baseUrl,
      topic: 'test-topic',
      title: 'Apex v7 UnhandledRejection',
      message: 'Boom 2 (should be throttled by global INV_10 cooldown)',
      priority: 'high',
      nowMs: t0 + 5_000,
    });
    const thirdAfterCooldown = await sendNtfyNotification({
      baseUrl,
      topic: 'test-topic',
      title: 'Apex v7 UnhandledRejection',
      message: 'Boom 3 (after 15m cooldown)',
      priority: 'high',
      nowMs: t0 + 16 * 60_000,
    });

    assert.equal(first, true, 'sendNtfyNotification must succeed over http://');
    assert.equal(secondThrottled, false, 'Global INV_10 cooldown must suppress rapid duplicate high alerts');
    assert.equal(thirdAfterCooldown, true, 'Alert must be allowed again after 15m cooldown');
    assert.equal(received, 2);
  } finally {
    resetNtfyCooldownsForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('[P2-EL-02][P2-GAP-01] Gemini Devil Advocate uses async PNG deflate and x-goog-api-key header (never ?key= in URL)', async () => {
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
  const setup: RadarSetupRecord = {
    id: 'BP4H_SOLUSDT_1796904000000',
    symbol: 'SOLUSDT',
    timeframe: '4h',
    side: 'SHORT',
    signalTsMs: nowMs,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    grade: 'A',
    score: 5,
    retestLimitPrice: 95,
    frontRunLimitPrice: 94.5,
    slPrice: 98,
    slDistPct: 3.16,
    tp1Price: 89,
    tp2RefPrice: 86,
    runawayPrice: 89,
    upperInvalidatePrice: 97,
    expiryTsMs: nowMs + DAY_MS,
    atr14: 2,
    status: 'ACTIVE',
    statusReason: null,
    shadowEntryPrice: null,
    shadowEntryTsMs: null,
    shadowTp1Hit: false,
    shadowStopPrice: 98,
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
      poleAtr: 4.1,
      convergeRatio: 0.4,
      rvol: 1.9,
      clv: 0.2,
      volDry: 0.6,
      fundingBp: 0.2,
      crowdedFundingWarn: false,
      apexOverlap: false,
      strictContained: true,
    },
    geometry: {
      poleHighPrice: 112,
      poleHighTime: nowMs - 20 * FOUR_H_MS,
      h1: { openTime: nowMs - 10 * FOUR_H_MS, price: 99 },
      h2: { openTime: nowMs - 4 * FOUR_H_MS, price: 97.5 },
      l1: { openTime: nowMs - 9 * FOUR_H_MS, price: 94 },
      l2: { openTime: nowMs - 3 * FOUR_H_MS, price: 95 },
      breakdownTime: nowMs - FOUR_H_MS,
      breakdownClose: 93.5,
      upperLineAtBrk: 97,
      lowerLineAtBrk: 95.3,
      dailySupportLevels: [88],
      candles4h: [
        { openTime: nowMs - 10 * FOUR_H_MS, open: 98, high: 99, low: 95, close: 96, volume: 1000 },
        { openTime: nowMs - FOUR_H_MS, open: 95.5, high: 96, low: 93, close: 93.5, volume: 2200 },
      ],
    },
    aiReview: null,
  };

  const png = await renderPennantChartPngBufferAsync(setup);
  assert.deepEqual(Array.from(png.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);

  let capturedUrl = '';
  let capturedApiKeyHeader: string | undefined;
  const review = await analyzeSetupWithGemini(setup, {
    apiKey: 'secret-test-gemini-key-12345',
    model: 'gemini-4-hydrogen',
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      capturedApiKeyHeader = hdrs['x-goog-api-key'];
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      visualCleanliness: 'CLEAN',
                      visualSummary: 'Sauberer Wimpel',
                      nearbySupportHazard: false,
                      supportDetail: 'Kein Support vor TP1',
                      top3Risks: ['R1', 'R2', 'R3'],
                      devilVerdict: 'Ok',
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch,
  });

  assert.equal(review.visualCleanliness, 'CLEAN');
  assert.equal(capturedUrl.includes('key='), false, 'Gemini URL must NEVER contain ?key= query param');
  assert.equal(capturedApiKeyHeader, 'secret-test-gemini-key-12345');
});

test('[P2-EL-03][P2-GAP-03][P2-LF-04] macroStandDown returns nextEvent during active window, HeartbeatPinger honors healthCheck, and radar enforces 64h cooldown', async () => {
  // 1) macroStandDown nextEvent during active CPI window
  const duringCpi = Date.UTC(2026, 11, 10, 13, 20, 0); // 10m before CPI_2026_12_10 (13:30 UTC)
  const macro = evaluateMacroStandDown(duringCpi);
  assert.equal(macro.active, true);
  assert.equal(macro.currentEvent?.id, 'CPI_2026_12_10');
  assert.equal(macro.nextEvent?.id, 'FOMC_2026_12_16', 'nextEvent must remain populated during active macro window');

  // 2) HeartbeatPinger health-coupling
  let pingCalls = 0;
  let healthy = false;
  const pinger = new HeartbeatPinger({
    url: 'https://hc-ping.com/test-health-coupling',
    pingFn: async () => {
      pingCalls++;
      return true;
    },
    healthCheck: () => healthy,
    logger: { log: () => {}, warn: () => {} },
  });

  assert.equal(await pinger.pingOnce(), false);
  assert.equal(pingCalls, 0, 'Unhealthy healthCheck must withhold dead-man switch ping');
  healthy = true;
  assert.equal(await pinger.pingOnce(), true);
  assert.equal(pingCalls, 1, 'Healthy healthCheck must allow ping');

  // 3) Radar 64h cooldown constant & guard sanity
  assert.equal(RADAR_COOLDOWN_MS, 16 * FOUR_H_MS);
  const emptyDetect = detectBearPennantSetupsOn4h({
    symbol: 'BTCUSDT',
    bars4h: [],
    dailyBars: [],
    btcDailyBars: [],
    tier: 1,
    fundingBp: 0,
    apexOverlap: false,
    nowMs: duringCpi,
    lastKnownSignalTsMs: duringCpi - 4 * HOUR_MS,
  });
  assert.equal(emptyDetect.length, 0);
});
