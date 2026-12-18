import fs from 'node:fs';
import { parseArgs } from 'node:util';
import type { BybitInstrumentSpec, OhlcvBar, RuntimeConfig } from '../src/shared/types.ts';
import { MAJ10_SYMBOLS } from '../src/shared/universe.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import {
  COST_PRESETS,
  decomposeReplayPositions,
} from '../src/server/research/costModel.ts';
import { loadTrialRegister, writeHandoverArtifacts } from '../src/server/research/handoverWriter.ts';
import {
  buildVersionedManifest,
  instrumentsMapFromManifest,
  isCryptoEligibleSymbol,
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
import { runFullStackReplay } from '../src/server/verification/fullStackReplay.ts';

function parseDateMs(raw: string, fallback: string): number {
  const iso = raw.trim() || fallback;
  const full = iso.includes('T') ? iso : `${iso}T00:00:00Z`;
  const ms = Date.parse(full);
  if (!Number.isFinite(ms)) throw new Error(`Invalid date argument: ${raw}`);
  return ms;
}

/**
 * Deterministic 14-day replay slice (with 680h warmup bars for E1/S4B indicators)
 * exercising MAJ10 quorum, dynamic funding intervals (480 -> 240 -> 60m),
 * and one native `deliveryTime` delisting event in `< 3s`.
 */
function buildSmokeMarketSlice(): {
  symbols: string[];
  bars1hBySymbol: Map<string, OhlcvBar[]>;
  fundingBySymbol: Map<string, Map<number, number>>;
  deliveryTimeBySymbol: Map<string, number>;
  instruments: Map<string, BybitInstrumentSpec>;
  startMs: number;
  endMs: number;
} {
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

  // Simulate one delisting mid-slice on the last symbol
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

  return { symbols, bars1hBySymbol, fundingBySymbol, deliveryTimeBySymbol, instruments, startMs, endMs };
}

function loadFullFromPitStore(
  dbPath: string,
  startMs: number,
  endMs: number
): {
  symbols: string[];
  bars1hBySymbol: Map<string, OhlcvBar[]>;
  fundingBySymbol: Map<string, Map<number, number>>;
  deliveryTimeBySymbol: Map<string, number>;
  instruments: Map<string, BybitInstrumentSpec>;
  startMs: number;
  endMs: number;
  rawInstruments: ReturnType<ResearchPitStore['getInstruments']>;
} {
  if (!fs.existsSync(dbPath)) {
    throw new Error(
      `Research PIT DB not found at ${dbPath}. Run scripts/backfill-pit-48m.ts first.`
    );
  }
  const store = new ResearchPitStore(dbPath);
  try {
    const rawInstruments = store.getInstruments();
    const eligible = rawInstruments.filter(
      (i) =>
        isCryptoEligibleSymbol(i.symbol) &&
        (i.deliveryTimeMs === null || i.deliveryTimeMs >= startMs)
    );
    const warmupStart = startMs - 90 * DAY_MS;
    const bars1hBySymbol = new Map<string, OhlcvBar[]>();
    const fundingBySymbol = new Map<string, Map<number, number>>();
    const deliveryTimeBySymbol = new Map<string, number>();
    const instruments = new Map<string, BybitInstrumentSpec>();
    const symbols: string[] = [];

    for (const meta of eligible) {
      const bars = store.getKlines(meta.symbol, '1h', warmupStart, endMs);
      if (bars.length === 0) continue;
      symbols.push(meta.symbol);
      bars1hBySymbol.set(meta.symbol, bars);
      fundingBySymbol.set(meta.symbol, store.getFundingMap(meta.symbol, warmupStart, endMs));
      if (meta.deliveryTimeMs !== null) {
        deliveryTimeBySymbol.set(meta.symbol, meta.deliveryTimeMs);
      }
      instruments.set(meta.symbol, {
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
      startMs,
      endMs,
      rawInstruments,
    };
  } finally {
    store.close();
  }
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

function compareBitParity(
  a: Awaited<ReturnType<typeof runFullStackReplay>>,
  b: Awaited<ReturnType<typeof runFullStackReplay>>
): { tradeDiffs: number; equityDriftUsd: number; ok: boolean } {
  let tradeDiffs = Math.abs(a.closedPositions.length - b.closedPositions.length);
  const len = Math.min(a.closedPositions.length, b.closedPositions.length);
  for (let i = 0; i < len; i++) {
    const pa = a.closedPositions[i];
    const pb = b.closedPositions[i];
    if (
      pa.symbol !== pb.symbol ||
      pa.side !== pb.side ||
      pa.openedAtMs !== pb.openedAtMs ||
      pa.closedAtMs !== pb.closedAtMs ||
      Math.abs((pa.realisedPnlUsd ?? 0) - (pb.realisedPnlUsd ?? 0)) > 1e-6 ||
      Math.abs((pa.trueR ?? 0) - (pb.trueR ?? 0)) > 1e-6
    ) {
      tradeDiffs += 1;
    }
  }
  const equityDriftUsd = Math.abs(a.finalEquityUsd - b.finalEquityUsd);
  return {
    tradeDiffs,
    equityDriftUsd: Number(equityDriftUsd.toFixed(6)),
    ok: tradeDiffs === 0 && equityDriftUsd === 0 && a.violations.length === 0 && b.violations.length === 0,
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      smoke: { type: 'boolean', default: false },
      db: { type: 'string', default: DEFAULT_RESEARCH_PIT_DB_PATH },
      from: { type: 'string', default: '2022-12-01' },
      to: { type: 'string', default: '2026-12-01' },
      'run-id': { type: 'string', default: '' },
      bootstrap: { type: 'string', default: '' },
      'mirror-briefing': { type: 'string', default: '' },
    },
  });

  const isSmoke = Boolean(values.smoke);
  const runId = values['run-id']?.trim() || (isSmoke ? 'fallc_ticket2_smoke' : 'fallc_ticket2_infra');
  const bootstrapIters = Math.max(
    50,
    Number(values.bootstrap?.trim() || (isSmoke ? '200' : '10000'))
  );
  const mirrorBriefingPath = values['mirror-briefing']?.trim() || undefined;
  const register = loadTrialRegister();
  const t0 = Date.now();

  const data = isSmoke
    ? buildSmokeMarketSlice()
    : loadFullFromPitStore(
        values.db ?? DEFAULT_RESEARCH_PIT_DB_PATH,
        parseDateMs(values.from ?? '2022-12-01', '2022-12-01'),
        parseDateMs(values.to ?? '2026-12-01', '2026-12-01')
      );

  const { manifest } = buildVersionedManifest({
    snapshotIdPrefix: runId,
    startMs: data.startMs,
    endMs: data.endMs,
    universe: data.symbols,
    instruments: Array.from(data.instruments.values()),
  });
  const frozenInstruments = instrumentsMapFromManifest(manifest);

  // Explicit frozen P1_H1_H2_H3_700 baseline overrides (per Dok 05)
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

  const sharedReplayOpts = {
    symbols: manifest.universe,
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
  };

  // (a) 2x manifest-locked PHASE1A_0BP_PARITY runs for exact bit-parity check
  const parityRun1 = await runFullStackReplay({
    ...sharedReplayOpts,
    slippagePreset: 'PHASE1A_0BP_PARITY',
  });
  const parityRun2 = await runFullStackReplay({
    ...sharedReplayOpts,
    slippagePreset: 'PHASE1A_0BP_PARITY',
  });
  const parity = compareBitParity(parityRun1, parityRun2);

  // (b) C1_VIP0_BASE cost-matrix baseline inventory (does NOT count as a strategy trial; K remains 0)
  const vip0Run = await runFullStackReplay({
    ...sharedReplayOpts,
    slippagePreset: 'C1_VIP0_BASE',
  });

  const parityDecomp = decomposeReplayPositions(parityRun1.closedPositions, 'PHASE1A_0BP_PARITY');
  const vip0Decomp = decomposeReplayPositions(vip0Run.closedPositions, 'C1_VIP0_BASE');

  const midMs = data.startMs + (data.endMs - data.startMs) / 2;
  const era1R = vip0Run.closedPositions
    .filter((p) => (p.closedAtMs ?? p.openedAtMs) < midMs)
    .map((p) => vip0Decomp.trades.find((t) => t.positionId === p.id)?.net_true_R ?? 0);
  const era2R = vip0Run.closedPositions
    .filter((p) => (p.closedAtMs ?? p.openedAtMs) >= midMs)
    .map((p) => vip0Decomp.trades.find((t) => t.positionId === p.id)?.net_true_R ?? 0);
  const e1R = vip0Run.closedPositions
    .filter((p) => p.sleeve !== 'S4B_XSEC')
    .map((p) => vip0Decomp.trades.find((t) => t.positionId === p.id)?.net_true_R ?? 0);
  const s4bR = vip0Run.closedPositions
    .filter((p) => p.sleeve === 'S4B_XSEC')
    .map((p) => vip0Decomp.trades.find((t) => t.positionId === p.id)?.net_true_R ?? 0);

  const dailySeries = buildDailyNetSeries(
    vip0Run.closedPositions,
    vip0Decomp.trades,
    data.startMs,
    data.endMs,
    700
  );
  const hac = computeNeweyWestHacT(dailySeries.dailyReturn);
  const psrDsr = computePsrDsr(dailySeries.dailyReturn, register.K);
  const bootstrap = runBlockBootstrapMeanR(
    vip0Decomp.trades.map((t) => t.net_true_R),
    { iterations: bootstrapIters, blockSize: 3, seed: 42 }
  );
  const cluster48 = computeEventClusteredStats(
    vip0Run.closedPositions.map((p) => ({
      entryTsMs: p.openedAtMs,
      netR: vip0Decomp.trades.find((t) => t.positionId === p.id)?.net_true_R ?? 0,
    })),
    48
  );
  const sleeveDaily = extractSleeveDailyRSeries(
    vip0Run.closedPositions,
    vip0Decomp.trades,
    data.startMs,
    data.endMs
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
    avgNetTrueR: vip0Decomp.summary.avgNetTrueR,
    mc1yProbDd25Pct: null,
  });

  const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(2));
  const round4 = (n: number): number => (Number.isFinite(n) ? Number(n.toFixed(4)) : 0);
  const pfJson = (n: number): number | 'INF' =>
    Number.isFinite(n) ? Number(n.toFixed(4)) : n > 0 ? 'INF' : 0;
  const vip0NetImpliedEqUsd =
    700 + vip0Decomp.trades.reduce((sum, t) => sum + t.netTrueUsd, 0);

  const gates: Record<string, string> = {
    GATE_PARITY_LOCKED: parity.ok ? 'PASS' : 'FAIL',
    GATE_TRIAL_REGISTER: register.K === 0 ? 'PASS' : 'FAIL',
    GATE_FOUR_WAY_R:
      parityDecomp.summary.maxConservationErr < 1e-9 && vip0Decomp.summary.maxConservationErr < 1e-9
        ? 'PASS'
        : 'FAIL',
    GATE_ORACLE_ZERO:
      parityRun1.violations.length === 0 && vip0Run.violations.length === 0 ? 'PASS' : 'FAIL',
  };

  const briefing = [
    `# Fall-C Ticket 2 — Truth-Engine Baseline Re-Benchmark (${runId})`,
    '',
    `- **Mode:** \`${isSmoke ? 'smoke' : 'full'}\` | **Baseline:** \`P1_H1_H2_H3_700\` | **K:** \`${register.K}\` | **Elapsed:** \`${elapsedSec}s\``,
    `- **Manifest:** \`${manifest.pit_snapshot_id}\` (\`universe=${manifest.universe.length}\`, \`hash=${manifest.universe_hash.slice(0, 12)}\`, \`specs=${manifest.specs_hash.slice(0, 12)}\`)`,
    `- **Bit-Parity (2x \`PHASE1A_0BP_PARITY\`):** \`${parity.ok ? 'PASS' : 'FAIL'}\` (\`tradeDiffs=${parity.tradeDiffs}\`, \`equityDrift=$${parity.equityDriftUsd.toFixed(6)}\`, \`oracle=${parityRun1.violations.length}\`, \`delistings=${parityRun1.delistingEvents.length}\`)`,
    `- **Final Equity:** \`PHASE1A=$${round4(parityRun1.finalEquityUsd)}\` | \`C1_VIP0_BASE (net implied)=$${round4(vip0NetImpliedEqUsd)}\``,
    '',
    '## 4-Way R Decomposition (`PHASE1A_0BP_PARITY` vs. `C1_VIP0_BASE`)',
    '',
    '| Preset | Trades | Gross Price R | Fee/Slip R | Funding R | Net True R | Avg Net R | PF | Max Err |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| \`PHASE1A_0BP_PARITY\` | \`${parityDecomp.summary.tradeCount}\` | \`${round4(parityDecomp.summary.gross_price_R)}\` | \`${round4(parityDecomp.summary.fee_slippage_R)}\` | \`${round4(parityDecomp.summary.funding_R)}\` | \`${round4(parityDecomp.summary.net_true_R)}\` | \`${round4(parityDecomp.summary.avgNetTrueR)}\` | \`${pfJson(parityDecomp.summary.profitFactorNetR)}\` | \`${parityDecomp.summary.maxConservationErr.toExponential(1)}\` |`,
    `| \`C1_VIP0_BASE\` | \`${vip0Decomp.summary.tradeCount}\` | \`${round4(vip0Decomp.summary.gross_price_R)}\` | \`${round4(vip0Decomp.summary.fee_slippage_R)}\` | \`${round4(vip0Decomp.summary.funding_R)}\` | \`${round4(vip0Decomp.summary.net_true_R)}\` | \`${round4(vip0Decomp.summary.avgNetTrueR)}\` | \`${pfJson(vip0Decomp.summary.profitFactorNetR)}\` | \`${vip0Decomp.summary.maxConservationErr.toExponential(1)}\` |`,
    '',
    '## V2 Statistics (`C1_VIP0_BASE`) & Mainnet Gates `G1`–`G5`',
    '',
    `- **Newey-West HAC:** \`t=${round4(hac.tStat)}\` (lag \`${hac.lag}\`, \`T=${hac.n}\` days) | **Sharpe:** \`${round4(psrDsr.sharpeAnnualized)}\` | **PSR:** \`${(psrDsr.psrVsZero * 100).toFixed(2)}%\` | **DSR (K=${register.K}):** \`${round4(psrDsr.dsr)}\``,
    `- **Block-Bootstrap (${bootstrap.iterations}x, b=${bootstrap.blockSize}):** \`mean=${round4(bootstrap.bootMean)}\`, \`CI95=[${round4(bootstrap.ci95Low)}, ${round4(bootstrap.ci95High)}]\``,
    `- **Event-Clustered (48h):** \`G=${cluster48.distinctEvents}\`, \`N_eff=${round4(cluster48.nEff)}\`, \`t_cluster=${round4(cluster48.clusteredT)}\``,
    `- **Daily Corr vs \`E1_PURE\` / \`S4B_SHORT\`:** \`${corrMatrix.PORTFOLIO?.E1_PURE ?? 0}\` / \`${corrMatrix.PORTFOLIO?.S4B_SHORT ?? 0}\``,
    `- **G1–G5:** \`G1=${g1ToG5.G1_SIGNIFICANCE}\`, \`G2=${g1ToG5.G2_REGIME_24M}\`, \`G3=${g1ToG5.G3_DUAL_SLEEVE}\`, \`G4=${g1ToG5.G4_MARGIN}\`, \`G5=${g1ToG5.G5_TAIL_RISK_1Y}\` (\`${g1ToG5.passedCount}/${g1ToG5.evaluatedCount}\`)`,
    '',
    `- Preset note: \`${COST_PRESETS.C1_VIP0_BASE.description}\`.`,
  ].join('\n');

  const writeRes = writeHandoverArtifacts({
    runId,
    mirrorBriefingPath,
    payload: {
      run_id: runId,
      generated_at_iso: new Date().toISOString(),
      mode: isSmoke ? 'smoke' : 'full',
      multiple_testing_K: register.K,
      manifest: {
        pit_snapshot_id: manifest.pit_snapshot_id,
        universe_hash: manifest.universe_hash,
        specs_hash: manifest.specs_hash,
      },
      gates,
      metrics: {
        elapsed_sec: elapsedSec,
        baseline: 'P1_H1_H2_H3_700',
        universe_count: manifest.universe.length,
        parity_trade_diffs: parity.tradeDiffs,
        parity_equity_drift_usd: parity.equityDriftUsd,
        delisting_events: parityRun1.delistingEvents.length,
        parity_final_eq_usd: round4(parityRun1.finalEquityUsd),
        vip0_net_implied_eq_usd: round4(vip0NetImpliedEqUsd),
        wallet_db_drift_usd: round4(parityRun1.walletDbDriftUsd),
        hac_t: round4(hac.tStat),
        hac_lag: hac.lag,
        sharpe_ann: round4(psrDsr.sharpeAnnualized),
        psr_pct: round4(psrDsr.psrVsZero * 100),
        dsr: round4(psrDsr.dsr),
        boot_iters: bootstrap.iterations,
        boot_ci95: [round4(bootstrap.ci95Low), round4(bootstrap.ci95High)],
        cluster_events_48h: cluster48.distinctEvents,
        cluster_n_eff_48h: round4(cluster48.nEff),
        cluster_t_48h: round4(cluster48.clusteredT),
      },
      four_way_r: {
        PHASE1A_0BP_PARITY: {
          n: parityDecomp.summary.tradeCount,
          gross: round4(parityDecomp.summary.gross_price_R),
          fee_slip: round4(parityDecomp.summary.fee_slippage_R),
          funding: round4(parityDecomp.summary.funding_R),
          net: round4(parityDecomp.summary.net_true_R),
          avg_net: round4(parityDecomp.summary.avgNetTrueR),
          pf: pfJson(parityDecomp.summary.profitFactorNetR),
          max_err: parityDecomp.summary.maxConservationErr,
        },
        C1_VIP0_BASE: {
          n: vip0Decomp.summary.tradeCount,
          gross: round4(vip0Decomp.summary.gross_price_R),
          fee_slip: round4(vip0Decomp.summary.fee_slippage_R),
          funding: round4(vip0Decomp.summary.funding_R),
          net: round4(vip0Decomp.summary.net_true_R),
          avg_net: round4(vip0Decomp.summary.avgNetTrueR),
          pf: pfJson(vip0Decomp.summary.profitFactorNetR),
          max_err: vip0Decomp.summary.maxConservationErr,
        },
      },
      correlations: corrMatrix,
      g1_to_g5: { ...g1ToG5 },
    },
    briefingMarkdown: briefing,
    headlineLines: [
      `[PARITY] diffs=${parity.tradeDiffs} eqDrift=$${parity.equityDriftUsd.toFixed(6)} oracle=${parityRun1.violations.length} delist=${parityRun1.delistingEvents.length}`,
      `[P1A] n=${parityDecomp.summary.tradeCount} netR=${round4(parityDecomp.summary.net_true_R)} avgR=${round4(parityDecomp.summary.avgNetTrueR)} err=${parityDecomp.summary.maxConservationErr.toExponential(1)}`,
      `[VIP0] n=${vip0Decomp.summary.tradeCount} netR=${round4(vip0Decomp.summary.net_true_R)} avgR=${round4(vip0Decomp.summary.avgNetTrueR)} hacT=${round4(hac.tStat)} dsr=${round4(psrDsr.dsr)}`,
      `[G1-G5] ${g1ToG5.passedCount}/${g1ToG5.evaluatedCount} (${g1ToG5.G1_SIGNIFICANCE}/${g1ToG5.G2_REGIME_24M}/${g1ToG5.G3_DUAL_SLEEVE}/${g1ToG5.G4_MARGIN}/${g1ToG5.G5_TAIL_RISK_1Y}) elapsed=${elapsedSec}s`,
    ],
  });

  console.log(writeRes.consoleBlock);
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
