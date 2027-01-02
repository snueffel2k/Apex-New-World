#!/usr/bin/env node
/**
 * Apex v8.0-LEAN — S4B_XSEC Stop-Physik Research (Post-Unseal Diagnosis & Leave-One-Era-Out)
 * ==========================================================================================
 * Isolated research script (ZERO-TOUCH on src/server/*, src/client/*, src/sidecars/*, deploy.sh).
 *
 * Evaluates 3 strictly causal S4B_XSEC SHORT stop-structure variants against canonical v8.0-LEAN:
 *   - V1: Initial SL floor ({2.5%, 3.0%}) x Chandelier buffer ({1.6R, 1.8R, 2.0R, 1.6R+0.25*ATR1h})
 *   - V2: Structural Swing-High SL (HighestHigh(W) + buf*ATR1h, W in {12h,24h}, buf in {0.25,0.50})
 *   - V3: Causal bearish 1h FVG gap-top SL (Low[i-2] > High[i], unmitigated in 24h, gap_top > entry)
 *
 * Enforces:
 *   - Strictly closed 1h candles <= t before 00:00 UTC entry (Zero Lookahead)
 *   - Exact 1R = 0.50% Equity sizing via production `computeOneShotSizing` (`M-20` zero-liq lev)
 *   - GUARD-2 > 4.5% strict SKIP rule for V2/V3 (never clamp SL to 4.5%)
 *   - E1_PURE & all entry signals 100% unchanged
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { CostPresetId } from '../../src/server/research/costModel.ts';
import {
  formatChandelierLabel,
  loadPitDatasetForResearch,
  precomputeCausalSignals,
  runFastV80Replay,
  summarizeWindow,
  type FastReplayResult,
  type PrecomputedSignalsBundle,
  type S4bChandelierSpec,
  type S4bStopVariantSpec,
  type SimTradeRecord,
  type WindowMetrics,
} from './s4bStopStructureLib.ts';

function parseDateMs(raw: string): number {
  const iso = raw.includes('T') ? raw : `${raw}T00:00:00Z`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`Invalid date: ${raw}`);
  return ms;
}

function calcPf(vals: readonly number[]): number {
  let pos = 0;
  let neg = 0;
  for (const v of vals) {
    if (v > 0) pos += v;
    else if (v < 0) neg += Math.abs(v);
  }
  return neg > 0 ? pos / neg : pos > 0 ? 99 : 0;
}

function median(vals: readonly number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

function mean(vals: readonly number[]): number {
  if (vals.length === 0) return 0;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

function compareAgainstRefCsv(simTrades: readonly SimTradeRecord[], refCsvPath: string): Record<string, unknown> {
  if (!fs.existsSync(refCsvPath)) {
    return { refCsvFound: false, refCsvPath };
  }
  const lines = fs.readFileSync(refCsvPath, 'utf8').trim().split('\n');
  const header = lines[0].split(',');
  const idx = (name: string) => header.indexOf(name);
  const iSleeve = idx('sleeve');
  const iSym = idx('symbol');
  const iSide = idx('side');
  const iOpenMs = idx('opened_at_ms');
  const iTrueR = idx('true_r');
  const iSlPct = idx('sl_dist_pct');
  const iFee = idx('fee_slip_usd');
  const iRisk = idx('risk_usd');

  interface RefRow {
    key: string;
    sleeve: string;
    symbol: string;
    side: string;
    openHourMs: number;
    trueR: number;
    slPct: number;
    feeR: number;
  }
  const refRows: RefRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].split(',');
    const openMs = Number(c[iOpenMs]);
    const openHourMs = Math.floor(openMs / 3_600_000) * 3_600_000;
    const risk = Number(c[iRisk]);
    const feeUsd = Number(c[iFee]);
    refRows.push({
      key: `${c[iSleeve]}|${c[iSym]}|${c[iSide]}|${openHourMs}`,
      sleeve: c[iSleeve],
      symbol: c[iSym],
      side: c[iSide],
      openHourMs,
      trueR: Number(c[iTrueR]),
      slPct: Number(c[iSlPct]),
      feeR: risk > 0 ? -Math.abs(feeUsd) / risk : 0,
    });
  }

  const refByKey = new Map<string, RefRow>();
  for (const r of refRows) refByKey.set(r.key, r);
  const simByKey = new Map<string, SimTradeRecord>();
  for (const t of simTrades) {
    const openHourMs = Math.floor(t.openedAtMs / 3_600_000) * 3_600_000;
    simByKey.set(`${t.sleeve}|${t.symbol}|${t.side}|${openHourMs}`, t);
  }

  let matched = 0;
  let onlyRef = 0;
  let onlySim = 0;
  const absRDiffs: number[] = [];
  const absSlDiffs: number[] = [];
  const mismatches: Array<Record<string, unknown>> = [];

  for (const [k, r] of refByKey.entries()) {
    const s = simByKey.get(k);
    if (!s) {
      onlyRef++;
      if (mismatches.length < 15) mismatches.push({ type: 'ONLY_REF', key: k, refR: r.trueR, refSlPct: r.slPct });
    } else {
      matched++;
      const dR = Math.abs(s.trueR - r.trueR);
      const dSl = Math.abs(s.slDistPct - r.slPct);
      absRDiffs.push(dR);
      absSlDiffs.push(dSl);
      if (dR > 0.05 && mismatches.length < 15) {
        mismatches.push({
          type: 'R_DIFF',
          key: k,
          refR: r.trueR,
          simR: Number(s.trueR.toFixed(4)),
          refSl: r.slPct,
          simSl: Number(s.slDistPct.toFixed(4)),
          simReason: s.exitReason,
        });
      }
    }
  }
  for (const [k, s] of simByKey.entries()) {
    if (!refByKey.has(k)) {
      onlySim++;
      if (mismatches.length < 15) mismatches.push({ type: 'ONLY_SIM', key: k, simR: Number(s.trueR.toFixed(4)), simSlPct: Number(s.slDistPct.toFixed(4)) });
    }
  }

  const refSumR = refRows.reduce((a, b) => a + b.trueR, 0);
  const simSumR = simTrades.reduce((a, b) => a + b.trueR, 0);
  const refS4b = refRows.filter((r) => r.sleeve === 'S4B_XSEC');
  const simS4b = simTrades.filter((t) => t.sleeve === 'S4B_XSEC');

  return {
    refCsvFound: true,
    refTrades: refRows.length,
    simTrades: simTrades.length,
    matchedExactHour: matched,
    matchRatePct: refRows.length > 0 ? Number(((matched / refRows.length) * 100).toFixed(2)) : 0,
    onlyRef,
    onlySim,
    refSumR: Number(refSumR.toFixed(2)),
    simSumR: Number(simSumR.toFixed(2)),
    diffSumR: Number((simSumR - refSumR).toFixed(2)),
    refS4bTrades: refS4b.length,
    simS4bTrades: simS4b.length,
    refS4bSumR: Number(refS4b.reduce((a, b) => a + b.trueR, 0).toFixed(2)),
    simS4bSumR: Number(simS4b.reduce((a, b) => a + b.trueR, 0).toFixed(2)),
    medianAbsRDiff: Number(median(absRDiffs).toFixed(5)),
    meanAbsRDiff: Number(mean(absRDiffs).toFixed(5)),
    medianAbsSlDiffPct: Number(median(absSlDiffs).toFixed(5)),
    sampleMismatches: mismatches,
  };
}

interface ForensicsResult {
  slBuckets: Array<{
    bucket: string;
    n: number;
    sharePct: number;
    winRatePct: number;
    avgNetR: number;
    totalNetR: number;
    avgGrossR: number;
    avgFeeDragR: number;
    totalFeeDragR: number;
    pf: number;
    avgHoldHours: number;
    wickInitStops: number;
    wickRec15Count: number;
    wickRec15RateOfInitPct: number;
    wickRec15RateOfAllPct: number;
  }>;
  exitReasons: Array<{
    reason: string;
    n: number;
    sharePct: number;
    winRatePct: number;
    avgNetR: number;
    totalNetR: number;
    avgMfeR: number;
    avgGivebackNetR: number | null;
    medianGivebackNetR: number | null;
    totalGivebackNetR: number | null;
  }>;
  wickRecovery: {
    totalS4b: number;
    totalInitialStops: number;
    initStopSharePct: number;
    rec10R48h: number;
    rec15R48h: number;
    rec20R48h: number;
    rec10RateOfInitPct: number;
    rec15RateOfInitPct: number;
    rec20RateOfInitPct: number;
    rec15RateOfAllPct: number;
  };
  chandelierGiveback: {
    activatedCount: number;
    activatedSharePct: number;
    byExitReason: Array<{
      reason: string;
      n: number;
      pctGaveBackProfit: number;
      avgMfeAfterActR: number;
      avgRealizedGrossR: number;
      avgRealizedNetR: number;
      avgGivebackGrossR: number;
      medianGivebackGrossR: number;
      totalGivebackGrossR: number;
      avgGivebackNetR: number;
      totalGivebackNetR: number;
    }>;
  };
  regimeSplit: Array<{
    regime: string;
    n: number;
    winRatePct: number;
    avgNetR: number;
    totalNetR: number;
    avgFeeDragR: number;
    pf: number;
    wickRec15RateOfInitPct: number;
  }>;
}

function computeS4bForensics(s4bTrades: readonly SimTradeRecord[]): ForensicsResult {
  const bucketDefs = [
    { label: '< 2.2%', test: (p: number) => p < 2.2 },
    { label: '2.2–3.0%', test: (p: number) => p >= 2.2 && p < 3.0 },
    { label: '3.0–4.5%', test: (p: number) => p >= 3.0 && p <= 4.5 + 1e-6 },
    { label: '> 4.5%', test: (p: number) => p > 4.5 + 1e-6 },
  ];

  const slBuckets = bucketDefs
    .map((bd) => {
      const sub = s4bTrades.filter((t) => bd.test(t.slDistPct));
      if (sub.length === 0 && bd.label === '> 4.5%') return null;
      const initS = sub.filter((t) => t.exitReason === 'INITIAL_SL');
      const wick15 = initS.filter((t) => t.wickRec15R48h === true).length;
      const wins = sub.filter((t) => t.trueR > 0).length;
      const rVals = sub.map((t) => t.trueR);
      const totR = rVals.reduce((a, b) => a + b, 0);
      const totFeeR = sub.reduce((a, b) => a + b.feeSlipR, 0);
      return {
        bucket: bd.label,
        n: sub.length,
        sharePct: s4bTrades.length > 0 ? Number(((sub.length / s4bTrades.length) * 100).toFixed(1)) : 0,
        winRatePct: sub.length > 0 ? Number(((wins / sub.length) * 100).toFixed(2)) : 0,
        avgNetR: sub.length > 0 ? Number((totR / sub.length).toFixed(4)) : 0,
        totalNetR: Number(totR.toFixed(2)),
        avgGrossR: sub.length > 0 ? Number((mean(sub.map((t) => t.grossPriceR))).toFixed(4)) : 0,
        avgFeeDragR: sub.length > 0 ? Number((totFeeR / sub.length).toFixed(4)) : 0,
        totalFeeDragR: Number(totFeeR.toFixed(2)),
        pf: Number(calcPf(rVals).toFixed(3)),
        avgHoldHours: Number(mean(sub.map((t) => t.holdHours)).toFixed(1)),
        wickInitStops: initS.length,
        wickRec15Count: wick15,
        wickRec15RateOfInitPct: initS.length > 0 ? Number(((wick15 / initS.length) * 100).toFixed(1)) : 0,
        wickRec15RateOfAllPct: sub.length > 0 ? Number(((wick15 / sub.length) * 100).toFixed(1)) : 0,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const reasons = ['INITIAL_SL', 'TRAIL_SL', 'TIME_STOP', 'DELISTING', 'EOD'];
  const exitReasons = reasons
    .map((r) => {
      const sub = s4bTrades.filter((t) => t.exitReason === r);
      if (sub.length === 0) return null;
      const wins = sub.filter((t) => t.trueR > 0).length;
      const rVals = sub.map((t) => t.trueR);
      const gbs = sub.map((t) => t.givebackAfterActNetR).filter((v): v is number => v !== null);
      return {
        reason: r,
        n: sub.length,
        sharePct: s4bTrades.length > 0 ? Number(((sub.length / s4bTrades.length) * 100).toFixed(1)) : 0,
        winRatePct: Number(((wins / sub.length) * 100).toFixed(2)),
        avgNetR: Number(mean(rVals).toFixed(4)),
        totalNetR: Number(rVals.reduce((a, b) => a + b, 0).toFixed(2)),
        avgMfeR: Number(mean(sub.map((t) => t.mfeR)).toFixed(3)),
        avgGivebackNetR: gbs.length > 0 ? Number(mean(gbs).toFixed(3)) : null,
        medianGivebackNetR: gbs.length > 0 ? Number(median(gbs).toFixed(3)) : null,
        totalGivebackNetR: gbs.length > 0 ? Number(gbs.reduce((a, b) => a + b, 0).toFixed(2)) : null,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const initStops = s4bTrades.filter((t) => t.exitReason === 'INITIAL_SL');
  const rec10 = initStops.filter((t) => t.wickRec10R48h === true).length;
  const rec15 = initStops.filter((t) => t.wickRec15R48h === true).length;
  const rec20 = initStops.filter((t) => t.wickRec20R48h === true).length;

  const activated = s4bTrades.filter((t) => t.trailActivated && t.mfeAfterActR !== null);
  const byActReason = ['TRAIL_SL', 'TIME_STOP', 'DELISTING', 'EOD']
    .map((r) => {
      const sub = activated.filter((t) => t.exitReason === r);
      if (sub.length === 0) return null;
      const gbG = sub.map((t) => t.givebackAfterActGrossR ?? 0);
      const gbN = sub.map((t) => t.givebackAfterActNetR ?? 0);
      const mfeA = sub.map((t) => t.mfeAfterActR ?? 0);
      const gaveBackCount = sub.filter((t) => (t.givebackAfterActGrossR ?? 0) > 0.05).length;
      return {
        reason: r,
        n: sub.length,
        pctGaveBackProfit: Number(((gaveBackCount / sub.length) * 100).toFixed(1)),
        avgMfeAfterActR: Number(mean(mfeA).toFixed(3)),
        avgRealizedGrossR: Number(mean(sub.map((t) => t.grossPriceR)).toFixed(3)),
        avgRealizedNetR: Number(mean(sub.map((t) => t.trueR)).toFixed(3)),
        avgGivebackGrossR: Number(mean(gbG).toFixed(3)),
        medianGivebackGrossR: Number(median(gbG).toFixed(3)),
        totalGivebackGrossR: Number(gbG.reduce((a, b) => a + b, 0).toFixed(2)),
        avgGivebackNetR: Number(mean(gbN).toFixed(3)),
        totalGivebackNetR: Number(gbN.reduce((a, b) => a + b, 0).toFixed(2)),
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const regimes = ['BEAR_LOW_BREADTH', 'NEUTRAL_CHOP', 'BULL_HIGH_BREADTH'];
  const regimeSplit = regimes
    .map((reg) => {
      const sub = s4bTrades.filter((t) => t.entryRegimeBucket === reg);
      if (sub.length === 0) return null;
      const wins = sub.filter((t) => t.trueR > 0).length;
      const rVals = sub.map((t) => t.trueR);
      const initS = sub.filter((t) => t.exitReason === 'INITIAL_SL');
      const wick15 = initS.filter((t) => t.wickRec15R48h === true).length;
      return {
        regime: reg,
        n: sub.length,
        winRatePct: Number(((wins / sub.length) * 100).toFixed(2)),
        avgNetR: Number(mean(rVals).toFixed(4)),
        totalNetR: Number(rVals.reduce((a, b) => a + b, 0).toFixed(2)),
        avgFeeDragR: Number(mean(sub.map((t) => t.feeSlipR)).toFixed(4)),
        pf: Number(calcPf(rVals).toFixed(3)),
        wickRec15RateOfInitPct: initS.length > 0 ? Number(((wick15 / initS.length) * 100).toFixed(1)) : 0,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  return {
    slBuckets,
    exitReasons,
    wickRecovery: {
      totalS4b: s4bTrades.length,
      totalInitialStops: initStops.length,
      initStopSharePct: s4bTrades.length > 0 ? Number(((initStops.length / s4bTrades.length) * 100).toFixed(1)) : 0,
      rec10R48h: rec10,
      rec15R48h: rec15,
      rec20R48h: rec20,
      rec10RateOfInitPct: initStops.length > 0 ? Number(((rec10 / initStops.length) * 100).toFixed(1)) : 0,
      rec15RateOfInitPct: initStops.length > 0 ? Number(((rec15 / initStops.length) * 100).toFixed(1)) : 0,
      rec20RateOfInitPct: initStops.length > 0 ? Number(((rec20 / initStops.length) * 100).toFixed(1)) : 0,
      rec15RateOfAllPct: s4bTrades.length > 0 ? Number(((rec15 / s4bTrades.length) * 100).toFixed(1)) : 0,
    },
    chandelierGiveback: {
      activatedCount: activated.length,
      activatedSharePct: s4bTrades.length > 0 ? Number(((activated.length / s4bTrades.length) * 100).toFixed(1)) : 0,
      byExitReason: byActReason,
    },
    regimeSplit,
  };
}

function computeRegimeMetrics(res: FastReplayResult, startDateIso: string, endDateIsoExclusive: string): Record<string, { n: number; wr: number; avgR: number; totR: number; feeR: number; pf: number }> {
  const sMs = Date.parse(`${startDateIso}T00:00:00Z`);
  const eMs = Date.parse(`${endDateIsoExclusive}T00:00:00Z`);
  const out: Record<string, { n: number; wr: number; avgR: number; totR: number; feeR: number; pf: number }> = {};
  for (const reg of ['BEAR_LOW_BREADTH', 'NEUTRAL_CHOP']) {
    const sub = res.trades.filter(
      (t) => t.sleeve === 'S4B_XSEC' && t.closedAtMs >= sMs && t.closedAtMs < eMs && t.entryRegimeBucket === reg
    );
    const rv = sub.map((t) => t.trueR);
    out[reg] = {
      n: sub.length,
      wr: sub.length > 0 ? Number(((sub.filter((t) => t.trueR > 0).length / sub.length) * 100).toFixed(1)) : 0,
      avgR: sub.length > 0 ? Number(mean(rv).toFixed(4)) : 0,
      totR: Number(rv.reduce((a, b) => a + b, 0).toFixed(2)),
      feeR: Number(sub.reduce((a, b) => a + b.feeSlipR, 0).toFixed(2)),
      pf: Number(calcPf(rv).toFixed(3)),
    };
  }
  return out;
}

function evalSkippedCounterfactual(
  skippedKeys: ReadonlyArray<{ entryTsMs: number; symbol: string }>,
  baseTradeMap: ReadonlyMap<string, SimTradeRecord>
): { skippedSignals: number; matchedFilledInBase: number; baseWrPct: number; baseAvgNetR: number; baseTotalNetR: number; basePf: number } {
  const matched: SimTradeRecord[] = [];
  for (const s of skippedKeys) {
    const key = `${s.symbol}_${s.entryTsMs}`;
    const bt = baseTradeMap.get(key);
    if (bt) matched.push(bt);
  }
  const rv = matched.map((t) => t.trueR);
  return {
    skippedSignals: skippedKeys.length,
    matchedFilledInBase: matched.length,
    baseWrPct: matched.length > 0 ? Number(((matched.filter((t) => t.trueR > 0).length / matched.length) * 100).toFixed(1)) : 0,
    baseAvgNetR: matched.length > 0 ? Number(mean(rv).toFixed(4)) : 0,
    baseTotalNetR: Number(rv.reduce((a, b) => a + b, 0).toFixed(2)),
    basePf: Number(calcPf(rv).toFixed(3)),
  };
}

function buildV1Variants(): S4bStopVariantSpec[] {
  const floors: Array<number | undefined> = [undefined, 2.5, 3.0];
  const chands: S4bChandelierSpec[] = [
    { kind: 'MULT_R', trailR: 1.6 },
    { kind: 'MULT_R', trailR: 1.8 },
    { kind: 'MULT_R', trailR: 2.0 },
    { kind: 'MULT_R_PLUS_ATR', trailR: 1.6, atrMult: 0.25 },
  ];
  const out: S4bStopVariantSpec[] = [];
  for (const floorPct of floors) {
    for (const ch of chands) {
      if (floorPct === undefined && ch.kind === 'MULT_R' && ch.trailR === 1.6) {
        out.push({
          id: 'BASE',
          family: 'BASE',
          label: 'BASE (ATR-SL, 1.6R)',
          chandelier: ch,
          guard2MaxSlPct: 4.5,
        });
      } else {
        const fTag = floorPct !== undefined ? `F${String(floorPct).replace('.', '')}` : 'F0';
        const cTag =
          ch.kind === 'MULT_R'
            ? `C${String(ch.trailR).replace('.', '')}`
            : `C${String(ch.trailR).replace('.', '')}pATR25`;
        const fLbl = floorPct !== undefined ? `floor=${floorPct.toFixed(1)}%` : 'no-floor';
        out.push({
          id: `V1_${fTag}_${cTag}`,
          family: 'V1',
          label: `V1 (${fLbl}, ${formatChandelierLabel(ch)})`,
          floorPct,
          chandelier: ch,
          guard2MaxSlPct: 4.5,
        });
      }
    }
  }
  return out;
}

function buildV2Variants(bestCh: S4bChandelierSpec): S4bStopVariantSpec[] {
  const out: S4bStopVariantSpec[] = [];
  const chList: Array<{ tag: string; spec: S4bChandelierSpec }> = [{ tag: 'C16', spec: { kind: 'MULT_R', trailR: 1.6 } }];
  const bestIsBase = bestCh.kind === 'MULT_R' && bestCh.trailR === 1.6;
  if (!bestIsBase) {
    const bTag =
      bestCh.kind === 'MULT_R'
        ? `C${String(bestCh.trailR).replace('.', '')}`
        : `C${String(bestCh.trailR).replace('.', '')}pATR25`;
    chList.push({ tag: bTag, spec: bestCh });
  }
  for (const w of [12, 24]) {
    for (const buf of [0.25, 0.50]) {
      for (const ch of chList) {
        const bStr = String(buf).replace('.', '');
        out.push({
          id: `V2_W${w}_B${bStr}_${ch.tag}`,
          family: 'V2',
          label: `V2 (HH${w}h+${buf.toFixed(2)}ATR, ${formatChandelierLabel(ch.spec)})`,
          swingLookbackHours: w,
          swingAtrBuf: buf,
          chandelier: ch.spec,
          guard2MaxSlPct: 4.5,
        });
      }
    }
  }
  return out;
}

function buildV3Variants(bestCh: S4bChandelierSpec): S4bStopVariantSpec[] {
  const out: S4bStopVariantSpec[] = [];
  const chList: Array<{ tag: string; spec: S4bChandelierSpec }> = [{ tag: 'C16', spec: { kind: 'MULT_R', trailR: 1.6 } }];
  const bestIsBase = bestCh.kind === 'MULT_R' && bestCh.trailR === 1.6;
  if (!bestIsBase) {
    const bTag =
      bestCh.kind === 'MULT_R'
        ? `C${String(bestCh.trailR).replace('.', '')}`
        : `C${String(bestCh.trailR).replace('.', '')}pATR25`;
    chList.push({ tag: bTag, spec: bestCh });
  }
  for (const sel of ['youngest', 'nearest'] as const) {
    for (const buf of [0.25, 0.50]) {
      for (const ch of chList) {
        const sTag = sel === 'youngest' ? 'YNG' : 'NR';
        const bStr = String(buf).replace('.', '');
        out.push({
          id: `V3_${sTag}_B${bStr}_${ch.tag}`,
          family: 'V3',
          label: `V3 (FVG24h-${sel}+${buf.toFixed(2)}ATR, ${formatChandelierLabel(ch.spec)})`,
          fvgLookbackHours: 24,
          fvgSelection: sel,
          fvgMitigation: 'wick',
          fvgAtrBuf: buf,
          chandelier: ch.spec,
          guard2MaxSlPct: 4.5,
          isSensitivity: sel === 'nearest',
        });
      }
    }
  }
  // Close-mitigation sensitivity checks (primary buffer 0.25 & 0.50, 1.6R)
  for (const buf of [0.25, 0.50]) {
    const bStr = String(buf).replace('.', '');
    out.push({
      id: `V3_YNG_CMIT_B${bStr}_C16`,
      family: 'V3',
      label: `V3 (FVG24h-youngest-closeMit+${buf.toFixed(2)}ATR, 1.6R)`,
      fvgLookbackHours: 24,
      fvgSelection: 'youngest',
      fvgMitigation: 'close',
      fvgAtrBuf: buf,
      chandelier: { kind: 'MULT_R', trailR: 1.6 },
      guard2MaxSlPct: 4.5,
      isSensitivity: true,
    });
  }
  return out;
}

interface VariantCellBundle {
  variant: S4bStopVariantSpec;
  coupled_2k_c1: { era0: WindowMetrics; era1: WindowMetrics; era2: WindowMetrics; m48: WindowMetrics; era0IntraDd: number; m48IntraDd: number; regime48: Record<string, unknown>; regime0: Record<string, unknown>; ks48: boolean; ks0: boolean; gapMatch48Pct: number; gapMatch0Pct: number; skipCf48: Record<string, unknown>; skipCf0: Record<string, unknown> };
  coupled_2k_c2: { era0: WindowMetrics; era1: WindowMetrics; era2: WindowMetrics; m48: WindowMetrics; era0IntraDd: number; m48IntraDd: number; ks48: boolean; ks0: boolean };
  coupled_700_c1: { era0: WindowMetrics; era1: WindowMetrics; era2: WindowMetrics; m48: WindowMetrics; era0IntraDd: number; m48IntraDd: number; ks48: boolean; ks0: boolean };
  coupled_700_c2: { era0: WindowMetrics; era1: WindowMetrics; era2: WindowMetrics; m48: WindowMetrics; era0IntraDd: number; m48IntraDd: number; ks48: boolean; ks0: boolean };
  standalone_2k_c1: { era0: WindowMetrics; era1: WindowMetrics; era2: WindowMetrics; m48: WindowMetrics; era0IntraDd: number; m48IntraDd: number; regime48: Record<string, unknown>; regime0: Record<string, unknown>; gapMatch48Pct: number; gapMatch0Pct: number; skipCf48: Record<string, unknown>; skipCf0: Record<string, unknown> };
  standalone_2k_c2: { era0: WindowMetrics; era1: WindowMetrics; era2: WindowMetrics; m48: WindowMetrics; era0IntraDd: number; m48IntraDd: number };
  standalone_700_c1: { era0: WindowMetrics; era1: WindowMetrics; era2: WindowMetrics; m48: WindowMetrics; era0IntraDd: number; m48IntraDd: number };
  standalone_700_c2: { era0: WindowMetrics; era1: WindowMetrics; era2: WindowMetrics; m48: WindowMetrics; era0IntraDd: number; m48IntraDd: number };
}

function evalVariant(
  variant: S4bStopVariantSpec,
  b48: PrecomputedSignalsBundle,
  b0: PrecomputedSignalsBundle,
  baseS4bMap48: ReadonlyMap<string, SimTradeRecord>,
  baseS4bMap0: ReadonlyMap<string, SimTradeRecord>,
  bootIters: number
): VariantCellBundle {
  const e0s = parseDateMs('2021-01-01');
  const e0e = parseDateMs('2022-12-01');
  const e1s = parseDateMs('2022-12-01');
  const e1e = parseDateMs('2024-12-01');
  const e2s = parseDateMs('2024-12-01');
  const e2e = parseDateMs('2026-12-02');

  const runPair = (mode: 'COUPLED' | 'S4B_STANDALONE', eq: number, preset: CostPresetId) => {
    const r48 = runFastV80Replay({ bundle: b48, variant, presetId: preset, initialEquityUsd: eq, mode });
    const r0 = runFastV80Replay({ bundle: b0, variant, presetId: preset, initialEquityUsd: eq, mode });
    return {
      r48,
      r0,
      era0: summarizeWindow(r0, '2021-01-01', '2022-12-01', e0s, e0e, bootIters),
      era1: summarizeWindow(r48, '2022-12-01', '2024-12-01', e1s, e1e, bootIters),
      era2: summarizeWindow(r48, '2024-12-01', '2026-12-02', e2s, e2e, bootIters),
      m48: summarizeWindow(r48, '2022-12-01', '2026-12-02', e1s, e2e, bootIters),
    };
  };

  const c2k1 = runPair('COUPLED', 2000, 'C1_VIP0_BASE');
  const c2k2 = runPair('COUPLED', 2000, 'C2_POST_CASCADE');
  const c7001 = runPair('COUPLED', 700, 'C1_VIP0_BASE');
  const c7002 = runPair('COUPLED', 700, 'C2_POST_CASCADE');

  const s2k1 = runPair('S4B_STANDALONE', 2000, 'C1_VIP0_BASE');
  const s2k2 = runPair('S4B_STANDALONE', 2000, 'C2_POST_CASCADE');
  const s7001 = runPair('S4B_STANDALONE', 700, 'C1_VIP0_BASE');
  const s7002 = runPair('S4B_STANDALONE', 700, 'C2_POST_CASCADE');

  const gapPct = (r: FastReplayResult) =>
    r.s4bSignalsEvaluated > 0 ? Number(((r.s4bGapMatchedSignals / r.s4bSignalsEvaluated) * 100).toFixed(2)) : 0;

  return {
    variant,
    coupled_2k_c1: {
      era0: c2k1.era0, era1: c2k1.era1, era2: c2k1.era2, m48: c2k1.m48,
      era0IntraDd: Number(c2k1.r0.maxIntraDdPct.toFixed(2)),
      m48IntraDd: Number(c2k1.r48.maxIntraDdPct.toFixed(2)),
      regime48: computeRegimeMetrics(c2k1.r48, '2022-12-01', '2026-12-02'),
      regime0: computeRegimeMetrics(c2k1.r0, '2021-01-01', '2022-12-01'),
      ks48: c2k1.r48.killSwitchTriggered,
      ks0: c2k1.r0.killSwitchTriggered,
      gapMatch48Pct: gapPct(c2k1.r48),
      gapMatch0Pct: gapPct(c2k1.r0),
      skipCf48: evalSkippedCounterfactual(c2k1.r48.skippedS4b, baseS4bMap48),
      skipCf0: evalSkippedCounterfactual(c2k1.r0.skippedS4b, baseS4bMap0),
    },
    coupled_2k_c2: {
      era0: c2k2.era0, era1: c2k2.era1, era2: c2k2.era2, m48: c2k2.m48,
      era0IntraDd: Number(c2k2.r0.maxIntraDdPct.toFixed(2)),
      m48IntraDd: Number(c2k2.r48.maxIntraDdPct.toFixed(2)),
      ks48: c2k2.r48.killSwitchTriggered,
      ks0: c2k2.r0.killSwitchTriggered,
    },
    coupled_700_c1: {
      era0: c7001.era0, era1: c7001.era1, era2: c7001.era2, m48: c7001.m48,
      era0IntraDd: Number(c7001.r0.maxIntraDdPct.toFixed(2)),
      m48IntraDd: Number(c7001.r48.maxIntraDdPct.toFixed(2)),
      ks48: c7001.r48.killSwitchTriggered,
      ks0: c7001.r0.killSwitchTriggered,
    },
    coupled_700_c2: {
      era0: c7002.era0, era1: c7002.era1, era2: c7002.era2, m48: c7002.m48,
      era0IntraDd: Number(c7002.r0.maxIntraDdPct.toFixed(2)),
      m48IntraDd: Number(c7002.r48.maxIntraDdPct.toFixed(2)),
      ks48: c7002.r48.killSwitchTriggered,
      ks0: c7002.r0.killSwitchTriggered,
    },
    standalone_2k_c1: {
      era0: s2k1.era0, era1: s2k1.era1, era2: s2k1.era2, m48: s2k1.m48,
      era0IntraDd: Number(s2k1.r0.maxIntraDdPct.toFixed(2)),
      m48IntraDd: Number(s2k1.r48.maxIntraDdPct.toFixed(2)),
      regime48: computeRegimeMetrics(s2k1.r48, '2022-12-01', '2026-12-02'),
      regime0: computeRegimeMetrics(s2k1.r0, '2021-01-01', '2022-12-01'),
      gapMatch48Pct: gapPct(s2k1.r48),
      gapMatch0Pct: gapPct(s2k1.r0),
      skipCf48: evalSkippedCounterfactual(s2k1.r48.skippedS4b, baseS4bMap48),
      skipCf0: evalSkippedCounterfactual(s2k1.r0.skippedS4b, baseS4bMap0),
    },
    standalone_2k_c2: {
      era0: s2k2.era0, era1: s2k2.era1, era2: s2k2.era2, m48: s2k2.m48,
      era0IntraDd: Number(s2k2.r0.maxIntraDdPct.toFixed(2)),
      m48IntraDd: Number(s2k2.r48.maxIntraDdPct.toFixed(2)),
    },
    standalone_700_c1: {
      era0: s7001.era0, era1: s7001.era1, era2: s7001.era2, m48: s7001.m48,
      era0IntraDd: Number(s7001.r0.maxIntraDdPct.toFixed(2)),
      m48IntraDd: Number(s7001.r48.maxIntraDdPct.toFixed(2)),
    },
    standalone_700_c2: {
      era0: s7002.era0, era1: s7002.era1, era2: s7002.era2, m48: s7002.m48,
      era0IntraDd: Number(s7002.r0.maxIntraDdPct.toFixed(2)),
      m48IntraDd: Number(s7002.r48.maxIntraDdPct.toFixed(2)),
    },
  };
}

function evaluateGoNoGoGate(v: VariantCellBundle, base: VariantCellBundle): Record<string, unknown> {
  // Criterion (a): Coupled v8.0-LEAN improves on 48M C1 & C2 ($2k): dSR > 0, MaxDD <= base, G5 <= base
  const dSrC1 = Number((v.coupled_2k_c1.m48.sharpeAnn - base.coupled_2k_c1.m48.sharpeAnn).toFixed(3));
  const dSrC2 = Number((v.coupled_2k_c2.m48.sharpeAnn - base.coupled_2k_c2.m48.sharpeAnn).toFixed(3));
  const ddOkC1 = v.coupled_2k_c1.m48.closeMaxDdPct <= base.coupled_2k_c1.m48.closeMaxDdPct + 1e-9 && v.coupled_2k_c1.m48IntraDd <= base.coupled_2k_c1.m48IntraDd + 1e-9;
  const ddOkC2 = v.coupled_2k_c2.m48.closeMaxDdPct <= base.coupled_2k_c2.m48.closeMaxDdPct + 1e-9 && v.coupled_2k_c2.m48IntraDd <= base.coupled_2k_c2.m48IntraDd + 1e-9;
  const g5OkC1 = v.coupled_2k_c1.m48.g5ProbDd25Pct <= base.coupled_2k_c1.m48.g5ProbDd25Pct + 1e-9;
  const g5OkC2 = v.coupled_2k_c2.m48.g5ProbDd25Pct <= base.coupled_2k_c2.m48.g5ProbDd25Pct + 1e-9;
  const critA = dSrC1 > 0 && dSrC2 > 0 && ddOkC1 && ddOkC2 && g5OkC1 && g5OkC2;

  // Criterion (b): Better SR on >= 2 of 3 eras (C1 coupled) and NO era notably damaged (dSR >= -0.05)
  const dSrE0 = Number((v.coupled_2k_c1.era0.sharpeAnn - base.coupled_2k_c1.era0.sharpeAnn).toFixed(3));
  const dSrE1 = Number((v.coupled_2k_c1.era1.sharpeAnn - base.coupled_2k_c1.era1.sharpeAnn).toFixed(3));
  const dSrE2 = Number((v.coupled_2k_c1.era2.sharpeAnn - base.coupled_2k_c1.era2.sharpeAnn).toFixed(3));
  const erasWon = [dSrE0 > 0, dSrE1 > 0, dSrE2 > 0].filter(Boolean).length;
  const noEraDamaged = dSrE0 >= -0.05 && dSrE1 >= -0.05 && dSrE2 >= -0.05;
  const critB = erasWon >= 2 && noEraDamaged;

  // Also check $700 C1 & C2 parity
  const dSr700C1 = Number((v.coupled_700_c1.m48.sharpeAnn - base.coupled_700_c1.m48.sharpeAnn).toFixed(3));
  const dSr700C2 = Number((v.coupled_700_c2.m48.sharpeAnn - base.coupled_700_c2.m48.sharpeAnn).toFixed(3));

  return {
    dSrC1_2k: dSrC1,
    dSrC2_2k: dSrC2,
    dSrC1_700: dSr700C1,
    dSrC2_700: dSr700C2,
    ddOkC1,
    ddOkC2,
    g5OkC1,
    g5OkC2,
    critA_48mBothCosts: critA,
    dSrE0,
    dSrE1,
    dSrE2,
    erasWon,
    noEraDamaged,
    critB_leaveOneEraOut: critB,
    passesAB: critA && critB,
    status: v.variant.id === 'BASE' ? 'BASELINE' : critA && critB ? 'GO_CANDIDATE_NEEDS_PLATEAU' : 'NO_GO',
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string', default: 'full' },
      'db-48m': { type: 'string', default: 'data/research_pit_48m.sqlite' },
      'db-era0': { type: 'string', default: 'data/research_era0_binance_2021.sqlite' },
      'ref-48m-csv': { type: 'string', default: '' },
      'out-dir': { type: 'string', default: 'scratch_s4b_stop' },
      'boot-iters': { type: 'string', default: '10000' },
    },
  });

  const runMode = values.mode ?? 'full';
  const outDir = values['out-dir'] ?? 'scratch_s4b_stop';
  const bootIters = Number(values['boot-iters'] ?? '10000');
  fs.mkdirSync(outDir, { recursive: true });

  const tLoad = Date.now();
  console.log(`[LOAD] Loading 48M PIT DB (${values['db-48m']})...`);
  const d48 = loadPitDatasetForResearch({
    tag: '48M',
    dbPath: values['db-48m']!,
    startMs: parseDateMs('2022-12-01'),
    endMs: parseDateMs('2026-12-01'),
    minMaturityDays: 180,
    medianTurnoverDays: 180,
  });
  console.log(`[PRECOMPUTE] Precomputing 48M causal signals (${d48.symbols.length} symbols)...`);
  const b48 = precomputeCausalSignals(d48);
  console.log(`[PRECOMPUTE] 48M done in ${((Date.now() - tLoad) / 1000).toFixed(1)}s | breadthHours=${b48.breadthByHour.size} e1Hours=${b48.e1SignalsByHour.size} s4bDays=${b48.s4bSignalsByHour.size}`);

  const baseSpec: S4bStopVariantSpec = {
    id: 'BASE',
    family: 'BASE',
    label: 'BASE (ATR-SL, 1.6R)',
    chandelier: { kind: 'MULT_R', trailR: 1.6 },
    guard2MaxSlPct: 4.5,
  };

  // Baseline parity check
  const tP = Date.now();
  const base48_2k_c1 = runFastV80Replay({ bundle: b48, variant: baseSpec, presetId: 'C1_VIP0_BASE', initialEquityUsd: 2000, mode: 'COUPLED' });
  const base48_2k_c2 = runFastV80Replay({ bundle: b48, variant: baseSpec, presetId: 'C2_POST_CASCADE', initialEquityUsd: 2000, mode: 'COUPLED' });
  const base48_700_c1 = runFastV80Replay({ bundle: b48, variant: baseSpec, presetId: 'C1_VIP0_BASE', initialEquityUsd: 700, mode: 'COUPLED' });
  const base48_700_c2 = runFastV80Replay({ bundle: b48, variant: baseSpec, presetId: 'C2_POST_CASCADE', initialEquityUsd: 700, mode: 'COUPLED' });
  const pElapsed = ((Date.now() - tP) / 1000).toFixed(2);
  console.log(`[PARITY 48M] 4 replays in ${pElapsed}s`);

  const sum48C1 = summarizeWindow(base48_2k_c1, '2022-12-01', '2026-12-02', parseDateMs('2022-12-01'), parseDateMs('2026-12-02'), bootIters);
  const sum48C2 = summarizeWindow(base48_2k_c2, '2022-12-01', '2026-12-02', parseDateMs('2022-12-01'), parseDateMs('2026-12-02'), bootIters);
  const sum48_700_C1 = summarizeWindow(base48_700_c1, '2022-12-01', '2026-12-02', parseDateMs('2022-12-01'), parseDateMs('2026-12-02'), bootIters);
  const sum48_700_C2 = summarizeWindow(base48_700_c2, '2022-12-01', '2026-12-02', parseDateMs('2022-12-01'), parseDateMs('2026-12-02'), bootIters);
  console.log(`[BASE 48M 2k C1] eq=$${base48_2k_c1.finalEquityUsd.toFixed(2)} N=${sum48C1.nTrades} (E1=${sum48C1.nE1}:${sum48C1.e1NetR}R / S4B=${sum48C1.nS4b}:${sum48C1.s4bNetR}R) totR=${sum48C1.totalNetR}R portR=${sum48C1.totalPortR}R SR=${sum48C1.sharpeAnn} cDD=${sum48C1.closeMaxDdPct}% iDD=${base48_2k_c1.maxIntraDdPct.toFixed(2)}% UW=${sum48C1.maxUwDays}d G5=${sum48C1.g5ProbDd25Pct}%`);
  console.log(`[BASE 48M 2k C2] eq=$${base48_2k_c2.finalEquityUsd.toFixed(2)} N=${sum48C2.nTrades} totR=${sum48C2.totalNetR}R SR=${sum48C2.sharpeAnn} cDD=${sum48C2.closeMaxDdPct}% iDD=${base48_2k_c2.maxIntraDdPct.toFixed(2)}% G5=${sum48C2.g5ProbDd25Pct}%`);
  console.log(`[BASE 48M 700 C1] eq=$${base48_700_c1.finalEquityUsd.toFixed(2)} N=${sum48_700_C1.nTrades} totR=${sum48_700_C1.totalNetR}R SR=${sum48_700_C1.sharpeAnn}`);
  console.log(`[BASE 48M 700 C2] eq=$${base48_700_c2.finalEquityUsd.toFixed(2)} N=${sum48_700_C2.nTrades} totR=${sum48_700_C2.totalNetR}R SR=${sum48_700_C2.sharpeAnn}`);

  const refDiff48 = values['ref-48m-csv'] ? compareAgainstRefCsv(base48_2k_c1.trades, values['ref-48m-csv']) : null;
  if (refDiff48) {
    console.log(`[REF DIFF 48M] ${JSON.stringify(refDiff48)}`);
  }

  const t0Load = Date.now();
  console.log(`[LOAD] Loading Era 0 med180 DB (${values['db-era0']})...`);
  const d0 = loadPitDatasetForResearch({
    tag: 'ERA0',
    dbPath: values['db-era0']!,
    startMs: parseDateMs('2021-01-01'),
    endMs: parseDateMs('2022-11-30T23:00:00Z'),
    minMaturityDays: 90,
    medianTurnoverDays: 180,
  });
  const b0 = precomputeCausalSignals(d0);
  console.log(`[PRECOMPUTE] Era 0 med180 done in ${((Date.now() - t0Load) / 1000).toFixed(1)}s | symbols=${d0.symbols.length} e1Hours=${b0.e1SignalsByHour.size} s4bDays=${b0.s4bSignalsByHour.size}`);

  const base0_2k_c1 = runFastV80Replay({ bundle: b0, variant: baseSpec, presetId: 'C1_VIP0_BASE', initialEquityUsd: 2000, mode: 'COUPLED' });
  const base0_2k_c2 = runFastV80Replay({ bundle: b0, variant: baseSpec, presetId: 'C2_POST_CASCADE', initialEquityUsd: 2000, mode: 'COUPLED' });
  const base0_700_c1 = runFastV80Replay({ bundle: b0, variant: baseSpec, presetId: 'C1_VIP0_BASE', initialEquityUsd: 700, mode: 'COUPLED' });
  const base0_700_c2 = runFastV80Replay({ bundle: b0, variant: baseSpec, presetId: 'C2_POST_CASCADE', initialEquityUsd: 700, mode: 'COUPLED' });
  const sum0C1 = summarizeWindow(base0_2k_c1, '2021-01-01', '2022-12-01', parseDateMs('2021-01-01'), parseDateMs('2022-12-01'), bootIters);
  const sum0C2 = summarizeWindow(base0_2k_c2, '2021-01-01', '2022-12-01', parseDateMs('2021-01-01'), parseDateMs('2022-12-01'), bootIters);
  const sum0_700_C1 = summarizeWindow(base0_700_c1, '2021-01-01', '2022-12-01', parseDateMs('2021-01-01'), parseDateMs('2022-12-01'), bootIters);
  const sum0_700_C2 = summarizeWindow(base0_700_c2, '2021-01-01', '2022-12-01', parseDateMs('2021-01-01'), parseDateMs('2022-12-01'), bootIters);
  console.log(`[BASE ERA0 2k C1] eq=$${base0_2k_c1.finalEquityUsd.toFixed(2)} N=${sum0C1.nTrades} (E1=${sum0C1.nE1}:${sum0C1.e1NetR}R / S4B=${sum0C1.nS4b}:${sum0C1.s4bNetR}R) totR=${sum0C1.totalNetR}R portR=${sum0C1.totalPortR}R SR=${sum0C1.sharpeAnn} cDD=${sum0C1.closeMaxDdPct}% iDD=${base0_2k_c1.maxIntraDdPct.toFixed(2)}% G5=${sum0C1.g5ProbDd25Pct}%`);
  console.log(`[BASE ERA0 2k C2] eq=$${base0_2k_c2.finalEquityUsd.toFixed(2)} N=${sum0C2.nTrades} totR=${sum0C2.totalNetR}R portR=${sum0C2.totalPortR}R SR=${sum0C2.sharpeAnn}`);
  console.log(`[BASE ERA0 700 C1] eq=$${base0_700_c1.finalEquityUsd.toFixed(2)} N=${sum0_700_C1.nTrades} totR=${sum0_700_C1.totalNetR}R portR=${sum0_700_C1.totalPortR}R SR=${sum0_700_C1.sharpeAnn}`);
  console.log(`[BASE ERA0 700 C2] eq=$${base0_700_c2.finalEquityUsd.toFixed(2)} N=${sum0_700_C2.nTrades} totR=${sum0_700_C2.totalNetR}R portR=${sum0_700_C2.totalPortR}R SR=${sum0_700_C2.sharpeAnn}`);

  if (runMode === 'parity-only') {
    fs.writeFileSync(
      path.join(outDir, 'parity_check.json'),
      JSON.stringify({ refDiff48, sum48C1, sum48C2, sum48_700_C1, sum48_700_C2, sum0C1, sum0C2, sum0_700_C1, sum0_700_C2 }, null, 2)
    );
    return;
  }

  // Step 1: 0-Parameter Baseline Forensics (S4B_XSEC from COUPLED & STANDALONE, C1 & C2)
  const baseS4b_48_c1 = base48_2k_c1.trades.filter((t) => t.sleeve === 'S4B_XSEC');
  const baseS4b_48_c2 = base48_2k_c2.trades.filter((t) => t.sleeve === 'S4B_XSEC');
  const baseS4b_0_c1 = base0_2k_c1.trades.filter((t) => t.sleeve === 'S4B_XSEC');
  const baseS4b_0_c2 = base0_2k_c2.trades.filter((t) => t.sleeve === 'S4B_XSEC');
  const split48Ms = parseDateMs('2024-12-01');
  const baseS4b_e1_c1 = baseS4b_48_c1.filter((t) => t.closedAtMs < split48Ms);
  const baseS4b_e2_c1 = baseS4b_48_c1.filter((t) => t.closedAtMs >= split48Ms);

  const forensics = {
    c1_48m: computeS4bForensics(baseS4b_48_c1),
    c2_48m: computeS4bForensics(baseS4b_48_c2),
    c1_era0: computeS4bForensics(baseS4b_0_c1),
    c2_era0: computeS4bForensics(baseS4b_0_c2),
    c1_era1: computeS4bForensics(baseS4b_e1_c1),
    c1_era2: computeS4bForensics(baseS4b_e2_c1),
    c1_6y: computeS4bForensics([...baseS4b_0_c1, ...baseS4b_48_c1]),
    c2_6y: computeS4bForensics([...baseS4b_0_c2, ...baseS4b_48_c2]),
  };

  // Build baseline standalone S4B lookup maps for counterfactual evaluation of skipped trades
  const baseSo48 = runFastV80Replay({ bundle: b48, variant: baseSpec, presetId: 'C1_VIP0_BASE', initialEquityUsd: 2000, mode: 'S4B_STANDALONE' });
  const baseSo0 = runFastV80Replay({ bundle: b0, variant: baseSpec, presetId: 'C1_VIP0_BASE', initialEquityUsd: 2000, mode: 'S4B_STANDALONE' });
  const baseS4bMap48 = new Map<string, SimTradeRecord>();
  for (const t of baseSo48.trades) baseS4bMap48.set(`${t.symbol}_${t.signalEntryTsMs}`, t);
  const baseS4bMap0 = new Map<string, SimTradeRecord>();
  for (const t of baseSo0.trades) baseS4bMap0.set(`${t.symbol}_${t.signalEntryTsMs}`, t);

  // Step 2a: Run BASE + full V1 grid
  const v1Specs = buildV1Variants();
  const resultsById = new Map<string, VariantCellBundle>();
  const orderedResults: VariantCellBundle[] = [];

  console.log(`[RUN] Evaluating ${v1Specs.length} BASE/V1 variants (each = 16 full replays)...`);
  const tRun = Date.now();
  for (const sp of v1Specs) {
    const r = evalVariant(sp, b48, b0, baseS4bMap48, baseS4bMap0, bootIters);
    resultsById.set(sp.id, r);
    orderedResults.push(r);
  }
  const baseBundle = resultsById.get('BASE')!;

  // Select best pure Chandelier buffer from V1 (floor = undefined) by mean(dSR_48M_C1 + dSR_48M_C2) coupled $2k
  const pureChCands = orderedResults.filter(
    (r) => r.variant.family === 'V1' && r.variant.floorPct === undefined
  );
  pureChCands.sort((a, b) => {
    const scoreA = (a.coupled_2k_c1.m48.sharpeAnn + a.coupled_2k_c2.m48.sharpeAnn) / 2;
    const scoreB = (b.coupled_2k_c1.m48.sharpeAnn + b.coupled_2k_c2.m48.sharpeAnn) / 2;
    return scoreB - scoreA;
  });
  const bestChWinner = pureChCands[0]?.variant ?? baseSpec;
  const bestChSpec: S4bChandelierSpec = bestChWinner.chandelier;
  console.log(`[V1 BEST CHANDELIER] Selected ${bestChWinner.id} (${formatChandelierLabel(bestChSpec)}) -> 48M C1 SR=${pureChCands[0]?.coupled_2k_c1.m48.sharpeAnn} / C2 SR=${pureChCands[0]?.coupled_2k_c2.m48.sharpeAnn}`);

  // Step 2b: Run V2 & V3 with 1.6R (Base) AND best V1 Chandelier buffer
  const v2Specs = buildV2Variants(bestChSpec);
  const v3Specs = buildV3Variants(bestChSpec);
  console.log(`[RUN] Evaluating ${v2Specs.length} V2 variants + ${v3Specs.length} V3 variants...`);
  for (const sp of [...v2Specs, ...v3Specs]) {
    const r = evalVariant(sp, b48, b0, baseS4bMap48, baseS4bMap0, bootIters);
    resultsById.set(sp.id, r);
    orderedResults.push(r);
  }
  console.log(`[RUN] All ${orderedResults.length} variants (${orderedResults.length * 16} replays) finished in ${((Date.now() - tRun) / 1000).toFixed(1)}s`);

  const verdicts: Record<string, Record<string, unknown>> = {};
  for (const r of orderedResults) {
    verdicts[r.variant.id] = evaluateGoNoGoGate(r, baseBundle);
  }

  // Check Era-0/1/2 V2/V3 SL distribution diagnostic (how often did structure widen the stop?)
  const widenDiag: Record<string, unknown> = {};
  for (const sp of [...v1Specs, ...v2Specs, ...v3Specs]) {
    if (sp.id === 'BASE') continue;
    const tr48 = runFastV80Replay({ bundle: b48, variant: sp, presetId: 'C1_VIP0_BASE', initialEquityUsd: 2000, mode: 'S4B_STANDALONE' });
    const widened = tr48.trades.filter((t) => t.widenedByVariant);
    widenDiag[sp.id] = {
      nFilled: tr48.trades.length,
      nWidened: widened.length,
      widenedSharePct: tr48.trades.length > 0 ? Number(((widened.length / tr48.trades.length) * 100).toFixed(1)) : 0,
      avgBaseSlPct: tr48.trades.length > 0 ? Number(mean(tr48.trades.map((t) => t.baseSlDistPct)).toFixed(3)) : 0,
      avgFinalSlPct: tr48.trades.length > 0 ? Number(mean(tr48.trades.map((t) => t.slDistPct)).toFixed(3)) : 0,
      skippedGuard2_48m: tr48.skippedS4b.length,
    };
  }

  // Print compact console summary
  console.log('\n=== SUMMARY (COUPLED $2,000 C1 / C2 — 48M & 3 ERAS) ===');
  for (const r of orderedResults) {
    const vd = verdicts[r.variant.id] as { dSrC1_2k: number; dSrC2_2k: number; dSrE0: number; dSrE1: number; dSrE2: number; status: string };
    const c1 = r.coupled_2k_c1;
    const c2 = r.coupled_2k_c2;
    console.log(
      `${r.variant.id.padEnd(22)} | C1 48M SR=${c1.m48.sharpeAnn.toFixed(3)} (${vd.dSrC1_2k >= 0 ? '+' : ''}${vd.dSrC1_2k.toFixed(3)}) cDD=${c1.m48.closeMaxDdPct}% G5=${c1.m48.g5ProbDd25Pct}% R=${c1.m48.totalNetR} skip=${c1.m48.skippedGuard2} | C2 SR=${c2.m48.sharpeAnn.toFixed(3)} (${vd.dSrC2_2k >= 0 ? '+' : ''}${vd.dSrC2_2k.toFixed(3)}) cDD=${c2.m48.closeMaxDdPct}% G5=${c2.m48.g5ProbDd25Pct}% | E0=${c1.era0.sharpeAnn.toFixed(3)} E1=${c1.era1.sharpeAnn.toFixed(3)} E2=${c1.era2.sharpeAnn.toFixed(3)} | ${vd.status}`
    );
  }

  const payload = {
    generatedAtUtc: new Date().toISOString(),
    governance: 'POST_UNSEAL_DIAGNOSIS_AND_LOEO_NO_FRESH_OOS',
    bootIters,
    bestV1ChandelierId: bestChWinner.id,
    bestV1ChandelierSpec: bestChSpec,
    refDiff48,
    baselineSummary: {
      c48_2k_c1: sum48C1,
      c48_2k_c2: sum48C2,
      c48_700_c1: sum48_700_C1,
      c48_700_c2: sum48_700_C2,
      c0_2k_c1: sum0C1,
      c0_2k_c2: sum0C2,
      c0_700_c1: sum0_700_C1,
      c0_700_c2: sum0_700_C2,
    },
    forensics,
    widenDiag,
    verdicts,
    variants: orderedResults,
  };

  const outPath = path.join(outDir, 's4b_stop_structure_results.json');
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');
  console.log(`\n[SAVED] ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
