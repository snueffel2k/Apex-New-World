import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OhlcvBar } from '../../shared/types.ts';
import { normalizeBybitSymbol } from '../../shared/universe.ts';
import type { PitFundingEvent, PitInstrumentMeta, PitOiRow } from './bybitPublicPitClient.ts';

export const DEFAULT_RESEARCH_PIT_DB_PATH = path.join('data', 'research_pit_48m.sqlite');
export const DAY_MS = 86_400_000;
export const FOUR_HOUR_MS_PIT = 14_400_000;
export const ONE_HOUR_MS_PIT = 3_600_000;

export interface PitKlineRow extends OhlcvBar {
  turnover: number;
}

export interface PitOiCoverageEntry {
  symbol: string;
  interval: '1h' | '4h';
  expectedBars: number;
  actualBars: number;
  coveragePct: number;
  maxGapHours: number;
  unitFlipWarnings: number;
  minRatio: number | null;
  maxRatio: number | null;
}

export interface PitOiCoverageReport {
  interval: '1h' | '4h';
  startMs: number;
  endMs: number;
  symbolsEvaluated: number;
  top30Symbols: number;
  top30MedianCoveragePct: number;
  top30MinCoveragePct: number;
  top30Ge99PctCount: number;
  overallMedianCoveragePct: number;
  factor2JumpCount: number;
  entries: PitOiCoverageEntry[];
}

export interface StoredPitManifest {
  pit_snapshot_id: string;
  created_at_ms: number;
  universe_hash: string;
  specs_hash: string;
  payload_json: string;
}

/**
 * Isolated Research PIT SQLite Store (`node:sqlite`, WAL mode).
 * Strictly separated from production `src/server/db/sqliteStoreV7.ts`.
 */
export class ResearchPitStore {
  public readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dbPath = DEFAULT_RESEARCH_PIT_DB_PATH) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pit_instruments (
        symbol TEXT PRIMARY KEY,
        contract_type TEXT NOT NULL,
        quote_coin TEXT NOT NULL,
        status TEXT NOT NULL,
        launch_time_ms INTEGER,
        delivery_time_ms INTEGER,
        funding_interval_min INTEGER NOT NULL DEFAULT 480,
        min_qty REAL NOT NULL,
        qty_step REAL NOT NULL,
        tick_size REAL NOT NULL,
        min_notional_usd REAL NOT NULL,
        max_leverage REAL NOT NULL,
        is_pre_listing INTEGER NOT NULL DEFAULT 0,
        first_closed_1d_ms INTEGER,
        first_closed_1h_ms INTEGER,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pit_klines (
        symbol TEXT NOT NULL,
        interval TEXT NOT NULL,
        open_time INTEGER NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume REAL NOT NULL,
        turnover REAL NOT NULL,
        PRIMARY KEY (symbol, interval, open_time)
      );
      CREATE INDEX IF NOT EXISTS idx_pit_klines_sym_iv_ts
        ON pit_klines(symbol, interval, open_time);

      CREATE TABLE IF NOT EXISTS pit_funding (
        symbol TEXT NOT NULL,
        ts_ms INTEGER NOT NULL,
        funding_rate REAL NOT NULL,
        derived_interval_min INTEGER,
        PRIMARY KEY (symbol, ts_ms)
      );
      CREATE INDEX IF NOT EXISTS idx_pit_funding_sym_ts
        ON pit_funding(symbol, ts_ms);

      CREATE TABLE IF NOT EXISTS pit_oi (
        symbol TEXT NOT NULL,
        interval TEXT NOT NULL,
        ts_ms INTEGER NOT NULL,
        single_oi REAL NOT NULL,
        raw_open_interest REAL,
        unit_ratio REAL,
        PRIMARY KEY (symbol, interval, ts_ms)
      );
      CREATE INDEX IF NOT EXISTS idx_pit_oi_sym_iv_ts
        ON pit_oi(symbol, interval, ts_ms);

      CREATE TABLE IF NOT EXISTS pit_manifests (
        pit_snapshot_id TEXT PRIMARY KEY,
        created_at_ms INTEGER NOT NULL,
        universe_hash TEXT NOT NULL,
        specs_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pit_sync_ranges (
        symbol TEXT NOT NULL,
        kind TEXT NOT NULL,
        requested_start_ms INTEGER NOT NULL,
        requested_end_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (symbol, kind)
      );
    `);
  }

  public close(): void {
    this.db.close();
  }

  public upsertInstruments(items: readonly PitInstrumentMeta[], updatedAtMs = Date.now()): void {
    const stmt = this.db.prepare(`
      INSERT INTO pit_instruments (
        symbol, contract_type, quote_coin, status, launch_time_ms, delivery_time_ms,
        funding_interval_min, min_qty, qty_step, tick_size, min_notional_usd,
        max_leverage, is_pre_listing, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol) DO UPDATE SET
        contract_type = excluded.contract_type,
        quote_coin = excluded.quote_coin,
        status = excluded.status,
        launch_time_ms = excluded.launch_time_ms,
        delivery_time_ms = excluded.delivery_time_ms,
        funding_interval_min = excluded.funding_interval_min,
        min_qty = excluded.min_qty,
        qty_step = excluded.qty_step,
        tick_size = excluded.tick_size,
        min_notional_usd = excluded.min_notional_usd,
        max_leverage = excluded.max_leverage,
        is_pre_listing = excluded.is_pre_listing,
        updated_at_ms = excluded.updated_at_ms
    `);
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      for (const item of items) {
        stmt.run(
          normalizeBybitSymbol(item.symbol),
          item.contractType,
          item.quoteCoin,
          item.status,
          item.launchTimeMs,
          item.deliveryTimeMs,
          item.fundingIntervalMin,
          item.minQty,
          item.qtyStep,
          item.tickSize,
          item.minNotionalUsd,
          item.maxLeverage,
          item.isPreListing ? 1 : 0,
          updatedAtMs
        );
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  public getInstruments(): PitInstrumentMeta[] {
    const rows = this.db
      .prepare('SELECT * FROM pit_instruments ORDER BY symbol ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      symbol: String(r.symbol),
      contractType: String(r.contract_type),
      quoteCoin: String(r.quote_coin),
      status: String(r.status),
      launchTimeMs: r.launch_time_ms === null ? null : Number(r.launch_time_ms),
      deliveryTimeMs: r.delivery_time_ms === null ? null : Number(r.delivery_time_ms),
      fundingIntervalMin: Number(r.funding_interval_min),
      minQty: Number(r.min_qty),
      qtyStep: Number(r.qty_step),
      tickSize: Number(r.tick_size),
      minNotionalUsd: Number(r.min_notional_usd),
      maxLeverage: Number(r.max_leverage),
      isPreListing: Number(r.is_pre_listing) === 1,
    }));
  }

  public upsertKlines(
    symbol: string,
    interval: '1h' | '4h' | '1D',
    bars: readonly PitKlineRow[]
  ): void {
    const norm = normalizeBybitSymbol(symbol);
    if (bars.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO pit_klines (
        symbol, interval, open_time, open, high, low, close, volume, turnover
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, interval, open_time) DO UPDATE SET
        open = excluded.open,
        high = excluded.high,
        low = excluded.low,
        close = excluded.close,
        volume = excluded.volume,
        turnover = excluded.turnover
    `);
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      for (const b of bars) {
        stmt.run(norm, interval, b.open_time, b.open, b.high, b.low, b.close, b.volume, b.turnover);
      }
      if (interval === '1D' || interval === '1h') {
        const col = interval === '1D' ? 'first_closed_1d_ms' : 'first_closed_1h_ms';
        const minRow = this.db
          .prepare('SELECT MIN(open_time) AS min_ts FROM pit_klines WHERE symbol = ? AND interval = ?')
          .get(norm, interval) as { min_ts: number | null };
        if (minRow.min_ts !== null) {
          this.db
            .prepare(`UPDATE pit_instruments SET ${col} = ? WHERE symbol = ?`)
            .run(minRow.min_ts, norm);
        }
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  public getKlines(
    symbol: string,
    interval: '1h' | '4h' | '1D',
    startMs?: number,
    endMs?: number
  ): PitKlineRow[] {
    const norm = normalizeBybitSymbol(symbol);
    const clauses = ['symbol = ?', 'interval = ?'];
    const args: Array<string | number> = [norm, interval];
    if (startMs !== undefined) {
      clauses.push('open_time >= ?');
      args.push(startMs);
    }
    if (endMs !== undefined) {
      clauses.push('open_time <= ?');
      args.push(endMs);
    }
    const rows = this.db
      .prepare(
        `SELECT open_time, open, high, low, close, volume, turnover
         FROM pit_klines
         WHERE ${clauses.join(' AND ')}
         ORDER BY open_time ASC`
      )
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      open_time: Number(r.open_time),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume),
      turnover: Number(r.turnover),
    }));
  }

  /**
   * Computes causal listing maturity strictly from the earliest closed `1D` or `1h` kline timestamp.
   * NEVER reads Bybit `launchTime` metadata (eliminates +1024d/+1078d legacy sentinels).
   */
  public getFirstClosedKlineMs(symbol: string): {
    first1dMs: number | null;
    first1hMs: number | null;
    effectiveFirstMs: number | null;
  } {
    const norm = normalizeBybitSymbol(symbol);
    const r1d = this.db
      .prepare('SELECT MIN(open_time) AS min_ts FROM pit_klines WHERE symbol = ? AND interval = ?')
      .get(norm, '1D') as { min_ts: number | null };
    const r1h = this.db
      .prepare('SELECT MIN(open_time) AS min_ts FROM pit_klines WHERE symbol = ? AND interval = ?')
      .get(norm, '1h') as { min_ts: number | null };
    const first1dMs = r1d.min_ts === null ? null : Number(r1d.min_ts);
    const first1hMs = r1h.min_ts === null ? null : Number(r1h.min_ts);
    const effectiveFirstMs = first1dMs ?? first1hMs;
    return { first1dMs, first1hMs, effectiveFirstMs };
  }

  public computeFirstCandleAgeDays(symbol: string, asOfMs: number): number | null {
    const { effectiveFirstMs } = this.getFirstClosedKlineMs(symbol);
    if (effectiveFirstMs === null || asOfMs < effectiveFirstMs) return null;
    return (asOfMs - effectiveFirstMs) / DAY_MS;
  }

  public upsertFundingEvents(symbol: string, events: readonly PitFundingEvent[]): void {
    const norm = normalizeBybitSymbol(symbol);
    if (events.length === 0) return;
    const sorted = [...events].sort((a, b) => a.tsMs - b.tsMs);
    const stmt = this.db.prepare(`
      INSERT INTO pit_funding (symbol, ts_ms, funding_rate, derived_interval_min)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(symbol, ts_ms) DO UPDATE SET
        funding_rate = excluded.funding_rate,
        derived_interval_min = excluded.derived_interval_min
    `);
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      for (let i = 0; i < sorted.length; i++) {
        const ev = sorted[i];
        const prev = i > 0 ? sorted[i - 1] : null;
        const derived =
          prev !== null ? deriveCausalFundingIntervalMin(ev.tsMs - prev.tsMs) : null;
        stmt.run(norm, ev.tsMs, ev.fundingRate, derived);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  public getFundingMap(symbol: string, startMs?: number, endMs?: number): Map<number, number> {
    const norm = normalizeBybitSymbol(symbol);
    const clauses = ['symbol = ?'];
    const args: Array<string | number> = [norm];
    if (startMs !== undefined) {
      clauses.push('ts_ms >= ?');
      args.push(startMs);
    }
    if (endMs !== undefined) {
      clauses.push('ts_ms <= ?');
      args.push(endMs);
    }
    const rows = this.db
      .prepare(
        `SELECT ts_ms, funding_rate FROM pit_funding WHERE ${clauses.join(' AND ')} ORDER BY ts_ms ASC`
      )
      .all(...args) as Array<{ ts_ms: number; funding_rate: number }>;
    const out = new Map<number, number>();
    for (const r of rows) out.set(Number(r.ts_ms), Number(r.funding_rate));
    return out;
  }

  public getFundingIntervalHistory(
    symbol: string,
    startMs?: number,
    endMs?: number
  ): Array<{ tsMs: number; intervalMin: number }> {
    const norm = normalizeBybitSymbol(symbol);
    const clauses = ['symbol = ?', 'derived_interval_min IS NOT NULL'];
    const args: Array<string | number> = [norm];
    if (startMs !== undefined) {
      clauses.push('ts_ms >= ?');
      args.push(startMs);
    }
    if (endMs !== undefined) {
      clauses.push('ts_ms <= ?');
      args.push(endMs);
    }
    const rows = this.db
      .prepare(
        `SELECT ts_ms, derived_interval_min FROM pit_funding WHERE ${clauses.join(' AND ')} ORDER BY ts_ms ASC`
      )
      .all(...args) as Array<{ ts_ms: number; derived_interval_min: number }>;
    return rows.map((r) => ({
      tsMs: Number(r.ts_ms),
      intervalMin: Number(r.derived_interval_min),
    }));
  }

  public upsertOiRows(rows: readonly PitOiRow[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO pit_oi (symbol, interval, ts_ms, single_oi, raw_open_interest, unit_ratio)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, interval, ts_ms) DO UPDATE SET
        single_oi = excluded.single_oi,
        raw_open_interest = excluded.raw_open_interest,
        unit_ratio = excluded.unit_ratio
    `);
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      for (const r of rows) {
        if (!Number.isFinite(r.singleOi) || r.singleOi < 0) {
          throw new Error(`Refusing negative/non-finite single_oi for ${r.symbol} @ ${r.tsMs}`);
        }
        if (r.singleOi === 0) {
          if (r.rawOpenInterest !== 0 || r.unitRatio !== null) {
            throw new Error(`Refusing asymmetric zero OI for ${r.symbol} @ ${r.tsMs}`);
          }
        } else if (r.rawOpenInterest === 0) {
          throw new Error(`Refusing asymmetric zero OI for ${r.symbol} @ ${r.tsMs}`);
        } else if (r.unitRatio !== null && (r.unitRatio < 1.95 || r.unitRatio > 2.05)) {
          throw new Error(
            `Refusing OI unit_ratio=${r.unitRatio} outside [1.95, 2.05] for ${r.symbol} @ ${r.tsMs}`
          );
        }
        stmt.run(normalizeBybitSymbol(r.symbol), r.interval, r.tsMs, r.singleOi, r.rawOpenInterest, r.unitRatio);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  public getOiRows(symbol: string, interval: '1h' | '4h', startMs?: number, endMs?: number): PitOiRow[] {
    const norm = normalizeBybitSymbol(symbol);
    const clauses = ['symbol = ?', 'interval = ?'];
    const args: Array<string | number> = [norm, interval];
    if (startMs !== undefined) {
      clauses.push('ts_ms >= ?');
      args.push(startMs);
    }
    if (endMs !== undefined) {
      clauses.push('ts_ms <= ?');
      args.push(endMs);
    }
    const rows = this.db
      .prepare(
        `SELECT symbol, interval, ts_ms, single_oi, raw_open_interest, unit_ratio
         FROM pit_oi
         WHERE ${clauses.join(' AND ')}
         ORDER BY ts_ms ASC`
      )
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      symbol: String(r.symbol),
      interval: r.interval === '1h' ? '1h' : '4h',
      tsMs: Number(r.ts_ms),
      singleOi: Number(r.single_oi),
      rawOpenInterest: r.raw_open_interest === null ? null : Number(r.raw_open_interest),
      unitRatio: r.unit_ratio === null ? null : Number(r.unit_ratio),
    }));
  }

  public computeOiCoverageReport(
    symbols: readonly string[],
    interval: '1h' | '4h',
    startMs: number,
    endMs: number,
    top30List?: readonly string[],
    symbolWindows?: ReadonlyMap<string, { startMs: number; endMs: number }>
  ): PitOiCoverageReport {
    const stepMs = interval === '1h' ? ONE_HOUR_MS_PIT : FOUR_HOUR_MS_PIT;
    const top30Set = new Set((top30List ?? symbols.slice(0, 30)).map(normalizeBybitSymbol));

    const entries: PitOiCoverageEntry[] = [];
    let totalFactor2Jumps = 0;

    for (const rawSym of symbols) {
      const sym = normalizeBybitSymbol(rawSym);
      const win = symbolWindows?.get(sym);
      const symStartMs = win ? Math.max(startMs, win.startMs) : startMs;
      const symEndMs = win ? Math.min(endMs, win.endMs) : endMs;
      const alignedStart = Math.ceil(symStartMs / stepMs) * stepMs;
      const alignedEnd = Math.floor(symEndMs / stepMs) * stepMs;
      const expectedBars =
        alignedEnd >= alignedStart
          ? Math.max(1, Math.floor((alignedEnd - alignedStart) / stepMs) + 1)
          : 1;

      const rows = this.getOiRows(sym, interval, symStartMs, symEndMs);
      let maxGapHours = 0;
      let unitFlipWarnings = 0;
      let minRatio: number | null = null;
      let maxRatio: number | null = null;

      for (let i = 0; i < rows.length; i++) {
        const cur = rows[i];
        if (cur.unitRatio !== null) {
          minRatio = minRatio === null ? cur.unitRatio : Math.min(minRatio, cur.unitRatio);
          maxRatio = maxRatio === null ? cur.unitRatio : Math.max(maxRatio, cur.unitRatio);
          if (cur.unitRatio < 1.95 || cur.unitRatio > 2.05) {
            unitFlipWarnings += 1;
          }
        }
        if (i > 0) {
          const prev = rows[i - 1];
          const gapH = Math.max(0, (cur.tsMs - prev.tsMs - stepMs) / ONE_HOUR_MS_PIT);
          if (gapH > maxGapHours) maxGapHours = gapH;
          if (prev.unitRatio !== null && cur.unitRatio !== null) {
            if (Math.abs(cur.unitRatio - prev.unitRatio) >= 0.05) {
              unitFlipWarnings += 1;
            }
          }
        }
      }
      totalFactor2Jumps += unitFlipWarnings;

      const coveragePct = Math.min(100, Number(((rows.length / expectedBars) * 100).toFixed(4)));
      entries.push({
        symbol: sym,
        interval,
        expectedBars,
        actualBars: rows.length,
        coveragePct,
        maxGapHours: Number(maxGapHours.toFixed(2)),
        unitFlipWarnings,
        minRatio,
        maxRatio,
      });
    }

    const median = (vals: number[]): number => {
      if (vals.length === 0) return 0;
      const s = [...vals].sort((a, b) => a - b);
      const mid = Math.floor(s.length / 2);
      return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
    };

    const topEntries = entries.filter((e) => top30Set.has(e.symbol));
    const topCovs = topEntries.map((e) => e.coveragePct);
    const allCovs = entries.map((e) => e.coveragePct);

    return {
      interval,
      startMs,
      endMs,
      symbolsEvaluated: entries.length,
      top30Symbols: topEntries.length,
      top30MedianCoveragePct: Number(median(topCovs).toFixed(4)),
      top30MinCoveragePct: topCovs.length > 0 ? Math.min(...topCovs) : 0,
      top30Ge99PctCount: topEntries.filter((e) => e.coveragePct >= 99).length,
      overallMedianCoveragePct: Number(median(allCovs).toFixed(4)),
      factor2JumpCount: totalFactor2Jumps,
      entries,
    };
  }

  public getSymbolsWithOi(): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT symbol FROM pit_oi ORDER BY symbol ASC')
      .all() as Array<{ symbol: string }>;
    return rows.map((r) => normalizeBybitSymbol(String(r.symbol)));
  }

  public saveManifest(manifest: StoredPitManifest): void {
    this.db
      .prepare(`
        INSERT INTO pit_manifests (
          pit_snapshot_id, created_at_ms, universe_hash, specs_hash, payload_json
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(pit_snapshot_id) DO UPDATE SET
          created_at_ms = excluded.created_at_ms,
          universe_hash = excluded.universe_hash,
          specs_hash = excluded.specs_hash,
          payload_json = excluded.payload_json
      `)
      .run(
        manifest.pit_snapshot_id,
        manifest.created_at_ms,
        manifest.universe_hash,
        manifest.specs_hash,
        manifest.payload_json
      );
  }

  public recordSyncRange(
    symbol: string,
    kind: '1D' | '1h' | 'funding' | 'oi_4h' | 'oi_1h',
    requestedStartMs: number,
    requestedEndMs: number,
    updatedAtMs = Date.now()
  ): void {
    const norm = normalizeBybitSymbol(symbol);
    this.db
      .prepare(`
        INSERT INTO pit_sync_ranges (
          symbol, kind, requested_start_ms, requested_end_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(symbol, kind) DO UPDATE SET
          requested_start_ms = MIN(pit_sync_ranges.requested_start_ms, excluded.requested_start_ms),
          requested_end_ms = MAX(pit_sync_ranges.requested_end_ms, excluded.requested_end_ms),
          updated_at_ms = excluded.updated_at_ms
      `)
      .run(norm, kind, Math.trunc(requestedStartMs), Math.trunc(requestedEndMs), Math.trunc(updatedAtMs));
  }

  public getSyncRange(
    symbol: string,
    kind: '1D' | '1h' | 'funding' | 'oi_4h' | 'oi_1h'
  ): { requestedStartMs: number; requestedEndMs: number } | null {
    const norm = normalizeBybitSymbol(symbol);
    const row = this.db
      .prepare(
        'SELECT requested_start_ms, requested_end_ms FROM pit_sync_ranges WHERE symbol = ? AND kind = ?'
      )
      .get(norm, kind) as { requested_start_ms: number; requested_end_ms: number } | undefined;
    if (!row) return null;
    return {
      requestedStartMs: Number(row.requested_start_ms),
      requestedEndMs: Number(row.requested_end_ms),
    };
  }

  public getSymbolRangeStatus(symbol: string): {
    d1Count: number;
    d1MinTs: number | null;
    d1MaxTs: number | null;
    h1Count: number;
    h1MinTs: number | null;
    h1MaxTs: number | null;
    fundingCount: number;
    fundingMinTs: number | null;
    fundingMaxTs: number | null;
    oi4hCount: number;
    oi4hMinTs: number | null;
    oi4hMaxTs: number | null;
    oi1hCount: number;
    oi1hMinTs: number | null;
    oi1hMaxTs: number | null;
  } {
    const norm = normalizeBybitSymbol(symbol);
    const klineRow = (iv: '1D' | '1h') =>
      this.db
        .prepare(
          'SELECT COUNT(*) AS cnt, MIN(open_time) AS min_ts, MAX(open_time) AS max_ts FROM pit_klines WHERE symbol = ? AND interval = ?'
        )
        .get(norm, iv) as { cnt: number; min_ts: number | null; max_ts: number | null };
    const oiRow = (iv: '1h' | '4h') =>
      this.db
        .prepare(
          'SELECT COUNT(*) AS cnt, MIN(ts_ms) AS min_ts, MAX(ts_ms) AS max_ts FROM pit_oi WHERE symbol = ? AND interval = ?'
        )
        .get(norm, iv) as { cnt: number; min_ts: number | null; max_ts: number | null };
    const fRow = this.db
      .prepare('SELECT COUNT(*) AS cnt, MIN(ts_ms) AS min_ts, MAX(ts_ms) AS max_ts FROM pit_funding WHERE symbol = ?')
      .get(norm) as { cnt: number; min_ts: number | null; max_ts: number | null };

    const d1 = klineRow('1D');
    const h1 = klineRow('1h');
    const o4 = oiRow('4h');
    const o1 = oiRow('1h');
    return {
      d1Count: Number(d1.cnt),
      d1MinTs: d1.min_ts === null ? null : Number(d1.min_ts),
      d1MaxTs: d1.max_ts === null ? null : Number(d1.max_ts),
      h1Count: Number(h1.cnt),
      h1MinTs: h1.min_ts === null ? null : Number(h1.min_ts),
      h1MaxTs: h1.max_ts === null ? null : Number(h1.max_ts),
      fundingCount: Number(fRow.cnt),
      fundingMinTs: fRow.min_ts === null ? null : Number(fRow.min_ts),
      fundingMaxTs: fRow.max_ts === null ? null : Number(fRow.max_ts),
      oi4hCount: Number(o4.cnt),
      oi4hMinTs: o4.min_ts === null ? null : Number(o4.min_ts),
      oi4hMaxTs: o4.max_ts === null ? null : Number(o4.max_ts),
      oi1hCount: Number(o1.cnt),
      oi1hMinTs: o1.min_ts === null ? null : Number(o1.min_ts),
      oi1hMaxTs: o1.max_ts === null ? null : Number(o1.max_ts),
    };
  }

  public getManifest(snapshotId: string): StoredPitManifest | null {
    const row = this.db
      .prepare('SELECT * FROM pit_manifests WHERE pit_snapshot_id = ?')
      .get(snapshotId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      pit_snapshot_id: String(row.pit_snapshot_id),
      created_at_ms: Number(row.created_at_ms),
      universe_hash: String(row.universe_hash),
      specs_hash: String(row.specs_hash),
      payload_json: String(row.payload_json),
    };
  }
}

export function deriveCausalFundingIntervalMin(dtMs: number): number | null {
  if (!Number.isFinite(dtMs) || dtMs <= 0) return null;
  const dtMin = dtMs / 60_000;
  // Ignore missing data gaps (> 10h) and anomalous sub-30m duplicates
  if (dtMin < 30 || dtMin > 600) return null;
  const canonical = [60, 120, 240, 480];
  for (const target of canonical) {
    if (Math.abs(dtMin - target) <= 15) return target;
  }
  return Math.round(dtMin);
}
