import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_RUNTIME_CONFIG,
  loadRuntimeConfigFromEnv,
} from '../src/server/config/runtimeConfig.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import { BybitV5Client } from '../src/server/execution/bybitV5Client.ts';
import { ExecutionEngineV7 } from '../src/server/execution/executionEngineV7.ts';
import { ONE_HOUR_MS, scanPureSensorV7 } from '../src/server/quant/pureSensorV7.ts';
import {
  buildCausal4hBarsFrom1h,
  runFullStackReplay,
} from '../src/server/verification/fullStackReplay.ts';
import { APEX_V7_UNIVERSE } from '../src/shared/universe.ts';
import type { OhlcvBar, RuntimeConfig } from '../src/shared/types.ts';

function buildE1SignalSeries1h(params: {
  count: number;
  startTsMs: number;
  basePrice: number;
  phaseOffset: number;
}): OhlcvBar[] {
  const bars: OhlcvBar[] = [];
  let p = params.basePrice;
  for (let i = 0; i < params.count; i++) {
    const cyc = (i + params.phaseOffset) % 72;
    let r = 0.0045;
    if (cyc >= 14 && cyc <= 15) r = -0.003;
    else if (cyc >= 24 && cyc <= 26) r = -0.0075;
    else if (cyc === 27 || cyc === 28) r = 0.009;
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

test('K=2 RuntimeConfig: e1MaxPitRank defaults to 0 and parses E1_MAX_PIT_RANK opt-in env', () => {
  assert.equal(DEFAULT_RUNTIME_CONFIG.e1MaxPitRank, 0);
  assert.equal(loadRuntimeConfigFromEnv({}).e1MaxPitRank, 0);
  assert.equal(loadRuntimeConfigFromEnv({ E1_MAX_PIT_RANK: '0' }).e1MaxPitRank, 0);
  assert.equal(loadRuntimeConfigFromEnv({ E1_MAX_PIT_RANK: '-5' }).e1MaxPitRank, 0);
  assert.equal(loadRuntimeConfigFromEnv({ E1_MAX_PIT_RANK: 'abc' }).e1MaxPitRank, 0);
  assert.equal(loadRuntimeConfigFromEnv({ E1_MAX_PIT_RANK: '15' }).e1MaxPitRank, 15);
  assert.equal(loadRuntimeConfigFromEnv({ E1_MAX_PIT_RANK: '15.9' }).e1MaxPitRank, 15);
});

test('K=2 ExecutionEngineV7: e1MaxPitRank=0 allows rank>15; e1MaxPitRank=15 blocks only E1_PURE rank>15 while keeping E1 rank<=15 and S4B_SHORT rank>15 intact', async () => {
  const startTsMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const count = 24 * 20; // 480 bars -> last bar opens 23:00 UTC -> next boundary 00:00 UTC (S4B rebalance)
  const total = APEX_V7_UNIVERSE.length;

  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const bars4hBySymbol = new Map<string, OhlcvBar[]>();
  const pitRankBySymbol = new Map<string, number>();

  // Assign ranks 1..40 in universe order; force strongest downtrend losers (S4B_SHORT candidates) into rank > 15
  APEX_V7_UNIVERSE.forEach((symbol, idx) => {
    const rank = idx + 1;
    pitRankBySymbol.set(symbol, rank);

    let bars1h: OhlcvBar[];
    if (rank === 1 || rank === 16) {
      // Deterministic E1_PURE signal-rich series on both rank 1 (<=15) and rank 16 (>15)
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

  const rank1Sym = APEX_V7_UNIVERSE[0];
  const rank16Sym = APEX_V7_UNIVERSE[15];
  // Sanity-check that our synthetic series actually produces E1_PURE signals on both rank 1 and rank 16
  assert.ok(
    scanPureSensorV7({
      symbol: rank1Sym,
      ltfBars: bars1hBySymbol.get(rank1Sym)!,
      htfBars: bars4hBySymbol.get(rank1Sym)!,
      options: { includeRejected: true },
    }).length > 0,
    'Expected E1_PURE signals on rank 1 test symbol'
  );
  assert.ok(
    scanPureSensorV7({
      symbol: rank16Sym,
      ltfBars: bars1hBySymbol.get(rank16Sym)!,
      htfBars: bars4hBySymbol.get(rank16Sym)!,
      options: { includeRejected: true },
    }).length > 0,
    'Expected E1_PURE signals on rank 16 test symbol'
  );

  const entryTsMs = startTsMs + count * ONE_HOUR_MS;
  const nowMs = entryTsMs + 5_000;

  const runScanWithConfig = async (e1MaxPitRank: number, passRankMap: boolean) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-k2-test-'));
    const dbPath = path.join(tmpDir, 'apex.sqlite');
    const store = new SqliteStoreV7(dbPath);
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
      const client = new BybitV5Client({ apiKey: '', apiSecret: '', testnet: true });
      const engine = new ExecutionEngineV7({
        store,
        client,
        getConfig: () => cfg,
      });

      await engine.runHourlyScanCycle({
        nowMs,
        symbols: [...APEX_V7_UNIVERSE],
        bars1hBySymbol,
        bars4hBySymbol,
        pitRankBySymbol: passRankMap ? pitRankBySymbol : undefined,
        klineRollRetryDelayMs: 0,
        postOnlyVerifyDelayMs: 0,
      });

      return store.getRecentSignals(5000, 'ALL');
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  // 1) Prod default: e1MaxPitRank=0 (with and without rankMap) must be identical and emit rank 16 E1_PURE
  const prodDefaultNoMap = await runScanWithConfig(0, false);
  const prodDefaultWithMap = await runScanWithConfig(0, true);
  assert.deepEqual(
    prodDefaultWithMap.map((s) => s.id).sort(),
    prodDefaultNoMap.map((s) => s.id).sort(),
    'e1MaxPitRank=0 must ignore pitRankBySymbol and remain 100% bit-identical to prod default'
  );

  const baseE1Rank1 = prodDefaultNoMap.filter((s) => s.sleeve === 'E1_PURE' && s.symbol === rank1Sym);
  const baseE1Rank16 = prodDefaultNoMap.filter((s) => s.sleeve === 'E1_PURE' && s.symbol === rank16Sym);
  const baseS4bShortGt15 = prodDefaultNoMap.filter(
    (s) => s.sleeve === 'S4B_XSEC' && s.action === 'SHORT' && (pitRankBySymbol.get(s.symbol) ?? 0) > 15
  );
  assert.ok(baseE1Rank1.length > 0, 'Prod default must emit E1_PURE on rank 1');
  assert.ok(baseE1Rank16.length > 0, 'Prod default must emit E1_PURE on rank 16 (>15)');
  assert.ok(baseS4bShortGt15.length > 0, 'Expected S4B_SHORT signals on rank > 15 symbols');

  // 2) K=2 opt-in: e1MaxPitRank=15 blocks 100% of E1_PURE with rank > 15, leaves rank<=15 and S4B_SHORT rank>15 intact
  const k2Signals = await runScanWithConfig(15, true);
  const k2E1Gt15 = k2Signals.filter(
    (s) => s.sleeve === 'E1_PURE' && (pitRankBySymbol.get(s.symbol) ?? 999) > 15
  );
  const k2E1Rank1 = k2Signals.filter((s) => s.sleeve === 'E1_PURE' && s.symbol === rank1Sym);
  const k2S4bShortGt15 = k2Signals.filter(
    (s) => s.sleeve === 'S4B_XSEC' && s.action === 'SHORT' && (pitRankBySymbol.get(s.symbol) ?? 0) > 15
  );
  const k2S4bLong = k2Signals.filter((s) => s.sleeve === 'S4B_XSEC' && s.action === 'LONG');

  assert.equal(k2E1Gt15.length, 0, 'K=2 must block 100% of E1_PURE signals for PIT rank > 15');
  assert.equal(k2S4bLong.length, 0, 'K=2 (cumulative on K=1) must keep S4B_LONG count at 0');
  assert.deepEqual(
    k2E1Rank1.map((s) => s.id).sort(),
    baseE1Rank1.map((s) => s.id).sort(),
    'E1_PURE signals for PIT rank <= 15 must remain untouched'
  );
  assert.deepEqual(
    k2S4bShortGt15.map((s) => s.id).sort(),
    baseS4bShortGt15.map((s) => s.id).sort(),
    'S4B_SHORT signals for PIT rank > 15 must remain untouched'
  );
});

test('K=2 runFullStackReplay: fails closed when e1MaxPitRank > 0 without pitRankResolver', async () => {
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
