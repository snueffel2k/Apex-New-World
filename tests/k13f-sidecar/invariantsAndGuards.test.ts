import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertPreTradeSpotOrderInvariants,
  computeNextWednesdayRunUtcMs,
  computeWorstCasePerpSlotMarginUsd,
  evaluatePortfolioDrawdownGuard,
  evaluateUtaFreeMarginGuard,
  floorToPrecision,
  isWithinWednesdayCatchUpWindow,
  loadK13fConfig,
  planBuyOrder,
  planSellOrders,
  reconcileSpotHoldings,
  type PlannedSpotOrder,
  type SpotInstrumentSpec,
} from '../../src/sidecars/k13f/index.ts';

const BTC_SPEC: SpotInstrumentSpec = {
  symbol: 'BTCUSDT',
  baseCoin: 'BTC',
  quoteCoin: 'USDT',
  status: 'Trading',
  basePrecision: 0.000001,
  quotePrecision: 0.0000001,
  minOrderQty: 0.000001,
  maxOrderQty: 210,
  minOrderAmt: 5,
  maxOrderAmt: 8_000_000,
  tickSize: 0.1,
};

const XAUT_SPEC: SpotInstrumentSpec = {
  symbol: 'XAUTUSDT',
  baseCoin: 'XAUT',
  quoteCoin: 'USDT',
  status: 'Trading',
  basePrecision: 0.00001,
  quotePrecision: 0.0000001,
  minOrderQty: 0.00001,
  maxOrderQty: 220,
  minOrderAmt: 5,
  maxOrderAmt: 200_000,
  tickSize: 0.01,
};

test('K13-F Config: SHADOW default, LIVE double opt-in, and strict Spot-Only key isolation', () => {
  // 1. Default mode is SHADOW with 0 keys required
  const def = loadK13fConfig({});
  assert.equal(def.mode, 'SHADOW');
  assert.equal(def.confirmLive, false);
  assert.equal(def.btcSymbol, 'BTCUSDT');
  assert.equal(def.goldSymbol, 'XAUTUSDT');
  assert.equal(def.minFreeUsdtPct, 35);
  assert.equal(def.bybitBaseUrl, 'https://api.bybit.com');

  // 2. SHADOW permits fallback to BYBIT_API_KEY for read-only UTA inspection
  const shadowFallback = loadK13fConfig({
    K13F_MODE: 'SHADOW',
    BYBIT_API_KEY: 'mock_ro_key_alpha',
    BYBIT_API_SECRET: 'mock_ro_secret_alpha',
  });
  assert.equal(shadowFallback.usingShadowReadOnlyFallbackKey, true);
  assert.equal(shadowFallback.bybitApiKey, 'mock_ro_key_alpha');

  // 3. DEMO_LIVE rejects fallback to BYBIT_API_KEY and rejects YOUR_* placeholders
  assert.throws(
    () =>
      loadK13fConfig({
        K13F_MODE: 'DEMO_LIVE',
        BYBIT_API_KEY: 'mock_perp_key_alpha',
        BYBIT_API_SECRET: 'mock_perp_secret_alpha',
      }),
    /dedicated Spot-Only credentials/i
  );
  assert.throws(
    () =>
      loadK13fConfig({
        K13F_MODE: 'DEMO_LIVE',
        K13F_BYBIT_API_KEY: 'YOUR_K13F_SPOT_API_KEY',
        K13F_BYBIT_API_SECRET: 'YOUR_K13F_SPOT_API_SECRET',
      }),
    /dedicated Spot-Only credentials/i
  );

  // 4. DEMO_LIVE succeeds with dedicated K13F keys and routes to api-demo.bybit.com
  const demo = loadK13fConfig({
    K13F_MODE: 'DEMO_LIVE',
    K13F_BYBIT_API_KEY: 'mock_spot_demo_key_alpha',
    K13F_BYBIT_API_SECRET: 'mock_spot_demo_secret_alpha',
  });
  assert.equal(demo.mode, 'DEMO_LIVE');
  assert.equal(demo.bybitBaseUrl, 'https://api-demo.bybit.com');
  assert.equal(demo.usingShadowReadOnlyFallbackKey, false);

  // 5. LIVE fails closed without exact K13F_CONFIRM_LIVE=YES
  assert.throws(
    () =>
      loadK13fConfig({
        K13F_MODE: 'LIVE',
        K13F_CONFIRM_LIVE: 'yes',
        K13F_BYBIT_API_KEY: 'mock_spot_live_key_alpha',
        K13F_BYBIT_API_SECRET: 'mock_spot_live_secret_alpha',
      }),
    /K13F_CONFIRM_LIVE=YES/
  );

  // 6. LIVE succeeds only with BOTH K13F_MODE=LIVE & K13F_CONFIRM_LIVE=YES & dedicated keys
  const live = loadK13fConfig({
    K13F_MODE: 'LIVE',
    K13F_CONFIRM_LIVE: 'YES',
    K13F_BYBIT_API_KEY: 'mock_spot_live_key_alpha',
    K13F_BYBIT_API_SECRET: 'mock_spot_live_secret_alpha',
  });
  assert.equal(live.mode, 'LIVE');
  assert.equal(live.confirmLive, true);
  assert.equal(live.bybitBaseUrl, 'https://api.bybit.com');

  // 7. Unknown mode fails closed
  assert.throws(() => loadK13fConfig({ K13F_MODE: 'AUTO_LIVE' }), /fail-closed/i);
});

test('K13-F UTA Free-Margin Guard at $700: full 30% buy, capped buy, blocked buy & unverified-perp conservative fallback', () => {
  // Worst-case 1% SL perp slot margin at $700, 0.50% risk, 10x lev = 5.075% * $700 = $35.525
  const slotM = computeWorstCasePerpSlotMarginUsd(700, 0.5);
  assert.ok(Math.abs(slotM - 35.525) < 1e-6);

  // Case 1: $700 equity, $700 free USDT, 0 open perps -> 5 slots ($177.625) + 35% safety ($245) = $422.625 reserved
  // Remaining $277.375 easily funds full 30% ($210) Spot buy!
  const full = evaluateUtaFreeMarginGuard({
    totalEquityUsd: 700,
    freeUsdtUsd: 700,
    desiredBuyNotionalUsd: 210,
    minOrderUsdt: 5,
    openPerpCount: 0,
    perpPositionsVerified: true,
    globalPerpSlots: 5,
    minFreeUsdtPct: 35,
  });
  assert.equal(full.capped, false);
  assert.equal(full.blocked, false);
  assert.equal(full.approvedBuyNotionalUsd, 210);
  assert.ok(Math.abs(full.totalRequiredFreeUsdtUsd - 422.625) < 1e-6);

  // Case 2: $700 equity, 2 open perps already locking margin leaving $450 free USDT
  // Remaining 3 slots ($106.575) + 35% safety ($245) = $351.575 reserved -> spendable ~$98.23 -> CAPPED!
  const capped = evaluateUtaFreeMarginGuard({
    totalEquityUsd: 700,
    freeUsdtUsd: 450,
    desiredBuyNotionalUsd: 210,
    minOrderUsdt: 5,
    openPerpCount: 2,
    perpPositionsVerified: true,
    globalPerpSlots: 5,
    minFreeUsdtPct: 35,
  });
  assert.equal(capped.capped, true);
  assert.equal(capped.blocked, false);
  assert.ok(capped.approvedBuyNotionalUsd > 95 && capped.approvedBuyNotionalUsd < 100);
  assert.match(capped.blockReason ?? '', /UTA_FREE_MARGIN_CAPPED/);

  // Case 3: $700 equity, $425 free USDT, 0 open perps -> spendable ~$2.37 < $5 minOrder -> BLOCKED!
  const blocked = evaluateUtaFreeMarginGuard({
    totalEquityUsd: 700,
    freeUsdtUsd: 425,
    desiredBuyNotionalUsd: 210,
    minOrderUsdt: 5,
    openPerpCount: 0,
    perpPositionsVerified: true,
    globalPerpSlots: 5,
    minFreeUsdtPct: 35,
  });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.approvedBuyNotionalUsd, 0);
  assert.match(blocked.blockReason ?? '', /UTA_FREE_MARGIN_BLOCKED/);

  // Case 4: Unverified perp positions (e.g. Spot-Only API key 10005) -> reserves ALL 5 slots even if openPerpCount passed
  const conservative = evaluateUtaFreeMarginGuard({
    totalEquityUsd: 700,
    freeUsdtUsd: 450,
    desiredBuyNotionalUsd: 210,
    minOrderUsdt: 5,
    openPerpCount: 4,
    perpPositionsVerified: false,
    globalPerpSlots: 5,
    minFreeUsdtPct: 35,
  });
  assert.equal(conservative.remainingPerpSlots, 5);
  assert.ok(conservative.approvedBuyNotionalUsd < 30);
});

test('K13-F Pre-Trade Invariants: isLeverage=0, marketUnit Buy vs Sell, precision floor, dust filter, 32% Notional Cap', () => {
  assert.equal(floorToPrecision(0.0589199, 0.00001), 0.05891);
  assert.equal(floorToPrecision(209.99999999, 0.0000001), 209.9999999);

  // Market Buy: quoteCoin + isLeverage=0
  const buyPlan = planBuyOrder({
    targetAsset: 'GOLD',
    targetWeight: 0.3,
    totalEquityUsd: 700,
    targetHolding: {
      asset: 'GOLD',
      symbol: 'XAUTUSDT',
      availableQty: 0,
      price: 3565.55,
      instrument: XAUT_SPEC,
    },
  });
  const validBuyOrder = buyPlan.buyOrder;
  assert.ok(validBuyOrder);
  assert.equal(validBuyOrder.side, 'Buy');
  assert.equal(validBuyOrder.marketUnit, 'quoteCoin');
  assert.equal(validBuyOrder.isLeverage, 0);
  assert.equal(validBuyOrder.reason, 'ASSET_SWITCH');
  assert.equal(validBuyOrder.orderQtyStr, '210');

  // Market Sell: baseCoin + isLeverage=0 + downward floor to basePrecision
  const sellPlan = planSellOrders({
    targetAsset: 'CASH',
    targetWeight: 0,
    totalEquityUsd: 700,
    holdings: [
      {
        asset: 'GOLD',
        symbol: 'XAUTUSDT',
        availableQty: 0.0589199,
        price: 3565.55,
        instrument: XAUT_SPEC,
      },
    ],
  });
  assert.equal(sellPlan.sellOrders.length, 1);
  assert.equal(sellPlan.sellOrders[0].side, 'Sell');
  assert.equal(sellPlan.sellOrders[0].marketUnit, 'baseCoin');
  assert.equal(sellPlan.sellOrders[0].isLeverage, 0);
  assert.equal(sellPlan.sellOrders[0].reason, 'CASH_EXIT');
  assert.equal(sellPlan.sellOrders[0].orderQtyStr, '0.05891');

  // Dust filter: delta $3.20 < $5.00 skipped cleanly
  const dustBuy = planBuyOrder({
    targetAsset: 'BTC',
    targetWeight: 0.2,
    totalEquityUsd: 700,
    targetHolding: {
      asset: 'BTC',
      symbol: 'BTCUSDT',
      availableQty: 136.8 / 90_000,
      price: 90_000,
      instrument: BTC_SPEC,
    },
  });
  assert.equal(dustBuy.buyOrder, null);
  assert.match(dustBuy.skippedReason ?? '', /DUST_BELOW_MIN_ORDER_AMT/);

  // Hard Pre-Trade Notional Cap: orderNotional > 0.32 * totalEquity ($224 at $700) throws!
  const oversizedOrder: PlannedSpotOrder = {
    symbol: 'BTCUSDT',
    asset: 'BTC',
    side: 'Buy',
    reason: 'ASSET_SWITCH',
    marketUnit: 'quoteCoin',
    isLeverage: 0,
    orderQtyStr: '230',
    orderQtyNum: 230,
    estimatedNotionalUsd: 230,
    referencePrice: 90_000,
    fullExit: false,
  };
  assert.throws(
    () =>
      assertPreTradeSpotOrderInvariants({
        order: oversizedOrder,
        totalEquityUsd: 700,
        instrument: BTC_SPEC,
      }),
    /PRE_TRADE_NOTIONAL_CAP_EXCEEDED/
  );

  // Wrong marketUnit for Buy fails closed
  assert.throws(
    () =>
      assertPreTradeSpotOrderInvariants({
        order: { ...validBuyOrder, marketUnit: 'baseCoin' },
        totalEquityUsd: 700,
        instrument: XAUT_SPEC,
      }),
    /marketUnit="quoteCoin"/
  );

  // Non-zero leverage fails closed
  assert.throws(
    () =>
      assertPreTradeSpotOrderInvariants({
        order: { ...validBuyOrder, isLeverage: 1 as unknown as 0 },
        totalEquityUsd: 700,
        instrument: XAUT_SPEC,
      }),
    /isLeverage must be 0/
  );
});

test('K13-F 25% Portfolio DD Guard, Reconciler Drift Alarm (> $5), and Wednesday 00:02 UTC Scheduler', () => {
  // 25% DD Guard
  const ddOk = evaluatePortfolioDrawdownGuard({ totalEquityUsd: 751, previousHwmEquityUsd: 1000 });
  assert.equal(ddOk.ddBreachedNoNewBuys, false);
  assert.equal(ddOk.updatedHwmEquityUsd, 1000);

  const ddBreach = evaluatePortfolioDrawdownGuard({ totalEquityUsd: 750, previousHwmEquityUsd: 1000 });
  assert.equal(ddBreach.ddBreachedNoNewBuys, true);
  assert.equal(ddBreach.drawdownPct, 25);

  const ddNewHigh = evaluatePortfolioDrawdownGuard({ totalEquityUsd: 1120, previousHwmEquityUsd: 1000 });
  assert.equal(ddNewHigh.updatedHwmEquityUsd, 1120);
  assert.equal(ddNewHigh.drawdownPct, 0);

  // Post-Run Reconciler: drift $4.50 -> OK, drift $6.00 -> DRIFT_ALARM
  const recOk = reconcileSpotHoldings({
    btcSymbol: 'BTCUSDT',
    goldSymbol: 'XAUTUSDT',
    btcPrice: 90_000,
    goldPrice: 3_500,
    exchangeBtcQty: 0.00205,
    exchangeGoldQty: 0,
    ledgerBtcQty: 0.002,
    ledgerGoldQty: 0,
  });
  assert.equal(recOk.status, 'OK');
  assert.equal(recOk.alarmTriggered, false);
  assert.equal(recOk.maxDriftUsd, 4.5);

  const recAlarm = reconcileSpotHoldings({
    btcSymbol: 'BTCUSDT',
    goldSymbol: 'XAUTUSDT',
    btcPrice: 90_000,
    goldPrice: 3_500,
    exchangeBtcQty: 0,
    exchangeGoldQty: 0.06,
    ledgerBtcQty: 0,
    ledgerGoldQty: 0.058,
  });
  assert.equal(recAlarm.status, 'DRIFT_ALARM');
  assert.equal(recAlarm.alarmTriggered, true);
  assert.equal(recAlarm.maxDriftUsd, 7);

  // Wednesday 00:02 UTC Scheduler
  // 2027-01-05 is Tuesday -> next run is 2027-01-06T00:02:00.000Z
  const tueMs = Date.parse('2027-01-05T15:00:00.000Z');
  assert.equal(new Date(computeNextWednesdayRunUtcMs(tueMs)).toISOString(), '2027-01-06T00:02:00.000Z');
  // Wednesday 00:01 UTC -> same day 00:02 UTC
  const wedBefore = Date.parse('2027-01-06T00:01:00.000Z');
  assert.equal(new Date(computeNextWednesdayRunUtcMs(wedBefore)).toISOString(), '2027-01-06T00:02:00.000Z');
  // Wednesday 00:02 UTC -> next week 2027-01-13T00:02:00.000Z
  const wedAt = Date.parse('2027-01-06T00:02:00.000Z');
  assert.equal(new Date(computeNextWednesdayRunUtcMs(wedAt)).toISOString(), '2027-01-13T00:02:00.000Z');
  // Catch-up window: Wed 00:15 UTC inside 60m window; Wed 02:00 UTC outside
  assert.equal(isWithinWednesdayCatchUpWindow(Date.parse('2027-01-06T00:15:00.000Z'), 60), true);
  assert.equal(isWithinWednesdayCatchUpWindow(Date.parse('2027-01-06T02:00:00.000Z'), 60), false);
});
