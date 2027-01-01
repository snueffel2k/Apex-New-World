import {
  buildK13fOrderLinkId,
  type BybitSpotClient,
} from './bybitSpotClient.ts';
import {
  evaluatePortfolioDrawdownGuard,
  evaluateUtaFreeMarginGuard,
} from './marginGuard.ts';
import {
  formatWednesdaySummary,
  type K13fNotifier,
  writeStatusSnapshotAtomic,
} from './notifier.ts';
import {
  assertPreTradeSpotOrderInvariants,
  floorToPrecision,
  planBuyOrder,
  planSellOrders,
  resolveEffectiveMinOrderUsdt,
  type HoldingSnapshot,
} from './rebalancePlanner.ts';
import { computeNextWednesdayRunUtcMs } from './scheduler.ts';
import { evaluateK13fSignal, formatUtcDate } from './signalEngine.ts';
import type { K13fSqliteStore } from './sqliteStore.ts';
import {
  K13F_FROZEN_SPEC,
  type ExecutedSpotOrder,
  type K13fConfig,
  type K13fRebalanceRecord,
  type K13fRebalanceStatus,
  type K13fSignalResult,
  type K13fStatusSnapshot,
  type LocalSpotLedgerState,
  type PlannedSpotOrder,
  type ReconcileDriftItem,
  type ReconcileResult,
  type SpotInstrumentSpec,
  type UtaAccountSnapshot,
} from './types.ts';

export interface ReconcileParams {
  btcSymbol: string;
  goldSymbol: string;
  btcPrice: number;
  goldPrice: number;
  exchangeBtcQty: number;
  exchangeGoldQty: number;
  ledgerBtcQty: number;
  ledgerGoldQty: number;
  alarmThresholdUsd?: number;
  isShadow?: boolean;
}

/**
 * Invariant 6 — Pure Post-Run Reconciler.
 * Compares real exchange Spot holdings (BTC, XAUT) against the local sidecar ledger
 * and raises `DRIFT_ALARM` whenever drift exceeds `$5.00`.
 */
export function reconcileSpotHoldings(params: ReconcileParams): ReconcileResult {
  const alarmThresholdUsd = params.alarmThresholdUsd ?? K13F_FROZEN_SPEC.reconcilerDriftAlarmUsd;
  const items: ReconcileDriftItem[] = [
    {
      asset: 'BTC',
      symbol: params.btcSymbol,
      exchangeQty: params.exchangeBtcQty,
      ledgerQty: params.ledgerBtcQty,
      deltaQty: params.exchangeBtcQty - params.ledgerBtcQty,
      markPrice: params.btcPrice,
      driftUsd: Number((Math.abs(params.exchangeBtcQty - params.ledgerBtcQty) * params.btcPrice).toFixed(4)),
      exceedsAlarm: Math.abs(params.exchangeBtcQty - params.ledgerBtcQty) * params.btcPrice > alarmThresholdUsd,
    },
    {
      asset: 'GOLD',
      symbol: params.goldSymbol,
      exchangeQty: params.exchangeGoldQty,
      ledgerQty: params.ledgerGoldQty,
      deltaQty: params.exchangeGoldQty - params.ledgerGoldQty,
      markPrice: params.goldPrice,
      driftUsd: Number((Math.abs(params.exchangeGoldQty - params.ledgerGoldQty) * params.goldPrice).toFixed(4)),
      exceedsAlarm: Math.abs(params.exchangeGoldQty - params.ledgerGoldQty) * params.goldPrice > alarmThresholdUsd,
    },
  ];

  const maxDriftUsd = Math.max(...items.map((i) => i.driftUsd));
  const alarmTriggered = items.some((i) => i.exceedsAlarm);
  const status = alarmTriggered ? 'DRIFT_ALARM' : params.isShadow ? 'OK_SHADOW' : 'OK';
  const details = items
    .map(
      (i) =>
        `${i.symbol}: exchange=${i.exchangeQty.toFixed(6)} vs ledger=${i.ledgerQty.toFixed(6)} (drift=$${i.driftUsd.toFixed(2)})`
    )
    .join('; ');

  return {
    status,
    maxDriftUsd: Number(maxDriftUsd.toFixed(4)),
    alarmThresholdUsd,
    alarmTriggered,
    items,
    details,
  };
}

export interface RunOnceOptions {
  nowMs?: number;
  rebalanceDateOverride?: string;
  dryRun?: boolean;
  minClosedCandlesOverride?: number;
  fillPollIntervalMs?: number;
  fillPollMaxAttempts?: number;
}

export interface RunOnceResult {
  outcome:
    | 'ALREADY_EXECUTED'
    | 'EXECUTED'
    | 'NO_OP'
    | 'CAPPED'
    | 'BLOCKED'
    | 'FAILED'
    | 'DRY_RUN';
  rebalanceDate: string;
  mode: K13fConfig['mode'];
  record: K13fRebalanceRecord | null;
  signal: K13fSignalResult | null;
  ordersExecuted: ExecutedSpotOrder[];
  reconcile: ReconcileResult | null;
  summaryText: string;
  warnings: string[];
}

export interface K13fRunnerDeps {
  config: K13fConfig;
  store: K13fSqliteStore;
  client: BybitSpotClient;
  notifier: K13fNotifier;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

/**
 * Isolated K13-F Weekly Spot Rebalance Orchestrator enforcing all 6 Fail-Closed Invariants:
 *   1. Idempotency Lock (`rebalance_date` PRIMARY KEY in `k13f_rebalances`)
 *   2. Sell-Before-Buy Sequence (sell fills confirmed + balance refreshed before buy)
 *   3. UTA Free-Margin Guard (5-slot Isolated Perp reserve + `K13F_MIN_FREE_USDT_PCT` safety buffer)
 *   4. Hard Bybit V5 Spot Parameters (`category="spot"`, `isLeverage=0`, `marketUnit`, precision floor, `<= 0.32 * totalEquity`)
 *   5. Portfolio 25% DD Fail-Closed Guard (`NO_NEW_BUYS` + urgent alarm)
 *   6. Post-Run Reconciler (`> $5` drift alarm between real exchange Spot balances and local ledger)
 */
export class K13fSidecarRunner {
  private readonly config: K13fConfig;
  private readonly store: K13fSqliteStore;
  private readonly client: BybitSpotClient;
  private readonly notifier: K13fNotifier;
  private readonly logger: Pick<Console, 'log' | 'warn' | 'error'>;

  constructor(deps: K13fRunnerDeps) {
    this.config = deps.config;
    this.store = deps.store;
    this.client = deps.client;
    this.notifier = deps.notifier;
    this.logger = deps.logger ?? console;
  }

  private async fetchUtaSnapshot(params: {
    nowMs: number;
    btcSpec: SpotInstrumentSpec;
    goldSpec: SpotInstrumentSpec;
    btcPrice: number;
    goldPrice: number;
    localLedger: LocalSpotLedgerState;
  }): Promise<UtaAccountSnapshot> {
    const { nowMs, btcSpec, goldSpec, btcPrice, goldPrice, localLedger } = params;
    const warnings: string[] = [];

    if (this.config.mode === 'SHADOW' && !this.client.hasCredentials()) {
      const btcVal = localLedger.btcQty * btcPrice;
      const goldVal = localLedger.goldQty * goldPrice;
      const totalEquityUsd = localLedger.shadowUsdtBalance + btcVal + goldVal;
      return {
        fetchedAtMs: nowMs,
        source: 'SHADOW_SIMULATED',
        totalEquityUsd,
        usdtWalletBalance: localLedger.shadowUsdtBalance,
        freeUsdtUsd: localLedger.shadowUsdtBalance,
        usedPerpMarginUsd: 0,
        openPerpCount: 0,
        perpPositionsVerified: true,
        spotBalances: {
          [btcSpec.baseCoin]: {
            walletBalance: localLedger.btcQty,
            locked: 0,
            available: localLedger.btcQty,
            usdValue: btcVal,
          },
          [goldSpec.baseCoin]: {
            walletBalance: localLedger.goldQty,
            locked: 0,
            available: localLedger.goldQty,
            usdValue: goldVal,
          },
        },
        warnings,
      };
    }

    const [wallet, linearPos] = await Promise.all([
      this.client.getUtaWalletBalance(),
      this.client.getOpenLinearPositions(),
    ]);
    if (linearPos.warning) {
      warnings.push(linearPos.warning);
    }

    const btcCoin = wallet.coins.get(btcSpec.baseCoin);
    const goldCoin = wallet.coins.get(goldSpec.baseCoin);
    const spotBalances: UtaAccountSnapshot['spotBalances'] = {
      [btcSpec.baseCoin]: {
        walletBalance: btcCoin?.walletBalance ?? 0,
        locked: btcCoin?.locked ?? 0,
        available: Math.max(0, (btcCoin?.walletBalance ?? 0) - (btcCoin?.locked ?? 0)),
        usdValue: btcCoin?.usdValue ?? (btcCoin?.walletBalance ?? 0) * btcPrice,
      },
      [goldSpec.baseCoin]: {
        walletBalance: goldCoin?.walletBalance ?? 0,
        locked: goldCoin?.locked ?? 0,
        available: Math.max(0, (goldCoin?.walletBalance ?? 0) - (goldCoin?.locked ?? 0)),
        usdValue: goldCoin?.usdValue ?? (goldCoin?.walletBalance ?? 0) * goldPrice,
      },
    };

    if (this.config.mode === 'SHADOW') {
      // In SHADOW with live read-only UTA keys, simulate spot cash deduction against real free USDT
      // so multi-week SHADOW runs accurately model free-margin consumption without placing real orders.
      const simulatedSpotValue = localLedger.btcQty * btcPrice + localLedger.goldQty * goldPrice;
      const effectiveShadowFreeUsdt = Math.max(0, wallet.freeUsdtUsd - simulatedSpotValue);
      return {
        fetchedAtMs: nowMs,
        source: 'EXCHANGE_SHADOW_READONLY',
        totalEquityUsd: wallet.totalEquityUsd,
        usdtWalletBalance: wallet.usdtWalletBalance,
        freeUsdtUsd: effectiveShadowFreeUsdt,
        usedPerpMarginUsd: wallet.usedPerpMarginUsd,
        openPerpCount: linearPos.positions.length,
        perpPositionsVerified: linearPos.verified,
        spotBalances,
        warnings,
      };
    }

    return {
      fetchedAtMs: nowMs,
      source: 'EXCHANGE_LIVE',
      totalEquityUsd: wallet.totalEquityUsd,
      usdtWalletBalance: wallet.usdtWalletBalance,
      freeUsdtUsd: wallet.freeUsdtUsd,
      usedPerpMarginUsd: wallet.usedPerpMarginUsd,
      openPerpCount: linearPos.positions.length,
      perpPositionsVerified: linearPos.verified,
      spotBalances,
      warnings,
    };
  }

  private async executeOrder(params: {
    rebalanceDate: string;
    order: PlannedSpotOrder;
    instrument: SpotInstrumentSpec;
    totalEquityUsd: number;
    seq: number;
    nowMs: number;
    fillPollIntervalMs?: number;
    fillPollMaxAttempts?: number;
  }): Promise<ExecutedSpotOrder> {
    const { rebalanceDate, order, instrument, totalEquityUsd, seq, nowMs } = params;

    // Hard Invariant 4 assertion right before execution boundary!
    assertPreTradeSpotOrderInvariants({ order, totalEquityUsd, instrument });

    const orderLinkId = buildK13fOrderLinkId({
      mode: this.config.mode,
      rebalanceDate,
      side: order.side,
      symbol: order.symbol,
      seq,
    });

    if (this.config.mode === 'SHADOW') {
      // Simulate fill with canonical Unseal C1 cost (24 bps RT = 12 bps one-way fee in USDT)
      const avgPrice = order.referencePrice;
      let filledBaseQty: number;
      let notionalUsd: number;
      if (order.side === 'Buy') {
        const rawBase = order.orderQtyNum / avgPrice;
        filledBaseQty = floorToPrecision(rawBase, instrument.basePrecision);
        notionalUsd = filledBaseQty * avgPrice;
      } else {
        filledBaseQty = order.orderQtyNum;
        notionalUsd = filledBaseQty * avgPrice;
      }
      const feeUsd = notionalUsd * K13F_FROZEN_SPEC.shadowC1OneWayFeeFrac;
      return {
        orderId: `sim-${orderLinkId}`,
        orderLinkId,
        symbol: order.symbol,
        asset: order.asset,
        side: order.side,
        reason: order.reason,
        marketUnit: order.marketUnit,
        isLeverage: 0,
        requestedQty: order.orderQtyStr,
        filledBaseQty,
        avgPrice,
        notionalUsd,
        fee: feeUsd,
        feeCurrency: 'USDT',
        feeUsd,
        filledAtUtc: new Date(nowMs).toISOString(),
        simulated: true,
      };
    }

    // Live / Demo-Live Bybit V5 Spot Market Order
    const created = await this.client.placeSpotMarketOrder({
      symbol: order.symbol,
      side: order.side,
      qty: order.orderQtyStr,
      marketUnit: order.marketUnit,
      orderLinkId,
    });

    const fill = await this.client.waitForSpotOrderFill({
      symbol: order.symbol,
      orderId: created.orderId,
      orderLinkId: created.orderLinkId,
      pollIntervalMs: params.fillPollIntervalMs,
      maxAttempts: params.fillPollMaxAttempts,
    });

    const filledBaseQty = fill.cumExecQty;
    const avgPrice = fill.avgPrice > 0 ? fill.avgPrice : order.referencePrice;
    const notionalUsd = fill.cumExecValue > 0 ? fill.cumExecValue : filledBaseQty * avgPrice;
    const feeCurrency = (fill.feeCurrency || (order.side === 'Buy' ? instrument.baseCoin : 'USDT')).toUpperCase();
    const feeRaw = fill.cumExecFee;
    const feeUsd =
      feeCurrency === 'USDT' || feeCurrency === 'USD'
        ? feeRaw
        : feeCurrency === instrument.baseCoin
          ? feeRaw * avgPrice
          : feeRaw * avgPrice;

    return {
      orderId: fill.orderId || created.orderId,
      orderLinkId: fill.orderLinkId || created.orderLinkId,
      symbol: order.symbol,
      asset: order.asset,
      side: order.side,
      reason: order.reason,
      marketUnit: order.marketUnit,
      isLeverage: 0,
      requestedQty: order.orderQtyStr,
      filledBaseQty,
      avgPrice,
      notionalUsd,
      fee: feeRaw,
      feeCurrency,
      feeUsd,
      filledAtUtc: new Date(fill.updatedTimeMs || nowMs).toISOString(),
      simulated: false,
    };
  }

  private writeStatusFile(
    nowMs: number,
    hwmEquityUsd: number,
    localLedger: LocalSpotLedgerState,
    lastRebalance: K13fRebalanceRecord | null,
    lastReconcile: ReconcileResult | null
  ): void {
    const snapshot: K13fStatusSnapshot = {
      schemaVersion: '1.0',
      sidecar: 'K13-F',
      updatedAtUtc: new Date(nowMs).toISOString(),
      mode: this.config.mode,
      btcSymbol: this.config.btcSymbol,
      goldSymbol: this.config.goldSymbol,
      nextScheduledRunUtc: new Date(computeNextWednesdayRunUtcMs(nowMs)).toISOString(),
      hwmEquityUsd,
      localLedger,
      lastRebalance,
      lastReconcile,
    };
    try {
      writeStatusSnapshotAtomic(this.config.statusJsonPath, snapshot);
    } catch (err) {
      this.logger.warn(
        `[K13-F] Failed to write status JSON ${this.config.statusJsonPath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  public async runOnce(options: RunOnceOptions = {}): Promise<RunOnceResult> {
    const nowMs = options.nowMs ?? Date.now();
    const rebalanceDate = options.rebalanceDateOverride ?? formatUtcDate(nowMs);
    const dryRun = options.dryRun === true;
    const warnings: string[] = [];

    // -------------------------------------------------------------------------
    // INVARIANT 1: Idempotency Lock (1 rebalance per Wednesday date)
    // -------------------------------------------------------------------------
    if (!dryRun) {
      const existing = this.store.getRebalance(rebalanceDate);
      if (existing) {
        const msg = `[K13-F ${this.config.mode}] ${rebalanceDate}: ALREADY_EXECUTED (existing status=${existing.status}, target=${existing.targetAsset} @ ${(existing.targetWeight * 100).toFixed(2)}%)`;
        this.logger.log(msg);
        return {
          outcome: 'ALREADY_EXECUTED',
          rebalanceDate,
          mode: this.config.mode,
          record: existing,
          signal: null,
          ordersExecuted: [],
          reconcile: null,
          summaryText: msg,
          warnings,
        };
      }
    }

    // Double-check LIVE double opt-in at runtime too (defense-in-depth)
    if (this.config.mode === 'LIVE' && !this.config.confirmLive) {
      throw new Error('K13-F LIVE fail-closed: K13F_CONFIRM_LIVE=YES is mandatory.');
    }

    // -------------------------------------------------------------------------
    // Step 1: Fetch 1D Spot Klines (>=100 closed), Instrument Specs & Live Tickers
    // -------------------------------------------------------------------------
    const [btcCandles, goldCandles, btcSpec, goldSpec, btcTicker, goldTicker] = await Promise.all([
      this.client.getSpotDailyKlines(this.config.btcSymbol, 120),
      this.client.getSpotDailyKlines(this.config.goldSymbol, 120),
      this.client.getSpotInstrumentSpec(this.config.btcSymbol),
      this.client.getSpotInstrumentSpec(this.config.goldSymbol),
      this.client.getSpotTicker(this.config.btcSymbol),
      this.client.getSpotTicker(this.config.goldSymbol),
    ]);

    const signal = evaluateK13fSignal({
      btcSymbol: this.config.btcSymbol,
      goldSymbol: this.config.goldSymbol,
      btcCandles,
      goldCandles,
      nowMs,
      rebalanceDate,
      minClosedCandles: options.minClosedCandlesOverride,
    });

    const localLedger = this.store.getLocalLedger(this.config.mode, this.config.shadowEquityUsd);
    const prevHwm = this.store.getHwmEquityUsd(this.config.mode);

    if (!signal.ok) {
      const blockReason = `${signal.blockReason}: ${signal.details}`;
      const blockedRecord: K13fRebalanceRecord = {
        rebalanceDate,
        mode: this.config.mode,
        executedAtUtc: new Date(nowMs).toISOString(),
        btcSymbol: this.config.btcSymbol,
        goldSymbol: this.config.goldSymbol,
        btcMom: null,
        goldMom: null,
        btcRv12w: null,
        goldRv12w: null,
        rv12w: null,
        targetAsset: 'CASH',
        targetWeight: 0,
        utaEquity: prevHwm ?? this.config.shadowEquityUsd,
        hwmEquity: prevHwm ?? this.config.shadowEquityUsd,
        drawdownPct: 0,
        freeUsdt: 0,
        reservedUsdt: 0,
        status: 'BLOCKED',
        blockReason,
        reconcileStatus: 'SKIPPED',
        reconcileMaxDriftUsd: null,
        summaryJson: JSON.stringify({ signal }),
      };

      const summaryText = formatWednesdaySummary({
        record: blockedRecord,
        orders: [],
        reconcile: null,
        notes: [blockReason],
      });

      if (!dryRun) {
        this.store.tryClaimRebalanceLock(blockedRecord);
        this.writeStatusFile(nowMs, blockedRecord.hwmEquity, localLedger, blockedRecord, null);
        await this.notifier.send({
          title: `K13-F ${this.config.mode} BLOCKED (${rebalanceDate})`,
          body: summaryText,
          priority: 'high',
          tags: ['warning'],
          payload: { record: blockedRecord },
        });
      }
      this.logger.warn(summaryText);
      return {
        outcome: dryRun ? 'DRY_RUN' : 'BLOCKED',
        rebalanceDate,
        mode: this.config.mode,
        record: blockedRecord,
        signal,
        ordersExecuted: [],
        reconcile: null,
        summaryText,
        warnings: [blockReason],
      };
    }

    // -------------------------------------------------------------------------
    // Step 2: Fetch UTA Balance & Open Perp Positions + Evaluate 25% DD Guard
    // -------------------------------------------------------------------------
    const uta = await this.fetchUtaSnapshot({
      nowMs,
      btcSpec,
      goldSpec,
      btcPrice: btcTicker.lastPrice,
      goldPrice: goldTicker.lastPrice,
      localLedger,
    });
    warnings.push(...uta.warnings);

    const ddEval = evaluatePortfolioDrawdownGuard({
      totalEquityUsd: uta.totalEquityUsd,
      previousHwmEquityUsd: prevHwm,
    });

    if (!dryRun && ddEval.updatedHwmEquityUsd > 0) {
      this.store.setHwmEquityUsd(this.config.mode, ddEval.updatedHwmEquityUsd, new Date(nowMs).toISOString());
    }

    if (ddEval.ddBreachedNoNewBuys) {
      const ddWarn = `PORTFOLIO_DD_25PCT_NO_NEW_BUYS: UTA equity $${uta.totalEquityUsd.toFixed(2)} vs HWM $${ddEval.updatedHwmEquityUsd.toFixed(2)} (DD=${ddEval.drawdownPct.toFixed(2)}% >= ${ddEval.maxDdPct.toFixed(2)}%)`;
      warnings.push(ddWarn);
      if (!dryRun) {
        await this.notifier.send({
          title: `K13-F ${this.config.mode} 25% DD GUARD TRIGGERED`,
          body: ddWarn,
          priority: 'urgent',
          tags: ['rotating_light'],
          payload: { rebalanceDate, ddEval },
        });
      }
    }

    // Determine authoritative holdings used for rebalance planning:
    // - SHADOW uses local shadow ledger
    // - DEMO_LIVE / LIVE uses live Bybit Spot available balances
    const currentBtcQty =
      this.config.mode === 'SHADOW'
        ? localLedger.btcQty
        : (uta.spotBalances[btcSpec.baseCoin]?.available ?? 0);
    const currentGoldQty =
      this.config.mode === 'SHADOW'
        ? localLedger.goldQty
        : (uta.spotBalances[goldSpec.baseCoin]?.available ?? 0);

    // Sync local ledger baseline on first live/demo run ONLY if no prior rebalances exist and holdings are 0
    const nextLedger: LocalSpotLedgerState = {
      btcQty: localLedger.btcQty,
      goldQty: localLedger.goldQty,
      shadowUsdtBalance: localLedger.shadowUsdtBalance,
      updatedAtUtc: new Date(nowMs).toISOString(),
    };

    const holdingsBefore: HoldingSnapshot[] = [
      {
        asset: 'BTC',
        symbol: this.config.btcSymbol,
        availableQty: currentBtcQty,
        price: btcTicker.lastPrice,
        instrument: btcSpec,
      },
      {
        asset: 'GOLD',
        symbol: this.config.goldSymbol,
        availableQty: currentGoldQty,
        price: goldTicker.lastPrice,
        instrument: goldSpec,
      },
    ];

    const hadOtherAssetBeforeSwitch =
      (signal.targetAsset === 'BTC' && currentGoldQty * goldTicker.lastPrice >= resolveEffectiveMinOrderUsdt(goldSpec)) ||
      (signal.targetAsset === 'GOLD' && currentBtcQty * btcTicker.lastPrice >= resolveEffectiveMinOrderUsdt(btcSpec));

    // Pre-compute baseline UTA reserve for logging/persistence
    const baselineMarginEval = evaluateUtaFreeMarginGuard({
      totalEquityUsd: uta.totalEquityUsd,
      freeUsdtUsd: uta.freeUsdtUsd,
      desiredBuyNotionalUsd: 0,
      minOrderUsdt: K13F_FROZEN_SPEC.minOrderUsdtFloor,
      openPerpCount: uta.openPerpCount,
      perpPositionsVerified: uta.perpPositionsVerified,
      globalPerpSlots: this.config.globalPerpSlots,
      perpRiskPct: this.config.perpRiskPct,
      minFreeUsdtPct: this.config.minFreeUsdtPct,
    });

    const initialRecord: K13fRebalanceRecord = {
      rebalanceDate,
      mode: this.config.mode,
      executedAtUtc: new Date(nowMs).toISOString(),
      btcSymbol: this.config.btcSymbol,
      goldSymbol: this.config.goldSymbol,
      btcMom: signal.btc.momentum,
      goldMom: signal.gold.momentum,
      btcRv12w: signal.btc.rv12wAnn,
      goldRv12w: signal.gold.rv12wAnn,
      rv12w: signal.selectedRv12wAnn,
      targetAsset: signal.targetAsset,
      targetWeight: signal.targetWeight,
      utaEquity: uta.totalEquityUsd,
      hwmEquity: ddEval.updatedHwmEquityUsd,
      drawdownPct: ddEval.drawdownPct,
      freeUsdt: uta.freeUsdtUsd,
      reservedUsdt: baselineMarginEval.totalRequiredFreeUsdtUsd,
      status: 'IN_PROGRESS',
      blockReason: null,
      reconcileStatus: null,
      reconcileMaxDriftUsd: null,
      summaryJson: null,
    };

    if (!dryRun) {
      const claimed = this.store.tryClaimRebalanceLock(initialRecord);
      if (!claimed) {
        const raced = this.store.getRebalance(rebalanceDate);
        return {
          outcome: 'ALREADY_EXECUTED',
          rebalanceDate,
          mode: this.config.mode,
          record: raced,
          signal,
          ordersExecuted: [],
          reconcile: null,
          summaryText: `[K13-F ${this.config.mode}] ${rebalanceDate}: ALREADY_EXECUTED (concurrent lock)`,
          warnings,
        };
      }
    }

    const ordersExecuted: ExecutedSpotOrder[] = [];
    const blockReasons: string[] = [];
    let status: K13fRebalanceStatus = 'NO_OP';
    let postSellFreeUsdt = uta.freeUsdtUsd;
    let finalReservedUsdt = baselineMarginEval.totalRequiredFreeUsdtUsd;
    let orderSeq = 1;

    try {
      // -----------------------------------------------------------------------
      // INVARIANT 2 — PHASE A: SELLS FIRST (await fill & settle before any Buy!)
      // -----------------------------------------------------------------------
      const sellPlan = planSellOrders({
        targetAsset: signal.targetAsset,
        targetWeight: signal.targetWeight,
        totalEquityUsd: uta.totalEquityUsd,
        holdings: holdingsBefore,
      });
      warnings.push(...sellPlan.skippedDustNotes);

      for (const sellOrder of sellPlan.sellOrders) {
        const spec = sellOrder.asset === 'BTC' ? btcSpec : goldSpec;
        if (dryRun) {
          warnings.push(
            `[DRY-RUN] Would SELL ${sellOrder.symbol} [${sellOrder.reason}] qty=${sellOrder.orderQtyStr} (marketUnit=${sellOrder.marketUnit}, isLeverage=0, ~$${sellOrder.estimatedNotionalUsd.toFixed(2)})`
          );
          postSellFreeUsdt += sellOrder.estimatedNotionalUsd;
          continue;
        }

        const exec = await this.executeOrder({
          rebalanceDate,
          order: sellOrder,
          instrument: spec,
          totalEquityUsd: uta.totalEquityUsd,
          seq: orderSeq++,
          nowMs,
          fillPollIntervalMs: options.fillPollIntervalMs,
          fillPollMaxAttempts: options.fillPollMaxAttempts,
        });
        ordersExecuted.push(exec);

        const { netBaseQtyDelta } = this.store.recordExecutedOrderAndTax({
          rebalanceDate,
          mode: this.config.mode,
          order: exec,
          baseCoin: spec.baseCoin,
        });

        if (sellOrder.asset === 'BTC') {
          nextLedger.btcQty = Math.max(0, nextLedger.btcQty + netBaseQtyDelta);
          if (nextLedger.btcQty < 1e-12) nextLedger.btcQty = 0;
        } else {
          nextLedger.goldQty = Math.max(0, nextLedger.goldQty + netBaseQtyDelta);
          if (nextLedger.goldQty < 1e-12) nextLedger.goldQty = 0;
        }

        if (this.config.mode === 'SHADOW') {
          const netProceeds = Math.max(0, exec.notionalUsd - exec.feeUsd);
          nextLedger.shadowUsdtBalance += netProceeds;
          postSellFreeUsdt += netProceeds;
        }
        this.store.setLocalLedger(this.config.mode, nextLedger);
      }

      // Refresh live UTA free USDT after real Sell fills settled (Invariant 2)
      let livePostSellBtcQty = currentBtcQty;
      let livePostSellGoldQty = currentGoldQty;
      if (!dryRun && sellPlan.sellOrders.length > 0 && this.config.mode !== 'SHADOW') {
        const refreshed = await this.client.getUtaWalletBalance();
        postSellFreeUsdt = refreshed.freeUsdtUsd;
        const btcC = refreshed.coins.get(btcSpec.baseCoin);
        const goldC = refreshed.coins.get(goldSpec.baseCoin);
        livePostSellBtcQty = Math.max(0, (btcC?.walletBalance ?? 0) - (btcC?.locked ?? 0));
        livePostSellGoldQty = Math.max(0, (goldC?.walletBalance ?? 0) - (goldC?.locked ?? 0));
      }

      // -----------------------------------------------------------------------
      // INVARIANT 2/3/4/5 — PHASE B: BUY SECOND (gated by 25% DD & UTA Free-Margin Guard)
      // -----------------------------------------------------------------------
      const targetHolding: HoldingSnapshot | null =
        signal.targetAsset === 'BTC'
          ? {
              asset: 'BTC',
              symbol: this.config.btcSymbol,
              availableQty: this.config.mode === 'SHADOW' ? nextLedger.btcQty : livePostSellBtcQty,
              price: btcTicker.lastPrice,
              instrument: btcSpec,
            }
          : signal.targetAsset === 'GOLD'
            ? {
                asset: 'GOLD',
                symbol: this.config.goldSymbol,
                availableQty: this.config.mode === 'SHADOW' ? nextLedger.goldQty : livePostSellGoldQty,
                price: goldTicker.lastPrice,
                instrument: goldSpec,
              }
            : null;

      // Determine unconstrained desired Buy delta first
      const rawBuyCheck = planBuyOrder({
        targetAsset: signal.targetAsset,
        targetWeight: signal.targetWeight,
        totalEquityUsd: uta.totalEquityUsd,
        targetHolding,
        hadOtherAssetBeforeSwitch,
      });

      if (rawBuyCheck.desiredBuyNotionalUsd > 0 && targetHolding) {
        const minOrderUsdt = resolveEffectiveMinOrderUsdt(targetHolding.instrument);

        if (rawBuyCheck.desiredBuyNotionalUsd < minOrderUsdt) {
          if (rawBuyCheck.skippedReason) warnings.push(rawBuyCheck.skippedReason);
        } else if (ddEval.ddBreachedNoNewBuys) {
          blockReasons.push(
            `PORTFOLIO_DD_25PCT_NO_NEW_BUYS: DD=${ddEval.drawdownPct.toFixed(2)}% >= ${ddEval.maxDdPct.toFixed(2)}%`
          );
          status = ordersExecuted.length > 0 ? 'EXECUTED' : 'BLOCKED';
        } else {
          // Invariant 3: UTA Free-Margin Guard (5 perp slots + 35% safety reserve)
          const marginEval = evaluateUtaFreeMarginGuard({
            totalEquityUsd: uta.totalEquityUsd,
            freeUsdtUsd: postSellFreeUsdt,
            desiredBuyNotionalUsd: rawBuyCheck.desiredBuyNotionalUsd,
            minOrderUsdt,
            openPerpCount: uta.openPerpCount,
            perpPositionsVerified: uta.perpPositionsVerified,
            globalPerpSlots: this.config.globalPerpSlots,
            perpRiskPct: this.config.perpRiskPct,
            minFreeUsdtPct: this.config.minFreeUsdtPct,
          });
          finalReservedUsdt = marginEval.totalRequiredFreeUsdtUsd;

          if (marginEval.blocked) {
            if (marginEval.blockReason) blockReasons.push(marginEval.blockReason);
            status = ordersExecuted.length > 0 ? 'CAPPED' : 'BLOCKED';
          } else {
            if (marginEval.capped && marginEval.blockReason) {
              blockReasons.push(marginEval.blockReason);
            }

            const finalBuyPlan = planBuyOrder({
              targetAsset: signal.targetAsset,
              targetWeight: signal.targetWeight,
              totalEquityUsd: uta.totalEquityUsd,
              targetHolding,
              approvedNotionalUsdOverride: marginEval.approvedBuyNotionalUsd,
              hadOtherAssetBeforeSwitch,
            });

            if (!finalBuyPlan.buyOrder) {
              if (finalBuyPlan.skippedReason) warnings.push(finalBuyPlan.skippedReason);
            } else if (dryRun) {
              warnings.push(
                `[DRY-RUN] Would BUY ${finalBuyPlan.buyOrder.symbol} [${finalBuyPlan.buyOrder.reason}] qty=${finalBuyPlan.buyOrder.orderQtyStr} USDT (marketUnit=${finalBuyPlan.buyOrder.marketUnit}, isLeverage=0)`
              );
            } else {
              const exec = await this.executeOrder({
                rebalanceDate,
                order: finalBuyPlan.buyOrder,
                instrument: targetHolding.instrument,
                totalEquityUsd: uta.totalEquityUsd,
                seq: orderSeq++,
                nowMs,
                fillPollIntervalMs: options.fillPollIntervalMs,
                fillPollMaxAttempts: options.fillPollMaxAttempts,
              });
              ordersExecuted.push(exec);

              const { netBaseQtyDelta } = this.store.recordExecutedOrderAndTax({
                rebalanceDate,
                mode: this.config.mode,
                order: exec,
                baseCoin: targetHolding.instrument.baseCoin,
              });

              if (finalBuyPlan.buyOrder.asset === 'BTC') {
                nextLedger.btcQty += netBaseQtyDelta;
              } else {
                nextLedger.goldQty += netBaseQtyDelta;
              }

              if (this.config.mode === 'SHADOW') {
                const cashOutflow = exec.notionalUsd + exec.feeUsd;
                nextLedger.shadowUsdtBalance = Math.max(0, nextLedger.shadowUsdtBalance - cashOutflow);
                postSellFreeUsdt = Math.max(0, postSellFreeUsdt - cashOutflow);
              }
              this.store.setLocalLedger(this.config.mode, nextLedger);

              status = marginEval.capped ? 'CAPPED' : 'EXECUTED';
            }
          }
        }
      }

      if (status === 'NO_OP' && ordersExecuted.length > 0) {
        status = 'EXECUTED';
      }

      // -----------------------------------------------------------------------
      // INVARIANT 6: Post-Run Reconciler (real exchange Spot balance vs local ledger)
      // -----------------------------------------------------------------------
      let reconcile: ReconcileResult | null = null;
      if (!dryRun) {
        if (this.config.mode === 'SHADOW') {
          const openLots = this.store.getOpenTaxLots('SHADOW');
          const lotBtcQty = openLots
            .filter((l) => l.asset === btcSpec.baseCoin)
            .reduce((acc, l) => acc + l.remainingQty, 0);
          const lotGoldQty = openLots
            .filter((l) => l.asset === goldSpec.baseCoin)
            .reduce((acc, l) => acc + l.remainingQty, 0);
          reconcile = reconcileSpotHoldings({
            btcSymbol: this.config.btcSymbol,
            goldSymbol: this.config.goldSymbol,
            btcPrice: btcTicker.lastPrice,
            goldPrice: goldTicker.lastPrice,
            exchangeBtcQty: lotBtcQty,
            exchangeGoldQty: lotGoldQty,
            ledgerBtcQty: nextLedger.btcQty,
            ledgerGoldQty: nextLedger.goldQty,
            isShadow: true,
          });
        } else {
          const postWallet = await this.client.getUtaWalletBalance();
          postSellFreeUsdt = postWallet.freeUsdtUsd;
          const exBtcQty = postWallet.coins.get(btcSpec.baseCoin)?.walletBalance ?? 0;
          const exGoldQty = postWallet.coins.get(goldSpec.baseCoin)?.walletBalance ?? 0;
          reconcile = reconcileSpotHoldings({
            btcSymbol: this.config.btcSymbol,
            goldSymbol: this.config.goldSymbol,
            btcPrice: btcTicker.lastPrice,
            goldPrice: goldTicker.lastPrice,
            exchangeBtcQty: exBtcQty,
            exchangeGoldQty: exGoldQty,
            ledgerBtcQty: nextLedger.btcQty,
            ledgerGoldQty: nextLedger.goldQty,
            isShadow: false,
          });
        }

        if (reconcile.alarmTriggered) {
          const driftMsg = `K13-F RECONCILER DRIFT ALARM (>${reconcile.alarmThresholdUsd} USD): ${reconcile.details}`;
          warnings.push(driftMsg);
          await this.notifier.send({
            title: `K13-F ${this.config.mode} RECONCILER DRIFT ALARM`,
            body: driftMsg,
            priority: 'urgent',
            tags: ['rotating_light'],
            payload: { rebalanceDate, reconcile },
          });
        }
      }

      const finalBlockReason = blockReasons.length > 0 ? blockReasons.join(' | ') : null;
      const finalRecord: K13fRebalanceRecord = {
        ...initialRecord,
        freeUsdt: postSellFreeUsdt,
        reservedUsdt: finalReservedUsdt,
        status: dryRun ? 'NO_OP' : status,
        blockReason: finalBlockReason,
        reconcileStatus: reconcile?.status ?? 'SKIPPED',
        reconcileMaxDriftUsd: reconcile?.maxDriftUsd ?? null,
        summaryJson: JSON.stringify({
          signal,
          ordersExecuted,
          reconcile,
          warnings,
        }),
      };

      const summaryText = formatWednesdaySummary({
        record: finalRecord,
        orders: ordersExecuted,
        reconcile,
        notes: warnings,
      });

      if (!dryRun) {
        this.store.finalizeRebalance({
          rebalanceDate,
          status,
          blockReason: finalBlockReason,
          freeUsdt: postSellFreeUsdt,
          reservedUsdt: finalReservedUsdt,
          reconcileStatus: reconcile?.status ?? null,
          reconcileMaxDriftUsd: reconcile?.maxDriftUsd ?? null,
          summaryJson: finalRecord.summaryJson,
        });
        this.writeStatusFile(nowMs, ddEval.updatedHwmEquityUsd, nextLedger, finalRecord, reconcile);
        await this.notifier.send({
          title: `K13-F ${this.config.mode} ${rebalanceDate}: ${finalRecord.targetAsset} ${(finalRecord.targetWeight * 100).toFixed(1)}% (${finalRecord.status})`,
          body: summaryText,
          priority:
            finalRecord.status === 'BLOCKED' || reconcile?.alarmTriggered ? 'high' : 'default',
          tags: [finalRecord.status === 'BLOCKED' ? 'warning' : 'chart_with_upwards_trend'],
          payload: { record: finalRecord, ordersExecuted, reconcile },
        });
      }

      this.logger.log(summaryText);
      return {
        outcome: dryRun ? 'DRY_RUN' : status,
        rebalanceDate,
        mode: this.config.mode,
        record: finalRecord,
        signal,
        ordersExecuted,
        reconcile,
        summaryText,
        warnings,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      warnings.push(`EXECUTION_ERROR: ${errMsg}`);
      if (!dryRun) {
        this.store.finalizeRebalance({
          rebalanceDate,
          status: 'FAILED',
          blockReason: `EXECUTION_ERROR: ${errMsg}`,
          freeUsdt: postSellFreeUsdt,
          reservedUsdt: finalReservedUsdt,
          reconcileStatus: 'SKIPPED',
          reconcileMaxDriftUsd: null,
          summaryJson: JSON.stringify({ error: errMsg, ordersExecuted, warnings }),
        });
        const failedRecord = this.store.getRebalance(rebalanceDate);
        this.writeStatusFile(nowMs, ddEval.updatedHwmEquityUsd, nextLedger, failedRecord, null);
        await this.notifier.send({
          title: `K13-F ${this.config.mode} FAILED (${rebalanceDate})`,
          body: `Rebalance aborted fail-closed: ${errMsg}`,
          priority: 'urgent',
          tags: ['rotating_light'],
          payload: { rebalanceDate, error: errMsg, ordersExecuted },
        });
      }
      this.logger.error(`[K13-F ${this.config.mode}] Rebalance FAILED on ${rebalanceDate}: ${errMsg}`);
      return {
        outcome: 'FAILED',
        rebalanceDate,
        mode: this.config.mode,
        record: this.store.getRebalance(rebalanceDate),
        signal,
        ordersExecuted,
        reconcile: null,
        summaryText: `[K13-F ${this.config.mode}] FAILED (${rebalanceDate}): ${errMsg}`,
        warnings,
      };
    }
  }
}
