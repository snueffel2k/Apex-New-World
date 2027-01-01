export interface OhlcvBar {
  open_time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Optional quote turnover in USDT (Bybit V5 kline row[6]). Required for cross-symbol liquidity ranking. */
  turnover?: number;
}

export type SignalDirection = 'LONG' | 'SHORT';
export type HtfTrendState = 'BULL' | 'BEAR' | 'NEUTRAL';
export type SleeveId = 'E1_PURE' | 'S4B_XSEC';
export type SetupNameV7 = 'H-BULL' | 'H-BEAR' | 'S4B-LONG' | 'S4B-SHORT';
export type BreadthMode = 'ALL40_40PCT' | 'MAJ10_50PCT';
export type ExecutionMode = 'SHADOW' | 'AUTO_LIVE';
export type EntryOrderType = 'IOC_LIMIT' | 'POST_ONLY';
export type ChandelierMode = 'BAR_1H_MARK' | 'BYBIT_LASTPRICE_TICK';
export type CppiMode = 'OFF' | 'STD';
export type EquitySource = 'USDT_COIN_EQUITY' | 'UTA_TOTAL_EQUITY';

export interface PureSignalV7 {
  id: string;
  sleeve?: SleeveId;
  symbol: string;
  action: SignalDirection;
  setupName: SetupNameV7;
  entryTsMs: number;
  signalBarIndex: number;
  pivotBarIndex: number;
  entryPrice: number;
  swing16SlPrice: number;
  slDistPct: number;
  rawSlPrice: number;
  atr14: number;
  wt1: number;
  wt2: number;
  htfTrend: HtfTrendState;
  htfAdx: number;
  adx14: number;
  divBars: number;
  londonBlocked: boolean;
  volume30dUsd: number;
  passesE1Pure: boolean;
  rejectReasons: string[];
  xsecScore?: number;
  fundingRateBps?: number;
  limitTtlMsOverride?: number;
  timeStopHoursOverride?: number;
  trailROverride?: number;
  activationROverride?: number;
}

export interface SymbolBreadthStatus {
  symbol: string;
  isMaj10: boolean;
  close: number;
  ema480: number;
  aboveEma480: boolean;
  barOpenTimeMs: number;
}

export interface BreadthSnapshot {
  timestampMs: number;
  mode: BreadthMode;
  all40BullCount: number;
  all40TotalCount: number;
  all40BullShare: number;
  maj10BullCount: number;
  maj10TotalCount: number;
  maj10BullShare: number;
  longAlignedAll40: number;
  shortAlignedAll40: number;
  longAlignedMaj10: number;
  shortAlignedMaj10: number;
  passesLongAll40: boolean;
  passesShortAll40: boolean;
  passesLongMaj10: boolean;
  passesShortMaj10: boolean;
  marketVolRatio24v30d?: number;
  inverseVolMultiplier?: number;
  symbols: SymbolBreadthStatus[];
}

export type MacroEventType = 'CPI' | 'FOMC' | 'NFP';

export interface MacroEventEntry {
  id: string;
  type: MacroEventType;
  label: string;
  timestampMs: number;
}

export type BybitEnvironment = 'MAINNET' | 'TESTNET' | 'DEMO';

export interface MacroStandDownStatus {
  active: boolean;
  reason: string;
  currentEvent: MacroEventEntry | null;
  nextEvent: MacroEventEntry | null;
  windowStartMs: number | null;
  windowEndMs: number | null;
  scheduleExpiringSoon?: boolean;
  scheduleExpired?: boolean;
}

export interface BybitInstrumentSpec {
  symbol: string;
  minQty: number;
  qtyStep: number;
  tickSize?: number;
  minNotionalUsd: number;
  maxLeverage?: number;
  fundingIntervalMin?: number;
  contractStatus?: string;
  isPreListing?: boolean;
  /** Unix ms delisting/delivery timestamp from Bybit V5 (`"0"` normalized to undefined). */
  deliveryTimeMs?: number;
}

export type OrderStatus =
  | 'PENDING_LIMIT'
  | 'FILLED'
  | 'CANCELLED'
  | 'REJECTED'
  | 'EXPIRED';

export interface OrderRecord {
  id: string;
  orderLinkId: string;
  bybitOrderId: string | null;
  signalId: string;
  sleeve?: SleeveId;
  symbol: string;
  side: SignalDirection;
  qty: number;
  limitPrice: number;
  slPrice: number;
  trailingStopDist: number;
  activationPrice: number;
  trailR?: number;
  activationR?: number;
  limitTtlMs?: number;
  timeStopHours?: number;
  riskUsd: number;
  slDistPct: number;
  mode: ExecutionMode;
  bybitEnv?: BybitEnvironment | 'ALL';
  status: OrderStatus;
  createdAtMs: number;
  updatedAtMs: number;
  filledAtMs: number | null;
  fillPrice: number | null;
  cancelReason: string | null;
  entryOrderType?: EntryOrderType | null;
  entrySpreadBps?: number | null;
  fillDelayMs?: number | null;
  /** Signal bar close timestamp (`signal.entryTsMs`) for OPT-03 signal-anchored time-stop. */
  signalEntryTsMs?: number | null;
}

export type PositionStatus = 'OPEN' | 'CLOSED';

export interface PositionRecord {
  id: string;
  orderLinkId: string;
  signalId: string;
  sleeve?: SleeveId;
  symbol: string;
  side: SignalDirection;
  qty: number;
  entryPrice: number;
  slPrice: number;
  trailingStopDist: number;
  activationPrice: number;
  trailR?: number;
  activationR?: number;
  timeStopHours?: number;
  /** OPT-03 / NEW-04: Anchor timestamp for Time-Stop (initialized from signalEntryTsMs, extended on S4B rollover; never mutates openedAtMs). */
  timeStopAnchorMs?: number | null;
  /** NEW-04: Number of same-symbol S4B rollovers applied to this open position. */
  rolloverCount?: number;
  riskUsd: number;
  slDistPct: number;
  leverage: number;
  marginMode: 'ISOLATED_MARGIN';
  mode: ExecutionMode;
  bybitEnv?: BybitEnvironment | 'ALL';
  status: PositionStatus;
  openedAtMs: number;
  closedAtMs: number | null;
  exitPrice: number | null;
  realisedPnlUsd: number | null;
  feesUsd: number;
  fundingUsd: number;
  trueR: number | null;
  closeReason: string | null;
  hardwareStopVerified: boolean;
  lastActiveStopPrice?: number | null;
  stopSlippageBps?: number | null;
  exitTriggerMarkPrice?: number | null;
  entrySpreadBps?: number | null;
  fillDelayMs?: number | null;
  maxIntrabarUnrealizedR?: number | null;
  /** Enriched live from Bybit V5 StopOrder/Position snapshot in /api/state (not persisted in SQLite). */
  liveTrailingStopPrice?: number | null;
  liveTrailingStopStatus?: 'ACTIVE' | 'ARMED' | null;
  liveMarkPrice?: number | null;
  liveUnrealisedPnlUsd?: number | null;
}

export interface SafetyStatus {
  safeModeHalted: boolean;
  haltReason: string | null;
  rolling24hR: number;
  rolling24hLossCapR: number;
  peakEquityUsd: number;
  currentEquityUsd: number;
  drawdownPct: number;
  maxEquityDdPct: number;
  foreignBotDetected: boolean;
  foreignBotDetails: string | null;
  isolatedMarginVerified: boolean;
  circuitBreakerResetAtMs?: number | null;
  /** [P1-LF-03] Active portfolio equity source (`USDT_COIN_EQUITY` default vs opt-in `UTA_TOTAL_EQUITY`). */
  equitySource?: EquitySource;
}

export interface SleevePerfStats {
  sleeve: SleeveId;
  openCount: number;
  pendingCount: number;
  closedCount: number;
  winCount: number;
  winRatePct: number | null;
  totalTrueR: number;
  realisedPnlUsd: number;
  filledOrdersCount: number;
  expiredOrdersCount: number;
  fillRatePct: number | null;
}

export interface ActiveUniverseDiagnostics {
  mode: 'PIT_40' | 'STATIC_40';
  monthKey: string | null;
  computedAtMs: number | null;
  count: number;
  symbols: string[];
  added: string[];
  removed: string[];
}

export interface RuntimeDiagnostics {
  walletMarginSchemaVerified: boolean;
  oneWayModeVerified: boolean;
  accountingMatchedCount: number;
  accountingFallbackCount: number;
  pendingExitAccountingCount: number;
  filledOrdersCount: number;
  expiredOrdersCount: number;
  fillRatePct: number | null;
  invariantViolationsCount: number;
  lastInvariantWarning: string | null;
  riskVsKillSwitchWarning: string | null;
  sleeveStats?: Record<SleeveId, SleevePerfStats>;
  marketVolRatio24v30d?: number;
  inverseVolMultiplier?: number;
  cppiMultiplier?: number;
  effectiveRiskMultiplier?: number;
  activeUniverse?: ActiveUniverseDiagnostics;
  equitySource?: EquitySource;
}

export interface RuntimeConfig {
  executionMode: ExecutionMode;
  allowDevLiveTrading: boolean;
  liveExecutionPermitted: boolean;
  entryOrderType: EntryOrderType;
  e1EntryOrderType?: EntryOrderType;
  s4bEntryOrderType?: EntryOrderType;
  maxEntrySlippageBps: number;
  chandelierMode: ChandelierMode;
  riskPct: number;
  s4bRiskPct: number;
  maxRiskPct: number;
  breadthMode: BreadthMode;
  s4bEnabled: boolean;
  s4bAllowLong: boolean;
  e1MaxPitRank: number;
  s4bRebalanceUtcHour: number;
  maxOpenSlots: number;
  maxSameDir: number;
  e1MaxSlots: number;
  e1MaxSameDir: number;
  s4bMaxSlots: number;
  s4bMaxSameDir: number;
  limitTtlMs: number;
  s4bLimitTtlMs: number;
  timeStopHours: number;
  s4bTimeStopHours: number;
  trailR: number;
  activationR: number;
  s4bTrailR: number;
  s4bActivationR: number;
  inverseVolEnabled: boolean;
  cppiMode: CppiMode;
  e1AdverseFundingVetoBps: number;
  s4bMaxSlPct: number;
  rolling24hLossCapR: number;
  maxEquityDdPct: number;
  htfSuperTrendFactor: number;
  htfSuperTrendAtrPeriod: number;
  htfAdxThreshold: number;
  wt1Threshold: number;
  hourlyScanDelaySec: number;
  shadowEquityUsd: number;
  bybitTestnet: boolean;
  bybitEnvironment: BybitEnvironment;
  /** NEW-04: Extend S4B open position Time-Stop anchor on matching same-symbol S4B signal (never widens SL). */
  s4bRolloverEnabled?: boolean;
  /** NEW-02 / M-15: Block entries on 1h/2h dynamic funding squeeze contracts (fundingIntervalMin <= 120). */
  dynamicFundingSqueezeVetoEnabled?: boolean;
  /** M-18: Live monthly causal PIT-40 universe rotation (180d first-candle maturity + 40/50 hysteresis). */
  pitUniverseRotationEnabled?: boolean;
  /** M-14: Scarcity-based 00:00 UTC priority placing S4B_XSEC ahead of E1_PURE. */
  s4bPriorityAt00Utc?: boolean;
  /** [P1-LF-03 Opt-In] Read combined UTA list[0].totalEquity for sizing & 25% DD HWM while keeping free margin USDT-only. */
  useUtaTotalEquity?: boolean;
}

export interface ApiStateResponse {
  ok: boolean;
  appVersion?: string;
  timestampMs: number;
  config: RuntimeConfig;
  safety: SafetyStatus;
  diagnostics?: RuntimeDiagnostics;
  breadth: BreadthSnapshot | null;
  e1PitTop15Symbols?: string[];
  macroStandDown: MacroStandDownStatus;
  openPositions: PositionRecord[];
  pendingOrders: OrderRecord[];
  lastScanAtMs: number | null;
}

export interface ApiScanOutcomeSummary {
  signalId: string;
  sleeve?: SleeveId;
  symbol: string;
  action: SignalDirection;
  placed: boolean;
  reason: string;
}

export interface ApiScanResponse {
  ok: boolean;
  timestampMs: number;
  scannedSymbols: number;
  signalsFound: number;
  signals: PureSignalV7[];
  breadth: BreadthSnapshot | null;
  macroStandDown: MacroStandDownStatus;
  ordersPlaced?: OrderRecord[];
  outcomes?: ApiScanOutcomeSummary[];
  warnings?: string[];
}

export interface ApiPositionsResponse {
  ok: boolean;
  openPositions: PositionRecord[];
  closedPositions: PositionRecord[];
  pendingOrders: OrderRecord[];
  recentOrders?: OrderRecord[];
}

export interface ApiConfigUpdateRequest {
  executionMode?: ExecutionMode;
  entryOrderType?: EntryOrderType;
  e1EntryOrderType?: EntryOrderType;
  s4bEntryOrderType?: EntryOrderType;
  chandelierMode?: ChandelierMode;
  riskPct?: number;
  s4bRiskPct?: number;
  s4bEnabled?: boolean;
  s4bAllowLong?: boolean;
  e1MaxPitRank?: number;
  inverseVolEnabled?: boolean;
  cppiMode?: CppiMode;
  e1AdverseFundingVetoBps?: number;
  s4bMaxSlPct?: number;
  breadthMode?: BreadthMode;
  htfSuperTrendFactor?: number;
  htfAdxThreshold?: number;
  safeModeHalted?: boolean;
  scope?: 'SCOPED' | 'GLOBAL';
  resetCircuitBreaker?: boolean;
  resetPeakEquity?: boolean;
}

export interface ApiConfigResponse {
  ok: boolean;
  config: RuntimeConfig;
  error?: string;
}

export type AttributionGateKey =
  | 'E1_HTF_TREND'
  | 'E1_WT1_SAME_SIDE'
  | 'E1_LONDON_SWEEP'
  | 'E1_BREADTH_20D'
  | 'E1_GUARD2_FUNDING'
  | 'S4B_HTF_TREND'
  | 'S4B_GUARD2_MAX_SL'
  | 'PORTFOLIO_SYMBOL_LOCK'
  | 'PORTFOLIO_SAME_DIR'
  | 'PORTFOLIO_SLOT_CAP'
  | 'MACRO_STAND_DOWN'
  | 'SAFE04_HALT'
  | 'EXEC_POSTONLY_EXPIRED'
  | 'EXEC_POSTONLY_REJECTED'
  | 'OTHER_GATE';

export type PhantomTradeStatus = 'PENDING' | 'OPEN' | 'CLOSED' | 'EXPIRED';

export interface PhantomTradeRecord {
  id: string;
  signalId: string;
  sleeve: SleeveId;
  symbol: string;
  side: SignalDirection;
  gateKey: AttributionGateKey;
  gateDetail: string;
  singleGate: boolean;
  entryPrice: number;
  slPrice: number;
  trailR: number;
  activationR: number;
  limitTtlMs: number;
  timeStopHours: number;
  signalTsMs: number;
  mode: ExecutionMode;
  bybitEnv: BybitEnvironment | 'ALL';
  status: PhantomTradeStatus;
  openedAtMs: number | null;
  closedAtMs: number | null;
  lastBarOpenMs: number | null;
  extremePrice: number | null;
  trailingActive: boolean;
  currentStop: number;
  exitPrice: number | null;
  trueR: number | null;
  closeReason: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface GateScorecardRow {
  gateKey: AttributionGateKey;
  label: string;
  totalIntercepted: number;
  pendingOrOpenCount: number;
  expiredCount: number;
  closedCount: number;
  winCount: number;
  winRatePct: number | null;
  phantomTotalR: number;
  /** Positive savedR means the gate avoided losses (`-phantomTotalR`). Negative means missed alpha. */
  savedR: number;
  avgPhantomR: number | null;
  phantomProfitFactor: number | null;
  verdict: 'CALIBRATING' | 'PROTECTING' | 'NEUTRAL' | 'REVIEW_LEAK';
}

export type HealthSeverity = 'CALIBRATING' | 'OK' | 'WARN' | 'ALERT';

export interface ExecutionPhysicsCheck {
  id:
    | 'fill_rate'
    | 'entry_slippage'
    | 'funding_drag'
    | 'accounting_match'
    | 'winner_miss_rate'
    | 'stop_slippage';
  label: string;
  sampleSize: number;
  minSample: number;
  actualValue: number | null;
  actualFormatted: string;
  referenceFormatted: string;
  severity: HealthSeverity;
  detail: string;
}

export interface DriftConfidenceBand {
  sampleN: number;
  p05AvgR: number;
  p10AvgR: number;
  p50AvgR: number;
  p90AvgR: number;
  p05WinPct: number;
  p90WinPct: number;
}

export interface SleeveDriftReport {
  scope: SleeveId | 'ALL';
  label: string;
  closedCount: number;
  winRatePct: number | null;
  avgTrueR: number | null;
  totalTrueR: number;
  avgFundingR: number | null;
  fillRatePct: number | null;
  winnerMissRatePct: number | null;
  loserMissRatePct: number | null;
  missedWinsCount: number;
  potentialWinsCount: number;
  stopSlippageMedianBps: number | null;
  stopSlippageP95Bps: number | null;
  stopSlippageSampleSize: number;
  referenceAvgR: number;
  referenceWinRatePct: number;
  referenceFillRatePct: number;
  band: DriftConfidenceBand | null;
  status: 'CALIBRATING' | 'IN_BAND' | 'WATCH' | 'DRIFT_ALERT';
  summary: string;
}

export interface AltcoinGate1Metrics {
  majorSymbolsExcluded: readonly string[];
  stopSlippageSampleSize: number;
  stopSlippageMeanBps: number | null;
  stopSlippageMedianBps: number | null;
  stopSlippageP95Bps: number | null;
  roundTripCostSampleSize: number;
  roundTripCostMeanBps: number | null;
  roundTripCostMedianBps: number | null;
  timeStopExcludedCount: number;
  delistedExcludedCount: number;
  bySleeve?: Record<
    SleeveId,
    {
      stopSlippageSampleSize: number;
      stopSlippageMeanBps: number | null;
      stopSlippageMedianBps: number | null;
      roundTripCostSampleSize: number;
      roundTripCostMeanBps: number | null;
    }
  >;
}

export interface DriftAttributionReport {
  generatedAtMs: number;
  mode: ExecutionMode;
  bybitEnv: BybitEnvironment | 'ALL';
  referenceSource: string;
  overallStatus: HealthSeverity;
  executionPhysics: ExecutionPhysicsCheck[];
  sleeves: SleeveDriftReport[];
  altcoinGate1?: AltcoinGate1Metrics;
}

export interface ApiAttributionResponse {
  ok: boolean;
  timestampMs: number;
  mode: ExecutionMode;
  bybitEnv: BybitEnvironment | 'ALL';
  gateScorecard: GateScorecardRow[];
  openPhantomsCount: number;
  recentPhantoms: PhantomTradeRecord[];
  driftReport: DriftAttributionReport;
}

// --- Standalone Read-Only Bear Pennant Semi-Auto Radar (0% Auto-Execution) ---

export type RadarGrade = 'A' | 'B' | 'C';

export type RadarSetupStatus =
  | 'ACTIVE'
  | 'FILLED_SHADOW'
  | 'CLOSED_SHADOW'
  | 'EXPIRED_24H'
  | 'RAN_AWAY_2R'
  | 'INVALIDATED_UPPER';

export type RadarUserDecision = 'UNDECIDED' | 'TAKE_FULL' | 'TAKE_HALF' | 'SKIP';

export interface RadarCandleLite {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface RadarPivotPoint {
  openTime: number;
  price: number;
}

export interface RadarGeometrySnapshot {
  poleHighPrice: number;
  poleHighTime: number;
  h1: RadarPivotPoint;
  h2: RadarPivotPoint;
  l1: RadarPivotPoint;
  l2: RadarPivotPoint;
  breakdownTime: number;
  breakdownClose: number;
  upperLineAtBrk: number;
  lowerLineAtBrk: number;
  dailySupportLevels: number[];
  candles4h: RadarCandleLite[];
}

export interface RadarGradingFactors {
  btcBear: boolean;
  coinBelowDailySma20: boolean;
  tier12: boolean;
  strongPole: boolean;
  tightSl: boolean;
  tier: 1 | 2 | 3;
  poleAtr: number;
  convergeRatio: number;
  rvol: number;
  clv: number;
  volDry: number;
  fundingBp: number;
  crowdedFundingWarn: boolean;
  apexOverlap: boolean;
  strictContained: boolean;
}

export interface RadarAiReview {
  generatedAtMs: number;
  model: string;
  visualCleanliness: 'CLEAN' | 'BORDERLINE' | 'MESSY';
  visualSummary: string;
  nearbySupportHazard: boolean;
  supportDetail: string;
  top3Risks: string[];
  devilVerdict: string;
}

export interface RadarSetupRecord {
  id: string;
  symbol: string;
  timeframe: '4h';
  side: 'SHORT';
  signalTsMs: number;
  createdAtMs: number;
  updatedAtMs: number;
  grade: RadarGrade;
  score: number;
  retestLimitPrice: number;
  frontRunLimitPrice: number;
  slPrice: number;
  slDistPct: number;
  tp1Price: number;
  tp2RefPrice: number;
  runawayPrice: number;
  upperInvalidatePrice: number;
  expiryTsMs: number;
  atr14: number;
  status: RadarSetupStatus;
  statusReason: string | null;
  shadowEntryPrice: number | null;
  shadowEntryTsMs: number | null;
  shadowTp1Hit: boolean;
  shadowStopPrice: number | null;
  shadowExitPrice: number | null;
  shadowExitTsMs: number | null;
  shadowNetR: number | null;
  userDecision: RadarUserDecision;
  userNote: string | null;
  userDecidedAtMs: number | null;
  factors: RadarGradingFactors;
  geometry: RadarGeometrySnapshot;
  aiReview: RadarAiReview | null;
}

export interface RadarJournalBucketStats {
  count: number;
  closedCount: number;
  winCount: number;
  winRatePct: number | null;
  totalR: number;
  avgR: number | null;
}

export interface RadarJournalStats {
  totalSetups: number;
  activeCount: number;
  allClosed: RadarJournalBucketStats;
  takenClosed: RadarJournalBucketStats;
  skippedClosed: RadarJournalBucketStats;
}

export interface ApiRadarResponse {
  ok: boolean;
  timestampMs: number;
  lastScanAtMs: number | null;
  geminiConfigured: boolean;
  geminiModel: string;
  btcMacroBear: boolean | null;
  activeCount: number;
  setups: RadarSetupRecord[];
  journalStats: RadarJournalStats;
}

// --- Read-Only K13-F Spot Sidecar Dashboard Integration ---

export type K13fSidecarMode = 'SHADOW' | 'DEMO_LIVE' | 'LIVE';

export interface K13fRebalanceSummaryItem {
  rebalanceDate: string;
  mode: K13fSidecarMode;
  executedAtUtc: string;
  targetAsset: 'BTC' | 'GOLD' | 'CASH';
  targetWeightPct: number;
  btcMomPct: number | null;
  goldMomPct: number | null;
  rv12wAnnPct: number | null;
  utaEquityUsd: number;
  freeUsdtUsd: number;
  drawdownPct: number;
  status: string;
  blockReason: string | null;
  reconcileStatus: string | null;
  reconcileMaxDriftUsd: number | null;
}

export interface K13fSidecarStatusResponse {
  ok: boolean;
  available: boolean;
  reason?: string;
  stale?: boolean;
  mode?: K13fSidecarMode;
  symbols?: string[];
  updatedAtUtc?: string | null;
  currentState?: {
    targetAsset: 'BTC' | 'GOLD' | 'CASH';
    targetWeightPct: number;
    targetNotionalUsd: number | null;
    actualWeightPct: number | null;
    reconcilerDriftUsd: number | null;
  };
  signal?: {
    btcMomPct: number | null;
    goldMomPct: number | null;
    btcRet28dPct: number | null;
    btcRet56dPct: number | null;
    btcRet84dPct: number | null;
    goldRet28dPct: number | null;
    goldRet56dPct: number | null;
    goldRet84dPct: number | null;
    rv12wAnnPct: number | null;
    btcRv12wAnnPct: number | null;
    goldRv12wAnnPct: number | null;
    volCapScale: number | null;
  };
  guards?: {
    utaEquityUsd: number;
    freeUsdtUsd: number;
    freeUsdtPct: number | null;
    minFreeUsdtPct: number;
    ddPct: number;
    killSwitchActive: boolean;
  };
  schedule?: {
    lastRebalanceDate: string | null;
    lastStatus: string | null;
    blockReason: string | null;
    nextRebalanceUtc: string;
  };
  taxSummary?: {
    spotSellEventsYtd: number;
    totalOrdersYtd: number;
    taxableDisposalsYtd: number;
    taxLedgerRowsTotal: number;
  };
  recentRebalances?: K13fRebalanceSummaryItem[];
}
