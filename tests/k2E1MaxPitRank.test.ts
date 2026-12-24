import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { createApexV7Server } from '../server.ts';
import {
  DEFAULT_RUNTIME_CONFIG,
  loadRuntimeConfigFromEnv,
} from '../src/server/config/runtimeConfig.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import { BybitV5Client, type BybitTransport } from '../src/server/execution/bybitV5Client.ts';
import {
  ExecutionEngineV7,
  MIN_PIT_RANK_QUORUM,
} from '../src/server/execution/executionEngineV7.ts';
import { ONE_HOUR_MS, scanPureSensorV7 } from '../src/server/quant/pureSensorV7.ts';
import {
  resolvePitRankMapForTs,
  type PitMonthlySchedule,
} from '../src/server/research/pitUniverse.ts';
import {
  buildCausal4hBarsFrom1h,
  runFullStackReplay,
} from '../src/server/verification/fullStackReplay.ts';
import { APEX_V7_UNIVERSE } from '../src/shared/universe.ts';
import type { OhlcvBar, RuntimeConfig } from '../src/shared/types.ts';

const DAY_MS = 86_400_000;

function buildE1SignalSeries1h(params: {
  count: number;
  startTsMs: number;
  basePrice: number;
  phaseOffset: number;
}): OhlcvBar[] {
  const bars: OhlcvBar[] = [];
  let p = params.basePrice;
  for (let i = 0; i < params.count; i++) {
    const cyc = (i + params.phaseOffset) % 60;
    let r = 0.0025;
    if (cyc >= 20 && cyc <= 23) r = -0.017;
    else if (cyc >= 24 && cyc <= 36) r = 0.004;
    else if (cyc >= 37 && cyc <= 40) r = -0.015;
    else if (cyc >= 41 && cyc <= 53) r = 0.005;
    else if (cyc >= 54 && cyc <= 57) r = -0.017;

    const open = p;
    const close = Math.max(5, open * (1 + r));
    const high = Math.max(open, close) * 1.003;
    const low = Math.min(open, close) * 0.997;
    bars.push({
      open_time: params.startTsMs + i * ONE_HOUR_MS,
      open: Number(open.toFixed(4)),
      high: Number(high.toFixed(4)),
      low: Number(low.toFixed(4)),
      close: Number(close.toFixed(4)),
      volume: 250_000,
    });
    p = close;
  }
  return bars;
}

function buildXsecSeries1h(params: {
  count: number;
  startTsMs: number;
  basePrice: number;
  hourlyReturn: number;
}): OhlcvBar[] {
  const wickFrac = 0.004;
  const bars: OhlcvBar[] = [];
  let p = params.basePrice;
  for (let i = 0; i < params.count; i++) {
    const open = p;
    const jitter = (i % 2 === 0 ? 1 : -1) * wickFrac * 0.15;
    const close = Math.max(0.5, open * (1 + params.hourlyReturn + jitter));
    const high = Math.max(open, close) * (1 + wickFrac);
    const low = Math.max(0.25, Math.min(open, close) * (1 - wickFrac));
    bars.push({
      open_time: params.startTsMs + i * ONE_HOUR_MS,
      open: Number(open.toFixed(6)),
      high: Number(high.toFixed(6)),
      low: Number(low.toFixed(6)),
      close: Number(close.toFixed(6)),
      volume: 250_000,
    });
    p = close;
  }
  return bars;
}

function makeUniverseFixture() {
  const startTsMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const count = 24 * 20; // 480 bars -> last bar opens 23:00 UTC -> next boundary 00:00 UTC
  const total = APEX_V7_UNIVERSE.length;
  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const bars4hBySymbol = new Map<string, OhlcvBar[]>();
  const pitRankBySymbol = new Map<string, number>();

  APEX_V7_UNIVERSE.forEach((symbol, idx) => {
    const rank = idx + 1;
    pitRankBySymbol.set(symbol, rank);

    let bars1h: OhlcvBar[];
    if (rank === 1 || rank === 16) {
      bars1h = buildE1SignalSeries1h({
        count,
        startTsMs,
        basePrice: 100 + idx * 5,
        phaseOffset: 0,
      });
    } else {
      const isBull = idx < total / 2;
      const mag = isBull
        ? 0.001 + (total / 2 - idx) * 0.0002
        : -(0.001 + (idx - total / 2 + 1) * 0.0002);
      bars1h = buildXsecSeries1h({
        count,
        startTsMs,
        basePrice: 100 + idx * 5,
        hourlyReturn: mag,
      });
    }
    bars1hBySymbol.set(symbol, bars1h);
    bars4hBySymbol.set(symbol, buildCausal4hBarsFrom1h(bars1h));
  });

  const entryTsMs = startTsMs + count * ONE_HOUR_MS;
  const nowMs = entryTsMs + 25_000; // 00:00:25 UTC
  return { startTsMs, count, bars1hBySymbol, bars4hBySymbol, pitRankBySymbol, nowMs };
}

function makeDailyKlineRows(params: {
  todayUtcOpenMs: number;
  turnoverUsd: number;
  days?: number;
  includeFormingSpike?: boolean;
  baseVolume?: number;
}): string[][] {
  const days = params.days ?? 30;
  const rows: string[][] = [];
  if (params.includeFormingSpike) {
    // Ongoing UTC day bar with $100B spike — MUST be ignored (Zero Lookahead)
    rows.push([
      String(params.todayUtcOpenMs),
      '100',
      '105',
      '95',
      '102',
      '999999999',
      '100000000000',
    ]);
  }
  for (let d = 1; d <= days; d++) {
    const openMs = params.todayUtcOpenMs - d * DAY_MS;
    rows.push([
      String(openMs),
      '100',
      '101',
      '99',
      '100',
      String(params.baseVolume ?? 1),
      String(params.turnoverUsd),
    ]);
  }
  return rows;
}

test('K=2 / H3 RuntimeConfig: e1MaxPitRank defaults to 15 and clamps [1..40] (0=disabled)', () => {
  assert.equal(DEFAULT_RUNTIME_CONFIG.e1MaxPitRank, 15);
  assert.equal(loadRuntimeConfigFromEnv({}).e1MaxPitRank, 15);
  assert.equal(loadRuntimeConfigFromEnv({ E1_MAX_PIT_RANK: '0' }).e1MaxPitRank, 0);
  assert.equal(loadRuntimeConfigFromEnv({ E1_MAX_PIT_RANK: '-5' }).e1MaxPitRank, 0);
  assert.equal(loadRuntimeConfigFromEnv({ E1_MAX_PIT_RANK: 'abc' }).e1MaxPitRank, 15);
  assert.equal(loadRuntimeConfigFromEnv({ E1_MAX_PIT_RANK: '0.5' }).e1MaxPitRank, 1);
  assert.equal(loadRuntimeConfigFromEnv({ E1_MAX_PIT_RANK: '99' }).e1MaxPitRank, 40);
  assert.equal(loadRuntimeConfigFromEnv({ E1_MAX_PIT_RANK: '15.9' }).e1MaxPitRank, 15);
});

test('K=2 BybitV5Client.getKlines parses row[6] USDT turnover (not row[5] base volume)', async () => {
  const transport: BybitTransport = async () => ({
    statusCode: 200,
    body: JSON.stringify({
      retCode: 0,
      retMsg: 'OK',
      result: {
        list: [
          ['1700000000000', '100', '105', '99', '104', '500000000', '123456789.5'],
        ],
      },
    }),
  });
  const client = new BybitV5Client({ apiKey: '', apiSecret: '', environment: 'DEMO', transport, retryDelayMs: 0 });
  const bars = await client.getKlines('BTCUSDT', 'D', 1);
  assert.equal(bars.length, 1);
  assert.equal(bars[0].volume, 500_000_000);
  assert.equal(bars[0].turnover, 123_456_789.5);
});

test('K=2 ExecutionEngineV7: e1MaxPitRank=15 blocks E1 rank>15 while keeping rank<=15 and S4B_SHORT rank>15 intact', async () => {
  const { bars1hBySymbol, bars4hBySymbol, pitRankBySymbol, nowMs } = makeUniverseFixture();
  const rank1Sym = APEX_V7_UNIVERSE[0];
  const rank16Sym = APEX_V7_UNIVERSE[15];

  assert.ok(
    scanPureSensorV7({
      symbol: rank1Sym,
      ltfBars: bars1hBySymbol.get(rank1Sym)!,
      htfBars: bars4hBySymbol.get(rank1Sym)!,
      options: { includeRejected: true },
    }).length > 0
  );

  const runScanWithConfig = async (e1MaxPitRank: number, rankMap: ReadonlyMap<string, number> | null | undefined) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-k2-test-'));
    const store = new SqliteStoreV7(path.join(tmpDir, 'apex.sqlite'));
    try {
      const cfg: RuntimeConfig = {
        ...DEFAULT_RUNTIME_CONFIG,
        executionMode: 'SHADOW',
        s4bEnabled: true,
        s4bAllowLong: false,
        e1MaxPitRank,
        s4bRebalanceUtcHour: 0,
        breadthMode: 'ALL40_40PCT',
      };
      const client = new BybitV5Client({ apiKey: '', apiSecret: '', environment: 'DEMO' });
      const engine = new ExecutionEngineV7({ store, client, getConfig: () => cfg });
      const res = await engine.runHourlyScanCycle({
        nowMs,
        symbols: [...APEX_V7_UNIVERSE],
        bars1hBySymbol,
        bars4hBySymbol,
        pitRankBySymbol: rankMap,
        klineRollRetryDelayMs: 0,
        postOnlyVerifyDelayMs: 0,
      });
      return { res, signals: store.getRecentSignals(5000, 'ALL') };
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  const base = await runScanWithConfig(0, undefined);
  const k2 = await runScanWithConfig(15, pitRankBySymbol);

  assert.ok(base.signals.filter((s) => s.sleeve === 'E1_PURE' && s.symbol === rank16Sym).length > 0);
  assert.equal(
    k2.signals.filter((s) => s.sleeve === 'E1_PURE' && (pitRankBySymbol.get(s.symbol) ?? 999) > 15).length,
    0
  );
  assert.equal(k2.signals.filter((s) => s.sleeve === 'S4B_XSEC' && s.action === 'LONG').length, 0);
  assert.deepEqual(
    k2.signals.filter((s) => s.sleeve === 'E1_PURE' && s.symbol === rank1Sym).map((s) => s.id).sort(),
    base.signals.filter((s) => s.sleeve === 'E1_PURE' && s.symbol === rank1Sym).map((s) => s.id).sort()
  );
  assert.deepEqual(
    k2.signals.filter((s) => s.sleeve === 'S4B_XSEC' && s.action === 'SHORT' && (pitRankBySymbol.get(s.symbol) ?? 0) > 15).map((s) => s.id).sort(),
    base.signals.filter((s) => s.sleeve === 'S4B_XSEC' && s.action === 'SHORT' && (pitRankBySymbol.get(s.symbol) ?? 0) > 15).map((s) => s.id).sort()
  );
});

test('P0-01 Fail-Closed: pitRankBySymbol=null scans 0 E1 symbols and makes 0 live 1D kline calls', async () => {
  const { bars1hBySymbol, bars4hBySymbol, nowMs } = makeUniverseFixture();
  let dailyCalls = 0;
  const transport: BybitTransport = async (req) => {
    if (req.url.includes('/v5/market/kline') && req.url.includes('interval=D')) dailyCalls++;
    throw new Error(`Unexpected HTTP call: ${req.url}`);
  };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-p001-null-'));
  const store = new SqliteStoreV7(path.join(tmpDir, 'apex.sqlite'));
  try {
    const cfg: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'SHADOW',
      e1MaxPitRank: 15,
      s4bEnabled: true,
      s4bAllowLong: false,
    };
    const alerts: string[] = [];
    const client = new BybitV5Client({ apiKey: '', apiSecret: '', environment: 'DEMO', transport, retryDelayMs: 0 });
    const engine = new ExecutionEngineV7({
      store,
      client,
      getConfig: () => cfg,
      onAlert: (a) => alerts.push(a.title),
    });

    const res = await engine.runHourlyScanCycle({
      nowMs,
      symbols: [...APEX_V7_UNIVERSE],
      bars1hBySymbol,
      bars4hBySymbol,
      pitRankBySymbol: null,
      klineRollRetryDelayMs: 0,
      postOnlyVerifyDelayMs: 0,
    });

    assert.equal(dailyCalls, 0, 'Replay fail-closed (null) must NEVER fetch live 1D klines');
    assert.equal(res.allSignals.filter((s) => s.sleeve === 'E1_PURE').length, 0);
    assert.ok(res.allSignals.filter((s) => s.sleeve === 'S4B_XSEC' && s.action === 'SHORT').length > 0);
    assert.ok(res.warnings.some((w) => w.includes('E1_PIT_RANK_UNAVAILABLE_FAIL_CLOSED')));
    assert.equal(alerts.length, 1);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-01 Fail-Closed Quorum (<36/40) prevents subset promotion & keeps S4B_SHORT intact', async () => {
  const { bars1hBySymbol, bars4hBySymbol, nowMs } = makeUniverseFixture();
  const todayUtcOpenMs = Math.floor(nowMs / DAY_MS) * DAY_MS;

  // Only 35 symbols succeed (below MIN_PIT_RANK_QUORUM=36)
  const okSet = new Set(APEX_V7_UNIVERSE.slice(5)); // 35 mid/low caps
  const transport: BybitTransport = async (req) => {
    const parsed = new URL(req.url);
    const sym = parsed.searchParams.get('symbol') ?? '';
    if (!okSet.has(sym)) {
      throw new Error('Timeout');
    }
    return {
      statusCode: 200,
      body: JSON.stringify({
        retCode: 0,
        retMsg: 'OK',
        result: { list: makeDailyKlineRows({ todayUtcOpenMs, turnoverUsd: 10_000_000 }) },
      }),
    };
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-p001-quorum-'));
  const store = new SqliteStoreV7(path.join(tmpDir, 'apex.sqlite'));
  try {
    const cfg: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      executionMode: 'SHADOW',
      e1MaxPitRank: 15,
      s4bEnabled: true,
      s4bAllowLong: false,
    };
    const client = new BybitV5Client({ apiKey: '', apiSecret: '', environment: 'DEMO', transport, retryDelayMs: 0 });
    const engine = new ExecutionEngineV7({ store, client, getConfig: () => cfg });

    const res = await engine.runHourlyScanCycle({
      nowMs,
      symbols: [...APEX_V7_UNIVERSE],
      bars1hBySymbol,
      bars4hBySymbol,
      pitRankBySymbol: undefined,
      klineRollRetryDelayMs: 0,
      postOnlyVerifyDelayMs: 0,
    });

    assert.equal(MIN_PIT_RANK_QUORUM, 36);
    assert.equal(res.allSignals.filter((s) => s.sleeve === 'E1_PURE').length, 0);
    assert.ok(res.allSignals.filter((s) => s.sleeve === 'S4B_XSEC' && s.action === 'SHORT').length > 0);
    assert.ok(res.warnings.some((w) => w.includes('E1_PIT_RANK_UNAVAILABLE_FAIL_CLOSED') && w.includes('35/40')));
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-01 Live 1D ranker: ignores forming $100B spike, uses localeCompare ties, isolates DEMO vs MAINNET cache, and expires next day', async () => {
  const { nowMs } = makeUniverseFixture();
  const todayUtcOpenMs = Math.floor(nowMs / DAY_MS) * DAY_MS;
  let calls = 0;

  // Give symbol[15] a huge FORMING-day spike ($100B) but low closed turnover ($1M)
  // Give symbol[0] and symbol[1] exact tie ($500M) -> localeCompare determines rank 1 vs 2
  // Give all others $50M closed turnover with huge baseVolume so row[5] cannot corrupt ranking
  const spikeSym = APEX_V7_UNIVERSE[15];
  const tieA = APEX_V7_UNIVERSE[0];
  const tieB = APEX_V7_UNIVERSE[1];
  const expectedTieFirst = tieA.localeCompare(tieB) < 0 ? tieA : tieB;
  const expectedTieSecond = expectedTieFirst === tieA ? tieB : tieA;

  const transport: BybitTransport = async (req) => {
    calls++;
    const sym = new URL(req.url).searchParams.get('symbol') ?? '';
    if (sym === spikeSym) {
      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: makeDailyKlineRows({
              todayUtcOpenMs,
              turnoverUsd: 1_000_000,
              includeFormingSpike: true,
              baseVolume: 999_999_999,
            }),
          },
        }),
      };
    }
    const turnoverUsd = sym === tieA || sym === tieB ? 500_000_000 : 50_000_000;
    return {
      statusCode: 200,
      body: JSON.stringify({
        retCode: 0,
        retMsg: 'OK',
        result: { list: makeDailyKlineRows({ todayUtcOpenMs, turnoverUsd, baseVolume: 1_000 }) },
      }),
    };
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-p001-cache-'));
  const store = new SqliteStoreV7(path.join(tmpDir, 'apex.sqlite'));
  try {
    const client = new BybitV5Client({ apiKey: '', apiSecret: '', environment: 'DEMO', transport, retryDelayMs: 0 });
    const engine = new ExecutionEngineV7({
      store,
      client,
      getConfig: () => ({ ...DEFAULT_RUNTIME_CONFIG, bybitEnvironment: 'DEMO', e1MaxPitRank: 15 }),
    });

    const first = await engine.resolveLivePitRankMap({ nowMs, bybitEnvironment: 'DEMO', klineRollRetryDelayMs: 0 });
    assert.ok(first.ranks);
    assert.equal(first.fromCache, false);
    assert.equal(first.validCount, 40);
    assert.equal(calls, 40);
    assert.equal(first.ranks.get(expectedTieFirst), 1);
    assert.equal(first.ranks.get(expectedTieSecond), 2);
    assert.equal(first.ranks.get(spikeSym), 40, 'Forming $100B spike must be ignored (Zero Lookahead)');

    // Restart hydration on same UTC day in DEMO -> 0 extra 1D calls
    const second = await engine.resolveLivePitRankMap({ nowMs: nowMs + 3600_000, bybitEnvironment: 'DEMO', klineRollRetryDelayMs: 0 });
    assert.ok(second.ranks);
    assert.equal(second.fromCache, true);
    assert.equal(calls, 40);

    // Separate env (MAINNET) must NOT reuse DEMO cache (INV_09)
    const mainnetRes = await engine.resolveLivePitRankMap({ nowMs, bybitEnvironment: 'MAINNET', klineRollRetryDelayMs: 0 });
    assert.ok(mainnetRes.ranks);
    assert.equal(mainnetRes.fromCache, false);
    assert.equal(calls, 80);
    assert.ok(store.getKv('e1_pit_rank_snapshot_v1:DEMO'));
    assert.ok(store.getKv('e1_pit_rank_snapshot_v1:MAINNET'));

    // Next UTC day expires DEMO cache immediately (re-fetches 40 symbols)
    const nextDay = await engine.resolveLivePitRankMap({
      nowMs: nowMs + DAY_MS,
      bybitEnvironment: 'DEMO',
      klineRollRetryDelayMs: 0,
    });
    assert.equal(nextDay.fromCache, false);
    assert.equal(nextDay.ranks, null, 'Day-roll stale bars must fail closed (<36 at expectedLastClosed1dOpenMs)');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-01 POST /api/scan respects live Top-15 PIT ranking (fail-closed when 1D quorum fails)', async () => {
  const { nowMs } = makeUniverseFixture();
  const todayUtcOpenMs = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const transport: BybitTransport = async (req) => {
    const parsed = new URL(req.url);
    const interval = parsed.searchParams.get('interval');
    if (interval === 'D') {
      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: { list: makeDailyKlineRows({ todayUtcOpenMs, turnoverUsd: 10_000_000, days: 5 }) }, // <20 valid days
        }),
      };
    }
    return {
      statusCode: 200,
      body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }),
    };
  };

  const client = new BybitV5Client({ apiKey: '', apiSecret: '', environment: 'DEMO', transport, retryDelayMs: 0 });
  const srv = await createApexV7Server({
    dbPath: ':memory:',
    client,
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    getOwnerPin: () => '12345678',
    getVaultSecret: () => 'test-vault-secret-for-k2-api-scan!!',
    env: {
      NODE_ENV: 'test',
      BYBIT_ENV: 'DEMO',
      EXECUTION_MODE: 'SHADOW',
      E1_MAX_PIT_RANK: '15',
    },
  });

  const httpSrv = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}`;
  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '12345678' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';

    const scanRes = await fetch(`${baseUrl}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ executeEntries: false }),
    });
    assert.equal(scanRes.status, 200);
    const body = (await scanRes.json()) as {
      ok: boolean;
      signals: Array<{ sleeve?: string }>;
      warnings?: string[];
    };
    assert.equal(body.ok, true);
    assert.equal(body.signals.filter((s) => s.sleeve === 'E1_PURE').length, 0);
    assert.ok(body.warnings?.some((w) => w.includes('E1_PIT_RANK_UNAVAILABLE_FAIL_CLOSED')));
  } finally {
    await srv.shutdown();
  }
});

test('K=2 resolvePitRankMapForTs enforces P5.4 month-recency guard & runFullStackReplay requires pitRankResolver', async () => {
  const janTs = Date.UTC(2026, 0, 15, 0, 0, 0);
  const febTs = Date.UTC(2026, 1, 15, 0, 0, 0);
  const schedule: Pick<PitMonthlySchedule, 'months' | 'rankByMonthKey'> = {
    months: [{ monthKey: '2026-01', asOfMs: Date.UTC(2026, 0, 1), symbols: ['BTCUSDT'] }],
    rankByMonthKey: new Map([['2026-01', new Map([['BTCUSDT', 1]])]]),
  };
  assert.equal(resolvePitRankMapForTs(schedule, janTs)?.get('BTCUSDT'), 1);
  assert.equal(resolvePitRankMapForTs(schedule, febTs), null, 'Missing month must fail closed (P5.4)');

  const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  await assert.rejects(
    () =>
      runFullStackReplay({
        symbols: ['BTCUSDT'],
        bars1hBySymbol: new Map([['BTCUSDT', []]]),
        startMs,
        endMs: startMs + ONE_HOUR_MS,
        configOverrides: { e1MaxPitRank: 15 },
      }),
    /pitRankResolver/
  );
});
