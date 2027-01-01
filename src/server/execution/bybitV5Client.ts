import crypto from 'node:crypto';
import https from 'node:https';
import type { BybitEnvironment, BybitInstrumentSpec, EquitySource, OhlcvBar } from '../../shared/types.ts';

export type { BybitEnvironment };

export interface BybitHttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  freshSocket?: boolean;
}

export interface BybitHttpResponse {
  statusCode: number;
  body: string;
  headers?: Record<string, string | string[] | undefined>;
}

export type BybitTransport = (req: BybitHttpRequest) => Promise<BybitHttpResponse>;

export interface BybitV5RawEnvelope<T = Record<string, unknown>> {
  retCode: number;
  retMsg: string;
  result: T;
  time?: number;
}

export interface BybitPositionItem {
  symbol: string;
  side: 'Buy' | 'Sell' | 'None' | '';
  size: number;
  avgPrice: number;
  markPrice: number;
  leverage: number;
  tradeMode: number; // 0: cross, 1: isolated (Classic)
  stopLoss: number;
  trailingStop: number;
  activePrice?: number;
  unrealisedPnl: number;
  cumRealisedPnl: number;
  positionIdx: number;
}

export interface BybitOpenOrderItem {
  orderId: string;
  orderLinkId: string;
  symbol: string;
  side: 'Buy' | 'Sell';
  orderType: string;
  stopOrderType?: string;
  price: number;
  qty: number;
  leavesQty: number;
  cumExecQty: number;
  avgPrice: number;
  orderStatus: string;
  triggerPrice?: number;
  rejectReason?: string;
  timeInForce: string;
  reduceOnly?: boolean;
  closeOnTrigger?: boolean;
  createdTime: number;
  updatedTime: number;
}

export interface BybitTickerBbo {
  symbol: string;
  bid1Price: number;
  ask1Price: number;
  lastPrice: number;
  markPrice: number;
  fundingRate?: number;
  fundingIntervalHour?: number;
  turnover24h?: number;
}

export interface BybitClosedPnlItem {
  symbol: string;
  orderId: string;
  side: 'Buy' | 'Sell' | '';
  qty: number;
  orderPrice: number;
  orderType: string;
  execType: string;
  closedSize: number;
  cumEntryValue: number;
  avgEntryPrice: number;
  cumExitValue: number;
  avgExitPrice: number;
  closedPnl: number;
  openFee: number | null;
  closeFee: number | null;
  fillCount: number;
  leverage: number;
  createdTime: number;
  updatedTime: number;
}

export interface BybitFundingSettlementItem {
  id: string;
  symbol: string;
  funding: number;
  transactionTime: number;
}

export interface PlacePostOnlyOrderParams {
  symbol: string;
  side: 'Buy' | 'Sell';
  qty: string;
  price: string;
  orderLinkId: string;
  stopLoss?: string;
  positionIdx?: number;
}

export interface PlaceEntryOrderParams extends PlacePostOnlyOrderParams {
  timeInForce?: 'PostOnly' | 'IOC' | 'GTC';
}

export interface SetTradingStopParams {
  symbol: string;
  stopLoss: string;
  tpslMode?: 'Full' | 'Partial';
  activePrice?: string;
  trailingStop?: string;
  slTriggerBy?: 'MarkPrice' | 'LastPrice' | 'IndexPrice';
  positionIdx?: number;
}

export interface BybitV5ClientOptions {
  apiKey?: string;
  apiSecret?: string;
  environment?: BybitEnvironment;
  testnet?: boolean;
  baseUrl?: string;
  recvWindowMs?: number;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  transport?: BybitTransport;
  nowFn?: () => number;
  /** [P1-LF-03 Opt-In] Read list[0].totalEquity for portfolio equity while keeping free margin USDT-only. */
  useUtaTotalEquity?: boolean;
}

export class BybitApiError extends Error {
  public readonly retCode: number;
  public readonly retMsg: string;
  public readonly endpoint: string;

  constructor(endpoint: string, retCode: number, retMsg: string) {
    super(`Bybit V5 error on ${endpoint}: [${retCode}] ${retMsg}`);
    this.name = 'BybitApiError';
    this.endpoint = endpoint;
    this.retCode = retCode;
    this.retMsg = retMsg;
  }
}

class RetryableHttpStatusError extends Error {
  public readonly statusCode: number;
  constructor(endpoint: string, statusCode: number) {
    super(`Bybit V5 transient HTTP ${statusCode} on ${endpoint}`);
    this.name = 'RetryableHttpStatusError';
    this.statusCode = statusCode;
  }
}

export function parseBybitNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function parseBybitPositiveNumber(value: unknown): number | null {
  const parsed = parseBybitNumber(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

const pooledIpv4HttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 16,
  family: 4,
});

export function resolveBybitBaseUrl(options: Pick<BybitV5ClientOptions, 'baseUrl' | 'environment' | 'testnet'>): string {
  if (options.baseUrl) return options.baseUrl.replace(/\/+$/, '');
  if (options.environment === 'DEMO') return 'https://api-demo.bybit.com';
  if (options.environment === 'TESTNET' || options.testnet) return 'https://api-testnet.bybit.com';
  return 'https://api.bybit.com';
}

export function createIpv4HttpsTransport(): BybitTransport {
  return (reqOpts: BybitHttpRequest): Promise<BybitHttpResponse> => {
    return new Promise((resolve, reject) => {
      const parsed = new URL(reqOpts.url);
      let settled = false;

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        reject(err);
      };

      const finishResolve = (res: BybitHttpResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        resolve(res);
      };

      const req = https.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || 443,
          path: `${parsed.pathname}${parsed.search}`,
          method: reqOpts.method,
          headers: reqOpts.headers,
          family: 4,
          agent: reqOpts.freshSocket ? false : pooledIpv4HttpsAgent,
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
          res.on('aborted', () => finishReject(new Error(`Bybit IPv4 response aborted for ${reqOpts.method} ${parsed.pathname}`)));
          res.on('close', () => {
            if (!res.complete) {
              finishReject(new Error(`Bybit IPv4 response closed prematurely for ${reqOpts.method} ${parsed.pathname}`));
            }
          });
          res.on('error', (err) => finishReject(err));
        }
      );

      const hardTimer = setTimeout(() => {
        const err = new Error(`Bybit IPv4 hard deadline exceeded (${reqOpts.timeoutMs + 1500}ms) for ${reqOpts.method} ${parsed.pathname}`);
        req.destroy(err);
        finishReject(err);
      }, reqOpts.timeoutMs + 1500);

      req.on('timeout', () => {
        const err = new Error(`Bybit IPv4 socket idle timeout (${reqOpts.timeoutMs}ms) for ${reqOpts.method} ${parsed.pathname}`);
        req.destroy(err);
        finishReject(err);
      });

      req.on('error', (err) => finishReject(err));

      if (reqOpts.body !== undefined) {
        req.write(reqOpts.body);
      }
      req.end();
    });
  };
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class BybitV5Client {
  public readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly recvWindowMs: number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly transport: BybitTransport;
  private readonly nowFn: () => number;
  private readonly useUtaTotalEquity: boolean;
  private serverTimeOffsetMs = 0;
  private syncServerTimeInFlight: Promise<number> | null = null;
  private readonly oneWayModeCache = new Map<
    string,
    { verifiedAtMs: number; result: { oneWayMode: boolean; detectedPositionIdx: number[] } }
  >();
  private readonly oneWayModeCacheTtlMs = 5 * 60_000;
  private accountInfoCache: {
    verifiedAtMs: number;
    result: { marginMode: string; unifiedMarginStatus?: number };
  } | null = null;
  private readonly accountInfoCacheTtlMs = 60_000;

  constructor(options: BybitV5ClientOptions = {}) {
    this.baseUrl = resolveBybitBaseUrl(options);
    this.apiKey = options.apiKey ?? '';
    this.apiSecret = options.apiSecret ?? '';
    this.recvWindowMs = options.recvWindowMs ?? 15_000;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxRetries = options.maxRetries ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 250;
    this.transport = options.transport ?? createIpv4HttpsTransport();
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.useUtaTotalEquity = options.useUtaTotalEquity === true;
  }

  public getEquitySource(): EquitySource {
    return this.useUtaTotalEquity ? 'UTA_TOTAL_EQUITY' : 'USDT_COIN_EQUITY';
  }

  public hasCredentials(): boolean {
    return Boolean(
      this.apiKey &&
        this.apiKey.trim() !== '' &&
        this.apiKey !== 'YOUR_BYBIT_V5_API_KEY' &&
        this.apiSecret &&
        this.apiSecret.trim() !== '' &&
        this.apiSecret !== 'YOUR_BYBIT_V5_API_SECRET'
    );
  }

  public getServerTimeOffsetMs(): number {
    return this.serverTimeOffsetMs;
  }

  public signV5Payload(timestampMs: number, payloadOrQuery: string): string {
    const prehash = `${timestampMs}${this.apiKey}${this.recvWindowMs}${payloadOrQuery}`;
    return crypto.createHmac('sha256', this.apiSecret).update(prehash).digest('hex');
  }

  private buildQueryString(params: Record<string, string | number | undefined>): string {
    const pairs: string[] = [];
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === '') continue;
      pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
    }
    return pairs.join('&');
  }

  public async syncServerTime(): Promise<number> {
    if (this.syncServerTimeInFlight) {
      return this.syncServerTimeInFlight;
    }
    this.syncServerTimeInFlight = (async () => {
      try {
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
      } finally {
        this.syncServerTimeInFlight = null;
      }
    })();
    return this.syncServerTimeInFlight;
  }

  private isRetryableTransportError(err: unknown): boolean {
    if (err instanceof RetryableHttpStatusError) return true;
    if (!(err instanceof Error)) return false;
    const msg = err.message.toLowerCase();
    return (
      msg.includes('timeout') ||
      msg.includes('deadline') ||
      msg.includes('econnreset') ||
      msg.includes('etimedout') ||
      msg.includes('eai_again') ||
      msg.includes('epipe') ||
      msg.includes('aborted') ||
      msg.includes('closed prematurely') ||
      msg.includes('socket hang up') ||
      msg.includes('tls')
    );
  }

  private resolveRateLimitWaitMs(
    headers: Record<string, string | string[] | undefined> | undefined,
    attempt: number
  ): number {
    if (headers) {
      let rawHeader: string | string[] | undefined;
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === 'x-bapi-limit-reset-timestamp') {
          rawHeader = v;
          break;
        }
      }
      const headerStr = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
      const resetTsMs = headerStr !== undefined ? Number(headerStr) : Number.NaN;
      if (Number.isFinite(resetTsMs) && resetTsMs > 0) {
        const serverNowMs = this.nowFn() + this.serverTimeOffsetMs;
        const deltaMs = resetTsMs - serverNowMs;
        return Math.max(50, Math.min(5_000, Math.round(deltaMs)));
      }
    }
    if (this.retryDelayMs <= 0) return 0;
    const expMs = this.retryDelayMs * 2 ** attempt;
    const jitter = 0.5 + Math.random() * 0.5;
    return Math.min(5_000, Math.round(expMs * jitter));
  }

  public invalidateAccountInfoCache(): void {
    this.accountInfoCache = null;
  }

  private async rawRequest<T>(
    method: 'GET' | 'POST',
    endpoint: string,
    params: Record<string, unknown> = {},
    signed = false,
    acceptedRetCodes: number[] = [0]
  ): Promise<BybitV5RawEnvelope<T>> {
    let clockSynced = false;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const timestampMs = this.nowFn() + this.serverTimeOffsetMs;
      let url = `${this.baseUrl}${endpoint}`;
      let body: string | undefined;
      let signPayload = '';

      if (method === 'GET') {
        const qs = this.buildQueryString(params as Record<string, string | number | undefined>);
        if (qs) {
          url = `${url}?${qs}`;
        }
        signPayload = qs;
      } else {
        body = JSON.stringify(params);
        signPayload = body;
      }

      const headers: Record<string, string> = {
        Accept: 'application/json',
      };
      if (method === 'POST') {
        headers['Content-Type'] = 'application/json';
      }
      if (signed) {
        if (!this.apiKey || !this.apiSecret) {
          throw new Error(`Bybit V5 signed endpoint ${endpoint} requires apiKey and apiSecret`);
        }
        headers['X-BAPI-API-KEY'] = this.apiKey;
        headers['X-BAPI-TIMESTAMP'] = String(timestampMs);
        headers['X-BAPI-SIGN'] = this.signV5Payload(timestampMs, signPayload);
        headers['X-BAPI-SIGN-TYPE'] = '2';
        headers['X-BAPI-RECV-WINDOW'] = String(this.recvWindowMs);
      }

      let lastRespHeaders: Record<string, string | string[] | undefined> | undefined;
      try {
        const resp = await this.transport({
          method,
          url,
          headers,
          body,
          timeoutMs: this.timeoutMs,
          freshSocket: attempt > 0,
        });
        lastRespHeaders = resp.headers;

        if (resp.statusCode === 429 || (resp.statusCode >= 500 && resp.statusCode <= 599)) {
          throw new RetryableHttpStatusError(endpoint, resp.statusCode);
        }

        let parsed: BybitV5RawEnvelope<T>;
        try {
          parsed = JSON.parse(resp.body) as BybitV5RawEnvelope<T>;
        } catch {
          throw new Error(`Bybit V5 invalid JSON response on ${endpoint} (HTTP ${resp.statusCode})`);
        }

        if (acceptedRetCodes.includes(parsed.retCode)) {
          return parsed;
        }

        if (parsed.retCode === 110007 || parsed.retCode === 10001 || parsed.retCode === 10032) {
          this.invalidateAccountInfoCache();
        }

        // 10002: invalid timestamp / clock skew -> resync once and retry (skip on final exhausted attempt)
        if (
          parsed.retCode === 10002 &&
          !clockSynced &&
          attempt < this.maxRetries &&
          endpoint !== '/v5/market/time'
        ) {
          clockSynced = true;
          await this.syncServerTime();
          continue;
        }

        // 10006: too many visits / rate limit -> header-aware jittered backoff and retry
        if (parsed.retCode === 10006 && attempt < this.maxRetries) {
          await sleep(this.resolveRateLimitWaitMs(resp.headers, attempt));
          continue;
        }

        throw new BybitApiError(endpoint, parsed.retCode, parsed.retMsg);
      } catch (err) {
        if (err instanceof BybitApiError) {
          throw err;
        }
        const canRetryPostCreate =
          endpoint !== '/v5/order/create' ||
          (typeof params.orderLinkId === 'string' && params.orderLinkId.length > 0);

        if (attempt < this.maxRetries && canRetryPostCreate && this.isRetryableTransportError(err)) {
          await sleep(this.resolveRateLimitWaitMs(lastRespHeaders, attempt));
          continue;
        }
        throw err;
      }
    }

    throw new Error(`Bybit V5 request exhausted retries for ${method} ${endpoint}`);
  }

  public async getServerTime(): Promise<number> {
    return this.syncServerTime();
  }

  public async getKlines(
    symbol: string,
    interval: '1' | '3' | '5' | '15' | '30' | '60' | '120' | '240' | '720' | 'D' | 'W',
    limit = 200,
    start?: number,
    end?: number
  ): Promise<OhlcvBar[]> {
    const res = await this.rawRequest<{ list?: string[][] }>(
      'GET',
      '/v5/market/kline',
      {
        category: 'linear',
        symbol,
        interval,
        limit,
        start,
        end,
      },
      false
    );
    const list = res.result?.list ?? [];
    const bars: OhlcvBar[] = list.map((row) => ({
      open_time: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
      turnover: parseBybitNumber(row[6]) ?? undefined,
    }));
    bars.sort((a, b) => a.open_time - b.open_time);
    return bars;
  }

  public async getMarkPriceKlines(
    symbol: string,
    interval: '1' | '3' | '5' | '15' | '30' | '60' | '120' | '240' | '720' | 'D' | 'W',
    limit = 200,
    start?: number,
    end?: number
  ): Promise<OhlcvBar[]> {
    const res = await this.rawRequest<{ list?: string[][] }>(
      'GET',
      '/v5/market/mark-price-kline',
      {
        category: 'linear',
        symbol,
        interval,
        limit,
        start,
        end,
      },
      false
    );
    const list = res.result?.list ?? [];
    const bars: OhlcvBar[] = list.map((row) => ({
      open_time: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: 0,
    }));
    bars.sort((a, b) => a.open_time - b.open_time);
    return bars;
  }

  public async getInstrumentsInfo(symbol?: string): Promise<BybitInstrumentSpec[]> {
    type RawInstrument = {
      symbol: string;
      status?: string;
      fundingInterval?: string | number;
      isPreListing?: boolean;
      deliveryTime?: string | number;
      lotSizeFilter?: { minOrderQty?: string; qtyStep?: string; minNotionalValue?: string };
      priceFilter?: { tickSize?: string };
      leverageFilter?: { maxLeverage?: string };
    };
    const allItems: RawInstrument[] = [];
    let cursor: string | undefined;
    const maxPages = symbol ? 1 : 10;

    for (let page = 0; page < maxPages; page++) {
      const res = await this.rawRequest<{
        list?: RawInstrument[];
        nextPageCursor?: string;
      }>(
        'GET',
        '/v5/market/instruments-info',
        { category: 'linear', symbol, limit: symbol ? undefined : 1000, cursor },
        false
      );
      const batch = res.result?.list ?? [];
      allItems.push(...batch);
      const nextCursor = typeof res.result?.nextPageCursor === 'string' ? res.result.nextPageCursor.trim() : '';
      if (!nextCursor || symbol || batch.length === 0) break;
      cursor = nextCursor;
    }

    return allItems.map((item) => {
      const parsedMinNotional = parseBybitPositiveNumber(item.lotSizeFilter?.minNotionalValue) ?? 5;
      const fundingIntervalMin = parseBybitPositiveNumber(item.fundingInterval) ?? undefined;
      const contractStatus = typeof item.status === 'string' && item.status.trim() !== '' ? item.status.trim() : undefined;
      const isPreListing = typeof item.isPreListing === 'boolean' ? item.isPreListing : undefined;
      const parsedDeliveryMs = parseBybitPositiveNumber(item.deliveryTime);
      const deliveryTimeMs =
        parsedDeliveryMs !== null && Number.isFinite(parsedDeliveryMs) && parsedDeliveryMs > 0
          ? parsedDeliveryMs
          : undefined;
      return {
        symbol: item.symbol,
        minQty: parseBybitPositiveNumber(item.lotSizeFilter?.minOrderQty) ?? 0,
        qtyStep: parseBybitPositiveNumber(item.lotSizeFilter?.qtyStep) ?? 0,
        tickSize: parseBybitPositiveNumber(item.priceFilter?.tickSize) ?? 0,
        minNotionalUsd: Math.max(5.5, parsedMinNotional),
        maxLeverage: parseBybitPositiveNumber(item.leverageFilter?.maxLeverage) ?? 10,
        ...(fundingIntervalMin !== undefined ? { fundingIntervalMin } : {}),
        ...(contractStatus !== undefined ? { contractStatus } : {}),
        ...(isPreListing !== undefined ? { isPreListing } : {}),
        ...(deliveryTimeMs !== undefined ? { deliveryTimeMs } : {}),
      };
    });
  }

  public async getWalletBalance(
    coin = 'USDT',
    options?: { useUtaTotalEquity?: boolean }
  ): Promise<{
    totalEquityUsd: number;
    availableBalanceUsd: number;
    walletBalanceUsd: number;
    marginSchemaVerified: boolean;
    equitySource: EquitySource;
  }> {
    const useUtaTotalEquity = options?.useUtaTotalEquity ?? this.useUtaTotalEquity;
    const equitySource: EquitySource = useUtaTotalEquity ? 'UTA_TOTAL_EQUITY' : 'USDT_COIN_EQUITY';

    const res = await this.rawRequest<{
      list?: Array<{
        totalEquity?: string;
        totalAvailableBalance?: string;
        totalWalletBalance?: string;
        totalInitialMargin?: string;
        coin?: Array<{
          coin: string;
          equity?: string;
          availableToWithdraw?: string;
          walletBalance?: string;
          totalPositionIM?: string;
          totalOrderIM?: string;
          locked?: string;
          bonus?: string;
        }>;
      }>;
    }>('GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED', coin }, true);

    const account = res.result?.list?.[0];
    const coinEntry = account?.coin?.find((c) => c.coin === coin);

    const coinExplicitAvail = parseBybitNumber(coinEntry?.availableToWithdraw);
    const coinPosIm = parseBybitNumber(coinEntry?.totalPositionIM);
    const coinOrdIm = parseBybitNumber(coinEntry?.totalOrderIM);
    const locked = parseBybitNumber(coinEntry?.locked) ?? 0;
    const bonus = parseBybitNumber(coinEntry?.bonus) ?? 0;
    const hasCoinMarginFields = coinPosIm !== null || coinOrdIm !== null;

    if (useUtaTotalEquity) {
      // [P1-LF-03 Opt-In] Combined UTA portfolio equity (USDT + K13-F Spot + Perp uPnL) for
      // 0.50% sizing & 25% DD HWM. Fail-closed if list[0].totalEquity is missing, NaN, or <= 0
      // so we NEVER silently fall back to 0 or coin[USDT].equity and corrupt HWM.
      const acctTotalEquity = parseBybitPositiveNumber(account?.totalEquity);
      if (acctTotalEquity === null) {
        throw new Error(
          `USE_UTA_TOTAL_EQUITY fail-closed: Bybit /v5/account/wallet-balance returned missing or invalid list[0].totalEquity (raw="${String(account?.totalEquity ?? '')}"); refusing silent fallback to 0 or coin[${coin}].equity`
        );
      }

      // Free USDT margin MUST remain strictly USDT-only — Spot holdings must NEVER be treated as free perp margin!
      const usdtWalletBalance = Math.max(0, parseBybitNumber(coinEntry?.walletBalance) ?? 0);
      let availableBalanceUsd: number;
      if (coinExplicitAvail !== null) {
        availableBalanceUsd = Math.max(0, coinExplicitAvail);
      } else if (hasCoinMarginFields) {
        const totalIm = (coinPosIm ?? 0) + (coinOrdIm ?? 0);
        availableBalanceUsd = Math.max(
          0,
          Number((usdtWalletBalance - totalIm - locked - bonus).toFixed(6))
        );
      } else {
        availableBalanceUsd = Math.max(
          0,
          Number((usdtWalletBalance - locked - bonus).toFixed(6))
        );
      }

      return {
        totalEquityUsd: acctTotalEquity,
        availableBalanceUsd: Number.isFinite(availableBalanceUsd) ? availableBalanceUsd : 0,
        walletBalanceUsd: Number.isFinite(usdtWalletBalance) ? usdtWalletBalance : 0,
        marginSchemaVerified: coinExplicitAvail !== null || hasCoinMarginFields,
        equitySource,
      };
    }

    // [P1-LF-03 Default] Prefer target settlement coin (USDT) equity/walletBalance over multi-coin account totals
    // so non-USDT collateral (e.g. BTC/ETH spot in UTA) NEVER inflates linear USDT sizing or hides drawdown.
    const totalEquityUsd =
      parseBybitNumber(coinEntry?.equity) ??
      parseBybitNumber(coinEntry?.walletBalance) ??
      parseBybitNumber(account?.totalEquity) ??
      0;
    const walletBalanceUsd =
      parseBybitNumber(coinEntry?.walletBalance) ??
      parseBybitNumber(account?.totalWalletBalance) ??
      totalEquityUsd;

    const acctExplicitAvail = parseBybitNumber(account?.totalAvailableBalance);
    const acctIm = parseBybitNumber(account?.totalInitialMargin);

    let availableBalanceUsd: number;
    const hasMarginDeductionFields = hasCoinMarginFields || acctIm !== null;

    if (coinExplicitAvail !== null) {
      availableBalanceUsd = Math.max(0, coinExplicitAvail);
    } else if (hasCoinMarginFields) {
      // Official Bybit V5 UTA Isolated Margin formula (USDT-specific):
      // available = walletBalance - totalPositionIM - totalOrderIM - locked - bonus
      const totalIm = (coinPosIm ?? 0) + (coinOrdIm ?? 0);
      availableBalanceUsd = Math.max(
        0,
        Number((walletBalanceUsd - totalIm - locked - bonus).toFixed(6))
      );
    } else if (acctExplicitAvail !== null) {
      availableBalanceUsd = Math.max(0, acctExplicitAvail);
    } else if (acctIm !== null) {
      availableBalanceUsd = Math.max(
        0,
        Number((walletBalanceUsd - acctIm - locked - bonus).toFixed(6))
      );
    } else {
      availableBalanceUsd = Math.max(0, walletBalanceUsd);
    }

    return {
      totalEquityUsd: Number.isFinite(totalEquityUsd) ? totalEquityUsd : 0,
      availableBalanceUsd: Number.isFinite(availableBalanceUsd) ? availableBalanceUsd : 0,
      walletBalanceUsd: Number.isFinite(walletBalanceUsd) ? walletBalanceUsd : 0,
      marginSchemaVerified:
        coinExplicitAvail !== null || acctExplicitAvail !== null || hasMarginDeductionFields,
      equitySource,
    };
  }

  public clearOneWayModeCache(symbol?: string): void {
    if (symbol) {
      this.oneWayModeCache.delete(symbol.trim().toUpperCase());
    } else {
      this.oneWayModeCache.clear();
    }
  }

  public async checkOneWayPositionMode(
    symbol = 'BTCUSDT',
    options?: { force?: boolean }
  ): Promise<{
    oneWayMode: boolean;
    detectedPositionIdx: number[];
  }> {
    const symKey = symbol.trim().toUpperCase();
    const nowMs = this.nowFn();
    if (!options?.force) {
      const cached = this.oneWayModeCache.get(symKey);
      if (cached && nowMs - cached.verifiedAtMs <= this.oneWayModeCacheTtlMs) {
        return cached.result;
      }
    }

    const res = await this.rawRequest<{
      list?: Array<Record<string, unknown>>;
    }>('GET', '/v5/position/list', { category: 'linear', symbol: symKey, limit: 20 }, true);

    const idxSet = new Set<number>();
    for (const p of res.result?.list ?? []) {
      const idx = parseBybitNumber(p.positionIdx);
      if (idx !== null) idxSet.add(idx);
    }
    const detected = Array.from(idxSet).sort((a, b) => a - b);
    const hedgeDetected = detected.some((idx) => idx === 1 || idx === 2);
    const result = {
      oneWayMode: !hedgeDetected,
      detectedPositionIdx: detected,
    };
    if (result.oneWayMode) {
      this.oneWayModeCache.set(symKey, { verifiedAtMs: nowMs, result });
    } else {
      this.oneWayModeCache.delete(symKey);
    }
    return result;
  }

  public async getPositions(symbol?: string): Promise<BybitPositionItem[]> {
    const items: BybitPositionItem[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();

    for (let page = 0; page < 10; page++) {
      const params: Record<string, string | number | undefined> = {
        category: 'linear',
        limit: 200,
        cursor,
      };
      if (symbol) params.symbol = symbol;
      else params.settleCoin = 'USDT';

      const res = await this.rawRequest<{
        list?: Array<Record<string, unknown>>;
        nextPageCursor?: string;
      }>('GET', '/v5/position/list', params, true);

      for (const p of res.result?.list ?? []) {
        const rawSide = String(p.side ?? '');
        const side: BybitPositionItem['side'] =
          rawSide === 'Buy' || rawSide === 'Sell' || rawSide === 'None' ? rawSide : '';
        const size = parseBybitNumber(p.size) ?? 0;
        if (size <= 0) continue;
        items.push({
          symbol: String(p.symbol ?? ''),
          side,
          size,
          avgPrice: parseBybitNumber(p.avgPrice) ?? 0,
          markPrice: parseBybitNumber(p.markPrice) ?? 0,
          leverage: parseBybitPositiveNumber(p.leverage) ?? 1,
          tradeMode: parseBybitNumber(p.tradeMode) ?? 0,
          stopLoss: parseBybitNumber(p.stopLoss) ?? 0,
          trailingStop: parseBybitNumber(p.trailingStop) ?? 0,
          activePrice: parseBybitPositiveNumber(p.activePrice) ?? undefined,
          unrealisedPnl: parseBybitNumber(p.unrealisedPnl) ?? 0,
          cumRealisedPnl: parseBybitNumber(p.cumRealisedPnl) ?? 0,
          positionIdx: parseBybitNumber(p.positionIdx) ?? 0,
        });
      }

      const next = typeof res.result?.nextPageCursor === 'string' ? res.result.nextPageCursor.trim() : '';
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }

    return items;
  }

  public async getOpenOrders(
    symbol?: string,
    options?: {
      openOnly?: 0 | 1;
      orderLinkId?: string;
      orderId?: string;
      orderFilter?: 'Order' | 'StopOrder' | 'tpslOrder' | 'ALL';
    }
  ): Promise<BybitOpenOrderItem[]> {
    const items: BybitOpenOrderItem[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();

    for (let page = 0; page < 10; page++) {
      const params: Record<string, string | number | undefined> = {
        category: 'linear',
        limit: 50,
        cursor,
      };
      if (symbol) params.symbol = symbol;
      else if (!options?.orderLinkId && !options?.orderId) params.settleCoin = 'USDT';
      if (options?.openOnly !== undefined) params.openOnly = options.openOnly;
      if (options?.orderLinkId) params.orderLinkId = options.orderLinkId;
      if (options?.orderId) params.orderId = options.orderId;
      // Default to orderFilter='Order' so Bybit's internal conditional TP/SL StopOrders (orderLinkId: "")
      // are not conflated with active entry/manual orders unless explicitly requested.
      if (!options?.orderLinkId && !options?.orderId && options?.orderFilter !== 'ALL') {
        params.orderFilter = options?.orderFilter ?? 'Order';
      }

      const res = await this.rawRequest<{
        list?: Array<Record<string, unknown>>;
        nextPageCursor?: string;
      }>('GET', '/v5/order/realtime', params, true);

      for (const o of res.result?.list ?? []) {
        items.push({
          orderId: String(o.orderId ?? ''),
          orderLinkId: String(o.orderLinkId ?? ''),
          symbol: String(o.symbol ?? ''),
          side: String(o.side ?? 'Buy') as 'Buy' | 'Sell',
          orderType: String(o.orderType ?? 'Limit'),
          stopOrderType:
            typeof o.stopOrderType === 'string' && o.stopOrderType ? o.stopOrderType : undefined,
          price: parseBybitNumber(o.price) ?? 0,
          qty: parseBybitNumber(o.qty) ?? 0,
          leavesQty: parseBybitNumber(o.leavesQty) ?? 0,
          cumExecQty: parseBybitNumber(o.cumExecQty) ?? 0,
          avgPrice: parseBybitNumber(o.avgPrice) ?? 0,
          orderStatus: String(o.orderStatus ?? ''),
          triggerPrice: parseBybitPositiveNumber(o.triggerPrice) ?? undefined,
          rejectReason: typeof o.rejectReason === 'string' && o.rejectReason ? o.rejectReason : undefined,
          timeInForce: String(o.timeInForce ?? ''),
          reduceOnly: typeof o.reduceOnly === 'boolean' ? o.reduceOnly : undefined,
          closeOnTrigger: typeof o.closeOnTrigger === 'boolean' ? o.closeOnTrigger : undefined,
          createdTime: parseBybitNumber(o.createdTime) ?? 0,
          updatedTime: parseBybitNumber(o.updatedTime) ?? 0,
        });
      }

      const next = typeof res.result?.nextPageCursor === 'string' ? res.result.nextPageCursor.trim() : '';
      if (!next || seenCursors.has(next) || options?.orderLinkId || options?.orderId) break;
      seenCursors.add(next);
      cursor = next;
    }

    return items;
  }

  public async getTickerBbo(symbol: string): Promise<BybitTickerBbo | null> {
    const res = await this.rawRequest<{ list?: Array<Record<string, unknown>> }>(
      'GET',
      '/v5/market/tickers',
      { category: 'linear', symbol },
      false
    );
    const item = res.result?.list?.[0];
    if (!item) return null;
    const bid1Price = parseBybitPositiveNumber(item.bid1Price) ?? 0;
    const ask1Price = parseBybitPositiveNumber(item.ask1Price) ?? 0;
    const lastPrice = parseBybitPositiveNumber(item.lastPrice) ?? 0;
    const markPrice = parseBybitPositiveNumber(item.markPrice) ?? 0;
    const fundingRate = parseBybitNumber(item.fundingRate);
    const fundingIntervalHour = parseBybitPositiveNumber(item.fundingIntervalHour);
    const turnover24h = parseBybitPositiveNumber(item.turnover24h);
    if (bid1Price <= 0 || ask1Price <= 0) return null;
    return {
      symbol: String(item.symbol ?? symbol),
      bid1Price,
      ask1Price,
      lastPrice,
      markPrice,
      ...(fundingRate !== null ? { fundingRate } : {}),
      ...(fundingIntervalHour !== null ? { fundingIntervalHour } : {}),
      ...(turnover24h !== null ? { turnover24h } : {}),
    };
  }

  public async getAllTickersBbo(): Promise<Map<string, BybitTickerBbo>> {
    const res = await this.rawRequest<{
      list?: Array<{
        symbol?: string;
        bid1Price?: string;
        ask1Price?: string;
        lastPrice?: string;
        markPrice?: string;
        fundingRate?: string;
        fundingIntervalHour?: string | number;
        turnover24h?: string | number;
      }>;
    }>('GET', '/v5/market/tickers', { category: 'linear' }, false);

    const out = new Map<string, BybitTickerBbo>();
    for (const item of res.result?.list ?? []) {
      const sym = String(item.symbol ?? '').trim().toUpperCase();
      if (!sym) continue;
      const bid1Price = parseBybitPositiveNumber(item.bid1Price) ?? 0;
      const ask1Price = parseBybitPositiveNumber(item.ask1Price) ?? 0;
      const lastPrice = parseBybitPositiveNumber(item.lastPrice) ?? 0;
      const markPrice = parseBybitPositiveNumber(item.markPrice) ?? 0;
      const fundingRate = parseBybitNumber(item.fundingRate);
      const fundingIntervalHour = parseBybitPositiveNumber(item.fundingIntervalHour);
      const turnover24h = parseBybitPositiveNumber(item.turnover24h);
      // Fail-closed: NEVER spoof missing bid1/ask1 with lastPrice/markPrice (OPT-02 empty-book guard)
      if (bid1Price <= 0 || ask1Price <= 0) continue;
      out.set(sym, {
        symbol: sym,
        bid1Price,
        ask1Price,
        lastPrice: lastPrice > 0 ? lastPrice : markPrice || bid1Price,
        markPrice: markPrice > 0 ? markPrice : lastPrice || bid1Price,
        ...(fundingRate !== null ? { fundingRate } : {}),
        ...(fundingIntervalHour !== null ? { fundingIntervalHour } : {}),
        ...(turnover24h !== null ? { turnover24h } : {}),
      });
    }
    return out;
  }

  private async fetchClosedPnlWindow(
    symbol: string | undefined,
    startTimeMs: number | undefined,
    endTimeMs: number | undefined,
    limit: number
  ): Promise<BybitClosedPnlItem[]> {
    const items: BybitClosedPnlItem[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();

    for (let page = 0; page < 5; page++) {
      const params: Record<string, string | number | undefined> = {
        category: 'linear',
        symbol,
        startTime: startTimeMs,
        endTime: endTimeMs,
        limit: Math.max(1, Math.min(100, Math.floor(limit))),
        cursor,
      };
      const res = await this.rawRequest<{
        list?: Array<Record<string, unknown>>;
        nextPageCursor?: string;
      }>('GET', '/v5/position/closed-pnl', params, true);

      for (const c of res.result?.list ?? []) {
        const rawSide = String(c.side ?? '');
        const side: BybitClosedPnlItem['side'] =
          rawSide === 'Buy' || rawSide === 'Sell' ? rawSide : '';
        items.push({
          symbol: String(c.symbol ?? ''),
          orderId: String(c.orderId ?? ''),
          side,
          qty: parseBybitNumber(c.qty) ?? 0,
          orderPrice: parseBybitNumber(c.orderPrice) ?? 0,
          orderType: String(c.orderType ?? ''),
          execType: String(c.execType ?? ''),
          closedSize: parseBybitNumber(c.closedSize) ?? 0,
          cumEntryValue: parseBybitNumber(c.cumEntryValue) ?? 0,
          avgEntryPrice: parseBybitNumber(c.avgEntryPrice) ?? 0,
          cumExitValue: parseBybitNumber(c.cumExitValue) ?? 0,
          avgExitPrice: parseBybitNumber(c.avgExitPrice) ?? 0,
          closedPnl: parseBybitNumber(c.closedPnl) ?? 0,
          openFee: parseBybitNumber(c.openFee),
          closeFee: parseBybitNumber(c.closeFee),
          fillCount: parseBybitNumber(c.fillCount) ?? 0,
          leverage: parseBybitPositiveNumber(c.leverage) ?? 1,
          createdTime: parseBybitNumber(c.createdTime) ?? 0,
          updatedTime: parseBybitNumber(c.updatedTime) ?? 0,
        });
      }

      const next = typeof res.result?.nextPageCursor === 'string' ? res.result.nextPageCursor.trim() : '';
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }

    return items;
  }

  public async getClosedPnl(
    symbol?: string,
    startTimeMs?: number,
    endTimeMs?: number,
    limit = 50
  ): Promise<BybitClosedPnlItem[]> {
    const maxChunkMs = 7 * 24 * 3600_000 - 1;
    if (
      startTimeMs !== undefined &&
      endTimeMs !== undefined &&
      endTimeMs - startTimeMs > maxChunkMs
    ) {
      const merged = new Map<string, BybitClosedPnlItem>();
      let windowStart = startTimeMs;
      while (windowStart <= endTimeMs) {
        const windowEnd = Math.min(endTimeMs, windowStart + maxChunkMs);
        const batch = await this.fetchClosedPnlWindow(symbol, windowStart, windowEnd, limit);
        for (const item of batch) {
          merged.set(`${item.orderId}_${item.updatedTime}`, item);
        }
        windowStart = windowEnd + 1;
      }
      return Array.from(merged.values()).sort(
        (a, b) => (b.updatedTime || b.createdTime) - (a.updatedTime || a.createdTime)
      );
    }

    return this.fetchClosedPnlWindow(symbol, startTimeMs, endTimeMs, limit);
  }

  public async getFundingSettlements(
    symbol: string,
    startTimeMs: number,
    endTimeMs: number
  ): Promise<BybitFundingSettlementItem[]> {
    const MAX_PAGES = 50;
    const deduped = new Map<string, BybitFundingSettlementItem>();
    const anonymousItems: BybitFundingSettlementItem[] = [];
    const maxChunkMs = 7 * 24 * 3600_000 - 1;
    let windowStart = startTimeMs;

    while (windowStart <= endTimeMs) {
      const windowEnd = Math.min(endTimeMs, windowStart + maxChunkMs);
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      let truncatedCursor = '';

      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await this.rawRequest<{
          list?: Array<Record<string, unknown>>;
          nextPageCursor?: string;
        }>(
          'GET',
          '/v5/account/transaction-log',
          {
            accountType: 'UNIFIED',
            category: 'linear',
            currency: 'USDT',
            type: 'SETTLEMENT',
            startTime: windowStart,
            endTime: windowEnd,
            limit: 50,
            cursor,
          },
          true
        );

        for (const row of res.result?.list ?? []) {
          if (String(row.symbol ?? '') !== symbol) continue;
          const funding = parseBybitNumber(row.funding);
          if (funding === null) continue;
          const id = String(row.id ?? '').trim();
          const item: BybitFundingSettlementItem = {
            id,
            symbol,
            funding,
            transactionTime: parseBybitNumber(row.transactionTime) ?? 0,
          };
          if (id) {
            if (!deduped.has(id)) {
              deduped.set(id, item);
            }
          } else {
            anonymousItems.push(item);
          }
        }

        const next =
          typeof res.result?.nextPageCursor === 'string' ? res.result.nextPageCursor.trim() : '';
        if (!next || seenCursors.has(next)) {
          truncatedCursor = '';
          break;
        }
        seenCursors.add(next);
        cursor = next;
        truncatedCursor = page === MAX_PAGES - 1 ? next : '';
      }

      if (truncatedCursor) {
        console.warn(
          `[BybitV5Client] getFundingSettlements truncated for ${symbol} window [${windowStart}..${windowEnd}] after ${MAX_PAGES} pages; nextPageCursor still non-empty.`
        );
      }

      windowStart = windowEnd + 1;
    }

    return [...deduped.values(), ...anonymousItems];
  }

  public async placeEntryOrder(
    params: PlaceEntryOrderParams
  ): Promise<{ orderId: string; orderLinkId: string }> {
    const payload: Record<string, unknown> = {
      category: 'linear',
      symbol: params.symbol,
      side: params.side,
      orderType: 'Limit',
      qty: params.qty,
      price: params.price,
      timeInForce: params.timeInForce ?? 'PostOnly',
      orderLinkId: params.orderLinkId,
      positionIdx: params.positionIdx ?? 0,
    };
    if (params.stopLoss) {
      payload.stopLoss = params.stopLoss;
      payload.slTriggerBy = 'MarkPrice';
      payload.tpslMode = 'Full';
    }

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
  }

  public async placePostOnlyLimitOrder(
    params: PlacePostOnlyOrderParams
  ): Promise<{ orderId: string; orderLinkId: string }> {
    return this.placeEntryOrder({ ...params, timeInForce: 'PostOnly' });
  }

  public async placeMarketReduceOnlyOrder(params: {
    symbol: string;
    side: 'Buy' | 'Sell';
    qty: string;
    orderLinkId: string;
    positionIdx?: number;
  }): Promise<{ orderId: string; orderLinkId: string }> {
    try {
      const res = await this.rawRequest<{ orderId?: string; orderLinkId?: string }>(
        'POST',
        '/v5/order/create',
        {
          category: 'linear',
          symbol: params.symbol,
          side: params.side,
          orderType: 'Market',
          qty: params.qty,
          timeInForce: 'IOC',
          reduceOnly: true,
          closeOnTrigger: true,
          orderLinkId: params.orderLinkId,
          positionIdx: params.positionIdx ?? 0,
        },
        true
      );
      return {
        orderId: String(res.result?.orderId ?? ''),
        orderLinkId: String(res.result?.orderLinkId ?? params.orderLinkId),
      };
    } catch (err) {
      // Socket drop after Bybit executed Market reduceOnly + internal client retry -> 110072 duplicate orderLinkId!
      if (err instanceof BybitApiError && err.retCode === 110072) {
        const hist = await this.getOpenOrders(params.symbol, {
          openOnly: 1,
          orderLinkId: params.orderLinkId,
        }).catch(() => []);
        const found = hist.find((o) => o.orderLinkId === params.orderLinkId);
        return {
          orderId: found?.orderId ?? '',
          orderLinkId: params.orderLinkId,
        };
      }
      throw err;
    }
  }

  public async cancelOrder(params: {
    symbol: string;
    orderId?: string;
    orderLinkId?: string;
  }): Promise<{ orderId: string; orderLinkId: string }> {
    try {
      const res = await this.rawRequest<{ orderId?: string; orderLinkId?: string }>(
        'POST',
        '/v5/order/cancel',
        {
          category: 'linear',
          symbol: params.symbol,
          orderId: params.orderId,
          orderLinkId: params.orderLinkId,
        },
        true
      );
      return {
        orderId: String(res.result?.orderId ?? params.orderId ?? ''),
        orderLinkId: String(res.result?.orderLinkId ?? params.orderLinkId ?? ''),
      };
    } catch (err) {
      // [P1-CE-03] Socket drop after Bybit already cancelled/filled the order + transport retry -> 110001!
      // Verify via openOnly=0 that the order is genuinely no longer resting before treating as idempotent success.
      if (err instanceof BybitApiError && err.retCode === 110001) {
        const active = await this.getOpenOrders(params.symbol, {
          openOnly: 0,
          orderId: params.orderId,
          orderLinkId: params.orderLinkId,
        });
        const stillOpen = active.some(
          (o) =>
            (o.orderStatus === 'New' || o.orderStatus === 'PartiallyFilled') &&
            ((params.orderId && o.orderId === params.orderId) ||
              (params.orderLinkId && o.orderLinkId === params.orderLinkId))
        );
        if (!stillOpen) {
          return {
            orderId: String(params.orderId ?? ''),
            orderLinkId: String(params.orderLinkId ?? ''),
          };
        }
      }
      throw err;
    }
  }

  public async setLeverage(symbol: string, leverage: number): Promise<void> {
    const levStr = String(Math.max(1, Math.floor(leverage)));
    await this.rawRequest(
      'POST',
      '/v5/position/set-leverage',
      {
        category: 'linear',
        symbol,
        buyLeverage: levStr,
        sellLeverage: levStr,
      },
      true,
      [0, 110043]
    );
  }

  public async getAccountInfo(
    options?: { force?: boolean }
  ): Promise<{ marginMode: string; unifiedMarginStatus?: number }> {
    const nowMs = this.nowFn();
    if (
      !options?.force &&
      this.accountInfoCache &&
      this.accountInfoCache.result.marginMode === 'ISOLATED_MARGIN' &&
      nowMs - this.accountInfoCache.verifiedAtMs < this.accountInfoCacheTtlMs
    ) {
      return this.accountInfoCache.result;
    }
    const res = await this.rawRequest<{ marginMode?: string; unifiedMarginStatus?: number }>(
      'GET',
      '/v5/account/info',
      {},
      true
    );
    const result = {
      marginMode: String(res.result?.marginMode ?? ''),
      unifiedMarginStatus: res.result?.unifiedMarginStatus,
    };
    if (result.marginMode === 'ISOLATED_MARGIN') {
      this.accountInfoCache = { verifiedAtMs: nowMs, result };
    } else {
      this.accountInfoCache = null;
    }
    return result;
  }

  public async setMarginMode(
    marginMode: 'ISOLATED_MARGIN' | 'REGULAR_MARGIN' | 'PORTFOLIO_MARGIN'
  ): Promise<{ reasons: Array<{ reasonCode: string; reasonMsg: string }> }> {
    this.invalidateAccountInfoCache();
    const res = await this.rawRequest<{
      reasons?: Array<{ reasonCode: string; reasonMsg: string }>;
    }>('POST', '/v5/account/set-margin-mode', { setMarginMode: marginMode }, true);
    this.invalidateAccountInfoCache();
    return {
      reasons: res.result?.reasons ?? [],
    };
  }

  public async switchIsolated(
    symbol: string,
    tradeMode: 0 | 1,
    buyLeverage: number,
    sellLeverage: number
  ): Promise<{ retCode: number; retMsg: string }> {
    const res = await this.rawRequest(
      'POST',
      '/v5/position/switch-isolated',
      {
        category: 'linear',
        symbol,
        tradeMode,
        buyLeverage: String(buyLeverage),
        sellLeverage: String(sellLeverage),
      },
      true,
      [0, 110026]
    );
    return { retCode: res.retCode, retMsg: res.retMsg };
  }

  public async setTradingStop(params: SetTradingStopParams): Promise<{ retCode: number; retMsg: string }> {
    const payload: Record<string, unknown> = {
      category: 'linear',
      symbol: params.symbol,
      tpslMode: params.tpslMode ?? 'Full',
      stopLoss: params.stopLoss,
      slTriggerBy: params.slTriggerBy ?? 'MarkPrice',
      positionIdx: params.positionIdx ?? 0,
    };
    if (params.activePrice !== undefined) payload.activePrice = params.activePrice;
    if (params.trailingStop !== undefined) payload.trailingStop = params.trailingStop;

    const res = await this.rawRequest('POST', '/v5/position/trading-stop', payload, true, [0, 34040]);
    return { retCode: res.retCode, retMsg: res.retMsg };
  }
}
