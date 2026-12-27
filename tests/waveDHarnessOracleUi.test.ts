import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseResponseJsonSafe } from '../src/App.tsx';
import { LiveCockpitTab } from '../src/components/LiveCockpitTab.tsx';
import { SafetySettingsTab } from '../src/components/SafetySettingsTab.tsx';
import { loadRuntimeConfigFromEnv } from '../src/server/config/runtimeConfig.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import { BybitV5Client } from '../src/server/execution/bybitV5Client.ts';
import { ExecutionEngineV7 } from '../src/server/execution/executionEngineV7.ts';
import { ReconcilerWatchdog } from '../src/server/execution/reconcilerWatchdog.ts';
import {
  formatSummaryJsonBounded,
  type HandoverArtifactPayload,
} from '../src/server/research/handoverWriter.ts';
import { runAsymmetricWinnerMissStress } from '../src/server/research/statsV2.ts';
import { BybitV5DigitalTwin } from '../src/server/verification/bybitV5DigitalTwin.ts';
import { FormalInvariantOracle } from '../src/server/verification/invariantOracle.ts';
import { isSafePlaceholder, scanTextContent } from '../src/server/verification/opsecHygiene.ts';
import { parseSafetyNumericInput } from '../src/shared/numericInput.ts';
import type { ApiStateResponse, OhlcvBar } from '../src/shared/types.ts';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

// ============================================================================
// [Wave D-1] statsV2: meanSharpePerTrade must be per-trade Sharpe (mean / std), NOT t-stat
// ============================================================================
test('Wave D: runAsymmetricWinnerMissStress computes true per-trade Sharpe (scale-invariant vs N, not sqrt(N) t-stat)', () => {
  const block = [2.0, -1.0];
  const small = Array.from({ length: 25 }, () => block).flat(); // N = 50
  const large = Array.from({ length: 100 }, () => block).flat(); // N = 200

  const resSmall = runAsymmetricWinnerMissStress(small, { missRatePct: 0, iterations: 20, seed: 42 });
  const resLarge = runAsymmetricWinnerMissStress(large, { missRatePct: 0, iterations: 20, seed: 42 });

  // Mean = +0.5, sample std ~ 1.515 (N=50) / 1.504 (N=200) -> per-trade Sharpe ~ 0.33 (NOT 0.33 * sqrt(200) ~ 4.7!)
  assert.ok(
    resSmall.meanSharpePerTrade > 0.3 && resSmall.meanSharpePerTrade < 0.36,
    `Expected per-trade Sharpe ~0.33 for N=50, got ${resSmall.meanSharpePerTrade}`
  );
  assert.ok(
    resLarge.meanSharpePerTrade > 0.3 && resLarge.meanSharpePerTrade < 0.36,
    `Expected scale-invariant per-trade Sharpe ~0.33 for N=200, got ${resLarge.meanSharpePerTrade}`
  );
  assert.ok(
    Math.abs(resSmall.meanSharpePerTrade - resLarge.meanSharpePerTrade) < 0.02,
    'Per-trade Sharpe must not grow with sqrt(N)'
  );
});

// ============================================================================
// [Wave D-2] handoverWriter: semi-compact JSON omits undefined properties cleanly
// ============================================================================
test('Wave D: formatSummaryJsonBounded omits undefined fields and always outputs parseable JSON <= maxLines', () => {
  const largeMetrics: Record<string, unknown> = {};
  for (let i = 0; i < 40; i++) {
    largeMetrics[`metric_${i}`] = { a: i, b: i * 2, c: i * 3 };
  }
  const payload: HandoverArtifactPayload = {
    run_id: 'wave_d_handover_test',
    generated_at_iso: '2026-12-27T14:00:00.000Z',
    mode: 'full',
    multiple_testing_K: 2,
    manifest: undefined,
    gates: { G1: 'PASS', G2: 'PASS' },
    metrics: largeMetrics,
    four_way_r: undefined,
    correlations: undefined,
    notes: ['ok'],
  };

  // Force the semi-compact branch (pretty > 20 lines, semi-compact <= 20 lines)
  const formatted = formatSummaryJsonBounded(payload, 20);
  const lineCount = formatted.split('\n').length;
  assert.ok(lineCount <= 20, `Expected <= 20 lines, got ${lineCount}`);
  assert.ok(!formatted.includes('undefined'), 'Formatted JSON must never contain literal undefined');

  const reparsed = JSON.parse(formatted) as Record<string, unknown>;
  assert.equal(reparsed.run_id, 'wave_d_handover_test');
  assert.equal('manifest' in reparsed, false);
  assert.equal('four_way_r' in reparsed, false);
});

// ============================================================================
// [Wave D-3] opsecHygiene: strict placeholder regex catches secrets containing $A
// ============================================================================
test('Wave D: opsecHygiene catches real secrets containing $A or starting with $/{ while preserving valid templates', () => {
  // Real secrets that previously bypassed PLACEHOLDER_TOKEN_RE or startsWith('$') / startsWith('{')
  assert.equal(isSafePlaceholder('MySecret$Abc123'), false);
  assert.equal(isSafePlaceholder('$uperSecret99!'), false);
  assert.equal(isSafePlaceholder('{RealSecret$99'), false);
  assert.equal(isSafePlaceholder('<unclosedRealSecret99'), false);

  const secretLine = ['OWNER_PIN', '"MySecret$Abc123"'].join('=');
  const violations = scanTextContent('docs/leak.md', secretLine);
  assert.ok(
    violations.some((v) => v.code === 'OPSEC_HARDCODED_ENV_SECRET'),
    'Secret containing $A must trigger OPSEC_HARDCODED_ENV_SECRET'
  );

  // Legitimate templates & env variable references must still pass
  assert.equal(isSafePlaceholder('$OWNER_PIN'), true);
  assert.equal(isSafePlaceholder('${OWNER_PIN}'), true);
  assert.equal(isSafePlaceholder('https://hc-ping.com/${HEARTBEAT_UUID}'), true);
  assert.equal(isSafePlaceholder('<NTFY_TOPIC>'), true);
  assert.equal(isSafePlaceholder('{PLACEHOLDER_VAL}'), true);
  assert.equal(isSafePlaceholder('CHANGE_ME'), true);
});

// ============================================================================
// [Wave D-4] BybitV5DigitalTwin: faithful 1D klines, zero forming-bar lookahead & delisting order reject
// ============================================================================
test('Wave D: BybitV5DigitalTwin aggregates causal 1D klines, masks forming-bar future OHLCV, and rejects delisted orders', async () => {
  const day0 = Date.UTC(2026, 11, 24, 0, 0, 0);
  const nowMs = day0 + 2 * DAY_MS + 12 * HOUR_MS + 30 * 60_000; // Day 2 12:30 UTC (mid-bar of 12:00 UTC!)

  const bars1h: OhlcvBar[] = [];
  for (let h = 0; h < 72; h++) {
    const ts = day0 + h * HOUR_MS;
    const isFormingHour = h === 60; // Day 2 12:00 UTC
    const base = 100 + Math.floor(h / 24) * 10;
    bars1h.push({
      open_time: ts,
      open: base,
      high: isFormingHour ? 999 : base + 2,
      low: isFormingHour ? 1 : base - 2,
      close: isFormingHour ? 888 : base + 1,
      volume: isFormingHour ? 50_000 : 100,
      turnover: isFormingHour ? 44_400_000 : 10_500,
    });
  }

  const twin = new BybitV5DigitalTwin({ nowMs, initialEquityUsd: 1000 });
  twin.klines1h.set('BTCUSDT', bars1h);
  twin.quotes.set('BTCUSDT', {
    symbol: 'BTCUSDT',
    bid1Price: 120.0,
    ask1Price: 120.2,
    lastPrice: 120.5,
    markPrice: 120.4,
  });

  const client = new BybitV5Client({
    apiKey: twin.apiKey,
    apiSecret: twin.apiSecret,
    environment: 'DEMO',
    transport: twin.createTransport(),
  });

  // 1) 1h klines: forming bar at 12:00 UTC must NOT leak future high=999, low=1, close=888, volume=50000
  const k1h = await client.getKlines('BTCUSDT', '60', 5);
  const forming1h = k1h.find((b) => b.open_time === day0 + 60 * HOUR_MS);
  const closed1h = k1h.find((b) => b.open_time === day0 + 59 * HOUR_MS);
  assert.ok(forming1h, 'Forming 1h bar should be present');
  assert.ok(forming1h.high < 130 && forming1h.low > 110, `Forming 1h bar leaked future high/low: ${JSON.stringify(forming1h)}`);
  assert.equal(forming1h.close, 120.5);
  assert.equal(forming1h.volume, 0);
  assert.ok(closed1h, 'Closed 1h bar should be present');
  assert.equal(closed1h.high, 122);
  assert.equal(closed1h.turnover, 10_500);

  // 2) Mark-price 1h klines: forming bar must also mask future wick/close
  const mark1h = await client.getMarkPriceKlines('BTCUSDT', '60', 5);
  const formingMark = mark1h.find((b) => b.open_time === day0 + 60 * HOUR_MS);
  assert.ok(formingMark, 'Forming 1h mark bar should be present');
  assert.ok(formingMark.high < 130 && formingMark.low > 110, `Forming mark bar leaked future high/low: ${JSON.stringify(formingMark)}`);
  assert.equal(formingMark.close, 120.4);

  // 3) Daily ('D') klines: must aggregate UTC daily buckets (86_400_000ms spacing), NOT return raw 1h bars!
  const k1d = await client.getKlines('BTCUSDT', 'D', 10);
  assert.equal(k1d.length, 3, 'Expected 3 UTC daily buckets (Day 0, Day 1, partial causal Day 2)');
  assert.equal(k1d[1].open_time - k1d[0].open_time, DAY_MS);
  assert.equal(k1d[0].volume, 24 * 100);
  assert.equal(k1d[0].turnover, 24 * 10_500);
  // Causal partial Day 2 includes ONLY closed hours 00:00..11:00 (12 bars) — NEVER the forming 12:00 bar (high=999)!
  assert.equal(k1d[2].volume, 12 * 100);
  assert.ok(k1d[2].high < 130, `Daily forming bar leaked future 12:00 bar high=${k1d[2].high}`);

  // 4) Delisted contract must reject order placement in DigitalTwin
  twin.delistedSymbols.add('BTCUSDT');
  await assert.rejects(
    () =>
      client.placePostOnlyLimitOrder({
        symbol: 'BTCUSDT',
        side: 'Buy',
        qty: '0.01',
        price: '120',
        orderLinkId: 'v7-d_delisted_test',
      }),
    /delisted|10001/i
  );
});

// ============================================================================
// [Wave D-5] FormalInvariantOracle: INV_02 Foreign Position Parity & INV_06 Filled IOC_LIMIT Detection
// ============================================================================
test('Wave D: FormalInvariantOracle does not false-flag INV_02 on real foreign positions and catches stale FILLED IOC orders in INV_06', async () => {
  const store = new SqliteStoreV7(':memory:');
  const nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
  const cfg = loadRuntimeConfigFromEnv({
    EXECUTION_MODE: 'AUTO_LIVE',
    ALLOW_DEV_LIVE_TRADING: 'true',
    BYBIT_ENV: 'DEMO',
  });
  const twin = new BybitV5DigitalTwin({ nowMs, initialEquityUsd: 1000 });
  const client = new BybitV5Client({
    apiKey: twin.apiKey,
    apiSecret: twin.apiSecret,
    environment: 'DEMO',
    transport: twin.createTransport(),
  });

  // Inject a genuine foreign position on exchange (not in SQLite orders or positions) with NO foreign orders
  twin.quotes.set('DOGEUSDT', {
    symbol: 'DOGEUSDT',
    bid1Price: 0.2,
    ask1Price: 0.2002,
    lastPrice: 0.2001,
    markPrice: 0.2001,
  });
  twin.positions.set('DOGEUSDT', {
    symbol: 'DOGEUSDT',
    side: 'Buy',
    size: 100,
    avgPrice: 0.2,
    markPrice: 0.2001,
    leverage: 5,
    tradeMode: 1,
    stopLoss: 0.18,
    slTriggerBy: 'MarkPrice',
    trailingStop: 0,
    activePrice: null,
    trailingActivated: false,
    extremeLastPrice: 0.2001,
    openFeeRemainingUsd: 0.01,
    accumulatedFundingUsd: 0,
    cumRealisedPnl: 0,
    positionIdx: 0,
    openedAtMs: nowMs - HOUR_MS,
  });

  const engine = new ExecutionEngineV7({ store, client, getConfig: () => cfg });
  const watchdog = new ReconcilerWatchdog({ store, client, engine, getConfig: () => cfg });
  await watchdog.reconcileOnce({ nowMs });
  const snap = watchdog.getCachedLiveSnapshot(60_000, nowMs);
  assert.equal(snap?.foreignBotDetected, true, 'Watchdog must detect genuine foreign position');

  const oracle = new FormalInvariantOracle();
  const v1 = oracle.assertPostReconcileInvariants({
    twin,
    store,
    watchdog,
    config: cfg,
    initialEquityUsd: 1000,
  });
  assert.equal(
    v1.some((v) => v.code === 'INV_02_SELF_LOCKING_FOREIGN_BOT'),
    false,
    'Genuine untracked foreign position must NOT trigger false-positive INV_02_SELF_LOCKING_FOREIGN_BOT'
  );

  // INV_06: insert an immediate FILLED IOC_LIMIT order created 40m after signal close (> 25m freshness cap)
  const staleSignalTs = nowMs - 40 * 60_000;
  store.insertOrder({
    id: 'ord-stale-ioc',
    orderLinkId: 'v7-d_stale_ioc',
    bybitOrderId: 'by-stale-ioc',
    signalId: `BTCUSDT_${staleSignalTs}_H-BULL`,
    sleeve: 'E1_PURE',
    symbol: 'BTCUSDT',
    side: 'LONG',
    qty: 0.01,
    limitPrice: 90_000,
    slPrice: 88_000,
    trailingStopDist: 2800,
    activationPrice: 90_800,
    riskUsd: 20,
    slDistPct: 2.22,
    mode: 'AUTO_LIVE',
    bybitEnv: 'DEMO',
    status: 'FILLED',
    entryOrderType: 'IOC_LIMIT',
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    filledAtMs: nowMs,
    fillPrice: 90_000,
    cancelReason: null,
  });

  const v2 = oracle.assertPostReconcileInvariants({
    twin,
    store,
    watchdog,
    config: cfg,
    initialEquityUsd: 1000,
  });
  assert.ok(
    v2.some((v) => v.code === 'INV_06_STALE_ZOMBIE_ORDER_PLACED'),
    'Stale immediately FILLED IOC_LIMIT order must be caught by INV_06'
  );
  store.close();
});

// ============================================================================
// [Wave D-6] React Component & UI Contract Regression Suite (LiveCockpitTab, SafetySettingsTab, App, CandlestickChart)
// ============================================================================
test('Wave D UI: LiveCockpitTab renders BAR_1H_MARK liveTrailingStopPrice, SafetySettingsTab protects blank inputs, and App/CandlestickChart guards hold', async () => {
  const cfg = loadRuntimeConfigFromEnv({
    EXECUTION_MODE: 'AUTO_LIVE',
    ALLOW_DEV_LIVE_TRADING: 'true',
    BYBIT_ENV: 'DEMO',
  });
  const nowMs = Date.UTC(2026, 11, 27, 14, 0, 0);
  const sampleState: ApiStateResponse = {
    ok: true,
    timestampMs: nowMs,
    config: cfg,
    safety: {
      safeModeHalted: false,
      haltReason: null,
      rolling24hR: 0.0,
      rolling24hLossCapR: -4.0,
      peakEquityUsd: 705.0,
      currentEquityUsd: 700.0,
      drawdownPct: 0.71,
      maxEquityDdPct: 25.0,
      foreignBotDetected: false,
      foreignBotDetails: null,
      isolatedMarginVerified: true,
      circuitBreakerResetAtMs: null,
    },
    diagnostics: {
      walletMarginSchemaVerified: true,
      oneWayModeVerified: true,
      accountingMatchedCount: 10,
      accountingFallbackCount: 0,
      pendingExitAccountingCount: 0,
      filledOrdersCount: 10,
      expiredOrdersCount: 2,
      fillRatePct: 83.3,
      invariantViolationsCount: 0,
      lastInvariantWarning: null,
      riskVsKillSwitchWarning: null,
      sleeveStats: {
        E1_PURE: {
          sleeve: 'E1_PURE',
          openCount: 1,
          pendingCount: 0,
          closedCount: 8,
          winCount: 5,
          winRatePct: 62.5,
          totalTrueR: 3.2,
          realisedPnlUsd: 11.2,
          filledOrdersCount: 8,
          expiredOrdersCount: 2,
          fillRatePct: 80.0,
        },
        S4B_XSEC: {
          sleeve: 'S4B_XSEC',
          openCount: 0,
          pendingCount: 0,
          closedCount: 2,
          winCount: 1,
          winRatePct: 50.0,
          totalTrueR: 0.5,
          realisedPnlUsd: 1.75,
          filledOrdersCount: 2,
          expiredOrdersCount: 0,
          fillRatePct: 100.0,
        },
      },
    },
    macroStandDown: {
      active: false,
      reason: 'OK',
      currentEvent: null,
      nextEvent: null,
      windowStartMs: null,
      windowEndMs: null,
    },
    breadth: null,
    openPositions: [
      {
        id: 'pos-xrp-1',
        orderLinkId: 'v7-d_xrp_1',
        signalId: 'XRPUSDT_1798160400000_H-BULL',
        sleeve: 'E1_PURE',
        symbol: 'XRPUSDT',
        side: 'LONG',
        qty: 119.5,
        entryPrice: 0.8107,
        slPrice: 0.7815,
        trailingStopDist: 0.041,
        activationPrice: 0.8224,
        riskUsd: 3.49,
        slDistPct: 3.6,
        leverage: 5,
        marginMode: 'ISOLATED_MARGIN',
        mode: 'AUTO_LIVE',
        bybitEnv: 'DEMO',
        status: 'OPEN',
        openedAtMs: nowMs - 4 * HOUR_MS,
        closedAtMs: null,
        exitPrice: null,
        realisedPnlUsd: null,
        feesUsd: 0.02,
        fundingUsd: -0.04,
        trueR: null,
        closeReason: null,
        hardwareStopVerified: true,
        lastActiveStopPrice: 0.7914,
        liveTrailingStopPrice: 0.7914,
        liveTrailingStopStatus: 'ACTIVE',
        liveMarkPrice: 0.809,
        liveUnrealisedPnlUsd: -0.5,
      },
    ],
    pendingOrders: [],
    lastScanAtMs: nowMs - 60_000,
  };

  // 1) Real React render of LiveCockpitTab verifies active BAR_1H_MARK trailing stop badge & price
  const cockpitHtml = renderToStaticMarkup(
    React.createElement(LiveCockpitTab, {
      state: sampleState,
      authenticated: true,
      onToggleKillSwitch: async () => {},
      onOpenPinModal: () => {},
      busyAction: null,
    })
  );
  assert.ok(cockpitHtml.includes('XRPUSDT'), 'LiveCockpitTab must render open XRPUSDT position');
  assert.ok(cockpitHtml.includes('Trail Exit (Live)'), 'LiveCockpitTab must render active BAR_1H_MARK Trail Exit label');
  assert.ok(cockpitHtml.includes('0.7914'), 'LiveCockpitTab must render ratcheted liveTrailingStopPrice 0.7914');
  assert.ok(cockpitHtml.includes('Hardware-Trail aktiv'), 'LiveCockpitTab must render verified hardware stop status');

  // 2) Real React render of SafetySettingsTab + blank-input guard verification
  const safetyHtml = renderToStaticMarkup(
    React.createElement(SafetySettingsTab, {
      state: sampleState,
      authenticated: true,
      authConfigured: true,
      totpEnabled: true,
      onSaveConfig: async () => null,
      onOpenPinModal: () => {},
      busyAction: null,
    })
  );
  assert.ok(safetyHtml.includes('POST_ONLY'), 'SafetySettingsTab must render POST_ONLY option');
  assert.ok(safetyHtml.includes('BAR_1H_MARK'), 'SafetySettingsTab must render BAR_1H_MARK option');
  assert.ok(Number.isNaN(parseSafetyNumericInput('')), 'Blank numeric input must return NaN (never silently 0)');
  assert.ok(Number.isNaN(parseSafetyNumericInput('   ')), 'Whitespace numeric input must return NaN');
  assert.equal(parseSafetyNumericInput('0'), 0, 'Explicit "0" must still parse to 0');

  // 3) parseResponseJsonSafe handles 502 HTML gateway errors gracefully without throwing
  const html502 = new Response('<html><body>502 Bad Gateway</body></html>', {
    status: 502,
    headers: { 'Content-Type': 'text/html' },
  });
  assert.equal(await parseResponseJsonSafe(html502), null);
  const validJson = new Response(JSON.stringify({ ok: true, value: 7 }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  assert.deepEqual(await parseResponseJsonSafe<{ ok: boolean; value: number }>(validJson), {
    ok: true,
    value: 7,
  });

  // 4) Source contracts for App.tsx concurrency/401 & CandlestickChart.tsx syncKey autoScale reset
  const appSource = fs.readFileSync(path.join(ROOT_DIR, 'src/App.tsx'), 'utf8');
  assert.ok(appSource.includes('refreshSeqRef'), 'App.tsx must guard refreshAll with monotonic refreshSeqRef');
  assert.ok(appSource.includes('res.status === 401'), 'App.tsx must handle HTTP 401 session expiry on mutations');
  assert.ok(
    appSource.includes('await refreshAll({ force: true })'),
    'App.tsx must force refreshAll after mutations'
  );

  const chartSource = fs.readFileSync(path.join(ROOT_DIR, 'src/components/CandlestickChart.tsx'), 'utf8');
  assert.match(
    chartSource,
    /applyOptions\(\{\s*autoScale:\s*true\s*\}\);[\s\S]{0,200}\[candlesVersion,\s*serializedFocusWindow,\s*defaultVisibleBars,\s*syncKey\]/,
    'CandlestickChart.tsx must include syncKey in the rightPriceScale.autoScale = true reset effect'
  );
});
