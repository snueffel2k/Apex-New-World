import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AttributionGateKey,
  BreadthSnapshot,
  BybitEnvironment,
  ExecutionMode,
  OrderRecord,
  OrderStatus,
  PhantomTradeRecord,
  PhantomTradeStatus,
  PositionRecord,
  PureSignalV7,
  RadarAiReview,
  RadarGeometrySnapshot,
  RadarGrade,
  RadarGradingFactors,
  RadarSetupRecord,
  RadarSetupStatus,
  RadarUserDecision,
  RuntimeConfig,
  SleeveId,
  SleevePerfStats,
} from '../../shared/types.ts';

export interface KillSwitchState {
  halted: boolean;
  reason: string | null;
  updatedAtMs: number;
}

export class SqliteStoreV7 {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  public readonly readOnly: boolean;

  constructor(dbPath = 'data/apex_v7.sqlite', options: { readOnly?: boolean } = {}) {
    this.dbPath = dbPath;
    this.readOnly = options.readOnly === true;
    if (!this.readOnly && dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = this.readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
    if (this.readOnly) {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;');
    } else {
      this.applyPragmas();
      this.initSchema();
    }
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
      CREATE INDEX IF NOT EXISTS idx_signals_symbol_ts ON signals(symbol, entry_ts_ms DESC);

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        order_link_id TEXT NOT NULL UNIQUE,
        bybit_order_id TEXT,
        signal_id TEXT NOT NULL,
        sleeve TEXT NOT NULL DEFAULT 'E1_PURE',
        symbol TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('LONG', 'SHORT')),
        qty REAL NOT NULL CHECK (qty > 0),
        limit_price REAL NOT NULL CHECK (limit_price > 0),
        sl_price REAL NOT NULL CHECK (sl_price > 0),
        trailing_stop_dist REAL NOT NULL CHECK (trailing_stop_dist >= 0),
        activation_price REAL NOT NULL CHECK (activation_price > 0),
        trail_r REAL NOT NULL DEFAULT 1.4,
        activation_r REAL NOT NULL DEFAULT 0.4,
        limit_ttl_ms INTEGER NOT NULL DEFAULT 2700000,
        time_stop_hours INTEGER NOT NULL DEFAULT 140,
        risk_usd REAL NOT NULL CHECK (risk_usd > 0),
        sl_dist_pct REAL NOT NULL CHECK (sl_dist_pct > 0),
        mode TEXT NOT NULL CHECK (mode IN ('SHADOW', 'AUTO_LIVE')),
        bybit_env TEXT NOT NULL DEFAULT 'ALL',
        status TEXT NOT NULL CHECK (status IN ('PENDING_LIMIT', 'FILLED', 'CANCELLED', 'REJECTED', 'EXPIRED')),
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        filled_at_ms INTEGER,
        fill_price REAL,
        cancel_reason TEXT,
        entry_order_type TEXT,
        entry_spread_bps REAL,
        fill_delay_ms INTEGER,
        signal_entry_ts_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
      CREATE INDEX IF NOT EXISTS idx_orders_symbol ON orders(symbol);

      CREATE TABLE IF NOT EXISTS positions (
        id TEXT PRIMARY KEY,
        order_link_id TEXT NOT NULL UNIQUE,
        signal_id TEXT NOT NULL,
        sleeve TEXT NOT NULL DEFAULT 'E1_PURE',
        symbol TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('LONG', 'SHORT')),
        qty REAL NOT NULL CHECK (qty > 0),
        entry_price REAL NOT NULL CHECK (entry_price > 0),
        sl_price REAL NOT NULL CHECK (sl_price > 0),
        trailing_stop_dist REAL NOT NULL CHECK (trailing_stop_dist >= 0),
        activation_price REAL NOT NULL CHECK (activation_price > 0),
        trail_r REAL NOT NULL DEFAULT 1.4,
        activation_r REAL NOT NULL DEFAULT 0.4,
        time_stop_hours INTEGER NOT NULL DEFAULT 140,
        time_stop_anchor_ms INTEGER,
        rollover_count INTEGER NOT NULL DEFAULT 0,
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
        hardware_stop_verified INTEGER NOT NULL DEFAULT 0,
        last_active_stop_price REAL,
        stop_slippage_bps REAL,
        exit_trigger_mark_price REAL,
        entry_spread_bps REAL,
        fill_delay_ms INTEGER,
        max_intrabar_unrealized_r REAL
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

      CREATE TABLE IF NOT EXISTS phantom_trades (
        id TEXT PRIMARY KEY,
        signal_id TEXT NOT NULL,
        sleeve TEXT NOT NULL DEFAULT 'E1_PURE',
        symbol TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('LONG', 'SHORT')),
        gate_key TEXT NOT NULL,
        gate_detail TEXT NOT NULL,
        single_gate INTEGER NOT NULL DEFAULT 1,
        entry_price REAL NOT NULL CHECK (entry_price > 0),
        sl_price REAL NOT NULL CHECK (sl_price > 0),
        trail_r REAL NOT NULL DEFAULT 1.4,
        activation_r REAL NOT NULL DEFAULT 0.4,
        limit_ttl_ms INTEGER NOT NULL DEFAULT 2700000,
        time_stop_hours INTEGER NOT NULL DEFAULT 140,
        signal_ts_ms INTEGER NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('SHADOW', 'AUTO_LIVE')),
        bybit_env TEXT NOT NULL DEFAULT 'ALL',
        status TEXT NOT NULL CHECK (status IN ('PENDING', 'OPEN', 'CLOSED', 'EXPIRED')),
        opened_at_ms INTEGER,
        closed_at_ms INTEGER,
        last_bar_open_ms INTEGER,
        extreme_price REAL,
        trailing_active INTEGER NOT NULL DEFAULT 0,
        current_stop REAL NOT NULL CHECK (current_stop > 0),
        exit_price REAL,
        true_r REAL,
        close_reason TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS phantom_gate_rollups (
        mode TEXT NOT NULL CHECK (mode IN ('SHADOW', 'AUTO_LIVE')),
        bybit_env TEXT NOT NULL DEFAULT 'ALL',
        sleeve TEXT NOT NULL DEFAULT 'E1_PURE',
        gate_key TEXT NOT NULL,
        total_intercepted INTEGER NOT NULL DEFAULT 0,
        expired_count INTEGER NOT NULL DEFAULT 0,
        closed_count INTEGER NOT NULL DEFAULT 0,
        win_count INTEGER NOT NULL DEFAULT 0,
        sum_true_r REAL NOT NULL DEFAULT 0,
        pos_r REAL NOT NULL DEFAULT 0,
        neg_r REAL NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (mode, bybit_env, sleeve, gate_key)
      );

      CREATE TABLE IF NOT EXISTS radar_setups (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        timeframe TEXT NOT NULL DEFAULT '4h',
        side TEXT NOT NULL DEFAULT 'SHORT' CHECK (side = 'SHORT'),
        signal_ts_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        grade TEXT NOT NULL CHECK (grade IN ('A', 'B', 'C')),
        score INTEGER NOT NULL,
        retest_limit_price REAL NOT NULL,
        front_run_limit_price REAL NOT NULL,
        sl_price REAL NOT NULL,
        sl_dist_pct REAL NOT NULL,
        tp1_price REAL NOT NULL,
        tp2_ref_price REAL NOT NULL,
        runaway_price REAL NOT NULL,
        upper_invalidate_price REAL NOT NULL,
        expiry_ts_ms INTEGER NOT NULL,
        atr14 REAL NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'FILLED_SHADOW', 'CLOSED_SHADOW', 'EXPIRED_24H', 'RAN_AWAY_2R', 'INVALIDATED_UPPER')),
        status_reason TEXT,
        shadow_entry_price REAL,
        shadow_entry_ts_ms INTEGER,
        shadow_tp1_hit INTEGER NOT NULL DEFAULT 0,
        shadow_stop_price REAL,
        shadow_exit_price REAL,
        shadow_exit_ts_ms INTEGER,
        shadow_net_r REAL,
        user_decision TEXT NOT NULL DEFAULT 'UNDECIDED' CHECK (user_decision IN ('UNDECIDED', 'TAKE_FULL', 'TAKE_HALF', 'SKIP')),
        user_note TEXT,
        user_decided_at_ms INTEGER,
        factors_json TEXT NOT NULL,
        geometry_json TEXT NOT NULL,
        ai_review_json TEXT
      );

      CREATE TABLE IF NOT EXISTS placement_intents (
        symbol TEXT NOT NULL,
        mode TEXT NOT NULL,
        bybit_env TEXT NOT NULL,
        order_link_id TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (symbol, mode, bybit_env)
      );
    `);

    // Idempotent column migration for existing SQLite databases created prior to bybit_env isolation
    this.ensureColumnExists('orders', 'bybit_env', "TEXT NOT NULL DEFAULT 'ALL'");
    this.ensureColumnExists('positions', 'bybit_env', "TEXT NOT NULL DEFAULT 'ALL'");

    // Idempotent column migrations for v7.1 multi-sleeve (E1_PURE + S4B_XSEC) parameters
    this.ensureColumnExists('orders', 'sleeve', "TEXT NOT NULL DEFAULT 'E1_PURE'");
    this.ensureColumnExists('orders', 'limit_ttl_ms', 'INTEGER NOT NULL DEFAULT 2700000');
    this.ensureColumnExists('orders', 'time_stop_hours', 'INTEGER NOT NULL DEFAULT 140');
    this.ensureColumnExists('orders', 'trail_r', 'REAL NOT NULL DEFAULT 1.4');
    this.ensureColumnExists('orders', 'activation_r', 'REAL NOT NULL DEFAULT 0.4');
    this.ensureColumnExists('orders', 'entry_order_type', 'TEXT');
    this.ensureColumnExists('orders', 'entry_spread_bps', 'REAL');
    this.ensureColumnExists('orders', 'fill_delay_ms', 'INTEGER');
    this.ensureColumnExists('orders', 'signal_entry_ts_ms', 'INTEGER');

    this.ensureColumnExists('positions', 'sleeve', "TEXT NOT NULL DEFAULT 'E1_PURE'");
    this.ensureColumnExists('positions', 'time_stop_hours', 'INTEGER NOT NULL DEFAULT 140');
    this.ensureColumnExists('positions', 'time_stop_anchor_ms', 'INTEGER');
    this.ensureColumnExists('positions', 'rollover_count', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumnExists('positions', 'trail_r', 'REAL NOT NULL DEFAULT 1.4');
    this.ensureColumnExists('positions', 'activation_r', 'REAL NOT NULL DEFAULT 0.4');
    this.ensureColumnExists('positions', 'last_active_stop_price', 'REAL');
    this.ensureColumnExists('positions', 'stop_slippage_bps', 'REAL');
    this.ensureColumnExists('positions', 'exit_trigger_mark_price', 'REAL');
    this.ensureColumnExists('positions', 'entry_spread_bps', 'REAL');
    this.ensureColumnExists('positions', 'fill_delay_ms', 'INTEGER');
    this.ensureColumnExists('positions', 'max_intrabar_unrealized_r', 'REAL');

    // Idempotent migration: upgrade legacy phantom_gate_rollups (PK without sleeve) to preserve per-sleeve rollups
    const rollupCols = this.db.prepare('PRAGMA table_info(phantom_gate_rollups);').all() as Array<{
      name: string;
    }>;
    if (!rollupCols.some((c) => c.name === 'sleeve')) {
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE phantom_gate_rollups_v2 (
          mode TEXT NOT NULL CHECK (mode IN ('SHADOW', 'AUTO_LIVE')),
          bybit_env TEXT NOT NULL DEFAULT 'ALL',
          sleeve TEXT NOT NULL DEFAULT 'E1_PURE',
          gate_key TEXT NOT NULL,
          total_intercepted INTEGER NOT NULL DEFAULT 0,
          expired_count INTEGER NOT NULL DEFAULT 0,
          closed_count INTEGER NOT NULL DEFAULT 0,
          win_count INTEGER NOT NULL DEFAULT 0,
          sum_true_r REAL NOT NULL DEFAULT 0,
          pos_r REAL NOT NULL DEFAULT 0,
          neg_r REAL NOT NULL DEFAULT 0,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (mode, bybit_env, sleeve, gate_key)
        );
        INSERT INTO phantom_gate_rollups_v2 (
          mode, bybit_env, sleeve, gate_key, total_intercepted, expired_count, closed_count,
          win_count, sum_true_r, pos_r, neg_r, updated_at_ms
        )
        SELECT
          mode,
          bybit_env,
          CASE WHEN gate_key LIKE 'S4B_%' THEN 'S4B_XSEC' ELSE 'E1_PURE' END,
          gate_key,
          total_intercepted,
          expired_count,
          closed_count,
          win_count,
          sum_true_r,
          pos_r,
          neg_r,
          updated_at_ms
        FROM phantom_gate_rollups;
        DROP TABLE phantom_gate_rollups;
        ALTER TABLE phantom_gate_rollups_v2 RENAME TO phantom_gate_rollups;
        COMMIT;
      `);
    }

    this.db.exec(`
      -- Drop redundant legacy prefix/mode-only indexes covered by composite (mode, bybit_env, ...) indexes
      DROP INDEX IF EXISTS idx_signals_entry_ts;
      DROP INDEX IF EXISTS idx_orders_mode_status;
      DROP INDEX IF EXISTS idx_orders_mode_env_status;
      DROP INDEX IF EXISTS idx_positions_mode_status;
      DROP INDEX IF EXISTS idx_positions_mode_env_status;
      DROP INDEX IF EXISTS idx_phantom_mode_env_status;

      CREATE INDEX IF NOT EXISTS idx_orders_mode_env_sleeve_status ON orders(mode, bybit_env, sleeve, status);
      CREATE INDEX IF NOT EXISTS idx_positions_mode_env_sleeve_status ON positions(mode, bybit_env, sleeve, status);
      CREATE INDEX IF NOT EXISTS idx_phantom_signal_ts ON phantom_trades(signal_ts_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_phantom_closed_at ON phantom_trades(closed_at_ms);
      CREATE INDEX IF NOT EXISTS idx_radar_signal_ts ON radar_setups(signal_ts_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_radar_status ON radar_setups(status);

      -- Composite & partial indexes eliminating USE TEMP B-TREE and full scans on 1-GB VPS
      CREATE INDEX IF NOT EXISTS idx_signals_passes_entry_created ON signals(passes_e1_pure, entry_ts_ms DESC, created_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_signals_entry_created ON signals(entry_ts_ms DESC, created_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_orders_signal_mode_env_created ON orders(signal_id, mode, bybit_env, created_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_orders_mode_env_status_created ON orders(mode, bybit_env, status, created_at_ms ASC);
      CREATE INDEX IF NOT EXISTS idx_orders_mode_env_created ON orders(mode, bybit_env, created_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_orders_mode_env_status_filled ON orders(mode, bybit_env, status, filled_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_positions_mode_env_status_opened ON positions(mode, bybit_env, status, opened_at_ms ASC);
      CREATE INDEX IF NOT EXISTS idx_positions_mode_env_status_closed ON positions(mode, bybit_env, status, closed_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_phantom_mode_env_signal_ts ON phantom_trades(mode, bybit_env, signal_ts_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_phantom_mode_env_status_signal_ts ON phantom_trades(mode, bybit_env, status, signal_ts_ms ASC);
      CREATE INDEX IF NOT EXISTS idx_phantom_active_mode_env_signal_ts ON phantom_trades(mode, bybit_env, signal_ts_ms ASC) WHERE status IN ('PENDING', 'OPEN');
      CREATE INDEX IF NOT EXISTS idx_phantom_settled_prune ON phantom_trades(closed_at_ms, updated_at_ms) WHERE status IN ('CLOSED', 'EXPIRED');
    `);
  }

  private normalizeSleeve(val: unknown): SleeveId {
    return val === 'S4B_XSEC' ? 'S4B_XSEC' : 'E1_PURE';
  }

  private assertValidAutoLiveEnv(env: unknown, context: string): BybitEnvironment {
    if (env === 'DEMO' || env === 'TESTNET' || env === 'MAINNET') {
      return env;
    }
    throw new Error(
      `${context} rejected (INV_09 fail-closed): AUTO_LIVE requires explicit bybitEnv in DEMO|TESTNET|MAINNET (got "${String(env)}")`
    );
  }

  private normalizeEnvScope(mode?: ExecutionMode, bybitEnv?: BybitEnvironment): string | undefined {
    // SHADOW rows always persist bybit_env = 'ALL'; binding 'ALL' lets SQLite use all composite (mode, bybit_env, ...) indexes!
    if (mode === 'SHADOW') return 'ALL';
    if (bybitEnv !== undefined) {
      return this.assertValidAutoLiveEnv(bybitEnv, 'SqliteStoreV7.normalizeEnvScope');
    }
    return undefined;
  }

  private modeOnlyEnvFilterSql(mode: ExecutionMode): string {
    return mode === 'AUTO_LIVE' ? "AND bybit_env IN ('DEMO', 'TESTNET', 'MAINNET')" : '';
  }

  public getPragmaStatus(): { journalMode: string; busyTimeout: number } {
    const jm = this.db.prepare('PRAGMA journal_mode;').get() as { journal_mode: string };
    const bt = this.db.prepare('PRAGMA busy_timeout;').get() as { timeout: number };
    return {
      journalMode: String(jm?.journal_mode ?? ''),
      busyTimeout: Number(bt?.timeout ?? 0),
    };
  }

  private txDepth = 0;

  public runInTransaction<T>(fn: () => T): T {
    const isTopLevel = this.txDepth === 0;
    const spName = `sp_apex_${this.txDepth}`;
    this.db.exec(isTopLevel ? 'BEGIN IMMEDIATE;' : `SAVEPOINT ${spName};`);
    this.txDepth++;
    let committed = false;
    try {
      const result = fn();
      this.db.exec(isTopLevel ? 'COMMIT;' : `RELEASE SAVEPOINT ${spName};`);
      committed = true;
      return result;
    } catch (err) {
      if (!committed) {
        try {
          if (isTopLevel) {
            this.db.exec('ROLLBACK;');
          } else {
            this.db.exec(`ROLLBACK TO SAVEPOINT ${spName};`);
            this.db.exec(`RELEASE SAVEPOINT ${spName};`);
          }
        } catch {
          // Ignore rollback failure
        }
      }
      throw err;
    } finally {
      this.txDepth = Math.max(0, this.txDepth - 1);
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

    const envCol =
      order.mode === 'SHADOW'
        ? 'ALL'
        : this.assertValidAutoLiveEnv(order.bybitEnv, `Order ${order.id}`);
    const sleeve = this.normalizeSleeve(order.sleeve);
    const limitTtlMs =
      typeof order.limitTtlMs === 'number' && Number.isFinite(order.limitTtlMs) && order.limitTtlMs > 0
        ? order.limitTtlMs
        : 2_700_000;
    const timeStopHours =
      typeof order.timeStopHours === 'number' &&
      Number.isFinite(order.timeStopHours) &&
      order.timeStopHours > 0
        ? order.timeStopHours
        : 140;
    const trailR =
      typeof order.trailR === 'number' && Number.isFinite(order.trailR) && order.trailR >= 0
        ? order.trailR
        : 1.4;
    const activationR =
      typeof order.activationR === 'number' &&
      Number.isFinite(order.activationR) &&
      order.activationR >= 0
        ? order.activationR
        : 0.4;

    const entryOrderType =
      order.entryOrderType === 'IOC_LIMIT' || order.entryOrderType === 'POST_ONLY'
        ? order.entryOrderType
        : null;
    const entrySpreadBps =
      typeof order.entrySpreadBps === 'number' && Number.isFinite(order.entrySpreadBps)
        ? order.entrySpreadBps
        : null;
    const fillDelayMs =
      typeof order.fillDelayMs === 'number' && Number.isFinite(order.fillDelayMs)
        ? Math.max(0, Math.round(order.fillDelayMs))
        : null;
    const signalEntryTsMs =
      typeof order.signalEntryTsMs === 'number' &&
      Number.isFinite(order.signalEntryTsMs) &&
      order.signalEntryTsMs > 0
        ? Math.round(order.signalEntryTsMs)
        : null;

    const stmt = this.db.prepare(`
      INSERT INTO orders (
        id, order_link_id, bybit_order_id, signal_id, sleeve, symbol, side,
        qty, limit_price, sl_price, trailing_stop_dist, activation_price,
        trail_r, activation_r, limit_ttl_ms, time_stop_hours,
        risk_usd, sl_dist_pct, mode, bybit_env, status, created_at_ms, updated_at_ms,
        filled_at_ms, fill_price, cancel_reason,
        entry_order_type, entry_spread_bps, fill_delay_ms, signal_entry_ts_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      order.id,
      order.orderLinkId,
      order.bybitOrderId,
      order.signalId,
      sleeve,
      order.symbol,
      order.side,
      order.qty,
      order.limitPrice,
      order.slPrice,
      order.trailingStopDist,
      order.activationPrice,
      trailR,
      activationR,
      limitTtlMs,
      timeStopHours,
      order.riskUsd,
      order.slDistPct,
      order.mode,
      envCol,
      order.status,
      order.createdAtMs,
      order.updatedAtMs,
      order.filledAtMs,
      order.fillPrice,
      order.cancelReason,
      entryOrderType,
      entrySpreadBps,
      fillDelayMs,
      signalEntryTsMs
    );
  }

  public upsertPlacementIntent(intent: {
    symbol: string;
    mode: ExecutionMode;
    bybitEnv?: BybitEnvironment | 'ALL';
    orderLinkId: string;
    createdAtMs: number;
  }): void {
    const envCol =
      intent.mode === 'SHADOW'
        ? 'ALL'
        : this.assertValidAutoLiveEnv(intent.bybitEnv, `upsertPlacementIntent(${intent.symbol})`);
    const sym = intent.symbol.trim().toUpperCase();
    this.db
      .prepare(`
        INSERT INTO placement_intents (symbol, mode, bybit_env, order_link_id, created_at_ms)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(symbol, mode, bybit_env) DO UPDATE SET
          order_link_id = excluded.order_link_id,
          created_at_ms = excluded.created_at_ms
      `)
      .run(sym, intent.mode, envCol, intent.orderLinkId, intent.createdAtMs);
  }

  public deletePlacementIntent(
    symbol: string,
    mode: ExecutionMode,
    bybitEnv?: BybitEnvironment | 'ALL'
  ): void {
    const envCol =
      mode === 'SHADOW'
        ? 'ALL'
        : this.assertValidAutoLiveEnv(bybitEnv, `deletePlacementIntent(${symbol})`);
    const sym = symbol.trim().toUpperCase();
    this.db
      .prepare('DELETE FROM placement_intents WHERE symbol = ? AND mode = ? AND bybit_env = ?')
      .run(sym, mode, envCol);
  }

  public getPlacementIntents(
    mode?: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): Array<{
    symbol: string;
    mode: ExecutionMode;
    bybitEnv: BybitEnvironment | 'ALL';
    orderLinkId: string;
    createdAtMs: number;
  }> {
    const envScope = this.normalizeEnvScope(mode, bybitEnv);
    const rows =
      mode && envScope
        ? (this.db
            .prepare(
              'SELECT symbol, mode, bybit_env, order_link_id, created_at_ms FROM placement_intents WHERE mode = ? AND bybit_env = ? ORDER BY created_at_ms DESC'
            )
            .all(mode, envScope) as Array<Record<string, unknown>>)
        : mode
          ? (this.db
              .prepare(
                'SELECT symbol, mode, bybit_env, order_link_id, created_at_ms FROM placement_intents WHERE mode = ? ORDER BY created_at_ms DESC'
              )
              .all(mode) as Array<Record<string, unknown>>)
          : (this.db
              .prepare(
                'SELECT symbol, mode, bybit_env, order_link_id, created_at_ms FROM placement_intents ORDER BY created_at_ms DESC'
              )
              .all() as Array<Record<string, unknown>>);

    return rows.map((row) => {
      const rawEnv = typeof row.bybit_env === 'string' ? row.bybit_env : 'ALL';
      const parsedEnv: BybitEnvironment | 'ALL' =
        rawEnv === 'DEMO' || rawEnv === 'TESTNET' || rawEnv === 'MAINNET' ? rawEnv : 'ALL';
      return {
        symbol: String(row.symbol),
        mode: row.mode === 'AUTO_LIVE' ? 'AUTO_LIVE' : 'SHADOW',
        bybitEnv: parsedEnv,
        orderLinkId: String(row.order_link_id),
        createdAtMs: Number(row.created_at_ms),
      };
    });
  }

  public insertOrderAndClearIntent(order: OrderRecord): void {
    this.runInTransaction(() => {
      this.insertOrder(order);
      this.deletePlacementIntent(order.symbol, order.mode, order.bybitEnv);
    });
  }

  public updateOrderStatus(params: {
    orderLinkId: string;
    status: OrderStatus;
    updatedAtMs: number;
    bybitOrderId?: string | null;
    filledAtMs?: number | null;
    fillPrice?: number | null;
    cancelReason?: string | null;
    fillDelayMs?: number | null;
  }): void {
    const fillDelayMs =
      typeof params.fillDelayMs === 'number' && Number.isFinite(params.fillDelayMs)
        ? Math.max(0, Math.round(params.fillDelayMs))
        : null;
    const stmt = this.db.prepare(`
      UPDATE orders
      SET status = ?,
          updated_at_ms = ?,
          bybit_order_id = COALESCE(?, bybit_order_id),
          filled_at_ms = COALESCE(?, filled_at_ms),
          fill_price = COALESCE(?, fill_price),
          cancel_reason = COALESCE(?, cancel_reason),
          fill_delay_ms = COALESCE(?, fill_delay_ms)
      WHERE order_link_id = ?
    `);
    stmt.run(
      params.status,
      params.updatedAtMs,
      params.bybitOrderId ?? null,
      params.filledAtMs ?? null,
      params.fillPrice ?? null,
      params.cancelReason ?? null,
      fillDelayMs,
      params.orderLinkId
    );
  }

  public fillOrderAndInsertPosition(params: {
    orderLinkId: string;
    updatedAtMs: number;
    filledAtMs: number;
    fillPrice: number;
    bybitOrderId?: string | null;
    fillDelayMs?: number | null;
    position: PositionRecord;
  }): void {
    this.runInTransaction(() => {
      const parentOrder = this.getOrderByLinkId(params.orderLinkId);
      const computedFillDelayMs =
        typeof params.fillDelayMs === 'number' && Number.isFinite(params.fillDelayMs)
          ? Math.max(0, Math.round(params.fillDelayMs))
          : parentOrder
            ? Math.max(0, Math.round(params.filledAtMs - parentOrder.createdAtMs))
            : null;
      this.updateOrderStatus({
        orderLinkId: params.orderLinkId,
        status: 'FILLED',
        updatedAtMs: params.updatedAtMs,
        bybitOrderId: params.bybitOrderId,
        filledAtMs: params.filledAtMs,
        fillPrice: params.fillPrice,
        fillDelayMs: computedFillDelayMs,
      });
      const enrichedPosition: PositionRecord = {
        ...params.position,
        sleeve: params.position.sleeve ?? parentOrder?.sleeve ?? 'E1_PURE',
        timeStopHours: params.position.timeStopHours ?? parentOrder?.timeStopHours ?? 140,
        trailR: params.position.trailR ?? parentOrder?.trailR ?? 1.4,
        activationR: params.position.activationR ?? parentOrder?.activationR ?? 0.4,
        timeStopAnchorMs:
          params.position.timeStopAnchorMs ??
          parentOrder?.signalEntryTsMs ??
          params.position.openedAtMs,
        rolloverCount: params.position.rolloverCount ?? 0,
        entrySpreadBps: params.position.entrySpreadBps ?? parentOrder?.entrySpreadBps ?? null,
        fillDelayMs: params.position.fillDelayMs ?? computedFillDelayMs,
      };
      this.insertPosition(enrichedPosition);
    });
  }

  private mapOrderRow(row: Record<string, unknown>): OrderRecord {
    const rawEnv = typeof row.bybit_env === 'string' ? row.bybit_env : 'ALL';
    const bybitEnv: OrderRecord['bybitEnv'] =
      rawEnv === 'DEMO' || rawEnv === 'TESTNET' || rawEnv === 'MAINNET' ? rawEnv : 'ALL';
    const rawTrailR = row.trail_r !== null && row.trail_r !== undefined ? Number(row.trail_r) : Number.NaN;
    const rawActivationR =
      row.activation_r !== null && row.activation_r !== undefined ? Number(row.activation_r) : Number.NaN;
    const rawLimitTtlMs =
      row.limit_ttl_ms !== null && row.limit_ttl_ms !== undefined ? Number(row.limit_ttl_ms) : Number.NaN;
    const rawTimeStopHours =
      row.time_stop_hours !== null && row.time_stop_hours !== undefined
        ? Number(row.time_stop_hours)
        : Number.NaN;
    const rawEntryOrderType = row.entry_order_type;
    const entryOrderType: OrderRecord['entryOrderType'] =
      rawEntryOrderType === 'IOC_LIMIT' || rawEntryOrderType === 'POST_ONLY'
        ? rawEntryOrderType
        : null;
    return {
      id: String(row.id),
      orderLinkId: String(row.order_link_id),
      bybitOrderId: row.bybit_order_id === null ? null : String(row.bybit_order_id),
      signalId: String(row.signal_id),
      sleeve: this.normalizeSleeve(row.sleeve),
      symbol: String(row.symbol),
      side: row.side as OrderRecord['side'],
      qty: Number(row.qty),
      limitPrice: Number(row.limit_price),
      slPrice: Number(row.sl_price),
      trailingStopDist: Number(row.trailing_stop_dist),
      activationPrice: Number(row.activation_price),
      trailR: Number.isFinite(rawTrailR) && rawTrailR >= 0 ? rawTrailR : 1.4,
      activationR: Number.isFinite(rawActivationR) && rawActivationR >= 0 ? rawActivationR : 0.4,
      limitTtlMs: Number.isFinite(rawLimitTtlMs) && rawLimitTtlMs > 0 ? rawLimitTtlMs : 2_700_000,
      timeStopHours:
        Number.isFinite(rawTimeStopHours) && rawTimeStopHours > 0 ? rawTimeStopHours : 140,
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
      entryOrderType,
      entrySpreadBps:
        row.entry_spread_bps === null || row.entry_spread_bps === undefined
          ? null
          : Number(row.entry_spread_bps),
      fillDelayMs:
        row.fill_delay_ms === null || row.fill_delay_ms === undefined
          ? null
          : Number(row.fill_delay_ms),
      signalEntryTsMs:
        row.signal_entry_ts_ms === null || row.signal_entry_ts_ms === undefined
          ? null
          : Number(row.signal_entry_ts_ms),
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
          'SELECT * FROM orders WHERE signal_id = ? AND mode = ? AND bybit_env = ? ORDER BY created_at_ms DESC LIMIT 1'
        )
        .get(signalId, mode, envScope) as Record<string, unknown> | undefined;
    } else if (mode) {
      row = this.db
        .prepare(
          `SELECT * FROM orders WHERE signal_id = ? AND mode = ? ${this.modeOnlyEnvFilterSql(mode)} ORDER BY created_at_ms DESC LIMIT 1`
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
          "SELECT * FROM orders WHERE status = 'PENDING_LIMIT' AND mode = ? AND bybit_env = ? ORDER BY created_at_ms ASC"
        )
        .all(mode, envScope) as Array<Record<string, unknown>>;
    } else if (mode) {
      rows = this.db
        .prepare(
          `SELECT * FROM orders WHERE status = 'PENDING_LIMIT' AND mode = ? ${this.modeOnlyEnvFilterSql(mode)} ORDER BY created_at_ms ASC`
        )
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
          'SELECT * FROM orders WHERE mode = ? AND bybit_env = ? ORDER BY created_at_ms DESC LIMIT ?'
        )
        .all(mode, envScope, limit) as Array<Record<string, unknown>>;
    } else if (mode) {
      rows = this.db
        .prepare(
          `SELECT * FROM orders WHERE mode = ? ${this.modeOnlyEnvFilterSql(mode)} ORDER BY created_at_ms DESC LIMIT ?`
        )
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

    const envCol =
      position.mode === 'SHADOW'
        ? 'ALL'
        : this.assertValidAutoLiveEnv(position.bybitEnv, `Position ${position.id}`);
    const sleeve = this.normalizeSleeve(position.sleeve);
    const timeStopHours =
      typeof position.timeStopHours === 'number' &&
      Number.isFinite(position.timeStopHours) &&
      position.timeStopHours > 0
        ? position.timeStopHours
        : 140;
    const timeStopAnchorMs =
      typeof position.timeStopAnchorMs === 'number' &&
      Number.isFinite(position.timeStopAnchorMs) &&
      position.timeStopAnchorMs > 0
        ? Math.round(position.timeStopAnchorMs)
        : Math.round(position.openedAtMs);
    const rolloverCount =
      typeof position.rolloverCount === 'number' &&
      Number.isFinite(position.rolloverCount) &&
      position.rolloverCount >= 0
        ? Math.floor(position.rolloverCount)
        : 0;
    const trailR =
      typeof position.trailR === 'number' && Number.isFinite(position.trailR) && position.trailR >= 0
        ? position.trailR
        : 1.4;
    const activationR =
      typeof position.activationR === 'number' &&
      Number.isFinite(position.activationR) &&
      position.activationR >= 0
        ? position.activationR
        : 0.4;

    const lastActiveStop =
      typeof position.lastActiveStopPrice === 'number' &&
      Number.isFinite(position.lastActiveStopPrice) &&
      position.lastActiveStopPrice > 0
        ? position.lastActiveStopPrice
        : position.slPrice;
    const stopSlippageBps =
      typeof position.stopSlippageBps === 'number' && Number.isFinite(position.stopSlippageBps)
        ? position.stopSlippageBps
        : null;

    const exitTriggerMarkPrice =
      typeof position.exitTriggerMarkPrice === 'number' &&
      Number.isFinite(position.exitTriggerMarkPrice) &&
      position.exitTriggerMarkPrice > 0
        ? position.exitTriggerMarkPrice
        : null;
    const entrySpreadBps =
      typeof position.entrySpreadBps === 'number' && Number.isFinite(position.entrySpreadBps)
        ? position.entrySpreadBps
        : null;
    const fillDelayMs =
      typeof position.fillDelayMs === 'number' && Number.isFinite(position.fillDelayMs)
        ? Math.max(0, Math.round(position.fillDelayMs))
        : null;
    const maxIntrabarUnrealizedR =
      typeof position.maxIntrabarUnrealizedR === 'number' &&
      Number.isFinite(position.maxIntrabarUnrealizedR)
        ? position.maxIntrabarUnrealizedR
        : null;

    const stmt = this.db.prepare(`
      INSERT INTO positions (
        id, order_link_id, signal_id, sleeve, symbol, side, qty, entry_price, sl_price,
        trailing_stop_dist, activation_price, trail_r, activation_r, time_stop_hours,
        time_stop_anchor_ms, rollover_count,
        risk_usd, sl_dist_pct, leverage,
        margin_mode, mode, bybit_env, status, opened_at_ms, closed_at_ms, exit_price,
        realised_pnl_usd, fees_usd, funding_usd, true_r, close_reason,
        hardware_stop_verified, last_active_stop_price, stop_slippage_bps,
        exit_trigger_mark_price, entry_spread_bps, fill_delay_ms, max_intrabar_unrealized_r
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      position.id,
      position.orderLinkId,
      position.signalId,
      sleeve,
      position.symbol,
      position.side,
      position.qty,
      position.entryPrice,
      position.slPrice,
      position.trailingStopDist,
      position.activationPrice,
      trailR,
      activationR,
      timeStopHours,
      timeStopAnchorMs,
      rolloverCount,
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
      position.hardwareStopVerified ? 1 : 0,
      lastActiveStop,
      stopSlippageBps,
      exitTriggerMarkPrice,
      entrySpreadBps,
      fillDelayMs,
      maxIntrabarUnrealizedR
    );
  }

  public markHardwareStopVerified(positionId: string, verified: boolean): void {
    this.db
      .prepare('UPDATE positions SET hardware_stop_verified = ? WHERE id = ?')
      .run(verified ? 1 : 0, positionId);
  }

  /**
   * [NEW-04] Monotonically extends `time_stop_anchor_ms` for an OPEN position when a matching
   * same-symbol S4B signal fires, incrementing `rollover_count`.
   * NEVER mutates `opened_at_ms` (preserves INV_08 accounting window) and NEVER widens `sl_price` (INV_04).
   */
  public rolloverPositionTimeStopAnchor(positionId: string, newAnchorMs: number): PositionRecord | null {
    if (!Number.isFinite(newAnchorMs) || newAnchorMs <= 0) return null;
    const roundedAnchorMs = Math.round(newAnchorMs);
    const info = this.db
      .prepare(
        `UPDATE positions
         SET time_stop_anchor_ms = ?,
             rollover_count = COALESCE(rollover_count, 0) + 1
         WHERE id = ?
           AND status = 'OPEN'
           AND COALESCE(time_stop_anchor_ms, opened_at_ms) < ?`
      )
      .run(roundedAnchorMs, positionId, roundedAnchorMs);
    if (Number(info.changes ?? 0) === 0) return null;
    const row = this.db
      .prepare('SELECT * FROM positions WHERE id = ?')
      .get(positionId) as Record<string, unknown> | undefined;
    return row ? this.mapPositionRow(row) : null;
  }

  public updatePositionSlPrice(positionId: string, newSlPrice: number): void {
    if (!Number.isFinite(newSlPrice) || newSlPrice <= 0) return;
    this.db
      .prepare('UPDATE positions SET sl_price = ? WHERE id = ?')
      .run(newSlPrice, positionId);
  }

  public updatePositionLastActiveStop(positionId: string, activeStopPrice: number): void {
    if (!Number.isFinite(activeStopPrice) || activeStopPrice <= 0) return;
    this.db
      .prepare('UPDATE positions SET last_active_stop_price = ? WHERE id = ?')
      .run(activeStopPrice, positionId);
  }

  public updatePositionExitTriggerMarkPrice(positionId: string, markPrice: number): void {
    if (!Number.isFinite(markPrice) || markPrice <= 0) return;
    this.db
      .prepare(
        'UPDATE positions SET exit_trigger_mark_price = COALESCE(exit_trigger_mark_price, ?) WHERE id = ?'
      )
      .run(markPrice, positionId);
  }

  public updatePositionMaxIntrabarUnrealizedR(positionId: string, unrealizedR: number): void {
    if (!Number.isFinite(unrealizedR)) return;
    this.db
      .prepare(
        'UPDATE positions SET max_intrabar_unrealized_r = CASE WHEN max_intrabar_unrealized_r IS NULL OR ? > max_intrabar_unrealized_r THEN ? ELSE max_intrabar_unrealized_r END WHERE id = ?'
      )
      .run(unrealizedR, unrealizedR, positionId);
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
    stopSlippageBps?: number | null;
    exitTriggerMarkPrice?: number | null;
  }): void {
    if (!Number.isFinite(params.trueR)) {
      throw new Error(`closePosition ${params.id} rejected: trueR must be finite`);
    }
    const stopSlippage =
      typeof params.stopSlippageBps === 'number' && Number.isFinite(params.stopSlippageBps)
        ? params.stopSlippageBps
        : null;
    const exitTriggerMarkPrice =
      typeof params.exitTriggerMarkPrice === 'number' &&
      Number.isFinite(params.exitTriggerMarkPrice) &&
      params.exitTriggerMarkPrice > 0
        ? params.exitTriggerMarkPrice
        : null;
    const stmt = this.db.prepare(`
      UPDATE positions
      SET status = 'CLOSED',
          closed_at_ms = ?,
          exit_price = ?,
          realised_pnl_usd = ?,
          fees_usd = ?,
          funding_usd = ?,
          true_r = ?,
          close_reason = ?,
          stop_slippage_bps = ?,
          exit_trigger_mark_price = COALESCE(?, exit_trigger_mark_price)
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
      stopSlippage,
      exitTriggerMarkPrice,
      params.id
    );
  }

  public getFallbackClosedPositions(
    bybitEnv: BybitEnvironment,
    sinceMs: number
  ): PositionRecord[] {
    const envScope = this.assertValidAutoLiveEnv(bybitEnv, 'getFallbackClosedPositions');
    const rows = this.db
      .prepare(
        `SELECT * FROM positions
         WHERE status = 'CLOSED'
           AND mode = 'AUTO_LIVE'
           AND bybit_env = ?
           AND closed_at_ms >= ?
           AND close_reason LIKE '%_FALLBACK'
         ORDER BY closed_at_ms ASC`
      )
      .all(envScope, sinceMs) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPositionRow(r));
  }

  public reconcileFallbackClosedPosition(params: {
    id: string;
    exitPrice: number;
    realisedPnlUsd: number;
    feesUsd: number;
    fundingUsd: number;
    trueR: number;
    closeReason: string;
    stopSlippageBps?: number | null;
  }): boolean {
    if (!Number.isFinite(params.trueR)) {
      throw new Error(`reconcileFallbackClosedPosition ${params.id} rejected: trueR must be finite`);
    }
    const stopSlippage =
      typeof params.stopSlippageBps === 'number' && Number.isFinite(params.stopSlippageBps)
        ? params.stopSlippageBps
        : null;
    const stmt = this.db.prepare(`
      UPDATE positions
      SET exit_price = ?,
          realised_pnl_usd = ?,
          fees_usd = ?,
          funding_usd = ?,
          true_r = ?,
          close_reason = ?,
          stop_slippage_bps = ?
      WHERE id = ?
        AND status = 'CLOSED'
        AND close_reason LIKE '%_FALLBACK'
    `);
    const info = stmt.run(
      params.exitPrice,
      params.realisedPnlUsd,
      params.feesUsd,
      params.fundingUsd,
      params.trueR,
      params.closeReason,
      stopSlippage,
      params.id
    );
    return Number(info.changes ?? 0) > 0;
  }

  private mapPositionRow(row: Record<string, unknown>): PositionRecord {
    const rawEnv = typeof row.bybit_env === 'string' ? row.bybit_env : 'ALL';
    const bybitEnv: PositionRecord['bybitEnv'] =
      rawEnv === 'DEMO' || rawEnv === 'TESTNET' || rawEnv === 'MAINNET' ? rawEnv : 'ALL';
    const rawTrailR = row.trail_r !== null && row.trail_r !== undefined ? Number(row.trail_r) : Number.NaN;
    const rawActivationR =
      row.activation_r !== null && row.activation_r !== undefined ? Number(row.activation_r) : Number.NaN;
    const rawTimeStopHours =
      row.time_stop_hours !== null && row.time_stop_hours !== undefined
        ? Number(row.time_stop_hours)
        : Number.NaN;
    const openedAtMs = Number(row.opened_at_ms);
    const rawAnchorMs =
      row.time_stop_anchor_ms !== null && row.time_stop_anchor_ms !== undefined
        ? Number(row.time_stop_anchor_ms)
        : Number.NaN;
    const rawRolloverCount =
      row.rollover_count !== null && row.rollover_count !== undefined
        ? Number(row.rollover_count)
        : 0;
    return {
      id: String(row.id),
      orderLinkId: String(row.order_link_id),
      signalId: String(row.signal_id),
      sleeve: this.normalizeSleeve(row.sleeve),
      symbol: String(row.symbol),
      side: row.side as PositionRecord['side'],
      qty: Number(row.qty),
      entryPrice: Number(row.entry_price),
      slPrice: Number(row.sl_price),
      trailingStopDist: Number(row.trailing_stop_dist),
      activationPrice: Number(row.activation_price),
      trailR: Number.isFinite(rawTrailR) && rawTrailR >= 0 ? rawTrailR : 1.4,
      activationR: Number.isFinite(rawActivationR) && rawActivationR >= 0 ? rawActivationR : 0.4,
      timeStopHours:
        Number.isFinite(rawTimeStopHours) && rawTimeStopHours > 0 ? rawTimeStopHours : 140,
      timeStopAnchorMs:
        Number.isFinite(rawAnchorMs) && rawAnchorMs > 0 ? rawAnchorMs : openedAtMs,
      rolloverCount:
        Number.isFinite(rawRolloverCount) && rawRolloverCount >= 0 ? Math.floor(rawRolloverCount) : 0,
      riskUsd: Number(row.risk_usd),
      slDistPct: Number(row.sl_dist_pct),
      leverage: Number(row.leverage),
      marginMode: 'ISOLATED_MARGIN',
      mode: row.mode as ExecutionMode,
      bybitEnv,
      status: row.status as PositionRecord['status'],
      openedAtMs,
      closedAtMs: row.closed_at_ms === null ? null : Number(row.closed_at_ms),
      exitPrice: row.exit_price === null ? null : Number(row.exit_price),
      realisedPnlUsd: row.realised_pnl_usd === null ? null : Number(row.realised_pnl_usd),
      feesUsd: Number(row.fees_usd),
      fundingUsd: Number(row.funding_usd),
      trueR: row.true_r === null ? null : Number(row.true_r),
      closeReason: row.close_reason === null ? null : String(row.close_reason),
      hardwareStopVerified: Number(row.hardware_stop_verified) === 1,
      lastActiveStopPrice:
        row.last_active_stop_price === null || row.last_active_stop_price === undefined
          ? null
          : Number(row.last_active_stop_price),
      stopSlippageBps:
        row.stop_slippage_bps === null || row.stop_slippage_bps === undefined
          ? null
          : Number(row.stop_slippage_bps),
      exitTriggerMarkPrice:
        row.exit_trigger_mark_price === null || row.exit_trigger_mark_price === undefined
          ? null
          : Number(row.exit_trigger_mark_price),
      entrySpreadBps:
        row.entry_spread_bps === null || row.entry_spread_bps === undefined
          ? null
          : Number(row.entry_spread_bps),
      fillDelayMs:
        row.fill_delay_ms === null || row.fill_delay_ms === undefined
          ? null
          : Number(row.fill_delay_ms),
      maxIntrabarUnrealizedR:
        row.max_intrabar_unrealized_r === null || row.max_intrabar_unrealized_r === undefined
          ? null
          : Number(row.max_intrabar_unrealized_r),
    };
  }

  public getOpenPositions(mode?: ExecutionMode, bybitEnv?: BybitEnvironment): PositionRecord[] {
    const envScope = this.normalizeEnvScope(mode, bybitEnv);
    let rows: Array<Record<string, unknown>>;
    if (mode && envScope) {
      rows = this.db
        .prepare(
          "SELECT * FROM positions WHERE status = 'OPEN' AND mode = ? AND bybit_env = ? ORDER BY opened_at_ms ASC"
        )
        .all(mode, envScope) as Array<Record<string, unknown>>;
    } else if (mode) {
      rows = this.db
        .prepare(
          `SELECT * FROM positions WHERE status = 'OPEN' AND mode = ? ${this.modeOnlyEnvFilterSql(mode)} ORDER BY opened_at_ms ASC`
        )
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
          "SELECT * FROM positions WHERE status = 'CLOSED' AND mode = ? AND bybit_env = ? ORDER BY closed_at_ms DESC LIMIT ?"
        )
        .all(mode, envScope, limit) as Array<Record<string, unknown>>;
    } else if (mode) {
      rows = this.db
        .prepare(
          `SELECT * FROM positions WHERE status = 'CLOSED' AND mode = ? ${this.modeOnlyEnvFilterSql(mode)} ORDER BY closed_at_ms DESC LIMIT ?`
        )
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
          "SELECT * FROM positions WHERE status = 'CLOSED' AND mode = ? AND bybit_env = ? AND closed_at_ms >= ? ORDER BY closed_at_ms ASC"
        )
        .all(mode, envScope, sinceMs) as Array<Record<string, unknown>>;
    } else if (mode) {
      rows = this.db
        .prepare(
          `SELECT * FROM positions WHERE status = 'CLOSED' AND mode = ? ${this.modeOnlyEnvFilterSql(mode)} AND closed_at_ms >= ? ORDER BY closed_at_ms ASC`
        )
        .all(mode, sinceMs) as Array<Record<string, unknown>>;
    } else {
      rows = this.db
        .prepare("SELECT * FROM positions WHERE status = 'CLOSED' AND closed_at_ms >= ? ORDER BY closed_at_ms ASC")
        .all(sinceMs) as Array<Record<string, unknown>>;
    }
    return rows.map((r) => this.mapPositionRow(r));
  }

  public getAllClosedPositionsForExport(
    mode?: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): PositionRecord[] {
    const envScope = this.normalizeEnvScope(mode, bybitEnv);
    let rows: Array<Record<string, unknown>>;
    if (mode && envScope) {
      rows = this.db
        .prepare(
          "SELECT * FROM positions WHERE status = 'CLOSED' AND mode = ? AND bybit_env = ? ORDER BY COALESCE(closed_at_ms, opened_at_ms) ASC, opened_at_ms ASC"
        )
        .all(mode, envScope) as Array<Record<string, unknown>>;
    } else if (mode) {
      rows = this.db
        .prepare(
          `SELECT * FROM positions WHERE status = 'CLOSED' AND mode = ? ${this.modeOnlyEnvFilterSql(mode)} ORDER BY COALESCE(closed_at_ms, opened_at_ms) ASC, opened_at_ms ASC`
        )
        .all(mode) as Array<Record<string, unknown>>;
    } else {
      rows = this.db
        .prepare(
          "SELECT * FROM positions WHERE status = 'CLOSED' ORDER BY COALESCE(closed_at_ms, opened_at_ms) ASC, opened_at_ms ASC"
        )
        .all() as Array<Record<string, unknown>>;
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

  private accountingCountsKey(mode: ExecutionMode, bybitEnv?: BybitEnvironment): string {
    if (mode === 'AUTO_LIVE') {
      const env = this.assertValidAutoLiveEnv(bybitEnv, 'accountingCountsKey');
      return `accounting_counts_v1:AUTO_LIVE:${env}`;
    }
    return 'accounting_counts_v1:SHADOW';
  }

  public getAccountingCounts(
    mode: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): { matched: number; fallback: number } {
    const key = this.accountingCountsKey(mode, bybitEnv);
    const saved = this.getKv<{ matched?: number; fallback?: number }>(key);
    return {
      matched:
        typeof saved?.matched === 'number' && Number.isFinite(saved.matched) && saved.matched >= 0
          ? Math.floor(saved.matched)
          : 0,
      fallback:
        typeof saved?.fallback === 'number' && Number.isFinite(saved.fallback) && saved.fallback >= 0
          ? Math.floor(saved.fallback)
          : 0,
    };
  }

  public incrementAccountingCount(
    mode: ExecutionMode,
    bybitEnv: BybitEnvironment | undefined,
    kind: 'matched' | 'fallback',
    updatedAtMs = Date.now()
  ): { matched: number; fallback: number } {
    return this.runInTransaction(() => {
      const key = this.accountingCountsKey(mode, bybitEnv);
      const cur = this.getAccountingCounts(mode, bybitEnv);
      const next = {
        matched: cur.matched + (kind === 'matched' ? 1 : 0),
        fallback: cur.fallback + (kind === 'fallback' ? 1 : 0),
      };
      this.setKv(key, next, updatedAtMs);
      return next;
    });
  }

  public promoteFallbackAccountingToMatched(
    mode: ExecutionMode,
    bybitEnv: BybitEnvironment | undefined,
    updatedAtMs = Date.now()
  ): { matched: number; fallback: number } {
    return this.runInTransaction(() => {
      const key = this.accountingCountsKey(mode, bybitEnv);
      const cur = this.getAccountingCounts(mode, bybitEnv);
      const next = {
        matched: cur.matched + 1,
        fallback: Math.max(0, cur.fallback - 1),
      };
      this.setKv(key, next, updatedAtMs);
      return next;
    });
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
      return;
    }
    this.setKv('kill_switch', state, updatedAtMs);
    if (!halted) {
      // Explicit global unlock clears global emergency halt and scoped halts cleanly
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
              'SELECT status, COUNT(*) as cnt FROM orders WHERE mode = ? AND bybit_env = ? GROUP BY status'
            )
            .all(mode, envScope) as Array<{ status: string; cnt: number }>)
        : mode
          ? (this.db
              .prepare(
                `SELECT status, COUNT(*) as cnt FROM orders WHERE mode = ? ${this.modeOnlyEnvFilterSql(mode)} GROUP BY status`
              )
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

  public getSleevePerfStats(
    mode?: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): Record<SleeveId, SleevePerfStats> {
    const envScope = this.normalizeEnvScope(mode, bybitEnv);
    const whereSql =
      mode && envScope
        ? 'WHERE mode = ? AND bybit_env = ?'
        : mode
          ? `WHERE mode = ? ${this.modeOnlyEnvFilterSql(mode)}`
          : '';
    const args: string[] = mode && envScope ? [mode, envScope] : mode ? [mode] : [];

    const posRows = this.db
      .prepare(
        `
        SELECT
          COALESCE(sleeve, 'E1_PURE') AS sleeve,
          SUM(CASE WHEN status = 'OPEN' THEN 1 ELSE 0 END) AS open_count,
          SUM(CASE WHEN status = 'CLOSED' THEN 1 ELSE 0 END) AS closed_count,
          SUM(
            CASE
              WHEN status = 'CLOSED' AND (COALESCE(realised_pnl_usd, 0) > 0 OR COALESCE(true_r, 0) > 0)
              THEN 1 ELSE 0
            END
          ) AS win_count,
          SUM(CASE WHEN status = 'CLOSED' THEN COALESCE(true_r, 0) ELSE 0 END) AS total_true_r,
          SUM(CASE WHEN status = 'CLOSED' THEN COALESCE(realised_pnl_usd, 0) ELSE 0 END) AS realised_pnl_usd
        FROM positions
        ${whereSql}
        GROUP BY COALESCE(sleeve, 'E1_PURE')
        `
      )
      .all(...args) as Array<{
      sleeve: string;
      open_count: number;
      closed_count: number;
      win_count: number;
      total_true_r: number;
      realised_pnl_usd: number;
    }>;

    const ordRows = this.db
      .prepare(
        `
        SELECT
          COALESCE(sleeve, 'E1_PURE') AS sleeve,
          SUM(CASE WHEN status = 'PENDING_LIMIT' THEN 1 ELSE 0 END) AS pending_count,
          SUM(CASE WHEN status = 'FILLED' THEN 1 ELSE 0 END) AS filled_count,
          SUM(CASE WHEN status = 'EXPIRED' THEN 1 ELSE 0 END) AS expired_count
        FROM orders
        ${whereSql}
        GROUP BY COALESCE(sleeve, 'E1_PURE')
        `
      )
      .all(...args) as Array<{
      sleeve: string;
      pending_count: number;
      filled_count: number;
      expired_count: number;
    }>;

    const makeEmpty = (sleeve: SleeveId): SleevePerfStats => ({
      sleeve,
      openCount: 0,
      pendingCount: 0,
      closedCount: 0,
      winCount: 0,
      winRatePct: null,
      totalTrueR: 0,
      realisedPnlUsd: 0,
      filledOrdersCount: 0,
      expiredOrdersCount: 0,
      fillRatePct: null,
    });

    const stats: Record<SleeveId, SleevePerfStats> = {
      E1_PURE: makeEmpty('E1_PURE'),
      S4B_XSEC: makeEmpty('S4B_XSEC'),
    };

    for (const r of posRows) {
      const s = stats[this.normalizeSleeve(r.sleeve)];
      s.openCount += Number(r.open_count ?? 0);
      s.closedCount += Number(r.closed_count ?? 0);
      s.winCount += Number(r.win_count ?? 0);
      s.totalTrueR += Number(r.total_true_r ?? 0);
      s.realisedPnlUsd += Number(r.realised_pnl_usd ?? 0);
    }

    for (const r of ordRows) {
      const s = stats[this.normalizeSleeve(r.sleeve)];
      s.pendingCount += Number(r.pending_count ?? 0);
      s.filledOrdersCount += Number(r.filled_count ?? 0);
      s.expiredOrdersCount += Number(r.expired_count ?? 0);
    }

    const cleanZero = (val: number): number => (Object.is(val, -0) ? 0 : val);
    for (const sleeve of ['E1_PURE', 'S4B_XSEC'] as const) {
      const s = stats[sleeve];
      s.winRatePct =
        s.closedCount > 0 ? Number(((s.winCount / s.closedCount) * 100).toFixed(1)) : null;
      s.totalTrueR = cleanZero(Number(s.totalTrueR.toFixed(3)));
      s.realisedPnlUsd = cleanZero(Number(s.realisedPnlUsd.toFixed(4)));
      const fillDenom = s.filledOrdersCount + s.expiredOrdersCount;
      s.fillRatePct =
        fillDenom > 0 ? Number(((s.filledOrdersCount / fillDenom) * 100).toFixed(1)) : null;
    }

    return stats;
  }

  private mapPhantomRow(row: Record<string, unknown>): PhantomTradeRecord {
    return {
      id: String(row.id),
      signalId: String(row.signal_id),
      sleeve: this.normalizeSleeve(row.sleeve),
      symbol: String(row.symbol),
      side: row.side === 'SHORT' ? 'SHORT' : 'LONG',
      gateKey: String(row.gate_key) as AttributionGateKey,
      gateDetail: String(row.gate_detail ?? ''),
      singleGate: Number(row.single_gate ?? 1) === 1,
      entryPrice: Number(row.entry_price),
      slPrice: Number(row.sl_price),
      trailR: Number(row.trail_r ?? 1.4),
      activationR: Number(row.activation_r ?? 0.4),
      limitTtlMs: Number(row.limit_ttl_ms ?? 2_700_000),
      timeStopHours: Number(row.time_stop_hours ?? 140),
      signalTsMs: Number(row.signal_ts_ms),
      mode: row.mode === 'AUTO_LIVE' ? 'AUTO_LIVE' : 'SHADOW',
      bybitEnv: (row.bybit_env ? String(row.bybit_env) : 'ALL') as BybitEnvironment | 'ALL',
      status: String(row.status) as PhantomTradeStatus,
      openedAtMs: row.opened_at_ms !== null && row.opened_at_ms !== undefined ? Number(row.opened_at_ms) : null,
      closedAtMs: row.closed_at_ms !== null && row.closed_at_ms !== undefined ? Number(row.closed_at_ms) : null,
      lastBarOpenMs:
        row.last_bar_open_ms !== null && row.last_bar_open_ms !== undefined ? Number(row.last_bar_open_ms) : null,
      extremePrice:
        row.extreme_price !== null && row.extreme_price !== undefined ? Number(row.extreme_price) : null,
      trailingActive: Number(row.trailing_active ?? 0) === 1,
      currentStop: Number(row.current_stop),
      exitPrice: row.exit_price !== null && row.exit_price !== undefined ? Number(row.exit_price) : null,
      trueR: row.true_r !== null && row.true_r !== undefined ? Number(row.true_r) : null,
      closeReason: row.close_reason !== null && row.close_reason !== undefined ? String(row.close_reason) : null,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  public insertPhantomTradesBatch(phantoms: readonly PhantomTradeRecord[]): number {
    if (phantoms.length === 0) return 0;
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO phantom_trades (
        id, signal_id, sleeve, symbol, side, gate_key, gate_detail, single_gate,
        entry_price, sl_price, trail_r, activation_r, limit_ttl_ms, time_stop_hours,
        signal_ts_ms, mode, bybit_env, status, opened_at_ms, closed_at_ms,
        last_bar_open_ms, extreme_price, trailing_active, current_stop,
        exit_price, true_r, close_reason, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let inserted = 0;
    this.runInTransaction(() => {
      for (const p of phantoms) {
        const envCol =
          p.mode === 'SHADOW'
            ? 'ALL'
            : this.assertValidAutoLiveEnv(p.bybitEnv, `PhantomTrade ${p.id}`);
        const res = stmt.run(
          p.id,
          p.signalId,
          p.sleeve,
          p.symbol,
          p.side,
          p.gateKey,
          p.gateDetail,
          p.singleGate ? 1 : 0,
          p.entryPrice,
          p.slPrice,
          p.trailR,
          p.activationR,
          p.limitTtlMs,
          p.timeStopHours,
          p.signalTsMs,
          p.mode,
          envCol,
          p.status,
          p.openedAtMs,
          p.closedAtMs,
          p.lastBarOpenMs,
          p.extremePrice,
          p.trailingActive ? 1 : 0,
          p.currentStop,
          p.exitPrice,
          p.trueR,
          p.closeReason,
          p.createdAtMs,
          p.updatedAtMs
        );
        inserted += Number(res.changes ?? 0);
      }
    });
    return inserted;
  }

  public getActivePhantomTrades(
    mode: ExecutionMode,
    bybitEnv?: BybitEnvironment,
    limit = 400
  ): PhantomTradeRecord[] {
    const envScope = this.normalizeEnvScope(mode, bybitEnv);
    const rows = envScope
      ? (this.db
          .prepare(
            `SELECT * FROM phantom_trades
             WHERE mode = ? AND bybit_env = ? AND status IN ('PENDING', 'OPEN')
             ORDER BY signal_ts_ms ASC
             LIMIT ?`
          )
          .all(mode, envScope, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT * FROM phantom_trades
             WHERE mode = ? ${this.modeOnlyEnvFilterSql(mode)} AND status IN ('PENDING', 'OPEN')
             ORDER BY signal_ts_ms ASC
             LIMIT ?`
          )
          .all(mode, limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapPhantomRow(r));
  }

  public updatePhantomTradesBatch(phantoms: readonly PhantomTradeRecord[]): void {
    if (phantoms.length === 0) return;
    const stmt = this.db.prepare(`
      UPDATE phantom_trades SET
        status = ?,
        opened_at_ms = ?,
        closed_at_ms = ?,
        last_bar_open_ms = ?,
        extreme_price = ?,
        trailing_active = ?,
        current_stop = ?,
        exit_price = ?,
        true_r = ?,
        close_reason = ?,
        updated_at_ms = ?
      WHERE id = ?
    `);
    this.runInTransaction(() => {
      for (const p of phantoms) {
        stmt.run(
          p.status,
          p.openedAtMs,
          p.closedAtMs,
          p.lastBarOpenMs,
          p.extremePrice,
          p.trailingActive ? 1 : 0,
          p.currentStop,
          p.exitPrice,
          p.trueR,
          p.closeReason,
          p.updatedAtMs,
          p.id
        );
      }
    });
  }

  public getRecentPhantomTrades(
    limit = 60,
    mode?: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): PhantomTradeRecord[] {
    const envScope = this.normalizeEnvScope(mode, bybitEnv);
    const rows =
      mode && envScope
        ? (this.db
            .prepare(
              `SELECT * FROM phantom_trades
               WHERE mode = ? AND bybit_env = ?
               ORDER BY signal_ts_ms DESC
               LIMIT ?`
            )
            .all(mode, envScope, limit) as Array<Record<string, unknown>>)
        : mode
          ? (this.db
              .prepare(
                `SELECT * FROM phantom_trades
                 WHERE mode = ? ${this.modeOnlyEnvFilterSql(mode)}
                 ORDER BY signal_ts_ms DESC
                 LIMIT ?`
              )
              .all(mode, limit) as Array<Record<string, unknown>>)
          : (this.db
              .prepare('SELECT * FROM phantom_trades ORDER BY signal_ts_ms DESC LIMIT ?')
              .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapPhantomRow(r));
  }

  public getPhantomGateAggregates(
    mode: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): Array<{
    gateKey: AttributionGateKey;
    totalIntercepted: number;
    pendingOrOpenCount: number;
    expiredCount: number;
    closedCount: number;
    winCount: number;
    sumTrueR: number;
    posR: number;
    negR: number;
  }> {
    const envScope = this.normalizeEnvScope(mode, bybitEnv);
    const whereSql = envScope
      ? 'WHERE mode = ? AND bybit_env = ?'
      : `WHERE mode = ? ${this.modeOnlyEnvFilterSql(mode)}`;
    const args: string[] = envScope ? [mode, envScope] : [mode];

    const liveRows = this.db
      .prepare(
        `
        SELECT
          gate_key,
          COUNT(*) AS total_intercepted,
          SUM(CASE WHEN status IN ('PENDING', 'OPEN') THEN 1 ELSE 0 END) AS active_count,
          SUM(CASE WHEN status = 'EXPIRED' THEN 1 ELSE 0 END) AS expired_count,
          SUM(CASE WHEN status = 'CLOSED' THEN 1 ELSE 0 END) AS closed_count,
          SUM(CASE WHEN status = 'CLOSED' AND COALESCE(true_r, 0) > 0 THEN 1 ELSE 0 END) AS win_count,
          SUM(CASE WHEN status = 'CLOSED' THEN COALESCE(true_r, 0) ELSE 0 END) AS sum_true_r,
          SUM(CASE WHEN status = 'CLOSED' AND COALESCE(true_r, 0) > 0 THEN COALESCE(true_r, 0) ELSE 0 END) AS pos_r,
          SUM(CASE WHEN status = 'CLOSED' AND COALESCE(true_r, 0) < 0 THEN ABS(COALESCE(true_r, 0)) ELSE 0 END) AS neg_r
        FROM phantom_trades
        ${whereSql}
        GROUP BY gate_key
        `
      )
      .all(...args) as Array<Record<string, unknown>>;

    const rollupRows = this.db
      .prepare(
        `
        SELECT
          gate_key,
          SUM(total_intercepted) AS total_intercepted,
          SUM(expired_count) AS expired_count,
          SUM(closed_count) AS closed_count,
          SUM(win_count) AS win_count,
          SUM(sum_true_r) AS sum_true_r,
          SUM(pos_r) AS pos_r,
          SUM(neg_r) AS neg_r
        FROM phantom_gate_rollups
        ${whereSql}
        GROUP BY gate_key
        `
      )
      .all(...args) as Array<Record<string, unknown>>;

    const merged = new Map<
      AttributionGateKey,
      {
        gateKey: AttributionGateKey;
        totalIntercepted: number;
        pendingOrOpenCount: number;
        expiredCount: number;
        closedCount: number;
        winCount: number;
        sumTrueR: number;
        posR: number;
        negR: number;
      }
    >();

    const ensure = (gateKey: AttributionGateKey) => {
      let cur = merged.get(gateKey);
      if (!cur) {
        cur = {
          gateKey,
          totalIntercepted: 0,
          pendingOrOpenCount: 0,
          expiredCount: 0,
          closedCount: 0,
          winCount: 0,
          sumTrueR: 0,
          posR: 0,
          negR: 0,
        };
        merged.set(gateKey, cur);
      }
      return cur;
    };

    for (const r of rollupRows) {
      const e = ensure(String(r.gate_key) as AttributionGateKey);
      e.totalIntercepted += Number(r.total_intercepted ?? 0);
      e.expiredCount += Number(r.expired_count ?? 0);
      e.closedCount += Number(r.closed_count ?? 0);
      e.winCount += Number(r.win_count ?? 0);
      e.sumTrueR += Number(r.sum_true_r ?? 0);
      e.posR += Number(r.pos_r ?? 0);
      e.negR += Number(r.neg_r ?? 0);
    }

    for (const r of liveRows) {
      const e = ensure(String(r.gate_key) as AttributionGateKey);
      e.totalIntercepted += Number(r.total_intercepted ?? 0);
      e.pendingOrOpenCount += Number(r.active_count ?? 0);
      e.expiredCount += Number(r.expired_count ?? 0);
      e.closedCount += Number(r.closed_count ?? 0);
      e.winCount += Number(r.win_count ?? 0);
      e.sumTrueR += Number(r.sum_true_r ?? 0);
      e.posR += Number(r.pos_r ?? 0);
      e.negR += Number(r.neg_r ?? 0);
    }

    return Array.from(merged.values());
  }

  /**
   * 1-GB-VPS protection: atomically folds settled phantom rows older than `cutoffMs` into
   * `phantom_gate_rollups` (per sleeve) and deletes the raw rows so SQLite disk/RAM stay bounded forever.
   */
  public pruneOldPhantomTrades(cutoffMs: number, nowMs = Date.now()): number {
    let pruned = 0;
    this.runInTransaction(() => {
      const oldGroups = this.db
        .prepare(
          `
          SELECT
            mode,
            bybit_env,
            COALESCE(sleeve, 'E1_PURE') AS sleeve,
            gate_key,
            COUNT(*) AS total_intercepted,
            SUM(CASE WHEN status = 'EXPIRED' THEN 1 ELSE 0 END) AS expired_count,
            SUM(CASE WHEN status = 'CLOSED' THEN 1 ELSE 0 END) AS closed_count,
            SUM(CASE WHEN status = 'CLOSED' AND COALESCE(true_r, 0) > 0 THEN 1 ELSE 0 END) AS win_count,
            SUM(CASE WHEN status = 'CLOSED' THEN COALESCE(true_r, 0) ELSE 0 END) AS sum_true_r,
            SUM(CASE WHEN status = 'CLOSED' AND COALESCE(true_r, 0) > 0 THEN COALESCE(true_r, 0) ELSE 0 END) AS pos_r,
            SUM(CASE WHEN status = 'CLOSED' AND COALESCE(true_r, 0) < 0 THEN ABS(COALESCE(true_r, 0)) ELSE 0 END) AS neg_r
          FROM phantom_trades
          WHERE status IN ('CLOSED', 'EXPIRED') AND COALESCE(closed_at_ms, updated_at_ms) < ?
          GROUP BY mode, bybit_env, COALESCE(sleeve, 'E1_PURE'), gate_key
          `
        )
        .all(cutoffMs) as Array<Record<string, unknown>>;

      if (oldGroups.length === 0) return;

      const upsertRollup = this.db.prepare(`
        INSERT INTO phantom_gate_rollups (
          mode, bybit_env, sleeve, gate_key, total_intercepted, expired_count, closed_count,
          win_count, sum_true_r, pos_r, neg_r, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(mode, bybit_env, sleeve, gate_key) DO UPDATE SET
          total_intercepted = phantom_gate_rollups.total_intercepted + excluded.total_intercepted,
          expired_count = phantom_gate_rollups.expired_count + excluded.expired_count,
          closed_count = phantom_gate_rollups.closed_count + excluded.closed_count,
          win_count = phantom_gate_rollups.win_count + excluded.win_count,
          sum_true_r = phantom_gate_rollups.sum_true_r + excluded.sum_true_r,
          pos_r = phantom_gate_rollups.pos_r + excluded.pos_r,
          neg_r = phantom_gate_rollups.neg_r + excluded.neg_r,
          updated_at_ms = excluded.updated_at_ms
      `);

      for (const g of oldGroups) {
        upsertRollup.run(
          String(g.mode),
          String(g.bybit_env),
          this.normalizeSleeve(g.sleeve),
          String(g.gate_key),
          Number(g.total_intercepted ?? 0),
          Number(g.expired_count ?? 0),
          Number(g.closed_count ?? 0),
          Number(g.win_count ?? 0),
          Number(g.sum_true_r ?? 0),
          Number(g.pos_r ?? 0),
          Number(g.neg_r ?? 0),
          nowMs
        );
      }

      const del = this.db
        .prepare(
          `DELETE FROM phantom_trades WHERE status IN ('CLOSED', 'EXPIRED') AND COALESCE(closed_at_ms, updated_at_ms) < ?`
        )
        .run(cutoffMs);
      pruned = Number(del.changes ?? 0);
    });
    return pruned;
  }

  public getMissedFillStatsBySleeve(
    mode?: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): Record<SleeveId, { closedCount: number; winCount: number; sumTrueR: number }> {
    const out: Record<SleeveId, { closedCount: number; winCount: number; sumTrueR: number }> = {
      E1_PURE: { closedCount: 0, winCount: 0, sumTrueR: 0 },
      S4B_XSEC: { closedCount: 0, winCount: 0, sumTrueR: 0 },
    };
    const envScope = this.normalizeEnvScope(mode, bybitEnv);
    const baseSelect = `SELECT
        COALESCE(sleeve, 'E1_PURE') AS sleeve,
        COUNT(*) AS closed_count,
        SUM(CASE WHEN COALESCE(true_r, 0) > 0 THEN 1 ELSE 0 END) AS win_count,
        COALESCE(SUM(COALESCE(true_r, 0)), 0) AS sum_true_r
      FROM phantom_trades
      WHERE status = 'CLOSED'
        AND true_r IS NOT NULL
        AND gate_key IN ('EXEC_POSTONLY_EXPIRED', 'EXEC_POSTONLY_REJECTED')`;
    const rows =
      mode && envScope
        ? (this.db
            .prepare(`${baseSelect} AND mode = ? AND bybit_env = ? GROUP BY COALESCE(sleeve, 'E1_PURE')`)
            .all(mode, envScope) as Array<Record<string, unknown>>)
        : mode
          ? (this.db
              .prepare(
                `${baseSelect} AND mode = ? ${this.modeOnlyEnvFilterSql(mode)} GROUP BY COALESCE(sleeve, 'E1_PURE')`
              )
              .all(mode) as Array<Record<string, unknown>>)
          : (this.db
              .prepare(`${baseSelect} GROUP BY COALESCE(sleeve, 'E1_PURE')`)
              .all() as Array<Record<string, unknown>>);

    const rollupBaseSelect = `SELECT
        COALESCE(sleeve, 'E1_PURE') AS sleeve,
        COALESCE(SUM(closed_count), 0) AS closed_count,
        COALESCE(SUM(win_count), 0) AS win_count,
        COALESCE(SUM(sum_true_r), 0) AS sum_true_r
      FROM phantom_gate_rollups
      WHERE gate_key IN ('EXEC_POSTONLY_EXPIRED', 'EXEC_POSTONLY_REJECTED')`;
    const rollupRows =
      mode && envScope
        ? (this.db
            .prepare(`${rollupBaseSelect} AND mode = ? AND bybit_env = ? GROUP BY COALESCE(sleeve, 'E1_PURE')`)
            .all(mode, envScope) as Array<Record<string, unknown>>)
        : mode
          ? (this.db
              .prepare(
                `${rollupBaseSelect} AND mode = ? ${this.modeOnlyEnvFilterSql(mode)} GROUP BY COALESCE(sleeve, 'E1_PURE')`
              )
              .all(mode) as Array<Record<string, unknown>>)
          : (this.db
              .prepare(`${rollupBaseSelect} GROUP BY COALESCE(sleeve, 'E1_PURE')`)
              .all() as Array<Record<string, unknown>>);

    for (const r of [...rollupRows, ...rows]) {
      const sleeve = String(r.sleeve ?? 'E1_PURE');
      if (sleeve !== 'E1_PURE' && sleeve !== 'S4B_XSEC') continue;
      out[sleeve] = {
        closedCount: out[sleeve].closedCount + Number(r.closed_count ?? 0),
        winCount: out[sleeve].winCount + Number(r.win_count ?? 0),
        sumTrueR: out[sleeve].sumTrueR + Number(r.sum_true_r ?? 0),
      };
    }
    return out;
  }

  public getFilledOrdersForAttribution(
    limit = 500,
    mode?: ExecutionMode,
    bybitEnv?: BybitEnvironment
  ): Array<{
    orderLinkId?: string;
    symbol?: string;
    side: 'LONG' | 'SHORT';
    sleeve: SleeveId;
    limitPrice: number;
    fillPrice: number;
  }> {
    const envScope = this.normalizeEnvScope(mode, bybitEnv);
    const rows =
      mode && envScope
        ? (this.db
            .prepare(
              `SELECT order_link_id, symbol, side, COALESCE(sleeve, 'E1_PURE') AS sleeve, limit_price, fill_price
               FROM orders
               WHERE status = 'FILLED' AND fill_price IS NOT NULL AND fill_price > 0
                 AND mode = ? AND bybit_env = ?
               ORDER BY filled_at_ms DESC
               LIMIT ?`
            )
            .all(mode, envScope, limit) as Array<Record<string, unknown>>)
        : mode
          ? (this.db
              .prepare(
                `SELECT order_link_id, symbol, side, COALESCE(sleeve, 'E1_PURE') AS sleeve, limit_price, fill_price
                 FROM orders
                 WHERE status = 'FILLED' AND fill_price IS NOT NULL AND fill_price > 0
                   AND mode = ? ${this.modeOnlyEnvFilterSql(mode)}
                 ORDER BY filled_at_ms DESC
                 LIMIT ?`
              )
              .all(mode, limit) as Array<Record<string, unknown>>)
          : (this.db
              .prepare(
                `SELECT order_link_id, symbol, side, COALESCE(sleeve, 'E1_PURE') AS sleeve, limit_price, fill_price
                 FROM orders
                 WHERE status = 'FILLED' AND fill_price IS NOT NULL AND fill_price > 0
                 ORDER BY filled_at_ms DESC
                 LIMIT ?`
              )
              .all(limit) as Array<Record<string, unknown>>);

    return rows.map((r) => ({
      orderLinkId: r.order_link_id ? String(r.order_link_id) : undefined,
      symbol: r.symbol ? String(r.symbol) : undefined,
      side: r.side === 'SHORT' ? 'SHORT' : 'LONG',
      sleeve: this.normalizeSleeve(r.sleeve),
      limitPrice: Number(r.limit_price),
      fillPrice: Number(r.fill_price),
    }));
  }

  /**
   * 1-GB-VPS protection ([P1-EL-04]): prune breadth snapshots older than cutoffMs while
   * always preserving the single most recent snapshot so getLatestBreadthSnapshot() never empties.
   */
  public pruneOldBreadthSnapshots(cutoffMs: number): number {
    const res = this.db
      .prepare(
        `DELETE FROM breadth
         WHERE timestamp_ms < ?
           AND timestamp_ms < COALESCE((SELECT MAX(timestamp_ms) FROM breadth), 0)`
      )
      .run(cutoffMs);
    return Number(res.changes ?? 0);
  }

  /**
   * 1-GB-VPS protection: compact historical breadth snapshots older than keepFullSinceMs by
   * stripping the per-symbol breakdown array (`symbols: []`) while preserving all aggregate
   * breadth/vol metrics and keeping the latest snapshot (and recent 48h window) intact.
   */
  public compactHistoricalBreadthSnapshots(keepFullSinceMs: number): number {
    let compacted = 0;
    this.runInTransaction(() => {
      const candidates = this.db
        .prepare(
          `SELECT timestamp_ms, snapshot_json
           FROM breadth
           WHERE timestamp_ms < ?
             AND timestamp_ms < COALESCE((SELECT MAX(timestamp_ms) FROM breadth), 0)
             AND snapshot_json NOT LIKE '%"symbols":[]%'`
        )
        .all(keepFullSinceMs) as Array<{ timestamp_ms: number; snapshot_json: string }>;

      if (candidates.length === 0) return;
      const updateStmt = this.db.prepare('UPDATE breadth SET snapshot_json = ? WHERE timestamp_ms = ?');

      for (const row of candidates) {
        try {
          const parsed = JSON.parse(String(row.snapshot_json)) as Record<string, unknown>;
          if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.symbols)) continue;
          if (parsed.symbols.length === 0) continue;
          parsed.symbols = [];
          updateStmt.run(JSON.stringify(parsed), Number(row.timestamp_ms));
          compacted += 1;
        } catch {
          // Skip malformed historical payloads without aborting compaction
        }
      }
    });
    return compacted;
  }

  /**
   * 1-GB-VPS protection ([P1-EL-04]): prune historical signals older than cutoffMs.
   */
  public pruneOldSignals(cutoffMs: number): number {
    const res = this.db
      .prepare('DELETE FROM signals WHERE entry_ts_ms < ? AND created_at_ms < ?')
      .run(cutoffMs, cutoffMs);
    return Number(res.changes ?? 0);
  }

  /**
   * 1-GB-VPS protection: prune terminal (closed/expired/invalidated) radar setups older than
   * cutoffMs while always preserving ACTIVE and FILLED_SHADOW setups.
   */
  public pruneOldClosedRadarSetups(cutoffMs: number): number {
    const res = this.db
      .prepare(
        `DELETE FROM radar_setups
         WHERE status NOT IN ('ACTIVE', 'FILLED_SHADOW')
           AND updated_at_ms < ?`
      )
      .run(cutoffMs);
    return Number(res.changes ?? 0);
  }

  public pruneHistoricalTables(
    nowMs = Date.now(),
    options: {
      breadthRetentionDays?: number;
      breadthCompactHours?: number;
      signalsRetentionDays?: number;
      radarRetentionDays?: number;
    } = {}
  ): {
    breadthDeleted: number;
    breadthCompacted: number;
    signalsDeleted: number;
    radarDeleted: number;
  } {
    const hourMs = 3_600_000;
    const dayMs = 24 * hourMs;
    const breadthRetentionDays = options.breadthRetentionDays ?? 30;
    const breadthCompactHours = options.breadthCompactHours ?? 48;
    const signalsRetentionDays = options.signalsRetentionDays ?? 90;
    const radarRetentionDays = options.radarRetentionDays ?? 180;
    const breadthDeleted = this.pruneOldBreadthSnapshots(nowMs - breadthRetentionDays * dayMs);
    const breadthCompacted = this.compactHistoricalBreadthSnapshots(nowMs - breadthCompactHours * hourMs);
    const signalsDeleted = this.pruneOldSignals(nowMs - signalsRetentionDays * dayMs);
    const radarDeleted = this.pruneOldClosedRadarSetups(nowMs - radarRetentionDays * dayMs);
    return { breadthDeleted, breadthCompacted, signalsDeleted, radarDeleted };
  }

  /**
   * INV_09 audit helper: counts any legacy AUTO_LIVE rows contaminated with unscoped bybit_env = 'ALL'.
   */
  public countUnscopedAutoLiveRows(): { orders: number; positions: number; phantoms: number } {
    const countTable = (table: 'orders' | 'positions' | 'phantom_trades'): number => {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM ${table} WHERE mode = 'AUTO_LIVE' AND (bybit_env IS NULL OR bybit_env NOT IN ('DEMO', 'TESTNET', 'MAINNET'))`
        )
        .get() as { cnt?: number } | undefined;
      return Number(row?.cnt ?? 0);
    };
    return {
      orders: countTable('orders'),
      positions: countTable('positions'),
      phantoms: countTable('phantom_trades'),
    };
  }

  private runtimeConfigOverridesKey(bybitEnv?: BybitEnvironment): string {
    if (bybitEnv !== undefined) {
      const env = this.assertValidAutoLiveEnv(bybitEnv, 'runtimeConfigOverridesKey');
      return `runtime_config_overrides:${env}`;
    }
    return 'runtime_config_overrides';
  }

  public getRuntimeConfigOverrides(bybitEnv?: BybitEnvironment): Partial<RuntimeConfig> | null {
    if (bybitEnv !== undefined) {
      const env = this.assertValidAutoLiveEnv(bybitEnv, 'getRuntimeConfigOverrides');
      const scoped = this.getKv<Partial<RuntimeConfig>>(this.runtimeConfigOverridesKey(env));
      if (scoped !== null) {
        return scoped;
      }
      // Backwards-compatible migration for legacy unscoped key:
      // Fail-closed for MAINNET (INV_09): NEVER inherit an untagged/DEMO legacy override into MAINNET!
      const legacy = this.getKv<Partial<RuntimeConfig>>('runtime_config_overrides');
      if (!legacy) return null;
      if (env === 'MAINNET') {
        return legacy.bybitEnvironment === 'MAINNET' ? legacy : null;
      }
      if (legacy.bybitEnvironment && legacy.bybitEnvironment !== env) {
        return null;
      }
      return legacy;
    }

    const legacy = this.getKv<Partial<RuntimeConfig>>('runtime_config_overrides');
    if (legacy !== null) return legacy;
    const latestScoped = this.db
      .prepare(
        "SELECT value FROM kv WHERE key LIKE 'runtime_config_overrides:%' ORDER BY updated_at_ms DESC LIMIT 1"
      )
      .get() as { value?: string } | undefined;
    if (!latestScoped?.value) return null;
    try {
      return JSON.parse(latestScoped.value) as Partial<RuntimeConfig>;
    } catch {
      return null;
    }
  }

  public saveRuntimeConfigOverrides(
    overrides: Partial<RuntimeConfig>,
    bybitEnv?: BybitEnvironment
  ): void {
    const key = this.runtimeConfigOverridesKey(bybitEnv);
    const payload: Partial<RuntimeConfig> =
      bybitEnv !== undefined ? { ...overrides, bybitEnvironment: bybitEnv } : overrides;
    this.setKv(key, payload);
  }

  // --- Standalone Read-Only Bear Pennant Radar Storage (Isolated Table `radar_setups`) ---

  private mapRadarSetupRow(row: Record<string, unknown>): RadarSetupRecord {
    return {
      id: String(row.id),
      symbol: String(row.symbol),
      timeframe: '4h',
      side: 'SHORT',
      signalTsMs: Number(row.signal_ts_ms),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
      grade: (row.grade === 'A' || row.grade === 'B' ? row.grade : 'C') as RadarGrade,
      score: Number(row.score),
      retestLimitPrice: Number(row.retest_limit_price),
      frontRunLimitPrice: Number(row.front_run_limit_price),
      slPrice: Number(row.sl_price),
      slDistPct: Number(row.sl_dist_pct),
      tp1Price: Number(row.tp1_price),
      tp2RefPrice: Number(row.tp2_ref_price),
      runawayPrice: Number(row.runaway_price),
      upperInvalidatePrice: Number(row.upper_invalidate_price),
      expiryTsMs: Number(row.expiry_ts_ms),
      atr14: Number(row.atr14),
      status: String(row.status) as RadarSetupStatus,
      statusReason: row.status_reason == null ? null : String(row.status_reason),
      shadowEntryPrice: row.shadow_entry_price == null ? null : Number(row.shadow_entry_price),
      shadowEntryTsMs: row.shadow_entry_ts_ms == null ? null : Number(row.shadow_entry_ts_ms),
      shadowTp1Hit: Number(row.shadow_tp1_hit ?? 0) === 1,
      shadowStopPrice: row.shadow_stop_price == null ? null : Number(row.shadow_stop_price),
      shadowExitPrice: row.shadow_exit_price == null ? null : Number(row.shadow_exit_price),
      shadowExitTsMs: row.shadow_exit_ts_ms == null ? null : Number(row.shadow_exit_ts_ms),
      shadowNetR: row.shadow_net_r == null ? null : Number(row.shadow_net_r),
      userDecision: String(row.user_decision ?? 'UNDECIDED') as RadarUserDecision,
      userNote: row.user_note == null ? null : String(row.user_note),
      userDecidedAtMs: row.user_decided_at_ms == null ? null : Number(row.user_decided_at_ms),
      factors: JSON.parse(String(row.factors_json)) as RadarGradingFactors,
      geometry: JSON.parse(String(row.geometry_json)) as RadarGeometrySnapshot,
      aiReview: row.ai_review_json ? (JSON.parse(String(row.ai_review_json)) as RadarAiReview) : null,
    };
  }

  public insertRadarSetupIfAbsent(setup: RadarSetupRecord): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO radar_setups (
          id, symbol, timeframe, side, signal_ts_ms, created_at_ms, updated_at_ms,
          grade, score, retest_limit_price, front_run_limit_price, sl_price, sl_dist_pct,
          tp1_price, tp2_ref_price, runaway_price, upper_invalidate_price, expiry_ts_ms, atr14,
          status, status_reason, shadow_entry_price, shadow_entry_ts_ms, shadow_tp1_hit,
          shadow_stop_price, shadow_exit_price, shadow_exit_ts_ms, shadow_net_r,
          user_decision, user_note, user_decided_at_ms, factors_json, geometry_json, ai_review_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        setup.id,
        setup.symbol,
        setup.timeframe,
        setup.side,
        setup.signalTsMs,
        setup.createdAtMs,
        setup.updatedAtMs,
        setup.grade,
        setup.score,
        setup.retestLimitPrice,
        setup.frontRunLimitPrice,
        setup.slPrice,
        setup.slDistPct,
        setup.tp1Price,
        setup.tp2RefPrice,
        setup.runawayPrice,
        setup.upperInvalidatePrice,
        setup.expiryTsMs,
        setup.atr14,
        setup.status,
        setup.statusReason,
        setup.shadowEntryPrice,
        setup.shadowEntryTsMs,
        setup.shadowTp1Hit ? 1 : 0,
        setup.shadowStopPrice,
        setup.shadowExitPrice,
        setup.shadowExitTsMs,
        setup.shadowNetR,
        setup.userDecision,
        setup.userNote,
        setup.userDecidedAtMs,
        JSON.stringify(setup.factors),
        JSON.stringify(setup.geometry),
        setup.aiReview ? JSON.stringify(setup.aiReview) : null
      );
    return Number(res.changes ?? 0) > 0;
  }

  public getRadarSetupById(id: string): RadarSetupRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM radar_setups WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRadarSetupRow(row) : null;
  }

  public getLatestRadarSignalTsMsBySymbol(symbol: string, upToTsMs?: number): number | null {
    const row =
      typeof upToTsMs === 'number' && Number.isFinite(upToTsMs)
        ? (this.db
            .prepare(
              `SELECT MAX(signal_ts_ms) AS max_ts FROM radar_setups WHERE symbol = ? AND signal_ts_ms <= ?`
            )
            .get(symbol, upToTsMs) as { max_ts?: number | null } | undefined)
        : (this.db
            .prepare(`SELECT MAX(signal_ts_ms) AS max_ts FROM radar_setups WHERE symbol = ?`)
            .get(symbol) as { max_ts?: number | null } | undefined);
    return typeof row?.max_ts === 'number' && Number.isFinite(row.max_ts) ? row.max_ts : null;
  }

  public ping(): boolean {
    try {
      const row = this.db.prepare('SELECT 1 AS ok').get() as { ok?: number } | undefined;
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  public listRadarSetups(limit = 100): RadarSetupRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM radar_setups ORDER BY signal_ts_ms DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRadarSetupRow(r));
  }

  public listRadarSetupsByStatuses(statuses: readonly RadarSetupStatus[]): RadarSetupRecord[] {
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT * FROM radar_setups WHERE status IN (${placeholders}) ORDER BY signal_ts_ms DESC`
      )
      .all(...statuses) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRadarSetupRow(r));
  }

  public updateRadarSetupLifecycle(
    id: string,
    patch: {
      status: RadarSetupStatus;
      statusReason: string | null;
      shadowEntryPrice: number | null;
      shadowEntryTsMs: number | null;
      shadowTp1Hit: boolean;
      shadowStopPrice: number | null;
      shadowExitPrice: number | null;
      shadowExitTsMs: number | null;
      shadowNetR: number | null;
      updatedAtMs?: number;
    }
  ): void {
    this.db
      .prepare(
        `UPDATE radar_setups
         SET status = ?, status_reason = ?, shadow_entry_price = ?, shadow_entry_ts_ms = ?,
             shadow_tp1_hit = ?, shadow_stop_price = ?, shadow_exit_price = ?, shadow_exit_ts_ms = ?,
             shadow_net_r = ?, updated_at_ms = ?
         WHERE id = ?`
      )
      .run(
        patch.status,
        patch.statusReason,
        patch.shadowEntryPrice,
        patch.shadowEntryTsMs,
        patch.shadowTp1Hit ? 1 : 0,
        patch.shadowStopPrice,
        patch.shadowExitPrice,
        patch.shadowExitTsMs,
        patch.shadowNetR,
        patch.updatedAtMs ?? Date.now(),
        id
      );
  }

  public updateRadarUserDecision(
    id: string,
    decision: RadarUserDecision,
    note: string | null,
    nowMs = Date.now()
  ): RadarSetupRecord | null {
    this.db
      .prepare(
        `UPDATE radar_setups
         SET user_decision = ?, user_note = ?, user_decided_at_ms = ?, updated_at_ms = ?
         WHERE id = ?`
      )
      .run(decision, note, nowMs, nowMs, id);
    return this.getRadarSetupById(id);
  }

  public updateRadarAiReview(
    id: string,
    review: RadarAiReview,
    nowMs = Date.now()
  ): RadarSetupRecord | null {
    this.db
      .prepare(
        `UPDATE radar_setups
         SET ai_review_json = ?, updated_at_ms = ?
         WHERE id = ?`
      )
      .run(JSON.stringify(review), nowMs, id);
    return this.getRadarSetupById(id);
  }

  public close(): void {
    if (!this.readOnly) {
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // Ignore checkpoint errors on read-only or closed handles
      }
    }
    this.db.close();
  }
}
