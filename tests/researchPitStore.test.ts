import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BybitPublicPitClient,
  type PitInstrumentMeta,
  validateSingleOpenInterestFactor2,
} from '../src/server/research/bybitPublicPitClient.ts';
import {
  buildCausalPitUniverse,
  buildVersionedManifest,
  isCryptoEligibleSymbol,
} from '../src/server/research/pitUniverse.ts';
import {
  DAY_MS,
  deriveCausalFundingIntervalMin,
  FOUR_HOUR_MS_PIT,
  ONE_HOUR_MS_PIT,
  ResearchPitStore,
} from '../src/server/research/researchPitStore.ts';

function makeMeta(overrides: Partial<PitInstrumentMeta> & { symbol: string }): PitInstrumentMeta {
  return {
    contractType: 'LinearPerpetual',
    quoteCoin: 'USDT',
    status: 'Trading',
    launchTimeMs: Date.UTC(2018, 0, 1), // legacy sentinel!
    deliveryTimeMs: null,
    fundingIntervalMin: 480,
    minQty: 0.1,
    qtyStep: 0.1,
    tickSize: 0.001,
    minNotionalUsd: 5,
    maxLeverage: 20,
    isPreListing: false,
    ...overrides,
  };
}

test('Ticket 2 Paket 1: First-candle 180d maturity ignores +1024d/+1078d launchTime sentinels and applies NON_CRYPTO_TAXONOMY_RE (SPXUSDT kept)', () => {
  assert.equal(isCryptoEligibleSymbol('XAUUSDT'), false);
  assert.equal(isCryptoEligibleSymbol('SNDKUSDT'), false);
  assert.equal(isCryptoEligibleSymbol('MUUSDT'), false, 'Micron equity perp must be excluded');
  assert.equal(isCryptoEligibleSymbol('SKHYNIXUSDT'), false, 'SK Hynix equity perp must be excluded');
  assert.equal(isCryptoEligibleSymbol('TSMUSDT'), false);
  assert.equal(isCryptoEligibleSymbol('AVGOUSDT'), false);
  assert.equal(isCryptoEligibleSymbol('USDCUSDT'), false);
  assert.equal(isCryptoEligibleSymbol('TSLAUSDT'), false);
  assert.equal(isCryptoEligibleSymbol('SPXUSDT'), true, 'Crypto memecoin SPXUSDT must stay eligible');
  assert.equal(isCryptoEligibleSymbol('BTCUSDT'), true);

  const store = new ResearchPitStore(':memory:');
  try {
    const asOfMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    store.upsertInstruments([
      makeMeta({ symbol: 'BCHUSDT', launchTimeMs: Date.UTC(2018, 0, 1) }), // immature if only 100d of candles!
      makeMeta({ symbol: 'LINKUSDT', launchTimeMs: Date.UTC(2018, 0, 1) }), // mature 250d of candles
      makeMeta({ symbol: 'XAUUSDT', launchTimeMs: Date.UTC(2020, 0, 1) }), // non-crypto excluded
      makeMeta({ symbol: 'SPXUSDT', launchTimeMs: Date.UTC(2024, 0, 1) }), // crypto kept
      makeMeta({
        symbol: 'MATICUSDT',
        status: 'Closed',
        deliveryTimeMs: asOfMs - DAY_MS, // already delisted before asOfMs
      }),
    ]);

    const seedBars = (sym: string, days: number, turnover: number) => {
      const bars = [];
      for (let d = days; d >= 1; d--) {
        bars.push({
          open_time: asOfMs - d * DAY_MS,
          open: 10,
          high: 10.5,
          low: 9.5,
          close: 10.1,
          volume: 1000,
          turnover,
        });
      }
      store.upsertKlines(sym, '1D', bars);
    };

    // BCH has launchTime=2018-01-01 (fake +1078d sentinel) but only 100d of closed candles -> MUST be excluded!
    seedBars('BCHUSDT', 100, 100_000_000);
    seedBars('LINKUSDT', 250, 80_000_000);
    seedBars('XAUUSDT', 300, 200_000_000);
    seedBars('SPXUSDT', 200, 60_000_000);
    seedBars('MATICUSDT', 300, 90_000_000);

    const ageBch = store.computeFirstCandleAgeDays('BCHUSDT', asOfMs);
    assert.equal(ageBch, 100, 'Age must come strictly from first closed candle, not launchTime');

    const snap = buildCausalPitUniverse(store, { asOfMs, minMaturityDays: 180, enterTopN: 40 });
    assert.deepEqual(snap.symbols, ['LINKUSDT', 'SPXUSDT']);
    assert.deepEqual(snap.excludedNonCrypto, ['XAUUSDT']);
    assert.deepEqual(snap.excludedImmature, ['BCHUSDT']);
    assert.deepEqual(snap.excludedDelisted, ['MATICUSDT']);
  } finally {
    store.close();
  }
});

test('Ticket 2 Paket 1: Closed funding pagination strictly omits startTime and uses endTime-only pagination', async () => {
  const seenUrls: string[] = [];
  const baseTs = Date.UTC(2026, 10, 10, 0, 0, 0);

  const mockFetch: typeof fetch = async (input) => {
    const urlStr = String(input);
    seenUrls.push(urlStr);
    const u = new URL(urlStr);
    assert.equal(
      u.searchParams.has('startTime'),
      false,
      'Closed funding pagination MUST NOT send startTime'
    );
    assert.equal(u.searchParams.has('endTime'), true);
    const end = Number(u.searchParams.get('endTime'));
    const list =
      end >= baseTs + 8 * ONE_HOUR_MS_PIT
        ? [{ fundingRateTimestamp: String(baseTs + 8 * ONE_HOUR_MS_PIT), fundingRate: '0.0001' }]
        : [{ fundingRateTimestamp: String(baseTs), fundingRate: '-0.0002' }];
    return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const client = new BybitPublicPitClient({
    fetchFn: mockFetch,
    minRequestGapMs: 0,
    retryDelayMs: 0,
  });

  const events = await client.fetchFundingHistoryEndTimeOnly(
    'CTCUSDT',
    baseTs,
    baseTs + 16 * ONE_HOUR_MS_PIT
  );
  assert.ok(seenUrls.length >= 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].fundingRate, 0.0001);
  assert.equal(deriveCausalFundingIntervalMin(60 * 60_000), 60);
  assert.equal(deriveCausalFundingIntervalMin(120 * 60_000), 120);
  assert.equal(deriveCausalFundingIntervalMin(240 * 60_000), 240);
  assert.equal(deriveCausalFundingIntervalMin(480 * 60_000), 480);
  assert.equal(deriveCausalFundingIntervalMin(16 * 3_600_000), null, 'Data gaps > 10h must return null');
});

test('Ticket 2 Paket 1: singleOpenInterest Factor-2 guard rejects mixed-unit ratios & NULLs and builds deterministic coverage + manifest hashes', async () => {
  assert.equal(validateSingleOpenInterestFactor2('500', '1000').ok, true);
  assert.equal(validateSingleOpenInterestFactor2('500', '999.999').ok, true);
  assert.equal(validateSingleOpenInterestFactor2('0', '0.00000000').ok, true, '0/0 listing-start OI bar must pass');
  assert.equal(validateSingleOpenInterestFactor2('0', '0.00000000').unitRatio, null, '0/0 OI bar must not divide by zero');
  assert.equal(validateSingleOpenInterestFactor2('500', '0').ok, false, '>0/0 asymmetric zero OI must fail');
  assert.equal(validateSingleOpenInterestFactor2('0', '1000').ok, false, '0/>0 asymmetric zero OI must fail');
  assert.equal(validateSingleOpenInterestFactor2('500', null).ok, false, 'NULL openInterest must fail');
  assert.equal(validateSingleOpenInterestFactor2('NaN', '0').ok, false, 'NaN singleOpenInterest must fail');
  assert.equal(validateSingleOpenInterestFactor2('-1', '-2').ok, false, 'negative OI must fail');
  assert.equal(validateSingleOpenInterestFactor2('500', '500').ok, false, '1x vs 1x ratio=1.0 must fail Factor-2 guard');
  assert.equal(validateSingleOpenInterestFactor2('500', '2000').ok, false, 'ratio=4.0 must fail Factor-2 guard');
  assert.equal(validateSingleOpenInterestFactor2(null, '1000').ok, false, 'NULL singleOpenInterest must fail');

  const baseTs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const badFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        retCode: 0,
        retMsg: 'OK',
        result: {
          list: [
            { timestamp: String(baseTs), singleOpenInterest: '100', openInterest: '100' }, // bad ratio 1.0!
          ],
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );

  const client = new BybitPublicPitClient({ fetchFn: badFetch, minRequestGapMs: 0, retryDelayMs: 0 });
  await assert.rejects(
    () => client.fetchSingleOpenInterestRange('BTCUSDT', '4h', baseTs, baseTs + FOUR_HOUR_MS_PIT),
    /FACTOR2_RATIO_VIOLATION/
  );

  const store = new ResearchPitStore(':memory:');
  try {
    assert.throws(() =>
      store.upsertOiRows([
        {
          symbol: 'BTCUSDT',
          interval: '4h',
          tsMs: baseTs,
          singleOi: 100,
          rawOpenInterest: 0,
          unitRatio: null,
        },
      ])
    );
    store.upsertOiRows([
      {
        symbol: 'BTCUSDT',
        interval: '4h',
        tsMs: baseTs - FOUR_HOUR_MS_PIT,
        singleOi: 0,
        rawOpenInterest: 0,
        unitRatio: null,
      },
    ]);
    assert.throws(() =>
      store.upsertOiRows([
        {
          symbol: 'BTCUSDT',
          interval: '4h',
          tsMs: baseTs,
          singleOi: 100,
          rawOpenInterest: 100,
          unitRatio: 1.0,
        },
      ])
    );

    const rows = [];
    for (let i = 0; i < 6; i++) {
      rows.push({
        symbol: 'BTCUSDT',
        interval: '4h' as const,
        tsMs: baseTs + i * FOUR_HOUR_MS_PIT,
        singleOi: 1000 + i * 10,
        rawOpenInterest: (1000 + i * 10) * 2,
        unitRatio: 2.0,
      });
    }
    store.upsertOiRows(rows);
    const cov = store.computeOiCoverageReport(
      ['BTCUSDT'],
      '4h',
      baseTs,
      baseTs + 5 * FOUR_HOUR_MS_PIT,
      ['BTCUSDT']
    );
    assert.equal(cov.top30MinCoveragePct, 100);
    assert.equal(cov.factor2JumpCount, 0);

    const insts = [makeMeta({ symbol: 'ETHUSDT' }), makeMeta({ symbol: 'BTCUSDT' })];
    const m1 = buildVersionedManifest({
      snapshotIdPrefix: 't2',
      startMs: baseTs,
      endMs: baseTs + DAY_MS,
      universe: ['ETHUSDT', 'BTCUSDT'],
      instruments: insts,
      createdAtMs: baseTs,
    });
    const m2 = buildVersionedManifest({
      snapshotIdPrefix: 't2',
      startMs: baseTs,
      endMs: baseTs + DAY_MS,
      universe: ['BTCUSDT', 'ETHUSDT'],
      instruments: [...insts].reverse(),
      createdAtMs: baseTs,
    });
    assert.equal(m1.manifest.pit_snapshot_id, m2.manifest.pit_snapshot_id);
    assert.equal(m1.manifest.universe_hash, m2.manifest.universe_hash);
    assert.equal(m1.manifest.specs_hash, m2.manifest.specs_hash);
    store.saveManifest(m1.stored);
    assert.equal(store.getManifest(m1.manifest.pit_snapshot_id)?.universe_hash, m1.manifest.universe_hash);
  } finally {
    store.close();
  }
});

test('Ticket 2 Mini-Fix: active trading window OI coverage denominator scores 180d coin at 100% instead of ~12.3%', () => {
  const store = new ResearchPitStore(':memory:');
  try {
    const startMs = Date.UTC(2022, 11, 1, 0, 0, 0);
    const endMs = startMs + 1461 * DAY_MS; // 48M window (~1461d)
    const youngStartMs = endMs - 180 * DAY_MS; // 180d active coin
    const delistStartMs = endMs - 200 * DAY_MS;
    const delistEndMs = endMs - 20 * DAY_MS; // 180d active before delisting

    const oiYoung = [];
    for (let ts = youngStartMs; ts <= endMs; ts += FOUR_HOUR_MS_PIT) {
      oiYoung.push({
        symbol: 'NEWCOINUSDT',
        interval: '4h' as const,
        tsMs: ts,
        singleOi: 1000,
        rawOpenInterest: 2000,
        unitRatio: 2.0,
      });
    }
    store.upsertOiRows(oiYoung);

    const oiDelist = [];
    for (let ts = delistStartMs; ts <= delistEndMs; ts += FOUR_HOUR_MS_PIT) {
      oiDelist.push({
        symbol: 'OLDCOINUSDT',
        interval: '4h' as const,
        tsMs: ts,
        singleOi: 500,
        rawOpenInterest: 1000,
        unitRatio: 2.0,
      });
    }
    store.upsertOiRows(oiDelist);

    // Without active windows, denominator is the full 1461d window (~12.32%)
    const naive = store.computeOiCoverageReport(
      ['NEWCOINUSDT', 'OLDCOINUSDT'],
      '4h',
      startMs,
      endMs,
      ['NEWCOINUSDT', 'OLDCOINUSDT']
    );
    assert.ok(naive.top30MinCoveragePct < 13, `Expected naive coverage < 13%, got ${naive.top30MinCoveragePct}`);

    // With active windows [max(fromMs, firstClosedCandleMs), min(toMs, deliveryTimeMs ?? toMs)], both are 100%
    const activeWindows = new Map<string, { startMs: number; endMs: number }>([
      ['NEWCOINUSDT', { startMs: youngStartMs, endMs }],
      ['OLDCOINUSDT', { startMs: delistStartMs, endMs: delistEndMs }],
    ]);
    const active = store.computeOiCoverageReport(
      ['NEWCOINUSDT', 'OLDCOINUSDT'],
      '4h',
      startMs,
      endMs,
      ['NEWCOINUSDT', 'OLDCOINUSDT'],
      activeWindows
    );
    assert.equal(active.top30MinCoveragePct, 100);
    assert.equal(active.top30MedianCoveragePct, 100);
    assert.equal(active.factor2JumpCount, 0);
  } finally {
    store.close();
  }
});
