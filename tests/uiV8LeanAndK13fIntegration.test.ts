import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createApexV7Server } from '../server.ts';
import { LiveCockpitTab } from '../src/components/LiveCockpitTab.tsx';
import { SafetySettingsTab } from '../src/components/SafetySettingsTab.tsx';
import { ScannerForensicsTab } from '../src/components/ScannerForensicsTab.tsx';
import { loadRuntimeConfigFromEnv } from '../src/server/config/runtimeConfig.ts';
import { readK13fSidecarStatus } from '../src/server/sidecars/k13fReadOnlyReader.ts';
import { K13fSqliteStore } from '../src/sidecars/k13f/sqliteStore.ts';
import { TAX_CSV_HEADERS } from '../src/sidecars/k13f/taxLedger.ts';
import type {
  ApiStateResponse,
  BreadthSnapshot,
  K13fSidecarStatusResponse,
} from '../src/shared/types.ts';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const TEST_PIN = 'owner-test-pin-1234';
const TEST_SECRET = 'vault-test-secret-key-32-bytes-ok!';

function createSeededK13fDb(tmpDir: string, count = 10): string {
  const dbPath = path.join(tmpDir, 'k13f_sidecar.sqlite');
  const store = new K13fSqliteStore(dbPath);
  try {
    // Seed `count` weekly Wednesday rebalances (latest = 2026-12-30)
    const latestMs = Date.parse('2026-12-30T00:02:00.000Z');
    for (let i = count - 1; i >= 0; i--) {
      const tsMs = latestMs - i * 7 * 86_400_000;
      const dateStr = new Date(tsMs).toISOString().slice(0, 10);
      const isLatest = i === 0;
      store.tryClaimRebalanceLock({
        rebalanceDate: dateStr,
        mode: 'SHADOW',
        executedAtUtc: new Date(tsMs).toISOString(),
        btcSymbol: 'BTCUSDT',
        goldSymbol: 'XAUTUSDT',
        btcMom: isLatest ? 0.142 : 0.05,
        goldMom: isLatest ? 0.068 : 0.09,
        btcRv12w: 0.4,
        goldRv12w: 0.16,
        rv12w: isLatest ? 0.4 : 0.16,
        targetAsset: isLatest ? 'BTC' : 'GOLD',
        targetWeight: isLatest ? 0.15 : 0.3,
        utaEquity: 1000,
        hwmEquity: 1020,
        drawdownPct: 1.96,
        freeUsdt: 850,
        reservedUsdt: 400,
        status: isLatest ? 'EXECUTED' : 'NO_OP',
        blockReason: null,
        reconcileStatus: 'OK_SHADOW',
        reconcileMaxDriftUsd: isLatest ? 0.42 : 0.0,
        summaryJson: isLatest
          ? JSON.stringify({
              signal: {
                ok: true,
                sleeveScale: 0.5,
                btc: { ret28d: 0.08, ret56d: 0.14, ret84d: 0.206, latestClosePrice: 100_000 },
                gold: { ret28d: 0.03, ret56d: 0.07, ret84d: 0.104, latestClosePrice: 2_800 },
              },
              reconcile: {
                status: 'OK_SHADOW',
                maxDriftUsd: 0.42,
                items: [
                  { asset: 'BTC', exchangeQty: 0, ledgerQty: 0.0015, markPrice: 100_000 },
                  { asset: 'GOLD', exchangeQty: 0, ledgerQty: 0, markPrice: 2_800 },
                ],
              },
            })
          : null,
      });
    }

    store.setHwmEquityUsd('SHADOW', 1020, '2026-12-30T00:02:00.000Z');
    store.setLocalLedger('SHADOW', {
      btcQty: 0.0015,
      goldQty: 0,
      shadowUsdtBalance: 850,
      updatedAtUtc: '2026-12-30T00:02:00.000Z',
    });

    // Record 1 BTC buy (ACQUISITION) + 1 BTC sell (DISPOSAL, taxable § 23 EStG)
    store.recordExecutedOrderAndTax({
      rebalanceDate: '2026-12-23',
      mode: 'SHADOW',
      baseCoin: 'BTC',
      order: {
        orderId: 'ord-buy-1',
        orderLinkId: 'k13f-buy-1',
        symbol: 'BTCUSDT',
        asset: 'BTC',
        side: 'Buy',
        reason: 'ASSET_SWITCH',
        marketUnit: 'quoteCoin',
        isLeverage: 0,
        requestedQty: '200',
        filledBaseQty: 0.002,
        avgPrice: 100_000,
        notionalUsd: 200,
        fee: 0.0000024,
        feeCurrency: 'BTC',
        feeUsd: 0.24,
        filledAtUtc: '2026-12-23T00:02:05.000Z',
        simulated: true,
      },
    });
    store.recordExecutedOrderAndTax({
      rebalanceDate: '2026-12-30',
      mode: 'SHADOW',
      baseCoin: 'BTC',
      order: {
        orderId: 'ord-sell-1',
        orderLinkId: 'k13f-sell-1',
        symbol: 'BTCUSDT',
        asset: 'BTC',
        side: 'Sell',
        reason: 'VOL_CAP_TRIM',
        marketUnit: 'baseCoin',
        isLeverage: 0,
        requestedQty: '0.0005',
        filledBaseQty: 0.0005,
        avgPrice: 102_000,
        notionalUsd: 51,
        fee: 0.06,
        feeCurrency: 'USDT',
        feeUsd: 0.06,
        filledAtUtc: '2026-12-30T00:02:05.000Z',
        simulated: true,
      },
    });
  } finally {
    store.close();
  }
  return dbPath;
}

async function loginCookie(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: TEST_PIN }),
  });
  assert.equal(res.status, 200);
  const raw = res.headers.get('set-cookie') ?? '';
  const match = /^([^;]+)/.exec(raw);
  assert.ok(match, 'Expected Set-Cookie header from login');
  return match[1];
}

test('K13-F API: missing sidecar DB fails gracefully (200 OK, available=false) and empty tax-csv returns header-only', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-k13f-missing-'));
  const srv = await createApexV7Server({
    dbPath: ':memory:',
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    env: {
      EXECUTION_MODE: 'SHADOW',
      BYBIT_ENV: 'DEMO',
      OWNER_PIN: TEST_PIN,
      APEX_VAULT_SECRET: TEST_SECRET,
      K13F_SQLITE_DB_PATH: path.join(tmpDir, 'does_not_exist.sqlite'),
      K13F_STATUS_JSON_PATH: path.join(tmpDir, 'does_not_exist.json'),
    },
  });

  const httpSrv = await srv.start(0);
  try {
    const baseUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}`;

    // 1) /api/sidecars/k13f/status -> 200 OK, available: false
    const stRes = await fetch(`${baseUrl}/api/sidecars/k13f/status`);
    assert.equal(stRes.status, 200);
    const stBody = (await stRes.json()) as K13fSidecarStatusResponse;
    assert.equal(stBody.available, false);
    assert.equal(stBody.reason, 'SIDECAR_NOT_INITIALIZED');

    // 2) /api/sidecars/k13f/tax-csv requires Owner auth (401 without session)
    const unauthCsv = await fetch(`${baseUrl}/api/sidecars/k13f/tax-csv`);
    assert.equal(unauthCsv.status, 401);

    // 3) Authenticated empty fallback returns clean header-only CSV (200 OK)
    const cookie = await loginCookie(baseUrl);
    const csvRes = await fetch(`${baseUrl}/api/sidecars/k13f/tax-csv`, {
      headers: { Cookie: cookie },
    });
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get('content-type') ?? '', /text\/csv/);
    const csvText = await csvRes.text();
    assert.equal(csvText.trim(), TAX_CSV_HEADERS.join(','));

    // 4) /api/state & /api/health expose appVersion='v8.0-LEAN'
    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const stateBody = (await stateRes.json()) as ApiStateResponse;
    assert.equal(stateBody.appVersion, 'v8.0-LEAN');
    assert.equal(stateBody.safety.equitySource, 'USDT_COIN_EQUITY');

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = (await healthRes.json()) as { appVersion?: string; version?: string };
    assert.equal(healthBody.appVersion, 'v8.0-LEAN');
    assert.equal(healthBody.version, '7.2.0');
  } finally {
    await srv.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('K13-F API: populated SHADOW test DB returns full status, 8 recent rebalances, stale detection, § 23 counters & CSV rows', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-k13f-seeded-'));
  const dbPath = createSeededK13fDb(tmpDir, 10);

  // Unit-check stale calculation deterministically
  const fresh = readK13fSidecarStatus({
    sqliteDbPath: dbPath,
    statusJsonPath: path.join(tmpDir, 'missing.json'),
    nowMs: Date.parse('2027-01-01T12:00:00.000Z'), // ~2.5 days after 2026-12-30
  });
  assert.equal(fresh.available, true);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.mode, 'SHADOW');
  assert.deepEqual(fresh.symbols, ['BTCUSDT', 'XAUTUSDT']);
  assert.equal(fresh.currentState?.targetAsset, 'BTC');
  assert.equal(fresh.currentState?.targetWeightPct, 15);
  assert.equal(fresh.currentState?.targetNotionalUsd, 150);
  assert.equal(fresh.currentState?.actualWeightPct, 15);
  assert.equal(fresh.currentState?.reconcilerDriftUsd, 0.42);
  assert.equal(fresh.signal?.btcMomPct, 14.2);
  assert.equal(fresh.signal?.goldMomPct, 6.8);
  assert.equal(fresh.signal?.btcRet28dPct, 8);
  assert.equal(fresh.signal?.btcRet56dPct, 14);
  assert.equal(fresh.signal?.btcRet84dPct, 20.6);
  assert.equal(fresh.signal?.volCapScale, 0.5);
  assert.equal(fresh.guards?.freeUsdtPct, 85);
  assert.equal(fresh.guards?.minFreeUsdtPct, 35);
  assert.equal(fresh.guards?.killSwitchActive, false);
  assert.equal(fresh.recentRebalances?.length, 8);

  const stale = readK13fSidecarStatus({
    sqliteDbPath: dbPath,
    statusJsonPath: path.join(tmpDir, 'missing.json'),
    nowMs: Date.parse('2027-01-09T00:00:00.000Z'), // > 8 days after 2026-12-30
  });
  assert.equal(stale.available, true);
  assert.equal(stale.stale, true);

  const srv = await createApexV7Server({
    dbPath: ':memory:',
    enableFrontend: false,
    startWatchdog: false,
    runInitialScan: false,
    env: {
      EXECUTION_MODE: 'SHADOW',
      BYBIT_ENV: 'DEMO',
      OWNER_PIN: TEST_PIN,
      APEX_VAULT_SECRET: TEST_SECRET,
      K13F_SQLITE_DB_PATH: dbPath,
      K13F_STATUS_JSON_PATH: path.join(tmpDir, 'missing.json'),
      K13F_MIN_FREE_USDT_PCT: '35',
    },
  });

  // Seed e1_pit_rank_snapshot_v1:DEMO to confirm read-only e1PitTop15Symbols exposure
  srv.store.setKv(
    'e1_pit_rank_snapshot_v1:DEMO',
    {
      asOfDayOpenMs: Date.UTC(2026, 11, 31),
      computedAtMs: Date.UTC(2027, 0, 1),
      validCount: 40,
      ranks: { ETHUSDT: 2, BTCUSDT: 1, SOLUSDT: 3, DOGEUSDT: 16 },
    },
    Date.now()
  );

  const httpSrv = await srv.start(0);
  try {
    const baseUrl = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}`;
    const stateRes = await fetch(`${baseUrl}/api/state`);
    const stateBody = (await stateRes.json()) as ApiStateResponse;
    assert.deepEqual(stateBody.e1PitTop15Symbols, ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);

    const stRes = await fetch(`${baseUrl}/api/sidecars/k13f/status`);
    assert.equal(stRes.status, 200);
    const stBody = (await stRes.json()) as K13fSidecarStatusResponse;
    assert.equal(stBody.available, true);
    assert.equal(stBody.mode, 'SHADOW');
    assert.equal(stBody.recentRebalances?.length, 8);
    assert.equal(stBody.taxSummary?.taxLedgerRowsTotal, 2);

    const cookie = await loginCookie(baseUrl);
    // Cross-site CSV download must be blocked
    const xsiteRes = await fetch(`${baseUrl}/api/sidecars/k13f/tax-csv`, {
      headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(xsiteRes.status, 403);

    // Invalid year filter -> 400
    const badYearRes = await fetch(`${baseUrl}/api/sidecars/k13f/tax-csv?year=20x6`, {
      headers: { Cookie: cookie },
    });
    assert.equal(badYearRes.status, 400);

    // Valid year=2026 CSV download returns header + 2 rows (ACQUISITION + DISPOSAL)
    const csvRes = await fetch(`${baseUrl}/api/sidecars/k13f/tax-csv?mode=SHADOW&year=2026`, {
      headers: { Cookie: cookie },
    });
    assert.equal(csvRes.status, 200);
    assert.match(
      csvRes.headers.get('content-disposition') ?? '',
      /apex-k13f-tax-ledger-shadow-2026\.csv/
    );
    const lines = (await csvRes.text()).trim().split('\n');
    assert.equal(lines.length, 3);
    assert.equal(lines[0], TAX_CSV_HEADERS.join(','));
    assert.ok(lines[1].includes('ACQUISITION'));
    assert.ok(lines[2].includes('DISPOSAL'));
    assert.ok(lines[2].includes(',YES,'));
  } finally {
    await srv.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Rebrand regression: zero outdated visible v7.2 labels in UI source files and index.html', () => {
  const filesToCheck = [
    path.join(ROOT_DIR, 'index.html'),
    path.join(ROOT_DIR, 'src/App.tsx'),
    path.join(ROOT_DIR, 'src/styles/themes.css'),
    ...fs
      .readdirSync(path.join(ROOT_DIR, 'src/components'))
      .filter((f) => f.endsWith('.tsx') || f.endsWith('.ts'))
      .map((f) => path.join(ROOT_DIR, 'src/components', f)),
  ];

  const clientDir = path.join(ROOT_DIR, 'src/client');
  if (fs.existsSync(clientDir)) {
    for (const f of fs.readdirSync(clientDir)) {
      if (f.endsWith('.tsx') || f.endsWith('.ts')) {
        filesToCheck.push(path.join(clientDir, f));
      }
    }
  }

  for (const file of filesToCheck) {
    const content = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT_DIR, file);
    assert.equal(
      /v7\.2/i.test(content),
      false,
      `Outdated v7.2 label found in ${rel}`
    );
  }
  assert.ok(
    fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8').includes('Apex v8.0-LEAN'),
    'index.html title must be Apex v8.0-LEAN'
  );
  assert.ok(
    fs.readFileSync(path.join(ROOT_DIR, 'src/App.tsx'), 'utf8').includes('v8.0-LEAN'),
    'App.tsx must display v8.0-LEAN'
  );
});

test('UI SSR parity: LiveCockpitTab, ScannerForensicsTab, and SafetySettingsTab satisfy v8.0-LEAN cleanup & K13-F contracts', () => {
  const cfg = loadRuntimeConfigFromEnv({
    EXECUTION_MODE: 'AUTO_LIVE',
    ALLOW_DEV_LIVE_TRADING: 'true',
    BYBIT_ENV: 'DEMO',
    USE_UTA_TOTAL_EQUITY: 'true',
  });
  const nowMs = Date.UTC(2027, 0, 1, 12, 0, 0);
  const breadth: BreadthSnapshot = {
    timestampMs: nowMs,
    mode: 'ALL40_40PCT',
    all40BullCount: 22,
    all40TotalCount: 40,
    all40BullShare: 0.55,
    maj10BullCount: 6,
    maj10TotalCount: 10,
    maj10BullShare: 0.6,
    longAlignedAll40: 0.55,
    shortAlignedAll40: 0.45,
    longAlignedMaj10: 0.6,
    shortAlignedMaj10: 0.4,
    passesLongAll40: true,
    passesShortAll40: true,
    passesLongMaj10: true,
    passesShortMaj10: false,
    symbols: [
      { symbol: 'BTCUSDT', isMaj10: true, close: 100000, ema480: 95000, aboveEma480: true, barOpenTimeMs: nowMs },
      { symbol: 'DOGEUSDT', isMaj10: true, close: 0.3, ema480: 0.35, aboveEma480: false, barOpenTimeMs: nowMs },
    ],
  };

  const sampleState: ApiStateResponse = {
    ok: true,
    appVersion: 'v8.0-LEAN',
    timestampMs: nowMs,
    config: cfg,
    safety: {
      safeModeHalted: false,
      haltReason: null,
      rolling24hR: 0,
      rolling24hLossCapR: -4,
      peakEquityUsd: 1000,
      currentEquityUsd: 1000,
      drawdownPct: 0,
      maxEquityDdPct: 25,
      foreignBotDetected: false,
      foreignBotDetails: null,
      isolatedMarginVerified: true,
      equitySource: 'UTA_TOTAL_EQUITY',
    },
    diagnostics: {
      walletMarginSchemaVerified: true,
      oneWayModeVerified: true,
      accountingMatchedCount: 4,
      accountingFallbackCount: 0,
      pendingExitAccountingCount: 0,
      filledOrdersCount: 4,
      expiredOrdersCount: 1,
      fillRatePct: 80,
      invariantViolationsCount: 0,
      lastInvariantWarning: null,
      riskVsKillSwitchWarning: null,
      equitySource: 'UTA_TOTAL_EQUITY',
    },
    breadth,
    e1PitTop15Symbols: ['BTCUSDT'],
    macroStandDown: {
      active: false,
      reason: 'OK',
      currentEvent: null,
      nextEvent: null,
      windowStartMs: null,
      windowEndMs: null,
    },
    openPositions: [],
    pendingOrders: [],
    lastScanAtMs: nowMs - 60_000,
  };

  const sampleK13f: K13fSidecarStatusResponse = {
    ok: true,
    available: true,
    stale: false,
    mode: 'SHADOW',
    symbols: ['BTCUSDT', 'XAUTUSDT'],
    currentState: {
      targetAsset: 'BTC',
      targetWeightPct: 15,
      targetNotionalUsd: 150,
      actualWeightPct: 15,
      reconcilerDriftUsd: 0.42,
    },
    signal: {
      btcMomPct: 14.2,
      goldMomPct: 6.8,
      btcRet28dPct: 8,
      btcRet56dPct: 14,
      btcRet84dPct: 20.6,
      goldRet28dPct: 3,
      goldRet56dPct: 7,
      goldRet84dPct: 10.4,
      rv12wAnnPct: 40,
      btcRv12wAnnPct: 40,
      goldRv12wAnnPct: 16,
      volCapScale: 0.5,
    },
    guards: {
      utaEquityUsd: 1000,
      freeUsdtUsd: 850,
      freeUsdtPct: 85,
      minFreeUsdtPct: 35,
      ddPct: 1.96,
      killSwitchActive: false,
    },
    schedule: {
      lastRebalanceDate: '2026-12-30',
      lastStatus: 'EXECUTED',
      blockReason: null,
      nextRebalanceUtc: '2027-01-06T00:02:00.000Z',
    },
    taxSummary: {
      spotSellEventsYtd: 1,
      totalOrdersYtd: 2,
      taxableDisposalsYtd: 1,
      taxLedgerRowsTotal: 2,
    },
    recentRebalances: [
      {
        rebalanceDate: '2026-12-30',
        mode: 'SHADOW',
        executedAtUtc: '2026-12-30T00:02:00.000Z',
        targetAsset: 'BTC',
        targetWeightPct: 15,
        btcMomPct: 14.2,
        goldMomPct: 6.8,
        rv12wAnnPct: 40,
        utaEquityUsd: 1000,
        freeUsdtUsd: 850,
        drawdownPct: 1.96,
        status: 'EXECUTED',
        blockReason: null,
        reconcileStatus: 'OK_SHADOW',
        reconcileMaxDriftUsd: 0.42,
      },
    ],
  };

  // 1) LiveCockpitTab loading state
  const loadingHtml = renderToStaticMarkup(
    React.createElement(LiveCockpitTab, {
      state: null,
      authenticated: false,
      onToggleKillSwitch: async () => {},
      onOpenPinModal: () => {},
      busyAction: null,
    })
  );
  assert.ok(loadingHtml.includes('v8.0-LEAN'));

  // 2) LiveCockpitTab active state with SHADOW K13-F card
  const cockpitHtml = renderToStaticMarkup(
    React.createElement(LiveCockpitTab, {
      state: sampleState,
      k13fStatus: sampleK13f,
      authenticated: true,
      onToggleKillSwitch: async () => {},
      onOpenPinModal: () => {},
      busyAction: null,
    })
  );
  assert.ok(cockpitHtml.includes('UTA Total'));
  assert.ok(cockpitHtml.includes('ALL40 Breite (EMA 480)'));
  assert.equal(cockpitHtml.includes('MAJ10 Breite'), false);
  assert.equal(cockpitHtml.includes('Slot #1 Frei'), false);
  assert.ok(cockpitHtml.includes('5/5 frei'));
  assert.ok(cockpitHtml.includes('SHADOW (VIRTUELL)'));
  assert.ok(cockpitHtml.includes('K13-F · Spot Sidecar'));
  assert.ok(cockpitHtml.includes('$1,000.00')); // UTA equity untouched by SHADOW holdings
  assert.ok(cockpitHtml.includes('3-Sleeve-Systemübersicht'));
  assert.equal(cockpitHtml.includes('InvVol:'), false);
  assert.equal(cockpitHtml.includes('CPPI:'), false);

  // 3) LiveCockpitTab empty-state when K13-F unavailable
  const cockpitNoK13f = renderToStaticMarkup(
    React.createElement(LiveCockpitTab, {
      state: sampleState,
      k13fStatus: { ok: true, available: false, reason: 'SIDECAR_NOT_INITIALIZED' },
      authenticated: true,
      onToggleKillSwitch: async () => {},
      onOpenPinModal: () => {},
      busyAction: null,
    })
  );
  assert.ok(cockpitNoK13f.includes('SIDECAR_NOT_INITIALIZED'));

  // 4) ScannerForensicsTab segmented tabs + T15 badge (no M10)
  const scannerHtml = renderToStaticMarkup(
    React.createElement(ScannerForensicsTab, {
      breadth,
      e1PitTop15Symbols: ['BTCUSDT'],
      signals: [],
      rejectedSignals: [],
      positions: null,
      attribution: null,
      lastScanAtMs: nowMs,
      authenticated: true,
      onTriggerScan: async () => {},
      onOpenPinModal: () => {},
      busyAction: null,
      scanResult: null,
    })
  );
  assert.ok(scannerHtml.includes('Trades &amp; Orders'));
  assert.ok(scannerHtml.includes('Drift &amp; Audit'));
  assert.ok(scannerHtml.includes('T15'));
  assert.equal(scannerHtml.includes('>M10<'), false);

  // 5) SafetySettingsTab cleaned up + collapsed v8.0-LEAN read-only accordion + checklist + dual CSV
  const safetyHtml = renderToStaticMarkup(
    React.createElement(SafetySettingsTab, {
      state: sampleState,
      k13fStatus: sampleK13f,
      authenticated: true,
      authConfigured: true,
      totpEnabled: true,
      onSaveConfig: async () => null,
      onOpenPinModal: () => {},
      busyAction: null,
    })
  );
  assert.equal(safetyHtml.includes('CPPI Drawdown-Bremse'), false);
  assert.equal(safetyHtml.includes('Inverse-Vol Scaling'), false);
  assert.equal(safetyHtml.includes('S4B Long-Richtung'), false);
  assert.equal(safetyHtml.includes('MAJ10 ≥50%'), false);
  assert.equal(safetyHtml.includes('Nur E1'), false);
  assert.ok(safetyHtml.includes('Eingefrorene v8.0-LEAN Strategie-Physik'));
  assert.ok(safetyHtml.includes('ALL40 ≥40%'));
  assert.ok(safetyHtml.includes('POST_ONLY'));
  assert.ok(safetyHtml.includes('BAR_1H_MARK'));
  assert.ok(safetyHtml.includes('E1 PIT Top-15'));
  assert.ok(safetyHtml.includes('UTA_TOTAL_EQUITY'));
  assert.ok(safetyHtml.includes('K13-F Sidecar: SHADOW'));
  assert.ok(safetyHtml.includes('Trades CSV (Perps)'));
  assert.ok(safetyHtml.includes('K13-F § 23 CSV (Spot)'));

  // Verify USDT_COIN_EQUITY checklist hint for parallel operation
  const safetyUsdtHtml = renderToStaticMarkup(
    React.createElement(SafetySettingsTab, {
      state: {
        ...sampleState,
        config: { ...cfg, useUtaTotalEquity: false },
        safety: { ...sampleState.safety, equitySource: 'USDT_COIN_EQUITY' },
      },
      k13fStatus: null,
      authenticated: true,
      authConfigured: true,
      totpEnabled: true,
      onSaveConfig: async () => null,
      onOpenPinModal: () => {},
      busyAction: null,
    })
  );
  assert.ok(safetyUsdtHtml.includes('USDT_COIN_EQUITY'));
  assert.ok(safetyUsdtHtml.includes('Parallelbetrieb'));
});
