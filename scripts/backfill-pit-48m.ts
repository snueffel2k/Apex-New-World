import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  BybitPublicPitClient,
  type PitInstrumentMeta,
} from '../src/server/research/bybitPublicPitClient.ts';
import { loadTrialRegister, writeHandoverArtifacts } from '../src/server/research/handoverWriter.ts';
import {
  buildCausalPitUniverse,
  buildMonthlyPitUniverseSchedule,
  buildVersionedManifest,
  isCryptoEligibleSymbol,
} from '../src/server/research/pitUniverse.ts';
import {
  DAY_MS,
  DEFAULT_RESEARCH_PIT_DB_PATH,
  FOUR_HOUR_MS_PIT,
  ONE_HOUR_MS_PIT,
  ResearchPitStore,
} from '../src/server/research/researchPitStore.ts';
import { MAJ10_SYMBOLS } from '../src/shared/universe.ts';

function parseDateMs(raw: string, fallback: string): number {
  const iso = raw.trim() || fallback;
  const full = iso.includes('T') ? iso : `${iso}T00:00:00Z`;
  const ms = Date.parse(full);
  if (!Number.isFinite(ms)) throw new Error(`Invalid date argument: ${raw}`);
  return ms;
}

function seedOfflineSmokeFixture(
  store: ResearchPitStore,
  startMs: number,
  endMs: number
): { symbols: string[]; closedSymbol: string; instruments: PitInstrumentMeta[] } {
  const closedSymbol = 'CTCUSDT';
  const symbols = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'LINKUSDT', closedSymbol];
  const deliveryMs = endMs - 2 * DAY_MS;

  const instruments: PitInstrumentMeta[] = [
    {
      symbol: 'BTCUSDT',
      contractType: 'LinearPerpetual',
      quoteCoin: 'USDT',
      status: 'Trading',
      launchTimeMs: Date.UTC(2018, 0, 1),
      deliveryTimeMs: null,
      fundingIntervalMin: 480,
      minQty: 0.001,
      qtyStep: 0.001,
      tickSize: 0.1,
      minNotionalUsd: 5,
      maxLeverage: 100,
      isPreListing: false,
    },
    {
      symbol: 'ETHUSDT',
      contractType: 'LinearPerpetual',
      quoteCoin: 'USDT',
      status: 'Trading',
      launchTimeMs: Date.UTC(2021, 2, 15),
      deliveryTimeMs: null,
      fundingIntervalMin: 480,
      minQty: 0.01,
      qtyStep: 0.01,
      tickSize: 0.01,
      minNotionalUsd: 5,
      maxLeverage: 100,
      isPreListing: false,
    },
    {
      symbol: 'SOLUSDT',
      contractType: 'LinearPerpetual',
      quoteCoin: 'USDT',
      status: 'Trading',
      launchTimeMs: Date.UTC(2021, 9, 1),
      deliveryTimeMs: null,
      fundingIntervalMin: 480,
      minQty: 0.1,
      qtyStep: 0.1,
      tickSize: 0.01,
      minNotionalUsd: 5,
      maxLeverage: 50,
      isPreListing: false,
    },
    {
      symbol: 'LINKUSDT',
      contractType: 'LinearPerpetual',
      quoteCoin: 'USDT',
      status: 'Trading',
      launchTimeMs: Date.UTC(2018, 0, 1), // legacy sentinel (+1024d vs first candle)
      deliveryTimeMs: null,
      fundingIntervalMin: 240,
      minQty: 0.1,
      qtyStep: 0.1,
      tickSize: 0.001,
      minNotionalUsd: 5,
      maxLeverage: 50,
      isPreListing: false,
    },
    {
      symbol: closedSymbol,
      contractType: 'LinearPerpetual',
      quoteCoin: 'USDT',
      status: 'Closed',
      launchTimeMs: Date.UTC(2024, 0, 1),
      deliveryTimeMs: deliveryMs,
      fundingIntervalMin: 60,
      minQty: 1,
      qtyStep: 1,
      tickSize: 0.0001,
      minNotionalUsd: 5,
      maxLeverage: 25,
      isPreListing: false,
    },
  ];
  store.upsertInstruments(instruments, endMs);

  const first1dMs = startMs - 220 * DAY_MS;
  symbols.forEach((sym, idx) => {
    const basePx = idx === 0 ? 60_000 : idx === 1 ? 3_000 : idx === 2 ? 150 : idx === 3 ? 15 : 0.8;
    const symEndMs = sym === closedSymbol ? deliveryMs : endMs;
    const dailyBars = [];
    for (let ts = first1dMs; ts <= symEndMs; ts += DAY_MS) {
      dailyBars.push({
        open_time: ts,
        open: basePx,
        high: basePx * 1.01,
        low: basePx * 0.99,
        close: basePx * 1.002,
        volume: 100_000,
        turnover: (500_000_000 - idx * 50_000_000),
      });
    }
    store.upsertKlines(sym, '1D', dailyBars);

    const hourlyBars = [];
    const funding = [];
    const oi4h = [];
    const oi1h = [];
    const ivHours = sym === closedSymbol ? 1 : sym === 'LINKUSDT' ? 4 : 8;

    for (let ts = startMs; ts <= symEndMs; ts += ONE_HOUR_MS_PIT) {
      hourlyBars.push({
        open_time: ts,
        open: basePx,
        high: basePx * 1.004,
        low: basePx * 0.996,
        close: basePx * 1.001,
        volume: 10_000,
        turnover: 10_000 * basePx,
      });
      if (Math.floor(ts / ONE_HOUR_MS_PIT) % ivHours === 0) {
        funding.push({ symbol: sym, tsMs: ts, fundingRate: 0.0001 });
      }
      const singleOi = 1_000_000 + idx * 100_000;
      oi1h.push({
        symbol: sym,
        interval: '1h' as const,
        tsMs: ts,
        singleOi,
        rawOpenInterest: singleOi * 2,
        unitRatio: 2.0,
      });
      if (ts % FOUR_HOUR_MS_PIT === 0) {
        oi4h.push({
          symbol: sym,
          interval: '4h' as const,
          tsMs: ts,
          singleOi,
          rawOpenInterest: singleOi * 2,
          unitRatio: 2.0,
        });
      }
    }
    store.upsertKlines(sym, '1h', hourlyBars);
    store.upsertFundingEvents(sym, funding);
    store.upsertOiRows(oi1h);
    store.upsertOiRows(oi4h);
  });

  return { symbols, closedSymbol, instruments };
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  const limit = Math.max(1, Math.min(Math.trunc(concurrency) || 1, Math.max(1, items.length)));
  let nextIdx = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function isStage1Complete(
  store: ResearchPitStore,
  symbol: string,
  d1StartMs: number,
  symEndMs: number
): boolean {
  const st = store.getSymbolRangeStatus(symbol);
  if (st.d1Count === 0 || st.d1MaxTs === null || st.d1MaxTs < symEndMs - 2 * DAY_MS) {
    return false;
  }
  const sync = store.getSyncRange(symbol, '1D');
  const coversStart =
    (st.d1MinTs !== null && st.d1MinTs <= d1StartMs + 2 * DAY_MS) ||
    (sync !== null && sync.requestedStartMs <= d1StartMs);
  return coversStart;
}

export function isStage2Complete(
  store: ResearchPitStore,
  symbol: string,
  h1WarmupStartMs: number,
  startMs: number,
  symEndMs: number,
  opts: { onlyOi: boolean; skipOi: boolean }
): boolean {
  const st = store.getSymbolRangeStatus(symbol);
  if (!opts.onlyOi) {
    if (st.h1Count === 0 || st.h1MaxTs === null || st.h1MaxTs < symEndMs - 2 * ONE_HOUR_MS_PIT) {
      return false;
    }
    const h1Sync = store.getSyncRange(symbol, '1h');
    const h1CoversStart =
      (st.h1MinTs !== null && st.h1MinTs <= h1WarmupStartMs + 2 * DAY_MS) ||
      (h1Sync !== null && h1Sync.requestedStartMs <= h1WarmupStartMs);
    if (!h1CoversStart) {
      return false;
    }
    if (
      st.fundingCount === 0 ||
      st.fundingMaxTs === null ||
      st.fundingMaxTs < symEndMs - 24 * ONE_HOUR_MS_PIT
    ) {
      return false;
    }
    const fundSync = store.getSyncRange(symbol, 'funding');
    const fundCoversStart =
      (st.fundingMinTs !== null && st.fundingMinTs <= h1WarmupStartMs + 2 * DAY_MS) ||
      (fundSync !== null && fundSync.requestedStartMs <= h1WarmupStartMs);
    if (!fundCoversStart) {
      return false;
    }
  }
  if (!opts.skipOi) {
    const earliestNeeded =
      st.h1MinTs !== null ? Math.max(startMs, st.h1MinTs) : startMs;
    if (
      st.oi4hCount === 0 ||
      st.oi4hMaxTs === null ||
      st.oi4hMaxTs < symEndMs - 8 * ONE_HOUR_MS_PIT
    ) {
      return false;
    }
    const oi4hSync = store.getSyncRange(symbol, 'oi_4h');
    const oi4hCoversStart =
      (st.oi4hMinTs !== null && st.oi4hMinTs <= earliestNeeded + 2 * DAY_MS) ||
      (oi4hSync !== null && oi4hSync.requestedStartMs <= startMs);
    if (!oi4hCoversStart) {
      return false;
    }

    if (
      st.oi1hCount === 0 ||
      st.oi1hMaxTs === null ||
      st.oi1hMaxTs < symEndMs - 2 * ONE_HOUR_MS_PIT
    ) {
      return false;
    }
    const oi1hSync = store.getSyncRange(symbol, 'oi_1h');
    const oi1hCoversStart =
      (st.oi1hMinTs !== null && st.oi1hMinTs <= earliestNeeded + 2 * DAY_MS) ||
      (oi1hSync !== null && oi1hSync.requestedStartMs <= startMs);
    if (!oi1hCoversStart) {
      return false;
    }
  }
  return true;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      smoke: { type: 'boolean', default: false },
      'offline-fixture': { type: 'boolean', default: false },
      db: { type: 'string', default: '' },
      register: { type: 'string', default: 'docs/research/trial_register.json' },
      from: { type: 'string', default: '2022-12-01' },
      to: { type: 'string', default: '2026-12-01' },
      'run-id': { type: 'string', default: '' },
      'max-symbols': { type: 'string', default: '0' },
      'stage1-concurrency': { type: 'string', default: '5' },
      'stage2-concurrency': { type: 'string', default: '3' },
      'no-resume': { type: 'boolean', default: false },
      'skip-oi': { type: 'boolean', default: false },
      'only-oi': { type: 'boolean', default: false },
      'report-only': { type: 'boolean', default: false },
    },
  });

  const isSmoke = Boolean(values.smoke);
  const offlineFixture = Boolean(values['offline-fixture']);
  const reportOnly = Boolean(values['report-only']);
  const runId = values['run-id']?.trim() || (isSmoke ? 'fallc_ticket2_oi_smoke' : 'fallc_ticket2_backfill');
  const dbPath =
    values.db?.trim() || (isSmoke ? ':memory:' : DEFAULT_RESEARCH_PIT_DB_PATH);
  if (reportOnly && dbPath !== ':memory:' && !fs.existsSync(dbPath)) {
    throw new Error(`--report-only requires an existing SQLite DB at ${dbPath}`);
  }
  const endMs = parseDateMs(values.to ?? '2026-12-01', '2026-12-01');
  const startMs = isSmoke
    ? endMs - 14 * DAY_MS
    : parseDateMs(values.from ?? '2022-12-01', '2022-12-01');
  const maxSymbols = Math.max(0, Number(values['max-symbols'] ?? '0') || 0);
  const stage1Concurrency = Math.max(1, Number(values['stage1-concurrency'] ?? '5') || 5);
  const stage2Concurrency = Math.max(1, Number(values['stage2-concurrency'] ?? '3') || 3);
  const allowResume = !Boolean(values['no-resume']);
  const onlyOi = Boolean(values['only-oi']);
  const skipOi = Boolean(values['skip-oi']);
  const registerPath = values.register?.trim() || 'docs/research/trial_register.json';

  const t0 = Date.now();
  const store = new ResearchPitStore(dbPath);
  const registerShaBefore = sha256File(registerPath);
  const register = loadTrialRegister(registerPath);

  try {
    let targetSymbols: string[] = [];
    let closedCount = 0;
    let factor2RejectCount = 0;
    let instruments: PitInstrumentMeta[] = [];
    let dataSource: 'offline_fixture' | 'sqlite_report_only' | 'bybit_public_v5' = 'bybit_public_v5';

    if (reportOnly) {
      dataSource = 'sqlite_report_only';
      instruments = store.getInstruments();
      const oiSet = new Set(store.getSymbolsWithOi());
      const eligibleMeta = instruments.filter((i) => isCryptoEligibleSymbol(i.symbol));
      targetSymbols = eligibleMeta
        .map((i) => i.symbol)
        .filter((s) => oiSet.has(s));
      closedCount = eligibleMeta.filter((i) => oiSet.has(i.symbol) && i.status === 'Closed').length;
    } else if (offlineFixture) {
      dataSource = 'offline_fixture';
      const seeded = seedOfflineSmokeFixture(store, startMs, endMs);
      targetSymbols = seeded.symbols;
      closedCount = seeded.instruments.filter((i) => i.status === 'Closed').length;
      instruments = seeded.instruments;
    } else {
      const client = new BybitPublicPitClient();
      instruments = await client.fetchLinearInstrumentsAll();
      store.upsertInstruments(instruments, Date.now());

      const cryptoEligible = instruments.filter(
        (i) =>
          isCryptoEligibleSymbol(i.symbol) &&
          (i.deliveryTimeMs === null || i.deliveryTimeMs >= startMs)
      );

      let stage1Targets: PitInstrumentMeta[];
      if (isSmoke) {
        const tradingPick = cryptoEligible
          .filter((i) => i.status === 'Trading')
          .filter((i) => ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'LINKUSDT'].includes(i.symbol))
          .slice(0, 4);
        const closedPick = cryptoEligible
          .filter((i) => i.status === 'Closed' && i.deliveryTimeMs !== null)
          .sort((a, b) => (b.deliveryTimeMs ?? 0) - (a.deliveryTimeMs ?? 0))
          .slice(0, 1);
        stage1Targets = [...tradingPick, ...closedPick];
      } else {
        stage1Targets = maxSymbols > 0 ? cryptoEligible.slice(0, maxSymbols) : cryptoEligible;
      }

      const d1StartMs = Math.min(startMs - 250 * DAY_MS, Date.UTC(2019, 0, 1));
      const h1WarmupStartMs = startMs - 60 * DAY_MS;

      // Stage 1: Lightweight 1D klines for all eligible crypto perps
      let s1Done = 0;
      let s1Skipped = 0;
      const s1Start = Date.now();
      await runWithConcurrency(stage1Targets, stage1Concurrency, async (meta) => {
        const symEndMs = meta.deliveryTimeMs ? Math.min(endMs, meta.deliveryTimeMs) : endMs;
        if (allowResume && isStage1Complete(store, meta.symbol, d1StartMs, symEndMs)) {
          s1Skipped += 1;
        } else {
          const d1Bars = await client.fetchKlinesRange(meta.symbol, '1D', d1StartMs, symEndMs);
          store.upsertKlines(meta.symbol, '1D', d1Bars);
          store.recordSyncRange(meta.symbol, '1D', d1StartMs, symEndMs);
        }
        s1Done += 1;
        if (s1Done % 10 === 0 || s1Done === stage1Targets.length) {
          const elapsed = ((Date.now() - s1Start) / 1000).toFixed(1);
          console.log(
            `[STAGE1 1D] [${s1Done}/${stage1Targets.length}] ${meta.symbol} (${meta.status}) skipped=${s1Skipped} elapsed=${elapsed}s`
          );
        }
      });

      // Causal monthly PIT schedule (180d first-candle maturity, Top-40/50 + buffer + MAJ10)
      let stage2Targets: PitInstrumentMeta[];
      if (isSmoke) {
        stage2Targets = stage1Targets;
      } else {
        const metaBySymbol = new Map<string, PitInstrumentMeta>();
        for (const m of stage1Targets) metaBySymbol.set(m.symbol, m);

        const pitSchedule = buildMonthlyPitUniverseSchedule(store, {
          startMs,
          endMs,
          minMaturityDays: 180,
          medianTurnoverDays: 180,
          enterTopN: 40,
          exitKeepTopN: 50,
        });
        const bufferSchedule = buildMonthlyPitUniverseSchedule(store, {
          startMs,
          endMs,
          minMaturityDays: 180,
          medianTurnoverDays: 180,
          enterTopN: 50,
          exitKeepTopN: 60,
        });

        const unionSet = new Set<string>();
        for (const s of pitSchedule.allSymbols) unionSet.add(s);
        for (const s of bufferSchedule.allSymbols) unionSet.add(s);
        for (const s of MAJ10_SYMBOLS) {
          if (metaBySymbol.has(s)) unionSet.add(s);
        }

        stage2Targets = Array.from(unionSet)
          .sort((a, b) => a.localeCompare(b))
          .map((s) => metaBySymbol.get(s))
          .filter((m): m is PitInstrumentMeta => Boolean(m));

        const s1Elapsed = ((Date.now() - s1Start) / 1000).toFixed(1);
        console.log(
          `[STAGE1 DONE] 1d_symbols=${stage1Targets.length} pit_top40=${pitSchedule.allSymbols.length} stage2_union=${stage2Targets.length} (incl MAJ10+buffer) elapsed=${s1Elapsed}s`
        );
      }

      targetSymbols = stage2Targets.map((i) => i.symbol);
      closedCount = stage2Targets.filter((i) => i.status === 'Closed').length;

      // Stage 2: Heavyweight 1h klines, Funding (endTime-only), 4h+1h OI (Factor-2 Guard incl. 0/0)
      let s2Done = 0;
      let s2Skipped = 0;
      const s2Start = Date.now();
      await runWithConcurrency(stage2Targets, stage2Concurrency, async (meta) => {
        const symEndMs = meta.deliveryTimeMs ? Math.min(endMs, meta.deliveryTimeMs) : endMs;
        if (
          allowResume &&
          isStage2Complete(store, meta.symbol, h1WarmupStartMs, startMs, symEndMs, { onlyOi, skipOi })
        ) {
          s2Skipped += 1;
        } else {
          if (!onlyOi) {
            const h1Bars = await client.fetchKlinesRange(meta.symbol, '1h', h1WarmupStartMs, symEndMs);
            store.upsertKlines(meta.symbol, '1h', h1Bars);
            store.recordSyncRange(meta.symbol, '1h', h1WarmupStartMs, symEndMs);

            // Strictly endTime-only pagination (required for Closed contracts)
            const funding = await client.fetchFundingHistoryEndTimeOnly(meta.symbol, h1WarmupStartMs, symEndMs);
            store.upsertFundingEvents(meta.symbol, funding);
            store.recordSyncRange(meta.symbol, 'funding', h1WarmupStartMs, symEndMs);
          }

          if (!skipOi) {
            const oi4h = await client.fetchSingleOpenInterestRange(
              meta.symbol,
              '4h',
              startMs,
              symEndMs,
              { failOnFactor2Violation: true }
            );
            factor2RejectCount += oi4h.factor2RejectCount;
            store.upsertOiRows(oi4h.rows);
            store.recordSyncRange(meta.symbol, 'oi_4h', startMs, symEndMs);

            const oi1h = await client.fetchSingleOpenInterestRange(
              meta.symbol,
              '1h',
              startMs,
              symEndMs,
              { failOnFactor2Violation: true }
            );
            factor2RejectCount += oi1h.factor2RejectCount;
            store.upsertOiRows(oi1h.rows);
            store.recordSyncRange(meta.symbol, 'oi_1h', startMs, symEndMs);
          }
        }

        s2Done += 1;
        if (s2Done % 10 === 0 || s2Done === stage2Targets.length) {
          const elapsed = ((Date.now() - s2Start) / 1000).toFixed(1);
          console.log(
            `[STAGE2 FULL] [${s2Done}/${stage2Targets.length}] ${meta.symbol} (${meta.status}) skipped=${s2Skipped} elapsed=${elapsed}s`
          );
        }
      });
    }

    targetSymbols = targetSymbols.filter(isCryptoEligibleSymbol);
    const metaBySymbolAll = new Map<string, PitInstrumentMeta>();
    for (const i of instruments) metaBySymbolAll.set(i.symbol, i);
    const activeWindows = new Map<string, { startMs: number; endMs: number }>();
    for (const sym of targetSymbols) {
      const meta = metaBySymbolAll.get(sym);
      const { effectiveFirstMs } = store.getFirstClosedKlineMs(sym);
      const symStartMs = effectiveFirstMs !== null ? Math.max(startMs, effectiveFirstMs) : startMs;
      const symEndMs =
        meta?.deliveryTimeMs !== null && meta?.deliveryTimeMs !== undefined
          ? Math.min(endMs, meta.deliveryTimeMs)
          : endMs;
      activeWindows.set(sym, { startMs: symStartMs, endMs: symEndMs });
    }

    const pitUniverse = buildCausalPitUniverse(store, {
      asOfMs: endMs,
      minMaturityDays: 180,
      medianTurnoverDays: 180,
      enterTopN: 40,
      exitKeepTopN: 50,
    });
    const top30List = pitUniverse.ranked.slice(0, 30).map((r) => r.symbol);

    const oiCov4h = store.computeOiCoverageReport(
      targetSymbols,
      '4h',
      startMs,
      endMs,
      top30List.length > 0 ? top30List : targetSymbols.slice(0, 30),
      activeWindows
    );
    const oiCov1h = store.computeOiCoverageReport(
      targetSymbols,
      '1h',
      startMs,
      endMs,
      top30List.length > 0 ? top30List : targetSymbols.slice(0, 30),
      activeWindows
    );

    const { manifest, stored } = buildVersionedManifest({
      snapshotIdPrefix: runId,
      startMs,
      endMs,
      universe: targetSymbols,
      instruments,
    });
    store.saveManifest(stored);

    const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(2));
    const runMode = reportOnly ? 'report-only' : isSmoke ? 'smoke' : 'full';
    const gateOiPersisted =
      !isSmoke &&
      oiCov4h.top30Symbols >= 30 &&
      oiCov4h.top30MinCoveragePct >= 99 &&
      oiCov1h.top30MinCoveragePct >= 99 &&
      oiCov4h.factor2JumpCount === 0 &&
      oiCov1h.factor2JumpCount === 0 &&
      factor2RejectCount === 0
        ? 'PASS'
        : isSmoke
          ? 'SMOKE_OK_LOCAL_FULL_PENDING'
          : 'FAIL';

    const briefing = [
      `# Fall-C Ticket 2 — PIT/OI Backfill (${runId})`,
      '',
      `- **Mode:** \`${runMode}\` (\`${dataSource}\`) | **DB:** \`${dbPath}\` | **Elapsed:** \`${elapsedSec}s\` | **K:** \`${register.K}\``,
      `- **Window:** \`${new Date(startMs).toISOString().slice(0, 10)}\` .. \`${new Date(endMs).toISOString().slice(0, 10)}\``,
      `- **Manifest:** \`${manifest.pit_snapshot_id}\` (\`universe_hash=${manifest.universe_hash.slice(0, 12)}\`, \`specs_hash=${manifest.specs_hash.slice(0, 12)}\`)`,
      `- **GATE_OI_PERSISTED:** \`${gateOiPersisted}\``,
      '',
      '| Metric | 4h OI | 1h OI |',
      '| :--- | ---: | ---: |',
      `| Symbols Evaluated | \`${oiCov4h.symbolsEvaluated}\` | \`${oiCov1h.symbolsEvaluated}\` |`,
      `| Closed Included | \`${closedCount}\` | \`${closedCount}\` |`,
      `| Top-30 Median Coverage | \`${oiCov4h.top30MedianCoveragePct.toFixed(2)} %\` | \`${oiCov1h.top30MedianCoveragePct.toFixed(2)} %\` |`,
      `| Top-30 Min Coverage | \`${oiCov4h.top30MinCoveragePct.toFixed(2)} %\` | \`${oiCov1h.top30MinCoveragePct.toFixed(2)} %\` |`,
      `| Factor-2 Violations / Jumps | \`${factor2RejectCount} / ${oiCov4h.factor2JumpCount}\` | \`${factor2RejectCount} / ${oiCov1h.factor2JumpCount}\` |`,
      '',
      '## First-Candle Maturity Check (No launchTime Sentinel)',
      '',
      '| Symbol | Status | Age (first closed candle) |',
      '| :--- | :--- | ---: |',
      ...targetSymbols.map((sym) => {
        const meta = metaBySymbolAll.get(sym);
        const age = store.computeFirstCandleAgeDays(sym, endMs);
        return `| \`${sym}\` | \`${meta?.status ?? 'Unknown'}\` | \`${age !== null ? `${age.toFixed(1)}d` : 'n/a'}\` |`;
      }),
    ].join('\n');

    const registerShaAfter = sha256File(registerPath);
    const gateTrialRegister =
      registerShaBefore === registerShaAfter && Number.isInteger(register.K) && register.K >= 0
        ? 'PASS'
        : 'FAIL';

    const writeRes = writeHandoverArtifacts({
      runId,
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
        gates: {
          GATE_OI_PERSISTED: gateOiPersisted,
          GATE_TRIAL_REGISTER: gateTrialRegister,
        },
        metrics: {
          data_source: dataSource,
          db_path: dbPath,
          register_path: registerPath,
          elapsed_sec: elapsedSec,
          symbols_total: targetSymbols.length,
          closed_symbols: closedCount,
          factor2_rejects: factor2RejectCount,
          oi_4h_top30_min_pct: oiCov4h.top30MinCoveragePct,
          oi_4h_top30_med_pct: oiCov4h.top30MedianCoveragePct,
          oi_4h_factor2_jumps: oiCov4h.factor2JumpCount,
          oi_1h_top30_min_pct: oiCov1h.top30MinCoveragePct,
          oi_1h_top30_med_pct: oiCov1h.top30MedianCoveragePct,
          oi_1h_factor2_jumps: oiCov1h.factor2JumpCount,
        },
        notes: [
          'Closed funding uses endTime-only pagination (no startTime).',
          '180d listing maturity computed strictly from earliest closed 1D/1h kline.',
          'OI coverage denominator uses active symbol window [max(fromMs, firstClosedCandleMs), min(toMs, deliveryTimeMs ?? toMs)].',
        ],
      },
      briefingMarkdown: briefing,
      headlineLines: [
        `[DATA] source=${dataSource} symbols=${targetSymbols.length} closed=${closedCount} elapsed=${elapsedSec}s`,
        `[OI-4H] top30_min=${oiCov4h.top30MinCoveragePct.toFixed(2)}% med=${oiCov4h.top30MedianCoveragePct.toFixed(2)}% jumps=${oiCov4h.factor2JumpCount}`,
        `[OI-1H] top30_min=${oiCov1h.top30MinCoveragePct.toFixed(2)}% med=${oiCov1h.top30MedianCoveragePct.toFixed(2)}% jumps=${oiCov1h.factor2JumpCount}`,
        `[MANIFEST] ${manifest.pit_snapshot_id}`,
      ],
    });

    console.log(writeRes.consoleBlock);
  } finally {
    store.close();
  }
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  void main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
