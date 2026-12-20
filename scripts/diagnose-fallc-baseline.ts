import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type {
  BybitInstrumentSpec,
  OhlcvBar,
  PositionRecord,
  RuntimeConfig,
} from '../src/shared/types.ts';
import { MAJ10_SYMBOLS } from '../src/shared/universe.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import {
  COST_PRESETS,
  type CostTierId,
  type TradeFourWayR,
  classifySymbolCostTier,
} from '../src/server/research/costModel.ts';
import { loadTrialRegister } from '../src/server/research/handoverWriter.ts';
import {
  buildMonthlyPitUniverseSchedule,
  buildVersionedManifest,
  formatUtcMonthKey,
  instrumentsMapFromManifest,
  type PitMonthlySchedule,
  resolvePitUniverseForTs,
} from '../src/server/research/pitUniverse.ts';
import {
  DAY_MS,
  DEFAULT_RESEARCH_PIT_DB_PATH,
  ResearchPitStore,
} from '../src/server/research/researchPitStore.ts';
import { runFullStackReplay } from '../src/server/verification/fullStackReplay.ts';

type SleeveBucket = 'E1_PURE' | 'S4B_SHORT';
type CostTierLabel = 'BTCUSDT' | 'ETHUSDT/SOLUSDT' | 'ALTS';
type ExitReasonBucket = 'SL' | 'Trail/Chandelier' | 'Time-Stop' | 'Delisting' | 'Sonstige';

interface LoadedBenchmarkData {
  symbols: string[];
  bars1hBySymbol: Map<string, OhlcvBar[]>;
  fundingBySymbol: Map<string, Map<number, number>>;
  deliveryTimeBySymbol: Map<string, number>;
  instruments: Map<string, BybitInstrumentSpec>;
  pitSchedule: PitMonthlySchedule;
  startMs: number;
  endMs: number;
}

interface JoinedTradeRow {
  positionId: string;
  symbol: string;
  sleeve: SleeveBucket;
  rawSleeve: string;
  side: string;
  openedAtMs: number;
  closedAtMs: number;
  era: 'Era 1' | 'Era 2';
  costTier: CostTierId;
  costTierLabel: CostTierLabel;
  rawCloseReason: string;
  exitBucket: ExitReasonBucket;
  grossR: number;
  feeSlipR: number;
  fundingR: number;
  netR: number;
  conservationErr: number;
}

interface GroupStats {
  n: number;
  winRatePct: number;
  grossR: number;
  feeSlipR: number;
  fundingR: number;
  netR: number;
  avgNetR: number;
  avgWinR: number;
  avgLossR: number;
  avgFeeR: number;
  pf: number | 'INF';
}

function parseDateMs(raw: string, fallback: string): number {
  const iso = raw.trim() || fallback;
  const full = iso.includes('T') ? iso : `${iso}T00:00:00Z`;
  const ms = Date.parse(full);
  if (!Number.isFinite(ms)) throw new Error(`Invalid date argument: ${raw}`);
  return ms;
}

function round4(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(4)) : 0;
}

function fmtDateUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function fmtNum(n: number, decimals = 4): string {
  return Number.isFinite(n) ? n.toFixed(decimals) : '0';
}

function fmtPf(pf: number | 'INF'): string {
  return pf === 'INF' ? 'INF' : pf.toFixed(4);
}

function classifySleeve(pos: PositionRecord): SleeveBucket {
  return pos.sleeve === 'S4B_XSEC' ? 'S4B_SHORT' : 'E1_PURE';
}

function costTierLabelFromId(tier: CostTierId): CostTierLabel {
  if (tier === 'BTC') return 'BTCUSDT';
  if (tier === 'ETH_SOL') return 'ETHUSDT/SOLUSDT';
  return 'ALTS';
}

function classifyExitReason(
  raw: string | null | undefined,
  pos?: Pick<PositionRecord, 'side' | 'slPrice' | 'lastActiveStopPrice'>,
  grossR?: number
): ExitReasonBucket {
  const upper = (raw ?? '').trim().toUpperCase();
  if (!upper) return 'Sonstige';
  if (upper.includes('DELIST')) return 'Delisting';
  if (upper.includes('TIME_STOP') || upper.includes('TIMESTOP')) return 'Time-Stop';
  if (upper.includes('TRAIL') || upper.includes('CHANDELIER')) return 'Trail/Chandelier';
  if (upper === 'SL' || upper.includes('STOP_LOSS') || upper.includes('HW_SL')) return 'SL';
  if (upper.includes('BYBIT_HARDWARE_EXIT') && pos) {
    if (pos.lastActiveStopPrice != null) {
      const tightened =
        pos.side === 'LONG'
          ? pos.lastActiveStopPrice > pos.slPrice
          : pos.lastActiveStopPrice < pos.slPrice;
      if (tightened) return 'Trail/Chandelier';
    }
    if (grossR !== undefined && grossR > 0) return 'Trail/Chandelier';
    return 'SL';
  }
  return 'Sonstige';
}

function computeGroupStats(rows: readonly JoinedTradeRow[]): GroupStats {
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
      avgWinR: 0,
      avgLossR: 0,
      avgFeeR: 0,
      pf: 0,
    };
  }

  let grossSum = 0;
  let feeSum = 0;
  let fundSum = 0;
  let netSum = 0;
  let wins = 0;
  let losses = 0;
  let winSum = 0;
  let lossSum = 0;

  for (const r of rows) {
    grossSum += r.grossR;
    feeSum += r.feeSlipR;
    fundSum += r.fundingR;
    netSum += r.netR;
    if (r.netR > 0) {
      wins += 1;
      winSum += r.netR;
    } else if (r.netR < 0) {
      losses += 1;
      lossSum += r.netR;
    }
  }

  const absLoss = Math.abs(lossSum);
  const pf: number | 'INF' =
    absLoss > 0 ? round4(winSum / absLoss) : winSum > 0 ? 'INF' : 0;

  return {
    n,
    winRatePct: round4((wins / n) * 100),
    grossR: round4(grossSum),
    feeSlipR: round4(feeSum),
    fundingR: round4(fundSum),
    netR: round4(netSum),
    avgNetR: round4(netSum / n),
    avgWinR: wins > 0 ? round4(winSum / wins) : 0,
    avgLossR: losses > 0 ? round4(lossSum / losses) : 0,
    avgFeeR: round4(feeSum / n),
    pf,
  };
}

/**
 * Deterministic 14-day replay slice (with 680h warmup bars) matching
 * `scripts/benchmark-fallc-ticket2.ts --smoke`.
 */
function buildSmokeMarketSlice(): LoadedBenchmarkData {
  const symbols = [...MAJ10_SYMBOLS];
  const baseOpenMs = Date.UTC(2026, 7, 1, 0, 0, 0);
  const warmupBars = 680;
  const evalBars = 14 * 24;
  const totalBars = warmupBars + evalBars;
  const startMs = baseOpenMs + warmupBars * ONE_HOUR_MS;
  const endMs = baseOpenMs + (totalBars - 2) * ONE_HOUR_MS;

  const bars1hBySymbol = new Map<string, OhlcvBar[]>();
  const fundingBySymbol = new Map<string, Map<number, number>>();
  const instruments = new Map<string, BybitInstrumentSpec>();
  const deliveryTimeBySymbol = new Map<string, number>();

  deliveryTimeBySymbol.set(symbols[symbols.length - 1], startMs + 9 * DAY_MS);

  symbols.forEach((sym, symIdx) => {
    const bars: OhlcvBar[] = [];
    let p = 100 + symIdx * 20;
    for (let i = 0; i < totalBars; i++) {
      const cyc = (i + symIdx * 3) % 72;
      let r = 0.0045;
      if (cyc >= 14 && cyc <= 15) r = -0.003;
      else if (cyc >= 24 && cyc <= 26) r = -0.0075;
      else if (cyc === 27 || cyc === 28) r = 0.009;
      else if (cyc >= 54 && cyc <= 57) r = -0.017;

      const open = p;
      const close = Math.max(5, open * (1 + r));
      const high = Math.max(open, close) * 1.003;
      const low = Math.min(open, close) * 0.997;
      bars.push({
        open_time: baseOpenMs + i * ONE_HOUR_MS,
        open: Number(open.toFixed(4)),
        high: Number(high.toFixed(4)),
        low: Number(low.toFixed(4)),
        close: Number(close.toFixed(4)),
        volume: 100_000 + symIdx * 10_000,
      });
      p = close;
    }
    bars1hBySymbol.set(sym, bars);

    const fundMap = new Map<number, number>();
    const switchAt = startMs + 5 * DAY_MS;
    for (let ts = baseOpenMs; ts <= endMs; ts += ONE_HOUR_MS) {
      const isSwitcher = symIdx === 1;
      const ivHours = isSwitcher && ts >= switchAt ? 4 : 8;
      if (Math.floor(ts / ONE_HOUR_MS) % ivHours === 0) {
        fundMap.set(ts, isSwitcher && ts >= switchAt ? 0.00008 : 0.0001);
      }
    }
    fundingBySymbol.set(sym, fundMap);

    instruments.set(sym, {
      symbol: sym,
      minQty: sym === 'BTCUSDT' ? 0.001 : 0.1,
      qtyStep: sym === 'BTCUSDT' ? 0.001 : 0.1,
      tickSize: 0.001,
      minNotionalUsd: 5,
      maxLeverage: 20,
      fundingIntervalMin: 480,
      contractStatus: 'Trading',
    });
  });

  const monthKeys = Array.from(
    new Set([formatUtcMonthKey(startMs), formatUtcMonthKey(endMs)])
  ).sort();
  const months = monthKeys.map((monthKey) => {
    const [y, m] = monthKey.split('-').map(Number);
    return {
      monthKey,
      asOfMs: Date.UTC(y, m - 1, 1, 0, 0, 0),
      symbols: [...symbols].sort(),
    };
  });
  const byMonthKey = new Map<string, string[]>(months.map((m) => [m.monthKey, m.symbols]));
  const scheduleHash = crypto.createHash('sha256').update(JSON.stringify(months)).digest('hex');

  return {
    symbols,
    bars1hBySymbol,
    fundingBySymbol,
    deliveryTimeBySymbol,
    instruments,
    pitSchedule: {
      months,
      byMonthKey,
      allSymbols: [...symbols].sort(),
      scheduleHash,
    },
    startMs,
    endMs,
  };
}

function loadFullFromPitStore(
  dbPath: string,
  startMs: number,
  endMs: number
): LoadedBenchmarkData {
  if (!fs.existsSync(dbPath)) {
    throw new Error(
      `Research PIT DB not found at ${dbPath}. Run scripts/backfill-pit-48m.ts first.`
    );
  }
  const store = new ResearchPitStore(dbPath);
  try {
    // Strictly causal monthly PIT schedule matching scripts/benchmark-fallc-ticket2.ts
    const pitSchedule = buildMonthlyPitUniverseSchedule(store, {
      startMs,
      endMs,
      minMaturityDays: 180,
      medianTurnoverDays: 180,
      enterTopN: 40,
      exitKeepTopN: 50,
    });
    const scheduledSet = new Set<string>(pitSchedule.allSymbols);
    const rawInstruments = store.getInstruments();
    const metaBySym = new Map(rawInstruments.map((i) => [i.symbol, i]));
    const warmupStart = startMs - 90 * DAY_MS;

    const bars1hBySymbol = new Map<string, OhlcvBar[]>();
    const fundingBySymbol = new Map<string, Map<number, number>>();
    const deliveryTimeBySymbol = new Map<string, number>();
    const instruments = new Map<string, BybitInstrumentSpec>();
    const symbols: string[] = [];

    for (const sym of Array.from(scheduledSet).sort((a, b) => a.localeCompare(b))) {
      const meta = metaBySym.get(sym);
      if (!meta) continue;
      const bars = store.getKlines(sym, '1h', warmupStart, endMs);
      if (bars.length === 0) continue;
      symbols.push(sym);
      bars1hBySymbol.set(sym, bars);
      fundingBySymbol.set(sym, store.getFundingMap(sym, warmupStart, endMs));
      if (meta.deliveryTimeMs !== null) {
        deliveryTimeBySymbol.set(sym, meta.deliveryTimeMs);
      }
      instruments.set(sym, {
        symbol: meta.symbol,
        minQty: meta.minQty,
        qtyStep: meta.qtyStep,
        tickSize: meta.tickSize,
        minNotionalUsd: meta.minNotionalUsd,
        maxLeverage: meta.maxLeverage,
        fundingIntervalMin: meta.fundingIntervalMin,
        contractStatus: meta.status,
        isPreListing: meta.isPreListing,
      });
    }

    return {
      symbols,
      bars1hBySymbol,
      fundingBySymbol,
      deliveryTimeBySymbol,
      instruments,
      pitSchedule,
      startMs,
      endMs,
    };
  } finally {
    store.close();
  }
}

function writeFileEnsuringDir(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      smoke: { type: 'boolean', default: false },
      db: { type: 'string', default: DEFAULT_RESEARCH_PIT_DB_PATH },
      from: { type: 'string', default: '2022-12-01' },
      to: { type: 'string', default: '2026-12-01' },
      'out-md': { type: 'string', default: 'artifacts/fallc_baseline_diagnostics.md' },
      'out-json': { type: 'string', default: 'artifacts/fallc_baseline_diagnostics.json' },
      mirror: { type: 'string', default: '' },
    },
  });

  const isSmoke = Boolean(values.smoke);
  const outMdPath = values['out-md']?.trim() || 'artifacts/fallc_baseline_diagnostics.md';
  const outJsonPath = values['out-json']?.trim() || 'artifacts/fallc_baseline_diagnostics.json';
  const mirrorPath = values.mirror?.trim() || '';
  const register = loadTrialRegister();
  const t0 = Date.now();

  const data = isSmoke
    ? buildSmokeMarketSlice()
    : loadFullFromPitStore(
        values.db ?? DEFAULT_RESEARCH_PIT_DB_PATH,
        parseDateMs(values.from ?? '2022-12-01', '2022-12-01'),
        parseDateMs(values.to ?? '2026-12-01', '2026-12-01')
      );

  const runId = isSmoke ? 'fallc_baseline_diag_smoke' : 'fallc_baseline_diag';
  const { manifest } = buildVersionedManifest({
    snapshotIdPrefix: runId,
    startMs: data.startMs,
    endMs: data.endMs,
    universe: data.symbols,
    instruments: Array.from(data.instruments.values()),
    monthlySchedule: data.pitSchedule.months,
  });
  const frozenInstruments = instrumentsMapFromManifest(manifest);

  // Exact frozen P1_H1_H2_H3_700 baseline overrides (matching scripts/benchmark-fallc-ticket2.ts)
  const baselineConfig: Partial<RuntimeConfig> = {
    executionMode: 'AUTO_LIVE',
    breadthMode: isSmoke ? 'MAJ10_50PCT' : 'ALL40_40PCT',
    entryOrderType: 'POST_ONLY',
    chandelierMode: 'BAR_1H_MARK',
    riskPct: 0.5,
    inverseVolEnabled: false,
    cppiMode: 'OFF',
    maxSameDir: 3,
    maxEquityDdPct: 25,
    e1AdverseFundingVetoBps: 2.0,
    s4bMaxSlPct: 4.5,
  };

  // Single read-only full-stack replay with C1_VIP0_BASE
  const replay = await runFullStackReplay({
    symbols: manifest.universe,
    pitUniverseResolver: (tsMs: number) => resolvePitUniverseForTs(data.pitSchedule, tsMs),
    bars1hBySymbol: data.bars1hBySymbol,
    fundingBySymbol: data.fundingBySymbol,
    deliveryTimeBySymbol: data.deliveryTimeBySymbol,
    instruments: frozenInstruments,
    startMs: data.startMs,
    endMs: data.endMs,
    initialEquityUsd: 700,
    passBarsDirectlyToScan: true,
    exitOnlyWick: true,
    configOverrides: baselineConfig,
    slippagePreset: 'C1_VIP0_BASE',
  });

  const midMs = data.startMs + (data.endMs - data.startMs) / 2;
  const fourWayTrades: TradeFourWayR[] = replay.fourWayTrades ?? [];
  const fourWayByPosId = new Map(fourWayTrades.map((t) => [t.positionId, t]));

  const joined: JoinedTradeRow[] = replay.closedPositions.map((pos) => {
    const fw = fourWayByPosId.get(pos.id);
    if (!fw) {
      throw new Error(`Missing TradeFourWayR entry for closed position ${pos.id} (${pos.symbol})`);
    }
    const closedAtMs = pos.closedAtMs ?? pos.openedAtMs;
    const costTier = classifySymbolCostTier(pos.symbol);
    const rawCloseReason = (pos.closeReason ?? 'UNKNOWN').trim() || 'UNKNOWN';
    const conservationErr = Math.abs(
      fw.gross_price_R + fw.fee_slippage_R + fw.funding_R - fw.net_true_R
    );
    return {
      positionId: pos.id,
      symbol: pos.symbol,
      sleeve: classifySleeve(pos),
      rawSleeve: pos.sleeve ?? 'E1_PURE',
      side: pos.side,
      openedAtMs: pos.openedAtMs,
      closedAtMs,
      era: closedAtMs < midMs ? 'Era 1' : 'Era 2',
      costTier,
      costTierLabel: costTierLabelFromId(costTier),
      rawCloseReason,
      exitBucket: classifyExitReason(rawCloseReason, pos, fw.gross_price_R),
      grossR: fw.gross_price_R,
      feeSlipR: fw.fee_slippage_R,
      fundingR: fw.funding_R,
      netR: fw.net_true_R,
      conservationErr,
    };
  });

  const totalStats = computeGroupStats(joined);
  const maxConservationErr = joined.reduce(
    (acc, r) => Math.max(acc, r.conservationErr),
    0
  );

  // 1. Sleeve decomposition
  const sleeveBreakdown: Record<'E1_PURE' | 'S4B_SHORT' | 'TOTAL', GroupStats> = {
    E1_PURE: computeGroupStats(joined.filter((r) => r.sleeve === 'E1_PURE')),
    S4B_SHORT: computeGroupStats(joined.filter((r) => r.sleeve === 'S4B_SHORT')),
    TOTAL: totalStats,
  };

  // 2. Era decomposition (Era 1 vs Era 2 at midpoint)
  const eraBreakdown = {
    midpointIso: new Date(midMs).toISOString(),
    era1: {
      TOTAL: computeGroupStats(joined.filter((r) => r.era === 'Era 1')),
      E1_PURE: computeGroupStats(joined.filter((r) => r.era === 'Era 1' && r.sleeve === 'E1_PURE')),
      S4B_SHORT: computeGroupStats(joined.filter((r) => r.era === 'Era 1' && r.sleeve === 'S4B_SHORT')),
    },
    era2: {
      TOTAL: computeGroupStats(joined.filter((r) => r.era === 'Era 2')),
      E1_PURE: computeGroupStats(joined.filter((r) => r.era === 'Era 2' && r.sleeve === 'E1_PURE')),
      S4B_SHORT: computeGroupStats(joined.filter((r) => r.era === 'Era 2' && r.sleeve === 'S4B_SHORT')),
    },
  };

  // 3. Cost-tier decomposition
  const costTierOrder: CostTierLabel[] = ['BTCUSDT', 'ETHUSDT/SOLUSDT', 'ALTS'];
  const costTierBreakdown: Record<CostTierLabel, GroupStats> = {
    BTCUSDT: computeGroupStats(joined.filter((r) => r.costTierLabel === 'BTCUSDT')),
    'ETHUSDT/SOLUSDT': computeGroupStats(
      joined.filter((r) => r.costTierLabel === 'ETHUSDT/SOLUSDT')
    ),
    ALTS: computeGroupStats(joined.filter((r) => r.costTierLabel === 'ALTS')),
  };

  // 4. Exit-reason decomposition
  const exitOrder: ExitReasonBucket[] = [
    'SL',
    'Trail/Chandelier',
    'Time-Stop',
    'Delisting',
    'Sonstige',
  ];
  const exitReasonBreakdown: Record<
    ExitReasonBucket,
    GroupStats & { sharePct: number }
  > = {
    SL: { ...computeGroupStats([]), sharePct: 0 },
    'Trail/Chandelier': { ...computeGroupStats([]), sharePct: 0 },
    'Time-Stop': { ...computeGroupStats([]), sharePct: 0 },
    Delisting: { ...computeGroupStats([]), sharePct: 0 },
    Sonstige: { ...computeGroupStats([]), sharePct: 0 },
  };
  for (const bucket of exitOrder) {
    const subset = joined.filter((r) => r.exitBucket === bucket);
    exitReasonBreakdown[bucket] = {
      ...computeGroupStats(subset),
      sharePct: joined.length > 0 ? round4((subset.length / joined.length) * 100) : 0,
    };
  }

  const rawCloseReasonCounts: Record<string, number> = {};
  for (const r of joined) {
    rawCloseReasonCounts[r.rawCloseReason] = (rawCloseReasonCounts[r.rawCloseReason] ?? 0) + 1;
  }

  // 5. Top-5 winners & Top-5 losers by net R
  const byNetDesc = [...joined].sort((a, b) => b.netR - a.netR);
  const byNetAsc = [...joined].sort((a, b) => a.netR - b.netR);
  const mapExtreme = (r: JoinedTradeRow) => ({
    symbol: r.symbol,
    sleeve: r.sleeve,
    entryDate: fmtDateUtc(r.openedAtMs),
    exitDate: fmtDateUtc(r.closedAtMs),
    exitReason: r.rawCloseReason,
    grossR: round4(r.grossR),
    feeSlipR: round4(r.feeSlipR),
    fundingR: round4(r.fundingR),
    netR: round4(r.netR),
  });
  const top5Winners = byNetDesc.slice(0, 5).map(mapExtreme);
  const top5Losers = byNetAsc.slice(0, 5).map(mapExtreme);

  const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(2));
  const summary = replay.fourWayR;

  const mdLines: string[] = [
    `# Fall-C Baseline Diagnostics (\`P1_H1_H2_H3_700\` / \`C1_VIP0_BASE\`)`,
    '',
    `- **Mode:** \`${isSmoke ? 'smoke' : 'full'}\` | **Window:** \`${fmtDateUtc(data.startMs)}\` → \`${fmtDateUtc(data.endMs)}\` (Midpoint: \`${fmtDateUtc(midMs)}\`)`,
    `- **Preset:** \`C1_VIP0_BASE\` (${COST_PRESETS.C1_VIP0_BASE.description})`,
    `- **Manifest:** \`${manifest.pit_snapshot_id}\` (\`universe=${manifest.universe.length}\`, \`months=${data.pitSchedule.months.length}\`, \`schedule_hash=${(manifest.pit_schedule_hash ?? '').slice(0, 12)}\`)`,
    `- **Research Guard:** \`K=${register.K}\` | \`GATE_PROD_UNTOUCHED=ACTIVE\` | **Elapsed:** \`${elapsedSec}s\``,
    `- **Summary:** \`n=${totalStats.n}\`, \`Gross=${fmtNum(totalStats.grossR)} R\`, \`Fee/Slip=${fmtNum(totalStats.feeSlipR)} R\`, \`Funding=${fmtNum(totalStats.fundingR)} R\`, \`Net=${fmtNum(totalStats.netR)} R\`, \`PF=${fmtPf(totalStats.pf)}\``,
    `- **Equity & Parity:** \`Final=$${round4(replay.finalEquityUsd)}\` (Start \`$700\`), \`Drift=$${replay.walletDbDriftUsd.toFixed(4)}\`, \`OracleViolations=${replay.violations.length}\`, \`Max4WayErr=${maxConservationErr.toExponential(1)}\``,
    ...(summary
      ? [
          `- **Replay 4-Way Check:** \`gross=${round4(summary.gross_price_R)}\`, \`feeSlip=${round4(summary.fee_slippage_R)}\`, \`funding=${round4(summary.funding_R)}\`, \`net=${round4(summary.net_true_R)}\``,
        ]
      : []),
    '',
    '## 1. Sleeve-Zerlegung',
    '',
    '| Sleeve | n | Winrate % | Gross R | Fee/Slip R | Funding R | Net R | Avg Net R | Avg Win R | Avg Loss R | PF |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...(['E1_PURE', 'S4B_SHORT', 'TOTAL'] as const).map((key) => {
      const s = sleeveBreakdown[key];
      return `| \`${key}\` | ${s.n} | ${fmtNum(s.winRatePct, 2)}% | ${fmtNum(s.grossR)} | ${fmtNum(s.feeSlipR)} | ${fmtNum(s.fundingR)} | ${fmtNum(s.netR)} | ${fmtNum(s.avgNetR)} | ${fmtNum(s.avgWinR)} | ${fmtNum(s.avgLossR)} | ${fmtPf(s.pf)} |`;
    }),
    '',
    `## 2. Era-Zerlegung (Midpoint: \`${eraBreakdown.midpointIso}\`)`,
    '',
    '| Era | Sleeve | n | Winrate % | Gross R | Fee/Slip R | Funding R | Net R | Avg Net R | PF |',
    '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...[
      ['Era 1', 'TOTAL', eraBreakdown.era1.TOTAL] as const,
      ['Era 1', 'E1_PURE', eraBreakdown.era1.E1_PURE] as const,
      ['Era 1', 'S4B_SHORT', eraBreakdown.era1.S4B_SHORT] as const,
      ['Era 2', 'TOTAL', eraBreakdown.era2.TOTAL] as const,
      ['Era 2', 'E1_PURE', eraBreakdown.era2.E1_PURE] as const,
      ['Era 2', 'S4B_SHORT', eraBreakdown.era2.S4B_SHORT] as const,
    ].map(
      ([era, sleeve, s]) =>
        `| ${era} | \`${sleeve}\` | ${s.n} | ${fmtNum(s.winRatePct, 2)}% | ${fmtNum(s.grossR)} | ${fmtNum(s.feeSlipR)} | ${fmtNum(s.fundingR)} | ${fmtNum(s.netR)} | ${fmtNum(s.avgNetR)} | ${fmtPf(s.pf)} |`
    ),
    '',
    '## 3. Cost-Tier-Zerlegung',
    '',
    '| Tier | n | Gross R | Fee/Slip R | Net R | Avg Fee R / Trade |',
    '| :--- | ---: | ---: | ---: | ---: | ---: |',
    ...costTierOrder.map((tier) => {
      const s = costTierBreakdown[tier];
      return `| \`${tier}\` | ${s.n} | ${fmtNum(s.grossR)} | ${fmtNum(s.feeSlipR)} | ${fmtNum(s.netR)} | ${fmtNum(s.avgFeeR)} |`;
    }),
    '',
    '## 4. Exit-Reason-Zerlegung',
    '',
    '| Exit-Reason | n | Anteil % | Gross R | Net R |',
    '| :--- | ---: | ---: | ---: | ---: |',
    ...exitOrder.map((bucket) => {
      const s = exitReasonBreakdown[bucket];
      return `| \`${bucket}\` | ${s.n} | ${fmtNum(s.sharePct, 2)}% | ${fmtNum(s.grossR)} | ${fmtNum(s.netR)} |`;
    }),
    '',
    `- **Raw closeReason counts:** ${Object.entries(rawCloseReasonCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `\`${k}=${v}\``)
      .join(', ') || 'none'}`,
    '',
    '## 5. Top-5 Gewinner & Top-5 Verlierer (nach Net R)',
    '',
    '### Top-5 Gewinner',
    '',
    '| # | Symbol | Sleeve | Entry | Exit | Exit-Reason | Net R |',
    '| ---: | :--- | :--- | :--- | :--- | :--- | ---: |',
    ...(top5Winners.length > 0
      ? top5Winners.map(
          (w, i) =>
            `| ${i + 1} | \`${w.symbol}\` | \`${w.sleeve}\` | ${w.entryDate} | ${w.exitDate} | \`${w.exitReason}\` | ${fmtNum(w.netR)} |`
        )
      : ['| - | none | - | - | - | - | - |']),
    '',
    '### Top-5 Verlierer',
    '',
    '| # | Symbol | Sleeve | Entry | Exit | Exit-Reason | Net R |',
    '| ---: | :--- | :--- | :--- | :--- | :--- | ---: |',
    ...(top5Losers.length > 0
      ? top5Losers.map(
          (l, i) =>
            `| ${i + 1} | \`${l.symbol}\` | \`${l.sleeve}\` | ${l.entryDate} | ${l.exitDate} | \`${l.exitReason}\` | ${fmtNum(l.netR)} |`
        )
      : ['| - | none | - | - | - | - | - |']),
    '',
  ];

  const markdown = `${mdLines.join('\n')}`;

  const jsonPayload = {
    generated_at_iso: new Date().toISOString(),
    mode: isSmoke ? 'smoke' : 'full',
    baseline: 'P1_H1_H2_H3_700',
    preset: 'C1_VIP0_BASE',
    multiple_testing_K: register.K,
    gate_prod_untouched: 'ACTIVE',
    window: {
      from_iso: new Date(data.startMs).toISOString(),
      to_iso: new Date(data.endMs).toISOString(),
      midpoint_iso: eraBreakdown.midpointIso,
    },
    manifest: {
      pit_snapshot_id: manifest.pit_snapshot_id,
      universe_count: manifest.universe.length,
      pit_months_count: data.pitSchedule.months.length,
      universe_hash: manifest.universe_hash,
      specs_hash: manifest.specs_hash,
      pit_schedule_hash: manifest.pit_schedule_hash,
    },
    summary: {
      elapsed_sec: elapsedSec,
      initial_equity_usd: 700,
      final_equity_usd: round4(replay.finalEquityUsd),
      wallet_db_drift_usd: round4(replay.walletDbDriftUsd),
      oracle_violations: replay.violations.length,
      delisting_events: replay.delistingEvents.length,
      max_4way_conservation_err: maxConservationErr,
      ...totalStats,
    },
    sleeve_breakdown: sleeveBreakdown,
    era_breakdown: eraBreakdown,
    cost_tier_breakdown: costTierBreakdown,
    exit_reason_breakdown: exitReasonBreakdown,
    raw_close_reason_counts: rawCloseReasonCounts,
    top_5_winners: top5Winners,
    top_5_losers: top5Losers,
  };

  writeFileEnsuringDir(outMdPath, markdown);
  writeFileEnsuringDir(outJsonPath, `${JSON.stringify(jsonPayload, null, 2)}\n`);
  if (mirrorPath) {
    writeFileEnsuringDir(mirrorPath, markdown);
  }

  console.log(
    [
      `[DIAG] mode=${isSmoke ? 'smoke' : 'full'} K=${register.K} GATE_PROD_UNTOUCHED=ACTIVE elapsed=${elapsedSec}s`,
      `[SUMMARY] n=${totalStats.n} grossR=${fmtNum(totalStats.grossR)} feeSlipR=${fmtNum(totalStats.feeSlipR)} fundingR=${fmtNum(totalStats.fundingR)} netR=${fmtNum(totalStats.netR)} pf=${fmtPf(totalStats.pf)} eq=$${round4(replay.finalEquityUsd)}`,
      `[SLEEVES] E1_PURE(n=${sleeveBreakdown.E1_PURE.n}, netR=${fmtNum(sleeveBreakdown.E1_PURE.netR)}) | S4B_SHORT(n=${sleeveBreakdown.S4B_SHORT.n}, netR=${fmtNum(sleeveBreakdown.S4B_SHORT.netR)})`,
      `[TIERS] BTCUSDT(n=${costTierBreakdown.BTCUSDT.n}, netR=${fmtNum(costTierBreakdown.BTCUSDT.netR)}) | ETH/SOL(n=${costTierBreakdown['ETHUSDT/SOLUSDT'].n}, netR=${fmtNum(costTierBreakdown['ETHUSDT/SOLUSDT'].netR)}) | ALTS(n=${costTierBreakdown.ALTS.n}, netR=${fmtNum(costTierBreakdown.ALTS.netR)})`,
      `[OUT] md=${outMdPath} json=${outJsonPath}${mirrorPath ? ` mirror=${mirrorPath}` : ''}`,
    ].join('\n')
  );
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
