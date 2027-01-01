/**
 * Apex v8.0-LEAN — Isolated K13-F Spot Sidecar Types & Frozen K=13 Constants
 *
 * Strictly frozen per the 6-year Lockbox Unseal (`K = 13`):
 *   - 30% 1x Spot pot (`BTCUSDT / XAUTUSDT / USDT`)
 *   - Weekly Wednesday 00:02 UTC execution on strictly closed 00:00 UTC 1D candles
 *   - 4W / 8W / 12W (28d / 56d / 84d) equal-weighted return composite > 0%
 *   - 20% annualized 12W realized-vol cap (simple daily returns c_t/c_{t-1}-1, ddof=1, sqrt(365))
 *   - Zero post-unseal parameter tuning
 */

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;

export const K13F_FROZEN_SPEC = {
  trialId: 'K13_F',
  kIndex: 13,
  potWeight: 0.3,
  volCapAnn: 0.2,
  returnWindowsDays: [28, 56, 84] as const,
  volWindowDays: 84,
  annualizationFactor: Math.sqrt(365),
  /** JavaScript Date.getUTCDay(): 3 === Wednesday */
  rebalanceWeekdayUtc: 3,
  rebalanceUtcHour: 0,
  rebalanceUtcMinute: 2,
  minClosedDailyCandles: 100,
  maxCandleAgeHours: 26,
  minOrderUsdtFloor: 5.0,
  preTradeMaxNotionalEquityFrac: 0.32,
  maxPortfolioDdPct: 25.0,
  reconcilerDriftAlarmUsd: 5.0,
  shadowC1RoundTripBps: 24.0,
  shadowC1OneWayFeeFrac: 0.0012, // 12 bps per leg = 24 bps RT
  worstCasePerpSlPct: 1.0,
  perpMaxLeverage: 10,
  perpRoundTripFeeReserveFrac: 0.0015, // matches safetyKernel.ts:250
} as const;

export type K13fMode = 'SHADOW' | 'DEMO_LIVE' | 'LIVE';

export type K13fTargetAsset = 'BTC' | 'GOLD' | 'CASH';

export type K13fOrderSide = 'Buy' | 'Sell';

export type K13fMarketUnit = 'quoteCoin' | 'baseCoin';

export type K13fOrderReason = 'ASSET_SWITCH' | 'VOL_CAP_TRIM' | 'VOL_CAP_ADD' | 'CASH_EXIT';

export type K13fRebalanceStatus =
  | 'IN_PROGRESS'
  | 'EXECUTED'
  | 'NO_OP'
  | 'CAPPED'
  | 'BLOCKED'
  | 'FAILED';

export type K13fReconcileStatus =
  | 'OK'
  | 'OK_SHADOW'
  | 'DRIFT_ALARM'
  | 'SKIPPED';

export interface K13fConfig {
  mode: K13fMode;
  confirmLive: boolean;
  btcSymbol: string;
  goldSymbol: string;
  bybitBaseUrl: string;
  bybitApiKey: string;
  bybitApiSecret: string;
  usingShadowReadOnlyFallbackKey: boolean;
  sqliteDbPath: string;
  statusJsonPath: string;
  minFreeUsdtPct: number;
  globalPerpSlots: number;
  perpRiskPct: number;
  shadowEquityUsd: number;
  ntfyTopic: string;
  ntfyBaseUrl: string;
  webhookUrl: string;
  catchUpWindowMinutes: number;
}

export interface DailySpotCandle {
  openTimeMs: number;
  closeTimeMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  turnover?: number;
}

export interface SpotInstrumentSpec {
  symbol: string;
  baseCoin: string;
  quoteCoin: string;
  status: string;
  basePrecision: number;
  quotePrecision: number;
  minOrderQty: number;
  maxOrderQty: number;
  minOrderAmt: number;
  maxOrderAmt: number;
  tickSize: number;
}

export interface SpotTickerPrice {
  symbol: string;
  bid1Price: number;
  ask1Price: number;
  lastPrice: number;
}

export interface UtaCoinBalance {
  coin: string;
  walletBalance: number;
  equity: number;
  usdValue: number;
  availableToWithdraw: number | null;
  locked: number;
  totalPositionIM: number;
  totalOrderIM: number;
  bonus: number;
}

export interface UtaLinearPositionSummary {
  symbol: string;
  side: string;
  size: number;
  positionIM: number;
  unrealisedPnl: number;
}

export interface UtaAccountSnapshot {
  fetchedAtMs: number;
  source: 'EXCHANGE_LIVE' | 'EXCHANGE_SHADOW_READONLY' | 'SHADOW_SIMULATED';
  totalEquityUsd: number;
  usdtWalletBalance: number;
  freeUsdtUsd: number;
  usedPerpMarginUsd: number;
  openPerpCount: number;
  perpPositionsVerified: boolean;
  spotBalances: Record<string, { walletBalance: number; locked: number; available: number; usdValue: number }>;
  warnings: string[];
}

export interface K13fAssetMetrics {
  symbol: string;
  latestCloseTimeMs: number;
  latestClosePrice: number;
  ret28d: number;
  ret56d: number;
  ret84d: number;
  momentum: number;
  rv12wAnn: number;
  closedCandleCount: number;
}

export type K13fSignalResult =
  | {
      ok: true;
      rebalanceDate: string;
      decisionTsMs: number;
      btc: K13fAssetMetrics;
      gold: K13fAssetMetrics;
      targetAsset: K13fTargetAsset;
      targetSymbol: string | null;
      selectedMomentum: number | null;
      selectedRv12wAnn: number | null;
      sleeveScale: number;
      targetWeight: number;
    }
  | {
      ok: false;
      rebalanceDate: string;
      decisionTsMs: number;
      blockReason: string;
      details: string;
    };

export interface UtaFreeMarginEvaluation {
  totalEquityUsd: number;
  freeUsdtUsd: number;
  openPerpCount: number;
  remainingPerpSlots: number;
  worstCasePerpSlotMarginUsd: number;
  remainingPerpSlotsReserveUsd: number;
  safetyReserveUsd: number;
  totalRequiredFreeUsdtUsd: number;
  maxSpendableForSpotUsd: number;
  capped: boolean;
  blocked: boolean;
  approvedBuyNotionalUsd: number;
  blockReason: string | null;
}

export interface PortfolioDrawdownEvaluation {
  totalEquityUsd: number;
  previousHwmEquityUsd: number;
  updatedHwmEquityUsd: number;
  drawdownPct: number;
  maxDdPct: number;
  ddBreachedNoNewBuys: boolean;
}

export interface PlannedSpotOrder {
  symbol: string;
  asset: 'BTC' | 'GOLD';
  side: K13fOrderSide;
  reason: K13fOrderReason;
  marketUnit: K13fMarketUnit;
  isLeverage: 0;
  /** Formatted string sent to Bybit `qty` field (USDT for Buy/quoteCoin, base asset for Sell/baseCoin). */
  orderQtyStr: string;
  orderQtyNum: number;
  estimatedNotionalUsd: number;
  referencePrice: number;
  fullExit: boolean;
}

export interface ExecutedSpotOrder {
  orderId: string;
  orderLinkId: string;
  symbol: string;
  asset: 'BTC' | 'GOLD';
  side: K13fOrderSide;
  reason: K13fOrderReason;
  marketUnit: K13fMarketUnit;
  isLeverage: 0;
  requestedQty: string;
  filledBaseQty: number;
  avgPrice: number;
  notionalUsd: number;
  fee: number;
  feeCurrency: string;
  feeUsd: number;
  filledAtUtc: string;
  simulated: boolean;
}

export interface K13fRebalanceRecord {
  rebalanceDate: string;
  mode: K13fMode;
  executedAtUtc: string;
  btcSymbol: string;
  goldSymbol: string;
  btcMom: number | null;
  goldMom: number | null;
  btcRv12w: number | null;
  goldRv12w: number | null;
  rv12w: number | null;
  targetAsset: K13fTargetAsset;
  targetWeight: number;
  utaEquity: number;
  hwmEquity: number;
  drawdownPct: number;
  freeUsdt: number;
  reservedUsdt: number;
  status: K13fRebalanceStatus;
  blockReason: string | null;
  reconcileStatus: K13fReconcileStatus | null;
  reconcileMaxDriftUsd: number | null;
  summaryJson: string | null;
}

export interface K13fTaxLedgerEntry {
  id?: number;
  rebalanceDate: string;
  mode: K13fMode;
  orderId: string;
  eventType: 'ACQUISITION' | 'DISPOSAL';
  asset: string;
  symbol: string;
  reason: K13fOrderReason;
  qty: number;
  unitPriceUsd: number;
  grossProceedsOrCostUsd: number;
  feeUsd: number;
  feeRaw: number;
  feeCurrency: string;
  acquiredAtUtc: string;
  disposedAtUtc: string | null;
  holdingDays: number | null;
  taxableEstg23: boolean;
  fifoCostBasisUsd: number | null;
  realizedGainLossUsd: number | null;
  createdAtUtc: string;
}

export interface LocalSpotLedgerState {
  btcQty: number;
  goldQty: number;
  shadowUsdtBalance: number;
  updatedAtUtc: string;
}

export interface ReconcileDriftItem {
  asset: 'BTC' | 'GOLD';
  symbol: string;
  exchangeQty: number;
  ledgerQty: number;
  deltaQty: number;
  markPrice: number;
  driftUsd: number;
  exceedsAlarm: boolean;
}

export interface ReconcileResult {
  status: K13fReconcileStatus;
  maxDriftUsd: number;
  alarmThresholdUsd: number;
  alarmTriggered: boolean;
  items: ReconcileDriftItem[];
  details: string;
}

export interface K13fStatusSnapshot {
  schemaVersion: '1.0';
  sidecar: 'K13-F';
  updatedAtUtc: string;
  mode: K13fMode;
  btcSymbol: string;
  goldSymbol: string;
  nextScheduledRunUtc: string;
  hwmEquityUsd: number;
  localLedger: LocalSpotLedgerState;
  lastRebalance: K13fRebalanceRecord | null;
  lastReconcile: ReconcileResult | null;
}
