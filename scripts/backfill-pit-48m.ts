import { parseArgs } from 'node:util';
import {
  BybitPublicPitClient,
  type PitInstrumentMeta,
} from '../src/server/research/bybitPublicPitClient.ts';
import { loadTrialRegister, writeHandoverArtifacts } from '../src/server/research/handoverWriter.ts';
import {
  buildCausalPitUniverse,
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

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      smoke: { type: 'boolean', default: false },
      'offline-fixture': { type: 'boolean', default: false },
      db: { type: 'string', default: '' },
      from: { type: 'string', default: '2022-12-01' },
      to: { type: 'string', default: '2026-12-01' },
      'run-id': { type: 'string', default: '' },
      'max-symbols': { type: 'string', default: '0' },
      'skip-oi': { type: 'boolean', default: false },
      'only-oi': { type: 'boolean', default: false },
    },
  });

  const isSmoke = Boolean(values.smoke);
  const offlineFixture = Boolean(values['offline-fixture']);
  const runId = values['run-id']?.trim() || (isSmoke ? 'fallc_ticket2_oi_smoke' : 'fallc_ticket2_backfill');
  const dbPath =
    values.db?.trim() || (isSmoke ? ':memory:' : DEFAULT_RESEARCH_PIT_DB_PATH);
  const endMs = parseDateMs(values.to ?? '2026-12-01', '2026-12-01');
  const startMs = isSmoke
    ? endMs - 14 * DAY_MS
    : parseDateMs(values.from ?? '2022-12-01', '2022-12-01');
  const maxSymbols = Math.max(0, Number(values['max-symbols'] ?? '0') || 0);

  const t0 = Date.now();
  const store = new ResearchPitStore(dbPath);
  const register = loadTrialRegister();

  try {
    let targetSymbols: string[] = [];
    let closedCount = 0;
    let factor2RejectCount = 0;
    let instruments: PitInstrumentMeta[] = [];
    let dataSource: 'offline_fixture' | 'bybit_public_v5' = 'bybit_public_v5';

    if (offlineFixture) {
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

      let chosen: PitInstrumentMeta[];
      if (isSmoke) {
        const tradingPick = cryptoEligible
          .filter((i) => i.status === 'Trading')
          .filter((i) => ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'LINKUSDT'].includes(i.symbol))
          .slice(0, 4);
        const closedPick = cryptoEligible
          .filter((i) => i.status === 'Closed' && i.deliveryTimeMs !== null)
          .sort((a, b) => (b.deliveryTimeMs ?? 0) - (a.deliveryTimeMs ?? 0))
          .slice(0, 1);
        chosen = [...tradingPick, ...closedPick];
      } else {
        chosen = maxSymbols > 0 ? cryptoEligible.slice(0, maxSymbols) : cryptoEligible;
      }

      targetSymbols = chosen.map((i) => i.symbol);
      closedCount = chosen.filter((i) => i.status === 'Closed').length;

      const d1StartMs = Math.min(startMs - 250 * DAY_MS, Date.UTC(2019, 0, 1));
      const h1WarmupStartMs = startMs - 60 * DAY_MS;

      for (let idx = 0; idx < chosen.length; idx++) {
        const meta = chosen[idx];
        const symEndMs = meta.deliveryTimeMs ? Math.min(endMs, meta.deliveryTimeMs) : endMs;
        if (!values['only-oi']) {
          const d1Bars = await client.fetchKlinesRange(meta.symbol, '1D', d1StartMs, symEndMs);
          store.upsertKlines(meta.symbol, '1D', d1Bars);

          const h1Bars = await client.fetchKlinesRange(meta.symbol, '1h', h1WarmupStartMs, symEndMs);
          store.upsertKlines(meta.symbol, '1h', h1Bars);

          // Strictly endTime-only pagination (required for Closed contracts)
          const funding = await client.fetchFundingHistoryEndTimeOnly(meta.symbol, h1WarmupStartMs, symEndMs);
          store.upsertFundingEvents(meta.symbol, funding);
        }

        if (!values['skip-oi']) {
          const oi4h = await client.fetchSingleOpenInterestRange(
            meta.symbol,
            '4h',
            startMs,
            symEndMs,
            { failOnFactor2Violation: true }
          );
          factor2RejectCount += oi4h.factor2RejectCount;
          store.upsertOiRows(oi4h.rows);

          const oi1h = await client.fetchSingleOpenInterestRange(
            meta.symbol,
            '1h',
            startMs,
            symEndMs,
            { failOnFactor2Violation: true }
          );
          factor2RejectCount += oi1h.factor2RejectCount;
          store.upsertOiRows(oi1h.rows);
        }

        const done = idx + 1;
        if (done % 10 === 0 || done === chosen.length) {
          const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
          console.log(`[${done}/${chosen.length}] ${meta.symbol} (${meta.status}) elapsed=${elapsed}s`);
        }
      }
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
      top30List.length > 0 ? top30List : targetSymbols.slice(0, 30)
    );
    const oiCov1h = store.computeOiCoverageReport(
      targetSymbols,
      '1h',
      startMs,
      endMs,
      top30List.length > 0 ? top30List : targetSymbols.slice(0, 30)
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
      `- **Mode:** \`${isSmoke ? 'smoke' : 'full'}\` (\`${dataSource}\`) | **DB:** \`${dbPath}\` | **Elapsed:** \`${elapsedSec}s\` | **K:** \`${register.K}\``,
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
        const meta = instruments.find((i) => i.symbol === sym);
        const age = store.computeFirstCandleAgeDays(sym, endMs);
        return `| \`${sym}\` | \`${meta?.status ?? 'Unknown'}\` | \`${age !== null ? `${age.toFixed(1)}d` : 'n/a'}\` |`;
      }),
    ].join('\n');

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
          GATE_TRIAL_REGISTER: register.K === 0 ? 'PASS' : 'FAIL',
        },
        metrics: {
          data_source: dataSource,
          db_path: dbPath,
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

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
