import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DAY_MS,
  type ExecutedSpotOrder,
  type K13fMode,
  type K13fOrderReason,
  type K13fRebalanceRecord,
  type K13fRebalanceStatus,
  type K13fReconcileStatus,
  type K13fTaxLedgerEntry,
  type LocalSpotLedgerState,
} from './types.ts';

export interface OpenTaxLot {
  id: number;
  mode: K13fMode;
  asset: string;
  symbol: string;
  orderId: string;
  acquiredAtUtc: string;
  originalQty: number;
  remainingQty: number;
  totalCostBasisUsd: number;
}

export interface StoredOrderRecord {
  id: number;
  rebalanceDate: string;
  mode: K13fMode;
  orderId: string;
  orderLinkId: string;
  symbol: string;
  side: 'Buy' | 'Sell';
  reason: K13fOrderReason;
  marketUnit: 'quoteCoin' | 'baseCoin';
  isLeverage: 0;
  requestedQty: string;
  qty: number;
  avgPrice: number;
  notionalUsd: number;
  fee: number;
  feeCurrency: string;
  filledAtUtc: string;
}

/**
 * Strictly isolated SQLite persistence for the K13-F Spot Sidecar (`data/k13f_sidecar.sqlite`).
 * Zero shared tables or files with `v8.0-LEAN` (`data/apex_v7.sqlite`).
 *
 * Enforces:
 * - Invariant 1 (Idempotency Lock): `k13f_rebalances.rebalance_date` is `PRIMARY KEY`.
 * - Schema-level `is_leverage = 0` check on `k13f_orders`.
 * - Append-only immutability on `k13f_tax_ledger` via SQLite `BEFORE UPDATE` & `BEFORE DELETE` triggers.
 */
export class K13fSqliteStore {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  private closed = false;

  constructor(dbPath = 'data/k13f_sidecar.sqlite') {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.applyPragmas();
    this.initSchema();
  }

  private applyPragmas(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      PRAGMA temp_store = MEMORY;
    `);
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS k13f_rebalances (
        rebalance_date TEXT PRIMARY KEY,
        mode TEXT NOT NULL CHECK (mode IN ('SHADOW', 'DEMO_LIVE', 'LIVE')),
        executed_at_utc TEXT NOT NULL,
        btc_symbol TEXT NOT NULL,
        gold_symbol TEXT NOT NULL,
        btc_mom REAL,
        gold_mom REAL,
        btc_rv_12w REAL,
        gold_rv_12w REAL,
        rv_12w REAL,
        target_asset TEXT NOT NULL CHECK (target_asset IN ('BTC', 'GOLD', 'CASH')),
        target_weight REAL NOT NULL,
        uta_equity REAL NOT NULL,
        hwm_equity REAL NOT NULL,
        drawdown_pct REAL NOT NULL,
        free_usdt REAL NOT NULL,
        reserved_usdt REAL NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('IN_PROGRESS', 'EXECUTED', 'NO_OP', 'CAPPED', 'BLOCKED', 'FAILED')),
        block_reason TEXT,
        reconcile_status TEXT,
        reconcile_max_drift_usd REAL,
        summary_json TEXT
      );

      CREATE TABLE IF NOT EXISTS k13f_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rebalance_date TEXT NOT NULL REFERENCES k13f_rebalances(rebalance_date),
        mode TEXT NOT NULL CHECK (mode IN ('SHADOW', 'DEMO_LIVE', 'LIVE')),
        order_id TEXT NOT NULL,
        order_link_id TEXT NOT NULL UNIQUE,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('Buy', 'Sell')),
        reason TEXT NOT NULL CHECK (reason IN ('ASSET_SWITCH', 'VOL_CAP_TRIM', 'VOL_CAP_ADD', 'CASH_EXIT')),
        market_unit TEXT NOT NULL CHECK (market_unit IN ('quoteCoin', 'baseCoin')),
        is_leverage INTEGER NOT NULL CHECK (is_leverage = 0),
        requested_qty TEXT NOT NULL,
        qty REAL NOT NULL,
        avg_price REAL NOT NULL,
        notional_usd REAL NOT NULL,
        fee REAL NOT NULL,
        fee_currency TEXT NOT NULL,
        filled_at_utc TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_k13f_orders_date ON k13f_orders(rebalance_date);

      CREATE TABLE IF NOT EXISTS k13f_tax_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rebalance_date TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('SHADOW', 'DEMO_LIVE', 'LIVE')),
        order_id TEXT NOT NULL,
        event_type TEXT NOT NULL CHECK (event_type IN ('ACQUISITION', 'DISPOSAL')),
        asset TEXT NOT NULL,
        symbol TEXT NOT NULL,
        reason TEXT NOT NULL CHECK (reason IN ('ASSET_SWITCH', 'VOL_CAP_TRIM', 'VOL_CAP_ADD', 'CASH_EXIT')),
        qty REAL NOT NULL,
        unit_price_usd REAL NOT NULL,
        gross_proceeds_or_cost_usd REAL NOT NULL,
        fee_usd REAL NOT NULL,
        fee_raw REAL NOT NULL,
        fee_currency TEXT NOT NULL,
        acquired_at_utc TEXT NOT NULL,
        disposed_at_utc TEXT,
        holding_days INTEGER,
        taxable_estg_23 INTEGER NOT NULL CHECK (taxable_estg_23 IN (0, 1)),
        fifo_cost_basis_usd REAL,
        realized_gain_loss_usd REAL,
        created_at_utc TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_k13f_tax_ledger_mode_date ON k13f_tax_ledger(mode, rebalance_date);

      CREATE TRIGGER IF NOT EXISTS trg_k13f_tax_ledger_no_update
      BEFORE UPDATE ON k13f_tax_ledger
      BEGIN
        SELECT RAISE(ABORT, 'k13f_tax_ledger is immutable (§ 23 EStG audit protocol)');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_k13f_tax_ledger_no_delete
      BEFORE DELETE ON k13f_tax_ledger
      BEGIN
        SELECT RAISE(ABORT, 'k13f_tax_ledger is immutable (§ 23 EStG audit protocol)');
      END;

      CREATE TABLE IF NOT EXISTS k13f_tax_lots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mode TEXT NOT NULL CHECK (mode IN ('SHADOW', 'DEMO_LIVE', 'LIVE')),
        asset TEXT NOT NULL,
        symbol TEXT NOT NULL,
        order_id TEXT NOT NULL,
        acquired_at_utc TEXT NOT NULL,
        original_qty REAL NOT NULL,
        remaining_qty REAL NOT NULL,
        total_cost_basis_usd REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_k13f_tax_lots_fifo ON k13f_tax_lots(mode, asset, acquired_at_utc, id);

      CREATE TABLE IF NOT EXISTS k13f_state (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at_utc TEXT NOT NULL
      );
    `);
  }

  public close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  // ---------------------------------------------------------------------------
  // Key-Value State (Mode-Scoped HWM & Local Ledger)
  // ---------------------------------------------------------------------------

  private getStateJson<T>(key: string): T | null {
    const row = this.db.prepare('SELECT value_json FROM k13f_state WHERE key = ?').get(key) as
      | { value_json: string }
      | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  private setStateJson(key: string, value: unknown, updatedAtUtc: string): void {
    this.db
      .prepare(
        `INSERT INTO k13f_state (key, value_json, updated_at_utc)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_utc = excluded.updated_at_utc`
      )
      .run(key, JSON.stringify(value), updatedAtUtc);
  }

  public getHwmEquityUsd(mode: K13fMode): number | null {
    const val = this.getStateJson<{ hwmEquityUsd: number }>(`hwm_equity:${mode}`);
    return val && Number.isFinite(val.hwmEquityUsd) && val.hwmEquityUsd > 0 ? val.hwmEquityUsd : null;
  }

  public setHwmEquityUsd(mode: K13fMode, hwmEquityUsd: number, updatedAtUtc: string): void {
    this.setStateJson(`hwm_equity:${mode}`, { hwmEquityUsd }, updatedAtUtc);
  }

  public getLocalLedger(mode: K13fMode, initialShadowUsdt = 700): LocalSpotLedgerState {
    const stored = this.getStateJson<LocalSpotLedgerState>(`ledger_holdings:${mode}`);
    if (
      stored &&
      Number.isFinite(stored.btcQty) &&
      Number.isFinite(stored.goldQty) &&
      Number.isFinite(stored.shadowUsdtBalance)
    ) {
      return stored;
    }
    return {
      btcQty: 0,
      goldQty: 0,
      shadowUsdtBalance: mode === 'SHADOW' ? initialShadowUsdt : 0,
      updatedAtUtc: new Date(0).toISOString(),
    };
  }

  public setLocalLedger(mode: K13fMode, state: LocalSpotLedgerState): void {
    this.setStateJson(`ledger_holdings:${mode}`, state, state.updatedAtUtc);
  }

  // ---------------------------------------------------------------------------
  // Rebalance Records & Atomic Idempotency Lock (Invariant 1)
  // ---------------------------------------------------------------------------

  public getRebalance(rebalanceDate: string): K13fRebalanceRecord | null {
    const row = this.db
      .prepare('SELECT * FROM k13f_rebalances WHERE rebalance_date = ?')
      .get(rebalanceDate) as Record<string, unknown> | undefined;
    return row ? this.mapRebalanceRow(row) : null;
  }

  public getLatestRebalance(mode?: K13fMode): K13fRebalanceRecord | null {
    const row = mode
      ? (this.db
          .prepare('SELECT * FROM k13f_rebalances WHERE mode = ? ORDER BY rebalance_date DESC LIMIT 1')
          .get(mode) as Record<string, unknown> | undefined)
      : (this.db
          .prepare('SELECT * FROM k13f_rebalances ORDER BY rebalance_date DESC LIMIT 1')
          .get() as Record<string, unknown> | undefined);
    return row ? this.mapRebalanceRow(row) : null;
  }

  public listRebalances(limit = 52): K13fRebalanceRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM k13f_rebalances ORDER BY rebalance_date DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRebalanceRow(r));
  }

  /**
   * Atomically acquires the Wednesday idempotency lock via SQLite PRIMARY KEY (`rebalance_date`).
   * Returns `true` if lock acquired; `false` if a record already exists for that `rebalance_date`.
   */
  public tryClaimRebalanceLock(record: K13fRebalanceRecord): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO k13f_rebalances (
          rebalance_date, mode, executed_at_utc, btc_symbol, gold_symbol,
          btc_mom, gold_mom, btc_rv_12w, gold_rv_12w, rv_12w,
          target_asset, target_weight, uta_equity, hwm_equity, drawdown_pct,
          free_usdt, reserved_usdt, status, block_reason,
          reconcile_status, reconcile_max_drift_usd, summary_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.rebalanceDate,
        record.mode,
        record.executedAtUtc,
        record.btcSymbol,
        record.goldSymbol,
        record.btcMom,
        record.goldMom,
        record.btcRv12w,
        record.goldRv12w,
        record.rv12w,
        record.targetAsset,
        record.targetWeight,
        record.utaEquity,
        record.hwmEquity,
        record.drawdownPct,
        record.freeUsdt,
        record.reservedUsdt,
        record.status,
        record.blockReason,
        record.reconcileStatus,
        record.reconcileMaxDriftUsd,
        record.summaryJson
      );
    return Number(res.changes) === 1;
  }

  public finalizeRebalance(params: {
    rebalanceDate: string;
    status: K13fRebalanceStatus;
    blockReason: string | null;
    freeUsdt: number;
    reservedUsdt: number;
    reconcileStatus: K13fReconcileStatus | null;
    reconcileMaxDriftUsd: number | null;
    summaryJson: string | null;
  }): void {
    this.db
      .prepare(
        `UPDATE k13f_rebalances
         SET status = ?,
             block_reason = ?,
             free_usdt = ?,
             reserved_usdt = ?,
             reconcile_status = ?,
             reconcile_max_drift_usd = ?,
             summary_json = ?
         WHERE rebalance_date = ?`
      )
      .run(
        params.status,
        params.blockReason,
        params.freeUsdt,
        params.reservedUsdt,
        params.reconcileStatus,
        params.reconcileMaxDriftUsd,
        params.summaryJson,
        params.rebalanceDate
      );
  }

  private mapRebalanceRow(r: Record<string, unknown>): K13fRebalanceRecord {
    return {
      rebalanceDate: String(r.rebalance_date),
      mode: String(r.mode) as K13fMode,
      executedAtUtc: String(r.executed_at_utc),
      btcSymbol: String(r.btc_symbol),
      goldSymbol: String(r.gold_symbol),
      btcMom: typeof r.btc_mom === 'number' ? r.btc_mom : null,
      goldMom: typeof r.gold_mom === 'number' ? r.gold_mom : null,
      btcRv12w: typeof r.btc_rv_12w === 'number' ? r.btc_rv_12w : null,
      goldRv12w: typeof r.gold_rv_12w === 'number' ? r.gold_rv_12w : null,
      rv12w: typeof r.rv_12w === 'number' ? r.rv_12w : null,
      targetAsset: String(r.target_asset) as K13fRebalanceRecord['targetAsset'],
      targetWeight: Number(r.target_weight),
      utaEquity: Number(r.uta_equity),
      hwmEquity: Number(r.hwm_equity),
      drawdownPct: Number(r.drawdown_pct),
      freeUsdt: Number(r.free_usdt),
      reservedUsdt: Number(r.reserved_usdt),
      status: String(r.status) as K13fRebalanceStatus,
      blockReason: typeof r.block_reason === 'string' ? r.block_reason : null,
      reconcileStatus:
        typeof r.reconcile_status === 'string' ? (r.reconcile_status as K13fReconcileStatus) : null,
      reconcileMaxDriftUsd:
        typeof r.reconcile_max_drift_usd === 'number' ? r.reconcile_max_drift_usd : null,
      summaryJson: typeof r.summary_json === 'string' ? r.summary_json : null,
    };
  }

  // ---------------------------------------------------------------------------
  // Orders & Atomic Immutable § 23 EStG FIFO Tax Ledger Recording
  // ---------------------------------------------------------------------------

  public listOrders(rebalanceDate?: string): StoredOrderRecord[] {
    const rows = rebalanceDate
      ? (this.db
          .prepare('SELECT * FROM k13f_orders WHERE rebalance_date = ? ORDER BY id ASC')
          .all(rebalanceDate) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM k13f_orders ORDER BY id ASC')
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => ({
      id: Number(r.id),
      rebalanceDate: String(r.rebalance_date),
      mode: String(r.mode) as K13fMode,
      orderId: String(r.order_id),
      orderLinkId: String(r.order_link_id),
      symbol: String(r.symbol),
      side: String(r.side) as 'Buy' | 'Sell',
      reason: String(r.reason) as K13fOrderReason,
      marketUnit: String(r.market_unit) as 'quoteCoin' | 'baseCoin',
      isLeverage: 0,
      requestedQty: String(r.requested_qty),
      qty: Number(r.qty),
      avgPrice: Number(r.avg_price),
      notionalUsd: Number(r.notional_usd),
      fee: Number(r.fee),
      feeCurrency: String(r.fee_currency),
      filledAtUtc: String(r.filled_at_utc),
    }));
  }

  public getOpenTaxLots(mode: K13fMode, asset?: string): OpenTaxLot[] {
    const rows = asset
      ? (this.db
          .prepare(
            `SELECT * FROM k13f_tax_lots
             WHERE mode = ? AND asset = ? AND remaining_qty > 1e-12
             ORDER BY acquired_at_utc ASC, id ASC`
          )
          .all(mode, asset) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT * FROM k13f_tax_lots
             WHERE mode = ? AND remaining_qty > 1e-12
             ORDER BY acquired_at_utc ASC, id ASC`
          )
          .all(mode) as Array<Record<string, unknown>>);

    return rows.map((r) => ({
      id: Number(r.id),
      mode: String(r.mode) as K13fMode,
      asset: String(r.asset),
      symbol: String(r.symbol),
      orderId: String(r.order_id),
      acquiredAtUtc: String(r.acquired_at_utc),
      originalQty: Number(r.original_qty),
      remainingQty: Number(r.remaining_qty),
      totalCostBasisUsd: Number(r.total_cost_basis_usd),
    }));
  }

  public listTaxLedgerEntries(filters?: {
    mode?: K13fMode | 'ALL';
    year?: number;
  }): K13fTaxLedgerEntry[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filters?.mode && filters.mode !== 'ALL') {
      clauses.push('mode = ?');
      params.push(filters.mode);
    }
    if (filters?.year !== undefined && Number.isInteger(filters.year)) {
      const prefix = `${filters.year}-`;
      clauses.push('(rebalance_date LIKE ? OR disposed_at_utc LIKE ?)');
      params.push(`${prefix}%`, `${prefix}%`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM k13f_tax_ledger ${where} ORDER BY id ASC`)
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: Number(r.id),
      rebalanceDate: String(r.rebalance_date),
      mode: String(r.mode) as K13fMode,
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
  }

  /**
   * Atomically persists a filled Spot order into `k13f_orders`, updates FIFO `k13f_tax_lots`,
   * and appends immutable German `§ 23 EStG` entries into `k13f_tax_ledger`.
   *
   * Returns the net base asset quantity delta (`+netBoughtQty` for Buy, `-soldQty` for Sell)
   * so the local sidecar ledger stays bit-for-bit aligned with Bybit Spot balances even when
   * Bybit deducts Buy fees in the base coin (`BTC` or `XAUT`).
   */
  public recordExecutedOrderAndTax(params: {
    rebalanceDate: string;
    mode: K13fMode;
    order: ExecutedSpotOrder;
    baseCoin: string;
  }): { netBaseQtyDelta: number; taxEntriesInserted: number } {
    const { rebalanceDate, mode, order, baseCoin } = params;
    const normBaseCoin = baseCoin.toUpperCase();
    const normFeeCurrency = order.feeCurrency.toUpperCase();
    const createdAtUtc = new Date().toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO k13f_orders (
            rebalance_date, mode, order_id, order_link_id, symbol, side, reason,
            market_unit, is_leverage, requested_qty, qty, avg_price, notional_usd,
            fee, fee_currency, filled_at_utc
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          rebalanceDate,
          mode,
          order.orderId,
          order.orderLinkId,
          order.symbol,
          order.side,
          order.reason,
          order.marketUnit,
          0,
          order.requestedQty,
          order.filledBaseQty,
          order.avgPrice,
          order.notionalUsd,
          order.fee,
          order.feeCurrency,
          order.filledAtUtc
        );

      let netBaseQtyDelta = 0;
      let taxEntriesInserted = 0;

      if (order.side === 'Buy') {
        // On Bybit Spot Market Buy, fee is commonly deducted from the received base coin.
        const feeDeductedFromBase = normFeeCurrency === normBaseCoin && order.fee > 0;
        const netReceivedQty = feeDeductedFromBase
          ? Math.max(0, order.filledBaseQty - order.fee)
          : order.filledBaseQty;
        // § 23 EStG Anschaffungskosten:
        // - If fee paid in USDT on top of notional: costBasis = notionalUsd + feeUsd
        // - If fee deducted from received base coin: user spent notionalUsd USDT for netReceivedQty coins -> costBasis = notionalUsd
        const totalAcquisitionCostUsd = feeDeductedFromBase
          ? order.notionalUsd
          : order.notionalUsd + order.feeUsd;

        if (netReceivedQty > 0) {
          this.db
            .prepare(
              `INSERT INTO k13f_tax_lots (
                mode, asset, symbol, order_id, acquired_at_utc,
                original_qty, remaining_qty, total_cost_basis_usd
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              mode,
              normBaseCoin,
              order.symbol,
              order.orderId,
              order.filledAtUtc,
              netReceivedQty,
              netReceivedQty,
              totalAcquisitionCostUsd
            );

          this.db
            .prepare(
              `INSERT INTO k13f_tax_ledger (
                rebalance_date, mode, order_id, event_type, asset, symbol, reason,
                qty, unit_price_usd, gross_proceeds_or_cost_usd, fee_usd, fee_raw, fee_currency,
                acquired_at_utc, disposed_at_utc, holding_days, taxable_estg_23,
                fifo_cost_basis_usd, realized_gain_loss_usd, created_at_utc
              ) VALUES (?, ?, ?, 'ACQUISITION', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?, NULL, ?)`
            )
            .run(
              rebalanceDate,
              mode,
              order.orderId,
              normBaseCoin,
              order.symbol,
              order.reason,
              netReceivedQty,
              order.avgPrice,
              order.notionalUsd,
              order.feeUsd,
              order.fee,
              order.feeCurrency,
              order.filledAtUtc,
              totalAcquisitionCostUsd,
              createdAtUtc
            );
          taxEntriesInserted += 1;
        }
        netBaseQtyDelta = netReceivedQty;
      } else {
        // Sell -> FIFO lot consumption & § 23 EStG disposal rows
        const disposedMs = Date.parse(order.filledAtUtc);
        let remainingToDispose = order.filledBaseQty;
        const openLots = this.getOpenTaxLots(mode, normBaseCoin);

        for (const lot of openLots) {
          if (remainingToDispose <= 1e-12) break;
          const takeQty = Math.min(lot.remainingQty, remainingToDispose);
          const lotFrac = lot.originalQty > 0 ? takeQty / lot.originalQty : 0;
          const lotCostBasisUsd = lot.totalCostBasisUsd * lotFrac;
          const orderFrac = order.filledBaseQty > 0 ? takeQty / order.filledBaseQty : 0;
          const grossProceedsUsd = order.notionalUsd * orderFrac;
          const disposalFeeUsd = order.feeUsd * orderFrac;
          const disposalFeeRaw = order.fee * orderFrac;
          const realizedGainLossUsd = grossProceedsUsd - disposalFeeUsd - lotCostBasisUsd;

          const acquiredMs = Date.parse(lot.acquiredAtUtc);
          const holdingDays =
            Number.isFinite(disposedMs) && Number.isFinite(acquiredMs)
              ? Math.max(0, Math.floor((disposedMs - acquiredMs) / DAY_MS))
              : 0;
          // German § 23 Abs. 1 Satz 1 Nr. 2 EStG: private crypto disposals < 1 year (365 days) are taxable
          const taxableEstg23 = holdingDays < 365 ? 1 : 0;

          const nextRemaining = Math.max(0, lot.remainingQty - takeQty);
          this.db
            .prepare('UPDATE k13f_tax_lots SET remaining_qty = ? WHERE id = ?')
            .run(nextRemaining < 1e-12 ? 0 : nextRemaining, lot.id);

          this.db
            .prepare(
              `INSERT INTO k13f_tax_ledger (
                rebalance_date, mode, order_id, event_type, asset, symbol, reason,
                qty, unit_price_usd, gross_proceeds_or_cost_usd, fee_usd, fee_raw, fee_currency,
                acquired_at_utc, disposed_at_utc, holding_days, taxable_estg_23,
                fifo_cost_basis_usd, realized_gain_loss_usd, created_at_utc
              ) VALUES (?, ?, ?, 'DISPOSAL', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              rebalanceDate,
              mode,
              order.orderId,
              normBaseCoin,
              order.symbol,
              order.reason,
              takeQty,
              order.avgPrice,
              grossProceedsUsd,
              disposalFeeUsd,
              disposalFeeRaw,
              order.feeCurrency,
              lot.acquiredAtUtc,
              order.filledAtUtc,
              holdingDays,
              taxableEstg23,
              lotCostBasisUsd,
              realizedGainLossUsd,
              createdAtUtc
            );
          taxEntriesInserted += 1;
          remainingToDispose -= takeQty;
        }

        // Conservative fallback if selling pre-existing spot coins with no tracked FIFO acquisition lot:
        // records unknown-basis disposal (cost basis = 0, taxable = 1) so no disposal is ever lost.
        if (remainingToDispose > 1e-9) {
          const orderFrac = order.filledBaseQty > 0 ? remainingToDispose / order.filledBaseQty : 1;
          const grossProceedsUsd = order.notionalUsd * orderFrac;
          const disposalFeeUsd = order.feeUsd * orderFrac;
          const disposalFeeRaw = order.fee * orderFrac;

          this.db
            .prepare(
              `INSERT INTO k13f_tax_ledger (
                rebalance_date, mode, order_id, event_type, asset, symbol, reason,
                qty, unit_price_usd, gross_proceeds_or_cost_usd, fee_usd, fee_raw, fee_currency,
                acquired_at_utc, disposed_at_utc, holding_days, taxable_estg_23,
                fifo_cost_basis_usd, realized_gain_loss_usd, created_at_utc
              ) VALUES (?, ?, ?, 'DISPOSAL', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'UNKNOWN_UNTRACKED_LOT', ?, 0, 1, 0, ?, ?)`
            )
            .run(
              rebalanceDate,
              mode,
              order.orderId,
              normBaseCoin,
              order.symbol,
              order.reason,
              remainingToDispose,
              order.avgPrice,
              grossProceedsUsd,
              disposalFeeUsd,
              disposalFeeRaw,
              order.feeCurrency,
              order.filledAtUtc,
              grossProceedsUsd - disposalFeeUsd,
              createdAtUtc
            );
          taxEntriesInserted += 1;
        }

        netBaseQtyDelta = -order.filledBaseQty;
      }

      this.db.exec('COMMIT');
      return { netBaseQtyDelta, taxEntriesInserted };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
