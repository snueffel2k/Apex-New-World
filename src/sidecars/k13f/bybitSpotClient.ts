import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import {
  DAY_MS,
  type DailySpotCandle,
  type K13fMarketUnit,
  type K13fOrderSide,
  type SpotInstrumentSpec,
  type SpotTickerPrice,
  type UtaCoinBalance,
  type UtaLinearPositionSummary,
} from './types.ts';

export interface SpotHttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

export interface SpotHttpResponse {
  statusCode: number;
  body: string;
  headers?: Record<string, string | string[] | undefined>;
}

export type SpotHttpTransport = (req: SpotHttpRequest) => Promise<SpotHttpResponse>;

interface BybitV5Envelope<T = Record<string, unknown>> {
  retCode: number;
  retMsg: string;
  result: T;
  time?: number;
}

export class BybitSpotApiError extends Error {
  public readonly endpoint: string;
  public readonly retCode: number;
  public readonly retMsg: string;

  constructor(endpoint: string, retCode: number, retMsg: string) {
    super(`Bybit V5 Spot API error on ${endpoint}: [${retCode}] ${retMsg}`);
    this.name = 'BybitSpotApiError';
    this.endpoint = endpoint;
    this.retCode = retCode;
    this.retMsg = retMsg;
  }
}

export interface SpotOrderFillSnapshot {
  orderId: string;
  orderLinkId: string;
  symbol: string;
  side: K13fOrderSide;
  orderStatus: string;
  cumExecQty: number;
  cumExecValue: number;
  avgPrice: number;
  cumExecFee: number;
  feeCurrency: string;
  updatedTimeMs: number;
}

export interface BybitSpotClientOptions {
  baseUrl: string;
  apiKey?: string;
  apiSecret?: string;
  /** Hard safety switch: MUST be `false` in `SHADOW` mode so 0 live orders can ever be sent. */
  allowOrderSubmission: boolean;
  recvWindowMs?: number;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  transport?: SpotHttpTransport;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
}

const ipv4HttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8, family: 4 });
const ipv4HttpAgent = new http.Agent({ keepAlive: true, maxSockets: 8, family: 4 });

function parseNum(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parsePosNum(value: unknown): number | null {
  const n = parseNum(value);
  return n !== null && n > 0 ? n : null;
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createIpv4SpotTransport(): SpotHttpTransport {
  return (reqOpts: SpotHttpRequest): Promise<SpotHttpResponse> =>
    new Promise((resolve, reject) => {
      const parsed = new URL(reqOpts.url);
      const isHttps = parsed.protocol === 'https:';
      const requestFn = isHttps ? https.request : http.request;
      let settled = false;

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        reject(err);
      };
      const finishResolve = (res: SpotHttpResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        resolve(res);
      };

      const req = requestFn(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          method: reqOpts.method,
          headers: reqOpts.headers,
          family: 4,
          agent: isHttps ? ipv4HttpsAgent : ipv4HttpAgent,
          timeout: reqOpts.timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer | string) => {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
          });
          res.on('end', () => {
            finishResolve({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
              headers: res.headers as Record<string, string | string[] | undefined>,
            });
          });
          res.on('error', (err) => finishReject(err));
        }
      );

      const hardTimer = setTimeout(() => {
        const err = new Error(`Bybit Spot IPv4 hard timeout (${reqOpts.timeoutMs + 1500}ms) on ${parsed.pathname}`);
        req.destroy(err);
        finishReject(err);
      }, reqOpts.timeoutMs + 1500);

      req.on('timeout', () => {
        const err = new Error(`Bybit Spot IPv4 socket timeout (${reqOpts.timeoutMs}ms) on ${parsed.pathname}`);
        req.destroy(err);
        finishReject(err);
      });
      req.on('error', (err) => finishReject(err));

      if (reqOpts.body !== undefined) {
        req.write(reqOpts.body);
      }
      req.end();
    });
}

export function buildK13fOrderLinkId(params: {
  mode: string;
  rebalanceDate: string;
  side: K13fOrderSide;
  symbol: string;
  seq: number;
}): string {
  const modeTag = params.mode === 'LIVE' ? 'lv' : params.mode === 'DEMO_LIVE' ? 'dm' : 'sh';
  const dateCompact = params.rebalanceDate.replace(/-/g, '');
  const sideTag = params.side === 'Buy' ? 'b' : 's';
  const symCompact = params.symbol.replace(/USDT$/i, '').toLowerCase().slice(0, 8);
  const raw = `k13f-${modeTag}-${dateCompact}-${sideTag}-${symCompact}-${params.seq}`;
  return raw.slice(0, 36);
}

/**
 * Isolated Bybit V5 Spot Client for the K13-F Sidecar.
 *
 * Hard Invariants:
 * - Strictly isolated from `src/server/execution/bybitV5Client.ts`.
 * - Forces IPv4 TLS (`family: 4`).
 * - Refuses ANY order placement when `allowOrderSubmission === false` (hard guarantee for `SHADOW`).
 * - Hardcodes `category: "spot"`, `orderType: "Market"`, `isLeverage: 0`, and explicit
 *   `marketUnit` (`"quoteCoin"` for Buy, `"baseCoin"` for Sell).
 */
export class BybitSpotClient {
  public readonly baseUrl: string;
  public readonly allowOrderSubmission: boolean;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly recvWindowMs: number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly transport: SpotHttpTransport;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private serverTimeOffsetMs = 0;

  constructor(options: BybitSpotClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.allowOrderSubmission = options.allowOrderSubmission === true;
    this.apiKey = (options.apiKey ?? '').trim();
    this.apiSecret = (options.apiSecret ?? '').trim();
    this.recvWindowMs = options.recvWindowMs ?? 15_000;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxRetries = options.maxRetries ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 250;
    this.transport = options.transport ?? createIpv4SpotTransport();
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.sleepFn = options.sleepFn ?? defaultSleep;
  }

  public hasCredentials(): boolean {
    return this.apiKey.length > 0 && this.apiSecret.length > 0;
  }

  public signPayload(timestampMs: number, payloadOrQuery: string): string {
    const prehash = `${timestampMs}${this.apiKey}${this.recvWindowMs}${payloadOrQuery}`;
    return crypto.createHmac('sha256', this.apiSecret).update(prehash).digest('hex');
  }

  private buildQueryString(params: Record<string, string | number | undefined>): string {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === '') continue;
      parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
    }
    return parts.join('&');
  }

  public async syncServerTime(): Promise<number> {
    const res = await this.rawRequest<{ timeSecond?: string; timeNano?: string }>(
      'GET',
      '/v5/market/time',
      {},
      false
    );
    const serverMs = res.result.timeNano
      ? Math.floor(Number(res.result.timeNano) / 1_000_000)
      : res.result.timeSecond
        ? Number(res.result.timeSecond) * 1000
        : Number(res.time ?? this.nowFn());
    if (Number.isFinite(serverMs) && serverMs > 0) {
      this.serverTimeOffsetMs = serverMs - this.nowFn();
    }
    return serverMs;
  }

  private async rawRequest<T>(
    method: 'GET' | 'POST',
    endpoint: string,
    params: Record<string, unknown> = {},
    signed = false
  ): Promise<BybitV5Envelope<T>> {
    let clockSynced = false;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const tsMs = this.nowFn() + this.serverTimeOffsetMs;
      let url = `${this.baseUrl}${endpoint}`;
      let body: string | undefined;
      let signStr = '';

      if (method === 'GET') {
        const qs = this.buildQueryString(params as Record<string, string | number | undefined>);
        if (qs) url = `${url}?${qs}`;
        signStr = qs;
      } else {
        body = JSON.stringify(params);
        signStr = body;
      }

      const headers: Record<string, string> = {
        Accept: 'application/json',
      };
      if (method === 'POST') {
        headers['Content-Type'] = 'application/json';
      }
      if (signed) {
        if (!this.hasCredentials()) {
          throw new Error(`Bybit Spot signed endpoint ${endpoint} requires API credentials`);
        }
        headers['X-BAPI-API-KEY'] = this.apiKey;
        headers['X-BAPI-TIMESTAMP'] = String(tsMs);
        headers['X-BAPI-SIGN'] = this.signPayload(tsMs, signStr);
        headers['X-BAPI-SIGN-TYPE'] = '2';
        headers['X-BAPI-RECV-WINDOW'] = String(this.recvWindowMs);
      }

      try {
        const resp = await this.transport({
          method,
          url,
          headers,
          body,
          timeoutMs: this.timeoutMs,
        });

        if ((resp.statusCode === 429 || resp.statusCode >= 500) && attempt < this.maxRetries) {
          await this.sleepFn(this.retryDelayMs * 2 ** attempt);
          continue;
        }

        let parsed: BybitV5Envelope<T>;
        try {
          parsed = JSON.parse(resp.body) as BybitV5Envelope<T>;
        } catch {
          throw new Error(`Invalid JSON from Bybit Spot ${endpoint} (HTTP ${resp.statusCode})`);
        }

        if (parsed.retCode === 0) {
          return parsed;
        }

        if (parsed.retCode === 10002 && !clockSynced && attempt < this.maxRetries && endpoint !== '/v5/market/time') {
          clockSynced = true;
          await this.syncServerTime();
          continue;
        }

        if (parsed.retCode === 10006 && attempt < this.maxRetries) {
          await this.sleepFn(this.retryDelayMs * 2 ** attempt);
          continue;
        }

        throw new BybitSpotApiError(endpoint, parsed.retCode, parsed.retMsg);
      } catch (err) {
        if (err instanceof BybitSpotApiError) {
          throw err;
        }
        const canRetryOrder =
          endpoint !== '/v5/order/create' ||
          (typeof params.orderLinkId === 'string' && params.orderLinkId.length > 0);
        if (attempt < this.maxRetries && canRetryOrder) {
          await this.sleepFn(this.retryDelayMs * 2 ** attempt);
          continue;
        }
        throw err;
      }
    }

    throw new Error(`Bybit Spot request exhausted retries: ${method} ${endpoint}`);
  }

  public async getSpotDailyKlines(symbol: string, limit = 120): Promise<DailySpotCandle[]> {
    const res = await this.rawRequest<{ list?: string[][] }>(
      'GET',
      '/v5/market/kline',
      {
        category: 'spot',
        symbol: symbol.toUpperCase(),
        interval: 'D',
        limit: Math.max(100, Math.min(1000, Math.floor(limit))),
      },
      false
    );

    const candles: DailySpotCandle[] = [];
    for (const row of res.result?.list ?? []) {
      const openTimeMs = Number(row[0]);
      const open = Number(row[1]);
      const high = Number(row[2]);
      const low = Number(row[3]);
      const close = Number(row[4]);
      const volume = Number(row[5]);
      const turnover = parseNum(row[6]) ?? undefined;
      candles.push({
        openTimeMs,
        closeTimeMs: openTimeMs + DAY_MS,
        open,
        high,
        low,
        close,
        volume,
        turnover,
      });
    }
    candles.sort((a, b) => a.openTimeMs - b.openTimeMs);
    return candles;
  }

  public async getSpotInstrumentSpec(symbol: string): Promise<SpotInstrumentSpec> {
    type RawSpotInstrument = {
      symbol?: string;
      baseCoin?: string;
      quoteCoin?: string;
      status?: string;
      lotSizeFilter?: {
        basePrecision?: string;
        quotePrecision?: string;
        minOrderQty?: string;
        maxOrderQty?: string;
        minOrderAmt?: string;
        maxOrderAmt?: string;
      };
      priceFilter?: {
        tickSize?: string;
      };
    };

    const sym = symbol.toUpperCase();
    const res = await this.rawRequest<{ list?: RawSpotInstrument[] }>(
      'GET',
      '/v5/market/instruments-info',
      { category: 'spot', symbol: sym },
      false
    );
    const item = res.result?.list?.[0];
    if (!item) {
      throw new Error(`Bybit Spot instrument ${sym} not found on ${this.baseUrl}`);
    }
    const status = String(item.status ?? '');
    if (status !== 'Trading') {
      throw new Error(`Bybit Spot instrument ${sym} status is "${status}" (expected "Trading")`);
    }
    const basePrecision = parsePosNum(item.lotSizeFilter?.basePrecision);
    const quotePrecision = parsePosNum(item.lotSizeFilter?.quotePrecision);
    const minOrderQty = parsePosNum(item.lotSizeFilter?.minOrderQty) ?? 0;
    const maxOrderQty = parsePosNum(item.lotSizeFilter?.maxOrderQty) ?? 0;
    const minOrderAmt = parsePosNum(item.lotSizeFilter?.minOrderAmt) ?? 5;
    const maxOrderAmt = parsePosNum(item.lotSizeFilter?.maxOrderAmt) ?? 0;
    const tickSize = parsePosNum(item.priceFilter?.tickSize) ?? 0.01;

    if (basePrecision === null || quotePrecision === null) {
      throw new Error(
        `Bybit Spot instrument ${sym} missing valid basePrecision/quotePrecision (${String(item.lotSizeFilter?.basePrecision)} / ${String(item.lotSizeFilter?.quotePrecision)})`
      );
    }

    return {
      symbol: String(item.symbol ?? sym).toUpperCase(),
      baseCoin: String(item.baseCoin ?? sym.replace(/USDT$/, '')).toUpperCase(),
      quoteCoin: String(item.quoteCoin ?? 'USDT').toUpperCase(),
      status,
      basePrecision,
      quotePrecision,
      minOrderQty,
      maxOrderQty,
      minOrderAmt,
      maxOrderAmt,
      tickSize,
    };
  }

  public async getSpotTicker(symbol: string): Promise<SpotTickerPrice> {
    const sym = symbol.toUpperCase();
    const res = await this.rawRequest<{ list?: Array<Record<string, unknown>> }>(
      'GET',
      '/v5/market/tickers',
      { category: 'spot', symbol: sym },
      false
    );
    const item = res.result?.list?.[0];
    if (!item) {
      throw new Error(`Bybit Spot ticker missing for ${sym}`);
    }
    const bid1Price = parsePosNum(item.bid1Price) ?? 0;
    const ask1Price = parsePosNum(item.ask1Price) ?? 0;
    const lastPrice = parsePosNum(item.lastPrice) ?? (bid1Price > 0 && ask1Price > 0 ? (bid1Price + ask1Price) / 2 : 0);
    if (lastPrice <= 0) {
      throw new Error(`Bybit Spot ticker invalid price for ${sym}`);
    }
    return {
      symbol: sym,
      bid1Price: bid1Price > 0 ? bid1Price : lastPrice,
      ask1Price: ask1Price > 0 ? ask1Price : lastPrice,
      lastPrice,
    };
  }

  /**
   * Fetches full Unified Trading Account (UTA) wallet balances across ALL coins (no `coin=USDT` filter)
   * so `account.totalEquity` reflects true combined UTA equity (USDT + Spot BTC/XAUT + Perp uPnL),
   * and per-coin spot holdings (`BTC`, `XAUT`, `USDT`) are returned accurately.
   */
  public async getUtaWalletBalance(): Promise<{
    totalEquityUsd: number;
    usdtWalletBalance: number;
    freeUsdtUsd: number;
    usedPerpMarginUsd: number;
    coins: Map<string, UtaCoinBalance>;
  }> {
    const res = await this.rawRequest<{
      list?: Array<{
        totalEquity?: string;
        totalAvailableBalance?: string;
        totalWalletBalance?: string;
        totalInitialMargin?: string;
        coin?: Array<Record<string, unknown>>;
      }>;
    }>('GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED' }, true);

    const account = res.result?.list?.[0];
    if (!account) {
      throw new Error('Bybit UTA wallet-balance returned empty account list');
    }

    const coins = new Map<string, UtaCoinBalance>();
    for (const raw of account.coin ?? []) {
      const coinName = String(raw.coin ?? '').trim().toUpperCase();
      if (!coinName) continue;
      coins.set(coinName, {
        coin: coinName,
        walletBalance: parseNum(raw.walletBalance) ?? 0,
        equity: parseNum(raw.equity) ?? parseNum(raw.walletBalance) ?? 0,
        usdValue: parseNum(raw.usdValue) ?? 0,
        availableToWithdraw: parseNum(raw.availableToWithdraw),
        locked: parseNum(raw.locked) ?? 0,
        totalPositionIM: parseNum(raw.totalPositionIM) ?? 0,
        totalOrderIM: parseNum(raw.totalOrderIM) ?? 0,
        bonus: parseNum(raw.bonus) ?? 0,
      });
    }

    const usdt = coins.get('USDT');
    const usdtWalletBalance = usdt?.walletBalance ?? 0;
    const usedPerpMarginUsd = (usdt?.totalPositionIM ?? 0) + (usdt?.totalOrderIM ?? 0);

    let freeUsdtUsd: number;
    if (usdt && usdt.availableToWithdraw !== null) {
      freeUsdtUsd = Math.max(0, usdt.availableToWithdraw);
    } else if (usdt) {
      freeUsdtUsd = Math.max(
        0,
        usdt.walletBalance - usdt.totalPositionIM - usdt.totalOrderIM - usdt.locked - usdt.bonus
      );
    } else {
      freeUsdtUsd = 0;
    }

    const totalEquityUsd =
      parseNum(account.totalEquity) ??
      Array.from(coins.values()).reduce((acc, c) => acc + c.usdValue, 0);

    if (!Number.isFinite(totalEquityUsd) || totalEquityUsd <= 0) {
      throw new Error(`Bybit UTA wallet-balance returned invalid totalEquity (${totalEquityUsd})`);
    }

    return {
      totalEquityUsd,
      usdtWalletBalance,
      freeUsdtUsd,
      usedPerpMarginUsd,
      coins,
    };
  }

  /**
   * Read-only inspection of open `v8.0-LEAN` linear USDT perpetual positions.
   * If a strictly Spot-Only API key returns permission error (`10005` / `33004`), degrades
   * safely to `{ verified: false }` so the UTA margin guard reserves ALL 5 perp slots conservatively.
   */
  public async getOpenLinearPositions(): Promise<{
    positions: UtaLinearPositionSummary[];
    verified: boolean;
    warning: string | null;
  }> {
    try {
      const positions: UtaLinearPositionSummary[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page++) {
        const res = await this.rawRequest<{
          list?: Array<Record<string, unknown>>;
          nextPageCursor?: string;
        }>(
          'GET',
          '/v5/position/list',
          { category: 'linear', settleCoin: 'USDT', limit: 200, cursor },
          true
        );

        for (const p of res.result?.list ?? []) {
          const size = parseNum(p.size) ?? 0;
          if (size <= 0) continue;
          positions.push({
            symbol: String(p.symbol ?? '').toUpperCase(),
            side: String(p.side ?? ''),
            size,
            positionIM: parseNum(p.positionIM) ?? 0,
            unrealisedPnl: parseNum(p.unrealisedPnl) ?? 0,
          });
        }

        const next = typeof res.result?.nextPageCursor === 'string' ? res.result.nextPageCursor.trim() : '';
        if (!next) break;
        cursor = next;
      }
      return { positions, verified: true, warning: null };
    } catch (err) {
      if (err instanceof BybitSpotApiError && (err.retCode === 10005 || err.retCode === 33004)) {
        return {
          positions: [],
          verified: false,
          warning: `Linear position/list not permitted on Spot-Only API key [${err.retCode}]; reserving full 5 perp slots conservatively.`,
        };
      }
      throw err;
    }
  }

  /**
   * Invariant 4 — Places a Spot Market Order on Bybit V5 with HARDCODED safety parameters:
   *   - `category: "spot"`
   *   - `orderType: "Market"`
   *   - `isLeverage: 0` (NEVER spot margin/borrowing)
   *   - `marketUnit`: `"quoteCoin"` for Buy, `"baseCoin"` for Sell
   *
   * Hard-blocked whenever `allowOrderSubmission === false` (guaranteed 0 orders in SHADOW mode).
   */
  public async placeSpotMarketOrder(params: {
    symbol: string;
    side: K13fOrderSide;
    qty: string;
    marketUnit: K13fMarketUnit;
    orderLinkId: string;
  }): Promise<{ orderId: string; orderLinkId: string }> {
    if (!this.allowOrderSubmission) {
      throw new Error(
        `SHADOW_ORDER_BLOCKED: refusing to submit ${params.side} ${params.symbol} (order submission disabled)`
      );
    }

    const expectedUnit: K13fMarketUnit = params.side === 'Buy' ? 'quoteCoin' : 'baseCoin';
    if (params.marketUnit !== expectedUnit) {
      throw new Error(
        `SPOT_MARKET_UNIT_VIOLATION: ${params.side} requires marketUnit="${expectedUnit}" (got "${params.marketUnit}")`
      );
    }

    const payload = {
      category: 'spot' as const,
      symbol: params.symbol.toUpperCase(),
      side: params.side,
      orderType: 'Market' as const,
      qty: params.qty,
      marketUnit: expectedUnit,
      isLeverage: 0 as const,
      orderLinkId: params.orderLinkId,
    };

    try {
      const res = await this.rawRequest<{ orderId?: string; orderLinkId?: string }>(
        'POST',
        '/v5/order/create',
        payload,
        true
      );
      return {
        orderId: String(res.result?.orderId ?? ''),
        orderLinkId: String(res.result?.orderLinkId ?? params.orderLinkId),
      };
    } catch (err) {
      // Idempotent recovery on duplicate orderLinkId (110072 / 170141) after transient network drop
      if (err instanceof BybitSpotApiError && (err.retCode === 110072 || err.retCode === 170141)) {
        const existing = await this.querySpotOrder(params.symbol, { orderLinkId: params.orderLinkId });
        if (existing) {
          return { orderId: existing.orderId, orderLinkId: existing.orderLinkId };
        }
      }
      throw err;
    }
  }

  public async querySpotOrder(
    symbol: string,
    lookup: { orderId?: string; orderLinkId?: string }
  ): Promise<SpotOrderFillSnapshot | null> {
    const sym = symbol.toUpperCase();
    const parseRow = (o: Record<string, unknown>): SpotOrderFillSnapshot => {
      const cumExecQty = parseNum(o.cumExecQty) ?? 0;
      const cumExecValue = parseNum(o.cumExecValue) ?? 0;
      const rawAvg = parseNum(o.avgPrice) ?? 0;
      const avgPrice = rawAvg > 0 ? rawAvg : cumExecQty > 0 ? cumExecValue / cumExecQty : 0;
      const feeDetails = o.cumFeeDetail as Record<string, unknown> | undefined;
      let feeCurrency = String(o.feeCurrency ?? '');
      let cumExecFee = parseNum(o.cumExecFee) ?? 0;
      if (!feeCurrency && feeDetails && typeof feeDetails === 'object') {
        const entries = Object.entries(feeDetails);
        if (entries.length > 0) {
          feeCurrency = entries[0][0];
          const parsedFee = parseNum(entries[0][1]);
          if (parsedFee !== null) cumExecFee = parsedFee;
        }
      }
      return {
        orderId: String(o.orderId ?? lookup.orderId ?? ''),
        orderLinkId: String(o.orderLinkId ?? lookup.orderLinkId ?? ''),
        symbol: String(o.symbol ?? sym).toUpperCase(),
        side: String(o.side ?? 'Buy') as K13fOrderSide,
        orderStatus: String(o.orderStatus ?? ''),
        cumExecQty,
        cumExecValue,
        avgPrice,
        cumExecFee,
        feeCurrency,
        updatedTimeMs: parseNum(o.updatedTime) ?? this.nowFn(),
      };
    };

    const rt = await this.rawRequest<{ list?: Array<Record<string, unknown>> }>(
      'GET',
      '/v5/order/realtime',
      {
        category: 'spot',
        symbol: sym,
        orderId: lookup.orderId,
        orderLinkId: lookup.orderLinkId,
      },
      true
    );
    if (rt.result?.list && rt.result.list.length > 0) {
      return parseRow(rt.result.list[0]);
    }

    const hist = await this.rawRequest<{ list?: Array<Record<string, unknown>> }>(
      'GET',
      '/v5/order/history',
      {
        category: 'spot',
        symbol: sym,
        orderId: lookup.orderId,
        orderLinkId: lookup.orderLinkId,
        limit: 5,
      },
      true
    );
    if (hist.result?.list && hist.result.list.length > 0) {
      return parseRow(hist.result.list[0]);
    }

    return null;
  }

  /**
   * Polls until a Spot Market order reaches terminal `Filled` state (fail-closed on timeout/reject).
   * Required by Invariant 2 (Sell-Before-Buy) so Buy never starts before Sell settles.
   */
  public async waitForSpotOrderFill(params: {
    symbol: string;
    orderId: string;
    orderLinkId?: string;
    maxAttempts?: number;
    pollIntervalMs?: number;
  }): Promise<SpotOrderFillSnapshot> {
    const maxAttempts = params.maxAttempts ?? 20;
    const pollIntervalMs = params.pollIntervalMs ?? 500;

    let lastSeen: SpotOrderFillSnapshot | null = null;
    for (let i = 0; i < maxAttempts; i++) {
      const snap = await this.querySpotOrder(params.symbol, {
        orderId: params.orderId,
        orderLinkId: params.orderLinkId,
      });
      if (snap) {
        lastSeen = snap;
        if (snap.orderStatus === 'Filled' && snap.cumExecQty > 0) {
          return snap;
        }
        if (
          (snap.orderStatus === 'Rejected' ||
            snap.orderStatus === 'Cancelled' ||
            snap.orderStatus === 'PartiallyFilledCanceled') &&
          snap.cumExecQty <= 0
        ) {
          throw new Error(
            `Spot order ${params.orderId} (${params.symbol}) terminated unfilled with status=${snap.orderStatus}`
          );
        }
        if (snap.orderStatus === 'PartiallyFilledCanceled' && snap.cumExecQty > 0) {
          return snap;
        }
      }
      if (i < maxAttempts - 1) {
        await this.sleepFn(pollIntervalMs);
      }
    }

    throw new Error(
      `Spot order ${params.orderId} (${params.symbol}) did not confirm Filled within ${maxAttempts} polls (lastStatus=${lastSeen?.orderStatus ?? 'NOT_FOUND'})`
    );
  }
}
