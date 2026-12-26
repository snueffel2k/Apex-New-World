import type { PositionRecord } from '../../shared/types.ts';
import { COST_PRESETS, type CostPresetId, type TradeFourWayR } from './costModel.ts';

export const DAY_MS_STATS = 86_400_000;
const EULER_MASCHERONI = 0.5772156649015329;

export interface DailySeriesResult {
  dayTimestampsMs: number[];
  dailyR: number[];
  dailyNetUsd: number[];
  dailyReturn: number[];
  totalDays: number;
}

export interface NeweyWestHacResult {
  n: number;
  mean: number;
  lag: number;
  variance: number;
  se: number;
  tStat: number;
}

export interface PsrDsrResult {
  n: number;
  meanDailyReturn: number;
  stdDailyReturn: number;
  skewness: number;
  kurtosis: number; // raw kurtosis (normal = 3.0)
  srDaily: number;
  sharpeAnnualized: number;
  srStdErr: number;
  psrVsZero: number;
  srStarDaily: number;
  trialCountK: number;
  dsr: number;
}

export interface BlockBootstrapResult {
  iterations: number;
  blockSize: number;
  seed: number;
  observedMean: number;
  bootMean: number;
  ci95Low: number;
  ci95High: number;
  p05: number;
  p50: number;
  p95: number;
}

export interface EventClusterTradeInput {
  entryTsMs: number;
  netR: number;
}

export interface EventClusteredStatsResult {
  totalTrades: number;
  distinctEvents: number;
  clusterWindowHours: number;
  nEff: number;
  meanR: number;
  clusteredSe: number;
  clusteredT: number;
  naiveSe: number;
  naiveT: number;
}

export interface GateScorecardInput {
  sharpeAnnualized: number;
  psrVsZeroPct: number;
  hacT: number;
  era1Pf: number;
  era2Pf: number;
  e1Pf: number;
  s4bPf: number;
  avgNetTrueR: number;
  /** Optional portfolio-normalized avg Net-R; when supplied, G4 enforces min(avgNetTrueR, avgNetPortfolioR) >= 0.12. */
  avgNetPortfolioR?: number;
  /** Optional preset guard; diagnostic-only presets throw fail-closed if passed as sole promotion gate input. */
  presetId?: CostPresetId;
  mc1yProbDd25Pct: number | null;
}

export interface MainnetGateResult {
  G1_SIGNIFICANCE: 'PASS' | 'FAIL';
  G2_REGIME_24M: 'PASS' | 'FAIL';
  G3_DUAL_SLEEVE: 'PASS' | 'FAIL';
  G4_MARGIN: 'PASS' | 'FAIL';
  G5_TAIL_RISK_1Y: 'PASS' | 'FAIL' | 'PENDING_LOCAL_MC';
  passedCount: number;
  evaluatedCount: number;
}

function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const y = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax);
  return sign * y;
}

export function normalCdf(x: number): number {
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

/**
 * Acklam's rational approximation for inverse standard normal CDF (accurate to < 1.2e-9).
 */
export function normalInvCdf(p: number): number {
  if (p <= 0) return Number.NEGATIVE_INFINITY;
  if (p >= 1) return Number.POSITIVE_INFINITY;
  const a = [
    -3.969683028665376e1,
    2.209460984245205e2,
    -2.759285104469687e2,
    1.38357751867269e2,
    -3.066479806614716e1,
    2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1,
    1.615858368580409e2,
    -1.556989798598866e2,
    6.680131188771972e1,
    -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3,
    -3.223964580411365e-1,
    -2.400758277161838,
    -2.549732539343734,
    4.374664141464968,
    2.938163982698783,
  ];
  const d = [
    7.784695709041462e-3,
    3.224671290700398e-1,
    2.445134137142996,
    3.754408661907416,
  ];

  const pLow = 0.02425;
  const pHigh = 1 - pLow;

  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (
      ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(
    (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  );
}

export function buildDailyNetSeries(
  positions: readonly Pick<PositionRecord, 'id' | 'closedAtMs' | 'openedAtMs'>[],
  fourWayTrades: readonly TradeFourWayR[],
  startMs: number,
  endMs: number,
  initialEquityUsd: number,
  mode: 'compound' | 'fixed_capital' = 'compound'
): DailySeriesResult {
  const byPosId = new Map<string, TradeFourWayR>();
  for (const t of fourWayTrades) byPosId.set(t.positionId, t);

  const dayR = new Map<number, number>();
  const dayUsd = new Map<number, number>();

  for (const p of positions) {
    const t = byPosId.get(p.id);
    if (!t) continue;
    const ts = p.closedAtMs ?? p.openedAtMs;
    const dayKey = Math.floor(ts / DAY_MS_STATS) * DAY_MS_STATS;
    dayR.set(dayKey, (dayR.get(dayKey) ?? 0) + t.net_true_R);
    dayUsd.set(dayKey, (dayUsd.get(dayKey) ?? 0) + t.netTrueUsd);
  }

  const firstDay = Math.floor(startMs / DAY_MS_STATS) * DAY_MS_STATS;
  const lastDay = Math.floor(endMs / DAY_MS_STATS) * DAY_MS_STATS;

  const dayTimestampsMs: number[] = [];
  const dailyR: number[] = [];
  const dailyNetUsd: number[] = [];
  const dailyReturn: number[] = [];
  let equity = initialEquityUsd;

  for (let d = firstDay; d <= lastDay; d += DAY_MS_STATS) {
    const r = dayR.get(d) ?? 0;
    const pnl = dayUsd.get(d) ?? 0;
    const denom = mode === 'compound' ? (equity > 0 ? equity : initialEquityUsd) : initialEquityUsd;
    const ret = denom > 0 ? pnl / denom : 0;
    equity += pnl;
    dayTimestampsMs.push(d);
    dailyR.push(r);
    dailyNetUsd.push(pnl);
    dailyReturn.push(ret);
  }

  return {
    dayTimestampsMs,
    dailyR,
    dailyNetUsd,
    dailyReturn,
    totalDays: dayTimestampsMs.length,
  };
}

/**
 * Computes Newey-West HAC t-statistic with automatic lag selection `floor(4 * (T/100)^(2/9))`
 * and Bartlett kernel weights.
 */
export function computeNeweyWestHacT(
  series: readonly number[],
  explicitLag?: number
): NeweyWestHacResult {
  const n = series.length;
  if (n === 0) {
    return { n: 0, mean: 0, lag: 0, variance: 0, se: 0, tStat: 0 };
  }
  const mean = series.reduce((s, x) => s + x, 0) / n;
  if (n === 1) {
    return { n: 1, mean, lag: 0, variance: 0, se: 0, tStat: 0 };
  }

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
  const tStat = se > 1e-15 ? mean / se : 0;

  return { n, mean, lag, variance: safeOmega, se, tStat };
}

/**
 * Probabilistic Sharpe Ratio (PSR) and Deflated Sharpe Ratio (DSR)
 * per Bailey & López de Prado (2014), accounting for skewness, kurtosis,
 * sample length `T`, and global multiple-testing trial counter `K`.
 */
export function computePsrDsr(
  dailyReturns: readonly number[],
  trialCountK = 0,
  opts?: { periodsPerYear?: number; trialSrStd?: number }
): PsrDsrResult {
  const periodsPerYear = opts?.periodsPerYear ?? 365;
  const n = dailyReturns.length;
  const effectiveK = Math.max(0, Math.trunc(trialCountK));
  if (n < 3) {
    return {
      n,
      meanDailyReturn: 0,
      stdDailyReturn: 0,
      skewness: 0,
      kurtosis: 3,
      srDaily: 0,
      sharpeAnnualized: 0,
      srStdErr: 0,
      psrVsZero: 0.5,
      srStarDaily: 0,
      trialCountK: effectiveK,
      dsr: 0.5,
    };
  }

  const mean = dailyReturns.reduce((s, x) => s + x, 0) / n;
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const x of dailyReturns) {
    const d = x - mean;
    const d2 = d * d;
    m2 += d2;
    m3 += d2 * d;
    m4 += d2 * d2;
  }
  const popVar = m2 / n;
  const sampleVar = m2 / (n - 1);
  const std = Math.sqrt(Math.max(0, sampleVar));
  if (std <= 1e-15 || popVar <= 1e-30) {
    return {
      n,
      meanDailyReturn: mean,
      stdDailyReturn: std,
      skewness: 0,
      kurtosis: 3,
      srDaily: 0,
      sharpeAnnualized: 0,
      srStdErr: 0,
      psrVsZero: mean > 0 ? 1 : mean < 0 ? 0 : 0.5,
      srStarDaily: 0,
      trialCountK: effectiveK,
      dsr: mean > 0 ? 1 : mean < 0 ? 0 : 0.5,
    };
  }

  const popStd = Math.sqrt(popVar);
  const skewness = m3 / n / Math.pow(popStd, 3);
  const kurtosis = m4 / n / (popVar * popVar); // raw kurtosis (normal = 3)
  const srDaily = mean / std;
  const sharpeAnnualized = srDaily * Math.sqrt(periodsPerYear);

  const denomVar = Math.max(
    1e-12,
    (1 - skewness * srDaily + ((kurtosis - 1) / 4) * srDaily * srDaily) / (n - 1)
  );
  const srStdErr = Math.sqrt(denomVar);
  const psrVsZero = normalCdf(srDaily / srStdErr);

  let srStarDaily = 0;
  if (effectiveK >= 2) {
    const sigmaSr =
      opts?.trialSrStd !== undefined && opts.trialSrStd > 0
        ? opts.trialSrStd
        : 1 / Math.sqrt(n - 1);
    const z1 = normalInvCdf(1 - 1 / effectiveK);
    const z2 = normalInvCdf(1 - 1 / (effectiveK * Math.E));
    srStarDaily = sigmaSr * ((1 - EULER_MASCHERONI) * z1 + EULER_MASCHERONI * z2);
  }
  const dsr = normalCdf((srDaily - srStarDaily) / srStdErr);

  return {
    n,
    meanDailyReturn: mean,
    stdDailyReturn: std,
    skewness,
    kurtosis,
    srDaily,
    sharpeAnnualized,
    srStdErr,
    psrVsZero,
    srStarDaily,
    trialCountK: effectiveK,
    dsr,
  };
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

function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const pos = Math.max(0, Math.min(1, q)) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  const w = pos - lo;
  return sorted[lo] * (1 - w) + sorted[hi] * w;
}

/**
 * Deterministic circular moving block bootstrap for mean `Avg Net R` and confidence intervals.
 * Note: keep `iterations` small in unit tests / `--smoke`; pass `10_000` only in local full CLI runs.
 */
export function runBlockBootstrapMeanR(
  values: readonly number[],
  opts?: { iterations?: number; blockSize?: number; seed?: number }
): BlockBootstrapResult {
  const n = values.length;
  const iterations = Math.max(1, Math.trunc(opts?.iterations ?? 1000));
  const blockSize = Math.max(1, Math.min(Math.max(1, n), Math.trunc(opts?.blockSize ?? 3)));
  const seed = Math.trunc(opts?.seed ?? 42);

  if (n === 0) {
    return {
      iterations,
      blockSize,
      seed,
      observedMean: 0,
      bootMean: 0,
      ci95Low: 0,
      ci95High: 0,
      p05: 0,
      p50: 0,
      p95: 0,
    };
  }

  const observedMean = values.reduce((s, x) => s + x, 0) / n;
  const rng = mulberry32(seed);
  const bootMeans = new Float64Array(iterations);
  const blocksNeeded = Math.ceil(n / blockSize);

  for (let b = 0; b < iterations; b++) {
    let sum = 0;
    let count = 0;
    for (let k = 0; k < blocksNeeded && count < n; k++) {
      const startIdx = Math.floor(rng() * n);
      for (let j = 0; j < blockSize && count < n; j++) {
        sum += values[(startIdx + j) % n];
        count += 1;
      }
    }
    bootMeans[b] = sum / n;
  }

  const sorted = Array.from(bootMeans).sort((a, b) => a - b);
  const bootMean = sorted.reduce((s, x) => s + x, 0) / iterations;

  return {
    iterations,
    blockSize,
    seed,
    observedMean,
    bootMean,
    ci95Low: quantileSorted(sorted, 0.025),
    ci95High: quantileSorted(sorted, 0.975),
    p05: quantileSorted(sorted, 0.05),
    p50: quantileSorted(sorted, 0.5),
    p95: quantileSorted(sorted, 0.95),
  };
}

/**
 * Computes one-way event-clustered SE & t-statistic (`48h`–`72h` windows for simultaneous `C2` trades),
 * plus distinct event count `G` and Kish effective sample size `N_eff`.
 */
export function computeEventClusteredStats(
  trades: readonly EventClusterTradeInput[],
  clusterWindowHours = 48
): EventClusteredStatsResult {
  const n = trades.length;
  if (n === 0) {
    return {
      totalTrades: 0,
      distinctEvents: 0,
      clusterWindowHours,
      nEff: 0,
      meanR: 0,
      clusteredSe: 0,
      clusteredT: 0,
      naiveSe: 0,
      naiveT: 0,
    };
  }

  const sorted = [...trades].sort((a, b) => a.entryTsMs - b.entryTsMs);
  const windowMs = Math.max(1, clusterWindowHours) * 3_600_000;
  const meanR = sorted.reduce((s, t) => s + t.netR, 0) / n;

  const clusters: Array<{ startTsMs: number; size: number; residSum: number }> = [];
  for (const t of sorted) {
    const last = clusters.length > 0 ? clusters[clusters.length - 1] : null;
    if (!last || t.entryTsMs - last.startTsMs > windowMs) {
      clusters.push({
        startTsMs: t.entryTsMs,
        size: 1,
        residSum: t.netR - meanR,
      });
    } else {
      last.size += 1;
      last.residSum += t.netR - meanR;
    }
  }

  const g = clusters.length;
  const sumM2 = clusters.reduce((s, c) => s + c.size * c.size, 0);
  const nEff = sumM2 > 0 ? (n * n) / sumM2 : 0;

  let naiveVarSum = 0;
  for (const t of sorted) naiveVarSum += (t.netR - meanR) * (t.netR - meanR);
  const naiveSe = n > 1 ? Math.sqrt(naiveVarSum / (n - 1) / n) : 0;
  const naiveT = naiveSe > 1e-15 ? meanR / naiveSe : 0;

  let clusteredSe = naiveSe;
  if (g >= 2) {
    const sqClusterResid = clusters.reduce((s, c) => s + c.residSum * c.residSum, 0);
    const varMean = (g / (g - 1)) * (sqClusterResid / (n * n));
    clusteredSe = Math.sqrt(Math.max(0, varMean));
  }
  const clusteredT = clusteredSe > 1e-15 ? meanR / clusteredSe : 0;

  return {
    totalTrades: n,
    distinctEvents: g,
    clusterWindowHours,
    nEff,
    meanR,
    clusteredSe,
    clusteredT,
    naiveSe,
    naiveT,
  };
}

export function computePearsonCorrelation(xs: readonly number[], ys: readonly number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return 0;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i];
    sy += ys[i];
  }
  const mx = sx / n;
  const my = sy / n;
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const denom = Math.sqrt(dx2 * dy2);
  if (denom <= 1e-15) return 0;
  return Math.max(-1, Math.min(1, num / denom));
}

export function computeDailyCorrelationMatrix(
  seriesByName: Record<string, readonly number[]>
): Record<string, Record<string, number>> {
  const names = Object.keys(seriesByName);
  const matrix: Record<string, Record<string, number>> = {};
  for (const a of names) {
    matrix[a] = {};
    for (const b of names) {
      matrix[a][b] =
        a === b
          ? 1
          : Number(computePearsonCorrelation(seriesByName[a], seriesByName[b]).toFixed(6));
    }
  }
  return matrix;
}

export function extractSleeveDailyRSeries(
  positions: readonly PositionRecord[],
  fourWayTrades: readonly TradeFourWayR[],
  startMs: number,
  endMs: number
): Record<'PORTFOLIO' | 'E1_PURE' | 'S4B_XSEC' | 'S4B_LONG' | 'S4B_SHORT', number[]> {
  const byId = new Map<string, TradeFourWayR>();
  for (const t of fourWayTrades) byId.set(t.positionId, t);

  const buckets: Record<
    'PORTFOLIO' | 'E1_PURE' | 'S4B_XSEC' | 'S4B_LONG' | 'S4B_SHORT',
    Map<number, number>
  > = {
    PORTFOLIO: new Map(),
    E1_PURE: new Map(),
    S4B_XSEC: new Map(),
    S4B_LONG: new Map(),
    S4B_SHORT: new Map(),
  };

  for (const p of positions) {
    const t = byId.get(p.id);
    if (!t) continue;
    const dayKey = Math.floor((p.closedAtMs ?? p.openedAtMs) / DAY_MS_STATS) * DAY_MS_STATS;
    buckets.PORTFOLIO.set(dayKey, (buckets.PORTFOLIO.get(dayKey) ?? 0) + t.net_true_R);
    if (p.sleeve === 'S4B_XSEC') {
      buckets.S4B_XSEC.set(dayKey, (buckets.S4B_XSEC.get(dayKey) ?? 0) + t.net_true_R);
      if (p.side === 'LONG') {
        buckets.S4B_LONG.set(dayKey, (buckets.S4B_LONG.get(dayKey) ?? 0) + t.net_true_R);
      } else {
        buckets.S4B_SHORT.set(dayKey, (buckets.S4B_SHORT.get(dayKey) ?? 0) + t.net_true_R);
      }
    } else {
      buckets.E1_PURE.set(dayKey, (buckets.E1_PURE.get(dayKey) ?? 0) + t.net_true_R);
    }
  }

  const firstDay = Math.floor(startMs / DAY_MS_STATS) * DAY_MS_STATS;
  const lastDay = Math.floor(endMs / DAY_MS_STATS) * DAY_MS_STATS;
  const out: Record<'PORTFOLIO' | 'E1_PURE' | 'S4B_XSEC' | 'S4B_LONG' | 'S4B_SHORT', number[]> = {
    PORTFOLIO: [],
    E1_PURE: [],
    S4B_XSEC: [],
    S4B_LONG: [],
    S4B_SHORT: [],
  };

  for (let d = firstDay; d <= lastDay; d += DAY_MS_STATS) {
    out.PORTFOLIO.push(buckets.PORTFOLIO.get(d) ?? 0);
    out.E1_PURE.push(buckets.E1_PURE.get(d) ?? 0);
    out.S4B_XSEC.push(buckets.S4B_XSEC.get(d) ?? 0);
    out.S4B_LONG.push(buckets.S4B_LONG.get(d) ?? 0);
    out.S4B_SHORT.push(buckets.S4B_SHORT.get(d) ?? 0);
  }
  return out;
}

export interface AsymmetricWinnerMissOptions {
  missRatePct?: number;
  iterations?: number;
  seed?: number;
}

export interface AsymmetricWinnerMissResult {
  missRatePct: number;
  iterations: number;
  seed: number;
  totalTrades: number;
  winnerCount: number;
  loserCount: number;
  observedNetR: number;
  meanNetR: number;
  p05NetR: number;
  p50NetR: number;
  p95NetR: number;
  meanProfitFactor: number;
  p05ProfitFactor: number;
  meanSharpePerTrade: number;
}

/**
 * Deterministic stress test that randomly drops `missRatePct`% of winning trades (`netR > 0`)
 * while retaining 100% of losing trades (`netR <= 0`) to quantify execution/fill-miss asymmetry.
 */
export function runAsymmetricWinnerMissStress(
  netRs: readonly number[],
  opts?: AsymmetricWinnerMissOptions
): AsymmetricWinnerMissResult {
  const missRatePct = Math.max(0, Math.min(100, opts?.missRatePct ?? 15));
  const iterations = Math.max(1, Math.trunc(opts?.iterations ?? 1000));
  const seed = Math.trunc(opts?.seed ?? 42);
  const missProb = missRatePct / 100;

  let winnerCount = 0;
  let loserCount = 0;
  let observedNetR = 0;
  for (const r of netRs) {
    if (!Number.isFinite(r)) continue;
    observedNetR += r;
    if (r > 0) winnerCount += 1;
    else loserCount += 1;
  }
  const totalTrades = winnerCount + loserCount;
  if (totalTrades === 0) {
    return {
      missRatePct,
      iterations,
      seed,
      totalTrades: 0,
      winnerCount: 0,
      loserCount: 0,
      observedNetR: 0,
      meanNetR: 0,
      p05NetR: 0,
      p50NetR: 0,
      p95NetR: 0,
      meanProfitFactor: 0,
      p05ProfitFactor: 0,
      meanSharpePerTrade: 0,
    };
  }

  const rng = mulberry32(seed);
  const netRSamples: number[] = [];
  const pfSamples: number[] = [];
  let sumNetR = 0;
  let sumPf = 0;
  let sumSharpe = 0;

  for (let it = 0; it < iterations; it++) {
    let pos = 0;
    let neg = 0;
    let kept = 0;
    let sum = 0;
    let sumSq = 0;
    for (let i = 0; i < netRs.length; i++) {
      const r = netRs[i];
      if (!Number.isFinite(r)) continue;
      if (r > 0 && rng() < missProb) continue;
      kept += 1;
      sum += r;
      sumSq += r * r;
      if (r > 0) pos += r;
      else if (r < 0) neg += Math.abs(r);
    }
    const pf = neg > 0 ? pos / neg : pos > 0 ? 100 : 0;
    const mean = kept > 0 ? sum / kept : 0;
    const variance = kept > 1 ? Math.max(0, (sumSq - kept * mean * mean) / (kept - 1)) : 0;
    const sharpe = variance > 1e-12 ? (mean / Math.sqrt(variance)) * Math.sqrt(kept) : 0;
    netRSamples.push(sum);
    pfSamples.push(pf);
    sumNetR += sum;
    sumPf += pf;
    sumSharpe += sharpe;
  }

  netRSamples.sort((a, b) => a - b);
  pfSamples.sort((a, b) => a - b);

  return {
    missRatePct,
    iterations,
    seed,
    totalTrades,
    winnerCount,
    loserCount,
    observedNetR,
    meanNetR: sumNetR / iterations,
    p05NetR: quantileSorted(netRSamples, 0.05),
    p50NetR: quantileSorted(netRSamples, 0.5),
    p95NetR: quantileSorted(netRSamples, 0.95),
    meanProfitFactor: sumPf / iterations,
    p05ProfitFactor: quantileSorted(pfSamples, 0.05),
    meanSharpePerTrade: sumSharpe / iterations,
  };
}

export function evaluateMainnetGatesG1ToG5(input: GateScorecardInput): MainnetGateResult {
  if (input.presetId && COST_PRESETS[input.presetId]?.diagnosticOnly) {
    throw new Error(
      `evaluateMainnetGatesG1ToG5: preset "${input.presetId}" is diagnosticOnly and cannot be used as sole promotion gate input`
    );
  }
  const g1 =
    input.sharpeAnnualized >= 0.8 && input.psrVsZeroPct >= 95.0 && input.hacT >= 2.0
      ? 'PASS'
      : 'FAIL';
  const g2 = input.era1Pf >= 1.15 && input.era2Pf >= 1.15 ? 'PASS' : 'FAIL';
  const g3 = input.e1Pf >= 1.1 && input.s4bPf >= 1.1 ? 'PASS' : 'FAIL';
  const effectiveAvgR =
    typeof input.avgNetPortfolioR === 'number' && Number.isFinite(input.avgNetPortfolioR)
      ? Math.min(input.avgNetTrueR, input.avgNetPortfolioR)
      : input.avgNetTrueR;
  const g4 = effectiveAvgR >= 0.12 ? 'PASS' : 'FAIL';
  const g5 =
    input.mc1yProbDd25Pct === null
      ? 'PENDING_LOCAL_MC'
      : input.mc1yProbDd25Pct <= 15.0
        ? 'PASS'
        : 'FAIL';

  const list = [g1, g2, g3, g4, ...(g5 === 'PENDING_LOCAL_MC' ? [] : [g5])];
  const passedCount = list.filter((x) => x === 'PASS').length;
  return {
    G1_SIGNIFICANCE: g1,
    G2_REGIME_24M: g2,
    G3_DUAL_SLEEVE: g3,
    G4_MARGIN: g4,
    G5_TAIL_RISK_1Y: g5,
    passedCount,
    evaluatedCount: list.length,
  };
}
