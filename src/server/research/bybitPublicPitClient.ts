import type { OhlcvBar } from '../../shared/types.ts';
import { normalizeBybitSymbol } from '../../shared/universe.ts';

export const BYBIT_PUBLIC_MAINNET_URL = 'https://api.bybit.com';

export interface PitInstrumentMeta {
  symbol: string;
  contractType: string;
  quoteCoin: string;
  status: string; // 'Trading' | 'Closed' | ...
  launchTimeMs: number | null;
  deliveryTimeMs: number | null;
  fundingIntervalMin: number;
  minQty: number;
  qtyStep: number;
  tickSize: number;
  minNotionalUsd: number;
  maxLeverage: number;
  isPreListing: boolean;
}

export interface PitFundingEvent {
  symbol: string;
  tsMs: number;
  fundingRate: number;
}

export interface PitOiRow {
  symbol: string;
  interval: '1h' | '4h';
  tsMs: number;
  singleOi: number;
  rawOpenInterest: number | null;
  unitRatio: number | null;
}

export interface PitOiFetchResult {
  rows: PitOiRow[];
  factor2RejectCount: number;
  unitFlipWarnings: number;
}

export interface BybitPublicPitClientOptions {
  baseUrl?: string;
  fetchFn?: typeof fetch;
  maxRetries?: number;
  retryDelayMs?: number;
  minRequestGapMs?: number;
  nowFn?: () => number;
}

const INTERVAL_MS_MAP: Record<'1h' | '4h' | '1D', number> = {
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1D': 86_400_000,
};

const BYBIT_KLINE_INTERVAL_MAP: Record<'1h' | '4h' | '1D', string> = {
  '1h': '60',
  '4h': '240',
  '1D': 'D',
};

const BYBIT_OI_INTERVAL_MAP: Record<'1h' | '4h', string> = {
  '1h': '1h',
  '4h': '4h',
};

function parsePositiveNum(raw: unknown): number | null {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseFiniteNum(raw: unknown): number | null {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

function parseNonNegativeNum(raw: unknown): number | null {
  const n = parseFiniteNum(raw);
  return n !== null && n >= 0 ? n : null;
}

function parseTimestampMs(raw: unknown): number | null {
  const n = parsePositiveNum(raw);
  return n !== null ? Math.trunc(n) : null;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface Factor2CheckResult {
  ok: boolean;
  unitRatio: number | null;
  reason: string | null;
}

/**
 * Enforces Ticket 1/2 Base-Coin OI unit contract:
 * - Allows `singleOpenInterest === 0 && openInterest === 0` as a valid 0-OI bar (e.g. listing-start bar)
 *   without division by zero.
 * - Fails closed for missing/NaN/negative values, asymmetric zeros (`>0` vs `0`), and
 *   `openInterest / singleOpenInterest` outside `[1.95, 2.05]` when `singleOpenInterest > 0`.
 */
export function validateSingleOpenInterestFactor2(
  singleOiRaw: unknown,
  doubleOiRaw: unknown
): Factor2CheckResult {
  const singleOi = parseNonNegativeNum(singleOiRaw);
  if (singleOi === null) {
    return { ok: false, unitRatio: null, reason: 'MISSING_OR_INVALID_SINGLE_OI' };
  }
  const doubleOi = parseNonNegativeNum(doubleOiRaw);
  if (doubleOi === null) {
    return { ok: false, unitRatio: null, reason: 'MISSING_OR_INVALID_DOUBLE_OI' };
  }
  if (singleOi === 0 && doubleOi === 0) {
    return { ok: true, unitRatio: null, reason: null };
  }
  if (singleOi === 0 || doubleOi === 0) {
    return {
      ok: false,
      unitRatio: null,
      reason: `ASYMMETRIC_ZERO_OI_SINGLE_${singleOi}_DOUBLE_${doubleOi}`,
    };
  }
  const ratio = doubleOi / singleOi;
  if (!Number.isFinite(ratio) || ratio < 1.95 || ratio > 2.05) {
    return {
      ok: false,
      unitRatio: ratio,
      reason: `FACTOR2_RATIO_VIOLATION_${ratio.toFixed(6)}`,
    };
  }
  return { ok: true, unitRatio: Number(ratio.toFixed(6)), reason: null };
}

interface BybitV5Envelope<T> {
  retCode: number;
  retMsg: string;
  result?: T;
}

/**
 * Pure read-only public Bybit V5 REST client for the isolated research PIT layer.
 * Zero authentication keys, zero order endpoints, zero coupling to `bybitV5Client.ts`.
 */
export class BybitPublicPitClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly minRequestGapMs: number;
  private readonly nowFn: () => number;
  private lastReqAtMs = 0;
  private reqSlot: Promise<void> = Promise.resolve();

  constructor(opts: BybitPublicPitClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? BYBIT_PUBLIC_MAINNET_URL).replace(/\/+$/, '');
    this.fetchFn = opts.fetchFn ?? fetch;
    this.maxRetries = opts.maxRetries ?? 4;
    this.retryDelayMs = opts.retryDelayMs ?? 300;
    this.minRequestGapMs = opts.minRequestGapMs ?? 45;
    this.nowFn = opts.nowFn ?? (() => Date.now());
  }

  private async waitRequestSlot(): Promise<void> {
    if (this.minRequestGapMs <= 0) return;
    const prev = this.reqSlot;
    let release!: () => void;
    this.reqSlot = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      const elapsed = Date.now() - this.lastReqAtMs;
      if (elapsed < this.minRequestGapMs) {
        await sleep(this.minRequestGapMs - elapsed);
      }
      this.lastReqAtMs = Date.now();
    } finally {
      release();
    }
  }

  private async getJson<T>(endpoint: string, params: Record<string, string | number | undefined>): Promise<T> {
    const url = new URL(`${this.baseUrl}${endpoint}`);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && String(v).length > 0) {
        url.searchParams.set(k, String(v));
      }
    }

    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      await this.waitRequestSlot();

      try {
        const res = await this.fetchFn(url.toString(), {
          method: 'GET',
          headers: { accept: 'application/json' },
        });
        if (res.status === 429 || res.status >= 500) {
          lastErr = new Error(`Bybit public HTTP ${res.status} on ${endpoint}`);
          await sleep(this.retryDelayMs * (attempt + 1));
          continue;
        }
        if (!res.ok) {
          throw new Error(`Bybit public HTTP ${res.status} on ${endpoint}`);
        }
        const json = (await res.json()) as BybitV5Envelope<T>;
        if (json.retCode === 10006) {
          lastErr = new Error(`Bybit rate limit 10006 on ${endpoint}: ${json.retMsg}`);
          await sleep(this.retryDelayMs * (attempt + 2));
          continue;
        }
        if (json.retCode !== 0 || !json.result) {
          throw new Error(`Bybit retCode=${json.retCode} on ${endpoint}: ${json.retMsg}`);
        }
        return json.result;
      } catch (err) {
        lastErr = err;
        if (attempt === this.maxRetries) break;
        await sleep(this.retryDelayMs * (attempt + 1));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  public async fetchLinearInstrumentsByStatus(
    status: 'Trading' | 'Closed'
  ): Promise<PitInstrumentMeta[]> {
    const out: PitInstrumentMeta[] = [];
    const seen = new Set<string>();
    let cursor = '';

    for (let page = 0; page < 50; page++) {
      const res = await this.getJson<{
        list?: Array<Record<string, unknown>>;
        nextPageCursor?: string;
      }>('/v5/market/instruments-info', {
        category: 'linear',
        status,
        limit: 1000,
        cursor: cursor || undefined,
      });

      const list = res.list ?? [];
      for (const item of list) {
        const contractType = String(item.contractType ?? '');
        const quoteCoin = String(item.quoteCoin ?? '');
        const rawSym = String(item.symbol ?? '');
        const normSym = normalizeBybitSymbol(rawSym);
        const itemStatus = String(item.status ?? status);
        if (!normSym || seen.has(normSym)) continue;
        if (contractType !== 'LinearPerpetual' || quoteCoin !== 'USDT') continue;
        if (itemStatus !== 'Trading' && itemStatus !== 'Closed') continue;

        const lot = (item.lotSizeFilter ?? {}) as Record<string, unknown>;
        const price = (item.priceFilter ?? {}) as Record<string, unknown>;
        const lev = (item.leverageFilter ?? {}) as Record<string, unknown>;
        const deliveryMs = parseTimestampMs(item.deliveryTime);

        seen.add(normSym);
        out.push({
          symbol: normSym,
          contractType,
          quoteCoin,
          status: itemStatus,
          launchTimeMs: parseTimestampMs(item.launchTime),
          deliveryTimeMs: deliveryMs && deliveryMs > 0 ? deliveryMs : null,
          fundingIntervalMin: parsePositiveNum(item.fundingInterval) ?? 480,
          minQty: parsePositiveNum(lot.minOrderQty) ?? 0.1,
          qtyStep: parsePositiveNum(lot.qtyStep) ?? 0.1,
          tickSize: parsePositiveNum(price.tickSize) ?? 0.0001,
          minNotionalUsd: parsePositiveNum(lot.minNotionalValue) ?? 5,
          maxLeverage: parsePositiveNum(lev.maxLeverage) ?? 10,
          isPreListing: Boolean(item.isPreListing),
        });
      }

      const nextCursor = String(res.nextPageCursor ?? '').trim();
      if (!nextCursor || nextCursor === cursor || list.length === 0) break;
      cursor = nextCursor;
    }

    return out;
  }

  public async fetchLinearInstrumentsAll(): Promise<PitInstrumentMeta[]> {
    const [trading, closed] = await Promise.all([
      this.fetchLinearInstrumentsByStatus('Trading'),
      this.fetchLinearInstrumentsByStatus('Closed'),
    ]);
    const merged = new Map<string, PitInstrumentMeta>();
    for (const item of closed) merged.set(item.symbol, item);
    for (const item of trading) merged.set(item.symbol, item);
    return Array.from(merged.values()).sort((a, b) => a.symbol.localeCompare(b.symbol));
  }

  /**
   * Fetches strictly closed klines (`open_time + tfMs <= nowMs`) over `[startMs, endMs]`.
   */
  public async fetchKlinesRange(
    symbol: string,
    interval: '1h' | '4h' | '1D',
    startMs: number,
    endMs: number
  ): Promise<Array<OhlcvBar & { turnover: number }>> {
    const norm = normalizeBybitSymbol(symbol);
    const tfMs = INTERVAL_MS_MAP[interval];
    const nowMs = this.nowFn();
    const effectiveEnd = Math.min(endMs, nowMs);
    const byTs = new Map<number, OhlcvBar & { turnover: number }>();

    let cursorEnd = effectiveEnd;
    for (let page = 0; page < 120; page++) {
      if (cursorEnd < startMs) break;
      const res = await this.getJson<{ list?: string[][] }>('/v5/market/kline', {
        category: 'linear',
        symbol: norm,
        interval: BYBIT_KLINE_INTERVAL_MAP[interval],
        start: Math.max(0, Math.floor(startMs)),
        end: Math.floor(cursorEnd),
        limit: 1000,
      });

      const list = res.list ?? [];
      if (list.length === 0) break;

      let oldestMs = Number.POSITIVE_INFINITY;
      for (const row of list) {
        const openTime = parseTimestampMs(row[0]);
        const open = parseFiniteNum(row[1]);
        const high = parseFiniteNum(row[2]);
        const low = parseFiniteNum(row[3]);
        const close = parseFiniteNum(row[4]);
        const volume = parseFiniteNum(row[5]) ?? 0;
        const turnover = parseFiniteNum(row[6]) ?? (close ?? 0) * volume;
        if (openTime === null || open === null || high === null || low === null || close === null) {
          continue;
        }
        if (openTime < oldestMs) oldestMs = openTime;
        // Strict Zero-Lookahead: only completely closed bars
        if (openTime + tfMs > nowMs) continue;
        if (openTime < startMs || openTime > endMs) continue;
        byTs.set(openTime, { open_time: openTime, open, high, low, close, volume, turnover });
      }

      if (!Number.isFinite(oldestMs) || oldestMs <= startMs || oldestMs - 1 >= cursorEnd) break;
      cursorEnd = oldestMs - 1;
      if (list.length < 1000 && oldestMs <= startMs + tfMs) break;
    }

    return Array.from(byTs.values()).sort((a, b) => a.open_time - b.open_time);
  }

  /**
   * Fetches historical funding rates strictly using `endTime`-only pagination (NO `startTime`),
   * which is required for Bybit `status=Closed` delisted contracts.
   */
  public async fetchFundingHistoryEndTimeOnly(
    symbol: string,
    startMs: number,
    endMs: number,
    maxPages = 250
  ): Promise<PitFundingEvent[]> {
    const norm = normalizeBybitSymbol(symbol);
    const byTs = new Map<number, PitFundingEvent>();
    let cursorEnd = Math.floor(endMs);

    for (let page = 0; page < maxPages; page++) {
      if (cursorEnd < startMs) break;
      // Intentionally NEVER pass `startTime` so closed contracts paginate reliably!
      const res = await this.getJson<{ list?: Array<Record<string, unknown>> }>(
        '/v5/market/funding/history',
        {
          category: 'linear',
          symbol: norm,
          endTime: cursorEnd,
          limit: 200,
        }
      );

      const list = res.list ?? [];
      if (list.length === 0) break;

      let oldestMs = Number.POSITIVE_INFINITY;
      for (const item of list) {
        const tsMs = parseTimestampMs(item.fundingRateTimestamp);
        const rate = parseFiniteNum(item.fundingRate);
        if (tsMs === null || rate === null) continue;
        if (tsMs < oldestMs) oldestMs = tsMs;
        if (tsMs >= startMs && tsMs <= endMs) {
          byTs.set(tsMs, { symbol: norm, tsMs, fundingRate: rate });
        }
      }

      if (!Number.isFinite(oldestMs) || oldestMs <= startMs || oldestMs - 1 >= cursorEnd) break;
      cursorEnd = oldestMs - 1;
      if (list.length < 200) break;
    }

    return Array.from(byTs.values()).sort((a, b) => a.tsMs - b.tsMs);
  }

  /**
   * Fetches Base-Coin denominated `singleOpenInterest` (`1h` or `4h`) with strict Factor-2 unit guard.
   */
  public async fetchSingleOpenInterestRange(
    symbol: string,
    interval: '1h' | '4h',
    startMs: number,
    endMs: number,
    opts?: { failOnFactor2Violation?: boolean; maxPages?: number }
  ): Promise<PitOiFetchResult> {
    const norm = normalizeBybitSymbol(symbol);
    const failOnViolation = opts?.failOnFactor2Violation ?? true;
    const maxPages = opts?.maxPages ?? 250;
    const byTs = new Map<number, PitOiRow>();
    let factor2RejectCount = 0;
    let cursorEnd = Math.floor(endMs);

    for (let page = 0; page < maxPages; page++) {
      if (cursorEnd < startMs) break;
      const res = await this.getJson<{
        list?: Array<Record<string, unknown>>;
        nextPageCursor?: string;
      }>('/v5/market/open-interest', {
        category: 'linear',
        symbol: norm,
        intervalTime: BYBIT_OI_INTERVAL_MAP[interval],
        endTime: cursorEnd,
        limit: 200,
      });

      const list = res.list ?? [];
      if (list.length === 0) break;

      let oldestMs = Number.POSITIVE_INFINITY;
      for (const item of list) {
        const tsMs = parseTimestampMs(item.timestamp);
        if (tsMs === null) continue;
        if (tsMs < oldestMs) oldestMs = tsMs;
        if (tsMs < startMs || tsMs > endMs) continue;

        const check = validateSingleOpenInterestFactor2(
          item.singleOpenInterest,
          item.openInterest
        );
        if (!check.ok) {
          factor2RejectCount += 1;
          if (failOnViolation) {
            throw new Error(
              `OI Factor-2 Guard failed on ${norm} (${interval}) @ ${tsMs}: ${check.reason}`
            );
          }
          continue;
        }

        byTs.set(tsMs, {
          symbol: norm,
          interval,
          tsMs,
          singleOi: Number(item.singleOpenInterest),
          rawOpenInterest: parseNonNegativeNum(item.openInterest),
          unitRatio: check.unitRatio,
        });
      }

      if (!Number.isFinite(oldestMs) || oldestMs <= startMs || oldestMs - 1 >= cursorEnd) break;
      cursorEnd = oldestMs - 1;
      if (list.length < 200) break;
    }

    const rows = Array.from(byTs.values()).sort((a, b) => a.tsMs - b.tsMs);
    let unitFlipWarnings = 0;
    for (let i = 1; i < rows.length; i++) {
      const prev = rows[i - 1];
      const curr = rows[i];
      if (prev.unitRatio !== null && curr.unitRatio !== null) {
        if (Math.abs(curr.unitRatio - prev.unitRatio) >= 0.05) {
          unitFlipWarnings += 1;
        }
      }
    }

    return { rows, factor2RejectCount, unitFlipWarnings };
  }
}
