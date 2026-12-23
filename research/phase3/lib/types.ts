export const ONE_HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export const DISCOVERY_START_MS = Date.UTC(2022, 11, 1, 0, 0, 0, 0);
export const DISCOVERY_END_MS = Date.UTC(2024, 10, 30, 23, 59, 59, 999);
export const HOLDOUT_START_MS = Date.UTC(2024, 11, 1, 0, 0, 0, 0);
export const HOLDOUT_END_MS = Date.UTC(2026, 11, 1, 0, 0, 0, 0);

export const S2A_MIN_ENTRY_MS = Date.UTC(2022, 11, 22, 0, 0, 0, 0);
export const S2B_MIN_ENTRY_MS = Date.UTC(2022, 11, 16, 0, 0, 0, 0);

export const BOOTSTRAP_SEED = 42071;
export const BOOTSTRAP_ITERATIONS = 10_000;
export const BOOTSTRAP_HORIZON_DAYS = 365;

export const RISK_PCT_PER_TRADE = 0.005;
export const MAX_CONCURRENT_SLOTS = 3;
export const SAFE04_MAX_DD_PCT = 25.0;
export const MAX_GROSS_NOTIONAL_MULT = 3.0;
export const MIN_LOT_RISK_FILL_RATIO = 0.60;

export type StrategyId = 'S2A_DONCHIAN20_LONG_V1' | 'S2B_NEGFUND_SQUEEZE_V1';
export type CostPresetId = 'T1_VIP0_BASE' | 'T2_STRESS_CASCADE';
export type EntryFillMode = 'OPEN' | 'DRIFT_MID_OH';

export type ExitReason =
  | 'HARDWARE_SL'
  | 'SIGNAL_EXIT'
  | 'TIME_STOP'
  | 'CONTRACT_DELISTED'
  | 'WINDOW_END';

export type RejectCode =
  | 'REJECT_INVALID_1D_BAR'
  | 'REJECT_MISSING_PIT_RANK'
  | 'REJECT_MISSING_FUNDING'
  | 'REJECT_SL_BOUNDS'
  | 'REJECT_ANTI_DEPEG'
  | 'REJECT_REENTRY_COOLDOWN'
  | 'REJECT_LOT_MIN_QTY'
  | 'REJECT_LOT_MIN_NOTIONAL'
  | 'REJECT_LOT_RISK_UNDERFILL'
  | 'REJECT_NOTIONAL_CAP'
  | 'REJECT_SAFE04_ACTIVE'
  | 'REJECT_MAX_SLOTS';

export interface Bar1h {
  open_time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  turnover: number;
}

export interface Bar1d {
  dayStartMs: number;
  valid: boolean;
  barCount: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  turnover: number;
}

export interface FundingEvent {
  tsMs: number;
  fundingRate: number;
}

export interface InstrumentSpec {
  symbol: string;
  contractType: string;
  quoteCoin: string;
  status: string;
  deliveryTimeMs: number | null;
  fundingIntervalMin: number;
  minQty: number;
  qtyStep: number;
  tickSize: number;
  minNotionalUsd: number;
  maxLeverage: number;
}

export interface TakerCostSchedule {
  feeBps: number;
  entrySlipBps: number;
  exitSlipBps: number;
  slSlipBps: number;
}

export interface LotSizingResult {
  accepted: boolean;
  rejectCode?: 'REJECT_LOT_MIN_QTY' | 'REJECT_LOT_MIN_NOTIONAL' | 'REJECT_LOT_RISK_UNDERFILL' | 'REJECT_NOTIONAL_CAP';
  targetRiskUsd: number;
  actualRiskUsd: number;
  qty: number;
  notionalUsd: number;
  riskFillRatio: number;
}

export interface TradeRecord {
  tradeId: number;
  strategyId: StrategyId;
  symbol: string;
  pitRank: number;
  signalTsMs: number;
  entryFillTsMs: number;
  exitFillTsMs: number;
  holdHours: number;
  qty: number;
  entryRefPrice: number;
  entryFillPrice: number;
  initialStopPrice: number;
  exitRefPrice: number;
  exitFillPrice: number;
  exitReason: ExitReason;
  targetRiskUsd: number;
  actualRiskUsd: number;
  grossUsd: number;
  feeSlipUsd: number;
  fundingUsd: number;
  realisedPnlUsd: number;
  conservationErrUsd: number;
  grossR: number;
  feeSlipR: number;
  fundingR: number;
  portfolioR: number;
  tradeR: number;
  equityAfterUsd: number;
}

export interface DailyEquityPoint {
  dayKey: string;
  dayStartMs: number;
  equityUsd: number;
  dailyReturn: number;
  dailyPortfolioR: number;
  activeSymbols: string[];
}

export interface P0ADailyDump {
  days: Array<{
    dayKey: string;
    dailyReturn: number;
    activeSymbols?: string[];
  }>;
}

export interface ExTop3Metrics {
  n_trades: number;
  net_portfolio_r: number;
  pf: number;
}

export interface P0AComparisonMetrics {
  daily_correlation: number;
  overlap_days: number;
  netted_conflict_count: number | null;
  combo_window_start: string;
  combo_window_end: string;
  p0a_sharpe_daily: number;
  combo_sharpe_daily: number;
  sharpe_lift: number;
  p0a_max_dd_pct: number;
  combo_max_dd_pct: number;
}

export interface DiscoveryGateEvaluation {
  n_trades_ge_40: boolean;
  t1_net_r_gt_0_and_pf_ge_120: boolean;
  t2_net_r_gt_0_and_pf_ge_105: boolean;
  extop3_t1_net_r_gt_0_and_pf_ge_105: boolean;
  p0a_corr_le_025: boolean | null;
  p0a_combo_sharpe_lift_and_dd: boolean | null;
  all_evaluated_passed: boolean;
}

export interface RunMetrics {
  strategy_id: StrategyId;
  cost_preset: CostPresetId;
  entry_fill_mode: EntryFillMode;
  initial_equity_usd: number;
  n_trades: number;
  final_eq_usd: number;
  gross_r: number;
  fee_slip_r: number;
  funding_r: number;
  net_portfolio_r: number;
  net_trade_r: number;
  avg_net_portfolio_r: number;
  pf: number;
  sharpe_daily: number;
  hac_t: number;
  max_dd_close_pct: number;
  max_dd_intrabar_pct: number;
  g5_mc_b5_pct: number;
  g5_mc_b30_pct: number;
  g5_mc_b5_scaled_pct: number;
  g5_mc_b30_scaled_pct: number;
  safe04_triggered: boolean;
  safe04_trigger_ts_ms: number | null;
  lot_reject_count: number;
  reject_counts: Record<string, number>;
  max_conservation_err_usd: number;
  exTop3: ExTop3Metrics;
  p0a_comparison: P0AComparisonMetrics | null;
  sparsity_rejected: boolean;
}

export interface StrategySimulationResult {
  metrics: RunMetrics;
  trades: TradeRecord[];
  dailySeries: DailyEquityPoint[];
}

export interface DryRunSchemaReport {
  db_path: string;
  window_start_iso: string;
  window_end_iso: string;
  schema_ok: boolean;
  tables_verified: string[];
  instrument_count: number;
  closed_instruments_count: number;
  pit_months_count: number;
  pit_months_with_top15: number;
  pit_months_with_top30: number;
  pit_coverage_pct: number;
  unique_top30_symbols: number;
  d1_total_symbol_days: number;
  d1_valid_symbol_days: number;
  d1_validity_pct: number;
  s2b_neg_fund_hours_top30: number;
  s2b_total_valid_fund_hours_top30: number;
  s2b_distinct_neg_fund_days_top30: number;
  s2b_distinct_symbol_episodes_24h_top30: number;
  trades_simulated: 0;
  pnl_computed: false;
  k_eff_consumed: 0;
}
