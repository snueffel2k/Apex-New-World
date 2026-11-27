import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  BreadthSnapshot,
  BybitEnvironment,
  ExecutionMode,
  OrderRecord,
  OrderStatus,
  PositionRecord,
  PureSignalV7,
  RuntimeConfig,
} from '../../shared/types.ts';

export interface KillSwitchState {
  halted: boolean;
  reason: string | null;
  updatedAtMs: number;
}

export class SqliteStoreV7 {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;

  constructor(dbPath = 'data/apex_v7.sqlite') {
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
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      PRAGMA wal_autocheckpoint = 1000;
      PRAGMA journal_size_limit = 33554432;
      PRAGMA cache_size = -16384;
    `);
  }

  private ensureColumnExists(table: string, column: string, definitionSql: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table});`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definitionSql};`);
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS signals (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('LONG', 'SHORT')),
        setup_name TEXT NOT NULL,
        entry_ts_ms INTEGER NOT NULL,
        entry_price REAL NOT NULL,
        swing16_sl_price REAL NOT NULL,
        sl_dist_pct REAL NOT NULL,
        wt1 REAL NOT NULL,
        htf_trend TEXT NOT NULL,
        volume_30d_usd REAL NOT NULL,
        passes_e1_pure INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_signals_entry_ts ON signals(entry_ts_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_signals_symbol_ts ON signals(symbol, entry_ts_ms DESC);

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        order_link_id TEXT NOT NULL UNIQUE,
        bybit_order_id TEXT,
        signal_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('LONG', 'SHORT')),
        qty REAL NOT NULL CHECK (qty > 0),
        limit_price REAL NOT NULL CHECK (limit_price > 0),
        sl_price REAL NOT NULL CHECK (sl_price > 0),
        trailing_stop_dist REAL NOT NULL CHECK (trailing_stop_dist >= 0),
        activation_price REAL NOT NULL CHECK (activation_price > 0),
        risk_usd REAL NOT NULL CHECK (risk_usd > 0),
        sl_dist_pct REAL NOT NULL CHECK (sl_dist_pct > 0),
        mode TEXT NOT NULL CHECK (mode IN ('SHADOW', 'AUTO_LIVE')),
        bybit_env TEXT NOT NULL DEFAULT 'ALL',
        status TEXT NOT NULL CHECK (status IN ('PENDING_LIMIT', 'FILLED', 'CANCELLED', 'REJECTED', 'EXPIRED')),
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        filled_at_ms INTEGER,
        fill_price REAL,
        cancel_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
      CREATE INDEX IF NOT EXISTS idx_orders_symbol ON orders(symbol);
      CREATE INDEX IF NOT EXISTS idx_orders_mode_status ON orders(mode, status);

      CREATE TABLE IF NOT EXISTS positions (
        id TEXT PRIMARY KEY,
        order_link_id TEXT NOT NULL UNIQUE,
        signal_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('LONG', 'SHORT')),
        qty REAL NOT NULL CHECK (qty > 0),
        entry_price REAL NOT NULL CHECK (entry_price > 0),
        sl_price REAL NOT NULL CHECK (sl_price > 0),
        trailing_stop_dist REAL NOT NULL CHECK (trailing_stop_dist >= 0),
        activation_price REAL NOT NULL CHECK (activation_price > 0),
        risk_usd REAL NOT NULL CHECK (risk_usd > 0),
        sl_dist_pct REAL NOT NULL CHECK (sl_dist_pct > 0),
        leverage REAL NOT NULL CHECK (leverage >= 1),
        margin_mode TEXT NOT NULL CHECK (margin_mode = 'ISOLATED_MARGIN'),
        mode TEXT NOT NULL CHECK (mode IN ('SHADOW', 'AUTO_LIVE')),
        bybit_env TEXT NOT NULL DEFAULT 'ALL',
        status TEXT NOT NULL CHECK (status IN ('OPEN', 'CLOSED')),
        opened_at_ms INTEGER NOT NULL,
        closed_at_ms INTEGER,
        exit_price REAL,
        realised_pnl_usd REAL,
        fees_usd REAL NOT NULL DEFAULT 0,
        funding_usd REAL NOT NULL DEFAULT 0,
        true_r REAL,
        close_reason TEXT,
        hardware_stop_verified INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_positions_status ON positions(status);
      CREATE INDEX IF NOT EXISTS idx_positions_closed_at ON positions(closed_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_positions_mode_status ON positions(mode, status);

      CREATE TABLE IF NOT EXISTS breadth (
        timestamp_ms INTEGER PRIMARY KEY,
        mode TEXT NOT NULL,
        all40_bull_share REAL NOT NULL,
        maj10_bull_share REAL NOT NULL,
        snapshot_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
    `);

    // Idempotent column migration for existing SQLite databases created prior to bybit_env isolation
    this.ensureColumnExists('orders', 'bybit_env', "TEXT NOT NULL DEFAULT 'ALL'");
    this.ensureColumnExists('positions', 'bybit_env', "TEXT NOT NULL DEFAULT 'ALL'");
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_orders_mode_env_status ON orders(mode, bybit_env, status);
      CREATE INDEX IF NOT EXISTS idx_positions_mode_env_status ON positions(mode, bybit_env, status);
    `);
  }

  private normalizeEnvScope(mode?: ExecutionMode, bybitEnv?: BybitEnvironment): string | undefined {
    if (mode === 'SHADOW') return undefined;
    if (!bybitEnv) return undefined;
    return bybitEnv;
  }

  public getPragmaStatus(): { journalMode: string; busyTimeout: number } {
    const jm = this.db.prepare('PRAGMA journal_mode;').get() as { journal_mode: string };
    const bt = this.db.prepare('PRAGMA busy_timeout;').get() as { timeout: number };
    return {
      journalMode: String(jm?.journal_mode ?? ''),
      busyTimeout: Number(bt?.timeout ?? 0),
    };
  }

  public runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  public upsertSignal(signal: PureSignalV7, createdAtMs = Date.now()): void {
    const stmt = this.db.prepare(`
      INSERT INTO signals (
        id, symbol, action, setup_name, entry_ts_ms, entry_price,
        swing16_sl_price, sl_dist_pct, wt1, htf_trend, volume_30d_usd,
        passes_e1_pure, payload_json, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        swing16_sl_price = excluded.swing16_sl_price,
        sl_dist_pct = excluded.sl_dist_pct,
        wt1 = excluded.wt1,
        htf_trend = excluded.htf_trend,
        volume_30d_usd = excluded.volume_30d_usd,
        passes_e1_pure = excluded.passes_e1_pure,
        payload_json = excluded.payload_json
    `);
    stmt.run(
      signal.id,
      signal.symbol,
      signal.action,
      signal.setupName,
      signal.entryTsMs,
      signal.entryPrice,
      signal.swing16SlPrice,
      signal.slDistPct,
      signal.wt1,
      signal.htfTrend,
      signal.volume30dUsd,
      signal.passesE1Pure ? 1 : 0,
      JSON.stringify(signal),
      createdAtMs
    );
  }

  public upsertSignalsBatch(signals: readonly PureSignalV7[], createdAtMs = Date.now()): void {
    if (signals.length === 0) return;
    this.runInTransaction(() => {
      for (const sig of signals) {
        this.upsertSignal(sig, createdAtMs);
      }
    });
  }

  public getRecentSignals(
    limit = 100,
    passesFilter: 'PASSED' | 'REJECTED' | 'ALL' = 'ALL'
  ): PureSignalV7[] {
    const sql =
      passesFilter === 'PASSED'
        ? 'SELECT payload_json FROM signals WHERE passes_e1_pure = 1 ORDER BY entry_ts_ms DESC, created_at_ms DESC LIMIT ?'
        : passesFilter === 'REJECTED'
          ? 'SELECT payload_json FROM signals WHERE passes_e1_pure = 0 ORDER BY entry_ts_ms DESC, created_at_ms DESC LIMIT ?'
          : 'SELECT payload_json FROM signals ORDER BY entry_ts_ms DESC, created_at_ms DESC LIMIT ?';
    const rows = this.db.prepare(sql).all(limit) as Array<{ payload_json: string }>;
    return rows.map((row) => JSON.parse(row.payload_json) as PureSignalV7);
  }

  public insertOrder(order: OrderRecord): void {
    if (!Number.isFinite(order.riskUsd) || order.riskUsd <= 0) {
      throw new Error(`Order ${order.id} rejected: riskUsd must be > 0 (got ${order.riskUsd})`);
    }
    if (!Number.isFinite(order.qty) || order.qty <= 0) {
      throw new Error(`Order ${order.id} rejected: qty must be > 0 (got ${order.qty})`);
    }
    if (!order.orderLinkId.startsWith('v7-') || order.orderLinkId.length > 36) {
      throw new Error(`Order ${order.id} rejected: invalid v7 orderLinkId "${order.orderLinkId}"`);
    }

    const envCol = order.mode === 'SHADOW' ? 'ALL' : (order.bybitEnv ?? 'ALL');
    const stmt = this.db.prepare(`
      INSERT INTO orders (
        id, order_link_id, bybit_order_id, signal_id, symbol, side,
        qty, limit_price, sl_price, trailing_stop_dist, activation_price,
        risk_usd, sl_dist_pct, mode, bybit_env, status, created_at_ms, updated_at_ms,
        filled_at_ms, fill_price, cancel_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      order.id,
      order.orderLinkId,
      order.bybitOrderId,
      order.signalId,
      order.symbol,
      order.side,
      order.qty,
      order.limitPrice,
      order.slPrice,
      order.trailingStopDist,
      order.activationPrice,
      order.riskUsd,
      order.slDistPct,
      order.mode,
      envCol,
      order.status,
      order.createdAtMs,
      order.updatedAtMs,
      order.filledAtMs,
      order.fillPrice,
      order.cancelReason
    );
  }

  public updateOrderStatus(params: {
    orderLinkId: string;
    status: OrderStatus;
    updatedAtMs: number;
    bybitOrderId?: string | null;
    filledAtMs?: number | null;
    fillPrice?: number | null;
    cancelReason?: string | null;
  }): void {
    const stmt = this.db.prepare(`
      UPDATE orders
      SET status = ?,
          updated_at_ms = ?,
          bybit_order_id = COALESCE(?, bybit_order_id),
          filled_at_ms = COALESCE(?, filled_at_ms),
          fill_price = COALESCE(?, fill_price),
          cancel_reason = COALESCE(?, cancel_reason)
      WHERE order_link_id = ?
    `);
    stmt.run(
      params.status,
      params.updatedAtMs,
      params.bybitOrderId ?? null,
      params.filledAtMs ?? null,
      params.fillPrice ?? null,
      params.cancelReason ?? null,
      params.orderLinkId
    );
  }

  public fillOrderAndInsertPosition(params: {
    orderLinkId: string;
    updatedAtMs: number;
    filledAtMs: number;
    fillPrice: number;
    bybitOrderId?: string | null;
    position: PositionRecord;
  }): void {
    this.runInTransaction(() => {
      this.updateOrderStatus({
        orderLinkId: params.orderLinkId,
        status: 'FILLED',
        updatedAtMs: params.updatedAtMs,
        bybitOrderId: params.bybitOrderId,
        filledAtMs: params.filledAtMs,
        fillPrice: params.fillPrice,
      });
      this.insertPosition(params.position);
    });
  }

  private mapOrderRow(row: Record<string, unknown>): OrderRecord {
    const rawEnv = typeof row.bybit_env === 'string' ? row.bybit_env : 'ALL';
    const bybitEnv: OrderRecord['bybitEnv'] =
      rawEnv === 'DEMO' || rawEnv === 'TESTNET' || rawEnv === 'MAINNET' ? rawEnv : 'ALL';
    return {
      id: String(row.id),
      orderLinkId: String(row.order_link_id),
      bybitOrderId: row.bybit_order_id === null ? null : String(row.bybit_order_id),
      signalId: String(row.signal_id),
      symbol: String(row.symbol),
      side: row.side as OrderRecord['side'],
      qty: Number(row.qty),
      limitPrice: Number(row.limit_price),
      slPrice: Number(row.sl_price),
      trailingStopDist: Number(row.trailing_stop_dist),
      activationPrice: Number(row.activation_price),
      riskUsd: Number(row.risk_usd),
      slDistPct: Number(row.sl_dist_pct),
      mode: row.mode as ExecutionMode,
      bybitEnv,
      status: row.status as OrderStatus,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
      filledAtMs: row.filled_at_ms === null ? null : Number(row.filled_at_ms),
      fillPrice: row.fill_price === null ? null : Number(row.fill_price),
      cancelReason: row.cancel_reason === null ? null : String(row.cancel_reason),
    };
  }

  public getOrderByLinkId(orderLinkId: string): OrderRecord | null {
    const row = this.db
      .prepare('SELECT * FROM orders WHERE order_link_id = ?')
      .get(orderLinkId) as Record<string, unknown> | undefined;
    return row ? this.mapOrderRow(row) : null;
  }

  public getOrderBySignalId(
    signalId: string,
    mode?: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): OrderRecord | null {
    const envScope = this.normalizeEnvScope(mode, bybitEnv);
    let row: Record<string, unknown> | undefined;
    if (mode && envScope) {
      row = this.db
        .prepare(
          "SELECT * FROM orders WHERE signal_id = ? AND mode = ? AND (bybit_env = ? OR bybit_env = 'ALL') ORDER BY created_at_ms DESC LIMIT 1"
        )
        .get(signalId, mode, envScope) as Record<string, unknown> | undefined;
    } else if (mode) {
      row = this.db
        .prepare(
          'SELECT * FROM orders WHERE signal_id = ? AND mode = ? ORDER BY created_at_ms DESC LIMIT 1'
        )
        .get(signalId, mode) as Record<string, unknown> | undefined;
    } else {
      row = this.db
        .prepare('SELECT * FROM orders WHERE signal_id = ? ORDER BY created_at_ms DESC LIMIT 1')
        .get(signalId) as Record<string, unknown> | undefined;
    }
    return row ? this.mapOrderRow(row) : null;
  }

  public getPendingOrders(mode?: ExecutionMode, bybitEnv?: BybitEnvironment): OrderRecord[] {
    const envScope = this.normalizeEnvScope(mode, bybitEnv);
    let rows: Array<Record<string, unknown>>;
    if (mode && envScope) {
      rows = this.db
        .prepare(
          "SELECT * FROM orders WHERE status = 'PENDING_LIMIT' AND mode = ? AND (bybit_env = ? OR bybit_env = 'ALL') ORDER BY created_at_ms ASC"
        )
        .all(mode, envScope) as Array<Record<string, unknown>>;
    } else if (mode) {
      rows = this.db
        .prepare("SELECT * FROM orders WHERE status = 'PENDING_LIMIT' AND mode = ? ORDER BY created_at_ms ASC")
        .all(mode) as Array<Record<string, unknown>>;
    } else {
      rows = this.db
        .prepare("SELECT * FROM orders WHERE status = 'PENDING_LIMIT' ORDER BY created_at_ms ASC")
        .all() as Array<Record<string, unknown>>;
    }
    return rows.map((r) => this.mapOrderRow(r));
  }

  public getRecentOrders(
    limit = 50,
    mode?: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): OrderRecord[] {
    const envScope = this.normalizeEnvScope(mode, bybitEnv);
    let rows: Array<Record<string, unknown>>;
    if (mode && envScope) {
      rows = this.db
        .prepare(
          "SELECT * FROM orders WHERE mode = ? AND (bybit_env = ? OR bybit_env = 'ALL') ORDER BY created_at_ms DESC LIMIT ?"
        )
        .all(mode, envScope, limit) as Array<Record<string, unknown>>;
    } else if (mode) {
      rows = this.db
        .prepare('SELECT * FROM orders WHERE mode = ? ORDER BY created_at_ms DESC LIMIT ?')
        .all(mode, limit) as Array<Record<string, unknown>>;
    } else {
      rows = this.db
        .prepare('SELECT * FROM orders ORDER BY created_at_ms DESC LIMIT ?')
        .all(limit) as Array<Record<string, unknown>>;
    }
    return rows.map((r) => this.mapOrderRow(r));
  }

  public insertPosition(position: PositionRecord): void {
    if (!Number.isFinite(position.riskUsd) || position.riskUsd <= 0) {
      throw new Error(`Position ${position.id} rejected: riskUsd must be > 0 (got ${position.riskUsd})`);
    }
    if (!Number.isFinite(position.qty) || position.qty <= 0) {
      throw new Error(`Position ${position.id} rejected: qty must be > 0 (got ${position.qty})`);
    }
    if (position.marginMode !== 'ISOLATED_MARGIN') {
      throw new Error(`Position ${position.id} rejected: marginMode must be ISOLATED_MARGIN`);
    }

    const envCol = position.mode === 'SHADOW' ? 'ALL' : (position.bybitEnv ?? 'ALL');
    const stmt = this.db.prepare(`
      INSERT INTO positions (
        id, order_link_id, signal_id, symbol, side, qty, entry_price, sl_price,
        trailing_stop_dist, activation_price, risk_usd, sl_dist_pct, leverage,
        margin_mode, mode, bybit_env, status, opened_at_ms, closed_at_ms, exit_price,
        realised_pnl_usd, fees_usd, funding_usd, true_r, close_reason,
        hardware_stop_verified
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      position.id,
      position.orderLinkId,
      position.signalId,
      position.symbol,
      position.side,
      position.qty,
      position.entryPrice,
      position.slPrice,
      position.trailingStopDist,
      position.activationPrice,
      position.riskUsd,
      position.slDistPct,
      position.leverage,
      position.marginMode,
      position.mode,
      envCol,
      position.status,
      position.openedAtMs,
      position.closedAtMs,
      position.exitPrice,
      position.realisedPnlUsd,
      position.feesUsd,
      position.fundingUsd,
      position.trueR,
      position.closeReason,
      position.hardwareStopVerified ? 1 : 0
    );
  }

  public markHardwareStopVerified(positionId: string, verified: boolean): void {
    this.db
      .prepare('UPDATE positions SET hardware_stop_verified = ? WHERE id = ?')
      .run(verified ? 1 : 0, positionId);
  }

  public updatePositionSlPrice(positionId: string, newSlPrice: number): void {
    if (!Number.isFinite(newSlPrice) || newSlPrice <= 0) return;
    this.db
      .prepare('UPDATE positions SET sl_price = ? WHERE id = ?')
      .run(newSlPrice, positionId);
  }

  public closePosition(params: {
    id: string;
    closedAtMs: number;
    exitPrice: number;
    realisedPnlUsd: number;
    feesUsd: number;
    fundingUsd: number;
    trueR: number;
    closeReason: string;
  }): void {
    if (!Number.isFinite(params.trueR)) {
      throw new Error(`closePosition ${params.id} rejected: trueR must be finite`);
    }
    const stmt = this.db.prepare(`
      UPDATE positions
      SET status = 'CLOSED',
          closed_at_ms = ?,
          exit_price = ?,
          realised_pnl_usd = ?,
          fees_usd = ?,
          funding_usd = ?,
          true_r = ?,
          close_reason = ?
      WHERE id = ?
    `);
    stmt.run(
      params.closedAtMs,
      params.exitPrice,
      params.realisedPnlUsd,
      params.feesUsd,
      params.fundingUsd,
      params.trueR,
      params.closeReason,
      params.id
    );
  }

  private mapPositionRow(row: Record<string, unknown>): PositionRecord {
    const rawEnv = typeof row.bybit_env === 'string' ? row.bybit_env : 'ALL';
    const bybitEnv: PositionRecord['bybitEnv'] =
      rawEnv === 'DEMO' || rawEnv === 'TESTNET' || rawEnv === 'MAINNET' ? rawEnv : 'ALL';
    return {
      id: String(row.id),
      orderLinkId: String(row.order_link_id),
      signalId: String(row.signal_id),
      symbol: String(row.symbol),
      side: row.side as PositionRecord['side'],
      qty: Number(row.qty),
      entryPrice: Number(row.entry_price),
      slPrice: Number(row.sl_price),
      trailingStopDist: Number(row.trailing_stop_dist),
      activationPrice: Number(row.activation_price),
      riskUsd: Number(row.risk_usd),
      slDistPct: Number(row.sl_dist_pct),
      leverage: Number(row.leverage),
      marginMode: 'ISOLATED_MARGIN',
      mode: row.mode as ExecutionMode,
      bybitEnv,
      status: row.status as PositionRecord['status'],
      openedAtMs: Number(row.opened_at_ms),
      closedAtMs: row.closed_at_ms === null ? null : Number(row.closed_at_ms),
      exitPrice: row.exit_price === null ? null : Number(row.exit_price),
      realisedPnlUsd: row.realised_pnl_usd === null ? null : Number(row.realised_pnl_usd),
      feesUsd: Number(row.fees_usd),
      fundingUsd: Number(row.funding_usd),
      trueR: row.true_r === null ? null : Number(row.true_r),
      closeReason: row.close_reason === null ? null : String(row.close_reason),
      hardwareStopVerified: Number(row.hardware_stop_verified) === 1,
    };
  }

  public getOpenPositions(mode?: ExecutionMode, bybitEnv?: BybitEnvironment): PositionRecord[] {
    const envScope = this.normalizeEnvScope(mode, bybitEnv);
    let rows: Array<Record<string, unknown>>;
    if (mode && envScope) {
      rows = this.db
        .prepare(
          "SELECT * FROM positions WHERE status = 'OPEN' AND mode = ? AND (bybit_env = ? OR bybit_env = 'ALL') ORDER BY opened_at_ms ASC"
        )
        .all(mode, envScope) as Array<Record<string, unknown>>;
    } else if (mode) {
      rows = this.db
        .prepare("SELECT * FROM positions WHERE status = 'OPEN' AND mode = ? ORDER BY opened_at_ms ASC")
        .all(mode) as Array<Record<string, unknown>>;
    } else {
      rows = this.db
        .prepare("SELECT * FROM positions WHERE status = 'OPEN' ORDER BY opened_at_ms ASC")
        .all() as Array<Record<string, unknown>>;
    }
    return rows.map((r) => this.mapPositionRow(r));
  }

  public getClosedPositions(
    limit = 100,
    mode?: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): PositionRecord[] {
    const envScope = this.normalizeEnvScope(mode, bybitEnv);
    let rows: Array<Record<string, unknown>>;
    if (mode && envScope) {
      rows = this.db
        .prepare(
          "SELECT * FROM positions WHERE status = 'CLOSED' AND mode = ? AND (bybit_env = ? OR bybit_env = 'ALL') ORDER BY closed_at_ms DESC LIMIT ?"
        )
        .all(mode, envScope, limit) as Array<Record<string, unknown>>;
    } else if (mode) {
      rows = this.db
        .prepare("SELECT * FROM positions WHERE status = 'CLOSED' AND mode = ? ORDER BY closed_at_ms DESC LIMIT ?")
        .all(mode, limit) as Array<Record<string, unknown>>;
    } else {
      rows = this.db
        .prepare("SELECT * FROM positions WHERE status = 'CLOSED' ORDER BY closed_at_ms DESC LIMIT ?")
        .all(limit) as Array<Record<string, unknown>>;
    }
    return rows.map((r) => this.mapPositionRow(r));
  }

  public getClosedPositionsSince(
    sinceMs: number,
    mode?: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): PositionRecord[] {
    const envScope = this.normalizeEnvScope(mode, bybitEnv);
    let rows: Array<Record<string, unknown>>;
    if (mode && envScope) {
      rows = this.db
        .prepare(
          "SELECT * FROM positions WHERE status = 'CLOSED' AND mode = ? AND (bybit_env = ? OR bybit_env = 'ALL') AND closed_at_ms >= ? ORDER BY closed_at_ms ASC"
        )
        .all(mode, envScope, sinceMs) as Array<Record<string, unknown>>;
    } else if (mode) {
      rows = this.db
        .prepare("SELECT * FROM positions WHERE status = 'CLOSED' AND mode = ? AND closed_at_ms >= ? ORDER BY closed_at_ms ASC")
        .all(mode, sinceMs) as Array<Record<string, unknown>>;
    } else {
      rows = this.db
        .prepare("SELECT * FROM positions WHERE status = 'CLOSED' AND closed_at_ms >= ? ORDER BY closed_at_ms ASC")
        .all(sinceMs) as Array<Record<string, unknown>>;
    }
    return rows.map((r) => this.mapPositionRow(r));
  }

  public saveBreadthSnapshot(snapshot: BreadthSnapshot): void {
    const stmt = this.db.prepare(`
      INSERT INTO breadth (timestamp_ms, mode, all40_bull_share, maj10_bull_share, snapshot_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(timestamp_ms) DO UPDATE SET
        mode = excluded.mode,
        all40_bull_share = excluded.all40_bull_share,
        maj10_bull_share = excluded.maj10_bull_share,
        snapshot_json = excluded.snapshot_json
    `);
    stmt.run(
      snapshot.timestampMs,
      snapshot.mode,
      snapshot.all40BullShare,
      snapshot.maj10BullShare,
      JSON.stringify(snapshot)
    );
  }

  public getLatestBreadthSnapshot(): BreadthSnapshot | null {
    const row = this.db
      .prepare('SELECT snapshot_json FROM breadth ORDER BY timestamp_ms DESC LIMIT 1')
      .get() as { snapshot_json: string } | undefined;
    return row ? (JSON.parse(row.snapshot_json) as BreadthSnapshot) : null;
  }

  public setKv(key: string, value: unknown, updatedAtMs = Date.now()): void {
    const stmt = this.db.prepare(`
      INSERT INTO kv (key, value, updated_at_ms)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at_ms = excluded.updated_at_ms
    `);
    stmt.run(key, JSON.stringify(value), updatedAtMs);
  }

  public getKv<T>(key: string): T | null {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : null;
  }

  private peakEquityKey(mode?: ExecutionMode, bybitEnv?: BybitEnvironment): string {
    if (mode === 'AUTO_LIVE') {
      return bybitEnv ? `peak_equity_usd_live_${bybitEnv}` : 'peak_equity_usd_live';
    }
    if (mode === 'SHADOW') return 'peak_equity_usd_shadow';
    return 'peak_equity_usd';
  }

  public getPeakEquityUsd(mode?: ExecutionMode, bybitEnv?: BybitEnvironment): number | null {
    const primary = this.getKv<number>(this.peakEquityKey(mode, bybitEnv));
    if (primary !== null) return primary;
    if (mode === 'AUTO_LIVE' && bybitEnv) {
      return null; // Never fall back across DEMO/TESTNET/MAINNET boundaries!
    }
    return null;
  }

  public setPeakEquityUsd(
    equityUsd: number,
    mode?: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): void {
    if (!Number.isFinite(equityUsd) || equityUsd <= 0) return;
    const key = this.peakEquityKey(mode, bybitEnv);
    const prev = this.getKv<number>(key);
    if (prev === null || equityUsd > prev) {
      this.setKv(key, equityUsd);
    }
  }

  public resetPeakEquityUsd(
    equityUsd?: number | null,
    mode?: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): void {
    const key = this.peakEquityKey(mode, bybitEnv);
    if (typeof equityUsd === 'number' && Number.isFinite(equityUsd) && equityUsd > 0) {
      this.setKv(key, equityUsd);
      return;
    }
    this.db.prepare('DELETE FROM kv WHERE key = ?').run(key);
  }

  private cbResetKey(mode?: ExecutionMode, bybitEnv?: BybitEnvironment): string {
    if (mode === 'AUTO_LIVE') {
      return bybitEnv ? `cb_reset_at_ms_live_${bybitEnv}` : 'cb_reset_at_ms_live';
    }
    return 'cb_reset_at_ms_shadow';
  }

  public getCircuitBreakerResetAtMs(
    mode?: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): number | null {
    return this.getKv<number>(this.cbResetKey(mode, bybitEnv));
  }

  public setCircuitBreakerResetAtMs(
    resetAtMs: number | null,
    mode?: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): void {
    const key = this.cbResetKey(mode, bybitEnv);
    if (resetAtMs === null) {
      this.db.prepare('DELETE FROM kv WHERE key = ?').run(key);
      return;
    }
    this.setKv(key, resetAtMs, resetAtMs);
  }

  private killSwitchKey(mode?: ExecutionMode, bybitEnv?: BybitEnvironment): string {
    if (mode === 'AUTO_LIVE' && bybitEnv) return `kill_switch_live_${bybitEnv}`;
    if (mode === 'SHADOW') return 'kill_switch_shadow';
    return 'kill_switch';
  }

  public getKillSwitchState(mode?: ExecutionMode, bybitEnv?: BybitEnvironment): KillSwitchState {
    // Manual emergency kill-switch (`kill_switch`) halts everything; mode/env SAFE-04 halts only its own scope!
    const globalKs = this.getKv<KillSwitchState>('kill_switch');
    if (globalKs?.halted) {
      return globalKs;
    }
    if (mode) {
      const scopedKs = this.getKv<KillSwitchState>(this.killSwitchKey(mode, bybitEnv));
      if (scopedKs) return scopedKs;
    }
    return (
      globalKs ?? {
        halted: false,
        reason: null,
        updatedAtMs: 0,
      }
    );
  }

  public setKillSwitchState(
    halted: boolean,
    reason: string | null,
    updatedAtMs = Date.now(),
    scope?: { mode?: ExecutionMode; bybitEnv?: BybitEnvironment }
  ): void {
    const state: KillSwitchState = { halted, reason, updatedAtMs };
    if (scope?.mode) {
      this.setKv(this.killSwitchKey(scope.mode, scope.bybitEnv), state, updatedAtMs);
      if (!halted) {
        // Also clear global manual halt when explicitly unlocking
        const globalKs = this.getKv<KillSwitchState>('kill_switch');
        if (globalKs?.halted) {
          this.setKv('kill_switch', state, updatedAtMs);
        }
      }
      return;
    }
    this.setKv('kill_switch', state, updatedAtMs);
    if (!halted) {
      // Unlocking manual global kill-switch also clears scoped halts cleanly
      for (const env of ['DEMO', 'TESTNET', 'MAINNET'] as const) {
        const k = `kill_switch_live_${env}`;
        if (this.getKv<KillSwitchState>(k)?.halted) {
          this.setKv(k, state, updatedAtMs);
        }
      }
      if (this.getKv<KillSwitchState>('kill_switch_shadow')?.halted) {
        this.setKv('kill_switch_shadow', state, updatedAtMs);
      }
    }
  }

  public getOrderOutcomesStats(
    mode?: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): { filled: number; expired: number; cancelled: number } {
    const envScope = this.normalizeEnvScope(mode, bybitEnv);
    const rows =
      mode && envScope
        ? (this.db
            .prepare(
              "SELECT status, COUNT(*) as cnt FROM orders WHERE mode = ? AND (bybit_env = ? OR bybit_env = 'ALL') GROUP BY status"
            )
            .all(mode, envScope) as Array<{ status: string; cnt: number }>)
        : mode
          ? (this.db
              .prepare('SELECT status, COUNT(*) as cnt FROM orders WHERE mode = ? GROUP BY status')
              .all(mode) as Array<{ status: string; cnt: number }>)
          : (this.db
              .prepare('SELECT status, COUNT(*) as cnt FROM orders GROUP BY status')
              .all() as Array<{ status: string; cnt: number }>);

    let filled = 0;
    let expired = 0;
    let cancelled = 0;
    for (const r of rows) {
      if (r.status === 'FILLED') filled += Number(r.cnt);
      else if (r.status === 'EXPIRED') expired += Number(r.cnt);
      else if (r.status === 'CANCELLED' || r.status === 'REJECTED') cancelled += Number(r.cnt);
    }
    return { filled, expired, cancelled };
  }

  public getRuntimeConfigOverrides(): Partial<RuntimeConfig> | null {
    return this.getKv<Partial<RuntimeConfig>>('runtime_config_overrides');
  }

  public saveRuntimeConfigOverrides(overrides: Partial<RuntimeConfig>): void {
    this.setKv('runtime_config_overrides', overrides);
  }

  public close(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Ignore checkpoint errors on read-only or closed handles
    }
    this.db.close();
  }
}
