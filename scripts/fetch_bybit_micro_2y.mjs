#!/usr/bin/env node
/**
 * Apex Research — Bybit V5 High-Resolution Derivatives Exporter (Zero Dependencies, Node >= 22.14)
 *
 * Fetches 2 full years of genuine Bybit V5 public market data for all 40 Apex v7 USDT Perpetuals:
 *   1) 15m Perpetual Klines           (/v5/market/kline, interval=15)
 *   2) 15m Open Interest              (/v5/market/open-interest, intervalTime=15min)
 *   3) 15m Perp-vs-Spot Premium Index (/v5/market/premium-index-price-kline, interval=15)
 *   4) 1h  Long/Short Account Ratio   (/v5/market/account-ratio, period=1h)
 *
 * Features:
 *   - 100% public Bybit V5 API (NO API keys required)
 *   - IPv4-only keep-alive HTTPS agent + conservative rate-limit pacing + 429/10006 backoff
 *   - 100% resumable per (feed, symbol) via SQLite progress & MIN(ts) recovery
 *   - Built-in `--smoke` 2-second check before running the full ~18-minute download
 *   - Automatic WAL checkpoint, VACUUM, completeness audit, and gzip compression (.sqlite.gz)
 *
 * Usage (on Hetzner EU-VPS inside the existing apex-v7 Docker container or host Node 22):
 *   node --no-warnings fetch_bybit_micro_2y.mjs --smoke
 *   node --no-warnings fetch_bybit_micro_2y.mjs --out /app/data/bybit_micro_15m_2y.sqlite
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

const APEX_V7_UNIVERSE = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT',
  'DOGEUSDT', 'ADAUSDT', 'AVAXUSDT', 'LTCUSDT', 'BCHUSDT',
  'TRXUSDT', 'LINKUSDT', 'DOTUSDT', 'ATOMUSDT', 'SUIUSDT',
  'APTUSDT', 'NEARUSDT', 'ARBUSDT', 'OPUSDT', 'ICPUSDT',
  'FILUSDT', 'ETCUSDT', 'XLMUSDT', 'HBARUSDT', 'ALGOUSDT',
  'STXUSDT', 'UNIUSDT', 'AAVEUSDT', 'INJUSDT', 'RENDERUSDT',
  'TIAUSDT', 'SEIUSDT', 'WLDUSDT', 'RUNEUSDT', 'SNXUSDT',
  'CRVUSDT', 'LDOUSDT', 'DYDXUSDT', 'PYTHUSDT', '1000PEPEUSDT',
];

const DEFAULT_START_MS = Date.UTC(2024, 10, 22, 0, 0, 0); // 2024-11-22T00:00:00Z (aligned with 2y DB)
const FIFTEEN_MIN_MS = 15 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

function parseArgs(argv) {
  const args = {
    out: path.resolve(process.cwd(), 'bybit_micro_15m_2y.sqlite'),
    baseUrl: process.env.BYBIT_PUBLIC_BASE_URL || 'https://api.bybit.com',
    startMs: DEFAULT_START_MS,
    endMs: Date.now(),
    concurrency: 4,
    minDelayMs: 180, // ~22 req/s across 4 workers (< 20% of Bybit's 120 req/s public limit)
    smoke: false,
    skipGzip: false,
    symbols: APEX_V7_UNIVERSE,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--smoke') {
      args.smoke = true;
    } else if (a === '--skip-gzip') {
      args.skipGzip = true;
    } else if (a === '--out' && argv[i + 1]) {
      args.out = path.resolve(argv[++i]);
    } else if (a === '--base-url' && argv[i + 1]) {
      args.baseUrl = argv[++i].replace(/\/+$/, '');
    } else if (a === '--start' && argv[i + 1]) {
      const parsed = Date.parse(argv[++i]);
      if (Number.isFinite(parsed)) args.startMs = parsed;
    } else if (a === '--end' && argv[i + 1]) {
      const parsed = Date.parse(argv[++i]);
      if (Number.isFinite(parsed)) args.endMs = parsed;
    } else if (a === '--concurrency' && argv[i + 1]) {
      args.concurrency = Math.max(1, Math.min(8, Number(argv[++i]) || 4));
    } else if (a === '--delay-ms' && argv[i + 1]) {
      args.minDelayMs = Math.max(0, Number(argv[++i]) || 0);
    } else if (a === '--symbols' && argv[i + 1]) {
      args.symbols = argv[++i]
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
    }
  }

  if (args.smoke) {
    args.symbols = ['BTCUSDT'];
    args.startMs = args.endMs - 6 * ONE_HOUR_MS;
    args.concurrency = 1;
  }

  return args;
}

const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function httpGetJson(urlStr, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: 'GET',
        family: 4,
        agent: isHttps ? httpsAgent : httpAgent,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'apex-v7-research-exporter/1.0',
        },
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body,
          });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Request timeout (${timeoutMs}ms): ${u.pathname}`));
    });
    req.on('error', reject);
    req.end();
  });
}

async function fetchBybitPublic(baseUrl, endpoint, params, stats) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const url = `${baseUrl}${endpoint}?${qs.toString()}`;

  for (let attempt = 0; attempt < 7; attempt++) {
    stats.requests++;
    try {
      const res = await httpGetJson(url, 15_000);
      if (res.status === 403 && res.body.includes('CloudFront')) {
        throw new Error(
          `Bybit CloudFront Geo-Block (HTTP 403) auf ${baseUrl} — bitte dieses Skript auf dem EU-VPS ausführen!`
        );
      }
      if (res.status === 429 || res.status >= 500) {
        const resetHeader = Number(res.headers['x-bapi-limit-reset-timestamp'] || 0);
        const waitMs =
          resetHeader > Date.now()
            ? Math.min(15_000, resetHeader - Date.now() + 250)
            : Math.min(15_000, 600 * 2 ** attempt);
        stats.retries++;
        await sleep(waitMs);
        continue;
      }
      let json;
      try {
        json = JSON.parse(res.body);
      } catch {
        stats.retries++;
        await sleep(500 * (attempt + 1));
        continue;
      }
      if (json.retCode === 0) {
        return json.result || {};
      }
      if (json.retCode === 10006 || json.retCode === 10016) {
        const waitMs = Math.min(15_000, 1000 * 2 ** attempt);
        stats.retries++;
        await sleep(waitMs);
        continue;
      }
      const apiErr = new Error(
        `Bybit retCode=${json.retCode} (${json.retMsg || 'unknown'}) on ${endpoint}`
      );
      apiErr.nonRetryable = true;
      throw apiErr;
    } catch (err) {
      if (err && (err.nonRetryable || (err instanceof Error && err.message.includes('Geo-Block')))) {
        throw err;
      }
      if (attempt === 6) throw err;
      stats.retries++;
      await sleep(Math.min(12_000, 500 * 2 ** attempt));
    }
  }
  throw new Error(`Exhausted retries on ${endpoint}`);
}

function initDatabase(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -65536;

    CREATE TABLE IF NOT EXISTS micro_klines_15m (
      symbol TEXT NOT NULL,
      open_time INTEGER NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      volume REAL NOT NULL,
      turnover REAL NOT NULL,
      PRIMARY KEY (symbol, open_time)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS micro_open_interest_15m (
      symbol TEXT NOT NULL,
      ts INTEGER NOT NULL,
      open_interest REAL NOT NULL,
      PRIMARY KEY (symbol, ts)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS micro_premium_index_15m (
      symbol TEXT NOT NULL,
      open_time INTEGER NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      PRIMARY KEY (symbol, open_time)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS micro_account_ratio_1h (
      symbol TEXT NOT NULL,
      ts INTEGER NOT NULL,
      buy_ratio REAL NOT NULL,
      sell_ratio REAL NOT NULL,
      PRIMARY KEY (symbol, ts)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS fetch_progress (
      task_key TEXT PRIMARY KEY,
      done INTEGER NOT NULL DEFAULT 0,
      row_count INTEGER NOT NULL DEFAULT 0,
      earliest_ms INTEGER,
      latest_ms INTEGER,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS export_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  return db;
}

function runTx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    fn();
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  }
}

async function fetchKlines15m(db, stmts, cfg, symbol, stats) {
  const taskKey = `kline15m:${symbol}`;
  const doneRow = stmts.getProgress.get(taskKey);
  if (doneRow && doneRow.done === 1 && !cfg.smoke) return;

  const existingMin = stmts.minKlineTs.get(symbol)?.mn;
  let cursorEnd = existingMin && existingMin > cfg.startMs ? existingMin - 1 : cfg.endMs;
  let pages = 0;

  while (cursorEnd >= cfg.startMs) {
    const result = await fetchBybitPublic(
      cfg.baseUrl,
      '/v5/market/kline',
      {
        category: 'linear',
        symbol,
        interval: '15',
        start: cfg.startMs,
        end: cursorEnd,
        limit: 1000,
      },
      stats
    );
    const list = Array.isArray(result.list) ? result.list : [];
    if (list.length === 0) break;

    let oldest = Infinity;
    runTx(db, () => {
      for (const row of list) {
        const ts = Number(row[0]);
        if (!Number.isFinite(ts) || ts < cfg.startMs || ts > cfg.endMs) {
          if (Number.isFinite(ts) && ts < oldest) oldest = ts;
          continue;
        }
        if (ts < oldest) oldest = ts;
        stmts.upsertKline.run(
          symbol,
          ts,
          Number(row[1]),
          Number(row[2]),
          Number(row[3]),
          Number(row[4]),
          Number(row[5]),
          Number(row[6] ?? 0)
        );
      }
    });

    pages++;
    if (!Number.isFinite(oldest) || oldest >= cursorEnd || oldest <= cfg.startMs) break;
    cursorEnd = oldest - 1;
    if (list.length < 1000 && oldest - cfg.startMs > FIFTEEN_MIN_MS * 20) {
      // Symbol launched after startMs -> we reached its earliest candle
      break;
    }
    if (cfg.minDelayMs > 0) await sleep(cfg.minDelayMs);
    if (pages > 120) break; // Safety bound (> 3 years of 15m bars)
  }

  const agg = stmts.aggKline.get(symbol);
  stmts.upsertProgress.run(taskKey, 1, agg.n || 0, agg.mn || null, agg.mx || null, Date.now());
}

async function fetchPremium15m(db, stmts, cfg, symbol, stats) {
  const taskKey = `premium15m:${symbol}`;
  const doneRow = stmts.getProgress.get(taskKey);
  if (doneRow && doneRow.done === 1 && !cfg.smoke) return;

  const existingMin = stmts.minPremiumTs.get(symbol)?.mn;
  let cursorEnd = existingMin && existingMin > cfg.startMs ? existingMin - 1 : cfg.endMs;
  let pages = 0;

  while (cursorEnd >= cfg.startMs) {
    const result = await fetchBybitPublic(
      cfg.baseUrl,
      '/v5/market/premium-index-price-kline',
      {
        category: 'linear',
        symbol,
        interval: '15',
        start: cfg.startMs,
        end: cursorEnd,
        limit: 1000,
      },
      stats
    );
    const list = Array.isArray(result.list) ? result.list : [];
    if (list.length === 0) break;

    let oldest = Infinity;
    runTx(db, () => {
      for (const row of list) {
        const ts = Number(row[0]);
        if (!Number.isFinite(ts) || ts < cfg.startMs || ts > cfg.endMs) {
          if (Number.isFinite(ts) && ts < oldest) oldest = ts;
          continue;
        }
        if (ts < oldest) oldest = ts;
        stmts.upsertPremium.run(
          symbol,
          ts,
          Number(row[1]),
          Number(row[2]),
          Number(row[3]),
          Number(row[4])
        );
      }
    });

    pages++;
    if (!Number.isFinite(oldest) || oldest >= cursorEnd || oldest <= cfg.startMs) break;
    cursorEnd = oldest - 1;
    if (list.length < 1000 && oldest - cfg.startMs > FIFTEEN_MIN_MS * 20) break;
    if (cfg.minDelayMs > 0) await sleep(cfg.minDelayMs);
    if (pages > 120) break;
  }

  const agg = stmts.aggPremium.get(symbol);
  stmts.upsertProgress.run(taskKey, 1, agg.n || 0, agg.mn || null, agg.mx || null, Date.now());
}

async function fetchOpenInterest15m(db, stmts, cfg, symbol, stats) {
  const taskKey = `oi15m:${symbol}`;
  const doneRow = stmts.getProgress.get(taskKey);
  if (doneRow && doneRow.done === 1 && !cfg.smoke) return;

  const existingMin = stmts.minOiTs.get(symbol)?.mn;
  let cursorEnd = existingMin && existingMin > cfg.startMs ? existingMin - 1 : cfg.endMs;
  let cursor = '';
  let pages = 0;

  while (cursorEnd >= cfg.startMs) {
    const params = {
      category: 'linear',
      symbol,
      intervalTime: '15min',
      startTime: cfg.startMs,
      endTime: cursorEnd,
      limit: 200,
    };
    if (cursor) params.cursor = cursor;

    const result = await fetchBybitPublic(cfg.baseUrl, '/v5/market/open-interest', params, stats);
    const list = Array.isArray(result.list) ? result.list : [];
    if (list.length === 0) break;

    let oldest = Infinity;
    runTx(db, () => {
      for (const item of list) {
        const ts = Number(item.timestamp);
        const oi = Number(item.openInterest);
        if (!Number.isFinite(ts) || !Number.isFinite(oi)) continue;
        if (ts < oldest) oldest = ts;
        if (ts < cfg.startMs || ts > cfg.endMs) continue;
        stmts.upsertOi.run(symbol, ts, oi);
      }
    });

    pages++;
    const nextCursor = typeof result.nextPageCursor === 'string' ? result.nextPageCursor.trim() : '';
    if (!Number.isFinite(oldest) || oldest <= cfg.startMs) break;

    // Prefer deterministic stateless timestamp stepping; fall back to cursor if oldest did not advance
    if (oldest < cursorEnd) {
      cursorEnd = oldest - 1;
      cursor = '';
    } else if (nextCursor && nextCursor !== cursor) {
      cursor = nextCursor;
    } else {
      break;
    }

    if (list.length < 200 && !nextCursor && oldest - cfg.startMs > FIFTEEN_MIN_MS * 20) {
      break;
    }
    if (cfg.minDelayMs > 0) await sleep(cfg.minDelayMs);
    if (pages > 500) break; // Safety bound (> 2.8 years of 15m OI)
  }

  const agg = stmts.aggOi.get(symbol);
  stmts.upsertProgress.run(taskKey, 1, agg.n || 0, agg.mn || null, agg.mx || null, Date.now());
}

async function fetchAccountRatio1h(db, stmts, cfg, symbol, stats) {
  const taskKey = `ratio1h:${symbol}`;
  const doneRow = stmts.getProgress.get(taskKey);
  if (doneRow && doneRow.done === 1 && !cfg.smoke) return;

  const existingMin = stmts.minRatioTs.get(symbol)?.mn;
  let cursorEnd = existingMin && existingMin > cfg.startMs ? existingMin - 1 : cfg.endMs;
  let cursor = '';
  let pages = 0;

  while (cursorEnd >= cfg.startMs) {
    const params = {
      category: 'linear',
      symbol,
      period: '1h',
      startTime: cfg.startMs,
      endTime: cursorEnd,
      limit: 500,
    };
    if (cursor) params.cursor = cursor;

    const result = await fetchBybitPublic(cfg.baseUrl, '/v5/market/account-ratio', params, stats);
    const list = Array.isArray(result.list) ? result.list : [];
    if (list.length === 0) break;

    let oldest = Infinity;
    runTx(db, () => {
      for (const item of list) {
        const ts = Number(item.timestamp);
        const buy = Number(item.buyRatio);
        const sell = Number(item.sellRatio);
        if (!Number.isFinite(ts) || !Number.isFinite(buy) || !Number.isFinite(sell)) continue;
        if (ts < oldest) oldest = ts;
        if (ts < cfg.startMs || ts > cfg.endMs) continue;
        stmts.upsertRatio.run(symbol, ts, buy, sell);
      }
    });

    pages++;
    const nextCursor = typeof result.nextPageCursor === 'string' ? result.nextPageCursor.trim() : '';
    if (!Number.isFinite(oldest) || oldest <= cfg.startMs) break;

    if (oldest < cursorEnd) {
      cursorEnd = oldest - 1;
      cursor = '';
    } else if (nextCursor && nextCursor !== cursor) {
      cursor = nextCursor;
    } else {
      break;
    }

    if (list.length < 500 && !nextCursor && oldest - cfg.startMs > ONE_HOUR_MS * 20) {
      break;
    }
    if (cfg.minDelayMs > 0) await sleep(cfg.minDelayMs);
    if (pages > 100) break;
  }

  const agg = stmts.aggRatio.get(symbol);
  stmts.upsertProgress.run(taskKey, 1, agg.n || 0, agg.mn || null, agg.mx || null, Date.now());
}

async function compressFileWithSha256(srcPath, dstPath) {
  const hash = crypto.createHash('sha256');
  const readStream = fs.createReadStream(srcPath);
  const gzip = zlib.createGzip({ level: 6 });
  const writeStream = fs.createWriteStream(dstPath);

  gzip.on('data', (chunk) => hash.update(chunk));
  await pipeline(readStream, gzip, writeStream);

  const stat = fs.statSync(dstPath);
  return {
    bytes: stat.size,
    sha256: hash.digest('hex'),
  };
}

async function main() {
  const cfg = parseArgs(process.argv.slice(2));
  const t0 = Date.now();
  console.log('========================================================================');
  console.log(` APEX BYBIT V5 15m/DERIVATIVES EXPORTER (${cfg.smoke ? 'SMOKE TEST' : 'FULL 2Y RUN'})`);
  console.log(` Base URL : ${cfg.baseUrl}`);
  console.log(` Window   : ${new Date(cfg.startMs).toISOString()} .. ${new Date(cfg.endMs).toISOString()}`);
  console.log(` Symbols  : ${cfg.symbols.length} coins | Concurrency: ${cfg.concurrency} | Delay: ${cfg.minDelayMs}ms`);
  console.log(` Output   : ${cfg.out}`);
  console.log('========================================================================');

  const db = initDatabase(cfg.out);
  const stmts = {
    getProgress: db.prepare('SELECT done, row_count FROM fetch_progress WHERE task_key = ?'),
    upsertProgress: db.prepare(
      'INSERT OR REPLACE INTO fetch_progress (task_key, done, row_count, earliest_ms, latest_ms, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ),
    upsertMeta: db.prepare('INSERT OR REPLACE INTO export_meta (key, value) VALUES (?, ?)'),
    upsertKline: db.prepare(
      'INSERT OR REPLACE INTO micro_klines_15m (symbol, open_time, open, high, low, close, volume, turnover) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    upsertPremium: db.prepare(
      'INSERT OR REPLACE INTO micro_premium_index_15m (symbol, open_time, open, high, low, close) VALUES (?, ?, ?, ?, ?, ?)'
    ),
    upsertOi: db.prepare(
      'INSERT OR REPLACE INTO micro_open_interest_15m (symbol, ts, open_interest) VALUES (?, ?, ?)'
    ),
    upsertRatio: db.prepare(
      'INSERT OR REPLACE INTO micro_account_ratio_1h (symbol, ts, buy_ratio, sell_ratio) VALUES (?, ?, ?, ?)'
    ),
    minKlineTs: db.prepare('SELECT MIN(open_time) AS mn FROM micro_klines_15m WHERE symbol = ?'),
    minPremiumTs: db.prepare('SELECT MIN(open_time) AS mn FROM micro_premium_index_15m WHERE symbol = ?'),
    minOiTs: db.prepare('SELECT MIN(ts) AS mn FROM micro_open_interest_15m WHERE symbol = ?'),
    minRatioTs: db.prepare('SELECT MIN(ts) AS mn FROM micro_account_ratio_1h WHERE symbol = ?'),
    aggKline: db.prepare('SELECT COUNT(*) AS n, MIN(open_time) AS mn, MAX(open_time) AS mx FROM micro_klines_15m WHERE symbol = ?'),
    aggPremium: db.prepare('SELECT COUNT(*) AS n, MIN(open_time) AS mn, MAX(open_time) AS mx FROM micro_premium_index_15m WHERE symbol = ?'),
    aggOi: db.prepare('SELECT COUNT(*) AS n, MIN(ts) AS mn, MAX(ts) AS mx FROM micro_open_interest_15m WHERE symbol = ?'),
    aggRatio: db.prepare('SELECT COUNT(*) AS n, MIN(ts) AS mn, MAX(ts) AS mx FROM micro_account_ratio_1h WHERE symbol = ?'),
  };

  stmts.upsertMeta.run('start_ms', String(cfg.startMs));
  stmts.upsertMeta.run('end_ms', String(cfg.endMs));
  stmts.upsertMeta.run('universe_count', String(cfg.symbols.length));

  const stats = { requests: 0, retries: 0, completedSymbols: 0 };
  let nextIdx = 0;

  async function worker(workerId) {
    while (true) {
      const idx = nextIdx++;
      if (idx >= cfg.symbols.length) return;
      const symbol = cfg.symbols[idx];
      const symStart = Date.now();

      await fetchKlines15m(db, stmts, cfg, symbol, stats);
      await fetchPremium15m(db, stmts, cfg, symbol, stats);
      await fetchOpenInterest15m(db, stmts, cfg, symbol, stats);
      try {
        await fetchAccountRatio1h(db, stmts, cfg, symbol, stats);
      } catch (ratioErr) {
        if (ratioErr instanceof Error && ratioErr.message.includes('Geo-Block')) throw ratioErr;
        console.warn(
          `[WARN] ${symbol} 1h account-ratio skipped: ${ratioErr instanceof Error ? ratioErr.message : String(ratioErr)}`
        );
        const agg = stmts.aggRatio.get(symbol);
        stmts.upsertProgress.run(`ratio1h:${symbol}`, 1, agg.n || 0, agg.mn || null, agg.mx || null, Date.now());
      }

      stats.completedSymbols++;
      const k = stmts.aggKline.get(symbol);
      const p = stmts.aggPremium.get(symbol);
      const o = stmts.aggOi.get(symbol);
      const r = stmts.aggRatio.get(symbol);
      const elapsedMin = ((Date.now() - t0) / 60_000).toFixed(1);
      const symSec = ((Date.now() - symStart) / 1000).toFixed(1);
      console.log(
        `[${String(stats.completedSymbols).padStart(2, ' ')}/${cfg.symbols.length}] ${symbol.padEnd(12)} ` +
          `15mK=${String(k.n).padStart(6)} | 15mPrem=${String(p.n).padStart(6)} | ` +
          `15mOI=${String(o.n).padStart(6)} | 1hLS=${String(r.n).padStart(5)} ` +
          `(${symSec}s | total ${elapsedMin}m | w${workerId} req=${stats.requests} ret=${stats.retries})`
      );
    }
  }

  await Promise.all(Array.from({ length: cfg.concurrency }, (_, i) => worker(i + 1)));

  // Completeness summary
  const summary = {
    klines15m: db.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT symbol) AS s, MIN(open_time) AS mn, MAX(open_time) AS mx FROM micro_klines_15m').get(),
    premium15m: db.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT symbol) AS s, MIN(open_time) AS mn, MAX(open_time) AS mx FROM micro_premium_index_15m').get(),
    oi15m: db.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT symbol) AS s, MIN(ts) AS mn, MAX(ts) AS mx FROM micro_open_interest_15m').get(),
    ratio1h: db.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT symbol) AS s, MIN(ts) AS mn, MAX(ts) AS mx FROM micro_account_ratio_1h').get(),
  };

  console.log('\n--- COMPLETENESS SUMMARY ---');
  for (const [name, row] of Object.entries(summary)) {
    const mn = row.mn ? new Date(row.mn).toISOString().slice(0, 16) : 'n/a';
    const mx = row.mx ? new Date(row.mx).toISOString().slice(0, 16) : 'n/a';
    console.log(`  ${name.padEnd(12)}: ${String(row.n).padStart(9)} rows | ${String(row.s).padStart(2)} coins | ${mn} .. ${mx}`);
  }

  console.log('\nCheckpointing WAL & compacting SQLite (VACUUM)...');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.exec('PRAGMA journal_mode = DELETE;');
  db.exec('VACUUM;');
  db.close();

  const rawSizeMb = (fs.statSync(cfg.out).size / (1024 * 1024)).toFixed(2);
  console.log(`SQLite ready: ${cfg.out} (${rawSizeMb} MB)`);

  if (!cfg.skipGzip) {
    const gzPath = `${cfg.out}.gz`;
    console.log(`Compressing to ${gzPath} ...`);
    const gz = await compressFileWithSha256(cfg.out, gzPath);
    const gzMb = (gz.bytes / (1024 * 1024)).toFixed(2);
    console.log('========================================================================');
    console.log(` EXPORT COMPLETE in ${((Date.now() - t0) / 60_000).toFixed(1)} min`);
    console.log(` Upload this single file to Google Drive:`);
    console.log(`   ${gzPath} (${gzMb} MB)`);
    console.log(`   SHA-256: ${gz.sha256}`);
    console.log('========================================================================');
  }
}

main().catch((err) => {
  console.error('\n[EXPORT FAILED]', err instanceof Error ? err.message : err);
  process.exit(1);
});
