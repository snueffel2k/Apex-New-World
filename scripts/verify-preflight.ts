import fs from 'node:fs';
import 'dotenv/config';
import {
  isLiveExecutionPermitted,
  loadRuntimeConfigFromEnv,
  resolveBybitEnvironment,
} from '../src/server/config/runtimeConfig.ts';
import { APEX_V7_UNIVERSE, normalizeBybitSymbol } from '../src/server/config/universe.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import { BybitV5Client } from '../src/server/execution/bybitV5Client.ts';
import { checkForeignBotCollision } from '../src/server/execution/safetyKernel.ts';
import { evaluateMacroStandDown } from '../src/server/quant/macroStandDown.ts';

interface CheckItem {
  gate: string;
  ok: boolean;
  detail: string;
  fatal: boolean;
}

async function runPreflight(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const requireKeys = args.has('--require-keys');
  const checks: CheckItem[] = [];

  console.log('====================================================================');
  console.log(' APEX v7.1 ZERO-UPSIE GATE 5 — LIVE BYBIT V5 PRE-FLIGHT PROBE');
  console.log('====================================================================');

  const bybitEnv = resolveBybitEnvironment(process.env);
  const config = loadRuntimeConfigFromEnv(process.env);
  const livePermitted = isLiveExecutionPermitted(process.env);

  const maxSleeveRiskPct = config.s4bEnabled
    ? Math.max(config.riskPct, config.s4bRiskPct)
    : config.riskPct;
  const dualSleeveRiskElevated =
    config.s4bEnabled &&
    config.maxEquityDdPct <= 25.0 &&
    ((config.cppiMode === 'OFF' && maxSleeveRiskPct >= 1.0) ||
      (config.cppiMode === 'STD' && maxSleeveRiskPct > 1.5));
  const soloRiskElevated =
    !config.s4bEnabled && config.maxEquityDdPct <= 25.0 && config.riskPct >= 1.8;
  const riskBoundsOk = !dualSleeveRiskElevated && !soloRiskElevated;

  const configSummary = `BYBIT_ENV=${bybitEnv}, mode=${config.executionMode}, entry=${config.entryOrderType}, chandelier=${config.chandelierMode}, riskPct=${config.riskPct}%, s4b=${config.s4bEnabled}, s4bRisk=${config.s4bRiskPct}%, invVol=${config.inverseVolEnabled}, cppi=${config.cppiMode}, guard2=(fund>=${config.e1AdverseFundingVetoBps}bp, s4bSL<=${config.s4bMaxSlPct}%)`;

  checks.push({
    gate: 'ENV & Risk Bounds',
    ok: riskBoundsOk,
    detail: riskBoundsOk
      ? configSummary
      : dualSleeveRiskElevated
        ? `${configSummary} | WARN: Dual-Sleeve maxRisk=${maxSleeveRiskPct}% with cppi=${config.cppiMode} elevates 25% SAFE-04 kill-switch risk (recommended: 0.75% Balanced or CPPI=STD <= 1.5%)`
        : `${configSummary} | WARN: Solo E1 riskPct=${config.riskPct}% risks tripping 25% SAFE-04 Kill-Switch (recommended: 0.75%..1.5%)`,
    fatal: false,
  });

  // 1. US Macro Stand-Down Calendar Freshness
  const macro = evaluateMacroStandDown(Date.now());
  checks.push({
    gate: 'GATE-01 Macro Calendar',
    ok: !macro.scheduleExpired && !macro.scheduleExpiringSoon,
    detail: macro.scheduleExpired
      ? `EXPIRED: ${macro.reason}`
      : macro.scheduleExpiringSoon
        ? `EXPIRING SOON: ${macro.reason}`
        : `Valid (${macro.nextEvent ? `next: ${macro.nextEvent.label}` : 'OK'})`,
    fatal: Boolean(macro.scheduleExpired),
  });

  // 2. Owner Auth Secrets Check (required if AUTO_LIVE)
  const pin = process.env.OWNER_PIN ?? '';
  const vaultSecret = process.env.APEX_VAULT_SECRET ?? '';
  const authReady =
    pin.trim().length >= 6 &&
    pin !== 'REPLACE_WITH_CUSTOM_PIN' &&
    vaultSecret.trim().length >= 16 &&
    vaultSecret !== 'REPLACE_WITH_STRONG_HMAC_SECRET';
  checks.push({
    gate: 'Owner Auth & Vault Secret',
    ok: authReady || config.executionMode === 'SHADOW',
    detail: authReady
      ? 'OWNER_PIN and APEX_VAULT_SECRET configured'
      : 'Placeholder/short OWNER_PIN or APEX_VAULT_SECRET (required before AUTO_LIVE)',
    fatal: config.executionMode === 'AUTO_LIVE' && !authReady,
  });

  if (config.executionMode === 'AUTO_LIVE' && !livePermitted) {
    checks.push({
      gate: 'Split-Brain Guard',
      ok: false,
      detail: 'EXECUTION_MODE=AUTO_LIVE set without NODE_ENV=production or ALLOW_DEV_LIVE_TRADING=true',
      fatal: true,
    });
  }

  const client = new BybitV5Client({
    apiKey: process.env.BYBIT_API_KEY,
    apiSecret: process.env.BYBIT_API_SECRET,
    environment: bybitEnv,
  });

  // 3. Public Bybit V5 Connectivity, Clock Skew & 40-Coin Universe Spec Verification
  try {
    const t0 = Date.now();
    await client.syncServerTime();
    const rttMs = Date.now() - t0;
    const skewMs = Math.abs(client.getServerTimeOffsetMs());
    checks.push({
      gate: `Bybit ${bybitEnv} Time & RTT`,
      ok: rttMs <= 3_000 && skewMs < 10_000,
      detail: `baseUrl=${client.baseUrl}, RTT=${rttMs}ms, clockOffset=${client.getServerTimeOffsetMs()}ms`,
      fatal: rttMs > 8_000,
    });

    const liveSpecs = await client.getInstrumentsInfo();
    const bySym = new Map(liveSpecs.map((s) => [normalizeBybitSymbol(s.symbol), s]));
    const missing = APEX_V7_UNIVERSE.filter((sym) => !bySym.has(sym));
    checks.push({
      gate: '40-Coin Universe Live Specs',
      ok: missing.length === 0,
      detail:
        missing.length === 0
          ? `All ${APEX_V7_UNIVERSE.length}/40 USDT perpetuals active & step-verified on ${bybitEnv}`
          : `Missing symbols on ${bybitEnv}: ${missing.join(', ')}`,
      fatal: missing.length > 0,
    });
  } catch (err) {
    checks.push({
      gate: `Bybit ${bybitEnv} Public API`,
      ok: false,
      detail: `Connectivity error: ${err instanceof Error ? err.message : String(err)}`,
      fatal: requireKeys || config.executionMode === 'AUTO_LIVE',
    });
  }

  // 4. Authenticated Account Contract Probes (UTA Isolated Margin, Free-Margin Schema, One-Way Mode, Foreign-Bot)
  if (!client.hasCredentials()) {
    checks.push({
      gate: 'Bybit V5 Authenticated Probes',
      ok: !requireKeys && config.executionMode !== 'AUTO_LIVE',
      detail:
        'Skipped authenticated probes (BYBIT_API_KEY / BYBIT_API_SECRET not set in environment)',
      fatal: requireKeys || config.executionMode === 'AUTO_LIVE',
    });
  } else {
    try {
      const [acctInfo, wallet, posMode, openOrders, livePositions] = await Promise.all([
        client.getAccountInfo(),
        client.getWalletBalance('USDT'),
        client.checkOneWayPositionMode('BTCUSDT'),
        client.getOpenOrders(),
        client.getPositions(),
      ]);

      const marginMode = String(acctInfo.marginMode ?? '').trim().toUpperCase();
      const isIsolated =
        marginMode === 'ISOLATED_MARGIN' ||
        (marginMode === '' && (acctInfo.unifiedMarginStatus ?? 0) < 3);
      checks.push({
        gate: 'Account Isolated Margin',
        ok: isIsolated,
        detail: `marginMode=${marginMode || 'CLASSIC'}, unifiedMarginStatus=${acctInfo.unifiedMarginStatus ?? 'n/a'}`,
        fatal: !isIsolated,
      });

      checks.push({
        gate: 'UTA Wallet & Free-Margin Schema',
        ok: wallet.totalEquityUsd > 0 && wallet.marginSchemaVerified,
        detail: `equity=$${wallet.totalEquityUsd.toFixed(2)}, freeMargin=$${wallet.availableBalanceUsd.toFixed(2)}, schemaVerified=${wallet.marginSchemaVerified}`,
        fatal: wallet.totalEquityUsd <= 0 || !wallet.marginSchemaVerified,
      });

      checks.push({
        gate: 'One-Way Position Mode (positionIdx=0)',
        ok: posMode.oneWayMode,
        detail: posMode.oneWayMode
          ? 'Verified One-Way Mode (Hedge Mode off)'
          : `HEDGE MODE DETECTED (positionIdx=${posMode.detectedPositionIdx.join(',')}) — switch to One-Way Mode!`,
        fatal: !posMode.oneWayMode,
      });

      let knownSymbols = new Set<string>();
      const dbPath = process.env.SQLITE_DB_PATH ?? 'data/apex_v7.sqlite';
      if (fs.existsSync(dbPath)) {
        try {
          const store = new SqliteStoreV7(dbPath);
          knownSymbols = new Set([
            ...store.getOpenPositions('AUTO_LIVE', bybitEnv).map((p) => normalizeBybitSymbol(p.symbol)),
            ...store.getPendingOrders('AUTO_LIVE', bybitEnv).map((o) => normalizeBybitSymbol(o.symbol)),
          ]);
          store.close();
        } catch {
          // Ignore unreadable DB on fresh install
        }
      }

      const collision = checkForeignBotCollision(openOrders, livePositions, knownSymbols);
      checks.push({
        gate: 'Foreign-Bot Collision Check',
        ok: !collision.collisionDetected,
        detail: collision.collisionDetected
          ? (collision.warning ?? 'Foreign orders/positions detected')
          : `Clean (${openOrders.length} active orders, ${livePositions.length} open positions)`,
        fatal: collision.blockAutoLive,
      });
    } catch (err) {
      checks.push({
        gate: 'Bybit V5 Authenticated Probes',
        ok: false,
        detail: `Auth probe failed: ${err instanceof Error ? err.message : String(err)}`,
        fatal: true,
      });
    }
  }

  let fatalCount = 0;
  for (const c of checks) {
    const badge = c.ok ? '[PASS]' : c.fatal ? '[FAIL]' : '[WARN]';
    console.log(`${badge} ${c.gate.padEnd(36)} ${c.detail}`);
    if (!c.ok && c.fatal) fatalCount++;
  }
  console.log('====================================================================');

  if (fatalCount > 0) {
    console.error(`Pre-Flight FAILED with ${fatalCount} fatal check(s). Do NOT enable AUTO_LIVE.`);
    process.exit(1);
  }
  console.log('Pre-Flight PASSED.');
}

runPreflight().catch((err) => {
  console.error('Unhandled Pre-Flight error:', err);
  process.exit(1);
});
