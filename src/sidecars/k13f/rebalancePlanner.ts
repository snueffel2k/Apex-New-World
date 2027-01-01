import {
  K13F_FROZEN_SPEC,
  type K13fOrderReason,
  type K13fTargetAsset,
  type PlannedSpotOrder,
  type SpotInstrumentSpec,
} from './types.ts';

export function decimalsForStep(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 8;
  const s = step.toString().toLowerCase();
  if (s.includes('e-')) {
    const [mantissa, expStr] = s.split('e-');
    const exp = Number(expStr);
    if (!Number.isFinite(exp)) return 8;
    const dotIdx = mantissa.indexOf('.');
    const mantissaDecimals = dotIdx === -1 ? 0 : mantissa.length - dotIdx - 1;
    return exp + mantissaDecimals;
  }
  const dot = s.indexOf('.');
  return dot === -1 ? 0 : s.length - dot - 1;
}

/**
 * Strict downward rounding to exchange `basePrecision` or `quotePrecision` step.
 * Never rounds up (prevents insufficient-balance and notional-overflow rejections).
 */
export function floorToPrecision(value: number, step: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (!Number.isFinite(step) || step <= 0) return value;
  const decimals = decimalsForStep(step);
  const scale = 10 ** decimals;
  // Tiny epsilon (1e-12) avoids IEEE-754 floor glitches on exact multiples like 0.30 / 0.01
  const scaledVal = Math.floor(value * scale + 1e-9);
  const scaledStep = Math.round(step * scale);
  if (scaledStep <= 0) return value;
  const floored = Math.floor(scaledVal / scaledStep) * scaledStep;
  return Number((floored / scale).toFixed(decimals));
}

export function formatDecimalToStep(value: number, step: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  const decimals = decimalsForStep(step);
  const formatted = value.toFixed(decimals);
  if (decimals > 0 && formatted.includes('.')) {
    return formatted.replace(/\.?0+$/, '');
  }
  return formatted;
}

export function resolveEffectiveMinOrderUsdt(instrument: Pick<SpotInstrumentSpec, 'minOrderAmt'>): number {
  const exMin = Number.isFinite(instrument.minOrderAmt) && instrument.minOrderAmt > 0 ? instrument.minOrderAmt : 0;
  return Math.max(K13F_FROZEN_SPEC.minOrderUsdtFloor, exMin);
}

/**
 * Invariant 4 — Hard Pre-Trade Spot Order Guard (Fail-Closed).
 * Enforced immediately before EVERY Bybit V5 Spot order creation:
 *   1. `isLeverage === 0` (never spot margin / borrowing)
 *   2. Explicit `marketUnit`: `'quoteCoin'` for Market Buy, `'baseCoin'` for Market Sell
 *   3. Hard Pre-Trade Notional Cap: `orderNotional <= 0.32 * totalEquity`
 *   4. Meets exchange `minOrderAmt` / `$5` floor & positive finite quantities
 */
export function assertPreTradeSpotOrderInvariants(params: {
  order: PlannedSpotOrder;
  totalEquityUsd: number;
  instrument: SpotInstrumentSpec;
}): void {
  const { order, totalEquityUsd, instrument } = params;

  if ((order.isLeverage as number) !== 0) {
    throw new Error(`PRE_TRADE_INVARIANT_VIOLATION: isLeverage must be 0 (got ${String(order.isLeverage)})`);
  }
  if (order.side === 'Buy' && order.marketUnit !== 'quoteCoin') {
    throw new Error(
      `PRE_TRADE_INVARIANT_VIOLATION: Spot Market Buy must use marketUnit="quoteCoin" (got "${order.marketUnit}")`
    );
  }
  if (order.side === 'Sell' && order.marketUnit !== 'baseCoin') {
    throw new Error(
      `PRE_TRADE_INVARIANT_VIOLATION: Spot Market Sell must use marketUnit="baseCoin" (got "${order.marketUnit}")`
    );
  }
  if (!Number.isFinite(totalEquityUsd) || totalEquityUsd <= 0) {
    throw new Error(`PRE_TRADE_INVARIANT_VIOLATION: totalEquityUsd must be > 0 (got ${totalEquityUsd})`);
  }
  if (!Number.isFinite(order.orderQtyNum) || order.orderQtyNum <= 0) {
    throw new Error(`PRE_TRADE_INVARIANT_VIOLATION: orderQtyNum must be > 0 (got ${order.orderQtyNum})`);
  }
  if (!Number.isFinite(order.estimatedNotionalUsd) || order.estimatedNotionalUsd <= 0) {
    throw new Error(
      `PRE_TRADE_INVARIANT_VIOLATION: estimatedNotionalUsd must be > 0 (got ${order.estimatedNotionalUsd})`
    );
  }

  const maxNotionalUsd = K13F_FROZEN_SPEC.preTradeMaxNotionalEquityFrac * totalEquityUsd;
  if (order.estimatedNotionalUsd > maxNotionalUsd + 1e-6) {
    throw new Error(
      `PRE_TRADE_NOTIONAL_CAP_EXCEEDED: ${order.side} ${order.symbol} notional $${order.estimatedNotionalUsd.toFixed(2)} > 32% equity cap $${maxNotionalUsd.toFixed(2)}`
    );
  }

  const minOrderUsdt = resolveEffectiveMinOrderUsdt(instrument);
  if (order.estimatedNotionalUsd + 1e-6 < minOrderUsdt) {
    throw new Error(
      `PRE_TRADE_MIN_NOTIONAL_VIOLATION: ${order.side} ${order.symbol} notional $${order.estimatedNotionalUsd.toFixed(2)} < minOrderUsdt $${minOrderUsdt.toFixed(2)}`
    );
  }

  if (order.side === 'Sell' && instrument.minOrderQty > 0 && order.orderQtyNum + 1e-12 < instrument.minOrderQty) {
    throw new Error(
      `PRE_TRADE_MIN_QTY_VIOLATION: Sell ${order.symbol} qty ${order.orderQtyNum} < minOrderQty ${instrument.minOrderQty}`
    );
  }

  if (instrument.maxOrderAmt > 0 && order.estimatedNotionalUsd > instrument.maxOrderAmt + 1e-6) {
    throw new Error(
      `PRE_TRADE_MAX_ORDER_AMT_EXCEEDED: ${order.symbol} notional $${order.estimatedNotionalUsd.toFixed(2)} > maxOrderAmt $${instrument.maxOrderAmt.toFixed(2)}`
    );
  }
}

export interface HoldingSnapshot {
  asset: 'BTC' | 'GOLD';
  symbol: string;
  availableQty: number;
  price: number;
  instrument: SpotInstrumentSpec;
}

export interface SellPlanResult {
  sellOrders: PlannedSpotOrder[];
  skippedDustNotes: string[];
}

/**
 * Phase A of Sell-Before-Buy Sequence (Invariant 2):
 * Plans ALL sell legs first (`CASH_EXIT`, `ASSET_SWITCH` non-target full exit, or `VOL_CAP_TRIM` delta sell)
 * so USDT cash is freed and verified before any Buy leg is computed or submitted.
 */
export function planSellOrders(params: {
  targetAsset: K13fTargetAsset;
  targetWeight: number;
  totalEquityUsd: number;
  holdings: readonly HoldingSnapshot[];
}): SellPlanResult {
  const { targetAsset, targetWeight, totalEquityUsd, holdings } = params;
  const sellOrders: PlannedSpotOrder[] = [];
  const skippedDustNotes: string[] = [];

  if (!Number.isFinite(totalEquityUsd) || totalEquityUsd <= 0) {
    return { sellOrders, skippedDustNotes };
  }

  const maxNotionalCapUsd = K13F_FROZEN_SPEC.preTradeMaxNotionalEquityFrac * totalEquityUsd;

  for (const h of holdings) {
    if (!Number.isFinite(h.availableQty) || h.availableQty <= 0 || !Number.isFinite(h.price) || h.price <= 0) {
      continue;
    }

    const isTarget = h.asset === targetAsset && targetWeight > 0;
    const targetValUsd = isTarget ? targetWeight * totalEquityUsd : 0;
    const curValUsd = h.availableQty * h.price;
    const minOrderUsdt = resolveEffectiveMinOrderUsdt(h.instrument);

    if (!isTarget) {
      // Full exit: CASH_EXIT (when going to CASH) or ASSET_SWITCH (when rotating to the other asset)
      const reason: K13fOrderReason = targetAsset === 'CASH' ? 'CASH_EXIT' : 'ASSET_SWITCH';
      if (curValUsd < minOrderUsdt) {
        skippedDustNotes.push(
          `${h.symbol} (${reason}): holding $${curValUsd.toFixed(2)} below minOrderUsdt $${minOrderUsdt.toFixed(2)} (dust skipped)`
        );
        continue;
      }

      // If rally pushed holding > 32% equity cap, bound single order strictly inside pre-trade notional cap
      const cappedSellUsd = Math.min(curValUsd, maxNotionalCapUsd * 0.999);
      const rawBaseQty = cappedSellUsd >= curValUsd - 1e-9 ? h.availableQty : cappedSellUsd / h.price;
      let sellQty = floorToPrecision(Math.min(h.availableQty, rawBaseQty), h.instrument.basePrecision);
      if (h.instrument.maxOrderQty > 0 && sellQty > h.instrument.maxOrderQty) {
        sellQty = floorToPrecision(h.instrument.maxOrderQty, h.instrument.basePrecision);
      }
      const sellNotional = sellQty * h.price;
      if (sellQty <= 0 || sellQty < h.instrument.minOrderQty || sellNotional < minOrderUsdt) {
        skippedDustNotes.push(
          `${h.symbol} (${reason}): rounded qty ${sellQty} ($${sellNotional.toFixed(2)}) below exchange minimums`
        );
        continue;
      }

      sellOrders.push({
        symbol: h.symbol,
        asset: h.asset,
        side: 'Sell',
        reason,
        marketUnit: 'baseCoin',
        isLeverage: 0,
        orderQtyStr: formatDecimalToStep(sellQty, h.instrument.basePrecision),
        orderQtyNum: sellQty,
        estimatedNotionalUsd: sellNotional,
        referencePrice: h.price,
        fullExit: sellQty >= h.availableQty - h.instrument.basePrecision,
      });
    } else if (curValUsd > targetValUsd) {
      // Partial vol-cap trim on the active target asset
      const diffUsd = curValUsd - targetValUsd;
      if (diffUsd < minOrderUsdt) {
        skippedDustNotes.push(
          `${h.symbol} (VOL_CAP_TRIM): delta $${diffUsd.toFixed(2)} below minOrderUsdt $${minOrderUsdt.toFixed(2)}`
        );
        continue;
      }

      const cappedDiffUsd = Math.min(diffUsd, maxNotionalCapUsd * 0.999);
      let sellQty = floorToPrecision(
        Math.min(h.availableQty, cappedDiffUsd / h.price),
        h.instrument.basePrecision
      );
      if (h.instrument.maxOrderQty > 0 && sellQty > h.instrument.maxOrderQty) {
        sellQty = floorToPrecision(h.instrument.maxOrderQty, h.instrument.basePrecision);
      }
      const sellNotional = sellQty * h.price;
      if (sellQty <= 0 || sellQty < h.instrument.minOrderQty || sellNotional < minOrderUsdt) {
        skippedDustNotes.push(
          `${h.symbol} (VOL_CAP_TRIM): rounded qty ${sellQty} ($${sellNotional.toFixed(2)}) below exchange minimums`
        );
        continue;
      }

      sellOrders.push({
        symbol: h.symbol,
        asset: h.asset,
        side: 'Sell',
        reason: 'VOL_CAP_TRIM',
        marketUnit: 'baseCoin',
        isLeverage: 0,
        orderQtyStr: formatDecimalToStep(sellQty, h.instrument.basePrecision),
        orderQtyNum: sellQty,
        estimatedNotionalUsd: sellNotional,
        referencePrice: h.price,
        fullExit: false,
      });
    }
  }

  return { sellOrders, skippedDustNotes };
}

export interface BuyPlanResult {
  buyOrder: PlannedSpotOrder | null;
  desiredBuyNotionalUsd: number;
  skippedReason: string | null;
}

/**
 * Phase B of Sell-Before-Buy Sequence (Invariant 2):
 * Computes the desired Buy delta (`ASSET_SWITCH` when entering from flat/switch, `VOL_CAP_ADD` when topping up),
 * applies the approved notional after UTA Free-Margin Guard, rounds strictly DOWN to `quotePrecision`,
 * and sets `marketUnit: 'quoteCoin'` + `isLeverage: 0`.
 */
export function planBuyOrder(params: {
  targetAsset: K13fTargetAsset;
  targetWeight: number;
  totalEquityUsd: number;
  targetHolding: HoldingSnapshot | null;
  approvedNotionalUsdOverride?: number;
  hadOtherAssetBeforeSwitch?: boolean;
}): BuyPlanResult {
  const { targetAsset, targetWeight, totalEquityUsd, targetHolding } = params;

  if (targetAsset === 'CASH' || targetWeight <= 0 || !targetHolding) {
    return { buyOrder: null, desiredBuyNotionalUsd: 0, skippedReason: null };
  }
  if (!Number.isFinite(totalEquityUsd) || totalEquityUsd <= 0) {
    return { buyOrder: null, desiredBuyNotionalUsd: 0, skippedReason: 'INVALID_EQUITY' };
  }
  if (!Number.isFinite(targetHolding.price) || targetHolding.price <= 0) {
    return { buyOrder: null, desiredBuyNotionalUsd: 0, skippedReason: 'INVALID_PRICE' };
  }

  const curValUsd = Math.max(0, targetHolding.availableQty) * targetHolding.price;
  const targetValUsd = targetWeight * totalEquityUsd;
  const desiredBuyNotionalUsd = Math.max(0, targetValUsd - curValUsd);
  const minOrderUsdt = resolveEffectiveMinOrderUsdt(targetHolding.instrument);

  if (desiredBuyNotionalUsd < minOrderUsdt) {
    return {
      buyOrder: null,
      desiredBuyNotionalUsd,
      skippedReason:
        desiredBuyNotionalUsd > 0
          ? `DUST_BELOW_MIN_ORDER_AMT: buy delta $${desiredBuyNotionalUsd.toFixed(2)} < $${minOrderUsdt.toFixed(2)}`
          : null,
    };
  }

  const effectiveBudgetUsd =
    params.approvedNotionalUsdOverride !== undefined
      ? Math.min(desiredBuyNotionalUsd, Math.max(0, params.approvedNotionalUsdOverride))
      : desiredBuyNotionalUsd;

  if (effectiveBudgetUsd < minOrderUsdt) {
    return {
      buyOrder: null,
      desiredBuyNotionalUsd,
      skippedReason: `APPROVED_BUY_BELOW_MIN_ORDER_AMT: $${effectiveBudgetUsd.toFixed(2)} < $${minOrderUsdt.toFixed(2)}`,
    };
  }

  let boundedUsd = effectiveBudgetUsd;
  if (targetHolding.instrument.maxOrderAmt > 0 && boundedUsd > targetHolding.instrument.maxOrderAmt) {
    boundedUsd = targetHolding.instrument.maxOrderAmt;
  }

  const quoteQty = floorToPrecision(boundedUsd, targetHolding.instrument.quotePrecision);
  if (quoteQty < minOrderUsdt) {
    return {
      buyOrder: null,
      desiredBuyNotionalUsd,
      skippedReason: `ROUNDED_BUY_BELOW_MIN_ORDER_AMT: $${quoteQty.toFixed(4)} < $${minOrderUsdt.toFixed(2)}`,
    };
  }

  // Verify estimated base qty also clears exchange minOrderQty
  const estimatedBaseQty = quoteQty / targetHolding.price;
  if (targetHolding.instrument.minOrderQty > 0 && estimatedBaseQty < targetHolding.instrument.minOrderQty) {
    return {
      buyOrder: null,
      desiredBuyNotionalUsd,
      skippedReason: `ESTIMATED_BASE_QTY_BELOW_MIN: ${estimatedBaseQty} < ${targetHolding.instrument.minOrderQty}`,
    };
  }

  const isEnteringFresh = targetHolding.availableQty <= targetHolding.instrument.basePrecision;
  const reason: K13fOrderReason =
    isEnteringFresh || params.hadOtherAssetBeforeSwitch ? 'ASSET_SWITCH' : 'VOL_CAP_ADD';

  const order: PlannedSpotOrder = {
    symbol: targetHolding.symbol,
    asset: targetHolding.asset,
    side: 'Buy',
    reason,
    marketUnit: 'quoteCoin',
    isLeverage: 0,
    orderQtyStr: formatDecimalToStep(quoteQty, targetHolding.instrument.quotePrecision),
    orderQtyNum: quoteQty,
    estimatedNotionalUsd: quoteQty,
    referencePrice: targetHolding.price,
    fullExit: false,
  };

  // Hard Pre-Trade Invariant Assertion (checks isLeverage=0, marketUnit=quoteCoin, <= 0.32*totalEquity)
  assertPreTradeSpotOrderInvariants({
    order,
    totalEquityUsd,
    instrument: targetHolding.instrument,
  });

  return {
    buyOrder: order,
    desiredBuyNotionalUsd,
    skippedReason: null,
  };
}
