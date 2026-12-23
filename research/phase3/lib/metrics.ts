import fs from 'node:fs';
import {
  BOOTSTRAP_HORIZON_DAYS,
  BOOTSTRAP_ITERATIONS,
  BOOTSTRAP_SEED,
  type CostPresetId,
  type DailyEquityPoint,
  type DiscoveryGateEvaluation,
  type EntryFillMode,
  type ExTop3Metrics,
  type P0AComparisonMetrics,
  type P0ADailyDump,
  type RunMetrics,
  type StrategyId,
  type TradeRecord,
} from './types.ts';

const ISO_DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const MIN_P0A_COMBO_OVERLAP_DAYS = 700;

export function round6(x: number): number {
  return Number.isFinite(x) ? Number(x.toFixed(6)) : 0;
}

export function round4(x: number): number {
  return Number.isFinite(x) ? Number(x.toFixed(4)) : 0;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Newey-West HAC t-statistic with automatic lag `floor(4 * (T/100)^(2/9))`
 * and Bartlett kernel weights (identical to `src/server/research/statsV2.ts`).
 */
export function computeNeweyWestHacT(series: readonly number[], explicitLag?: number): number {
  const n = series.length;
  if (n <= 1) return 0;
  const mean = series.reduce((s, x) => s + x, 0) / n;
  const autoLag = Math.min(n - 1, Math.max(0, Math.floor(4 * Math.pow(n / 100, 2 / 9))));
  const lag =
    explicitLag !== undefined && Number.isFinite(explicitLag)
      ? Math.min(n - 1, Math.max(0, Math.trunc(explicitLag)))
      : autoLag;

  const resid = series.map((x) => x - mean);
  let gamma0 = 0;
  for (let t = 0; t < n; t++) gamma0 += resid[t] * resid[t];
  gamma0 /= n;

  let omega = gamma0;
  for (let l = 1; l <= lag; l++) {
    let cov = 0;
    for (let t = l; t < n; t++) {
      cov += resid[t] * resid[t - l];
    }
    cov /= n;
    const weight = 1 - l / (lag + 1);
    omega += 2 * weight * cov;
  }

  const safeOmega = omega > 0 && Number.isFinite(omega) ? omega : Math.max(0, gamma0);
  const se = Math.sqrt(safeOmega / n);
  return se > 1e-15 ? mean / se : 0;
}

export function computeDailySharpe(dailyReturns: readonly number[], periodsPerYear = 365): number {
  const n = dailyReturns.length;
  if (n < 3) return 0;
  const mean = dailyReturns.reduce((s, x) => s + x, 0) / n;
  let m2 = 0;
  for (const x of dailyReturns) {
    const d = x - mean;
    m2 += d * d;
  }
  const sampleStd = Math.sqrt(Math.max(0, m2 / (n - 1)));
  if (sampleStd <= 1e-15) return 0;
  return (mean / sampleStd) * Math.sqrt(periodsPerYear);
}

export interface BlockBootstrapG5Result {
  probDd25Pct: number;
  probScaledDd25Pct: number;
}

/**
 * Circular moving-block bootstrap for G5 `P(MaxDD >= 25%)` over a 365-day horizon
 * (identical methodology to `scripts/audit-fallc-k2-native.ts`, fixed seed `42071`),
 * returning both unscaled daily-close probability and intrabar-scaled probability.
 */
export function runBlockBootstrapG5WithScale(params: {
  dailyReturns: readonly number[];
  blockSize: number;
  intrabarScaleFactor?: number;
  iterations?: number;
  horizonDays?: number;
  seed?: number;
}): BlockBootstrapG5Result {
  const n = params.dailyReturns.length;
  if (n === 0) return { probDd25Pct: 0, probScaledDd25Pct: 0 };
  const iterations = Math.max(1, Math.trunc(params.iterations ?? BOOTSTRAP_ITERATIONS));
  const blockSize = Math.max(1, Math.min(n, Math.trunc(params.blockSize)));
  const horizonDays = Math.max(1, Math.trunc(params.horizonDays ?? BOOTSTRAP_HORIZON_DAYS));
  const scaleFactor = Math.max(
    1,
    params.intrabarScaleFactor !== undefined && Number.isFinite(params.intrabarScaleFactor)
      ? params.intrabarScaleFactor
      : 1
  );
  const rng = mulberry32(params.seed ?? BOOTSTRAP_SEED);

  const blocksNeeded = Math.ceil(horizonDays / blockSize);
  let countDd25 = 0;
  let countScaledDd25 = 0;

  for (let p = 0; p < iterations; p++) {
    let eq = 1.0;
    let peak = 1.0;
    let maxDd = 0;
    let day = 0;

    for (let k = 0; k < blocksNeeded && day < horizonDays; k++) {
      const startIdx = Math.floor(rng() * n);
      for (let j = 0; j < blockSize && day < horizonDays; j++) {
        const ret = params.dailyReturns[(startIdx + j) % n];
        eq = Math.max(0, eq * (1 + ret));
        if (eq > peak) peak = eq;
        const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
        if (dd > maxDd) maxDd = dd;
        day += 1;
      }
    }

    if (maxDd >= 25.0) countDd25 += 1;
    if (maxDd * scaleFactor >= 25.0) countScaledDd25 += 1;
  }

  return {
    probDd25Pct: (countDd25 / iterations) * 100,
    probScaledDd25Pct: (countScaledDd25 / iterations) * 100,
  };
}

/**
 * Circular moving-block bootstrap for G5 `P(MaxDD >= 25%)` over a 365-day horizon
 * (identical methodology to `scripts/audit-fallc-k2-native.ts`, fixed seed `42071`).
 */
export function runBlockBootstrapG5(params: {
  dailyReturns: readonly number[];
  blockSize: number;
  iterations?: number;
  horizonDays?: number;
  seed?: number;
}): number {
  return runBlockBootstrapG5WithScale(params).probDd25Pct;
}

export function computeProfitFactor(rs: readonly number[]): number {
  let pos = 0;
  let neg = 0;
  for (const r of rs) {
    if (r > 0) pos += r;
    else if (r < 0) neg += Math.abs(r);
  }
  if (neg <= 1e-12) return pos > 0 ? 999 : 0;
  return pos / neg;
}

export function computeExTop3(trades: readonly TradeRecord[]): ExTop3Metrics {
  if (trades.length <= 3) {
    return { n_trades: 0, net_portfolio_r: 0, pf: 0 };
  }
  const sortedDesc = [...trades].sort((a, b) => b.portfolioR - a.portfolioR);
  const rest = sortedDesc.slice(3).map((t) => t.portfolioR);
  const net = rest.reduce((s, r) => s + r, 0);
  return {
    n_trades: rest.length,
    net_portfolio_r: round4(net),
    pf: round4(computeProfitFactor(rest)),
  };
}

export function computeMaxDrawdownFromReturnsPct(dailyReturns: readonly number[]): number {
  let eq = 1.0;
  let peak = 1.0;
  let maxDd = 0;
  for (const r of dailyReturns) {
    eq = Math.max(0, eq * (1 + r));
    if (eq > peak) peak = eq;
    const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
  }
  return maxDd;
}

export function computePearsonCorrelation(xs: readonly number[], ys: readonly number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return 0;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i];
    sumY += ys[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const den = Math.sqrt(denX * denY);
  return den > 1e-15 ? num / den : 0;
}

/**
 * Strictly parses and validates a P0A/K2 daily return dump.
 * Accepts BOTH `{ dayKey, dailyReturn }` (Phase 0A export) AND `{ date, dailyRetPct }`
 * (K=2 native audit dump in `artifacts/fallc_k2_daily_*.json`), validating `YYYY-MM-DD`
 * and `Number.isFinite` on every row. Fail-closed on any schema violation.
 */
export function parseP0ADailyDump(raw: unknown, sourceLabel = 'P0A dump'): P0ADailyDump {
  const rawRows: unknown = Array.isArray(raw)
    ? raw
    : raw !== null && typeof raw === 'object' && Array.isArray((raw as { days?: unknown }).days)
      ? (raw as { days: unknown[] }).days
      : null;

  if (!Array.isArray(rawRows) || rawRows.length === 0) {
    throw new Error(
      `INVALID_P0A_DAILY_DUMP (${sourceLabel}): expected non-empty array or { days: [...] }.`
    );
  }

  const normalized: P0ADailyDump['days'] = [];
  for (let i = 0; i < rawRows.length; i++) {
    const row = rawRows[i];
    if (row === null || typeof row !== 'object') {
      throw new Error(`INVALID_P0A_DAILY_DUMP (${sourceLabel}): row[${i}] is not an object.`);
    }
    const rec = row as Record<string, unknown>;
    const rawKey = rec.dayKey !== undefined ? rec.dayKey : rec.date;
    if (typeof rawKey !== 'string' || !ISO_DAY_KEY_RE.test(rawKey)) {
      throw new Error(
        `INVALID_P0A_DAILY_DUMP (${sourceLabel}): row[${i}] missing valid YYYY-MM-DD dayKey/date (got ${String(rawKey)}).`
      );
    }
    if (
      rec.dayKey !== undefined &&
      rec.date !== undefined &&
      String(rec.dayKey) !== String(rec.date)
    ) {
      throw new Error(
        `INVALID_P0A_DAILY_DUMP (${sourceLabel}): row[${i}] conflicting dayKey="${String(rec.dayKey)}" vs date="${String(rec.date)}".`
      );
    }

    const rawRet = rec.dailyReturn !== undefined ? rec.dailyReturn : rec.dailyRetPct;
    if (typeof rawRet !== 'number' || !Number.isFinite(rawRet)) {
      throw new Error(
        `INVALID_P0A_DAILY_DUMP (${sourceLabel}): row[${i}] (${rawKey}) missing finite numeric dailyReturn/dailyRetPct (got ${String(rawRet)}).`
      );
    }

    let activeSymbols: string[] | undefined;
    if (rec.activeSymbols !== undefined) {
      if (!Array.isArray(rec.activeSymbols) || !rec.activeSymbols.every((s) => typeof s === 'string')) {
        throw new Error(
          `INVALID_P0A_DAILY_DUMP (${sourceLabel}): row[${i}] (${rawKey}) has invalid activeSymbols.`
        );
      }
      activeSymbols = rec.activeSymbols;
    }

    normalized.push(
      activeSymbols !== undefined
        ? { dayKey: rawKey, dailyReturn: rawRet, activeSymbols }
        : { dayKey: rawKey, dailyReturn: rawRet }
    );
  }

  return { days: normalized };
}

export function loadP0ADailyDump(filePath: string | undefined): P0ADailyDump | null {
  if (!filePath) return null;
  if (!fs.existsSync(filePath)) {
    throw new Error(`P0A daily dump file not found: ${filePath}`);
  }
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return parseP0ADailyDump(parsed, filePath);
}

export function computeP0AComparison(
  dailySeries: readonly DailyEquityPoint[],
  p0aDump: P0ADailyDump | null,
  opts?: { minComboOverlapDays?: number }
): P0AComparisonMetrics | null {
  if (!p0aDump) return null;
  if (p0aDump.days.length === 0) {
    throw new Error('P0A_OVERLAP_INSUFFICIENT: P0A daily dump contains 0 rows.');
  }

  const minComboOverlapDays = opts?.minComboOverlapDays ?? MIN_P0A_COMBO_OVERLAP_DAYS;
  const p0aMap = new Map<string, { dailyReturn: number; activeSymbols?: string[] }>();
  for (let i = 0; i < p0aDump.days.length; i++) {
    const d = p0aDump.days[i];
    if (typeof d.dayKey !== 'string' || !ISO_DAY_KEY_RE.test(d.dayKey)) {
      throw new Error(
        `INVALID_P0A_DAILY_DUMP: row[${i}] has invalid dayKey="${String(d.dayKey)}".`
      );
    }
    if (typeof d.dailyReturn !== 'number' || !Number.isFinite(d.dailyReturn)) {
      throw new Error(
        `INVALID_P0A_DAILY_DUMP: row[${i}] (${d.dayKey}) has non-finite dailyReturn.`
      );
    }
    p0aMap.set(d.dayKey, { dailyReturn: d.dailyReturn, activeSymbols: d.activeSymbols });
  }

  const allS2: number[] = [];
  const allP0A: number[] = [];
  let hasSymbolInfo = false;
  let conflictCount = 0;

  const comboS2: number[] = [];
  const comboP0A: number[] = [];
  const comboStart = '2023-01-01';
  const comboEnd = '2024-11-30';

  for (const pt of dailySeries) {
    const ref = p0aMap.get(pt.dayKey);
    if (!ref) continue;
    allS2.push(pt.dailyReturn);
    allP0A.push(ref.dailyReturn);

    if (ref.activeSymbols) {
      hasSymbolInfo = true;
      const p0aSymSet = new Set(ref.activeSymbols);
      for (const sym of pt.activeSymbols) {
        if (p0aSymSet.has(sym)) conflictCount += 1;
      }
    }

    if (pt.dayKey >= comboStart && pt.dayKey <= comboEnd) {
      comboS2.push(pt.dailyReturn);
      comboP0A.push(ref.dailyReturn);
    }
  }

  if (comboS2.length < minComboOverlapDays) {
    throw new Error(
      `P0A_OVERLAP_INSUFFICIENT: expected >= ${minComboOverlapDays} overlap days in ${comboStart}..${comboEnd}, got ${comboS2.length} (total overlap=${allS2.length}).`
    );
  }

  const comboCombined = comboP0A.map((r, i) => r + comboS2[i]);
  const p0aSharpe = computeDailySharpe(comboP0A);
  const comboSharpe = computeDailySharpe(comboCombined);

  return {
    daily_correlation: round4(computePearsonCorrelation(allS2, allP0A)),
    overlap_days: allS2.length,
    netted_conflict_count: hasSymbolInfo ? conflictCount : null,
    combo_window_start: comboStart,
    combo_window_end: comboEnd,
    p0a_sharpe_daily: round4(p0aSharpe),
    combo_sharpe_daily: round4(comboSharpe),
    sharpe_lift: round4(comboSharpe - p0aSharpe),
    p0a_max_dd_pct: round4(computeMaxDrawdownFromReturnsPct(comboP0A)),
    combo_max_dd_pct: round4(computeMaxDrawdownFromReturnsPct(comboCombined)),
  };
}

/**
 * Fail-closed Discovery Gate evaluation (`$1,500` reference run).
 * Requires ALL 6 pre-registered gates including P0A correlation & combo Sharpe-lift;
 * when `p0a_comparison === null`, `all_evaluated_passed` is strictly `false`.
 */
export function evaluateDiscoveryGates1500(
  t1: RunMetrics,
  t2: RunMetrics
): DiscoveryGateEvaluation {
  const nOk = t1.n_trades >= 40;
  const t1Ok = t1.net_portfolio_r > 0 && t1.pf >= 1.2;
  const t2Ok = t2.net_portfolio_r > 0 && t2.pf >= 1.05;
  const exTop3Ok = t1.exTop3.net_portfolio_r > 0 && t1.exTop3.pf >= 1.05;

  const p0a = t1.p0a_comparison;
  const corrOk = p0a !== null ? p0a.daily_correlation <= 0.25 : null;
  const comboOk =
    p0a !== null
      ? p0a.sharpe_lift >= 0.2 &&
        (p0a.combo_max_dd_pct <= p0a.p0a_max_dd_pct || p0a.combo_max_dd_pct <= 18.0)
      : null;

  const allEvaluated =
    nOk && t1Ok && t2Ok && exTop3Ok && corrOk === true && comboOk === true;

  return {
    n_trades_ge_40: nOk,
    t1_net_r_gt_0_and_pf_ge_120: t1Ok,
    t2_net_r_gt_0_and_pf_ge_105: t2Ok,
    extop3_t1_net_r_gt_0_and_pf_ge_105: exTop3Ok,
    p0a_corr_le_025: corrOk,
    p0a_combo_sharpe_lift_and_dd: comboOk,
    all_evaluated_passed: allEvaluated,
  };
}

export function buildRunMetrics(params: {
  strategyId: StrategyId;
  costPreset: CostPresetId;
  entryFillMode: EntryFillMode;
  initialEquityUsd: number;
  finalEquityUsd: number;
  trades: readonly TradeRecord[];
  dailySeries: readonly DailyEquityPoint[];
  maxDdClosePct: number;
  maxDdIntrabarPct: number;
  safe04Triggered: boolean;
  safe04TriggerTsMs: number | null;
  rejectCounts: Record<string, number>;
  p0aDump: P0ADailyDump | null;
  bootstrapIterations?: number;
  minP0AComboOverlapDays?: number;
}): RunMetrics {
  const nTrades = params.trades.length;
  const grossR = params.trades.reduce((s, t) => s + t.grossR, 0);
  const feeSlipR = params.trades.reduce((s, t) => s + t.feeSlipR, 0);
  const fundingR = params.trades.reduce((s, t) => s + t.fundingR, 0);
  const netPortfolioR = params.trades.reduce((s, t) => s + t.portfolioR, 0);
  const netTradeR = params.trades.reduce((s, t) => s + t.tradeR, 0);
  const avgNetPortfolioR = nTrades > 0 ? netPortfolioR / nTrades : 0;
  const pf = computeProfitFactor(params.trades.map((t) => t.portfolioR));

  const dailyReturns = params.dailySeries.map((d) => d.dailyReturn);
  const sharpeDaily = computeDailySharpe(dailyReturns);
  const hacT = computeNeweyWestHacT(dailyReturns);

  const intrabarRatio =
    params.maxDdClosePct > 0 ? params.maxDdIntrabarPct / params.maxDdClosePct : 1.0;
  const intrabarScaleFactor = Math.max(1, Number.isFinite(intrabarRatio) ? intrabarRatio : 1);

  const g5B5 = runBlockBootstrapG5WithScale({
    dailyReturns,
    blockSize: 5,
    intrabarScaleFactor,
    iterations: params.bootstrapIterations ?? BOOTSTRAP_ITERATIONS,
    horizonDays: BOOTSTRAP_HORIZON_DAYS,
    seed: BOOTSTRAP_SEED,
  });
  const g5B30 = runBlockBootstrapG5WithScale({
    dailyReturns,
    blockSize: 30,
    intrabarScaleFactor,
    iterations: params.bootstrapIterations ?? BOOTSTRAP_ITERATIONS,
    horizonDays: BOOTSTRAP_HORIZON_DAYS,
    seed: BOOTSTRAP_SEED,
  });

  const lotRejectCount =
    (params.rejectCounts['REJECT_LOT_MIN_QTY'] ?? 0) +
    (params.rejectCounts['REJECT_LOT_MIN_NOTIONAL'] ?? 0) +
    (params.rejectCounts['REJECT_LOT_RISK_UNDERFILL'] ?? 0);

  let maxConservationErr = 0;
  for (const t of params.trades) {
    if (t.conservationErrUsd > maxConservationErr) maxConservationErr = t.conservationErrUsd;
  }

  return {
    strategy_id: params.strategyId,
    cost_preset: params.costPreset,
    entry_fill_mode: params.entryFillMode,
    initial_equity_usd: params.initialEquityUsd,
    n_trades: nTrades,
    final_eq_usd: round4(params.finalEquityUsd),
    gross_r: round4(grossR),
    fee_slip_r: round4(feeSlipR),
    funding_r: round4(fundingR),
    net_portfolio_r: round4(netPortfolioR),
    net_trade_r: round4(netTradeR),
    avg_net_portfolio_r: round4(avgNetPortfolioR),
    pf: round4(pf),
    sharpe_daily: round4(sharpeDaily),
    hac_t: round4(hacT),
    max_dd_close_pct: round4(params.maxDdClosePct),
    max_dd_intrabar_pct: round4(params.maxDdIntrabarPct),
    g5_mc_b5_pct: round4(g5B5.probDd25Pct),
    g5_mc_b30_pct: round4(g5B30.probDd25Pct),
    g5_mc_b5_scaled_pct: round4(g5B5.probScaledDd25Pct),
    g5_mc_b30_scaled_pct: round4(g5B30.probScaledDd25Pct),
    safe04_triggered: params.safe04Triggered,
    safe04_trigger_ts_ms: params.safe04TriggerTsMs,
    lot_reject_count: lotRejectCount,
    reject_counts: { ...params.rejectCounts },
    max_conservation_err_usd: maxConservationErr,
    exTop3: computeExTop3(params.trades),
    p0a_comparison: computeP0AComparison(params.dailySeries, params.p0aDump, {
      minComboOverlapDays: params.minP0AComboOverlapDays,
    }),
    sparsity_rejected: nTrades < 40,
  };
}
