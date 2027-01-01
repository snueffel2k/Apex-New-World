import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { computeNextWednesdayRunUtcMs } from '../../sidecars/k13f/scheduler.ts';
import { exportTaxLedgerToCsv } from '../../sidecars/k13f/taxLedger.ts';
import {
  DAY_MS,
  K13F_FROZEN_SPEC,
  type K13fMode,
  type K13fOrderReason,
  type K13fStatusSnapshot,
  type K13fTaxLedgerEntry,
  type LocalSpotLedgerState,
} from '../../sidecars/k13f/types.ts';
import type {
  K13fRebalanceSummaryItem,
  K13fSidecarStatusResponse,
} from '../../shared/types.ts';

export interface K13fReadOptions {
  sqliteDbPath?: string;
  statusJsonPath?: string;
  minFreeUsdtPct?: number;
  nowMs?: number;
}

interface ReadOnlyDbHandle {
  db: DatabaseSync;
  cleanup: () => void;
}

const DEFAULT_SQLITE_DB_PATH = 'data/k13f_sidecar.sqlite';
const DEFAULT_STATUS_JSON_PATH = 'data/k13f_status.json';
const DEFAULT_BTC_SYMBOL = 'BTCUSDT';
const DEFAULT_GOLD_SYMBOL = 'XAUTUSDT';
const DEFAULT_MIN_FREE_USDT_PCT = 35;
const STALE_THRESHOLD_MS = 8 * DAY_MS;

function openK13fDbReadOnly(dbPath: string): ReadOnlyDbHandle {
  const absPath = path.resolve(dbPath);
  try {
    const db = new DatabaseSync(absPath, { readOnly: true });
    db.prepare('SELECT 1').get();
    return {
      db,
      cleanup: () => db.close(),
    };
  } catch {
    const walPath = `${absPath}-wal`;
    const shmPath = `${absPath}-shm`;
    const hasNonEmptyWal = fs.existsSync(walPath) && fs.statSync(walPath).size > 0;

    if (!hasNonEmptyWal) {
      const uri = `file:${encodeURI(absPath)}?mode=ro&immutable=1`;
      const db = new DatabaseSync(uri, { readOnly: true });
      return {
        db,
        cleanup: () => db.close(),
      };
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-k13f-ro-'));
    const tmpDb = path.join(tmpDir, path.basename(absPath));
    try {
      fs.copyFileSync(absPath, tmpDb);
      if (fs.existsSync(walPath)) fs.copyFileSync(walPath, `${tmpDb}-wal`);
      if (fs.existsSync(shmPath)) fs.copyFileSync(shmPath, `${tmpDb}-shm`);
      const db = new DatabaseSync(tmpDb, { readOnly: true });
      return {
        db,
        cleanup: () => {
          try {
            db.close();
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

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) as { name?: string } | undefined;
  return Boolean(row?.name);
}

function safeReadStatusJson(filePath: string): K13fStatusSnapshot | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Partial<K13fStatusSnapshot>;
    if (obj.sidecar !== 'K13-F') return null;
    return obj as K13fStatusSnapshot;
  } catch {
    return null;
  }
}

function normalizeMode(raw: unknown): K13fMode {
  if (raw === 'DEMO_LIVE' || raw === 'LIVE' || raw === 'SHADOW') return raw;
  return 'SHADOW';
}

function toPct(ratio: number | null | undefined): number | null {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return null;
  return Number((ratio * 100).toFixed(2));
}

function toRounded(val: number | null | undefined, decimals = 2): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  return Number(val.toFixed(decimals));
}

function parseSummaryJson(raw: unknown): {
  signal?: {
    ok?: boolean;
    sleeveScale?: number;
    btc?: { ret28d?: number; ret56d?: number; ret84d?: number; latestClosePrice?: number };
    gold?: { ret28d?: number; ret56d?: number; ret84d?: number; latestClosePrice?: number };
  };
  reconcile?: {
    status?: string;
    maxDriftUsd?: number;
    items?: Array<{
      asset?: string;
      exchangeQty?: number;
      ledgerQty?: number;
      markPrice?: number;
    }>;
  };
} | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as ReturnType<typeof parseSummaryJson>) : null;
  } catch {
    return null;
  }
}

/**
 * Strictly read-only status aggregator for the isolated K13-F Spot Sidecar.
 * Never creates, migrates, or writes SQLite files or status JSON; fails gracefully when absent.
 */
export function readK13fSidecarStatus(options: K13fReadOptions = {}): K13fSidecarStatusResponse {
  const sqliteDbPath = (options.sqliteDbPath ?? DEFAULT_SQLITE_DB_PATH).trim() || DEFAULT_SQLITE_DB_PATH;
  const statusJsonPath = (options.statusJsonPath ?? DEFAULT_STATUS_JSON_PATH).trim() || DEFAULT_STATUS_JSON_PATH;
  const minFreeUsdtPct =
    typeof options.minFreeUsdtPct === 'number' &&
    Number.isFinite(options.minFreeUsdtPct) &&
    options.minFreeUsdtPct >= 0 &&
    options.minFreeUsdtPct <= 95
      ? options.minFreeUsdtPct
      : DEFAULT_MIN_FREE_USDT_PCT;
  const nowMs = options.nowMs ?? Date.now();
  const currentYear = new Date(nowMs).getUTCFullYear();
  const yearPrefix = `${currentYear}-%`;

  const hasDbFile = fs.existsSync(path.resolve(sqliteDbPath));
  const statusSnapshot = safeReadStatusJson(path.resolve(statusJsonPath));

  if (!hasDbFile && !statusSnapshot) {
    return {
      ok: true,
      available: false,
      reason: 'SIDECAR_NOT_INITIALIZED',
    };
  }

  let recentRows: Array<Record<string, unknown>> = [];
  let hwmFromDb: number | null = null;
  let ledgerFromDb: LocalSpotLedgerState | null = null;
  let spotSellEventsYtd = 0;
  let taxableDisposalsYtd = 0;
  let taxLedgerRowsTotal = 0;
  let totalOrdersYtd = 0;
  let dbReadSucceeded = false;

  if (hasDbFile) {
    let handle: ReadOnlyDbHandle | null = null;
    try {
      handle = openK13fDbReadOnly(sqliteDbPath);
      const { db } = handle;
      dbReadSucceeded = true;

      if (tableExists(db, 'k13f_rebalances')) {
        recentRows = db
          .prepare('SELECT * FROM k13f_rebalances ORDER BY rebalance_date DESC LIMIT 8')
          .all() as Array<Record<string, unknown>>;
      }

      const modeHint = normalizeMode(recentRows[0]?.mode ?? statusSnapshot?.mode);

      if (tableExists(db, 'k13f_state')) {
        const hwmRow = db
          .prepare('SELECT value_json FROM k13f_state WHERE key = ?')
          .get(`hwm_equity:${modeHint}`) as { value_json?: string } | undefined;
        if (hwmRow?.value_json) {
          try {
            const parsed = JSON.parse(hwmRow.value_json) as { hwmEquityUsd?: number };
            if (typeof parsed.hwmEquityUsd === 'number' && Number.isFinite(parsed.hwmEquityUsd) && parsed.hwmEquityUsd > 0) {
              hwmFromDb = parsed.hwmEquityUsd;
            }
          } catch {
            // ignore malformed state entry
          }
        }
        const ledgerRow = db
          .prepare('SELECT value_json FROM k13f_state WHERE key = ?')
          .get(`ledger_holdings:${modeHint}`) as { value_json?: string } | undefined;
        if (ledgerRow?.value_json) {
          try {
            const parsed = JSON.parse(ledgerRow.value_json) as Partial<LocalSpotLedgerState>;
            if (
              typeof parsed.btcQty === 'number' &&
              Number.isFinite(parsed.btcQty) &&
              typeof parsed.goldQty === 'number' &&
              Number.isFinite(parsed.goldQty) &&
              typeof parsed.shadowUsdtBalance === 'number' &&
              Number.isFinite(parsed.shadowUsdtBalance)
            ) {
              ledgerFromDb = {
                btcQty: parsed.btcQty,
                goldQty: parsed.goldQty,
                shadowUsdtBalance: parsed.shadowUsdtBalance,
                updatedAtUtc: typeof parsed.updatedAtUtc === 'string' ? parsed.updatedAtUtc : '',
              };
            }
          } catch {
            // ignore malformed state entry
          }
        }
      }

      if (tableExists(db, 'k13f_tax_ledger')) {
        const totalRow = db
          .prepare('SELECT COUNT(*) AS cnt FROM k13f_tax_ledger WHERE mode = ?')
          .get(modeHint) as { cnt?: number } | undefined;
        taxLedgerRowsTotal = Number(totalRow?.cnt ?? 0);

        const sellRow = db
          .prepare(
            `SELECT
               COUNT(*) AS disposals_cnt,
               SUM(CASE WHEN taxable_estg_23 = 1 THEN 1 ELSE 0 END) AS taxable_cnt
             FROM k13f_tax_ledger
             WHERE mode = ?
               AND event_type = 'DISPOSAL'
               AND (rebalance_date LIKE ? OR disposed_at_utc LIKE ?)`
          )
          .get(modeHint, yearPrefix, yearPrefix) as
          | { disposals_cnt?: number; taxable_cnt?: number | null }
          | undefined;
        spotSellEventsYtd = Number(sellRow?.disposals_cnt ?? 0);
        taxableDisposalsYtd = Number(sellRow?.taxable_cnt ?? 0);
      }

      if (tableExists(db, 'k13f_orders')) {
        const ordRow = db
          .prepare(
            'SELECT COUNT(*) AS cnt FROM k13f_orders WHERE mode = ? AND (rebalance_date LIKE ? OR filled_at_utc LIKE ?)'
          )
          .get(modeHint, yearPrefix, yearPrefix) as { cnt?: number } | undefined;
        totalOrdersYtd = Number(ordRow?.cnt ?? 0);
      }
    } catch {
      if (!statusSnapshot) {
        return {
          ok: true,
          available: false,
          reason: 'SIDECAR_NOT_INITIALIZED',
        };
      }
    } finally {
      handle?.cleanup();
    }
  }

  if (!dbReadSucceeded && !statusSnapshot) {
    return {
      ok: true,
      available: false,
      reason: 'SIDECAR_NOT_INITIALIZED',
    };
  }

  const latestDbRow = recentRows[0] ?? null;
  const fallbackReb = statusSnapshot?.lastRebalance ?? null;
  const mode = normalizeMode(latestDbRow?.mode ?? fallbackReb?.mode ?? statusSnapshot?.mode);

  const btcSymbol = String(latestDbRow?.btc_symbol ?? fallbackReb?.btcSymbol ?? statusSnapshot?.btcSymbol ?? DEFAULT_BTC_SYMBOL);
  const goldSymbol = String(latestDbRow?.gold_symbol ?? fallbackReb?.goldSymbol ?? statusSnapshot?.goldSymbol ?? DEFAULT_GOLD_SYMBOL);

  const recentRebalances: K13fRebalanceSummaryItem[] =
    recentRows.length > 0
      ? recentRows.map((r) => ({
          rebalanceDate: String(r.rebalance_date),
          mode: normalizeMode(r.mode),
          executedAtUtc: String(r.executed_at_utc),
          targetAsset: (r.target_asset === 'BTC' || r.target_asset === 'GOLD' ? r.target_asset : 'CASH') as 'BTC' | 'GOLD' | 'CASH',
          targetWeightPct: toPct(typeof r.target_weight === 'number' ? r.target_weight : 0) ?? 0,
          btcMomPct: toPct(typeof r.btc_mom === 'number' ? r.btc_mom : null),
          goldMomPct: toPct(typeof r.gold_mom === 'number' ? r.gold_mom : null),
          rv12wAnnPct: toPct(typeof r.rv_12w === 'number' ? r.rv_12w : null),
          utaEquityUsd: toRounded(typeof r.uta_equity === 'number' ? r.uta_equity : 0, 2) ?? 0,
          freeUsdtUsd: toRounded(typeof r.free_usdt === 'number' ? r.free_usdt : 0, 2) ?? 0,
          drawdownPct: toRounded(typeof r.drawdown_pct === 'number' ? r.drawdown_pct : 0, 2) ?? 0,
          status: String(r.status),
          blockReason: typeof r.block_reason === 'string' ? r.block_reason : null,
          reconcileStatus: typeof r.reconcile_status === 'string' ? r.reconcile_status : null,
          reconcileMaxDriftUsd:
            typeof r.reconcile_max_drift_usd === 'number' ? toRounded(r.reconcile_max_drift_usd, 2) : null,
        }))
      : fallbackReb
        ? [
            {
              rebalanceDate: fallbackReb.rebalanceDate,
              mode: normalizeMode(fallbackReb.mode),
              executedAtUtc: fallbackReb.executedAtUtc,
              targetAsset: fallbackReb.targetAsset,
              targetWeightPct: toPct(fallbackReb.targetWeight) ?? 0,
              btcMomPct: toPct(fallbackReb.btcMom),
              goldMomPct: toPct(fallbackReb.goldMom),
              rv12wAnnPct: toPct(fallbackReb.rv12w),
              utaEquityUsd: toRounded(fallbackReb.utaEquity, 2) ?? 0,
              freeUsdtUsd: toRounded(fallbackReb.freeUsdt, 2) ?? 0,
              drawdownPct: toRounded(fallbackReb.drawdownPct, 2) ?? 0,
              status: fallbackReb.status,
              blockReason: fallbackReb.blockReason,
              reconcileStatus: fallbackReb.reconcileStatus,
              reconcileMaxDriftUsd: toRounded(fallbackReb.reconcileMaxDriftUsd, 2),
            },
          ]
        : [];

  const latestReb = recentRebalances[0] ?? null;
  const latestSummary = parseSummaryJson(latestDbRow?.summary_json ?? fallbackReb?.summaryJson);
  const sig = latestSummary?.signal;
  const rec = latestSummary?.reconcile ?? statusSnapshot?.lastReconcile ?? null;

  const utaEquityUsd =
    latestReb?.utaEquityUsd ??
    toRounded(hwmFromDb ?? statusSnapshot?.hwmEquityUsd ?? 0, 2) ??
    0;
  const localLedger = ledgerFromDb ?? statusSnapshot?.localLedger ?? null;
  const freeUsdtUsd =
    latestReb?.freeUsdtUsd ??
    toRounded(localLedger?.shadowUsdtBalance ?? 0, 2) ??
    0;
  const freeUsdtPct =
    utaEquityUsd > 0 ? Number(((freeUsdtUsd / utaEquityUsd) * 100).toFixed(2)) : null;
  const targetWeightFrac = latestReb ? latestReb.targetWeightPct / 100 : 0;
  const targetNotionalUsd =
    utaEquityUsd > 0 && latestReb ? Number((utaEquityUsd * targetWeightFrac).toFixed(2)) : null;

  // Derive actual spot weight % strictly from reconciled snapshot or local ledger mark prices
  let actualWeightPct: number | null = null;
  if (utaEquityUsd > 0 && Array.isArray(rec?.items) && rec.items.length > 0) {
    let totalSpotUsd = 0;
    let validPriceCount = 0;
    for (const item of rec.items) {
      const qty = mode === 'SHADOW' ? item.ledgerQty : item.exchangeQty;
      if (
        typeof qty === 'number' &&
        Number.isFinite(qty) &&
        typeof item.markPrice === 'number' &&
        Number.isFinite(item.markPrice) &&
        item.markPrice > 0
      ) {
        totalSpotUsd += Math.max(0, qty) * item.markPrice;
        validPriceCount += 1;
      }
    }
    if (validPriceCount > 0) {
      actualWeightPct = Number(((totalSpotUsd / utaEquityUsd) * 100).toFixed(2));
    }
  } else if (
    utaEquityUsd > 0 &&
    localLedger &&
    typeof sig?.btc?.latestClosePrice === 'number' &&
    typeof sig?.gold?.latestClosePrice === 'number'
  ) {
    const spotUsd =
      Math.max(0, localLedger.btcQty) * sig.btc.latestClosePrice +
      Math.max(0, localLedger.goldQty) * sig.gold.latestClosePrice;
    actualWeightPct = Number(((spotUsd / utaEquityUsd) * 100).toFixed(2));
  }

  const rv12wRaw =
    typeof latestDbRow?.rv_12w === 'number'
      ? latestDbRow.rv_12w
      : typeof fallbackReb?.rv12w === 'number'
        ? fallbackReb.rv12w
        : null;
  const volCapScale =
    typeof sig?.sleeveScale === 'number' && Number.isFinite(sig.sleeveScale)
      ? Number(sig.sleeveScale.toFixed(4))
      : latestReb?.targetAsset === 'CASH'
        ? 0
        : rv12wRaw !== null && rv12wRaw > 0
          ? Number(Math.min(1, K13F_FROZEN_SPEC.volCapAnn / rv12wRaw).toFixed(4))
          : null;

  const ddPct = latestReb?.drawdownPct ?? 0;
  const killSwitchActive = Boolean(
    ddPct >= K13F_FROZEN_SPEC.maxPortfolioDdPct ||
      (latestReb?.blockReason && latestReb.blockReason.includes('PORTFOLIO_DD_25PCT'))
  );

  // Stale detection: > 8 days since latest rebalance (or status update when no rebalance ran yet)
  const refIso =
    latestReb?.executedAtUtc ??
    (latestReb?.rebalanceDate ? `${latestReb.rebalanceDate}T00:02:00.000Z` : null) ??
    statusSnapshot?.updatedAtUtc ??
    null;
  const refMs = refIso ? Date.parse(refIso) : NaN;
  const stale = Number.isFinite(refMs) ? nowMs - refMs > STALE_THRESHOLD_MS : false;

  const nextRebalanceUtc =
    statusSnapshot?.nextScheduledRunUtc && Number.isFinite(Date.parse(statusSnapshot.nextScheduledRunUtc)) && Date.parse(statusSnapshot.nextScheduledRunUtc) > nowMs
      ? statusSnapshot.nextScheduledRunUtc
      : new Date(computeNextWednesdayRunUtcMs(nowMs)).toISOString();

  return {
    ok: true,
    available: true,
    stale,
    mode,
    symbols: [btcSymbol, goldSymbol],
    updatedAtUtc: statusSnapshot?.updatedAtUtc ?? latestReb?.executedAtUtc ?? null,
    currentState: {
      targetAsset: latestReb?.targetAsset ?? 'CASH',
      targetWeightPct: latestReb?.targetWeightPct ?? 0,
      targetNotionalUsd,
      actualWeightPct,
      reconcilerDriftUsd:
        latestReb?.reconcileMaxDriftUsd ??
        (typeof rec?.maxDriftUsd === 'number' ? toRounded(rec.maxDriftUsd, 2) : null),
    },
    signal: {
      btcMomPct: latestReb?.btcMomPct ?? null,
      goldMomPct: latestReb?.goldMomPct ?? null,
      btcRet28dPct: toPct(sig?.btc?.ret28d),
      btcRet56dPct: toPct(sig?.btc?.ret56d),
      btcRet84dPct: toPct(sig?.btc?.ret84d),
      goldRet28dPct: toPct(sig?.gold?.ret28d),
      goldRet56dPct: toPct(sig?.gold?.ret56d),
      goldRet84dPct: toPct(sig?.gold?.ret84d),
      rv12wAnnPct: latestReb?.rv12wAnnPct ?? null,
      btcRv12wAnnPct: toPct(
        typeof latestDbRow?.btc_rv_12w === 'number'
          ? latestDbRow.btc_rv_12w
          : fallbackReb?.btcRv12w
      ),
      goldRv12wAnnPct: toPct(
        typeof latestDbRow?.gold_rv_12w === 'number'
          ? latestDbRow.gold_rv_12w
          : fallbackReb?.goldRv12w
      ),
      volCapScale,
    },
    guards: {
      utaEquityUsd,
      freeUsdtUsd,
      freeUsdtPct,
      minFreeUsdtPct,
      ddPct,
      killSwitchActive,
    },
    schedule: {
      lastRebalanceDate: latestReb?.rebalanceDate ?? null,
      lastStatus: latestReb?.status ?? null,
      blockReason: latestReb?.blockReason ?? null,
      nextRebalanceUtc,
    },
    taxSummary: {
      spotSellEventsYtd,
      totalOrdersYtd,
      taxableDisposalsYtd,
      taxLedgerRowsTotal,
    },
    recentRebalances,
  };
}

/**
 * Strictly read-only § 23 EStG CSV export from `k13f_tax_ledger`.
 * Returns header-only CSV if the sidecar DB or table is not yet initialized.
 */
export function readK13fTaxLedgerCsv(options: {
  sqliteDbPath?: string;
  mode?: K13fMode | 'ALL';
  year?: number;
}): { csv: string; rowCount: number } {
  const sqliteDbPath = (options.sqliteDbPath ?? DEFAULT_SQLITE_DB_PATH).trim() || DEFAULT_SQLITE_DB_PATH;
  const absPath = path.resolve(sqliteDbPath);
  if (!fs.existsSync(absPath)) {
    return { csv: exportTaxLedgerToCsv([]), rowCount: 0 };
  }

  let handle: ReadOnlyDbHandle | null = null;
  try {
    handle = openK13fDbReadOnly(absPath);
    const { db } = handle;
    if (!tableExists(db, 'k13f_tax_ledger')) {
      return { csv: exportTaxLedgerToCsv([]), rowCount: 0 };
    }

    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options.mode && options.mode !== 'ALL') {
      clauses.push('mode = ?');
      params.push(options.mode);
    }
    if (options.year !== undefined && Number.isInteger(options.year)) {
      const prefix = `${options.year}-%`;
      clauses.push('(rebalance_date LIKE ? OR disposed_at_utc LIKE ?)');
      params.push(prefix, prefix);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .prepare(`SELECT * FROM k13f_tax_ledger ${where} ORDER BY id ASC`)
      .all(...params) as Array<Record<string, unknown>>;

    const entries: K13fTaxLedgerEntry[] = rows.map((r) => ({
      id: Number(r.id),
      rebalanceDate: String(r.rebalance_date),
      mode: normalizeMode(r.mode),
      orderId: String(r.order_id),
      eventType: String(r.event_type) as 'ACQUISITION' | 'DISPOSAL',
      asset: String(r.asset),
      symbol: String(r.symbol),
      reason: String(r.reason) as K13fOrderReason,
      qty: Number(r.qty),
      unitPriceUsd: Number(r.unit_price_usd),
      grossProceedsOrCostUsd: Number(r.gross_proceeds_or_cost_usd),
      feeUsd: Number(r.fee_usd),
      feeRaw: Number(r.fee_raw),
      feeCurrency: String(r.fee_currency),
      acquiredAtUtc: String(r.acquired_at_utc),
      disposedAtUtc: typeof r.disposed_at_utc === 'string' ? r.disposed_at_utc : null,
      holdingDays: typeof r.holding_days === 'number' ? r.holding_days : null,
      taxableEstg23: Number(r.taxable_estg_23) === 1,
      fifoCostBasisUsd: typeof r.fifo_cost_basis_usd === 'number' ? r.fifo_cost_basis_usd : null,
      realizedGainLossUsd:
        typeof r.realized_gain_loss_usd === 'number' ? r.realized_gain_loss_usd : null,
      createdAtUtc: String(r.created_at_utc),
    }));

    return { csv: exportTaxLedgerToCsv(entries), rowCount: entries.length };
  } catch {
    return { csv: exportTaxLedgerToCsv([]), rowCount: 0 };
  } finally {
    handle?.cleanup();
  }
}
