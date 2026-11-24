import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  BreadthSnapshot,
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
      PRAGMA foreign_keys = ON;
    `);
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
        status TEXT NOT NULL CHECK (status IN ('PENDING_LIMIT', 'FILLED', 'CANCELLED', 'REJECTED', 'EXPIRED')),
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        filled_at_ms INTEGER,
        fill_price REAL,
        cancel_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
      CREATE INDEX IF NOT EXISTS idx_orders_symbol ON orders(symbol);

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
  }

  public getPragmaStatus(): { journalMode: string; foreignKeys: number; busyTimeout: number } {
    const jm = this.db.prepare('PRAGMA journal_mode;').get() as { journal_mode: string };
    const fk = this.db.prepare('PRAGMA foreign_keys;').get() as { foreign_keys: number };
    const bt = this.db.prepare('PRAGMA busy_timeout;').get() as { timeout: number };
    return {
      journalMode: String(jm?.journal_mode ?? ''),
      foreignKeys: Number(fk?.foreign_keys ?? 0),
      busyTimeout: Number(bt?.timeout ?? 0),
    };
  }

  public upsertSignal(signal: PureSignalV7, createdAtMs = Date.now()): void {
    const stmt = this.db.prepare(`
      INSERT INTO signals (
        id, symbol, action, setup_name, entry_ts_ms, entry_price,
        swing16_sl_price, sl_dist_pct, wt1, htf_trend, volume_30d_usd,
        passes_e1_pure, payload_json, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        payload_json = excluded.payload_json,
        passes_e1_pure = excluded.passes_e1_pure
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

  public getRecentSignals(limit = 100): PureSignalV7[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM signals ORDER BY entry_ts_ms DESC, created_at_ms DESC LIMIT ?')
      .all(limit) as Array<{ payload_json: string }>;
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

    const stmt = this.db.prepare(`
      INSERT INTO orders (
        id, order_link_id, bybit_order_id, signal_id, symbol, side,
        qty, limit_price, sl_price, trailing_stop_dist, activation_price,
        risk_usd, sl_dist_pct, mode, status, created_at_ms, updated_at_ms,
        filled_at_ms, fill_price, cancel_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

  private mapOrderRow(row: Record<string, unknown>): OrderRecord {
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

  public getPendingOrders(): OrderRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM orders WHERE status = 'PENDING_LIMIT' ORDER BY created_at_ms ASC")
      .all() as Array<Record<string, unknown>>;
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

    const stmt = this.db.prepare(`
      INSERT INTO positions (
        id, order_link_id, signal_id, symbol, side, qty, entry_price, sl_price,
        trailing_stop_dist, activation_price, risk_usd, sl_dist_pct, leverage,
        margin_mode, mode, status, opened_at_ms, closed_at_ms, exit_price,
        realised_pnl_usd, fees_usd, funding_usd, true_r, close_reason,
        hardware_stop_verified
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

  public getOpenPositions(): PositionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM positions WHERE status = 'OPEN' ORDER BY opened_at_ms ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPositionRow(r));
  }

  public getClosedPositions(limit = 100): PositionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM positions WHERE status = 'CLOSED' ORDER BY closed_at_ms DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPositionRow(r));
  }

  public getClosedPositionsSince(sinceMs: number): PositionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM positions WHERE status = 'CLOSED' AND closed_at_ms >= ? ORDER BY closed_at_ms ASC")
      .all(sinceMs) as Array<Record<string, unknown>>;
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

  public getPeakEquityUsd(): number | null {
    return this.getKv<number>('peak_equity_usd');
  }

  public setPeakEquityUsd(equityUsd: number): void {
    if (!Number.isFinite(equityUsd) || equityUsd <= 0) return;
    const prev = this.getPeakEquityUsd();
    if (prev === null || equityUsd > prev) {
      this.setKv('peak_equity_usd', equityUsd);
    }
  }

  public resetPeakEquityUsd(equityUsd?: number | null): void {
    if (typeof equityUsd === 'number' && Number.isFinite(equityUsd) && equityUsd > 0) {
      this.setKv('peak_equity_usd', equityUsd);
      return;
    }
    this.db.prepare('DELETE FROM kv WHERE key = ?').run('peak_equity_usd');
  }

  public getKillSwitchState(): KillSwitchState {
    return (
      this.getKv<KillSwitchState>('kill_switch') ?? {
        halted: false,
        reason: null,
        updatedAtMs: 0,
      }
    );
  }

  public setKillSwitchState(halted: boolean, reason: string | null, updatedAtMs = Date.now()): void {
    this.setKv('kill_switch', { halted, reason, updatedAtMs } satisfies KillSwitchState, updatedAtMs);
  }

  public getRuntimeConfigOverrides(): Partial<RuntimeConfig> | null {
    return this.getKv<Partial<RuntimeConfig>>('runtime_config_overrides');
  }

  public saveRuntimeConfigOverrides(overrides: Partial<RuntimeConfig>): void {
    this.setKv('runtime_config_overrides', overrides);
  }

  public close(): void {
    this.db.close();
  }
}
