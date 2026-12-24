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
import { scanXsecLeaderV7 } from '../src/server/quant/xsecLeaderSensor.ts';
import { buildCausal4hBarsFrom1h } from '../src/server/verification/fullStackReplay.ts';
import { APEX_V7_UNIVERSE } from '../src/shared/universe.ts';
import type { BreadthSnapshot, OhlcvBar, RuntimeConfig } from '../src/shared/types.ts';

function buildTrendSeries1h(params: {
  count: number;
  startTsMs: number;
  basePrice: number;
  hourlyReturn: number;
  wickFrac?: number;
  volume?: number;
}): OhlcvBar[] {
  const wickFrac = params.wickFrac ?? 0.004;
  const vol = params.volume ?? 100_000;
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
      volume: vol,
    });
    p = close;
  }
  return bars;
}

function makeDualBreadth(timestampMs: number, bullShare: number): BreadthSnapshot {
  const total = APEX_V7_UNIVERSE.length;
  const bull = Math.round(total * bullShare);
  return {
    timestampMs,
    mode: 'ALL40_40PCT',
    all40BullCount: bull,
    all40TotalCount: total,
    all40BullShare: bullShare,
    maj10BullCount: 5,
    maj10TotalCount: 10,
    maj10BullShare: 0.5,
    longAlignedAll40: bull,
    shortAlignedAll40: total - bull,
    longAlignedMaj10: 5,
    shortAlignedMaj10: 5,
    passesLongAll40: true,
    passesShortAll40: true,
    passesLongMaj10: true,
    passesShortMaj10: true,
    symbols: [],
  };
}

function buildXsecUniverseData(startTsMs: number, count: number): {
  bars1hBySymbol: Map<string, OhlcvBar[]>;
  bars4hBySymbol: Map<string, OhlcvBar[]>;
  targetBarOpenTimeMs: number;
} {
  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const bars4hBySymbol = new Map<string, OhlcvBar[]>();
  const total = APEX_V7_UNIVERSE.length;

  APEX_V7_UNIVERSE.forEach((symbol, idx) => {
    const isBull = idx < total / 2;
    const mag = isBull ? 0.001 + (total / 2 - idx) * 0.0002 : -(0.001 + (idx - total / 2 + 1) * 0.0002);
    const bars1h = buildTrendSeries1h({
      count,
      startTsMs,
      basePrice: 100 + idx * 5,
      hourlyReturn: mag,
      wickFrac: 0.004,
      volume: 250_000,
    });
    bars1hBySymbol.set(symbol, bars1h);
    bars4hBySymbol.set(symbol, buildCausal4hBarsFrom1h(bars1h));
  });

  const targetBarOpenTimeMs = startTsMs + (count - 1) * ONE_HOUR_MS;
  return { bars1hBySymbol, bars4hBySymbol, targetBarOpenTimeMs };
}

test('K=1 / H3 RuntimeConfig: s4bAllowLong defaults to false and parses S4B_ALLOW_LONG env strictly', () => {
  assert.equal(DEFAULT_RUNTIME_CONFIG.s4bAllowLong, false);
  assert.equal(loadRuntimeConfigFromEnv({}).s4bAllowLong, false);
  assert.equal(loadRuntimeConfigFromEnv({ S4B_ALLOW_LONG: 'true' }).s4bAllowLong, true);
  assert.equal(loadRuntimeConfigFromEnv({ S4B_ALLOW_LONG: 'on' }).s4bAllowLong, true);
  assert.equal(loadRuntimeConfigFromEnv({ S4B_ALLOW_LONG: 'false' }).s4bAllowLong, false);
  assert.equal(loadRuntimeConfigFromEnv({ S4B_ALLOW_LONG: 'off' }).s4bAllowLong, false);
  assert.equal(loadRuntimeConfigFromEnv({ S4B_ALLOW_LONG: '0' }).s4bAllowLong, false);
  assert.throws(() => loadRuntimeConfigFromEnv({ S4B_ALLOW_LONG: 'flase' }), /Invalid boolean/);
});

test('K=1 / H3 scanXsecLeaderV7: defaults to allowLong=false (SHORT-only); explicit allowLong=true preserves LONG+SHORT', () => {
  const startTsMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const count = 24 * 20;
  const { bars1hBySymbol, bars4hBySymbol, targetBarOpenTimeMs } = buildXsecUniverseData(startTsMs, count);
  const breadth = makeDualBreadth(targetBarOpenTimeMs + ONE_HOUR_MS, 0.5);

  const defaultRes = scanXsecLeaderV7({
    bars1hBySymbol,
    bars4hBySymbol,
    breadth,
    targetBarOpenTimeMs,
  });
  const explicitFalseRes = scanXsecLeaderV7({
    bars1hBySymbol,
    bars4hBySymbol,
    breadth,
    targetBarOpenTimeMs,
    options: { allowLong: false },
  });
  const explicitTrueRes = scanXsecLeaderV7({
    bars1hBySymbol,
    bars4hBySymbol,
    breadth,
    targetBarOpenTimeMs,
    options: { allowLong: true },
  });

  // Default & explicit false are bit-identical and emit zero S4B_LONG signals
  assert.deepEqual(defaultRes, explicitFalseRes);
  assert.equal(defaultRes.filter((s) => s.action === 'LONG').length, 0);
  const defaultShorts = defaultRes.filter((s) => s.action === 'SHORT');
  assert.ok(defaultShorts.length > 0, 'Expected S4B_SHORT signals under default allowLong=false');

  // Explicit allowLong=true keeps both LONG and SHORT
  assert.ok(explicitTrueRes.filter((s) => s.action === 'LONG').length > 0);
  assert.deepEqual(
    explicitTrueRes.filter((s) => s.action === 'SHORT'),
    defaultShorts,
    'S4B_SHORT signals must remain bit-identical'
  );
});

test('K=1 ExecutionEngineV7: s4bAllowLong=false blocks S4B_LONG while leaving S4B_SHORT and E1_PURE untouched', async () => {
  const startTsMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const count = 24 * 20;
  const { bars1hBySymbol, bars4hBySymbol, targetBarOpenTimeMs } = buildXsecUniverseData(startTsMs, count);
  const entryTsMs = targetBarOpenTimeMs + ONE_HOUR_MS;
  const nowMs = entryTsMs + 5_000;

  const runScanWithFlag = async (s4bAllowLong: boolean) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-k1-test-'));
    const dbPath = path.join(tmpDir, 'apex.sqlite');
    const store = new SqliteStoreV7(dbPath);
    try {
      const cfg: RuntimeConfig = {
        ...DEFAULT_RUNTIME_CONFIG,
        executionMode: 'SHADOW',
        s4bEnabled: true,
        s4bAllowLong,
        e1MaxPitRank: 0, // Explicit legacy full-universe scope for isolating s4bAllowLong parity
        s4bRebalanceUtcHour: 0,
        breadthMode: 'ALL40_40PCT',
      };
      const client = new BybitV5Client({ apiKey: '', apiSecret: '', testnet: true });
      const engine = new ExecutionEngineV7({
        store,
        client,
        getConfig: () => cfg,
      });

      const res = await engine.runHourlyScanCycle({
        nowMs,
        symbols: [...APEX_V7_UNIVERSE],
        bars1hBySymbol,
        bars4hBySymbol,
        klineRollRetryDelayMs: 0,
        postOnlyVerifyDelayMs: 0,
      });

      const signals = store.getRecentSignals(5000, 'ALL');
      return { res, signals };
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  const legacy = await runScanWithFlag(true);
  const k1 = await runScanWithFlag(false);

  const legacyS4bLong = legacy.signals.filter((s) => s.sleeve === 'S4B_XSEC' && s.action === 'LONG');
  const legacyS4bShort = legacy.signals.filter((s) => s.sleeve === 'S4B_XSEC' && s.action === 'SHORT');
  const k1S4bLong = k1.signals.filter((s) => s.sleeve === 'S4B_XSEC' && s.action === 'LONG');
  const k1S4bShort = k1.signals.filter((s) => s.sleeve === 'S4B_XSEC' && s.action === 'SHORT');

  assert.ok(legacyS4bLong.length > 0, 'Explicit allowLong=true must emit S4B_LONG signals');
  assert.equal(k1S4bLong.length, 0, 'H3/K=1 default must block all S4B_LONG signals');
  assert.deepEqual(
    k1S4bShort.map((s) => s.id).sort(),
    legacyS4bShort.map((s) => s.id).sort(),
    'S4B_SHORT signals must be unchanged'
  );

  const sampleSym = APEX_V7_UNIVERSE[0];
  const e1Baseline = scanPureSensorV7({
    symbol: sampleSym,
    ltfBars: bars1hBySymbol.get(sampleSym)!,
    htfBars: bars4hBySymbol.get(sampleSym)!,
  });
  const baseE1Ids = legacy.signals.filter((s) => s.sleeve === 'E1_PURE').map((s) => s.id).sort();
  const k1E1Ids = k1.signals.filter((s) => s.sleeve === 'E1_PURE').map((s) => s.id).sort();
  assert.deepEqual(k1E1Ids, baseE1Ids, 'E1_PURE (LONG & SHORT) signals must remain identical');
  assert.ok(Array.isArray(e1Baseline));
});
