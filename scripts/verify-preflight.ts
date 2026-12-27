import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import 'dotenv/config';
import {
  isLiveExecutionPermitted,
  loadRuntimeConfigFromEnv,
  mergeRuntimeConfigOverrides,
  resolveBybitEnvironment,
} from '../src/server/config/runtimeConfig.ts';
export { mergeRuntimeConfigOverrides };
import { APEX_V7_UNIVERSE, normalizeBybitSymbol } from '../src/shared/universe.ts';
import { SqliteStoreV7 } from '../src/server/db/sqliteStoreV7.ts';
import { BybitV5Client, type BybitTickerBbo } from '../src/server/execution/bybitV5Client.ts';
import {
  checkForeignBotCollision,
  computeOneShotSizing,
} from '../src/server/execution/safetyKernel.ts';
import { evaluateMacroStandDown } from '../src/server/quant/macroStandDown.ts';
import type { BybitInstrumentSpec, RuntimeConfig } from '../src/shared/types.ts';

interface CheckItem {
  gate: string;
  ok: boolean;
  detail: string;
  fatal: boolean;
}

export interface ReadOnlyDbHandle {
  store: SqliteStoreV7;
  mode: 'readOnly' | 'immutable' | 'tempSnapshot';
  cleanup: () => void;
}

/**
 * [P1-GAP-06] Opens a live SQLite WAL database strictly read-only without ever writing to the live directory:
 * 1. Direct `{ readOnly: true }` (zero-copy; reads live WAL frames when -shm exists or reader can map it).
 * 2. If SQLite cannot create `-shm` on a read-only mount/dir:
 *    - When `-wal` is absent or empty, opens with URI `?mode=ro&immutable=1`.
 *    - When `-wal` is non-empty, copies `db`, `-wal`, `-shm` into an isolated temp dir so live WAL frames
 *      are read accurately without mutating the live directory!
 */
export function openPreflightDbReadOnly(dbPath: string): ReadOnlyDbHandle {
  const absPath = path.resolve(dbPath);
  try {
    const store = new SqliteStoreV7(absPath, { readOnly: true });
    // Probe a lightweight read to confirm WAL/SHM access succeeds
    store.db.prepare('SELECT 1').get();
    return {
      store,
      mode: 'readOnly',
      cleanup: () => store.close(),
    };
  } catch {
    const walPath = `${absPath}-wal`;
    const shmPath = `${absPath}-shm`;
    const hasNonEmptyWal = fs.existsSync(walPath) && fs.statSync(walPath).size > 0;

    if (!hasNonEmptyWal) {
      const uri = `file:${encodeURI(absPath)}?mode=ro&immutable=1`;
      const store = new SqliteStoreV7(uri, { readOnly: true });
      return {
        store,
        mode: 'immutable',
        cleanup: () => store.close(),
      };
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-preflight-ro-'));
    const tmpDb = path.join(tmpDir, path.basename(absPath));
    try {
      fs.copyFileSync(absPath, tmpDb);
      if (fs.existsSync(walPath)) fs.copyFileSync(walPath, `${tmpDb}-wal`);
      if (fs.existsSync(shmPath)) fs.copyFileSync(shmPath, `${tmpDb}-shm`);
      const store = new SqliteStoreV7(tmpDb, { readOnly: true });
      return {
        store,
        mode: 'tempSnapshot',
        cleanup: () => {
          try {
            store.close();
          } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          }
        },
      };
    } catch (err) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    }
  }
}

export function evaluateSizingFeasibility(params: {
  equityUsd: number;
  riskPct: number;
  maxRiskPct: number;
  slDistPct: number;
  specsBySymbol: ReadonlyMap<string, BybitInstrumentSpec>;
  tickersBySymbol: ReadonlyMap<string, BybitTickerBbo>;
  symbols?: readonly string[];
}): {
  checkedCount: number;
  passCount: number;
  blocked: Array<{ symbol: string; reason: string }>;
  avgUnderfillRatio: number | null;
  minUnderfillRatio: number | null;
  minUnderfillSymbol: string | null;
} {
  const symbols = params.symbols ?? APEX_V7_UNIVERSE;
  const targetRiskUsd = params.equityUsd * (params.riskPct / 100);
  let checkedCount = 0;
  let passCount = 0;
  let ratioSum = 0;
  let minRatio: number | null = null;
  let minSym: string | null = null;
  const blocked: Array<{ symbol: string; reason: string }> = [];

  for (const sym of symbols) {
    const spec = params.specsBySymbol.get(sym);
    const ticker = params.tickersBySymbol.get(sym);
    if (!spec || !ticker || ticker.lastPrice <= 0) continue;
    checkedCount++;
    const entryPrice = ticker.lastPrice;
    const slPrice = entryPrice * (1 - params.slDistPct / 100);
    const sized = computeOneShotSizing({
      equityUsd: params.equityUsd,
      riskPct: params.riskPct,
      maxRiskPct: params.maxRiskPct,
      entryPrice,
      slPrice,
      instrument: spec,
      availableBalanceUsd: params.equityUsd,
    });
    if (sized.ok) {
      passCount++;
      if (targetRiskUsd > 0) {
        const ratio = sized.riskUsd / targetRiskUsd;
        ratioSum += ratio;
        if (minRatio === null || ratio < minRatio) {
          minRatio = ratio;
          minSym = sym;
        }
      }
    } else {
      blocked.push({ symbol: sym, reason: sized.reason });
    }
  }

  return {
    checkedCount,
    passCount,
    blocked,
    avgUnderfillRatio: passCount > 0 && targetRiskUsd > 0 ? Number((ratioSum / passCount).toFixed(4)) : null,
    minUnderfillRatio: minRatio !== null ? Number(minRatio.toFixed(4)) : null,
    minUnderfillSymbol: minSym,
  };
}

async function runPreflight(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const requireKeys = args.has('--require-keys');
  const checks: CheckItem[] = [];

  console.log('====================================================================');
  console.log(' APEX v7.2 ZERO-UPSIE GATE 5 — LIVE BYBIT V5 PRE-FLIGHT PROBE');
  console.log('====================================================================');

  const bybitEnv = resolveBybitEnvironment(process.env);
  const envConfig = loadRuntimeConfigFromEnv(process.env);
  const livePermitted = isLiveExecutionPermitted(process.env);

  // 0. Open live SQLite DB strictly read-only to load effective runtime_config_overrides & audit state
  const dbPath = process.env.SQLITE_DB_PATH ?? 'data/apex_v7.sqlite';
  let config: RuntimeConfig = envConfig;
  let knownSymbols = new Set<string>();
  let dbHandle: ReadOnlyDbHandle | null = null;

  if (fs.existsSync(dbPath)) {
    try {
      dbHandle = openPreflightDbReadOnly(dbPath);
      const savedOverrides = dbHandle.store.getRuntimeConfigOverrides(bybitEnv);
      config = mergeRuntimeConfigOverrides(envConfig, savedOverrides, {
        preserveBaseSleeveEntryOrderTypes: true,
      });
      checks.push({
        gate: 'SQLite Read-Only State',
        ok: true,
        detail: `Opened ${dbPath} strictly read-only (${dbHandle.mode}); overrides(${bybitEnv})=${savedOverrides ? 'loaded' : 'none'}`,
        fatal: false,
      });

      const unscoped = dbHandle.store.countUnscopedAutoLiveRows();
      const unscopedTotal = unscoped.orders + unscoped.positions + unscoped.phantoms;
      checks.push({
        gate: 'INV_09 Legacy bybit_env=ALL',
        ok: unscopedTotal === 0,
        detail:
          unscopedTotal === 0
            ? 'Zero unscoped bybit_env=ALL rows in AUTO_LIVE tables'
            : `CONTAMINATION: AUTO_LIVE rows with invalid/ALL bybit_env (orders=${unscoped.orders}, positions=${unscoped.positions}, phantoms=${unscoped.phantoms})`,
        fatal: unscopedTotal > 0,
      });

      const shadowEq = dbHandle.store.getKv<number>('shadow_equity_usd') ?? config.shadowEquityUsd;
      const shadowPeak = dbHandle.store.getPeakEquityUsd('SHADOW');
      const shadowTradeCount =
        dbHandle.store.getOpenPositions('SHADOW').length +
        dbHandle.store.getClosedPositions(1, 'SHADOW').length;
      const staleShadowPeakTrap =
        shadowTradeCount === 0 &&
        shadowPeak !== null &&
        Number.isFinite(shadowEq) &&
        shadowEq > 0 &&
        ((shadowPeak - shadowEq) / shadowPeak) * 100 >= config.maxEquityDdPct;
      if (staleShadowPeakTrap) {
        checks.push({
          gate: 'Shadow Peak-Equity Trap',
          ok: false,
          detail: `Stale peak_equity_usd_shadow=$${shadowPeak} vs shadow_equity_usd=$${shadowEq} with 0 SHADOW trades would trip SAFE-04 kill-switch on SHADOW switch`,
          fatal: false,
        });
      }

      const liveKs = dbHandle.store.getKillSwitchState('AUTO_LIVE', bybitEnv);
      const globalKs = dbHandle.store.getKillSwitchState();
      const halted = liveKs.halted || globalKs.halted;
      checks.push({
        gate: 'SQLite Kill-Switch State',
        ok: !halted,
        detail: halted
          ? `ACTIVE KILL-SWITCH (${liveKs.reason ?? globalKs.reason ?? 'halted'})`
          : `Clear (AUTO_LIVE ${bybitEnv} & GLOBAL unhalted)`,
        fatal: halted && (config.executionMode === 'AUTO_LIVE' || requireKeys),
      });

      knownSymbols = new Set([
        ...dbHandle.store
          .getOpenPositions('AUTO_LIVE', bybitEnv)
          .map((p) => normalizeBybitSymbol(p.symbol)),
        ...dbHandle.store
          .getPendingOrders('AUTO_LIVE', bybitEnv)
          .map((o) => normalizeBybitSymbol(o.symbol)),
        ...dbHandle.store
          .getPlacementIntents('AUTO_LIVE', bybitEnv)
          .map((i) => normalizeBybitSymbol(i.symbol)),
      ]);
    } catch (err) {
      checks.push({
        gate: 'SQLite Read-Only State',
        ok: false,
        detail: `Failed to read ${dbPath} in read-only mode: ${err instanceof Error ? err.message : String(err)}`,
        fatal: requireKeys || envConfig.executionMode === 'AUTO_LIVE',
      });
    } finally {
      dbHandle?.cleanup();
      dbHandle = null;
    }
  } else {
    checks.push({
      gate: 'SQLite Read-Only State',
      ok: true,
      detail: `No existing DB at ${dbPath} (fresh install — using ENV defaults)`,
      fatal: false,
    });
  }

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

  const entryE1 = config.e1EntryOrderType ?? config.entryOrderType;
  const entryS4b = config.s4bEntryOrderType ?? config.entryOrderType;
  const configSummary = `BYBIT_ENV=${bybitEnv}, mode=${config.executionMode}, entry=(E1:${entryE1}/S4B:${entryS4b}), chandelier=${config.chandelierMode}, riskPct=${config.riskPct}%, s4b=${config.s4bEnabled}, s4bRisk=${config.s4bRiskPct}%, s4bAllowLong=${config.s4bAllowLong}, e1MaxPitRank=${config.e1MaxPitRank}, invVol=${config.inverseVolEnabled}, cppi=${config.cppiMode}, guard2=(fund>=${config.e1AdverseFundingVetoBps}bp, s4bSL<=${config.s4bMaxSlPct}%)`;

  checks.push({
    gate: 'ENV & Risk Bounds',
    ok: riskBoundsOk,
    detail: riskBoundsOk
      ? configSummary
      : dualSleeveRiskElevated
        ? `${configSummary} | WARN: Dual-Sleeve maxRisk=${maxSleeveRiskPct}% with cppi=${config.cppiMode} elevates 25% SAFE-04 kill-switch risk (v7.2 H3 default: 0.50% / 0.50%, CPPI=OFF)`
        : `${configSummary} | WARN: Solo E1 riskPct=${config.riskPct}% risks tripping 25% SAFE-04 Kill-Switch (v7.2 H3 default: 0.50%..1.0%)`,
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

  let specsBySym = new Map<string, BybitInstrumentSpec>();
  let tickersBySym = new Map<string, BybitTickerBbo>();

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

    const [liveSpecs, allTickers] = await Promise.all([
      client.getInstrumentsInfo(),
      client.getAllTickersBbo().catch(() => new Map<string, BybitTickerBbo>()),
    ]);
    specsBySym = new Map(liveSpecs.map((s) => [normalizeBybitSymbol(s.symbol), s]));
    tickersBySym = allTickers;

    const missing = APEX_V7_UNIVERSE.filter((sym) => !specsBySym.has(sym));
    checks.push({
      gate: '40-Coin Universe Live Specs',
      ok: missing.length === 0,
      detail:
        missing.length === 0
          ? `All ${APEX_V7_UNIVERSE.length}/40 USDT perpetuals active & step-verified on ${bybitEnv}`
          : `Missing symbols on ${bybitEnv}: ${missing.join(', ')}`,
      fatal: missing.length > 0,
    });

    const nonTrading: string[] = [];
    const preListing: string[] = [];
    const shortFunding: string[] = [];
    for (const sym of APEX_V7_UNIVERSE) {
      const spec = specsBySym.get(sym);
      const ticker = tickersBySym.get(sym);
      if (spec?.contractStatus && spec.contractStatus !== 'Trading') {
        nonTrading.push(`${sym}:${spec.contractStatus}`);
      }
      if (spec?.isPreListing) {
        preListing.push(sym);
      }
      const tickerIntervalMin =
        ticker?.fundingIntervalHour !== undefined && ticker.fundingIntervalHour > 0
          ? ticker.fundingIntervalHour * 60
          : undefined;
      const effectiveIntervalMin = tickerIntervalMin ?? spec?.fundingIntervalMin;
      if (effectiveIntervalMin !== undefined && effectiveIntervalMin < 480) {
        shortFunding.push(`${sym}:${effectiveIntervalMin}m`);
      }
    }
    const microOk = nonTrading.length === 0 && preListing.length === 0 && shortFunding.length === 0;
    const microParts: string[] = [];
    if (nonTrading.length > 0) microParts.push(`nonTrading=[${nonTrading.join(', ')}]`);
    if (preListing.length > 0) microParts.push(`preListing(2xFee)=[${preListing.join(', ')}]`);
    if (shortFunding.length > 0) microParts.push(`funding<480m=[${shortFunding.join(', ')}]`);
    checks.push({
      gate: 'Bybit 2026 Microstructure (Funding & Status)',
      ok: microOk,
      detail: microOk
        ? `All ${APEX_V7_UNIVERSE.length} coins Trading, standard fees (no pre-listing), 480m funding`
        : microParts.join(' | '),
      fatal: nonTrading.length > 0,
    });

    // 3b. [OPT-06A] 30d PIT-Rank Liquidity Quorum Probe (required for K=2 e1MaxPitRank)
    if (config.e1MaxPitRank > 0) {
      const todayOpenMs = Math.floor(Date.now() / 86_400_000) * 86_400_000;
      const winStartMs = todayOpenMs - 30 * 86_400_000;
      let validPitCoins = 0;
      const batchSize = 8;
      for (let i = 0; i < APEX_V7_UNIVERSE.length; i += batchSize) {
        const batch = APEX_V7_UNIVERSE.slice(i, i + batchSize);
        const settled = await Promise.allSettled(
          batch.map((sym) => client.getKlines(sym, 'D', 35))
        );
        for (const r of settled) {
          if (r.status !== 'fulfilled') continue;
          const closedTurnovers = r.value.filter(
            (b) =>
              b.open_time >= winStartMs &&
              b.open_time < todayOpenMs &&
              b.open_time + 86_400_000 <= Date.now() &&
              Number.isFinite(b.turnover ?? 0) &&
              (b.turnover ?? 0) > 0
          );
          if (closedTurnovers.length >= 20) validPitCoins++;
        }
      }
      checks.push({
        gate: 'K=2 PIT-Rank 30d Quorum (>=36/40)',
        ok: validPitCoins >= 36,
        detail: `${validPitCoins}/${APEX_V7_UNIVERSE.length} coins have >=20 closed 1D USDT turnover bars in last 30d (e1MaxPitRank=${config.e1MaxPitRank})`,
        fatal: validPitCoins < 36 && (requireKeys || config.executionMode === 'AUTO_LIVE'),
      });
    }
  } catch (err) {
    checks.push({
      gate: `Bybit ${bybitEnv} Public API`,
      ok: false,
      detail: `Connectivity error: ${err instanceof Error ? err.message : String(err)}`,
      fatal: requireKeys || config.executionMode === 'AUTO_LIVE',
    });
  }

  // 4. Authenticated Account Contract Probes (UTA Isolated Margin, Free-Margin Schema, One-Way Mode, Foreign-Bot)
  let probeEquityUsd = 700;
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
        client.getAccountInfo({ force: true }),
        client.getWalletBalance('USDT'),
        client.checkOneWayPositionMode('BTCUSDT', { force: true }),
        client.getOpenOrders(),
        client.getPositions(),
      ]);

      if (wallet.totalEquityUsd > 0) {
        probeEquityUsd = wallet.totalEquityUsd;
      }

      const marginMode = String(acctInfo.marginMode ?? '').trim().toUpperCase();
      const classicIsolated =
        marginMode === '' &&
        (acctInfo.unifiedMarginStatus ?? 0) < 3 &&
        (livePositions.length === 0 || livePositions.every((p) => p.tradeMode === 1));
      const isIsolated = marginMode === 'ISOLATED_MARGIN' || classicIsolated;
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

  // 5. [P1-GAP-06 / P1-03] Dual-SL Sizing Feasibility (3.0% S4B on 40 coins + 6.0%/8.0% wide E1 stops on Top-15 incl. underfill ratio)
  if (specsBySym.size > 0 && tickersBySym.size > 0) {
    const minSleeveRiskPct = config.s4bEnabled
      ? Math.min(config.riskPct, config.s4bRiskPct)
      : config.riskPct;
    const feas = evaluateSizingFeasibility({
      equityUsd: probeEquityUsd,
      riskPct: minSleeveRiskPct,
      maxRiskPct: config.maxRiskPct,
      slDistPct: 3.0,
      specsBySymbol: specsBySym,
      tickersBySymbol: tickersBySym,
    });
    const blockedSample = feas.blocked
      .slice(0, 5)
      .map((b) => `${b.symbol}`)
      .join(', ');
    const passRatio = feas.checkedCount > 0 ? feas.passCount / feas.checkedCount : 0;
    const underfillTxt =
      feas.avgUnderfillRatio !== null && feas.minUnderfillRatio !== null
        ? `; fillRatio avg=${(feas.avgUnderfillRatio * 100).toFixed(1)}% min=${(feas.minUnderfillRatio * 100).toFixed(1)}% (${feas.minUnderfillSymbol ?? '—'})`
        : '';
    checks.push({
      gate: `$${probeEquityUsd.toFixed(0)} Go-Live Sizing (40 Coins · 3% SL)`,
      ok: feas.checkedCount >= 32 && passRatio >= 0.85,
      detail:
        feas.blocked.length === 0
          ? `${feas.passCount}/${feas.checkedCount} coins pass minQty & minNotional at $${probeEquityUsd.toFixed(0)} (${minSleeveRiskPct}% risk, 3.0% SL)${underfillTxt}`
          : `${feas.passCount}/${feas.checkedCount} coins pass at $${probeEquityUsd.toFixed(0)} (${minSleeveRiskPct}% risk, 3.0% SL)${underfillTxt}; blocked (${feas.blocked.length}): ${blockedSample}${feas.blocked.length > 5 ? '…' : ''}`,
      fatal: feas.checkedCount > 0 && passRatio < 0.5,
    });

    const topNCount = config.e1MaxPitRank > 0 ? Math.min(APEX_V7_UNIVERSE.length, config.e1MaxPitRank) : 15;
    const top15Symbols = APEX_V7_UNIVERSE.slice(0, topNCount);
    for (const wideSlPct of [6.0, 8.0]) {
      const wide = evaluateSizingFeasibility({
        equityUsd: probeEquityUsd,
        riskPct: config.riskPct,
        maxRiskPct: config.maxRiskPct,
        slDistPct: wideSlPct,
        specsBySymbol: specsBySym,
        tickersBySymbol: tickersBySym,
        symbols: top15Symbols,
      });
      const wideBlocked = wide.blocked.map((b) => b.symbol).join(', ');
      const wideUnderfill =
        wide.avgUnderfillRatio !== null && wide.minUnderfillRatio !== null
          ? `; fillRatio avg=${(wide.avgUnderfillRatio * 100).toFixed(1)}% min=${(wide.minUnderfillRatio * 100).toFixed(1)}% (${wide.minUnderfillSymbol ?? '—'})`
          : '';
      checks.push({
        gate: `$${probeEquityUsd.toFixed(0)} E1 Top-${topNCount} Wide SL (${wideSlPct.toFixed(1)}%)`,
        ok: wide.blocked.length === 0,
        detail:
          wide.blocked.length === 0
            ? `${wide.passCount}/${wide.checkedCount} pass at ${config.riskPct}% risk${wideUnderfill}`
            : `${wide.passCount}/${wide.checkedCount} pass at ${config.riskPct}% risk${wideUnderfill}; minQty drops (${wide.blocked.length}): ${wideBlocked}`,
        fatal: false,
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

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  runPreflight().catch((err) => {
    console.error('Unhandled Pre-Flight error:', err);
    process.exit(1);
  });
}
