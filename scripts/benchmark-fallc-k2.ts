import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type {
  BybitInstrumentSpec,
  OhlcvBar,
  PositionRecord,
  RuntimeConfig,
} from '../src/shared/types.ts';
import { APEX_V7_UNIVERSE, MAJ10_SYMBOLS } from '../src/shared/universe.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import {
  COST_PRESETS,
  type CostPresetId,
  type FourWayRSummary,
  type TradeFourWayR,
} from '../src/server/research/costModel.ts';
import {
  formatSummaryJsonBounded,
  loadTrialRegister,
  MAX_SUMMARY_JSON_LINES,
} from '../src/server/research/handoverWriter.ts';
import {
  buildMonthlyPitUniverseSchedule,
  buildVersionedManifest,
  formatUtcMonthKey,
  instrumentsMapFromManifest,
  type PitMonthlySchedule,
  resolvePitRankMapForTs,
  resolvePitUniverseForTs,
} from '../src/server/research/pitUniverse.ts';
import {
  DAY_MS,
  DEFAULT_RESEARCH_PIT_DB_PATH,
  ResearchPitStore,
} from '../src/server/research/researchPitStore.ts';
import {
  buildDailyNetSeries,
  computeDailyCorrelationMatrix,
  computeEventClusteredStats,
  computeNeweyWestHacT,
  computePsrDsr,
  evaluateMainnetGatesG1ToG5,
  extractSleeveDailyRSeries,
  runBlockBootstrapMeanR,
} from '../src/server/research/statsV2.ts';
import {
  evaluateParityGate,
  type ReplayKillSwitchEvent,
  runFullStackReplay,
} from '../src/server/verification/fullStackReplay.ts';
import type { InvariantViolation } from '../src/server/verification/invariantOracle.ts';

const TRIAL_K = 2;
const TRIAL_ID = 'K2_E1_TOP15_LIQUIDITY';
const E1_MAX_PIT_RANK = 15;
const K2_TRIAL_REGISTER_PATH = path.join('docs', 'research', 'trial_register.json');

type PresetKey =
  | 'PARITY_1'
  | 'PARITY_2'
  | 'C1_VIP0_BASE'
  | 'C1_VIP0_STRESS'
  | 'C2_POST_CASCADE';

const PRESET_SLIPPAGE_MAP: Record<PresetKey, CostPresetId> = {
  PARITY_1: 'PHASE1A_0BP_PARITY',
  PARITY_2: 'PHASE1A_0BP_PARITY',
  C1_VIP0_BASE: 'C1_VIP0_BASE',
  C1_VIP0_STRESS: 'C1_VIP0_STRESS',
  C2_POST_CASCADE: 'C2_POST_CASCADE',
};

interface WorkerPresetResult {
  presetKey: PresetKey;
  slippagePreset: CostPresetId;
  elapsedSec: number;
  finalEquityUsd: number;
  maxDrawdownPct: number;
  walletDbDriftUsd: number;
  violations: InvariantViolation[];
  killSwitchEvent: ReplayKillSwitchEvent | null;
  fourWayR: FourWayRSummary;
  fourWayTrades: TradeFourWayR[];
  closedPositions: PositionRecord[];
  s4bLongCount: number;
  e1RankGtMaxCount: number;
  e1UnrankedCount: number;
}

function parseDateMs(raw: string, fallback: string): number {
  const iso = raw.trim() || fallback;
  const full = iso.includes('T') ? iso : `${iso}T00:00:00Z`;
  const ms = Date.parse(full);
  if (!Number.isFinite(ms)) throw new Error(`Invalid date argument: ${raw}`);
  return ms;
}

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

interface SleeveDirectionSummary {
  key: 'E1_LONG' | 'E1_SHORT' | 'S4B_LONG' | 'S4B_SHORT';
  n: number;
  winRatePct: number;
  grossR: number;
  feeSlipR: number;
  fundingR: number;
  netR: number;
  avgNetR: number;
  pf: number | 'INF';
  era1NetR: number;
  era1N: number;
  era2NetR: number;
  era2N: number;
}

function round4(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(4)) : 0;
}

function pfJson(n: number): number | 'INF' {
  return Number.isFinite(n) ? Number(n.toFixed(4)) : n > 0 ? 'INF' : 0;
}

function calcProfitFactorFromR(values: readonly number[]): number {
  let pos = 0;
  let neg = 0;
  for (const r of values) {
    if (r > 0) pos += r;
    else if (r < 0) neg += Math.abs(r);
  }
  return neg > 0 ? pos / neg : pos > 0 ? Number.POSITIVE_INFINITY : 0;
}

function summarizeSleeveDirections(
  positions: readonly PositionRecord[],
  trades: readonly TradeFourWayR[],
  midMs: number
): SleeveDirectionSummary[] {
  const tradeByPosId = new Map(trades.map((t) => [t.positionId, t]));
  const keys: SleeveDirectionSummary['key'][] = ['E1_LONG', 'E1_SHORT', 'S4B_LONG', 'S4B_SHORT'];
  return keys.map((key) => {
    const matched = positions.filter((p) => {
      const isS4b = p.sleeve === 'S4B_XSEC';
      if (key === 'E1_LONG') return !isS4b && p.side === 'LONG';
      if (key === 'E1_SHORT') return !isS4b && p.side === 'SHORT';
      if (key === 'S4B_LONG') return isS4b && p.side === 'LONG';
      return isS4b && p.side === 'SHORT';
    });
    let grossR = 0;
    let feeSlipR = 0;
    let fundingR = 0;
    let netR = 0;
    let wins = 0;
    let era1NetR = 0;
    let era1N = 0;
    let era2NetR = 0;
    let era2N = 0;
    const netArr: number[] = [];

    for (const p of matched) {
      const t = tradeByPosId.get(p.id);
      const gr = t?.gross_price_R ?? 0;
      const fsr = t?.fee_slippage_R ?? 0;
      const fr = t?.funding_R ?? 0;
      const nr = t?.net_true_R ?? 0;
      grossR += gr;
      feeSlipR += fsr;
      fundingR += fr;
      netR += nr;
      netArr.push(nr);
      if (nr > 0) wins += 1;
      const closedAt = p.closedAtMs ?? p.openedAtMs;
      if (closedAt < midMs) {
        era1NetR += nr;
        era1N += 1;
      } else {
        era2NetR += nr;
        era2N += 1;
      }
    }

    const n = matched.length;
    return {
      key,
      n,
      winRatePct: n > 0 ? round4((wins / n) * 100) : 0,
      grossR: round4(grossR),
      feeSlipR: round4(feeSlipR),
      fundingR: round4(fundingR),
      netR: round4(netR),
      avgNetR: n > 0 ? round4(netR / n) : 0,
      pf: pfJson(calcProfitFactorFromR(netArr)),
      era1NetR: round4(era1NetR),
      era1N,
      era2NetR: round4(era2NetR),
      era2N,
    };
  });
}

function formatKillSwitchLine(ev: ReplayKillSwitchEvent | null | undefined, disabled: boolean): string {
  if (disabled) {
    return 'DISABLED (`--no-killswitch` diagnostic run; `maxEquityDdPct=999`)';
  }
  if (!ev || !ev.triggered) {
    return 'NOT TRIGGERED (`SAFE-04` 25.0% limit remained armed throughout replay)';
  }
  return `TRIGGERED at \`${ev.iso}\` | trade=#${ev.closedTradesAtTrigger} | eq=\`$${ev.equityUsd.toFixed(2)}\` | peak=\`$${ev.peakEquityUsd.toFixed(2)}\` | dd=\`${ev.drawdownPct.toFixed(2)}%\` | reason=\`${ev.reason ?? 'SAFE-04'}\``;
}

function countE1RankViolations(
  positions: readonly PositionRecord[],
  pitSchedule: PitMonthlySchedule,
  maxRank: number
): { gtMax: number; unranked: number } {
  let gtMax = 0;
  let unranked = 0;
  for (const p of positions) {
    if (p.sleeve === 'S4B_XSEC') continue;
    const rankMap = resolvePitRankMapForTs(pitSchedule, p.openedAtMs);
    const rank = rankMap.get(p.symbol);
    if (rank === undefined) unranked += 1;
    else if (rank > maxRank) gtMax += 1;
  }
  return { gtMax, unranked };
}

/**
 * Deterministic 14-day replay slice (with 680h warmup bars for E1/S4B indicators)
 * containing 18 symbols (all 10 MAJ10 at ranks 1..10 + 8 APEX_V7 alts at ranks 11..18)
 * so smoke verification actively exercises `e1MaxPitRank: 15` (ranks 1..15 vs. 16..18).
 */
function buildSmokeMarketSlice(): LoadedBenchmarkData {
  const extraAlts = APEX_V7_UNIVERSE.filter((s) => !MAJ10_SYMBOLS.includes(s)).slice(0, 8);
  const symbols = [...MAJ10_SYMBOLS, ...extraAlts];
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
        volume: Math.max(10_000, 1_000_000 - symIdx * 40_000),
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
  const rankByMonthKey = new Map<string, Map<string, number>>();
  for (const m of months) {
    const rm = new Map<string, number>();
    symbols.forEach((sym, idx) => rm.set(sym, idx + 1)); // rank 1..18 by descending volume
    rankByMonthKey.set(m.monthKey, rm);
  }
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
      rankByMonthKey,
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

function buildK2Config(isSmoke: boolean, noKillSwitch: boolean): Partial<RuntimeConfig> {
  // Frozen P1_H1_H2_H3_700 baseline + cumulative K=2 delta (s4bAllowLong: false, e1MaxPitRank: 15)
  // SAFE-04 kill-switch (maxEquityDdPct = 25.0) stays STRICTLY ACTIVE unless --no-killswitch is passed
  return {
    executionMode: 'AUTO_LIVE',
    breadthMode: isSmoke ? 'MAJ10_50PCT' : 'ALL40_40PCT',
    entryOrderType: 'POST_ONLY',
    chandelierMode: 'BAR_1H_MARK',
    riskPct: 0.5,
    inverseVolEnabled: false,
    cppiMode: 'OFF',
    maxSameDir: 3,
    maxEquityDdPct: noKillSwitch ? 999 : 25.0,
    e1AdverseFundingVetoBps: 2.0,
    s4bMaxSlPct: 4.5,
    s4bAllowLong: false,
    e1MaxPitRank: E1_MAX_PIT_RANK,
  };
}

async function runWorkerPreset(params: {
  presetKey: PresetKey;
  workerOut: string;
  dbPath: string;
  from: string;
  to: string;
  isSmoke: boolean;
  noKillSwitch: boolean;
  runId: string;
}): Promise<void> {
  const tStart = Date.now();
  const slippagePreset = PRESET_SLIPPAGE_MAP[params.presetKey];
  const data = params.isSmoke
    ? buildSmokeMarketSlice()
    : loadFullFromPitStore(
        params.dbPath,
        parseDateMs(params.from, '2022-12-01'),
        parseDateMs(params.to, '2026-12-01')
      );

  const { manifest } = buildVersionedManifest({
    snapshotIdPrefix: params.runId,
    startMs: data.startMs,
    endMs: data.endMs,
    universe: data.symbols,
    instruments: Array.from(data.instruments.values()),
    monthlySchedule: data.pitSchedule.months,
  });
  const frozenInstruments = instrumentsMapFromManifest(manifest);
  const k2Config = buildK2Config(params.isSmoke, params.noKillSwitch);

  const res = await runFullStackReplay({
    symbols: manifest.universe,
    pitUniverseResolver: (tsMs: number) => resolvePitUniverseForTs(data.pitSchedule, tsMs),
    pitRankResolver: (tsMs: number) => resolvePitRankMapForTs(data.pitSchedule, tsMs),
    bars1hBySymbol: data.bars1hBySymbol,
    fundingBySymbol: data.fundingBySymbol,
    deliveryTimeBySymbol: data.deliveryTimeBySymbol,
    instruments: frozenInstruments,
    startMs: data.startMs,
    endMs: data.endMs,
    initialEquityUsd: 700,
    passBarsDirectlyToScan: true,
    exitOnlyWick: true,
    configOverrides: k2Config,
    slippagePreset,
  });

  const s4bLongCount = res.closedPositions.filter(
    (p) => p.sleeve === 'S4B_XSEC' && p.side === 'LONG'
  ).length;
  const rankCheck = countE1RankViolations(res.closedPositions, data.pitSchedule, E1_MAX_PIT_RANK);

  const payload: WorkerPresetResult = {
    presetKey: params.presetKey,
    slippagePreset,
    elapsedSec: Number(((Date.now() - tStart) / 1000).toFixed(2)),
    finalEquityUsd: res.finalEquityUsd,
    maxDrawdownPct: res.maxDrawdownPct,
    walletDbDriftUsd: res.walletDbDriftUsd,
    violations: res.violations,
    killSwitchEvent: res.killSwitchEvent ?? null,
    fourWayR: res.fourWayR!,
    fourWayTrades: res.fourWayTrades ?? [],
    closedPositions: res.closedPositions,
    s4bLongCount,
    e1RankGtMaxCount: rankCheck.gtMax,
    e1UnrankedCount: rankCheck.unranked,
  };

  fs.mkdirSync(path.dirname(params.workerOut), { recursive: true });
  fs.writeFileSync(params.workerOut, JSON.stringify(payload), 'utf8');
}

function spawnPresetWorker(params: {
  scriptPath: string;
  presetKey: PresetKey;
  workerOut: string;
  dbPath: string;
  from: string;
  to: string;
  isSmoke: boolean;
  noKillSwitch: boolean;
}): Promise<WorkerPresetResult> {
  return new Promise((resolve, reject) => {
    const args = [
      ...process.execArgv,
      params.scriptPath,
      '--worker-preset',
      params.presetKey,
      '--worker-out',
      params.workerOut,
      '--db',
      params.dbPath,
      '--from',
      params.from,
      '--to',
      params.to,
    ];
    if (params.isSmoke) args.push('--smoke');
    if (params.noKillSwitch) args.push('--no-killswitch');

    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    let stderrBuf = '';
    child.stderr.on('data', (chunk) => {
      stderrBuf += String(chunk);
    });
    child.stdout.on('data', () => {
      // Workers stay silent on stdout; parent prints compact live step lines.
    });
    child.on('error', (err) => reject(err));
    child.on('exit', (code, signal) => {
      if (code !== 0) {
        reject(
          new Error(
            `Worker ${params.presetKey} exited with code=${code} signal=${signal ?? 'none'}${stderrBuf ? `\n${stderrBuf.trim()}` : ''}`
          )
        );
        return;
      }
      try {
        const raw = fs.readFileSync(params.workerOut, 'utf8');
        const parsed = JSON.parse(raw) as WorkerPresetResult;
        resolve(parsed);
      } catch (err) {
        reject(
          new Error(
            `Failed reading worker output for ${params.presetKey} at ${params.workerOut}: ${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
    });
  });
}

async function runPresetsWithConcurrency(params: {
  presetKeys: PresetKey[];
  concurrency: number;
  tmpDir: string;
  scriptPath: string;
  dbPath: string;
  from: string;
  to: string;
  isSmoke: boolean;
  noKillSwitch: boolean;
}): Promise<Map<PresetKey, WorkerPresetResult>> {
  const results = new Map<PresetKey, WorkerPresetResult>();
  const total = params.presetKeys.length;
  let nextIdx = 0;
  let completed = 0;

  console.log(
    `[INIT] Launching ${total} preset worker(s) with concurrency=${params.concurrency} (mode=${params.isSmoke ? 'smoke' : 'full'}, noKillSwitch=${params.noKillSwitch})`
  );

  const workerLoop = async (): Promise<void> => {
    while (true) {
      const idx = nextIdx;
      if (idx >= total) return;
      nextIdx += 1;
      const presetKey = params.presetKeys[idx];
      const workerOut = path.join(params.tmpDir, `${presetKey}.json`);
      console.log(`[START] ${presetKey} (${idx + 1}/${total}) spawned...`);
      const res = await spawnPresetWorker({
        scriptPath: params.scriptPath,
        presetKey,
        workerOut,
        dbPath: params.dbPath,
        from: params.from,
        to: params.to,
        isSmoke: params.isSmoke,
        noKillSwitch: params.noKillSwitch,
      });
      results.set(presetKey, res);
      completed += 1;
      const ksShort = res.killSwitchEvent?.triggered ? 'YES' : 'NO';
      console.log(
        `[STEP ${completed}/${total}] ${presetKey} done in ${res.elapsedSec.toFixed(1)}s | n=${res.fourWayR.tradeCount} | netR=${res.fourWayR.net_true_R.toFixed(2)} | maxDD=${res.maxDrawdownPct.toFixed(1)}% | ks=${ksShort} | s4bL=${res.s4bLongCount} | e1Gt15=${res.e1RankGtMaxCount}`
      );
      try {
        fs.rmSync(workerOut, { force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  };

  const poolSize = Math.max(1, Math.min(params.concurrency, total));
  await Promise.all(Array.from({ length: poolSize }, () => workerLoop()));
  return results;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      from: { type: 'string', default: '2022-12-01' },
      to: { type: 'string', default: '2026-12-01' },
      db: { type: 'string', default: DEFAULT_RESEARCH_PIT_DB_PATH },
      'out-md': { type: 'string', default: path.join('artifacts', 'fallc_trial_k2_report.md') },
      'out-json': { type: 'string', default: path.join('artifacts', 'fallc_trial_k2_report.json') },
      mirror: { type: 'string', default: '' },
      smoke: { type: 'boolean', default: false },
      'no-killswitch': { type: 'boolean', default: false },
      concurrency: { type: 'string', default: '2' },
      'skip-parity': { type: 'boolean', default: false },
      'worker-preset': { type: 'string', default: '' },
      'worker-out': { type: 'string', default: '' },
    },
  });

  const isSmoke = Boolean(values.smoke);
  const noKillSwitch = Boolean(values['no-killswitch']);
  const skipParity = Boolean(values['skip-parity']);
  const dbPath = values.db ?? DEFAULT_RESEARCH_PIT_DB_PATH;
  const from = values.from ?? '2022-12-01';
  const to = values.to ?? '2026-12-01';
  const runId = isSmoke ? 'fallc_trial_k2_smoke' : noKillSwitch ? 'fallc_trial_k2_noks' : 'fallc_trial_k2';

  // Isolated child-process worker entrypoint
  const workerPresetRaw = (values['worker-preset'] ?? '').trim();
  if (workerPresetRaw) {
    const workerOut = (values['worker-out'] ?? '').trim();
    if (!workerOut) throw new Error('--worker-out is required when --worker-preset is set.');
    if (!(workerPresetRaw in PRESET_SLIPPAGE_MAP)) {
      throw new Error(`Invalid --worker-preset="${workerPresetRaw}".`);
    }
    await runWorkerPreset({
      presetKey: workerPresetRaw as PresetKey,
      workerOut,
      dbPath,
      from,
      to,
      isSmoke,
      noKillSwitch,
      runId,
    });
    return;
  }

  const parsedConcurrency = Number(values.concurrency ?? '2');
  const concurrency = Number.isFinite(parsedConcurrency) ? Math.max(1, Math.floor(parsedConcurrency)) : 2;
  const outMdPath = values['out-md']?.trim() || path.join('artifacts', 'fallc_trial_k2_report.md');
  const outJsonPath = values['out-json']?.trim() || path.join('artifacts', 'fallc_trial_k2_report.json');
  const mirrorPath = values.mirror?.trim() || undefined;
  const bootstrapIters = isSmoke ? 200 : 10000;

  const register = loadTrialRegister(K2_TRIAL_REGISTER_PATH);
  const t0 = Date.now();

  // Build manifest metadata once for report/hashes (workers load their own isolated SQLite handles)
  const metaData = isSmoke
    ? buildSmokeMarketSlice()
    : loadFullFromPitStore(
        dbPath,
        parseDateMs(from, '2022-12-01'),
        parseDateMs(to, '2026-12-01')
      );

  const { manifest } = buildVersionedManifest({
    snapshotIdPrefix: runId,
    startMs: metaData.startMs,
    endMs: metaData.endMs,
    universe: metaData.symbols,
    instruments: Array.from(metaData.instruments.values()),
    monthlySchedule: metaData.pitSchedule.months,
  });
  const startMs = metaData.startMs;
  const endMs = metaData.endMs;
  const scheduleMonthCount = metaData.pitSchedule.months.length;
  // Release heavy OHLCV maps before spawning parallel workers
  metaData.bars1hBySymbol.clear();
  metaData.fundingBySymbol.clear();

  const presetKeys: PresetKey[] = skipParity
    ? ['C1_VIP0_BASE', 'C1_VIP0_STRESS', 'C2_POST_CASCADE']
    : ['PARITY_1', 'PARITY_2', 'C1_VIP0_BASE', 'C1_VIP0_STRESS', 'C2_POST_CASCADE'];

  const scriptPath = fileURLToPath(import.meta.url);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-k2-workers-'));
  let workerResults: Map<PresetKey, WorkerPresetResult>;
  try {
    workerResults = await runPresetsWithConcurrency({
      presetKeys,
      concurrency,
      tmpDir,
      scriptPath,
      dbPath,
      from,
      to,
      isSmoke,
      noKillSwitch,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const parityRun1 = workerResults.get('PARITY_1');
  const parityRun2 = workerResults.get('PARITY_2');
  const vip0Run = workerResults.get('C1_VIP0_BASE')!;
  const c1StressRun = workerResults.get('C1_VIP0_STRESS')!;
  const c2StressRun = workerResults.get('C2_POST_CASCADE')!;

  const parity =
    parityRun1 && parityRun2
      ? evaluateParityGate(parityRun1, parityRun2, manifest.pit_schedule_hash)
      : {
          tradeDiffs: 0,
          equityDriftUsd: 0,
          ok: false,
          gate: 'SKIPPED' as const,
          reason: 'SKIP_PARITY_FLAG',
        };

  const vip0Summary = vip0Run.fourWayR;
  const c1StressSummary = c1StressRun.fourWayR;
  const c2StressSummary = c2StressRun.fourWayR;
  const paritySummary = parityRun1?.fourWayR;

  const vip0Trades = vip0Run.fourWayTrades;
  const vip0TradeByPosId = new Map(vip0Trades.map((t) => [t.positionId, t]));

  const midMs = startMs + (endMs - startMs) / 2;
  const era1R = vip0Run.closedPositions
    .filter((p) => (p.closedAtMs ?? p.openedAtMs) < midMs)
    .map((p) => vip0TradeByPosId.get(p.id)?.net_true_R ?? 0);
  const era2R = vip0Run.closedPositions
    .filter((p) => (p.closedAtMs ?? p.openedAtMs) >= midMs)
    .map((p) => vip0TradeByPosId.get(p.id)?.net_true_R ?? 0);
  const e1R = vip0Run.closedPositions
    .filter((p) => p.sleeve !== 'S4B_XSEC')
    .map((p) => vip0TradeByPosId.get(p.id)?.net_true_R ?? 0);
  const s4bR = vip0Run.closedPositions
    .filter((p) => p.sleeve === 'S4B_XSEC')
    .map((p) => vip0TradeByPosId.get(p.id)?.net_true_R ?? 0);

  const sleeveDirTable = summarizeSleeveDirections(vip0Run.closedPositions, vip0Trades, midMs);
  const executedRuns = Array.from(workerResults.values());
  const s4bLongCountAll = executedRuns.reduce((sum, r) => sum + r.s4bLongCount, 0);
  const e1RankGt15All = executedRuns.reduce((sum, r) => sum + r.e1RankGtMaxCount, 0);
  const e1UnrankedAll = executedRuns.reduce((sum, r) => sum + r.e1UnrankedCount, 0);

  const dailySeries = buildDailyNetSeries(
    vip0Run.closedPositions,
    vip0Trades,
    startMs,
    endMs,
    700
  );
  const hac = computeNeweyWestHacT(dailySeries.dailyReturn);
  const psrDsr = computePsrDsr(dailySeries.dailyReturn, TRIAL_K);
  const bootstrap = runBlockBootstrapMeanR(
    vip0Trades.map((t) => t.net_true_R),
    { iterations: bootstrapIters, blockSize: 3, seed: 42 }
  );
  const cluster48 = computeEventClusteredStats(
    vip0Run.closedPositions.map((p) => ({
      entryTsMs: p.openedAtMs,
      netR: vip0TradeByPosId.get(p.id)?.net_true_R ?? 0,
    })),
    48
  );
  const sleeveDaily = extractSleeveDailyRSeries(
    vip0Run.closedPositions,
    vip0Trades,
    startMs,
    endMs
  );
  const corrMatrix = computeDailyCorrelationMatrix({
    PORTFOLIO: sleeveDaily.PORTFOLIO,
    E1_PURE: sleeveDaily.E1_PURE,
    S4B_SHORT: sleeveDaily.S4B_SHORT,
  });

  const g1ToG5 = evaluateMainnetGatesG1ToG5({
    sharpeAnnualized: psrDsr.sharpeAnnualized,
    psrVsZeroPct: psrDsr.psrVsZero * 100,
    hacT: hac.tStat,
    era1Pf: calcProfitFactorFromR(era1R),
    era2Pf: calcProfitFactorFromR(era2R),
    e1Pf: calcProfitFactorFromR(e1R),
    s4bPf: calcProfitFactorFromR(s4bR),
    avgNetTrueR: vip0Summary.avgNetTrueR,
    mc1yProbDd25Pct: null,
  });

  const max4WayErr = Math.max(...executedRuns.map((r) => r.fourWayR.maxConservationErr));
  const oracleViolations = executedRuns.reduce((sum, r) => sum + r.violations.length, 0);

  const gates: Record<string, string> = {
    GATE_PARITY_LOCKED: parity.gate,
    GATE_TRIAL_REGISTER: register.K === TRIAL_K ? 'PASS' : 'FAIL',
    GATE_K1_S4B_LONG_ZERO: s4bLongCountAll === 0 ? 'PASS' : 'FAIL',
    GATE_K2_E1_RANK_LE15: e1RankGt15All === 0 && e1UnrankedAll === 0 ? 'PASS' : 'FAIL',
    GATE_FOUR_WAY_R: max4WayErr < 1e-9 ? 'PASS' : 'FAIL',
    GATE_ORACLE_ZERO: oracleViolations === 0 && vip0Run.walletDbDriftUsd <= 0.005 ? 'PASS' : 'FAIL',
  };

  const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(2));
  const modeLabel = isSmoke ? 'smoke' : 'full';
  const ksBadge = noKillSwitch ? 'DIAGNOSTIC_NO_KILLSWITCH' : 'ACTIVE_25PCT';
  const k2Config = buildK2Config(isSmoke, noKillSwitch);

  const matrixRows: string[] = [];
  if (parityRun1 && paritySummary) {
    matrixRows.push(
      `| \`PHASE1A_0BP_PARITY\` | \`${paritySummary.tradeCount}\` | \`${round4(parityRun1.finalEquityUsd)}\` | \`${round4(parityRun1.maxDrawdownPct)}\` | \`${round4(paritySummary.gross_price_R)}\` | \`${round4(paritySummary.fee_slippage_R)}\` | \`${round4(paritySummary.funding_R)}\` | \`${round4(paritySummary.net_true_R)}\` | \`${round4(paritySummary.avgNetTrueR)}\` | \`${pfJson(paritySummary.profitFactorNetR)}\` | \`${paritySummary.maxConservationErr.toExponential(1)}\` |`
    );
  }
  matrixRows.push(
    `| \`C1_VIP0_BASE\` | \`${vip0Summary.tradeCount}\` | \`${round4(vip0Run.finalEquityUsd)}\` | \`${round4(vip0Run.maxDrawdownPct)}\` | \`${round4(vip0Summary.gross_price_R)}\` | \`${round4(vip0Summary.fee_slippage_R)}\` | \`${round4(vip0Summary.funding_R)}\` | \`${round4(vip0Summary.net_true_R)}\` | \`${round4(vip0Summary.avgNetTrueR)}\` | \`${pfJson(vip0Summary.profitFactorNetR)}\` | \`${vip0Summary.maxConservationErr.toExponential(1)}\` |`,
    `| \`C1_VIP0_STRESS\` | \`${c1StressSummary.tradeCount}\` | \`${round4(c1StressRun.finalEquityUsd)}\` | \`${round4(c1StressRun.maxDrawdownPct)}\` | \`${round4(c1StressSummary.gross_price_R)}\` | \`${round4(c1StressSummary.fee_slippage_R)}\` | \`${round4(c1StressSummary.funding_R)}\` | \`${round4(c1StressSummary.net_true_R)}\` | \`${round4(c1StressSummary.avgNetTrueR)}\` | \`${pfJson(c1StressSummary.profitFactorNetR)}\` | \`${c1StressSummary.maxConservationErr.toExponential(1)}\` |`,
    `| \`C2_POST_CASCADE\` | \`${c2StressSummary.tradeCount}\` | \`${round4(c2StressRun.finalEquityUsd)}\` | \`${round4(c2StressRun.maxDrawdownPct)}\` | \`${round4(c2StressSummary.gross_price_R)}\` | \`${round4(c2StressSummary.fee_slippage_R)}\` | \`${round4(c2StressSummary.funding_R)}\` | \`${round4(c2StressSummary.net_true_R)}\` | \`${round4(c2StressSummary.avgNetTrueR)}\` | \`${pfJson(c2StressSummary.profitFactorNetR)}\` | \`${c2StressSummary.maxConservationErr.toExponential(1)}\` |`
  );

  const reportLines = [
    `# Research Trial \`K = ${TRIAL_K}\` — \`${TRIAL_ID}\` (${runId})`,
    '',
    noKillSwitch
      ? '> **WARNING:** Diagnostic run with `--no-killswitch` (`maxEquityDdPct = 999`). NOT valid as final SAFE-04 live gate evidence.'
      : '> **SAFE-04 Kill-Switch:** **ACTIVE** (`maxEquityDdPct = 25.0%`).',
    '',
    `- **Mode:** \`${modeLabel}\` | **Baseline:** \`P1_H1_H2_H3_700\` | **Deltas:** \`s4bAllowLong: false, e1MaxPitRank: ${E1_MAX_PIT_RANK}\` | **K:** \`${TRIAL_K}\` | **SAFE-04:** \`${ksBadge}\` | **Concurrency:** \`${concurrency}\` | **Elapsed:** \`${elapsedSec}s\``,
    `- **Window:** \`${new Date(startMs).toISOString().slice(0, 10)}\` -> \`${new Date(endMs).toISOString().slice(0, 10)}\` | **Manifest:** \`${manifest.pit_snapshot_id}\` (\`universe=${manifest.universe.length}\`, \`months=${scheduleMonthCount}\`, \`schedule_hash=${(manifest.pit_schedule_hash ?? '').slice(0, 12)}\`)`,
    `- **Bit-Parity (2x \`PHASE1A_0BP_PARITY\`):** \`${parity.gate}\` (\`diffs=${parity.tradeDiffs}\`, \`eqDrift=$${parity.equityDriftUsd.toFixed(6)}\`)`,
    `- **S4B_LONG Guard:** \`total S4B_LONG across all presets = ${s4bLongCountAll}\` (\`${gates.GATE_K1_S4B_LONG_ZERO}\`)`,
    `- **E1_PURE PIT-Rank Guard:** \`trades with PIT rank > ${E1_MAX_PIT_RANK} across all presets = ${e1RankGt15All}\` (\`unranked=${e1UnrankedAll}\`, \`${gates.GATE_K2_E1_RANK_LE15}\`)`,
    `- **Oracle & Conservation:** \`OracleViolations=${oracleViolations}\` | \`Max4WayErr=${max4WayErr.toExponential(2)}\` | \`WalletDbDrift=$${vip0Run.walletDbDriftUsd.toFixed(4)}\``,
    '',
    '## SAFE-04 Kill-Switch Telemetry',
    '',
    ...(parityRun1
      ? [`- \`PHASE1A_0BP_PARITY\`: ${formatKillSwitchLine(parityRun1.killSwitchEvent, noKillSwitch)}`]
      : []),
    `- \`C1_VIP0_BASE\`: ${formatKillSwitchLine(vip0Run.killSwitchEvent, noKillSwitch)}`,
    `- \`C1_VIP0_STRESS\`: ${formatKillSwitchLine(c1StressRun.killSwitchEvent, noKillSwitch)}`,
    `- \`C2_POST_CASCADE\`: ${formatKillSwitchLine(c2StressRun.killSwitchEvent, noKillSwitch)}`,
    '',
    '## 4-Way R Decomposition & Stress Matrix (`K = 2`)',
    '',
    '| Preset | Trades | Final Eq ($) | Max DD (%) | Gross R | Fee/Slip R | Funding R | Net True R | Avg Net R | PF | Max Err |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...matrixRows,
    '',
    '## Sleeve / Direction Breakdown & Era-1 vs. Era-2 (`C1_VIP0_BASE`)',
    '',
    '| Leg | n | Win% | Gross R | Fee/Slip R | Funding R | Net R | Avg R | PF | Era 1 (n / Net R) | Era 2 (n / Net R) |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...sleeveDirTable.map(
      (r) =>
        `| \`${r.key}\` | \`${r.n}\` | \`${r.winRatePct}\` | \`${r.grossR}\` | \`${r.feeSlipR}\` | \`${r.fundingR}\` | \`${r.netR}\` | \`${r.avgNetR}\` | \`${r.pf}\` | \`${r.era1N} / ${r.era1NetR}\` | \`${r.era2N} / ${r.era2NetR}\` |`
    ),
    '',
    '## V2 Statistics (`C1_VIP0_BASE`, `K = 2`) & Mainnet Gates',
    '',
    `- **Era Split:** \`Era1 n=${era1R.length}, PF=${pfJson(calcProfitFactorFromR(era1R))}\` | \`Era2 n=${era2R.length}, PF=${pfJson(calcProfitFactorFromR(era2R))}\``,
    `- **Newey-West HAC:** \`t=${round4(hac.tStat)}\` (lag \`${hac.lag}\`, \`T=${hac.n}\` days) | **Sharpe:** \`${round4(psrDsr.sharpeAnnualized)}\` | **PSR:** \`${(psrDsr.psrVsZero * 100).toFixed(2)}%\` | **DSR (K=${TRIAL_K}):** \`${round4(psrDsr.dsr)}\``,
    `- **Block-Bootstrap (${bootstrap.iterations}x, b=${bootstrap.blockSize}):** \`mean=${round4(bootstrap.bootMean)}\`, \`CI95=[${round4(bootstrap.ci95Low)}, ${round4(bootstrap.ci95High)}]\``,
    `- **Event-Clustered (48h):** \`G=${cluster48.distinctEvents}\`, \`N_eff=${round4(cluster48.nEff)}\`, \`t_cluster=${round4(cluster48.clusteredT)}\``,
    `- **Daily Corr vs \`E1_PURE\` / \`S4B_SHORT\`:** \`${corrMatrix.PORTFOLIO?.E1_PURE ?? 0}\` / \`${corrMatrix.PORTFOLIO?.S4B_SHORT ?? 0}\``,
    `- **G1–G5:** \`G1=${g1ToG5.G1_SIGNIFICANCE}\`, \`G2=${g1ToG5.G2_REGIME_24M}\`, \`G3=${g1ToG5.G3_DUAL_SLEEVE}\`, \`G4=${g1ToG5.G4_MARGIN}\`, \`G5=${g1ToG5.G5_TAIL_RISK_1Y}\` (\`${g1ToG5.passedCount}/${g1ToG5.evaluatedCount}\`)`,
    '',
    `- Stress note: \`${COST_PRESETS.C2_POST_CASCADE.description}\`.`,
  ];

  const payload = {
    run_id: runId,
    generated_at_iso: new Date().toISOString(),
    mode: (isSmoke ? 'smoke' : 'full') as 'smoke' | 'full',
    multiple_testing_K: TRIAL_K,
    manifest: {
      pit_snapshot_id: manifest.pit_snapshot_id,
      universe_hash: manifest.universe_hash,
      specs_hash: manifest.specs_hash,
      pit_schedule_hash: manifest.pit_schedule_hash,
    },
    gates,
    metrics: {
      trial_id: TRIAL_ID,
      s4b_allow_long: false,
      e1_max_pit_rank: E1_MAX_PIT_RANK,
      no_killswitch: noKillSwitch,
      max_equity_dd_pct_cap: k2Config.maxEquityDdPct,
      concurrency,
      elapsed_sec: elapsedSec,
      s4b_long_count_all_presets: s4bLongCountAll,
      e1_rank_gt15_count_all_presets: e1RankGt15All,
      e1_unranked_count_all_presets: e1UnrankedAll,
      oracle_violations: oracleViolations,
      max_4way_err: max4WayErr,
      vip0_final_eq_usd: round4(vip0Run.finalEquityUsd),
      vip0_max_dd_pct: round4(vip0Run.maxDrawdownPct),
      vip0_wallet_db_drift_usd: round4(vip0Run.walletDbDriftUsd),
      kill_switch_vip0: vip0Run.killSwitchEvent ?? { triggered: false },
      kill_switch_c1_stress: c1StressRun.killSwitchEvent ?? { triggered: false },
      kill_switch_c2_stress: c2StressRun.killSwitchEvent ?? { triggered: false },
      sleeve_direction: sleeveDirTable,
      era1_pf: pfJson(calcProfitFactorFromR(era1R)),
      era2_pf: pfJson(calcProfitFactorFromR(era2R)),
      hac_t: round4(hac.tStat),
      sharpe_ann: round4(psrDsr.sharpeAnnualized),
      psr_pct: round4(psrDsr.psrVsZero * 100),
      dsr: round4(psrDsr.dsr),
      boot_ci95: [round4(bootstrap.ci95Low), round4(bootstrap.ci95High)],
      cluster_t_48h: round4(cluster48.clusteredT),
    },
    four_way_r: {
      ...(parityRun1 && paritySummary
        ? {
            PHASE1A_0BP_PARITY: {
              n: paritySummary.tradeCount,
              gross: round4(paritySummary.gross_price_R),
              fee_slip: round4(paritySummary.fee_slippage_R),
              funding: round4(paritySummary.funding_R),
              net: round4(paritySummary.net_true_R),
              avg_net: round4(paritySummary.avgNetTrueR),
              pf: pfJson(paritySummary.profitFactorNetR),
              max_dd_pct: round4(parityRun1.maxDrawdownPct),
              max_err: paritySummary.maxConservationErr,
            },
          }
        : {}),
      C1_VIP0_BASE: {
        n: vip0Summary.tradeCount,
        gross: round4(vip0Summary.gross_price_R),
        fee_slip: round4(vip0Summary.fee_slippage_R),
        funding: round4(vip0Summary.funding_R),
        net: round4(vip0Summary.net_true_R),
        avg_net: round4(vip0Summary.avgNetTrueR),
        pf: pfJson(vip0Summary.profitFactorNetR),
        max_dd_pct: round4(vip0Run.maxDrawdownPct),
        max_err: vip0Summary.maxConservationErr,
      },
      C1_VIP0_STRESS: {
        n: c1StressSummary.tradeCount,
        gross: round4(c1StressSummary.gross_price_R),
        fee_slip: round4(c1StressSummary.fee_slippage_R),
        funding: round4(c1StressSummary.funding_R),
        net: round4(c1StressSummary.net_true_R),
        avg_net: round4(c1StressSummary.avgNetTrueR),
        pf: pfJson(c1StressSummary.profitFactorNetR),
        max_dd_pct: round4(c1StressRun.maxDrawdownPct),
        max_err: c1StressSummary.maxConservationErr,
      },
      C2_POST_CASCADE: {
        n: c2StressSummary.tradeCount,
        gross: round4(c2StressSummary.gross_price_R),
        fee_slip: round4(c2StressSummary.fee_slippage_R),
        funding: round4(c2StressSummary.funding_R),
        net: round4(c2StressSummary.net_true_R),
        avg_net: round4(c2StressSummary.avgNetTrueR),
        pf: pfJson(c2StressSummary.profitFactorNetR),
        max_dd_pct: round4(c2StressRun.maxDrawdownPct),
        max_err: c2StressSummary.maxConservationErr,
      },
    },
    correlations: corrMatrix,
    g1_to_g5: { ...g1ToG5 },
  };

  fs.mkdirSync(path.dirname(outMdPath), { recursive: true });
  fs.mkdirSync(path.dirname(outJsonPath), { recursive: true });
  const mdText = `${reportLines.join('\n').trim()}\n`;
  const jsonText = `${formatSummaryJsonBounded(payload, MAX_SUMMARY_JSON_LINES)}\n`;
  fs.writeFileSync(outMdPath, mdText, 'utf8');
  fs.writeFileSync(outJsonPath, jsonText, 'utf8');
  if (mirrorPath) {
    fs.mkdirSync(path.dirname(mirrorPath), { recursive: true });
    fs.writeFileSync(mirrorPath, mdText, 'utf8');
  }

  const s4bLongRow = sleeveDirTable.find((r) => r.key === 'S4B_LONG')!;
  console.log(
    [
      `[TRIAL] ${TRIAL_ID} (K=${TRIAL_K}, mode=${modeLabel}, safe04=${ksBadge}, concurrency=${concurrency})`,
      `[GATES] ${Object.entries(gates).map(([k, v]) => `${k}=${v}`).join(' | ')}`,
      `[PARITY] diffs=${parity.tradeDiffs} eqDrift=$${parity.equityDriftUsd.toFixed(6)}`,
      `[CHECK] S4B_LONG=${s4bLongCountAll} (vip0=${s4bLongRow.n}) E1_RANK_GT15=${e1RankGt15All} (unranked=${e1UnrankedAll}) Max4WayErr=${max4WayErr} OracleViolations=${oracleViolations}`,
      `[VIP0] eq=$${round4(vip0Run.finalEquityUsd)} dd=${round4(vip0Run.maxDrawdownPct)}% n=${vip0Summary.tradeCount} netR=${round4(vip0Summary.net_true_R)} ksTriggered=${Boolean(vip0Run.killSwitchEvent?.triggered)}`,
      `[OUT] md=${outMdPath} json=${outJsonPath}${mirrorPath ? ` mirror=${mirrorPath}` : ''} (${elapsedSec}s)`,
    ].join('\n')
  );
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
