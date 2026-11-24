import crypto from 'node:crypto';
import https from 'node:https';
import type { BybitInstrumentSpec, OhlcvBar } from '../../shared/types.ts';

export type BybitEnvironment = 'MAINNET' | 'TESTNET' | 'DEMO';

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
  price: number;
  qty: number;
  leavesQty: number;
  cumExecQty: number;
  avgPrice: number;
  orderStatus: string;
  timeInForce: string;
  createdTime: number;
  updatedTime: number;
}

export interface PlacePostOnlyOrderParams {
  symbol: string;
  side: 'Buy' | 'Sell';
  qty: string;
  price: string;
  orderLinkId: string;
  stopLoss?: string;
}

export interface SetTradingStopParams {
  symbol: string;
  stopLoss: string;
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
            });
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
  private serverTimeOffsetMs = 0;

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

  private isRetryableTransportError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    const msg = err.message.toLowerCase();
    return (
      msg.includes('timeout') ||
      msg.includes('deadline') ||
      msg.includes('econnreset') ||
      msg.includes('etimedout') ||
      msg.includes('eai_again') ||
      msg.includes('socket hang up')
    );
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

      try {
        const resp = await this.transport({
          method,
          url,
          headers,
          body,
          timeoutMs: this.timeoutMs,
          freshSocket: attempt > 0,
        });

        let parsed: BybitV5RawEnvelope<T>;
        try {
          parsed = JSON.parse(resp.body) as BybitV5RawEnvelope<T>;
        } catch {
          throw new Error(`Bybit V5 invalid JSON response on ${endpoint} (HTTP ${resp.statusCode})`);
        }

        if (acceptedRetCodes.includes(parsed.retCode)) {
          return parsed;
        }

        // 10002: invalid timestamp / clock skew -> resync once and retry
        if (parsed.retCode === 10002 && !clockSynced && endpoint !== '/v5/market/time') {
          clockSynced = true;
          await this.syncServerTime();
          continue;
        }

        // 10006: too many visits / rate limit -> backoff and retry
        if (parsed.retCode === 10006 && attempt < this.maxRetries) {
          await sleep(this.retryDelayMs * (attempt + 1));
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
          await sleep(this.retryDelayMs * (attempt + 1));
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
    interval: '60' | '240',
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
    }));
    bars.sort((a, b) => a.open_time - b.open_time);
    return bars;
  }

  public async getInstrumentsInfo(symbol?: string): Promise<BybitInstrumentSpec[]> {
    const res = await this.rawRequest<{
      list?: Array<{
        symbol: string;
        lotSizeFilter?: { minOrderQty?: string; qtyStep?: string; minNotionalValue?: string };
        priceFilter?: { tickSize?: string };
        leverageFilter?: { maxLeverage?: string };
      }>;
    }>(
      'GET',
      '/v5/market/instruments-info',
      { category: 'linear', symbol, limit: symbol ? undefined : 1000 },
      false
    );

    return (res.result?.list ?? []).map((item) => ({
      symbol: item.symbol,
      minQty: Number(item.lotSizeFilter?.minOrderQty ?? 0),
      qtyStep: Number(item.lotSizeFilter?.qtyStep ?? 0),
      tickSize: Number(item.priceFilter?.tickSize ?? 0),
      minNotionalUsd: Number(item.lotSizeFilter?.minNotionalValue ?? 5),
      maxLeverage: Number(item.leverageFilter?.maxLeverage ?? 10),
    }));
  }

  public async getWalletBalance(coin = 'USDT'): Promise<{
    totalEquityUsd: number;
    availableBalanceUsd: number;
    walletBalanceUsd: number;
  }> {
    const res = await this.rawRequest<{
      list?: Array<{
        totalEquity?: string;
        totalAvailableBalance?: string;
        totalWalletBalance?: string;
        coin?: Array<{
          coin: string;
          equity?: string;
          availableToWithdraw?: string;
          walletBalance?: string;
        }>;
      }>;
    }>('GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED', coin }, true);

    const account = res.result?.list?.[0];
    const coinEntry = account?.coin?.find((c) => c.coin === coin);
    const totalEquityUsd = Number(account?.totalEquity ?? coinEntry?.equity ?? 0);
    const availableBalanceUsd = Number(
      account?.totalAvailableBalance ?? coinEntry?.availableToWithdraw ?? totalEquityUsd
    );
    const walletBalanceUsd = Number(account?.totalWalletBalance ?? coinEntry?.walletBalance ?? totalEquityUsd);
    return {
      totalEquityUsd: Number.isFinite(totalEquityUsd) ? totalEquityUsd : 0,
      availableBalanceUsd: Number.isFinite(availableBalanceUsd) ? availableBalanceUsd : 0,
      walletBalanceUsd: Number.isFinite(walletBalanceUsd) ? walletBalanceUsd : 0,
    };
  }

  public async getPositions(symbol?: string): Promise<BybitPositionItem[]> {
    const params: Record<string, string> = { category: 'linear' };
    if (symbol) params.symbol = symbol;
    else params.settleCoin = 'USDT';

    const res = await this.rawRequest<{ list?: Array<Record<string, unknown>> }>(
      'GET',
      '/v5/position/list',
      params,
      true
    );

    return (res.result?.list ?? [])
      .map((p) => {
        const rawSide = String(p.side ?? '');
        const side: BybitPositionItem['side'] =
          rawSide === 'Buy' || rawSide === 'Sell' || rawSide === 'None' ? rawSide : '';
        return {
          symbol: String(p.symbol ?? ''),
          side,
        size: Number(p.size ?? 0),
        avgPrice: Number(p.avgPrice ?? 0),
        markPrice: Number(p.markPrice ?? 0),
        leverage: Number(p.leverage ?? 1),
        tradeMode: Number(p.tradeMode ?? 0),
        stopLoss: Number(p.stopLoss ?? 0),
        trailingStop: Number(p.trailingStop ?? 0),
        unrealisedPnl: Number(p.unrealisedPnl ?? 0),
        cumRealisedPnl: Number(p.cumRealisedPnl ?? 0),
        positionIdx: Number(p.positionIdx ?? 0),
        };
      })
      .filter((p) => p.size > 0);
  }

  public async getOpenOrders(symbol?: string): Promise<BybitOpenOrderItem[]> {
    const params: Record<string, string> = { category: 'linear' };
    if (symbol) params.symbol = symbol;
    else params.settleCoin = 'USDT';

    const res = await this.rawRequest<{ list?: Array<Record<string, unknown>> }>(
      'GET',
      '/v5/order/realtime',
      params,
      true
    );

    return (res.result?.list ?? []).map((o) => ({
      orderId: String(o.orderId ?? ''),
      orderLinkId: String(o.orderLinkId ?? ''),
      symbol: String(o.symbol ?? ''),
      side: String(o.side ?? 'Buy') as 'Buy' | 'Sell',
      orderType: String(o.orderType ?? 'Limit'),
      price: Number(o.price ?? 0),
      qty: Number(o.qty ?? 0),
      leavesQty: Number(o.leavesQty ?? 0),
      cumExecQty: Number(o.cumExecQty ?? 0),
      avgPrice: Number(o.avgPrice ?? 0),
      orderStatus: String(o.orderStatus ?? ''),
      timeInForce: String(o.timeInForce ?? ''),
      createdTime: Number(o.createdTime ?? 0),
      updatedTime: Number(o.updatedTime ?? 0),
    }));
  }

  public async placePostOnlyLimitOrder(
    params: PlacePostOnlyOrderParams
  ): Promise<{ orderId: string; orderLinkId: string }> {
    const payload: Record<string, unknown> = {
      category: 'linear',
      symbol: params.symbol,
      side: params.side,
      orderType: 'Limit',
      qty: params.qty,
      price: params.price,
      timeInForce: 'PostOnly',
      orderLinkId: params.orderLinkId,
      positionIdx: 0,
    };
    if (params.stopLoss) {
      payload.stopLoss = params.stopLoss;
      payload.slTriggerBy = 'MarkPrice';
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

  public async placeMarketReduceOnlyOrder(params: {
    symbol: string;
    side: 'Buy' | 'Sell';
    qty: string;
    orderLinkId: string;
  }): Promise<{ orderId: string; orderLinkId: string }> {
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
        orderLinkId: params.orderLinkId,
        positionIdx: 0,
      },
      true
    );
    return {
      orderId: String(res.result?.orderId ?? ''),
      orderLinkId: String(res.result?.orderLinkId ?? params.orderLinkId),
    };
  }

  public async cancelOrder(params: {
    symbol: string;
    orderId?: string;
    orderLinkId?: string;
  }): Promise<{ orderId: string; orderLinkId: string }> {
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

  public async getAccountInfo(): Promise<{ marginMode: string; unifiedMarginStatus?: number }> {
    const res = await this.rawRequest<{ marginMode?: string; unifiedMarginStatus?: number }>(
      'GET',
      '/v5/account/info',
      {},
      true
    );
    return {
      marginMode: String(res.result?.marginMode ?? ''),
      unifiedMarginStatus: res.result?.unifiedMarginStatus,
    };
  }

  public async setMarginMode(
    marginMode: 'ISOLATED_MARGIN' | 'REGULAR_MARGIN' | 'PORTFOLIO_MARGIN'
  ): Promise<{ reasons: Array<{ reasonCode: string; reasonMsg: string }> }> {
    const res = await this.rawRequest<{
      reasons?: Array<{ reasonCode: string; reasonMsg: string }>;
    }>('POST', '/v5/account/set-margin-mode', { setMarginMode: marginMode }, true);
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
