import type {
  OhlcvBar,
  RadarCandleLite,
  RadarGrade,
  RadarGradingFactors,
  RadarJournalBucketStats,
  RadarJournalStats,
  RadarSetupRecord,
  RadarSetupStatus,
  RuntimeConfig,
} from '../../shared/types.ts';
import { APEX_V7_UNIVERSE, BYBIT_BTC_ANCHOR_SYMBOL, normalizeBybitSymbol } from '../../shared/universe.ts';
import type { SqliteStoreV7 } from '../db/sqliteStoreV7.ts';
import type { BybitV5Client } from '../execution/bybitV5Client.ts';
import { sendNtfyNotification } from '../execution/reconcilerWatchdog.ts';
import {
  analyzeSetupWithGemini,
  getGeminiModelName,
  isGeminiConfigured,
} from './geminiDevilsAdvocate.ts';

const HOUR_MS = 3_600_000;
const FOUR_H_MS = 4 * HOUR_MS;
const HALF_H_MS = 1_800_000;
const DAY_MS = 24 * HOUR_MS;

export const RADAR_TTL_MS = 24 * HOUR_MS;
const MAX_HOLD_30M_BARS = 720; // 15 days

interface Pivot {
  idx: number;
  price: number;
  confirmIdx: number;
}

export function computeSmaSeries(vals: readonly number[], len: number): number[] {
  const out = new Array<number>(vals.length).fill(NaN);
  let sum = 0;
  let cnt = 0;
  for (let i = 0; i < vals.length; i++) {
    if (Number.isFinite(vals[i])) {
      sum += vals[i];
      cnt++;
    }
    if (i >= len && Number.isFinite(vals[i - len])) {
      sum -= vals[i - len];
      cnt--;
    }
    if (i >= len - 1 && cnt === len) {
      out[i] = sum / len;
    }
  }
  return out;
}

export function computeEmaSeries(vals: readonly number[], len: number): number[] {
  const out = new Array<number>(vals.length).fill(NaN);
  const alpha = 2 / (len + 1);
  let seeded = false;
  let prev = NaN;
  let sum = 0;
  let cnt = 0;
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    if (!Number.isFinite(v)) {
      if (seeded) out[i] = prev;
      else {
        sum = 0;
        cnt = 0;
      }
      continue;
    }
    if (!seeded) {
      sum += v;
      cnt++;
      if (cnt === len) {
        prev = sum / len;
        out[i] = prev;
        seeded = true;
      }
    } else {
      prev = alpha * v + (1 - alpha) * prev;
      out[i] = prev;
    }
  }
  return out;
}

export function computeAtrSeries(bars: readonly OhlcvBar[], len = 14): number[] {
  const tr = new Array<number>(bars.length).fill(NaN);
  for (let i = 0; i < bars.length; i++) {
    const h = bars[i].high;
    const l = bars[i].low;
    tr[i] =
      i === 0
        ? Math.max(0, h - l)
        : Math.max(h - l, Math.abs(h - bars[i - 1].close), Math.abs(l - bars[i - 1].close));
  }
  const out = new Array<number>(bars.length).fill(NaN);
  let sum = 0;
  let prev = NaN;
  for (let i = 0; i < tr.length; i++) {
    if (i < len) {
      sum += tr[i];
      if (i === len - 1) {
        prev = sum / len;
        out[i] = prev;
      }
    } else {
      prev = (prev * (len - 1) + tr[i]) / len;
      out[i] = prev;
    }
  }
  return out;
}

export function findCausalPivots(bars: readonly OhlcvBar[], k = 2): { highs: Pivot[]; lows: Pivot[] } {
  const highs: Pivot[] = [];
  const lows: Pivot[] = [];
  for (let i = k; i < bars.length - k; i++) {
    let isH = true;
    let isL = true;
    for (let d = 1; d <= k; d++) {
      if (bars[i].high <= bars[i - d].high || bars[i].high < bars[i + d].high) isH = false;
      if (bars[i].low >= bars[i - d].low || bars[i].low > bars[i + d].low) isL = false;
    }
    if (isH) highs.push({ idx: i, price: bars[i].high, confirmIdx: i + k });
    if (isL) lows.push({ idx: i, price: bars[i].low, confirmIdx: i + k });
  }
  return { highs, lows };
}

/**
 * Extracts causal 1D swing-low support levels over the last ~35 closed daily bars
 * before signalTsMs (strictly closed bars only).
 */
export function extractDailySwingLowSupports(
  dailyBars: readonly OhlcvBar[],
  signalTsMs: number,
  maxRefPrice: number
): number[] {
  const closed = dailyBars.filter((b) => b.open_time + DAY_MS <= signalTsMs).slice(-40);
  if (closed.length < 5) return [];
  const levels: number[] = [];
  for (let i = 1; i < closed.length - 1; i++) {
    if (closed[i].low <= closed[i - 1].low && closed[i].low <= closed[i + 1].low) {
      if (closed[i].low < maxRefPrice) {
        levels.push(closed[i].low);
      }
    }
  }
  // Also include absolute 30d closed low
  const recent30 = closed.slice(-30);
  const absLow = Math.min(...recent30.map((b) => b.low));
  if (Number.isFinite(absLow) && absLow < maxRefPrice) {
    levels.push(absLow);
  }
  // Deduplicate levels within 0.8% of each other, keep descending
  levels.sort((a, b) => b - a);
  const deduped: number[] = [];
  for (const lvl of levels) {
    if (deduped.every((existing) => Math.abs(existing - lvl) / Math.max(1e-9, existing) > 0.008)) {
      deduped.push(lvl);
    }
    if (deduped.length >= 6) break;
  }
  return deduped;
}

export function computeDailyVolatilityTierMap(
  dailyBySymbol: ReadonlyMap<string, readonly OhlcvBar[]>,
  nowMs: number
): Map<string, 1 | 2 | 3> {
  const vols: Array<[string, number]> = [];
  for (const [sym, bars] of dailyBySymbol.entries()) {
    const closed = bars.filter((b) => b.open_time + DAY_MS <= nowMs);
    if (closed.length < 16) {
      vols.push([sym, 5.0]);
      continue;
    }
    const atr = computeAtrSeries(closed, 14);
    const slice = closed.slice(-30);
    const startIdx = closed.length - slice.length;
    let sum = 0;
    let cnt = 0;
    for (let k = startIdx; k < closed.length; k++) {
      if (Number.isFinite(atr[k]) && closed[k].close > 0) {
        sum += (atr[k] / closed[k].close) * 100;
        cnt++;
      }
    }
    vols.push([sym, cnt > 0 ? sum / cnt : 5.0]);
  }
  vols.sort((a, b) => a[1] - b[1]);
  const tierMap = new Map<string, 1 | 2 | 3>();
  const n = vols.length;
  const cut1 = Math.max(1, Math.round(n / 3));
  const cut2 = Math.max(cut1 + 1, Math.round((n * 2) / 3));
  vols.forEach(([sym], idx) => {
    tierMap.set(sym, idx < cut1 ? 1 : idx < cut2 ? 2 : 3);
  });
  return tierMap;
}

export function isBtcDailyBearAt(btcDailyBars: readonly OhlcvBar[], tsMs: number): boolean {
  const closed = btcDailyBars.filter((b) => b.open_time + DAY_MS <= tsMs);
  if (closed.length < 50) return false;
  const ema50 = computeEmaSeries(
    closed.map((b) => b.close),
    50
  );
  const lastIdx = closed.length - 1;
  return Number.isFinite(ema50[lastIdx]) ? closed[lastIdx].close < ema50[lastIdx] : false;
}

export function isCoinBelowDailySma20At(dailyBars: readonly OhlcvBar[], tsMs: number): boolean {
  const closed = dailyBars.filter((b) => b.open_time + DAY_MS <= tsMs);
  if (closed.length < 20) return false;
  const sma20 = computeSmaSeries(
    closed.map((b) => b.close),
    20
  );
  const lastIdx = closed.length - 1;
  return Number.isFinite(sma20[lastIdx]) ? closed[lastIdx].close < sma20[lastIdx] : false;
}

export interface DetectBearPennantOptions {
  symbol: string;
  bars4h: readonly OhlcvBar[];
  dailyBars: readonly OhlcvBar[];
  btcDailyBars: readonly OhlcvBar[];
  tier: 1 | 2 | 3;
  fundingBp: number;
  apexOverlap: boolean;
  nowMs: number;
  /** Number of latest closed 4h bars to inspect (1 = live latest closed bar only, 84 = ~14 days lookback). */
  lookbackClosedBars?: number;
  /** Latest previously persisted signal timestamp for this symbol (enforces 64h cooldown across live scans). */
  lastKnownSignalTsMs?: number | null;
}

export const RADAR_COOLDOWN_BARS = 16;
export const RADAR_COOLDOWN_MS = RADAR_COOLDOWN_BARS * FOUR_H_MS;

/**
 * Strictly causal 4h Bear Pennant Detector (Verified Balanced Profile):
 * - k=2 causal pivots (confirmIdx = idx + 2)
 * - True Bear Pennant slopes ONLY: slopeH < 0 && slopeL > 0 (Rising Wedges rejected!)
 * - Pole >= 3.5 ATR(50), Convergence <= 0.65, Vol-Dry <= 0.85, RVOL >= 1.30, CLV <= 0.40
 * - Structure SL anchored to retestLimitPrice (min max(1.2%, 1.25*ATR14), max 12%)
 * - Deterministic 5-Point Structural Ampel Grade (A: 4-5/5, B: 3/5, C: 0-2/5)
 */
export function detectBearPennantSetupsOn4h(opts: DetectBearPennantOptions): RadarSetupRecord[] {
  const closed = opts.bars4h
    .filter((b) => b.open_time + FOUR_H_MS <= opts.nowMs)
    .sort((a, b) => a.open_time - b.open_time);

  if (closed.length < 70) return [];

  const vols = closed.map((b) => b.volume);
  const atr14 = computeAtrSeries(closed, 14);
  const atr50 = computeAtrSeries(closed, 50);
  const volSma20 = computeSmaSeries(vols, 20);
  const volSma5 = computeSmaSeries(vols, 5);
  const { highs: pivHighs, lows: pivLows } = findCausalPivots(closed, 2);

  const lookback = Math.max(1, opts.lookbackClosedBars ?? 1);
  const emitStartIdx = Math.max(65, closed.length - lookback);
  // [P2-LF-04] Start evaluating cooldowns 16 bars earlier so live scans (lookback=2) honor recent 64h fires!
  const evalStartIdx = Math.max(65, emitStartIdx - RADAR_COOLDOWN_BARS);

  let hPtr = 0;
  let lPtr = 0;
  const confirmedHighs: Pivot[] = [];
  const confirmedLows: Pivot[] = [];
  let lastFireIdx = -999;
  const cooldownBars = RADAR_COOLDOWN_BARS;

  const detected: RadarSetupRecord[] = [];

  for (let i = 0; i < closed.length; i++) {
    while (hPtr < pivHighs.length && pivHighs[hPtr].confirmIdx <= i) {
      confirmedHighs.push(pivHighs[hPtr++]);
    }
    while (lPtr < pivLows.length && pivLows[lPtr].confirmIdx <= i) {
      confirmedLows.push(pivLows[lPtr++]);
    }

    if (i < evalStartIdx) continue;
    if (lastFireIdx + cooldownBars > i) continue;
    const barSignalTsMs = closed[i].open_time + FOUR_H_MS;
    if (
      typeof opts.lastKnownSignalTsMs === 'number' &&
      Number.isFinite(opts.lastKnownSignalTsMs) &&
      barSignalTsMs > opts.lastKnownSignalTsMs &&
      barSignalTsMs - opts.lastKnownSignalTsMs < RADAR_COOLDOWN_MS
    ) {
      continue;
    }
    if (confirmedHighs.length < 2 || confirmedLows.length < 2) continue;

    const atr = atr14[i];
    const atrLong = atr50[i];
    const v20 = volSma20[i];
    if (
      !Number.isFinite(atr) ||
      atr <= 0 ||
      !Number.isFinite(atrLong) ||
      atrLong <= 0 ||
      !Number.isFinite(v20) ||
      v20 <= 0
    ) {
      continue;
    }

    const h2 = confirmedHighs[confirmedHighs.length - 1];
    const h1 = confirmedHighs[confirmedHighs.length - 2];
    const l2 = confirmedLows[confirmedLows.length - 1];
    const l1 = confirmedLows[confirmedLows.length - 2];

    const startStructure = Math.min(h1.idx, l1.idx);
    const span = i - startStructure;
    if (!(span >= 10 && span <= 60 && h2.idx > h1.idx + 3 && l2.idx > l1.idx + 3)) continue;

    const slopeH = (h2.price - h1.price) / (h2.idx - h1.idx);
    const slopeL = (l2.price - l1.price) / (l2.idx - l1.idx);
    // Strict Bear Pennant geometry: falling highs + rising lows
    if (!(slopeH < 0 && slopeL > 0)) continue;

    const projUpper = h2.price + slopeH * (i - h2.idx);
    const projLower = l2.price + slopeL * (i - l2.idx);
    const prevProjLower = l2.price + slopeL * (i - 1 - l2.idx);

    const widthStart = h1.price - l1.price;
    const widthNow = projUpper - projLower;
    if (!(widthStart > 0 && widthNow > 0)) continue;
    const convergeRatio = widthNow / widthStart;
    if (convergeRatio > 0.65) continue;

    const bar = closed[i];
    const prevVolDry =
      i > 0 && Number.isFinite(volSma5[i - 1]) && volSma20[i - 1] > 0
        ? volSma5[i - 1] / volSma20[i - 1]
        : 1.0;
    if (prevVolDry > 0.85) continue;

    const rvol = bar.volume / v20;
    const rng = bar.high - bar.low;
    const clv = rng > 0 ? (bar.close - bar.low) / rng : 0.5;
    if (!(closed[i - 1].close >= prevProjLower && bar.close < projLower && rvol >= 1.3 && clv <= 0.4)) {
      continue;
    }

    // Prior downward pole before pennant start
    const poleStart = Math.max(0, startStructure - 25);
    let poleHighPrice = -Infinity;
    let poleHighIdx = poleStart;
    for (let k = poleStart; k <= Math.max(h1.idx, l1.idx); k++) {
      if (closed[k].high > poleHighPrice) {
        poleHighPrice = closed[k].high;
        poleHighIdx = k;
      }
    }
    const poleAtr = (poleHighPrice - l1.price) / atrLong;
    if (poleAtr < 3.5) continue;

    // Anchor SL strictly relative to retestLimitPrice (= projLower)
    const retestLimitPrice = projLower;
    const rawSl = Math.max(h2.price, bar.high) + 0.3 * atr;
    const structDist = rawSl - retestLimitPrice;
    const minDist = Math.max(retestLimitPrice * 0.012, 1.25 * atr);
    const slDist = Math.max(minDist, structDist);
    // Enforce 12% Max-SL cap AFTER ATR floor so high-volatility ATR floors cannot bypass the cap
    if (slDist > retestLimitPrice * 0.12) continue;
    const slPrice = retestLimitPrice + slDist;
    const slDistPct = (slDist / retestLimitPrice) * 100;
    const frontRunLimitPrice = Math.max(bar.close, retestLimitPrice - 0.15 * atr);
    const tp1Price = Math.max(1e-9, retestLimitPrice - 2.0 * slDist);
    const tp2RefPrice = Math.max(1e-9, retestLimitPrice - 3.0 * slDist);
    const runawayPrice = Math.max(1e-9, retestLimitPrice - 2.0 * slDist);
    const upperInvalidatePrice = projUpper;

    // Containment diagnostic (informational, not a hard reject)
    let violations = 0;
    let checkedBars = 0;
    let brokeAfterSecondPivot = false;
    const afterBoth = Math.max(h2.idx, l2.idx) + 1;
    for (let k = Math.max(h1.idx, l1.idx); k < i; k++) {
      const uK = h2.price + slopeH * (k - h2.idx);
      const lK = l2.price + slopeL * (k - l2.idx);
      checkedBars++;
      if (closed[k].close > uK + 0.15 * atrLong || closed[k].close < lK - 0.15 * atrLong) {
        violations++;
        if (k >= afterBoth) brokeAfterSecondPivot = true;
      }
    }
    const strictContained = !brokeAfterSecondPivot && (checkedBars === 0 || violations / checkedBars <= 0.1);

    const signalTsMs = bar.open_time + FOUR_H_MS;
    const btcBear = isBtcDailyBearAt(opts.btcDailyBars, signalTsMs);
    const coinBelowDailySma20 = isCoinBelowDailySma20At(opts.dailyBars, signalTsMs);
    const tier12 = opts.tier <= 2;
    const strongPole = poleAtr >= 4.5;
    const tightSl = slDistPct <= 6.0;

    const score =
      (btcBear ? 1 : 0) +
      (coinBelowDailySma20 ? 1 : 0) +
      (tier12 ? 1 : 0) +
      (strongPole ? 1 : 0) +
      (tightSl ? 1 : 0);
    const grade: RadarGrade = score >= 4 ? 'A' : score === 3 ? 'B' : 'C';

    const factors: RadarGradingFactors = {
      btcBear,
      coinBelowDailySma20,
      tier12,
      strongPole,
      tightSl,
      tier: opts.tier,
      poleAtr: Number(poleAtr.toFixed(2)),
      convergeRatio: Number(convergeRatio.toFixed(3)),
      rvol: Number(rvol.toFixed(2)),
      clv: Number(clv.toFixed(2)),
      volDry: Number(prevVolDry.toFixed(2)),
      fundingBp: Number(opts.fundingBp.toFixed(2)),
      crowdedFundingWarn: opts.fundingBp <= -2.0,
      apexOverlap: opts.apexOverlap,
      strictContained,
    };

    const chartStartIdx = Math.max(0, Math.min(poleHighIdx - 5, i - 54));
    const candles4h: RadarCandleLite[] = closed.slice(chartStartIdx, i + 1).map((c) => ({
      openTime: c.open_time,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
    }));

    const dailySupportLevels = extractDailySwingLowSupports(
      opts.dailyBars,
      signalTsMs,
      retestLimitPrice * 1.02
    );

    const id = `BP4H_${opts.symbol}_${signalTsMs}`;
    lastFireIdx = i;
    if (i < emitStartIdx) continue;
    detected.push({
      id,
      symbol: opts.symbol,
      timeframe: '4h',
      side: 'SHORT',
      signalTsMs,
      createdAtMs: opts.nowMs,
      updatedAtMs: opts.nowMs,
      grade,
      score,
      retestLimitPrice,
      frontRunLimitPrice,
      slPrice,
      slDistPct: Number(slDistPct.toFixed(2)),
      tp1Price,
      tp2RefPrice,
      runawayPrice,
      upperInvalidatePrice,
      expiryTsMs: signalTsMs + RADAR_TTL_MS,
      atr14: atr,
      status: 'ACTIVE',
      statusReason: null,
      shadowEntryPrice: null,
      shadowEntryTsMs: null,
      shadowTp1Hit: false,
      shadowStopPrice: slPrice,
      shadowExitPrice: null,
      shadowExitTsMs: null,
      shadowNetR: null,
      userDecision: 'UNDECIDED',
      userNote: null,
      userDecidedAtMs: null,
      factors,
      geometry: {
        poleHighPrice,
        poleHighTime: closed[poleHighIdx].open_time,
        h1: { openTime: closed[h1.idx].open_time, price: h1.price },
        h2: { openTime: closed[h2.idx].open_time, price: h2.price },
        l1: { openTime: closed[l1.idx].open_time, price: l1.price },
        l2: { openTime: closed[l2.idx].open_time, price: l2.price },
        breakdownTime: bar.open_time,
        breakdownClose: bar.close,
        upperLineAtBrk: projUpper,
        lowerLineAtBrk: projLower,
        dailySupportLevels,
        candles4h,
      },
      aiReview: null,
    });
  }

  return detected;
}

export interface RadarLifecycleUpdate {
  status: RadarSetupStatus;
  statusReason: string | null;
  shadowEntryPrice: number | null;
  shadowEntryTsMs: number | null;
  shadowTp1Hit: boolean;
  shadowStopPrice: number | null;
  shadowExitPrice: number | null;
  shadowExitTsMs: number | null;
  shadowNetR: number | null;
}

/**
 * Idempotently evaluates a Bear Pennant setup's lifecycle on closed 30m bars:
 * - Pre-Entry Kill-Switches: > 24h TTL, 30m Close > Upper Line, Runaway <= 2.0R
 * - Realistic Maker Fill: requires 10 bps penetration above retestLimitPrice
 * - Honest Worst-Case Intrabar: Same-bar fill+SL = immediate -1.0R loss
 * - Exit Standard: 50% TP @ 2.0R -> move Stop to Breakeven + 50% 1.5R Trail
 */
export function evaluateRadarSetupLifecycle30m(
  setup: RadarSetupRecord,
  bars30m: readonly OhlcvBar[],
  nowMs: number
): RadarLifecycleUpdate {
  const preserveCurrent = (): RadarLifecycleUpdate => ({
    status: setup.status,
    statusReason: setup.statusReason,
    shadowEntryPrice: setup.shadowEntryPrice,
    shadowEntryTsMs: setup.shadowEntryTsMs,
    shadowTp1Hit: setup.shadowTp1Hit,
    shadowStopPrice: setup.shadowStopPrice,
    shadowExitPrice: setup.shadowExitPrice,
    shadowExitTsMs: setup.shadowExitTsMs,
    shadowNetR: setup.shadowNetR,
  });

  const closed30m = bars30m
    .filter((b) => b.open_time >= setup.signalTsMs && b.open_time + HALF_H_MS <= nowMs)
    .sort((a, b) => a.open_time - b.open_time);

  // [P1-LF-07] Never mutate or expire an ACTIVE/FILLED_SHADOW setup when no closed 30m bars were fetched!
  if (closed30m.length === 0) {
    return preserveCurrent();
  }

  const reqFillPrice = setup.retestLimitPrice * 1.001; // 10 bps realistic queue fill
  let fillIdx = -1;
  let immediateStop = false;

  for (let i = 0; i < closed30m.length; i++) {
    const b = closed30m[i];
    if (b.open_time >= setup.expiryTsMs) {
      if (setup.status === 'FILLED_SHADOW') {
        return preserveCurrent();
      }
      return {
        status: 'EXPIRED_24H',
        statusReason: 'Kein Retest innerhalb von 24h (Setup abgelaufen)',
        shadowEntryPrice: null,
        shadowEntryTsMs: null,
        shadowTp1Hit: false,
        shadowStopPrice: setup.slPrice,
        shadowExitPrice: null,
        shadowExitTsMs: null,
        shadowNetR: null,
      };
    }
    if (b.high >= reqFillPrice) {
      fillIdx = i;
      if (b.high >= setup.slPrice) {
        immediateStop = true;
      }
      break;
    }
    if (b.close > setup.upperInvalidatePrice) {
      if (setup.status === 'FILLED_SHADOW') {
        return preserveCurrent();
      }
      return {
        status: 'INVALIDATED_UPPER',
        statusReason: '30m-Close über oberer Wimpel-Linie (Bear Trap / Fakeout)',
        shadowEntryPrice: null,
        shadowEntryTsMs: null,
        shadowTp1Hit: false,
        shadowStopPrice: setup.slPrice,
        shadowExitPrice: null,
        shadowExitTsMs: null,
        shadowNetR: null,
      };
    }
    if (b.low <= setup.runawayPrice) {
      if (setup.status === 'FILLED_SHADOW') {
        return preserveCurrent();
      }
      return {
        status: 'RAN_AWAY_2R',
        statusReason: 'Preis fiel >= 2.0R vor Retest (Setup ohne Fill gelaufen)',
        shadowEntryPrice: null,
        shadowEntryTsMs: null,
        shadowTp1Hit: false,
        shadowStopPrice: setup.slPrice,
        shadowExitPrice: null,
        shadowExitTsMs: null,
        shadowNetR: null,
      };
    }
  }

  if (fillIdx === -1) {
    if (setup.status === 'FILLED_SHADOW') {
      return preserveCurrent();
    }
    // [P1-LF-07] Require actual closed 30m bar coverage up to expiryTsMs before expiring ACTIVE setups
    const latestClosedEndMs = closed30m[closed30m.length - 1].open_time + HALF_H_MS;
    if (nowMs >= setup.expiryTsMs && latestClosedEndMs >= setup.expiryTsMs) {
      return {
        status: 'EXPIRED_24H',
        statusReason: 'Kein Retest innerhalb von 24h (Setup abgelaufen)',
        shadowEntryPrice: null,
        shadowEntryTsMs: null,
        shadowTp1Hit: false,
        shadowStopPrice: setup.slPrice,
        shadowExitPrice: null,
        shadowExitTsMs: null,
        shadowNetR: null,
      };
    }
    return {
      status: 'ACTIVE',
      statusReason: null,
      shadowEntryPrice: null,
      shadowEntryTsMs: null,
      shadowTp1Hit: false,
      shadowStopPrice: setup.slPrice,
      shadowExitPrice: null,
      shadowExitTsMs: null,
      shadowNetR: null,
    };
  }

  const entryPrice = setup.retestLimitPrice;
  const entryTsMs = closed30m[fillIdx].open_time;
  const slAbs = Math.max(1e-12, setup.slPrice - entryPrice);
  const slFrac = slAbs / entryPrice;
  const entryFee = 0.0002; // Maker 2 bps
  const exitTakerFee = 0.00055; // Taker 5.5 bps
  const stopSlip = 0.0008; // 8 bps stop slippage

  if (immediateStop) {
    const netR = -1.0 - (entryFee + exitTakerFee + stopSlip) / slFrac;
    return {
      status: 'CLOSED_SHADOW',
      statusReason: 'SAME_BAR_SL (-1.0R)',
      shadowEntryPrice: entryPrice,
      shadowEntryTsMs: entryTsMs,
      shadowTp1Hit: false,
      shadowStopPrice: setup.slPrice,
      shadowExitPrice: setup.slPrice,
      shadowExitTsMs: entryTsMs + HALF_H_MS,
      shadowNetR: Number(netR.toFixed(3)),
    };
  }

  let curStop = setup.slPrice;
  let trough = entryPrice;
  let tp1Hit = false;
  let realizedGrossR = 0;
  let remWeight = 1.0;

  const endIdx = Math.min(closed30m.length - 1, fillIdx + MAX_HOLD_30M_BARS);

  for (let k = fillIdx + 1; k <= endIdx; k++) {
    const b = closed30m[k];
    // 1. Worst-case: Check existing stop FIRST (zero same-candle lookback!)
    if (b.high >= curStop) {
      const remGrossR = remWeight * ((entryPrice - curStop) / slAbs);
      const feeSlipR =
        (entryFee +
          (tp1Hit ? 0.5 * 0.0002 + 0.5 * exitTakerFee : exitTakerFee) +
          remWeight * stopSlip) /
        slFrac;
      const netR = realizedGrossR + remGrossR - feeSlipR;
      return {
        status: 'CLOSED_SHADOW',
        statusReason: tp1Hit ? 'TP1_2R_PLUS_RUNNER_STOP' : 'STOP_LOSS',
        shadowEntryPrice: entryPrice,
        shadowEntryTsMs: entryTsMs,
        shadowTp1Hit: tp1Hit,
        shadowStopPrice: curStop,
        shadowExitPrice: curStop,
        shadowExitTsMs: b.open_time + HALF_H_MS,
        shadowNetR: Number(netR.toFixed(3)),
      };
    }

    // 2. Check 50% TP1 at 2.0R -> Move Stop to Breakeven (applies from bar k+1)
    if (!tp1Hit && b.low <= setup.tp1Price) {
      tp1Hit = true;
      realizedGrossR += 0.5 * 2.0;
      remWeight = 0.5;
      curStop = Math.min(curStop, entryPrice);
    }

    // 3. Trail remaining 50% with 1.5R Chandelier after TP1 hit
    if (b.low < trough) trough = b.low;
    if (tp1Hit) {
      const cand = trough + 1.5 * slAbs;
      if (cand < curStop) curStop = cand;
    }

    // 4. Max hold time stop (15 days)
    if (k - fillIdx >= MAX_HOLD_30M_BARS) {
      const remGrossR = remWeight * ((entryPrice - b.close) / slAbs);
      const feeSlipR =
        (entryFee +
          (tp1Hit ? 0.5 * 0.0002 + 0.5 * exitTakerFee : exitTakerFee) +
          remWeight * 0.0002) /
        slFrac;
      const netR = realizedGrossR + remGrossR - feeSlipR;
      return {
        status: 'CLOSED_SHADOW',
        statusReason: 'TIME_STOP_15D',
        shadowEntryPrice: entryPrice,
        shadowEntryTsMs: entryTsMs,
        shadowTp1Hit: tp1Hit,
        shadowStopPrice: curStop,
        shadowExitPrice: b.close,
        shadowExitTsMs: b.open_time + HALF_H_MS,
        shadowNetR: Number(netR.toFixed(3)),
      };
    }
  }

  return {
    status: 'FILLED_SHADOW',
    statusReason: tp1Hit ? 'TP1 @ 2.0R erreicht · 50% Runner auf Breakeven/Trail' : 'Retest gefüllt · läuft',
    shadowEntryPrice: entryPrice,
    shadowEntryTsMs: entryTsMs,
    shadowTp1Hit: tp1Hit,
    shadowStopPrice: curStop,
    shadowExitPrice: null,
    shadowExitTsMs: null,
    shadowNetR: null,
  };
}

function buildJournalBucket(list: readonly RadarSetupRecord[]): RadarJournalBucketStats {
  const closed = list.filter((s) => s.status === 'CLOSED_SHADOW' && s.shadowNetR !== null);
  const closedCount = closed.length;
  let winCount = 0;
  let totalR = 0;
  for (const s of closed) {
    const r = s.shadowNetR ?? 0;
    totalR += r;
    if (r > 0) winCount++;
  }
  return {
    count: list.length,
    closedCount,
    winCount,
    winRatePct: closedCount > 0 ? Number(((winCount / closedCount) * 100).toFixed(1)) : null,
    totalR: Number(totalR.toFixed(2)),
    avgR: closedCount > 0 ? Number((totalR / closedCount).toFixed(3)) : null,
  };
}

export function computeRadarJournalStats(setups: readonly RadarSetupRecord[]): RadarJournalStats {
  return {
    totalSetups: setups.length,
    activeCount: setups.filter((s) => s.status === 'ACTIVE').length,
    allClosed: buildJournalBucket(setups),
    takenClosed: buildJournalBucket(
      setups.filter((s) => s.userDecision === 'TAKE_FULL' || s.userDecision === 'TAKE_HALF')
    ),
    skippedClosed: buildJournalBucket(setups.filter((s) => s.userDecision === 'SKIP')),
  };
}

function formatPriceShort(p: number): string {
  const abs = Math.abs(p);
  if (abs < 0.01) return p.toFixed(6);
  if (abs < 1) return p.toFixed(5);
  if (abs < 10) return p.toFixed(4);
  return p.toFixed(2);
}

export interface BearPennantRadarServiceDeps {
  store: SqliteStoreV7;
  client: BybitV5Client;
  getConfig: () => RuntimeConfig;
  env?: Record<string, string | undefined>;
  nowFn?: () => number;
  onAlert?: typeof sendNtfyNotification;
}

/**
 * Strictly isolated, Read-Only Sidecar Service for the Semi-Auto Bear Pennant Radar.
 * NEVER places, modifies, or cancels any Bybit order; ONLY reads public market klines/tickers.
 */
export class BearPennantRadarService {
  private readonly store: SqliteStoreV7;
  private readonly client: BybitV5Client;
  private readonly getConfig: () => RuntimeConfig;
  private readonly env: Record<string, string | undefined>;
  private readonly nowFn: () => number;
  private readonly onAlert: typeof sendNtfyNotification;

  private dailyCache = new Map<string, OhlcvBar[]>();
  private dailyCacheFetchedAtMs = 0;
  private last4hScanBucket = -1;
  private scanInFlight = false;
  private scanInFlightPromise: Promise<unknown> | null = null;

  constructor(deps: BearPennantRadarServiceDeps) {
    this.store = deps.store;
    this.client = deps.client;
    this.getConfig = deps.getConfig;
    this.env = deps.env ?? process.env;
    this.nowFn = deps.nowFn ?? (() => Date.now());
    this.onAlert = deps.onAlert ?? sendNtfyNotification;
  }

  public async waitForIdle(timeoutMs = 10_000): Promise<boolean> {
    if (!this.scanInFlightPromise) return true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        this.scanInFlightPromise.then(
          () => true,
          () => true
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  public getLastScanAtMs(): number | null {
    return this.store.getKv<number>('radar_last_scan_at_ms');
  }

  public getCachedBtcMacroBear(): boolean | null {
    return this.store.getKv<boolean>('radar_btc_macro_bear');
  }

  public isGeminiReady(): boolean {
    return isGeminiConfigured(this.env);
  }

  public getGeminiModel(): string {
    return getGeminiModelName(this.env);
  }

  private async ensureDailyCache(nowMs: number, forceRefresh = false): Promise<void> {
    const sameUtcDay =
      this.dailyCacheFetchedAtMs > 0 &&
      Math.floor(nowMs / DAY_MS) === Math.floor(this.dailyCacheFetchedAtMs / DAY_MS);
    if (
      !forceRefresh &&
      sameUtcDay &&
      this.dailyCache.size >= 35 &&
      nowMs - this.dailyCacheFetchedAtMs < 6 * HOUR_MS
    ) {
      return;
    }
    const batchSize = 8;
    for (let i = 0; i < APEX_V7_UNIVERSE.length; i += batchSize) {
      const batch = APEX_V7_UNIVERSE.slice(i, i + batchSize);
      const settled = await Promise.allSettled(
        batch.map(async (sym) => {
          const bars = await this.client.getKlines(sym, 'D', 120);
          return { sym, bars };
        })
      );
      for (const item of settled) {
        if (item.status === 'fulfilled' && item.value.bars.length > 0) {
          this.dailyCache.set(item.value.sym, item.value.bars);
        }
      }
    }
    this.dailyCacheFetchedAtMs = nowMs;
  }

  private async fetch30mBarsSince(
    sym: string,
    earliestSignalTsMs: number,
    nowMs: number
  ): Promise<OhlcvBar[]> {
    const neededBars = Math.max(200, Math.ceil((nowMs - earliestSignalTsMs) / HALF_H_MS) + 4);
    const firstLimit = Math.min(1000, neededBars);
    const page1 = await this.client.getKlines(sym, '30', firstLimit);
    if (neededBars <= 1000 || page1.length === 0 || page1[0].open_time <= earliestSignalTsMs) {
      return page1;
    }
    const remLimit = Math.min(1000, neededBars - page1.length + 10);
    const page2 = await this.client.getKlines(sym, '30', remLimit, undefined, page1[0].open_time - 1);
    const byTime = new Map<number, OhlcvBar>();
    for (const b of page2) byTime.set(b.open_time, b);
    for (const b of page1) byTime.set(b.open_time, b);
    return [...byTime.values()].sort((a, b) => a.open_time - b.open_time);
  }

  private getApexOverlapSymbols(): Set<string> {
    const cfg = this.getConfig();
    const envScope = cfg.executionMode === 'AUTO_LIVE' ? cfg.bybitEnvironment : undefined;
    const overlap = new Set<string>();
    try {
      for (const p of this.store.getOpenPositions(cfg.executionMode, envScope)) {
        overlap.add(normalizeBybitSymbol(p.symbol));
      }
      for (const o of this.store.getPendingOrders(cfg.executionMode, envScope)) {
        overlap.add(normalizeBybitSymbol(o.symbol));
      }
    } catch {
      // Read-only safety: never fail radar scan due to overlap lookup
    }
    return overlap;
  }

  /**
   * Called safely after hourly scan cycles (non-blocking).
   * - Updates 30m lifecycle for ACTIVE / FILLED_SHADOW setups every hour.
   * - Runs full 40-coin 4h Bear Pennant scan only when a new 4h candle has closed (or forced).
   */
  public async runScanCycle(options: {
    force4hScan?: boolean;
    lookbackDays?: number;
    notifyFresh?: boolean;
  } = {}): Promise<{
    scannedSymbols: number;
    newSetups: RadarSetupRecord[];
    updatedLifecycleCount: number;
    btcMacroBear: boolean | null;
    warnings: string[];
  }> {
    if (this.scanInFlight) {
      return {
        scannedSymbols: 0,
        newSetups: [],
        updatedLifecycleCount: 0,
        btcMacroBear: this.getCachedBtcMacroBear(),
        warnings: ['Radar-Scan läuft bereits'],
      };
    }

    this.scanInFlight = true;
    const work = this.runScanCycleInner(options);
    this.scanInFlightPromise = work;
    try {
      return await work;
    } finally {
      this.scanInFlight = false;
      if (this.scanInFlightPromise === work) {
        this.scanInFlightPromise = null;
      }
    }
  }

  private async runScanCycleInner(options: {
    force4hScan?: boolean;
    lookbackDays?: number;
    notifyFresh?: boolean;
  }): Promise<{
    scannedSymbols: number;
    newSetups: RadarSetupRecord[];
    updatedLifecycleCount: number;
    btcMacroBear: boolean | null;
    warnings: string[];
  }> {
    const nowMs = this.nowFn();
    const warnings: string[] = [];
    const newSetups: RadarSetupRecord[] = [];
    let scannedSymbols = 0;
    let updatedLifecycleCount = 0;

    try {
      const current4hBucket = Math.floor(nowMs / FOUR_H_MS);
      const shouldScan4h =
        options.force4hScan === true ||
        (options.lookbackDays !== undefined && options.lookbackDays > 0) ||
        current4hBucket !== this.last4hScanBucket;

      if (shouldScan4h) {
        await this.ensureDailyCache(nowMs, options.force4hScan === true);
        const btcDaily = this.dailyCache.get(BYBIT_BTC_ANCHOR_SYMBOL) ?? [];
        const btcMacroBear = btcDaily.length >= 50 ? isBtcDailyBearAt(btcDaily, nowMs) : null;
        if (btcMacroBear !== null) {
          this.store.setKv('radar_btc_macro_bear', btcMacroBear, nowMs);
        }

        const tierMap = computeDailyVolatilityTierMap(this.dailyCache, nowMs);
        const overlapSet = this.getApexOverlapSymbols();
        const lookbackDays = Math.max(0, Math.min(30, options.lookbackDays ?? 0));
        const lookbackBars = lookbackDays > 0 ? lookbackDays * 6 : 2;
        const klineLimit = Math.min(1000, Math.max(120, lookbackBars + 80));

        const batchSize = 8;
        for (let i = 0; i < APEX_V7_UNIVERSE.length; i += batchSize) {
          const batch = APEX_V7_UNIVERSE.slice(i, i + batchSize);
          const settled = await Promise.allSettled(
            batch.map(async (sym) => {
              const bars4h = await this.client.getKlines(sym, '240', klineLimit);
              return { sym, bars4h };
            })
          );

          for (const item of settled) {
            if (item.status !== 'fulfilled') {
              warnings.push(`4h Klines Fehler: ${String(item.reason).slice(0, 120)}`);
              continue;
            }
            const { sym, bars4h } = item.value;
            scannedSymbols++;
            const dailyBars = this.dailyCache.get(sym) ?? [];
            const tier = tierMap.get(sym) ?? 2;

            const lastKnownSignalTsMs =
              lookbackDays === 0
                ? this.store.getLatestRadarSignalTsMsBySymbol(sym, nowMs)
                : null;

            const found = detectBearPennantSetupsOn4h({
              symbol: sym,
              bars4h,
              dailyBars,
              btcDailyBars: btcDaily,
              tier,
              fundingBp: 0,
              apexOverlap: overlapSet.has(sym),
              nowMs,
              lookbackClosedBars: lookbackBars,
              lastKnownSignalTsMs,
            });

            for (const cand of found) {
              if (this.store.getRadarSetupById(cand.id)) continue;
              const prevPersistedTs = this.store.getLatestRadarSignalTsMsBySymbol(
                sym,
                cand.signalTsMs
              );
              if (
                prevPersistedTs !== null &&
                cand.signalTsMs - prevPersistedTs < RADAR_COOLDOWN_MS
              ) {
                continue;
              }

              // Enrich live/recent signal with actual Bybit funding rate (1 lightweight public call)
              const isFreshSignal = nowMs - cand.signalTsMs <= 8 * HOUR_MS;
              if (isFreshSignal) {
                try {
                  const ticker = await this.client.getTickerBbo(sym);
                  if (ticker && typeof ticker.fundingRate === 'number' && Number.isFinite(ticker.fundingRate)) {
                    const fBp = Number((ticker.fundingRate * 10_000).toFixed(2));
                    cand.factors.fundingBp = fBp;
                    cand.factors.crowdedFundingWarn = fBp <= -2.0;
                  }
                } catch {
                  // non-fatal
                }
              }

              const inserted = this.store.insertRadarSetupIfAbsent(cand);
              if (inserted) {
                newSetups.push(cand);
              }
            }
          }
        }

        this.last4hScanBucket = current4hBucket;
        this.store.setKv('radar_last_scan_at_ms', nowMs, nowMs);
      }

      // Advance 30m lifecycle for ALL ACTIVE and FILLED_SHADOW setups (including newly seeded history)
      const openSetups = this.store.listRadarSetupsByStatuses(['ACTIVE', 'FILLED_SHADOW']);
      const earliestSignalTsBySym = new Map<string, number>();
      for (const s of openSetups) {
        const prev = earliestSignalTsBySym.get(s.symbol);
        if (prev === undefined || s.signalTsMs < prev) {
          earliestSignalTsBySym.set(s.symbol, s.signalTsMs);
        }
      }
      const bars30mBySym = new Map<string, OhlcvBar[]>();

      for (const [sym, earliestTs] of earliestSignalTsBySym.entries()) {
        try {
          const b30 = await this.fetch30mBarsSince(sym, earliestTs, nowMs);
          bars30mBySym.set(sym, b30);
        } catch (err) {
          warnings.push(`30m Lifecycle ${sym}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      for (const setup of openSetups) {
        const b30 = bars30mBySym.get(setup.symbol);
        if (!b30 || b30.length === 0) continue;
        const next = evaluateRadarSetupLifecycle30m(setup, b30, nowMs);
        if (
          next.status !== setup.status ||
          next.statusReason !== setup.statusReason ||
          next.shadowTp1Hit !== setup.shadowTp1Hit ||
          next.shadowStopPrice !== setup.shadowStopPrice ||
          next.shadowNetR !== setup.shadowNetR
        ) {
          this.store.updateRadarSetupLifecycle(setup.id, { ...next, updatedAtMs: nowMs });
          updatedLifecycleCount++;
        }
      }

      // Send ntfy.sh alerts ONLY for genuinely fresh, still-ACTIVE setups (never spam on 14d history seed!)
      const shouldNotify = options.notifyFresh !== false && (options.lookbackDays ?? 0) === 0;
      if (shouldNotify) {
        for (const fresh of newSetups) {
          const refreshed = this.store.getRadarSetupById(fresh.id) ?? fresh;
          if (refreshed.status !== 'ACTIVE') continue;

          // Optional automatic Gemini Devil's Advocate pre-check on Grade A/B fresh alerts
          let aiLine = 'KI-Check: On-Demand im Radar-Tab';
          if (this.isGeminiReady() && (refreshed.grade === 'A' || refreshed.grade === 'B')) {
            try {
              const review = await analyzeSetupWithGemini(refreshed, {
                apiKey: this.env.GEMINI_API_KEY,
                model: this.getGeminiModel(),
              });
              this.store.updateRadarAiReview(refreshed.id, review, this.nowFn());
              aiLine = `KI-Check: ${review.visualCleanliness} · ${review.nearbySupportHazard ? '⚠️ Support nah' : 'Kein naher 1D-Support'}`;
            } catch {
              // Graceful fallback — never block alert delivery
            }
          }

          const expiryStr = new Date(refreshed.expiryTsMs).toISOString().slice(11, 16) + ' UTC';
          const msg = [
            `Retest-Limit: ${formatPriceShort(refreshed.retestLimitPrice)} (Front-Run: ${formatPriceShort(refreshed.frontRunLimitPrice)})`,
            `SL: ${formatPriceShort(refreshed.slPrice)} (${refreshed.slDistPct.toFixed(2)}%) | TP1 (50%→BE): ${formatPriceShort(refreshed.tp1Price)} (2.0R) | TP2 Ref: ${formatPriceShort(refreshed.tp2RefPrice)} (3.0R)`,
            `Gültig bis: ${expiryStr} (24h) | Cancel wenn < ${formatPriceShort(refreshed.runawayPrice)} oder 30m Close > ${formatPriceShort(refreshed.upperInvalidatePrice)}`,
            `BTC-Makro: ${refreshed.factors.btcBear ? 'BEAR ✓' : 'BULL ⚠️'} | Tier ${refreshed.factors.tier} | Overlap Apex: ${refreshed.factors.apexOverlap ? 'JA ⚠️' : 'KEINER'}`,
            aiLine,
          ].join('\n');

          await this.onAlert({
            title: `🔻 BEAR PENNANT [GRADE ${refreshed.grade} · ${refreshed.score}/5] ${refreshed.symbol} (4h)`,
            message: msg,
            priority: refreshed.grade === 'A' ? 'high' : 'default',
            tags: ['chart_with_downwards_trend', 'radar'],
          });
        }
      }

      return {
        scannedSymbols,
        newSetups,
        updatedLifecycleCount,
        btcMacroBear: this.getCachedBtcMacroBear(),
        warnings,
      };
    } finally {
      this.scanInFlight = false;
    }
  }

  public async runAiReviewForSetup(id: string): Promise<RadarSetupRecord> {
    const setup = this.store.getRadarSetupById(id);
    if (!setup) {
      throw new Error(`Radar-Setup nicht gefunden: ${id}`);
    }
    const review = await analyzeSetupWithGemini(setup, {
      apiKey: this.env.GEMINI_API_KEY,
      model: this.getGeminiModel(),
    });
    const updated = this.store.updateRadarAiReview(id, review, this.nowFn());
    return updated ?? { ...setup, aiReview: review };
  }
}
