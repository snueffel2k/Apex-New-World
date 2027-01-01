import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BybitSpotClient,
  computeTaxLedgerSummary,
  DAY_MS,
  exportTaxLedgerToCsv,
  K13fNotifier,
  K13fSidecarRunner,
  K13fSqliteStore,
  loadK13fConfig,
  type NotifierHttpRequest,
  type SpotHttpRequest,
  type SpotHttpTransport,
} from '../../src/sidecars/k13f/index.ts';

interface MockExchangeState {
  btcPrice: number;
  goldPrice: number;
  btcTrendDaily: number;
  goldTrendDaily: number;
  endDateMs: number;
  usdtWallet: number;
  usdtLockedPerpIm: number;
  btcWallet: number;
  goldWallet: number;
  openPerpCount: number;
  buyFeeInBaseCoin: boolean;
  failNextSellOrder: boolean;
  injectReconcileGoldDriftQty: number;
  requestLog: Array<{ method: string; path: string; body?: Record<string, unknown> }>;
  orderCalls: Array<Record<string, unknown>>;
  ordersById: Map<string, Record<string, unknown>>;
  nextOrderSeq: number;
}

function createMockSpotExchange(overrides: Partial<MockExchangeState> = {}): {
  state: MockExchangeState;
  transport: SpotHttpTransport;
} {
  const state: MockExchangeState = {
    btcPrice: 90_000,
    goldPrice: 3_500,
    btcTrendDaily: 0.004,
    goldTrendDaily: 0.001,
    endDateMs: Date.parse('2027-01-06T00:00:00.000Z'),
    usdtWallet: 700,
    usdtLockedPerpIm: 0,
    btcWallet: 0,
    goldWallet: 0,
    openPerpCount: 0,
    buyFeeInBaseCoin: false,
    failNextSellOrder: false,
    injectReconcileGoldDriftQty: 0,
    requestLog: [],
    orderCalls: [],
    ordersById: new Map(),
    nextOrderSeq: 1,
    ...overrides,
  };

  function makeKlines(endPrice: number, dailyDrift: number, volAmp: number): string[][] {
    const count = 115;
    const closes: number[] = new Array(count);
    closes[count - 1] = endPrice;
    for (let i = count - 2; i >= 0; i--) {
      const r = dailyDrift + volAmp * Math.sin(i * 0.7);
      closes[i] = closes[i + 1] / (1 + r);
    }
    // Bybit returns klines reverse-chronologically; include an open candle for today too!
    const rows: string[][] = [];
    rows.push([
      String(state.endDateMs),
      String(endPrice),
      String(endPrice * 1.01),
      String(endPrice * 0.99),
      String(endPrice * 0.5), // extreme fake open candle close that MUST be ignored!
      '10',
      '10000',
    ]);
    for (let i = count - 1; i >= 0; i--) {
      const openTimeMs = state.endDateMs - (count - i) * DAY_MS;
      const c = closes[i];
      const o = i > 0 ? closes[i - 1] : c;
      rows.push([
        String(openTimeMs),
        o.toFixed(6),
        (Math.max(o, c) * 1.005).toFixed(6),
        (Math.min(o, c) * 0.995).toFixed(6),
        c.toFixed(6),
        '100',
        String(c * 100),
      ]);
    }
    return rows;
  }

  const transport: SpotHttpTransport = async (req: SpotHttpRequest) => {
    const url = new URL(req.url);
    const parsedBody = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : undefined;
    state.requestLog.push({ method: req.method, path: url.pathname, body: parsedBody });

    if (url.pathname === '/v5/market/kline') {
      const sym = url.searchParams.get('symbol') ?? '';
      const isBtc = sym === 'BTCUSDT';
      const list = isBtc
        ? makeKlines(state.btcPrice, state.btcTrendDaily, 0.012)
        : makeKlines(state.goldPrice, state.goldTrendDaily, 0.004);
      return {
        statusCode: 200,
        body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { category: 'spot', symbol: sym, list } }),
      };
    }

    if (url.pathname === '/v5/market/instruments-info') {
      const sym = url.searchParams.get('symbol') ?? '';
      const isBtc = sym === 'BTCUSDT';
      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: {
            category: 'spot',
            list: [
              {
                symbol: sym,
                baseCoin: isBtc ? 'BTC' : 'XAUT',
                quoteCoin: 'USDT',
                status: 'Trading',
                lotSizeFilter: {
                  basePrecision: isBtc ? '0.000001' : '0.00001',
                  quotePrecision: '0.0000001',
                  minOrderQty: isBtc ? '0.000001' : '0.00001',
                  maxOrderQty: '200',
                  minOrderAmt: '5',
                  maxOrderAmt: '200000',
                },
                priceFilter: { tickSize: isBtc ? '0.1' : '0.01' },
              },
            ],
          },
        }),
      };
    }

    if (url.pathname === '/v5/market/tickers') {
      const sym = url.searchParams.get('symbol') ?? '';
      const px = sym === 'BTCUSDT' ? state.btcPrice : state.goldPrice;
      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: {
            category: 'spot',
            list: [
              {
                symbol: sym,
                bid1Price: String(px - 0.01),
                ask1Price: String(px + 0.01),
                lastPrice: String(px),
              },
            ],
          },
        }),
      };
    }

    if (url.pathname === '/v5/account/wallet-balance') {
      const btcUsd = state.btcWallet * state.btcPrice;
      const goldUsd = (state.goldWallet + state.injectReconcileGoldDriftQty) * state.goldPrice;
      const totalEquity = state.usdtWallet + btcUsd + goldUsd;
      const freeUsdt = Math.max(0, state.usdtWallet - state.usdtLockedPerpIm);
      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              {
                totalEquity: totalEquity.toFixed(6),
                coin: [
                  {
                    coin: 'USDT',
                    walletBalance: state.usdtWallet.toFixed(6),
                    equity: state.usdtWallet.toFixed(6),
                    usdValue: state.usdtWallet.toFixed(6),
                    availableToWithdraw: freeUsdt.toFixed(6),
                    locked: '0',
                    totalPositionIM: state.usdtLockedPerpIm.toFixed(6),
                    totalOrderIM: '0',
                    bonus: '0',
                  },
                  {
                    coin: 'BTC',
                    walletBalance: state.btcWallet.toFixed(8),
                    equity: state.btcWallet.toFixed(8),
                    usdValue: btcUsd.toFixed(6),
                    locked: '0',
                  },
                  {
                    coin: 'XAUT',
                    walletBalance: (state.goldWallet + state.injectReconcileGoldDriftQty).toFixed(8),
                    equity: (state.goldWallet + state.injectReconcileGoldDriftQty).toFixed(8),
                    usdValue: goldUsd.toFixed(6),
                    locked: '0',
                  },
                ],
              },
            ],
          },
        }),
      };
    }

    if (url.pathname === '/v5/position/list') {
      const list = Array.from({ length: state.openPerpCount }, (_, idx) => ({
        symbol: `ALT${idx}USDT`,
        side: 'Sell',
        size: '10',
        positionIM: String(state.usdtLockedPerpIm / Math.max(1, state.openPerpCount)),
        unrealisedPnl: '0',
      }));
      return {
        statusCode: 200,
        body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list } }),
      };
    }

    if (url.pathname === '/v5/order/create' && parsedBody) {
      state.orderCalls.push(parsedBody);
      assert.equal(parsedBody.category, 'spot');
      assert.equal(parsedBody.orderType, 'Market');
      assert.equal(parsedBody.isLeverage, 0);

      const sym = String(parsedBody.symbol);
      const side = String(parsedBody.side);
      const qtyNum = Number(parsedBody.qty);
      const px = sym === 'BTCUSDT' ? state.btcPrice : state.goldPrice;
      const orderId = `bybit-ord-${state.nextOrderSeq++}`;

      if (side === 'Sell' && state.failNextSellOrder) {
        state.failNextSellOrder = false;
        return {
          statusCode: 200,
          body: JSON.stringify({ retCode: 170131, retMsg: 'Simulated Sell Failure', result: {} }),
        };
      }

      if (side === 'Buy') {
        assert.equal(parsedBody.marketUnit, 'quoteCoin');
        const grossBase = qtyNum / px;
        const feeFrac = 0.001; // 10 bps VIP0 Spot taker fee
        const baseCoin = sym === 'BTCUSDT' ? 'BTC' : 'XAUT';
        const fee = state.buyFeeInBaseCoin ? grossBase * feeFrac : qtyNum * feeFrac;
        const feeCurrency = state.buyFeeInBaseCoin ? baseCoin : 'USDT';

        state.usdtWallet -= state.buyFeeInBaseCoin ? qtyNum : qtyNum + fee;
        const netAddedBase = state.buyFeeInBaseCoin ? grossBase - fee : grossBase;
        if (sym === 'BTCUSDT') state.btcWallet += netAddedBase;
        else state.goldWallet += netAddedBase;

        state.ordersById.set(orderId, {
          orderId,
          orderLinkId: parsedBody.orderLinkId,
          symbol: sym,
          side,
          orderStatus: 'Filled',
          cumExecQty: grossBase.toFixed(8),
          cumExecValue: qtyNum.toFixed(6),
          avgPrice: px.toFixed(4),
          cumExecFee: fee.toFixed(8),
          feeCurrency,
          updatedTime: String(state.endDateMs + 125_000),
        });
      } else {
        assert.equal(parsedBody.marketUnit, 'baseCoin');
        const grossUsdt = qtyNum * px;
        const feeUsdt = grossUsdt * 0.001;
        if (sym === 'BTCUSDT') state.btcWallet = Math.max(0, state.btcWallet - qtyNum);
        else state.goldWallet = Math.max(0, state.goldWallet - qtyNum);
        state.usdtWallet += grossUsdt - feeUsdt;

        state.ordersById.set(orderId, {
          orderId,
          orderLinkId: parsedBody.orderLinkId,
          symbol: sym,
          side,
          orderStatus: 'Filled',
          cumExecQty: qtyNum.toFixed(8),
          cumExecValue: grossUsdt.toFixed(6),
          avgPrice: px.toFixed(4),
          cumExecFee: feeUsdt.toFixed(6),
          feeCurrency: 'USDT',
          updatedTime: String(state.endDateMs + 122_000),
        });
      }

      return {
        statusCode: 200,
        body: JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: { orderId, orderLinkId: parsedBody.orderLinkId },
        }),
      };
    }

    if (url.pathname === '/v5/order/realtime' || url.pathname === '/v5/order/history') {
      const oid = url.searchParams.get('orderId') ?? '';
      const ord = state.ordersById.get(oid);
      return {
        statusCode: 200,
        body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: ord ? [ord] : [] } }),
      };
    }

    throw new Error(`Unexpected mock Bybit endpoint: ${req.method} ${url.pathname}`);
  };

  return { state, transport };
}

test('K13-F Integration: SHADOW sends 0 live orders, simulates C1 fills, enforces idempotency on restart', async () => {
  const { state, transport } = createMockSpotExchange({
    btcTrendDaily: 0.005,
    goldTrendDaily: 0.001,
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'k13f-shadow-'));
  const statusPath = path.join(tmpDir, 'k13f_status.json');
  const notifications: NotifierHttpRequest[] = [];

  const config = loadK13fConfig({
    K13F_MODE: 'SHADOW',
    K13F_SQLITE_DB_PATH: ':memory:',
    K13F_STATUS_JSON_PATH: statusPath,
    K13F_NTFY_TOPIC: 'PLACEHOLDER_TOPIC',
    K13F_SHADOW_EQUITY_USD: '700',
  });
  const store = new K13fSqliteStore(':memory:');
  const client = new BybitSpotClient({
    baseUrl: config.bybitBaseUrl,
    allowOrderSubmission: false,
    transport,
  });
  const notifier = new K13fNotifier({
    ntfyTopic: config.ntfyTopic,
    transport: async (r) => {
      notifications.push(r);
      return { statusCode: 200 };
    },
  });
  const runner = new K13fSidecarRunner({
    config,
    store,
    client,
    notifier,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });

  const wedMs = Date.parse('2027-01-06T00:02:00.000Z');
  const first = await runner.runOnce({ nowMs: wedMs });

  assert.equal(first.outcome, 'EXECUTED');
  assert.equal(state.orderCalls.length, 0, 'SHADOW must send strictly 0 live orders to Bybit');
  assert.equal(first.ordersExecuted.length, 1);
  assert.equal(first.ordersExecuted[0].simulated, true);
  assert.equal(first.ordersExecuted[0].symbol, 'BTCUSDT');
  assert.equal(first.ordersExecuted[0].side, 'Buy');
  assert.equal(first.ordersExecuted[0].marketUnit, 'quoteCoin');
  assert.equal(first.ordersExecuted[0].isLeverage, 0);
  assert.equal(first.reconcile?.status, 'OK_SHADOW');
  assert.ok(fs.existsSync(statusPath), 'Read-only status JSON must be written atomically');
  assert.equal(notifications.length, 1);

  // Double-call / Restart on the SAME Wednesday -> ALREADY_EXECUTED, 0 new orders!
  const second = await runner.runOnce({ nowMs: wedMs + 60_000 });
  assert.equal(second.outcome, 'ALREADY_EXECUTED');
  assert.equal(second.ordersExecuted.length, 0);
  assert.equal(store.listOrders('2027-01-06').length, 1);

  // Verify direct call to placeSpotMarketOrder on SHADOW client throws fail-closed!
  await assert.rejects(
    () =>
      client.placeSpotMarketOrder({
        symbol: 'BTCUSDT',
        side: 'Buy',
        qty: '10',
        marketUnit: 'quoteCoin',
        orderLinkId: 'test-block',
      }),
    /SHADOW_ORDER_BLOCKED/
  );

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('K13-F Integration: DEMO_LIVE Sell-Before-Buy Asset Switch (BTC -> XAUT), base-coin fee reconciliation & Sell-Failure Abort', async () => {
  // Start holding 0.002 BTC (~$180) + $520 USDT = $700 total equity.
  // Signal now favors GOLD (XAUTUSDT) -> MUST Sell BTC first, confirm Filled, refresh balance, THEN Buy XAUT!
  const { state, transport } = createMockSpotExchange({
    btcPrice: 90_000,
    goldPrice: 3_500,
    btcTrendDaily: 0.001,
    goldTrendDaily: 0.005, // GOLD wins
    usdtWallet: 520,
    btcWallet: 0.002,
    goldWallet: 0,
    buyFeeInBaseCoin: true, // Realistic Bybit Spot behavior: Buy fee deducted in XAUT!
  });

  const config = loadK13fConfig({
    K13F_MODE: 'DEMO_LIVE',
    K13F_BYBIT_API_KEY: 'mock_demo_spot_key',
    K13F_BYBIT_API_SECRET: 'mock_demo_spot_secret',
    K13F_SQLITE_DB_PATH: ':memory:',
    K13F_STATUS_JSON_PATH: ':memory:',
  });
  const store = new K13fSqliteStore(':memory:');
  // Seed local ledger & prior acquisition lot for the 0.002 BTC so FIFO & reconciler track cleanly
  store.setLocalLedger('DEMO_LIVE', {
    btcQty: 0.002,
    goldQty: 0,
    shadowUsdtBalance: 0,
    updatedAtUtc: '2026-12-30T00:02:00.000Z',
  });
  store.tryClaimRebalanceLock({
    rebalanceDate: '2026-12-30',
    mode: 'DEMO_LIVE',
    executedAtUtc: '2026-12-30T00:02:00.000Z',
    btcSymbol: 'BTCUSDT',
    goldSymbol: 'XAUTUSDT',
    btcMom: 0.1,
    goldMom: 0.02,
    btcRv12w: 0.25,
    goldRv12w: 0.12,
    rv12w: 0.25,
    targetAsset: 'BTC',
    targetWeight: 0.24,
    utaEquity: 700,
    hwmEquity: 700,
    drawdownPct: 0,
    freeUsdt: 520,
    reservedUsdt: 422,
    status: 'EXECUTED',
    blockReason: null,
    reconcileStatus: 'OK',
    reconcileMaxDriftUsd: 0,
    summaryJson: null,
  });
  store.recordExecutedOrderAndTax({
    rebalanceDate: '2026-12-30',
    mode: 'DEMO_LIVE',
    baseCoin: 'BTC',
    order: {
      orderId: 'prior-btc-buy',
      orderLinkId: 'k13f-dm-20261230-b-btc-1',
      symbol: 'BTCUSDT',
      asset: 'BTC',
      side: 'Buy',
      reason: 'ASSET_SWITCH',
      marketUnit: 'quoteCoin',
      isLeverage: 0,
      requestedQty: '170',
      filledBaseQty: 0.002,
      avgPrice: 85_000,
      notionalUsd: 170,
      fee: 0.17,
      feeCurrency: 'USDT',
      feeUsd: 0.17,
      filledAtUtc: '2026-12-30T00:02:00.000Z',
      simulated: false,
    },
  });

  const client = new BybitSpotClient({
    baseUrl: config.bybitBaseUrl,
    apiKey: config.bybitApiKey,
    apiSecret: config.bybitApiSecret,
    allowOrderSubmission: true,
    transport,
    sleepFn: async () => {},
  });
  const notifier = new K13fNotifier({
    transport: async () => ({ statusCode: 200 }),
  });
  const runner = new K13fSidecarRunner({
    config,
    store,
    client,
    notifier,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });

  const res = await runner.runOnce({
    nowMs: Date.parse('2027-01-06T00:02:00.000Z'),
    fillPollIntervalMs: 0,
  });

  assert.equal(res.outcome, 'EXECUTED');
  assert.equal(state.orderCalls.length, 2);
  // STRICT SELL-BEFORE-BUY verification!
  assert.equal(state.orderCalls[0].side, 'Sell');
  assert.equal(state.orderCalls[0].symbol, 'BTCUSDT');
  assert.equal(state.orderCalls[0].marketUnit, 'baseCoin');
  assert.equal(state.orderCalls[0].isLeverage, 0);

  assert.equal(state.orderCalls[1].side, 'Buy');
  assert.equal(state.orderCalls[1].symbol, 'XAUTUSDT');
  assert.equal(state.orderCalls[1].marketUnit, 'quoteCoin');
  assert.equal(state.orderCalls[1].isLeverage, 0);

  // Verify fill polling & balance refresh occurred BETWEEN Sell and Buy!
  const sellReqIdx = state.requestLog.findIndex(
    (r) => r.path === '/v5/order/create' && r.body?.side === 'Sell'
  );
  const buyReqIdx = state.requestLog.findIndex(
    (r) => r.path === '/v5/order/create' && r.body?.side === 'Buy'
  );
  const betweenPaths = state.requestLog.slice(sellReqIdx + 1, buyReqIdx).map((r) => r.path);
  assert.ok(betweenPaths.includes('/v5/order/realtime'), 'Must verify Sell fill before Buy');
  assert.ok(betweenPaths.includes('/v5/account/wallet-balance'), 'Must refresh UTA USDT balance before Buy');

  // Verify Post-Run Reconciler has ~$0.00 drift even with Buy fee deducted in XAUT!
  assert.equal(res.reconcile?.status, 'OK');
  assert.equal(res.reconcile?.alarmTriggered, false);
  assert.ok((res.reconcile?.maxDriftUsd ?? 999) < 0.01);

  // Verify § 23 EStG Tax Ledger: FIFO disposal recorded for BTC (7 days held < 365 -> taxable YES!)
  const taxRows = store.listTaxLedgerEntries({ mode: 'DEMO_LIVE' });
  const btcDisposal = taxRows.find((r) => r.eventType === 'DISPOSAL' && r.asset === 'BTC');
  assert.ok(btcDisposal);
  assert.equal(btcDisposal.holdingDays, 7);
  assert.equal(btcDisposal.taxableEstg23, true);
  // Proceeds = 0.002 * 90000 = $180, sellFee = $0.18, FIFO costBasis = $170 + $0.17 = $170.17 -> gain = $9.65
  assert.ok(Math.abs((btcDisposal.realizedGainLossUsd ?? 0) - 9.65) < 0.02);

  // Verify SQLite immutability triggers on k13f_tax_ledger!
  assert.throws(
    () => store.db.prepare('DELETE FROM k13f_tax_ledger').run(),
    /k13f_tax_ledger is immutable/
  );
  assert.throws(
    () => store.db.prepare("UPDATE k13f_tax_ledger SET qty = 0 WHERE id = 1").run(),
    /k13f_tax_ledger is immutable/
  );

  // Verify CSV export format & summary
  const csv = exportTaxLedgerToCsv(taxRows);
  const summary = computeTaxLedgerSummary(taxRows);
  assert.ok(csv.startsWith('id,rebalance_date,mode,order_id,event_type,'));
  assert.equal(summary.disposals, 1);
  assert.equal(summary.taxableDisposalsEstg23, 1);
  assert.equal(summary.acquisitions, 2);

  // Verify Sell-Failure aborts BEFORE Buy (0 Buy orders placed!)
  state.failNextSellOrder = true;
  state.btcTrendDaily = 0.006;
  state.goldTrendDaily = 0.0005;
  state.endDateMs = Date.parse('2027-01-13T00:00:00.000Z');
  const orderCountBefore = state.orderCalls.length;
  const failedRun = await runner.runOnce({
    nowMs: Date.parse('2027-01-13T00:02:00.000Z'),
    fillPollIntervalMs: 0,
  });
  assert.equal(failedRun.outcome, 'FAILED');
  assert.equal(state.orderCalls.length, orderCountBefore + 1, 'Must NOT submit Buy after failed Sell');
  assert.equal(state.orderCalls[state.orderCalls.length - 1].side, 'Sell');

  store.close();
});

test('K13-F Integration: 25% Portfolio DD Fail-Closed (NO_NEW_BUYS) & Post-Run Reconciler Drift Alarm (> $5)', async () => {
  // Part A: 25% DD breach blocks new Buys and fires urgent alarm!
  const { state: ddState, transport: ddTransport } = createMockSpotExchange({
    usdtWallet: 740,
    btcTrendDaily: 0.005,
    goldTrendDaily: 0.001,
  });
  const alerts: NotifierHttpRequest[] = [];
  const config = loadK13fConfig({
    K13F_MODE: 'DEMO_LIVE',
    K13F_BYBIT_API_KEY: 'mock_demo_key_dd',
    K13F_BYBIT_API_SECRET: 'mock_demo_secret_dd',
    K13F_SQLITE_DB_PATH: ':memory:',
    K13F_STATUS_JSON_PATH: ':memory:',
    K13F_NTFY_TOPIC: 'PLACEHOLDER_TOPIC',
    K13F_WEBHOOK_URL: 'https://example.invalid/webhook',
  });
  const storeA = new K13fSqliteStore(':memory:');
  // Pre-seed HWM = $1000 so current $740 is 26% DD (>= 25%!)
  storeA.setHwmEquityUsd('DEMO_LIVE', 1000, '2026-12-30T00:00:00.000Z');

  const runnerA = new K13fSidecarRunner({
    config,
    store: storeA,
    client: new BybitSpotClient({
      baseUrl: config.bybitBaseUrl,
      apiKey: config.bybitApiKey,
      apiSecret: config.bybitApiSecret,
      allowOrderSubmission: true,
      transport: ddTransport,
      sleepFn: async () => {},
    }),
    notifier: new K13fNotifier({
      ntfyTopic: config.ntfyTopic,
      webhookUrl: config.webhookUrl,
      transport: async (r) => {
        alerts.push(r);
        return { statusCode: 200 };
      },
    }),
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });

  const ddRes = await runnerA.runOnce({
    nowMs: Date.parse('2027-01-06T00:02:00.000Z'),
    fillPollIntervalMs: 0,
  });
  assert.equal(ddRes.outcome, 'BLOCKED');
  assert.equal(ddState.orderCalls.length, 0, '25% DD breach must place 0 Buy orders');
  assert.match(ddRes.record?.blockReason ?? '', /PORTFOLIO_DD_25PCT_NO_NEW_BUYS/);
  assert.ok(alerts.some((a) => a.headers.Title?.includes('25% DD GUARD')));
  assert.ok(alerts.some((a) => a.url === 'https://example.invalid/webhook'));
  storeA.close();

  // Part B: Post-Run Reconciler detects > $5 exchange drift and fires urgent alarm!
  const { transport: driftTransport } = createMockSpotExchange({
    usdtWallet: 700,
    goldPrice: 3_500,
    btcTrendDaily: 0.001,
    goldTrendDaily: 0.005,
    injectReconcileGoldDriftQty: 0.01, // +$35 unrecorded XAUT drift on exchange!
  });
  const driftAlerts: NotifierHttpRequest[] = [];
  const storeB = new K13fSqliteStore(':memory:');
  const runnerB = new K13fSidecarRunner({
    config,
    store: storeB,
    client: new BybitSpotClient({
      baseUrl: config.bybitBaseUrl,
      apiKey: config.bybitApiKey,
      apiSecret: config.bybitApiSecret,
      allowOrderSubmission: true,
      transport: driftTransport,
      sleepFn: async () => {},
    }),
    notifier: new K13fNotifier({
      ntfyTopic: config.ntfyTopic,
      transport: async (r) => {
        driftAlerts.push(r);
        return { statusCode: 200 };
      },
    }),
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });

  const driftRes = await runnerB.runOnce({
    nowMs: Date.parse('2027-01-06T00:02:00.000Z'),
    fillPollIntervalMs: 0,
  });
  assert.equal(driftRes.reconcile?.status, 'DRIFT_ALARM');
  assert.equal(driftRes.reconcile?.alarmTriggered, true);
  assert.ok((driftRes.reconcile?.maxDriftUsd ?? 0) >= 34);
  assert.ok(driftAlerts.some((a) => a.headers.Title?.includes('RECONCILER DRIFT ALARM')));
  storeB.close();
});

test('K13-F Integration: UTA Free-Margin Cap/Block at $700 & § 23 EStG >365d tax-free disposal CSV export', async () => {
  // 1. UTA Free-Margin Capping at $700 with 2 open perps locking $250 IM -> free USDT $450 -> capped ~$98 buy
  const { state: capState, transport: capTransport } = createMockSpotExchange({
    usdtWallet: 700,
    usdtLockedPerpIm: 250,
    openPerpCount: 2,
    btcTrendDaily: 0.001,
    goldTrendDaily: 0.005, // GOLD 30% = $210 desired, but free=$450 vs reserve=$351.575 -> capped ~$98!
  });
  const config = loadK13fConfig({
    K13F_MODE: 'DEMO_LIVE',
    K13F_BYBIT_API_KEY: 'mock_demo_key_cap',
    K13F_BYBIT_API_SECRET: 'mock_demo_secret_cap',
    K13F_SQLITE_DB_PATH: ':memory:',
    K13F_STATUS_JSON_PATH: ':memory:',
  });
  const storeCap = new K13fSqliteStore(':memory:');
  const runnerCap = new K13fSidecarRunner({
    config,
    store: storeCap,
    client: new BybitSpotClient({
      baseUrl: config.bybitBaseUrl,
      apiKey: config.bybitApiKey,
      apiSecret: config.bybitApiSecret,
      allowOrderSubmission: true,
      transport: capTransport,
      sleepFn: async () => {},
    }),
    notifier: new K13fNotifier({ transport: async () => ({ statusCode: 200 }) }),
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  const capRes = await runnerCap.runOnce({
    nowMs: Date.parse('2027-01-06T00:02:00.000Z'),
    fillPollIntervalMs: 0,
  });
  assert.equal(capRes.outcome, 'CAPPED');
  assert.equal(capState.orderCalls.length, 1);
  assert.ok(Number(capState.orderCalls[0].qty) < 100 && Number(capState.orderCalls[0].qty) > 90);
  assert.match(capRes.record?.blockReason ?? '', /UTA_FREE_MARGIN_CAPPED/);
  storeCap.close();

  // 2. § 23 EStG holding >= 365 days -> taxable_estg_23 = false (CSV "NO")
  const storeTax = new K13fSqliteStore(':memory:');
  const baseReb = {
    mode: 'LIVE' as const,
    btcSymbol: 'BTCUSDT',
    goldSymbol: 'XAUTUSDT',
    btcMom: 0.1,
    goldMom: 0.2,
    btcRv12w: 0.3,
    goldRv12w: 0.15,
    rv12w: 0.15,
    targetAsset: 'GOLD' as const,
    targetWeight: 0.3,
    utaEquity: 1000,
    hwmEquity: 1000,
    drawdownPct: 0,
    freeUsdt: 700,
    reservedUsdt: 600,
    status: 'EXECUTED' as const,
    blockReason: null,
    reconcileStatus: 'OK' as const,
    reconcileMaxDriftUsd: 0,
    summaryJson: null,
  };
  storeTax.tryClaimRebalanceLock({
    ...baseReb,
    rebalanceDate: '2025-01-01',
    executedAtUtc: '2025-01-01T00:02:00.000Z',
  });
  storeTax.recordExecutedOrderAndTax({
    rebalanceDate: '2025-01-01',
    mode: 'LIVE',
    baseCoin: 'XAUT',
    order: {
      orderId: 'ord-acq-2025',
      orderLinkId: 'k13f-lv-20250101-b-xaut-1',
      symbol: 'XAUTUSDT',
      asset: 'GOLD',
      side: 'Buy',
      reason: 'ASSET_SWITCH',
      marketUnit: 'quoteCoin',
      isLeverage: 0,
      requestedQty: '300',
      filledBaseQty: 0.1,
      avgPrice: 3000,
      notionalUsd: 300,
      fee: 0.3,
      feeCurrency: 'USDT',
      feeUsd: 0.3,
      filledAtUtc: '2025-01-01T00:02:00.000Z',
      simulated: false,
    },
  });
  storeTax.tryClaimRebalanceLock({
    ...baseReb,
    rebalanceDate: '2026-01-07',
    executedAtUtc: '2026-01-07T00:02:00.000Z',
    targetAsset: 'CASH',
    targetWeight: 0,
  });
  storeTax.recordExecutedOrderAndTax({
    rebalanceDate: '2026-01-07',
    mode: 'LIVE',
    baseCoin: 'XAUT',
    order: {
      orderId: 'ord-disp-2026',
      orderLinkId: 'k13f-lv-20260107-s-xaut-1',
      symbol: 'XAUTUSDT',
      asset: 'GOLD',
      side: 'Sell',
      reason: 'CASH_EXIT',
      marketUnit: 'baseCoin',
      isLeverage: 0,
      requestedQty: '0.1',
      filledBaseQty: 0.1,
      avgPrice: 3600,
      notionalUsd: 360,
      fee: 0.36,
      feeCurrency: 'USDT',
      feeUsd: 0.36,
      filledAtUtc: '2026-01-07T00:02:00.000Z',
      simulated: false,
    },
  });

  const rows2026 = storeTax.listTaxLedgerEntries({ mode: 'LIVE', year: 2026 });
  assert.equal(rows2026.length, 1);
  assert.equal(rows2026[0].holdingDays, 371);
  assert.equal(rows2026[0].taxableEstg23, false);
  const csv2026 = exportTaxLedgerToCsv(rows2026);
  assert.ok(csv2026.includes(',371,NO,'));
  const sum2026 = computeTaxLedgerSummary(rows2026);
  assert.equal(sum2026.taxFreeDisposalsOver1Year, 1);
  assert.equal(sum2026.taxableDisposalsEstg23, 0);
  storeTax.close();
});

