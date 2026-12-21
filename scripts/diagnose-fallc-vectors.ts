import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { OhlcvBar } from '../src/shared/types.ts';
import { normalizeBybitSymbol } from '../src/shared/universe.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import { loadTrialRegister } from '../src/server/research/handoverWriter.ts';
import {
  buildCausalPitUniverse,
  buildMonthlyPitUniverseSchedule,
  formatUtcMonthKey,
  type PitMonthlySchedule,
} from '../src/server/research/pitUniverse.ts';
import {
  DAY_MS,
  DEFAULT_RESEARCH_PIT_DB_PATH,
  ResearchPitStore,
} from '../src/server/research/researchPitStore.ts';

type SleeveBucket = 'E1_PURE' | 'S4B_SHORT';
type DirectionBucket = 'LONG' | 'SHORT';
type ExtBucket = '< 0R' | '0–1R' | '1–2R' | '2–3R' | '> 3R' | 'N/A';
type BtcTrendBucket = 'BTC > EMA200(1h)' | 'BTC <= EMA200(1h)' | 'N/A';
type BtcRetBucket = 'Dump (< -2%)' | 'Flat (-2% bis +2%)' | 'Pump (> +2%)' | 'N/A';
type BtcVolBucket = 'Low (< 33%)' | 'Mid (33–66%)' | 'High (> 66%)' | 'N/A';
type SlotRankBucket = 'Slot #1' | 'Slot #2' | 'Slot #3+';
type TotalSlotBucket = 'Total #1' | 'Total #2' | 'Total #3+';
type ClusterBucket = 'Solo-SL (1)' | '2er-Cluster' | '3+-Cluster';
type PitRankBucket = 'Rank 1–5' | 'Rank 6–15' | 'Rank 16–30' | 'Rank 31+' | 'Unranked';
type CoinAtrBucket = '< 0.8%' | '0.8–1.5%' | '1.5–2.5%' | '> 2.5%' | 'N/A';
type SessionBucket = 'Asia (00–08)' | 'EU (08–14)' | 'US (14–21)' | 'Late (21–00)';
type WeekdayBucket = 'Mon–Fri' | 'Sat–Sun';

const EXT_BUCKETS: readonly ExtBucket[] = ['< 0R', '0–1R', '1–2R', '2–3R', '> 3R'];
const BTC_TREND_BUCKETS: readonly BtcTrendBucket[] = ['BTC > EMA200(1h)', 'BTC <= EMA200(1h)'];
const BTC_RET_BUCKETS: readonly BtcRetBucket[] = [
  'Dump (< -2%)',
  'Flat (-2% bis +2%)',
  'Pump (> +2%)',
];
const BTC_VOL_BUCKETS: readonly BtcVolBucket[] = ['Low (< 33%)', 'Mid (33–66%)', 'High (> 66%)'];
const SAME_DIR_SLOT_BUCKETS: readonly SlotRankBucket[] = ['Slot #1', 'Slot #2', 'Slot #3+'];
const TOTAL_SLOT_BUCKETS: readonly TotalSlotBucket[] = ['Total #1', 'Total #2', 'Total #3+'];
const CLUSTER_BUCKETS: readonly ClusterBucket[] = ['Solo-SL (1)', '2er-Cluster', '3+-Cluster'];
const PIT_RANK_BUCKETS: readonly PitRankBucket[] = [
  'Rank 1–5',
  'Rank 6–15',
  'Rank 16–30',
  'Rank 31+',
  'Unranked',
];
const COIN_ATR_BUCKETS: readonly CoinAtrBucket[] = ['< 0.8%', '0.8–1.5%', '1.5–2.5%', '> 2.5%'];
const SESSION_BUCKETS: readonly SessionBucket[] = [
  'Asia (00–08)',
  'EU (08–14)',
  'US (14–21)',
  'Late (21–00)',
];
const WEEKDAY_BUCKETS: readonly WeekdayBucket[] = ['Mon–Fri', 'Sat–Sun'];

const WARMUP_DAYS_FOR_BTC_INDICATORS = 45;
const WARMUP_DAYS_FOR_SYMBOL_BARS = 10;
const BTC_VOL_WINDOW_BARS = 30 * 24; // 720 closed 1h bars (30 days)
const ATR_PERIOD = 14;
const EMA_PERIOD = 200;
const CLUSTER_WINDOW_MS = ONE_HOUR_MS; // 60 minutes

/**
 * Exact compact trade schema emitted by `scripts/diagnose-fallc-baseline.ts` (`--out-trades`).
 */
export interface BaselineTradeDumpRow {
  positionId: string;
  symbol: string;
  sleeve: SleeveBucket;
  rawSleeve: string;
  side: string;
  openedAtMs: number;
  closedAtMs: number;
  entryDate?: string;
  exitDate?: string;
  halfYear?: string;
  era?: string;
  costTier?: string;
  rawCloseReason: string;
  exitBucket: string;
  entryPrice: number;
  initialSlPrice: number;
  exitPrice: number | null;
  oneR: number;
  slDistPct?: number;
  holdHours?: number;
  grossR: number;
  feeSlipR: number;
  fundingR: number;
  netR: number;
  mfeR?: number;
  maeR?: number;
}

interface MetricStats {
  n: number;
  winRatePct: number;
  grossR: number;
  feeSlipR: number;
  fundingR: number;
  netR: number;
  avgNetR: number;
  pf: number | 'INF';
}

interface ClusterStats extends MetricStats {
  clusterCount: number;
  slSharePct: number;
}

interface VectorBreakdown<B extends string> {
  TOTAL: Record<B, MetricStats>;
  E1_PURE: Record<B, MetricStats>;
  S4B_SHORT: Record<B, MetricStats>;
}

interface EnrichedTrade {
  trade: BaselineTradeDumpRow;
  symbol: string;
  sleeve: SleeveBucket;
  direction: DirectionBucket;
  riskDist: number;
  isSl: boolean;
  // Vector 1
  preExt4hR: number | null;
  preExt12hR: number | null;
  preExt24hR: number | null;
  ext12hBucket: ExtBucket;
  ext24hBucket: ExtBucket;
  ext4hBucket: ExtBucket;
  // Vector 2
  btcTrend: BtcTrendBucket;
  btcRet24hPct: number | null;
  btcRetBucket: BtcRetBucket;
  btcVolPctRank: number | null;
  btcVolBucket: BtcVolBucket;
  // Vector 3
  sameDirConcurrentBefore: number;
  totalConcurrentBefore: number;
  sameDirSlotBucket: SlotRankBucket;
  totalSlotBucket: TotalSlotBucket;
  // Vector 4
  pitRank: number | null;
  pitRankBucket: PitRankBucket;
  coinAtrPct: number | null;
  coinAtrBucket: CoinAtrBucket;
  // Vector 5
  sessionBucket: SessionBucket;
  weekdayBucket: WeekdayBucket;
}

interface IndicatorSeries {
  bars: OhlcvBar[];
  ema200: Array<number | null>;
  atr14: Array<number | null>;
  atrPct: Array<number | null>; // ATR(14) / close (ratio, e.g. 0.015 = 1.5%)
}

function round4(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(4)) : 0;
}

function round2(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function fmtNum(n: number, decimals = 2): string {
  return Number.isFinite(n) ? n.toFixed(decimals) : '0.00';
}

function fmtPf(pf: number | 'INF'): string {
  return pf === 'INF' ? 'INF' : pf.toFixed(2);
}

function fmtDateUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function writeFileEnsuringDir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function normalizeSleeve(raw: BaselineTradeDumpRow): SleeveBucket {
  if (raw.sleeve === 'S4B_SHORT' || raw.rawSleeve === 'S4B_XSEC') return 'S4B_SHORT';
  return 'E1_PURE';
}

function normalizeDirection(side: string): DirectionBucket {
  return side.trim().toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
}

function isSlExit(row: BaselineTradeDumpRow): boolean {
  const bucket = (row.exitBucket ?? '').trim().toUpperCase();
  if (bucket === 'SL') return true;
  if (bucket.length > 0 && bucket !== 'SONSTIGE') return false;
  const raw = (row.rawCloseReason ?? '').trim().toUpperCase();
  return raw === 'SL' || raw.includes('STOP_LOSS') || raw.includes('HW_SL');
}

function computeStats(rows: readonly EnrichedTrade[]): MetricStats {
  const n = rows.length;
  if (n === 0) {
    return {
      n: 0,
      winRatePct: 0,
      grossR: 0,
      feeSlipR: 0,
      fundingR: 0,
      netR: 0,
      avgNetR: 0,
      pf: 0,
    };
  }

  let grossSum = 0;
  let feeSum = 0;
  let fundSum = 0;
  let netSum = 0;
  let wins = 0;
  let winSum = 0;
  let lossSum = 0;

  for (const r of rows) {
    const t = r.trade;
    grossSum += t.grossR;
    feeSum += t.feeSlipR;
    fundSum += t.fundingR;
    netSum += t.netR;
    if (t.netR > 0) {
      wins += 1;
      winSum += t.netR;
    } else if (t.netR < 0) {
      lossSum += t.netR;
    }
  }

  const absLoss = Math.abs(lossSum);
  const pf: number | 'INF' =
    absLoss > 0 ? round4(winSum / absLoss) : winSum > 0 ? 'INF' : 0;

  return {
    n,
    winRatePct: round2((wins / n) * 100),
    grossR: round4(grossSum),
    feeSlipR: round4(feeSum),
    fundingR: round4(fundSum),
    netR: round4(netSum),
    avgNetR: round4(netSum / n),
    pf,
  };
}

function buildBreakdown<B extends string>(
  rows: readonly EnrichedTrade[],
  buckets: readonly B[],
  pick: (row: EnrichedTrade) => B
): VectorBreakdown<B> {
  const fill = (subset: readonly EnrichedTrade[]): Record<B, MetricStats> => {
    const out = {} as Record<B, MetricStats>;
    for (const b of buckets) {
      out[b] = computeStats(subset.filter((r) => pick(r) === b));
    }
    return out;
  };
  return {
    TOTAL: fill(rows),
    E1_PURE: fill(rows.filter((r) => r.sleeve === 'E1_PURE')),
    S4B_SHORT: fill(rows.filter((r) => r.sleeve === 'S4B_SHORT')),
  };
}

/**
 * Strictly zero-lookahead binary search for the last closed 1h bar
 * satisfying `bar.open_time + ONE_HOUR_MS <= tsMs`.
 */
function findLastClosedBarIndex(bars: readonly OhlcvBar[], tsMs: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].open_time + ONE_HOUR_MS <= tsMs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * Strictly causal EMA(period) and Wilder ATR(14) series over sorted 1h bars.
 */
function buildIndicatorSeries(bars: OhlcvBar[], emaPeriod = EMA_PERIOD, atrPeriod = ATR_PERIOD): IndicatorSeries {
  const len = bars.length;
  const ema200 = new Array<number | null>(len).fill(null);
  const atr14 = new Array<number | null>(len).fill(null);
  const atrPct = new Array<number | null>(len).fill(null);

  if (len === 0) return { bars, ema200, atr14, atrPct };

  // EMA(200) seeded by SMA of first `emaPeriod` closes
  const k = 2 / (emaPeriod + 1);
  if (len >= emaPeriod) {
    let sum = 0;
    for (let i = 0; i < emaPeriod; i += 1) sum += bars[i].close;
    let prevEma = sum / emaPeriod;
    ema200[emaPeriod - 1] = prevEma;
    for (let i = emaPeriod; i < len; i += 1) {
      prevEma = bars[i].close * k + prevEma * (1 - k);
      ema200[i] = prevEma;
    }
  }

  // Wilder ATR(14)
  if (len >= atrPeriod + 1) {
    let trSum = 0;
    for (let i = 1; i <= atrPeriod; i += 1) {
      const prevClose = bars[i - 1].close;
      const tr = Math.max(
        bars[i].high - bars[i].low,
        Math.abs(bars[i].high - prevClose),
        Math.abs(bars[i].low - prevClose)
      );
      trSum += tr;
    }
    let prevAtr = trSum / atrPeriod;
    atr14[atrPeriod] = prevAtr;
    if (bars[atrPeriod].close > 0) {
      atrPct[atrPeriod] = prevAtr / bars[atrPeriod].close;
    }
    for (let i = atrPeriod + 1; i < len; i += 1) {
      const prevClose = bars[i - 1].close;
      const tr = Math.max(
        bars[i].high - bars[i].low,
        Math.abs(bars[i].high - prevClose),
        Math.abs(bars[i].low - prevClose)
      );
      prevAtr = (prevAtr * (atrPeriod - 1) + tr) / atrPeriod;
      atr14[i] = prevAtr;
      if (bars[i].close > 0) {
        atrPct[i] = prevAtr / bars[i].close;
      }
    }
  }

  return { bars, ema200, atr14, atrPct };
}

function classifyExtBucket(val: number | null): ExtBucket {
  if (val === null || !Number.isFinite(val)) return 'N/A';
  if (val < 0) return '< 0R';
  if (val < 1) return '0–1R';
  if (val < 2) return '1–2R';
  if (val <= 3) return '2–3R';
  return '> 3R';
}

function classifyBtcRetBucket(pct: number | null): BtcRetBucket {
  if (pct === null || !Number.isFinite(pct)) return 'N/A';
  if (pct < -2) return 'Dump (< -2%)';
  if (pct <= 2) return 'Flat (-2% bis +2%)';
  return 'Pump (> +2%)';
}

function classifyBtcVolBucket(pctRank: number | null): BtcVolBucket {
  if (pctRank === null || !Number.isFinite(pctRank)) return 'N/A';
  if (pctRank < 33) return 'Low (< 33%)';
  if (pctRank <= 66) return 'Mid (33–66%)';
  return 'High (> 66%)';
}

function classifyCoinAtrBucket(atrPctPercent: number | null): CoinAtrBucket {
  if (atrPctPercent === null || !Number.isFinite(atrPctPercent)) return 'N/A';
  if (atrPctPercent < 0.8) return '< 0.8%';
  if (atrPctPercent < 1.5) return '0.8–1.5%';
  if (atrPctPercent <= 2.5) return '1.5–2.5%';
  return '> 2.5%';
}

function classifyPitRankBucket(rank: number | null): PitRankBucket {
  if (rank === null || !Number.isFinite(rank)) return 'Unranked';
  if (rank <= 5) return 'Rank 1–5';
  if (rank <= 15) return 'Rank 6–15';
  if (rank <= 30) return 'Rank 16–30';
  return 'Rank 31+';
}

function classifySession(tsMs: number): SessionBucket {
  const hour = new Date(tsMs).getUTCHours();
  if (hour < 8) return 'Asia (00–08)';
  if (hour < 14) return 'EU (08–14)';
  if (hour < 21) return 'US (14–21)';
  return 'Late (21–00)';
}

function classifyWeekday(tsMs: number): WeekdayBucket {
  const day = new Date(tsMs).getUTCDay();
  return day === 0 || day === 6 ? 'Sat–Sun' : 'Mon–Fri';
}

function computeRollingPercentile(
  values: readonly (number | null)[],
  endIdx: number,
  windowSize: number
): number | null {
  const current = values[endIdx];
  if (current === null || !Number.isFinite(current)) return null;
  const start = Math.max(0, endIdx - windowSize + 1);
  let validCount = 0;
  let leCount = 0;
  for (let i = start; i <= endIdx; i += 1) {
    const v = values[i];
    if (v === null || !Number.isFinite(v)) continue;
    validCount += 1;
    if (v <= current) leCount += 1;
  }
  if (validCount < 24) return null;
  return (leCount / validCount) * 100;
}

/**
 * Builds monthly causal PIT rank maps matching `buildMonthlyPitUniverseSchedule`
 * (same `minMaturityDays=180`, `medianTurnoverDays=180`, `enterTopN=40`, `exitKeepTopN=50`).
 */
function buildMonthlyPitRankMaps(
  store: ResearchPitStore,
  startMs: number,
  endMs: number
): {
  schedule: PitMonthlySchedule;
  rankByMonthKey: Map<string, Map<string, number>>;
  monthEntries: Array<{ monthKey: string; asOfMs: number; rankMap: Map<string, number> }>;
} {
  const schedule = buildMonthlyPitUniverseSchedule(store, {
    startMs,
    endMs,
    minMaturityDays: 180,
    medianTurnoverDays: 180,
    enterTopN: 40,
    exitKeepTopN: 50,
  });

  const rankByMonthKey = new Map<string, Map<string, number>>();
  const monthEntries: Array<{ monthKey: string; asOfMs: number; rankMap: Map<string, number> }> = [];
  let prevUniverse: string[] = [];

  for (const m of schedule.months) {
    const snap = buildCausalPitUniverse(store, {
      asOfMs: m.asOfMs,
      minMaturityDays: 180,
      medianTurnoverDays: 180,
      enterTopN: 40,
      exitKeepTopN: 50,
      prevUniverse,
    });
    const rankMap = new Map<string, number>();
    for (const r of snap.ranked) {
      rankMap.set(normalizeBybitSymbol(r.symbol), r.rank);
    }
    rankByMonthKey.set(m.monthKey, rankMap);
    monthEntries.push({ monthKey: m.monthKey, asOfMs: m.asOfMs, rankMap });
    prevUniverse = snap.symbols;
  }

  return { schedule, rankByMonthKey, monthEntries };
}

function resolvePitRankForTrade(
  pitMaps: ReturnType<typeof buildMonthlyPitRankMaps>,
  symbol: string,
  tsMs: number
): number | null {
  const key = formatUtcMonthKey(tsMs);
  let rankMap = pitMaps.rankByMonthKey.get(key);
  if (!rankMap) {
    for (const entry of pitMaps.monthEntries) {
      if (entry.asOfMs <= tsMs) rankMap = entry.rankMap;
      else break;
    }
  }
  if (!rankMap) return null;
  const r = rankMap.get(normalizeBybitSymbol(symbol));
  return r === undefined ? null : r;
}

function computeClusterStops(rows: readonly EnrichedTrade[]): {
  totalSlTrades: number;
  totalClusters: number;
  buckets: Record<ClusterBucket, ClusterStats>;
  bySleeve: {
    E1_PURE: { totalSlTrades: number; clusters: Record<ClusterBucket, number> };
    S4B_SHORT: { totalSlTrades: number; clusters: Record<ClusterBucket, number> };
  };
} {
  const slRows = rows
    .filter((r) => r.isSl)
    .slice()
    .sort(
      (a, b) =>
        a.trade.closedAtMs - b.trade.closedAtMs ||
        a.trade.positionId.localeCompare(b.trade.positionId)
    );

  const clusters: EnrichedTrade[][] = [];
  for (const r of slRows) {
    const prevCluster = clusters[clusters.length - 1];
    if (!prevCluster) {
      clusters.push([r]);
      continue;
    }
    const prevTrade = prevCluster[prevCluster.length - 1];
    const sameHourBar =
      Math.floor(r.trade.closedAtMs / ONE_HOUR_MS) ===
      Math.floor(prevTrade.trade.closedAtMs / ONE_HOUR_MS);
    const within60Min = r.trade.closedAtMs - prevTrade.trade.closedAtMs <= CLUSTER_WINDOW_MS;
    if (sameHourBar || within60Min) {
      prevCluster.push(r);
    } else {
      clusters.push([r]);
    }
  }

  const bucketTrades: Record<ClusterBucket, EnrichedTrade[]> = {
    'Solo-SL (1)': [],
    '2er-Cluster': [],
    '3+-Cluster': [],
  };
  const bucketClusterCounts: Record<ClusterBucket, number> = {
    'Solo-SL (1)': 0,
    '2er-Cluster': 0,
    '3+-Cluster': 0,
  };
  const bySleeve = {
    E1_PURE: {
      totalSlTrades: slRows.filter((r) => r.sleeve === 'E1_PURE').length,
      clusters: { 'Solo-SL (1)': 0, '2er-Cluster': 0, '3+-Cluster': 0 } as Record<
        ClusterBucket,
        number
      >,
    },
    S4B_SHORT: {
      totalSlTrades: slRows.filter((r) => r.sleeve === 'S4B_SHORT').length,
      clusters: { 'Solo-SL (1)': 0, '2er-Cluster': 0, '3+-Cluster': 0 } as Record<
        ClusterBucket,
        number
      >,
    },
  };

  for (const c of clusters) {
    const label: ClusterBucket =
      c.length === 1 ? 'Solo-SL (1)' : c.length === 2 ? '2er-Cluster' : '3+-Cluster';
    bucketClusterCounts[label] += 1;
    for (const t of c) {
      bucketTrades[label].push(t);
      bySleeve[t.sleeve].clusters[label] += 1;
    }
  }

  const totalSlTrades = slRows.length;
  const buckets = {} as Record<ClusterBucket, ClusterStats>;
  for (const b of CLUSTER_BUCKETS) {
    const base = computeStats(bucketTrades[b]);
    buckets[b] = {
      ...base,
      clusterCount: bucketClusterCounts[b],
      slSharePct: totalSlTrades > 0 ? round2((base.n / totalSlTrades) * 100) : 0,
    };
  }

  return {
    totalSlTrades,
    totalClusters: clusters.length,
    buckets,
    bySleeve,
  };
}

function renderStatsTable<B extends string>(
  title: string,
  firstColLabel: string,
  buckets: readonly B[],
  data: Record<B, MetricStats>
): string[] {
  const lines: string[] = [
    `#### ${title}`,
    '',
    `| ${firstColLabel} | n | WR% | Gross R | Fee/Slip R | Net R | Avg Net R | PF |`,
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const b of buckets) {
    const s = data[b];
    if (b === 'Unranked' && s.n === 0) continue;
    lines.push(
      `| ${b} | ${s.n} | ${fmtNum(s.winRatePct, 1)}% | ${fmtNum(s.grossR)} | ${fmtNum(s.feeSlipR)} | ${fmtNum(s.netR)} | ${fmtNum(s.avgNetR, 3)} | ${fmtPf(s.pf)} |`
    );
  }
  lines.push('');
  return lines;
}

function renderVectorSection<B extends string>(
  heading: string,
  colLabel: string,
  buckets: readonly B[],
  breakdown: VectorBreakdown<B>
): string[] {
  return [
    `### ${heading}`,
    '',
    ...renderStatsTable('Gesamt', colLabel, buckets, breakdown.TOTAL),
    ...renderStatsTable('E1_PURE', colLabel, buckets, breakdown.E1_PURE),
    ...renderStatsTable('S4B_SHORT', colLabel, buckets, breakdown.S4B_SHORT),
  ];
}

function renderClusterSection(cluster: ReturnType<typeof computeClusterStops>): string[] {
  const lines: string[] = [
    '### Vektor 3b – Cluster-Stops (nur SL-Trades, `<= 60 min` / gleiche `1h`-Kerze)',
    '',
    `Gesamtzahl SL-Trades: **${cluster.totalSlTrades}** in **${cluster.totalClusters}** Clustern.`,
    '',
    '| Cluster-Typ | Cluster | n | Anteil SLs % | WR% | Gross R | Fee/Slip R | Net R | Avg Net R | PF |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const b of CLUSTER_BUCKETS) {
    const s = cluster.buckets[b];
    lines.push(
      `| ${b} | ${s.clusterCount} | ${s.n} | ${fmtNum(s.slSharePct, 1)}% | ${fmtNum(s.winRatePct, 1)}% | ${fmtNum(s.grossR)} | ${fmtNum(s.feeSlipR)} | ${fmtNum(s.netR)} | ${fmtNum(s.avgNetR, 3)} | ${fmtPf(s.pf)} |`
    );
  }
  lines.push('');
  lines.push(
    `- Sleeve-Verteilung SL-Trades: \`E1_PURE\` (${cluster.bySleeve.E1_PURE.totalSlTrades}: Solo ${cluster.bySleeve.E1_PURE.clusters['Solo-SL (1)']}, 2er ${cluster.bySleeve.E1_PURE.clusters['2er-Cluster']}, 3+ ${cluster.bySleeve.E1_PURE.clusters['3+-Cluster']}) · \`S4B_SHORT\` (${cluster.bySleeve.S4B_SHORT.totalSlTrades}: Solo ${cluster.bySleeve.S4B_SHORT.clusters['Solo-SL (1)']}, 2er ${cluster.bySleeve.S4B_SHORT.clusters['2er-Cluster']}, 3+ ${cluster.bySleeve.S4B_SHORT.clusters['3+-Cluster']})`
  );
  lines.push('');
  return lines;
}

function findBestAndWorst<B extends string>(
  stats: Record<B, MetricStats>,
  buckets: readonly B[]
): { best: string; worst: string } {
  const populated = buckets
    .map((b) => ({ b, s: stats[b] }))
    .filter((x) => x.s.n > 0);
  if (populated.length === 0) return { best: 'n/a', worst: 'n/a' };
  const sorted = populated.slice().sort((a, b) => b.s.avgNetR - a.s.avgNetR);
  const top = sorted[0];
  const bot = sorted[sorted.length - 1];
  return {
    best: `${top.b} (n=${top.s.n}, avg=${fmtNum(top.s.avgNetR, 3)}R, net=${fmtNum(top.s.netR)}R)`,
    worst: `${bot.b} (n=${bot.s.n}, avg=${fmtNum(bot.s.avgNetR, 3)}R, net=${fmtNum(bot.s.netR)}R)`,
  };
}

function main(): void {
  const { values } = parseArgs({
    options: {
      trades: { type: 'string', default: 'artifacts/fallc_baseline_trades_48m_noks.json' },
      db: { type: 'string', default: DEFAULT_RESEARCH_PIT_DB_PATH },
      'out-md': { type: 'string', default: 'artifacts/fallc_baseline_vectors_48m_noks.md' },
      'out-json': { type: 'string', default: 'artifacts/fallc_baseline_vectors_48m_noks.json' },
      mirror: { type: 'string', default: '' },
    },
  });

  const tradesPath = values.trades?.trim() || 'artifacts/fallc_baseline_trades_48m_noks.json';
  const dbPath = values.db?.trim() || DEFAULT_RESEARCH_PIT_DB_PATH;
  const outMdPath = values['out-md']?.trim() || 'artifacts/fallc_baseline_vectors_48m_noks.md';
  const outJsonPath = values['out-json']?.trim() || 'artifacts/fallc_baseline_vectors_48m_noks.json';
  const mirrorPath = values.mirror?.trim() || '';

  if (!fs.existsSync(tradesPath)) {
    throw new Error(`Trade dump not found: ${tradesPath}`);
  }
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Research PIT SQLite DB not found: ${dbPath}`);
  }

  const t0 = Date.now();
  const register = loadTrialRegister();

  const rawText = fs.readFileSync(tradesPath, 'utf8');
  const parsed = JSON.parse(rawText) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error(`Expected JSON array of trades in ${tradesPath}`);
  }
  const trades = (parsed as BaselineTradeDumpRow[])
    .slice()
    .sort((a, b) => a.openedAtMs - b.openedAtMs || a.positionId.localeCompare(b.positionId));

  if (trades.length === 0) {
    throw new Error(`Trade dump is empty: ${tradesPath}`);
  }

  const minOpenMs = trades.reduce((m, t) => Math.min(m, t.openedAtMs), trades[0].openedAtMs);
  const maxOpenMs = trades.reduce((m, t) => Math.max(m, t.openedAtMs), trades[0].openedAtMs);
  const maxCloseMs = trades.reduce((m, t) => Math.max(m, t.closedAtMs), trades[0].closedAtMs);

  const symbols = Array.from(new Set(trades.map((t) => normalizeBybitSymbol(t.symbol)))).sort();

  const store = new ResearchPitStore(dbPath);
  const seriesBySymbol = new Map<string, IndicatorSeries>();
  let pitMaps: ReturnType<typeof buildMonthlyPitRankMaps>;
  let btcSeries: IndicatorSeries;

  try {
    const btcBars = store.getKlines(
      'BTCUSDT',
      '1h',
      minOpenMs - WARMUP_DAYS_FOR_BTC_INDICATORS * DAY_MS,
      maxOpenMs
    );
    btcSeries = buildIndicatorSeries(btcBars, EMA_PERIOD, ATR_PERIOD);
    seriesBySymbol.set('BTCUSDT', btcSeries);

    for (const sym of symbols) {
      if (sym === 'BTCUSDT') continue;
      const bars = store.getKlines(
        sym,
        '1h',
        minOpenMs - WARMUP_DAYS_FOR_SYMBOL_BARS * DAY_MS,
        maxOpenMs
      );
      seriesBySymbol.set(sym, buildIndicatorSeries(bars, EMA_PERIOD, ATR_PERIOD));
    }

    pitMaps = buildMonthlyPitRankMaps(store, minOpenMs, maxOpenMs);
  } finally {
    store.close();
  }

  // Enrich trades in chronological order (strictly causal)
  const activeTrades: Array<{ symbol: string; direction: DirectionBucket; closedAtMs: number }> = [];
  const enriched: EnrichedTrade[] = [];

  for (const t of trades) {
    const sym = normalizeBybitSymbol(t.symbol);
    const sleeve = normalizeSleeve(t);
    const direction = normalizeDirection(t.side);
    const dirSign = direction === 'LONG' ? 1 : -1;
    const riskDist =
      Number.isFinite(t.oneR) && t.oneR > 0
        ? t.oneR
        : Math.abs(t.entryPrice - t.initialSlPrice);

    // Concurrent-slot calculation (exclude trades already closed at or before entryTs)
    let sameDirBefore = 0;
    let totalBefore = 0;
    for (let i = activeTrades.length - 1; i >= 0; i -= 1) {
      const a = activeTrades[i];
      if (a.closedAtMs <= t.openedAtMs) {
        activeTrades.splice(i, 1);
        continue;
      }
      totalBefore += 1;
      if (a.direction === direction) sameDirBefore += 1;
    }
    const sameDirSlotBucket: SlotRankBucket =
      sameDirBefore === 0 ? 'Slot #1' : sameDirBefore === 1 ? 'Slot #2' : 'Slot #3+';
    const totalSlotBucket: TotalSlotBucket =
      totalBefore === 0 ? 'Total #1' : totalBefore === 1 ? 'Total #2' : 'Total #3+';

    activeTrades.push({ symbol: sym, direction, closedAtMs: t.closedAtMs });

    // Symbol bars for Vektor 1 & Vektor 4b
    const symSeries = seriesBySymbol.get(sym);
    let preExt4hR: number | null = null;
    let preExt12hR: number | null = null;
    let preExt24hR: number | null = null;
    let coinAtrPct: number | null = null;

    if (symSeries && symSeries.bars.length > 0) {
      const lastIdx = findLastClosedBarIndex(symSeries.bars, t.openedAtMs);
      if (lastIdx >= 0) {
        const atrRatio = symSeries.atrPct[lastIdx];
        if (atrRatio !== null && Number.isFinite(atrRatio)) {
          coinAtrPct = round4(atrRatio * 100);
        }
      }
      if (riskDist > 0) {
        const calcExt = (hoursBack: number): number | null => {
          const idx = findLastClosedBarIndex(symSeries.bars, t.openedAtMs - hoursBack * ONE_HOUR_MS);
          if (idx < 0) return null;
          const refClose = symSeries.bars[idx].close;
          if (!Number.isFinite(refClose) || refClose <= 0) return null;
          return round4((dirSign * (t.entryPrice - refClose)) / riskDist);
        };
        preExt4hR = calcExt(4);
        preExt12hR = calcExt(12);
        preExt24hR = calcExt(24);
      }
    }

    // BTC regime for Vektor 2
    let btcTrend: BtcTrendBucket = 'N/A';
    let btcRet24hPct: number | null = null;
    let btcVolPctRank: number | null = null;

    if (btcSeries.bars.length > 0) {
      const btcIdx = findLastClosedBarIndex(btcSeries.bars, t.openedAtMs);
      if (btcIdx >= 0) {
        const btcClose = btcSeries.bars[btcIdx].close;
        const emaVal = btcSeries.ema200[btcIdx];
        if (emaVal !== null && Number.isFinite(emaVal)) {
          btcTrend = btcClose > emaVal ? 'BTC > EMA200(1h)' : 'BTC <= EMA200(1h)';
        }
        const btc24Idx = findLastClosedBarIndex(btcSeries.bars, t.openedAtMs - 24 * ONE_HOUR_MS);
        if (btc24Idx >= 0 && btcSeries.bars[btc24Idx].close > 0) {
          btcRet24hPct = round4(
            ((btcClose - btcSeries.bars[btc24Idx].close) / btcSeries.bars[btc24Idx].close) * 100
          );
        }
        const pctRank = computeRollingPercentile(btcSeries.atrPct, btcIdx, BTC_VOL_WINDOW_BARS);
        if (pctRank !== null) {
          btcVolPctRank = round2(pctRank);
        }
      }
    }

    // PIT Rank for Vektor 4a
    const pitRank = resolvePitRankForTrade(pitMaps, sym, t.openedAtMs);

    enriched.push({
      trade: t,
      symbol: sym,
      sleeve,
      direction,
      riskDist,
      isSl: isSlExit(t),
      preExt4hR,
      preExt12hR,
      preExt24hR,
      ext4hBucket: classifyExtBucket(preExt4hR),
      ext12hBucket: classifyExtBucket(preExt12hR),
      ext24hBucket: classifyExtBucket(preExt24hR),
      btcTrend,
      btcRet24hPct,
      btcRetBucket: classifyBtcRetBucket(btcRet24hPct),
      btcVolPctRank,
      btcVolBucket: classifyBtcVolBucket(btcVolPctRank),
      sameDirConcurrentBefore: sameDirBefore,
      totalConcurrentBefore: totalBefore,
      sameDirSlotBucket,
      totalSlotBucket,
      pitRank,
      pitRankBucket: classifyPitRankBucket(pitRank),
      coinAtrPct,
      coinAtrBucket: classifyCoinAtrBucket(coinAtrPct),
      sessionBucket: classifySession(t.openedAtMs),
      weekdayBucket: classifyWeekday(t.openedAtMs),
    });
  }

  const totalStats = computeStats(enriched);
  const sleeveSummary = {
    E1_PURE: computeStats(enriched.filter((r) => r.sleeve === 'E1_PURE')),
    S4B_SHORT: computeStats(enriched.filter((r) => r.sleeve === 'S4B_SHORT')),
  };

  // Vector breakdowns
  const v1_4h = buildBreakdown(enriched, EXT_BUCKETS, (r) => r.ext4hBucket);
  const v1_12h = buildBreakdown(enriched, EXT_BUCKETS, (r) => r.ext12hBucket);
  const v1_24h = buildBreakdown(enriched, EXT_BUCKETS, (r) => r.ext24hBucket);

  const v2_trend = buildBreakdown(enriched, BTC_TREND_BUCKETS, (r) => r.btcTrend);
  const v2_ret24h = buildBreakdown(enriched, BTC_RET_BUCKETS, (r) => r.btcRetBucket);
  const v2_vol = buildBreakdown(enriched, BTC_VOL_BUCKETS, (r) => r.btcVolBucket);

  const v3_sameDirSlot = buildBreakdown(enriched, SAME_DIR_SLOT_BUCKETS, (r) => r.sameDirSlotBucket);
  const v3_totalSlot = buildBreakdown(enriched, TOTAL_SLOT_BUCKETS, (r) => r.totalSlotBucket);
  const v3_clusterStops = computeClusterStops(enriched);

  const v4_pitRank = buildBreakdown(enriched, PIT_RANK_BUCKETS, (r) => r.pitRankBucket);
  const v4_coinAtr = buildBreakdown(enriched, COIN_ATR_BUCKETS, (r) => r.coinAtrBucket);

  const v5_direction = buildBreakdown(enriched, ['LONG', 'SHORT'] as const, (r) => r.direction);
  const v5_session = buildBreakdown(enriched, SESSION_BUCKETS, (r) => r.sessionBucket);
  const v5_weekday = buildBreakdown(enriched, WEEKDAY_BUCKETS, (r) => r.weekdayBucket);

  const elapsedSec = round2((Date.now() - t0) / 1000);

  const unrankedCount = enriched.filter((r) => r.pitRank === null).length;
  const missingExt12h = enriched.filter((r) => r.preExt12hR === null).length;
  const missingExt24h = enriched.filter((r) => r.preExt24hR === null).length;
  const missingBtcVol = enriched.filter((r) => r.btcVolPctRank === null).length;
  const missingCoinAtr = enriched.filter((r) => r.coinAtrPct === null).length;

  const mdLines: string[] = [
    '# Fall-C Baseline Vektor-Diagnose (Read-Only Post-Processing)',
    '',
    `- **Quelle Trades:** \`${tradesPath}\` (\`n = ${enriched.length}\`)`,
    `- **Quelle DB:** \`${dbPath}\` (\`${symbols.length}\` Symbole + \`BTCUSDT\`, \`${pitMaps.schedule.months.length}\` PIT-Monate)`,
    `- **Zeitraum:** \`${fmtDateUtc(minOpenMs)}\` bis \`${fmtDateUtc(maxCloseMs)}\` (UTC)`,
    `- **Governance:** \`K = ${register.K}\` · \`GATE_PROD_UNTOUCHED = ACTIVE\` · Laufzeit: \`${elapsedSec}s\``,
    `- **Daten-Abdeckung:** Missing Ext12h=\`${missingExt12h}\`, Ext24h=\`${missingExt24h}\`, BTC-VolPct=\`${missingBtcVol}\`, Coin-ATR=\`${missingCoinAtr}\`, Unranked-PIT=\`${unrankedCount}\``,
    '',
    '## Gesamt-Referenz',
    '',
    '| Scope | n | WR% | Gross R | Fee/Slip R | Net R | Avg Net R | PF |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| TOTAL | ${totalStats.n} | ${fmtNum(totalStats.winRatePct, 1)}% | ${fmtNum(totalStats.grossR)} | ${fmtNum(totalStats.feeSlipR)} | ${fmtNum(totalStats.netR)} | ${fmtNum(totalStats.avgNetR, 3)} | ${fmtPf(totalStats.pf)} |`,
    `| E1_PURE | ${sleeveSummary.E1_PURE.n} | ${fmtNum(sleeveSummary.E1_PURE.winRatePct, 1)}% | ${fmtNum(sleeveSummary.E1_PURE.grossR)} | ${fmtNum(sleeveSummary.E1_PURE.feeSlipR)} | ${fmtNum(sleeveSummary.E1_PURE.netR)} | ${fmtNum(sleeveSummary.E1_PURE.avgNetR, 3)} | ${fmtPf(sleeveSummary.E1_PURE.pf)} |`,
    `| S4B_SHORT | ${sleeveSummary.S4B_SHORT.n} | ${fmtNum(sleeveSummary.S4B_SHORT.winRatePct, 1)}% | ${fmtNum(sleeveSummary.S4B_SHORT.grossR)} | ${fmtNum(sleeveSummary.S4B_SHORT.feeSlipR)} | ${fmtNum(sleeveSummary.S4B_SHORT.netR)} | ${fmtNum(sleeveSummary.S4B_SHORT.avgNetR, 3)} | ${fmtPf(sleeveSummary.S4B_SHORT.pf)} |`,
    '',
    '---',
    '',
    '## Vektor 1 – Pre-Entry-Extension („Chasing-Detektor“)',
    '',
    'Gerichteter Pre-Entry-Move in `R`: `dir * (entryPrice - close_at_t_minus_H) / riskDist` (nur strikt geschlossene `1h`-Kerzen).',
    '',
    ...renderVectorSection('1a. 4h Pre-Entry-Extension', '4h Ext', EXT_BUCKETS, v1_4h),
    ...renderVectorSection('1b. 12h Pre-Entry-Extension', '12h Ext', EXT_BUCKETS, v1_12h),
    ...renderVectorSection('1c. 24h Pre-Entry-Extension', '24h Ext', EXT_BUCKETS, v1_24h),
    '---',
    '',
    '## Vektor 2 – BTC-Regime & Volatilitäts-Kontext am Entry',
    '',
    ...renderVectorSection('2a. BTC-Trend (`EMA200` 1h)', 'BTC-Trend', BTC_TREND_BUCKETS, v2_trend),
    ...renderVectorSection('2b. BTC 24h-Return', 'BTC 24h', BTC_RET_BUCKETS, v2_ret24h),
    ...renderVectorSection(
      '2c. BTC-Volatilitätsregime (`ATR(14,1h)/Close`, rollierendes 30d-Perzentil)',
      'BTC Vol-Pct',
      BTC_VOL_BUCKETS,
      v2_vol
    ),
    '---',
    '',
    '## Vektor 3 – Slot-Stacking & Korrelations-Kollaps',
    '',
    ...renderVectorSection(
      '3a. Concurrent-Slot-Rank (gleiche Richtung am Entry)',
      'SameDir Slot',
      SAME_DIR_SLOT_BUCKETS,
      v3_sameDirSlot
    ),
    ...renderVectorSection(
      '3a-alt. Concurrent-Slot-Rank (alle offenen Positionen am Entry)',
      'Total Slot',
      TOTAL_SLOT_BUCKETS,
      v3_totalSlot
    ),
    ...renderClusterSection(v3_clusterStops),
    '---',
    '',
    '## Vektor 4 – PIT-Liquiditätsrang & Coin-Volatilität (`ATR%`)',
    '',
    ...renderVectorSection(
      '4a. Monatlicher PIT-Volumenrang am Entry',
      'PIT-Rang',
      PIT_RANK_BUCKETS,
      v4_pitRank
    ),
    ...renderVectorSection(
      '4b. Coin-Volatilität am Entry (`ATR(14,1h)/Close * 100`)',
      'Coin ATR%',
      COIN_ATR_BUCKETS,
      v4_coinAtr
    ),
    '---',
    '',
    '## Vektor 5 – Richtung, Trading-Sessions & Wochenende',
    '',
    ...renderVectorSection('5a. Richtung', 'Richtung', ['LONG', 'SHORT'] as const, v5_direction),
    ...renderVectorSection('5b. UTC-Session am Entry', 'Session', SESSION_BUCKETS, v5_session),
    ...renderVectorSection('5c. Wochentag vs. Wochenende (UTC)', 'Woche', WEEKDAY_BUCKETS, v5_weekday),
  ];

  const markdown = `${mdLines.join('\n')}\n`;

  const jsonPayload = {
    meta: {
      tradesPath,
      dbPath,
      tradeCount: enriched.length,
      symbolCount: symbols.length,
      pitMonthCount: pitMaps.schedule.months.length,
      fromDateUtc: fmtDateUtc(minOpenMs),
      toDateUtc: fmtDateUtc(maxCloseMs),
      elapsedSec,
      K: register.K,
      gateProdUntouched: 'ACTIVE',
      dataCoverage: {
        missingExt12h,
        missingExt24h,
        missingBtcVol,
        missingCoinAtr,
        unrankedPit: unrankedCount,
      },
    },
    summary: {
      TOTAL: totalStats,
      ...sleeveSummary,
    },
    vector1_preEntryExtension: {
      h4: v1_4h,
      h12: v1_12h,
      h24: v1_24h,
    },
    vector2_btcRegime: {
      trendEma200_1h: v2_trend,
      return24h: v2_ret24h,
      volPercentile30d: v2_vol,
    },
    vector3_slotStacking: {
      sameDirSlot: v3_sameDirSlot,
      totalSlot: v3_totalSlot,
      clusterStops: v3_clusterStops,
    },
    vector4_liquidityAndVol: {
      pitLiquidityRank: v4_pitRank,
      coinAtr14Pct: v4_coinAtr,
    },
    vector5_directionAndTime: {
      direction: v5_direction,
      utcSession: v5_session,
      weekdayVsWeekend: v5_weekday,
    },
  };

  writeFileEnsuringDir(outMdPath, markdown);
  writeFileEnsuringDir(outJsonPath, `${JSON.stringify(jsonPayload, null, 2)}\n`);
  if (mirrorPath) {
    writeFileEnsuringDir(mirrorPath, markdown);
  }

  const s1 = findBestAndWorst(v1_12h.TOTAL, EXT_BUCKETS);
  const s1_24 = findBestAndWorst(v1_24h.TOTAL, EXT_BUCKETS);
  const s2_t = findBestAndWorst(v2_trend.TOTAL, BTC_TREND_BUCKETS);
  const s2_r = findBestAndWorst(v2_ret24h.TOTAL, BTC_RET_BUCKETS);
  const s2_v = findBestAndWorst(v2_vol.TOTAL, BTC_VOL_BUCKETS);
  const s3_s = findBestAndWorst(v3_sameDirSlot.TOTAL, SAME_DIR_SLOT_BUCKETS);
  const s4_r = findBestAndWorst(v4_pitRank.TOTAL, PIT_RANK_BUCKETS);
  const s4_a = findBestAndWorst(v4_coinAtr.TOTAL, COIN_ATR_BUCKETS);
  const s5_d = findBestAndWorst(v5_direction.TOTAL, ['LONG', 'SHORT'] as const);
  const s5_sess = findBestAndWorst(v5_session.TOTAL, SESSION_BUCKETS);
  const s5_wk = findBestAndWorst(v5_weekday.TOTAL, WEEKDAY_BUCKETS);

  console.log(
    [
      `[VECTORS] n=${enriched.length} K=${register.K} GATE_PROD_UNTOUCHED=ACTIVE elapsed=${elapsedSec}s`,
      `[V1 EXT] 12h best=${s1.best} | worst=${s1.worst} || 24h best=${s1_24.best} | worst=${s1_24.worst}`,
      `[V2 BTC] trend best=${s2_t.best} | worst=${s2_t.worst} || ret24h best=${s2_r.best} | worst=${s2_r.worst} || vol best=${s2_v.best} | worst=${s2_v.worst}`,
      `[V3 SLOT] sameDir best=${s3_s.best} | worst=${s3_s.worst} || SL clusters: solo=${v3_clusterStops.buckets['Solo-SL (1)'].n}(${v3_clusterStops.buckets['Solo-SL (1)'].slSharePct}%) 2er=${v3_clusterStops.buckets['2er-Cluster'].n}(${v3_clusterStops.buckets['2er-Cluster'].slSharePct}%) 3+=${v3_clusterStops.buckets['3+-Cluster'].n}(${v3_clusterStops.buckets['3+-Cluster'].slSharePct}%)`,
      `[V4 LIQ/VOL] rank best=${s4_r.best} | worst=${s4_r.worst} || atr best=${s4_a.best} | worst=${s4_a.worst}`,
      `[V5 TIME] dir best=${s5_d.best} | worst=${s5_d.worst} || sess best=${s5_sess.best} | worst=${s5_sess.worst} || week best=${s5_wk.best} | worst=${s5_wk.worst}`,
      `[OUT] md=${outMdPath} json=${outJsonPath}${mirrorPath ? ` mirror=${mirrorPath}` : ''}`,
    ].join('\n')
  );
}

main();
