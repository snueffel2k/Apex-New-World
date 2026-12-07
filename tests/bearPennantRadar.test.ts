import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApexV7Server } from '../server.ts';
import type { OhlcvBar, RadarSetupRecord } from '../src/shared/types.ts';
import { loadRuntimeConfigFromEnv } from '../src/server/config/runtimeConfig.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import type { BybitV5Client } from '../src/server/execution/bybitV5Client.ts';
import {
  BearPennantRadarService,
  computeRadarJournalStats,
  detectBearPennantSetupsOn4h,
  evaluateRadarSetupLifecycle30m,
  RADAR_TTL_MS,
} from '../src/server/radar/bearPennantRadar.ts';
import {
  analyzeSetupWithGemini,
  renderPennantChartPngBuffer,
  sanitizeGeminiReviewPayload,
} from '../src/server/radar/geminiDevilsAdvocate.ts';

const HOUR_MS = 3_600_000;
const FOUR_H_MS = 4 * HOUR_MS;
const HALF_H_MS = 1_800_000;
const DAY_MS = 24 * HOUR_MS;

function makeDailyBars(count: number, startMs: number, trend: 'BEAR' | 'BULL'): OhlcvBar[] {
  const bars: OhlcvBar[] = [];
  let price = trend === 'BEAR' ? 140 : 80;
  for (let i = 0; i < count; i++) {
    const step = trend === 'BEAR' ? -0.6 : 0.6;
    const open = price;
    const close = Math.max(20, price + step);
    const low = Math.min(open, close) - (i % 7 === 0 ? 4 : 1);
    const high = Math.max(open, close) + 1;
    bars.push({
      open_time: startMs + i * DAY_MS,
      open,
      high,
      low,
      close,
      volume: 1000,
    });
    price = close;
  }
  return bars;
}

/**
 * Builds a clean, strictly causal synthetic 4h Bear Pennant (or Rising Wedge if risingUpper=true):
 * - 55 stable baseline bars around 110 (so ATR50 ~ 2.0)
 * - Sharp downward pole from 112 down to 92 (~10 ATR!)
 * - Converging pennant: L1 (idx 68)=92, H1 (idx 72)=100, L2 (idx 76)=94.2, H2 (idx 80)=97.6 (or 102 if risingUpper)
 * - Volume dry-up prior to breakdown, then strong breakdown candle at idx 84 closing below projected lower line with RVOL >= 2.0 & CLV <= 0.15
 */
function makeSynthetic4hPattern(opts: { risingUpper?: boolean } = {}): {
  bars4h: OhlcvBar[];
  nowMs: number;
} {
  const startMs = Date.UTC(2026, 5, 1, 0, 0, 0);
  const bars: OhlcvBar[] = [];

  // 0..54: stable baseline around 110 (TR ~ 2.0)
  for (let i = 0; i < 55; i++) {
    const p = 110 + Math.sin(i * 0.4) * 1.2;
    bars.push({
      open_time: startMs + i * FOUR_H_MS,
      open: p,
      high: p + 1.0,
      low: p - 1.0,
      close: p + 0.1,
      volume: 1000,
    });
  }

  // 55..67: sharp downward pole from 112 -> 93
  const polePath = [112, 110, 108, 105, 102, 100, 98, 96.5, 95, 94.5, 94, 93.6, 93.2];
  for (let k = 0; k < polePath.length; k++) {
    const i = 55 + k;
    const p = polePath[k];
    bars.push({
      open_time: startMs + i * FOUR_H_MS,
      open: p + 0.8,
      high: p + 1.2,
      low: p - 0.8,
      close: p,
      volume: 1400,
    });
  }

  // 68..83: pennant consolidation with causal 2B pivots
  // L1 at 68 (92.0), H1 at 72 (100.0), L2 at 76 (93.6), H2 at 80 (98.4 or 101.2 if risingUpper)
  // slopeL = +0.20/bar -> projLower(83)=95.0, projLower(84)=95.2
  // slopeH = -0.20/bar -> projUpper(84)=97.6 (widthStart=8.0, widthNow=2.4 -> converge=0.30!)
  const h2Peak = opts.risingUpper ? 101.2 : 98.4;
  const pennantSpecs: Array<[number, number, number, number]> = [
    [93.0, 93.8, 92.0, 93.2], // 68: L1 = 92.0
    [93.2, 95.2, 92.8, 94.8], // 69
    [94.8, 97.2, 94.0, 96.8], // 70 (confirms L1)
    [96.8, 99.0, 96.2, 98.6], // 71
    [98.6, 100.0, 97.8, 98.8], // 72: H1 = 100.0
    [98.8, 99.1, 96.8, 97.2], // 73
    [97.2, 97.6, 95.2, 95.6], // 74 (confirms H1)
    [95.6, 96.0, 94.2, 94.6], // 75
    [94.6, 95.4, 93.6, 95.0], // 76: L2 = 93.6
    [95.0, 96.4, 94.4, 96.2], // 77
    [96.2, 97.2, 95.2, 96.8], // 78 (confirms L2)
    [96.8, h2Peak - 0.5, 96.0, h2Peak - 0.8], // 79
    [h2Peak - 0.8, h2Peak, 96.4, 97.0], // 80: H2 = 98.4 (falling!) or 101.2 (rising!)
    [97.0, 97.4, 95.8, 96.2], // 81
    [96.2, 96.6, 95.5, 95.8], // 82 (confirms H2!)
    [95.8, 96.2, 95.2, 95.5], // 83: inside pennant (close 95.5 >= prevProjLower 95.0)
  ];

  for (let k = 0; k < pennantSpecs.length; k++) {
    const i = 68 + k;
    const [o, h, l, c] = pennantSpecs[k];
    bars.push({
      open_time: startMs + i * FOUR_H_MS,
      open: o,
      high: h,
      low: l,
      close: c,
      // Low volume dry-up over the last 6 bars before breakdown!
      volume: k >= 9 ? 500 : 900,
    });
  }

  // 84: Breakdown bar (projLower at 84 = 95.2; close cleanly below at 93.8 with RVOL >= 2.0 and CLV ~ 0.1)
  bars.push({
    open_time: startMs + 84 * FOUR_H_MS,
    open: 95.5,
    high: 95.6,
    low: 93.6,
    close: 93.8,
    volume: 2400,
  });

  const nowMs = startMs + 85 * FOUR_H_MS; // Bar 84 is strictly closed
  return { bars4h: bars, nowMs };
}

test('detectBearPennantSetupsOn4h detects clean Bear Pennant with Grade A and rejects Rising Wedge', () => {
  const { bars4h, nowMs } = makeSynthetic4hPattern({ risingUpper: false });
  const dailyStart = nowMs - 65 * DAY_MS;
  const btcDaily = makeDailyBars(65, dailyStart, 'BEAR');
  const coinDaily = makeDailyBars(65, dailyStart, 'BEAR');

  const setups = detectBearPennantSetupsOn4h({
    symbol: 'SOLUSDT',
    bars4h,
    dailyBars: coinDaily,
    btcDailyBars: btcDaily,
    tier: 1,
    fundingBp: -2.5,
    apexOverlap: true,
    nowMs,
    lookbackClosedBars: 2,
  });

  assert.equal(setups.length, 1, 'Expected exactly 1 clean Bear Pennant setup');
  const s = setups[0];
  assert.equal(s.symbol, 'SOLUSDT');
  assert.equal(s.side, 'SHORT');
  assert.equal(s.grade, 'A');
  assert.equal(s.score, 5);
  assert.equal(s.factors.btcBear, true);
  assert.equal(s.factors.coinBelowDailySma20, true);
  assert.equal(s.factors.tier12, true);
  assert.equal(s.factors.strongPole, true);
  assert.equal(s.factors.tightSl, true);
  assert.equal(s.factors.crowdedFundingWarn, true);
  assert.equal(s.factors.apexOverlap, true);
  assert.ok(s.slPrice > s.retestLimitPrice, 'SL must sit above Retest Limit for SHORT');
  assert.ok(s.tp1Price < s.retestLimitPrice, 'TP1 (2.0R) must sit below Retest Limit');
  assert.equal(s.expiryTsMs - s.signalTsMs, RADAR_TTL_MS);

  // Rising Wedge (slopeH > 0) MUST be strictly rejected!
  const wedgeData = makeSynthetic4hPattern({ risingUpper: true });
  const wedgeSetups = detectBearPennantSetupsOn4h({
    symbol: 'SOLUSDT',
    bars4h: wedgeData.bars4h,
    dailyBars: coinDaily,
    btcDailyBars: btcDaily,
    tier: 1,
    fundingBp: 0,
    apexOverlap: false,
    nowMs: wedgeData.nowMs,
    lookbackClosedBars: 2,
  });
  assert.equal(wedgeSetups.length, 0, 'Rising Wedge must be rejected (Bear Pennants only)');
});

test('evaluateRadarSetupLifecycle30m enforces 24h TTL, Upper-Line Fakeout, 2R Runaway, Same-Bar SL, and 50% TP@2R->BE', () => {
  const { bars4h, nowMs } = makeSynthetic4hPattern({ risingUpper: false });
  const dailyStart = nowMs - 65 * DAY_MS;
  const setup = detectBearPennantSetupsOn4h({
    symbol: 'ETHUSDT',
    bars4h,
    dailyBars: makeDailyBars(65, dailyStart, 'BEAR'),
    btcDailyBars: makeDailyBars(65, dailyStart, 'BEAR'),
    tier: 1,
    fundingBp: 0.5,
    apexOverlap: false,
    nowMs,
    lookbackClosedBars: 2,
  })[0] as RadarSetupRecord;

  assert.ok(setup);

  // 1) EXPIRED_24H: non-filling closed 30m bars covering the full 24h TTL without reaching retestLimitPrice
  const nonFillingBars: OhlcvBar[] = Array.from({ length: 48 }, (_, idx) => ({
    open_time: setup.signalTsMs + idx * HALF_H_MS,
    open: setup.retestLimitPrice * 0.985,
    high: setup.retestLimitPrice * 0.992,
    low: Math.max(setup.runawayPrice * 1.02, setup.retestLimitPrice * 0.98),
    close: setup.retestLimitPrice * 0.986,
    volume: 100,
  }));
  const expiredRes = evaluateRadarSetupLifecycle30m(setup, nonFillingBars, setup.expiryTsMs + 1000);
  assert.equal(expiredRes.status, 'EXPIRED_24H');

  // 2) FILL BEFORE POST-CLOSE UPPER: if 30m bar trades through reqFillPrice and closes above upperInvalidatePrice (below SL),
  // a resting Limit order at retestLimitPrice IS FILLED intrabar and must NOT be falsely canceled as INVALIDATED_UPPER!
  const upperBar: OhlcvBar = {
    open_time: setup.signalTsMs,
    open: setup.retestLimitPrice * 0.99,
    high: Math.min(setup.slPrice * 0.995, setup.upperInvalidatePrice * 1.005),
    low: setup.retestLimitPrice * 0.985,
    close: Math.min(setup.slPrice * 0.99, setup.upperInvalidatePrice * 1.002),
    volume: 100,
  };
  const invRes = evaluateRadarSetupLifecycle30m(setup, [upperBar], setup.signalTsMs + HOUR_MS);
  assert.equal(invRes.status, 'FILLED_SHADOW');
  assert.equal(invRes.shadowEntryPrice, setup.retestLimitPrice);

  // 3) RAN_AWAY_2R: price plunges <= runawayPrice without touching retestLimitPrice
  const runBar: OhlcvBar = {
    open_time: setup.signalTsMs,
    open: setup.retestLimitPrice * 0.98,
    high: setup.retestLimitPrice * 0.99,
    low: setup.runawayPrice * 0.99,
    close: setup.runawayPrice,
    volume: 500,
  };
  const runRes = evaluateRadarSetupLifecycle30m(setup, [runBar], setup.signalTsMs + HOUR_MS);
  assert.equal(runRes.status, 'RAN_AWAY_2R');

  // 4) SAME_BAR_SL: fill bar touches both retestLimitPrice and slPrice -> immediate -1R loss
  const sameBarSl: OhlcvBar = {
    open_time: setup.signalTsMs,
    open: setup.retestLimitPrice * 0.99,
    high: setup.slPrice * 1.005,
    low: setup.retestLimitPrice * 0.985,
    close: setup.retestLimitPrice * 0.995,
    volume: 200,
  };
  const sameSlRes = evaluateRadarSetupLifecycle30m(setup, [sameBarSl], setup.signalTsMs + HOUR_MS);
  assert.equal(sameSlRes.status, 'CLOSED_SHADOW');
  assert.equal(sameSlRes.statusReason, 'SAME_BAR_SL (-1.0R)');
  assert.ok((sameSlRes.shadowNetR ?? 0) < -1.0, 'Same-bar SL must be <= -1.0R after fees');

  // 5) 50% TP @ 2.0R -> move stop to Breakeven -> runner stopped at BE -> net ~ +0.95R!
  const barsWin: OhlcvBar[] = [
    // Fill bar (touches +0.15% above retestLimitPrice, stays below SL & upper close)
    {
      open_time: setup.signalTsMs,
      open: setup.retestLimitPrice * 0.99,
      high: setup.retestLimitPrice * 1.002,
      low: setup.retestLimitPrice * 0.988,
      close: setup.retestLimitPrice * 0.992,
      volume: 200,
    },
    // Bar hits TP1 (2.0R) -> takes 50% at +2.0R and moves remaining 50% stop to Breakeven!
    {
      open_time: setup.signalTsMs + HALF_H_MS,
      open: setup.retestLimitPrice * 0.992,
      high: setup.retestLimitPrice * 0.995,
      low: setup.tp1Price * 0.998,
      close: setup.tp1Price,
      volume: 400,
    },
    // Next bar bounces back to entryPrice -> remaining 50% exits at Breakeven (0R)
    {
      open_time: setup.signalTsMs + 2 * HALF_H_MS,
      open: setup.tp1Price,
      high: setup.retestLimitPrice * 1.005,
      low: setup.tp1Price,
      close: setup.retestLimitPrice * 1.002,
      volume: 300,
    },
  ];
  const winRes = evaluateRadarSetupLifecycle30m(setup, barsWin, setup.signalTsMs + 4 * HALF_H_MS);
  assert.equal(winRes.status, 'CLOSED_SHADOW');
  assert.equal(winRes.shadowTp1Hit, true);
  assert.equal(winRes.statusReason, 'TP1_2R_PLUS_RUNNER_STOP');
  // 50% closed at +2.0R (+1.0R) + remaining 50% trailed 1.5R off -2.0R trough -> stopped at +0.5R (+0.25R) => ~+1.23R net!
  assert.ok(
    (winRes.shadowNetR ?? 0) > 1.15 && (winRes.shadowNetR ?? 0) < 1.30,
    `Expected ~+1.23R from 50%@2R + 50%@+0.5R trail, got ${winRes.shadowNetR}`
  );
});

test('renderPennantChartPngBuffer produces valid PNG and Gemini Devil Advocate sanitizes JSON cleanly', async () => {
  const { bars4h, nowMs } = makeSynthetic4hPattern({ risingUpper: false });
  const dailyStart = nowMs - 65 * DAY_MS;
  const setup = detectBearPennantSetupsOn4h({
    symbol: 'BTCUSDT',
    bars4h,
    dailyBars: makeDailyBars(65, dailyStart, 'BEAR'),
    btcDailyBars: makeDailyBars(65, dailyStart, 'BEAR'),
    tier: 1,
    fundingBp: 0.2,
    apexOverlap: false,
    nowMs,
    lookbackClosedBars: 2,
  })[0] as RadarSetupRecord;

  const png = renderPennantChartPngBuffer(setup);
  assert.ok(png.length > 500, 'PNG buffer should be non-empty');
  assert.deepEqual(
    [...png.subarray(0, 8)],
    [137, 80, 78, 71, 13, 10, 26, 10],
    'PNG magic signature must be valid'
  );
  assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR');

  const sanitized = sanitizeGeminiReviewPayload(
    '```json\n{"visualCleanliness":"CLEAN","visualSummary":"Sauberer Pol und symmetrischer Wimpel.","nearbySupportHazard":true,"supportDetail":"1D-Tief liegt bei 1.2R.","top3Risks":["Naher 1D-Support","BTC könnte drehen","Hohe Volatilität"],"devilVerdict":"Halbe Größe wegen Support."}\n```',
    'gemini-4-hydrogen'
  );
  assert.equal(sanitized.visualCleanliness, 'CLEAN');
  assert.equal(sanitized.nearbySupportHazard, true);
  assert.equal(sanitized.top3Risks.length, 3);

  // Mocked Gemini 4 Hydrogen API call test (verifies PNG, responseSchema, no deprecated temperature, and skipping thought parts)
  const mockedReview = await analyzeSetupWithGemini(setup, {
    apiKey: 'TEST_GEMINI_KEY_123456',
    model: 'gemini-4-hydrogen',
    fetchImpl: (async (_url, init) => {
      const bodyStr = String(init?.body ?? '');
      assert.ok(bodyStr.includes('image/png'), 'Request must include PNG chart image');
      assert.ok(bodyStr.includes('responseSchema'), 'Request must include native responseSchema');
      assert.ok(!bodyStr.includes('"temperature"'), 'Deprecated temperature must not be sent to Gemini 4');
      assert.ok(bodyStr.includes('"thinkingLevel":"medium"'), 'Gemini 4 should set thinkingLevel medium');
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: 'Internal chain of thought...', thought: true },
                  {
                    text: JSON.stringify({
                      visualCleanliness: 'BORDERLINE',
                      visualSummary: 'Solide Kompression.',
                      nearbySupportHazard: false,
                      supportDetail: 'Kein 1D-Support bis 2.2R.',
                      top3Risks: ['Risiko 1', 'Risiko 2', 'Risiko 3'],
                      devilVerdict: 'Nur mit Limit & 24h TTL.',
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
  assert.equal(mockedReview.model, 'gemini-4-hydrogen');
  assert.equal(mockedReview.visualCleanliness, 'BORDERLINE');
  assert.equal(mockedReview.nearbySupportHazard, false);
});

test('Radar API routes (/api/radar, decision, ai-review) enforce Owner-PIN auth and track Journal Alpha', async () => {
  const srv = await createApexV7Server({
    dbPath: ':memory:',
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    getOwnerPin: () => '12345678',
    getVaultSecret: () => 'super-secret-hmac-key-for-radar-tests',
    env: {
      NODE_ENV: 'test',
      BYBIT_ENV: 'TESTNET',
      EXECUTION_MODE: 'SHADOW',
      GEMINI_API_KEY: '',
    },
  });

  const { bars4h, nowMs } = makeSynthetic4hPattern({ risingUpper: false });
  const dailyStart = nowMs - 65 * DAY_MS;
  const setup = detectBearPennantSetupsOn4h({
    symbol: 'AVAXUSDT',
    bars4h,
    dailyBars: makeDailyBars(65, dailyStart, 'BEAR'),
    btcDailyBars: makeDailyBars(65, dailyStart, 'BEAR'),
    tier: 2,
    fundingBp: 0.1,
    apexOverlap: false,
    nowMs,
    lookbackClosedBars: 2,
  })[0] as RadarSetupRecord;

  setup.status = 'CLOSED_SHADOW';
  setup.shadowNetR = 1.45;
  srv.store.insertRadarSetupIfAbsent(setup);

  const httpServer = await srv.start(0);
  const port = (httpServer.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Public GET /api/radar returns setup & journal stats
    const r1 = await fetch(`${baseUrl}/api/radar`);
    assert.equal(r1.status, 200);
    const body1 = (await r1.json()) as {
      ok: boolean;
      geminiConfigured: boolean;
      setups: RadarSetupRecord[];
      journalStats: ReturnType<typeof computeRadarJournalStats>;
    };
    assert.equal(body1.ok, true);
    assert.equal(body1.geminiConfigured, false);
    assert.equal(body1.setups.length, 1);
    assert.equal(body1.journalStats.allClosed.totalR, 1.45);

    // 2. Unauthenticated POST decision is blocked (401)
    const rUnauth = await fetch(`${baseUrl}/api/radar/${setup.id}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'TAKE_FULL' }),
    });
    assert.equal(rUnauth.status, 401);

    // 3. Login with Owner PIN
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '12345678' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';

    // 4. Save TAKE_FULL decision + note (with same-origin header matching CSRF protection)
    const decRes = await fetch(`${baseUrl}/api/radar/${setup.id}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ decision: 'TAKE_FULL', note: 'Sauberer 4h Wimpel' }),
    });
    assert.equal(decRes.status, 200);
    const decBody = (await decRes.json()) as { ok: boolean; setup: RadarSetupRecord };
    assert.equal(decBody.setup.userDecision, 'TAKE_FULL');
    assert.equal(decBody.setup.userNote, 'Sauberer 4h Wimpel');

    // 5. Verify Journal Scorecard attributes +1.45R to takenClosed
    const r2 = await fetch(`${baseUrl}/api/radar`);
    const body2 = (await r2.json()) as {
      journalStats: ReturnType<typeof computeRadarJournalStats>;
    };
    assert.equal(body2.journalStats.takenClosed.closedCount, 1);
    assert.equal(body2.journalStats.takenClosed.totalR, 1.45);
    assert.equal(body2.journalStats.skippedClosed.closedCount, 0);

    // 6. AI review returns clean 503 when GEMINI_API_KEY is not configured
    const aiRes = await fetch(`${baseUrl}/api/radar/${setup.id}/ai-review`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl },
    });
    assert.equal(aiRes.status, 503);
  } finally {
    await srv.shutdown();
  }
});

test('BearPennantRadarService 30d lookback fetches 120 daily bars, 260 4h bars, and paginates 30m lifecycle past 1000 bars', async () => {
  const { bars4h: base4h, nowMs: patternNowMs } = makeSynthetic4hPattern({ risingUpper: false });
  const tail4hCount = 22 * 6; // Signal lies 22 days in the past (beyond old 14d/200-bar cap)
  const bars4h: OhlcvBar[] = [...base4h];
  for (let k = 0; k < tail4hCount; k++) {
    bars4h.push({
      open_time: patternNowMs + k * FOUR_H_MS,
      open: 90,
      high: 90.2,
      low: 89.8,
      close: 90,
      volume: 1000,
    });
  }
  const scanNowMs = patternNowMs + tail4hCount * FOUR_H_MS;
  const dailyStart = scanNowMs - 120 * DAY_MS;
  const btcDaily = makeDailyBars(120, dailyStart, 'BEAR');
  const solDaily = makeDailyBars(120, dailyStart, 'BEAR');

  // 22 days of 30m bars (> 1000 limit -> 1056 bars). Early bars fill & hit TP1 (2R -> BE), then hit BE stop!
  const bars30m: OhlcvBar[] = [];
  const total30m = 22 * 48;
  for (let k = 0; k < total30m; k++) {
    const t = patternNowMs + k * HALF_H_MS;
    if (k === 0) {
      bars30m.push({ open_time: t, open: 94.5, high: 95.5, low: 94.2, close: 95.0, volume: 500 });
    } else if (k === 1) {
      bars30m.push({ open_time: t, open: 95.0, high: 95.1, low: 80.0, close: 81.0, volume: 800 });
    } else if (k === 2) {
      bars30m.push({ open_time: t, open: 81.0, high: 96.0, low: 80.8, close: 95.5, volume: 600 });
    } else {
      bars30m.push({ open_time: t, open: 90.0, high: 90.2, low: 89.8, close: 90.0, volume: 200 });
    }
  }

  const calls: Array<{ sym: string; interval: string; limit: number; end?: number }> = [];
  const mockClient = {
    getKlines: async (
      symbol: string,
      interval: string,
      limit = 200,
      _start?: number,
      end?: number
    ): Promise<OhlcvBar[]> => {
      calls.push({ sym: symbol, interval, limit, end });
      if (interval === 'D') {
        if (symbol === 'BTCUSDT') return btcDaily.slice(-limit);
        if (symbol === 'SOLUSDT') return solDaily.slice(-limit);
        return [];
      }
      if (interval === '240') {
        return symbol === 'SOLUSDT' ? bars4h.slice(-limit) : [];
      }
      if (interval === '30' && symbol === 'SOLUSDT') {
        const eligible = end !== undefined ? bars30m.filter((b) => b.open_time <= end) : bars30m;
        return eligible.slice(-limit);
      }
      return [];
    },
  } as unknown as BybitV5Client;

  const store = new SqliteStoreV7(':memory:');
  try {
    const cfg = loadRuntimeConfigFromEnv({
      NODE_ENV: 'test',
      BYBIT_ENV: 'DEMO',
      EXECUTION_MODE: 'SHADOW',
    });
    const service = new BearPennantRadarService({
      store,
      client: mockClient,
      getConfig: () => cfg,
      nowFn: () => scanNowMs,
      env: {},
    });

    const result = await service.runScanCycle({
      force4hScan: true,
      lookbackDays: 30,
      notifyFresh: false,
    });

    assert.equal(result.newSetups.length, 1, 'Expected 22-day-old SOLUSDT setup to be discovered');
    const dailyCall = calls.find((c) => c.sym === 'BTCUSDT' && c.interval === 'D');
    assert.equal(dailyCall?.limit, 120, 'Daily cache must warm up with 120 bars for 30d macro checks');
    const scan4hCall = calls.find((c) => c.sym === 'SOLUSDT' && c.interval === '240');
    assert.equal(scan4hCall?.limit, 260, '4h 30d lookback must request 260 bars (not capped at 200)');

    const sol30mCalls = calls.filter((c) => c.sym === 'SOLUSDT' && c.interval === '30');
    assert.equal(sol30mCalls.length, 2, '30m lifecycle must paginate backwards beyond 1000 bars');
    assert.equal(sol30mCalls[0].limit, 1000);
    assert.equal(sol30mCalls[0].end, undefined);
    assert.ok(sol30mCalls[1].end !== undefined && sol30mCalls[1].end < scanNowMs - 15 * DAY_MS);

    const persisted = store.getRadarSetupById(result.newSetups[0].id);
    assert.ok(persisted);
    assert.equal(persisted.factors.btcBear, true, 'BTC macro bear must be accurate 22d back');
    assert.equal(persisted.status, 'CLOSED_SHADOW', 'Paginated 30m lifecycle must evaluate historical fill+TP1');
    assert.equal(persisted.shadowTp1Hit, true);
    assert.ok((persisted.shadowNetR ?? 0) > 0.5);
  } finally {
    store.close();
  }
});

test('[P1-LF-07] empty or partial 30m bars and 30m fetch failures never erase FILLED_SHADOW or prematurely expire ACTIVE setups', async () => {
  const { bars4h, nowMs } = makeSynthetic4hPattern({ risingUpper: false });
  const dailyStart = nowMs - 65 * DAY_MS;
  const setup = detectBearPennantSetupsOn4h({
    symbol: 'ETHUSDT',
    bars4h,
    dailyBars: makeDailyBars(65, dailyStart, 'BEAR'),
    btcDailyBars: makeDailyBars(65, dailyStart, 'BEAR'),
    tier: 1,
    fundingBp: 0.2,
    apexOverlap: false,
    nowMs,
    lookbackClosedBars: 2,
  })[0] as RadarSetupRecord;
  assert.ok(setup);

  const filledSetup: RadarSetupRecord = {
    ...setup,
    status: 'FILLED_SHADOW',
    statusReason: 'Retest Limit gefüllt (Shadow aktiv)',
    shadowEntryPrice: setup.retestLimitPrice,
    shadowEntryTsMs: setup.signalTsMs + HALF_H_MS,
    shadowStopPrice: setup.slPrice,
    shadowTp1Hit: false,
  };

  // 1) Empty 30m bars past expiryTsMs must preserve FILLED_SHADOW untouched
  const emptyFilledRes = evaluateRadarSetupLifecycle30m(filledSetup, [], setup.expiryTsMs + 6 * HOUR_MS);
  assert.equal(emptyFilledRes.status, 'FILLED_SHADOW');
  assert.equal(emptyFilledRes.shadowEntryPrice, setup.retestLimitPrice);
  assert.equal(emptyFilledRes.shadowEntryTsMs, setup.signalTsMs + HALF_H_MS);

  // 2) Incomplete 30m bar coverage stopping before expiryTsMs must NOT expire ACTIVE setup
  const partialBars: OhlcvBar[] = Array.from({ length: 10 }, (_, idx) => ({
    open_time: setup.signalTsMs + idx * HALF_H_MS,
    open: setup.retestLimitPrice * 0.985,
    high: setup.retestLimitPrice * 0.992,
    low: Math.max(setup.runawayPrice * 1.02, setup.retestLimitPrice * 0.98),
    close: setup.retestLimitPrice * 0.986,
    volume: 100,
  }));
  const partialActiveRes = evaluateRadarSetupLifecycle30m(setup, partialBars, setup.expiryTsMs + 6 * HOUR_MS);
  assert.equal(partialActiveRes.status, 'ACTIVE');

  // 3) BearPennantRadarService.runScanCycle() preserves FILLED_SHADOW when 30m getKlines throws
  const store = new SqliteStoreV7(':memory:');
  try {
    store.insertRadarSetupIfAbsent(filledSetup);
    const cfg = loadRuntimeConfigFromEnv({
      NODE_ENV: 'test',
      BYBIT_ENV: 'DEMO',
      EXECUTION_MODE: 'SHADOW',
    });
    const failingClient = {
      getKlines: async (_symbol: string, interval: string): Promise<OhlcvBar[]> => {
        if (interval === '30') {
          throw new Error('Bybit 30m rate limit timeout');
        }
        return [];
      },
    } as unknown as BybitV5Client;

    const service = new BearPennantRadarService({
      store,
      client: failingClient,
      getConfig: () => cfg,
      nowFn: () => setup.expiryTsMs + 6 * HOUR_MS,
      env: {},
    });

    const scanRes = await service.runScanCycle({
      force4hScan: false,
      notifyFresh: false,
    });
    assert.ok(scanRes.warnings.some((w) => w.includes('30m Lifecycle ETHUSDT')));

    const after = store.getRadarSetupById(filledSetup.id);
    assert.ok(after);
    assert.equal(after.status, 'FILLED_SHADOW', '30m fetch failure must NEVER overwrite FILLED_SHADOW');
    assert.equal(after.shadowEntryPrice, setup.retestLimitPrice);
  } finally {
    store.close();
  }
});

test('[P2-LF-04] 16-bar (64h) cooldown suppresses duplicate Bear Pennant triggers in live lookback=2 scans', () => {
  const { bars4h, nowMs } = makeSynthetic4hPattern({ risingUpper: false });
  const dailyStart = nowMs - 65 * DAY_MS;
  const daily = makeDailyBars(65, dailyStart, 'BEAR');

  const baseline = detectBearPennantSetupsOn4h({
    symbol: 'SOLUSDT',
    bars4h,
    dailyBars: daily,
    btcDailyBars: daily,
    tier: 1,
    fundingBp: 0,
    apexOverlap: false,
    nowMs,
    lookbackClosedBars: 2,
  });
  assert.equal(baseline.length, 1, 'Baseline synthetic pattern should fire once');

  // With a persisted signal 24h earlier (< 64h cooldown), live lookback=2 scan MUST suppress firing!
  const suppressed = detectBearPennantSetupsOn4h({
    symbol: 'SOLUSDT',
    bars4h,
    dailyBars: daily,
    btcDailyBars: daily,
    tier: 1,
    fundingBp: 0,
    apexOverlap: false,
    nowMs,
    lookbackClosedBars: 2,
    lastKnownSignalTsMs: baseline[0].signalTsMs - 24 * HOUR_MS,
  });
  assert.equal(suppressed.length, 0, 'Signal within 64h cooldown window must be suppressed');

  // With a persisted signal 68h earlier (>= 64h cooldown), live scan MUST allow firing again!
  const allowed = detectBearPennantSetupsOn4h({
    symbol: 'SOLUSDT',
    bars4h,
    dailyBars: daily,
    btcDailyBars: daily,
    tier: 1,
    fundingBp: 0,
    apexOverlap: false,
    nowMs,
    lookbackClosedBars: 2,
    lastKnownSignalTsMs: baseline[0].signalTsMs - 68 * HOUR_MS,
  });
  assert.equal(allowed.length, 1, 'Signal after >=64h cooldown must be allowed');
});



