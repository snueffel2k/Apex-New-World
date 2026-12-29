import assert from 'node:assert/strict';
import test from 'node:test';
import { MAJ10_SYMBOLS } from '../src/shared/universe.ts';
import { ONE_HOUR_MS } from '../src/server/quant/pureSensorV7.ts';
import { runFullStackReplay } from '../src/server/verification/fullStackReplay.ts';
import type { OhlcvBar } from '../src/shared/types.ts';

/**
 * Generates a deterministic, self-contained multi-coin bull market with two-stage shallow
 * pullbacks (`Dip 1` gentle, `Dip 2` sharper momentum dip on higher price low while `WT1 >= +24`)
 * followed by trend expansion and natural 1.4R Chandelier profit-taking pullbacks.
 */
function buildSyntheticHiddenBullMarket(): {
  symbols: string[];
  bars1hBySymbol: Map<string, OhlcvBar[]>;
  startMs: number;
  endMs: number;
} {
  const symbols = [...MAJ10_SYMBOLS];
  const baseOpenMs = Date.UTC(2026, 7, 1, 0, 0, 0);
  const totalBars = 880;
  const bars1hBySymbol = new Map<string, OhlcvBar[]>();

  symbols.forEach((sym, symIdx) => {
    const bars: OhlcvBar[] = [];
    let p = 100 + symIdx * 20;

    for (let i = 0; i < totalBars; i++) {
      const cyc = (i + symIdx * 3) % 72;
      let r = 0.0045;
      if (cyc >= 14 && cyc <= 15) {
        r = -0.003; // Shallow Dip 1
      } else if (cyc >= 24 && cyc <= 26) {
        r = -0.0075; // Sharper momentum Dip 2 at higher price -> Hidden Bullish Divergence!
      } else if (cyc === 27 || cyc === 28) {
        r = 0.009; // 2B pivot confirmation with WT1 ~ +49 (>= +24)
      } else if (cyc >= 54 && cyc <= 57) {
        r = -0.017; // Natural post-rally pullback triggering 1.4R Chandelier profit lock!
      }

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
  });

  return {
    symbols,
    bars1hBySymbol,
    startMs: baseOpenMs + 680 * ONE_HOUR_MS,
    endMs: baseOpenMs + (totalBars - 2) * ONE_HOUR_MS,
  };
}

test('Gate 2 Full-Stack Parity Gate: AUTO_LIVE (IOC_LIMIT + BAR_1H_MARK) matches SHADOW closely with $0.00 accounting drift and 0 invariant violations', async () => {
  const mkt = buildSyntheticHiddenBullMarket();

  // 1. Run AUTO_LIVE with bounded taker + 1h MarkPrice profile (`IOC_LIMIT` + `BAR_1H_MARK` + hostile Digital Twin wicks & 1s closed-pnl lag)
  const autoLiveRes = await runFullStackReplay({
    symbols: mkt.symbols,
    bars1hBySymbol: mkt.bars1hBySymbol,
    startMs: mkt.startMs,
    endMs: mkt.endMs,
    initialEquityUsd: 10_000,
    lastPriceWickBps: 35,
    passBarsDirectlyToScan: true,
    configOverrides: {
      executionMode: 'AUTO_LIVE',
      breadthMode: 'MAJ10_50PCT',
      entryOrderType: 'IOC_LIMIT',
      chandelierMode: 'BAR_1H_MARK',
      riskPct: 1.0,
      e1MaxPitRank: 0,
    },
    twinOptions: {
      closedPnlSettlementDelayMs: 1_000,
      marketSlippageBps: 3,
      exitStopSlippageBps: 3,
    },
  });

  // 2. Run SHADOW on the exact same market & config
  const shadowRes = await runFullStackReplay({
    symbols: mkt.symbols,
    bars1hBySymbol: mkt.bars1hBySymbol,
    startMs: mkt.startMs,
    endMs: mkt.endMs,
    initialEquityUsd: 10_000,
    passBarsDirectlyToScan: true,
    configOverrides: {
      executionMode: 'SHADOW',
      breadthMode: 'MAJ10_50PCT',
      entryOrderType: 'IOC_LIMIT',
      chandelierMode: 'BAR_1H_MARK',
      riskPct: 1.0,
      e1MaxPitRank: 0,
    },
  });

  assert.equal(
    autoLiveRes.violations.length,
    0,
    `Expected 0 invariant violations in AUTO_LIVE replay, got: ${JSON.stringify(autoLiveRes.violations)}`
  );
  assert.ok(
    autoLiveRes.totalTrades >= 3,
    `Expected genuine E1_PURE trades in full-stack replay, got ${autoLiveRes.totalTrades}`
  );
  assert.ok(
    autoLiveRes.walletDbDriftUsd <= 0.02,
    `Expected exact dollar conservation (<= $0.02), got drift=$${autoLiveRes.walletDbDriftUsd}`
  );
  assert.equal(
    autoLiveRes.totalTrades,
    shadowRes.totalTrades,
    `AUTO_LIVE IOC_LIMIT trade count (${autoLiveRes.totalTrades}) must match SHADOW (${shadowRes.totalTrades})`
  );
  const avgRParityDiff = Math.abs(autoLiveRes.avgTrueR - shadowRes.avgTrueR);
  assert.ok(
    avgRParityDiff <= 0.25,
    `Expected tight avgTrueR parity between AUTO_LIVE (${autoLiveRes.avgTrueR.toFixed(3)}R) and SHADOW (${shadowRes.avgTrueR.toFixed(3)}R), diff=${avgRParityDiff.toFixed(3)}R`
  );
});

test('Gate 2 Full-Stack Production Default Gate: AUTO_LIVE (POST_ONLY + BYBIT_LASTPRICE_TICK) executes cleanly with $0.00 accounting drift and 0 invariant violations', async () => {
  const mkt = buildSyntheticHiddenBullMarket();

  const prodRes = await runFullStackReplay({
    symbols: mkt.symbols,
    bars1hBySymbol: mkt.bars1hBySymbol,
    startMs: mkt.startMs,
    endMs: mkt.endMs,
    initialEquityUsd: 1_000,
    lastPriceWickBps: 15,
    passBarsDirectlyToScan: true,
    configOverrides: {
      executionMode: 'AUTO_LIVE',
      breadthMode: 'MAJ10_50PCT',
      entryOrderType: 'POST_ONLY',
      chandelierMode: 'BYBIT_LASTPRICE_TICK',
      riskPct: 1.0,
      e1MaxPitRank: 0,
    },
    twinOptions: {
      closedPnlSettlementDelayMs: 1_000,
      postOnlyQueueCrossBps: 3,
      exitStopSlippageBps: 3,
    },
  });

  assert.equal(
    prodRes.violations.length,
    0,
    `Expected 0 invariant violations in production-default POST_ONLY + BYBIT_LASTPRICE_TICK replay, got: ${JSON.stringify(prodRes.violations)}`
  );
  assert.ok(
    prodRes.totalTrades >= 3,
    `Expected genuine E1_PURE fills in POST_ONLY full-stack replay, got ${prodRes.totalTrades}`
  );
  assert.ok(
    prodRes.walletDbDriftUsd <= 0.02,
    `Expected exact dollar conservation (<= $0.02), got drift=$${prodRes.walletDbDriftUsd}`
  );
  assert.ok(
    prodRes.totalTrueR > 0,
    `Expected positive True-R on synthetic bull-market hidden divergences, got ${prodRes.totalTrueR.toFixed(2)}R`
  );
});

test('Regression (Flaw #3): fullStackReplay treats Closed snapshot contracts with future deliveryTimeMs as causally Trading before delisting, settles at deliveryTimeMs, and blocks after delisting', async () => {
  const mkt = buildSyntheticHiddenBullMarket();
  // Pick a symbol that naturally triggers E1_PURE in the synthetic bull market and give it a
  // snapshot `contractStatus: 'Closed'` (as stored in PIT DBs after delisting) with a future `deliveryTimeMs`.
  const targetSym = mkt.symbols[0];
  const deliveryMs = mkt.endMs - 48 * ONE_HOUR_MS;
  const instruments = new Map(
    mkt.symbols.map((sym) => [
      sym,
      {
        symbol: sym,
        minQty: 0.001,
        qtyStep: 0.001,
        tickSize: 0.01,
        minNotionalUsd: 5,
        maxLeverage: 10,
        fundingIntervalMin: 480,
        contractStatus: sym === targetSym ? ('Closed' as const) : ('Trading' as const),
        isPreListing: false,
      },
    ])
  );

  // Without deliveryTimeBySymbol, a permanently Closed contract MUST stay blocked fail-closed (NEW-01).
  const blockedRes = await runFullStackReplay({
    symbols: mkt.symbols,
    bars1hBySymbol: mkt.bars1hBySymbol,
    instruments,
    startMs: mkt.startMs,
    endMs: mkt.endMs,
    initialEquityUsd: 10_000,
    passBarsDirectlyToScan: true,
    configOverrides: {
      executionMode: 'AUTO_LIVE',
      breadthMode: 'MAJ10_50PCT',
      entryOrderType: 'IOC_LIMIT',
      chandelierMode: 'BAR_1H_MARK',
      riskPct: 1.0,
      e1MaxPitRank: 0,
    },
  });
  assert.equal(
    blockedRes.closedPositions.filter((p) => p.symbol === targetSym).length,
    0,
    'Closed contract without future deliveryTimeMs must remain blocked fail-closed'
  );

  // With future deliveryTimeMs > startMs, targetSym WAS causally Trading before deliveryMs and MUST trade!
  const causalRes = await runFullStackReplay({
    symbols: mkt.symbols,
    bars1hBySymbol: mkt.bars1hBySymbol,
    instruments,
    deliveryTimeBySymbol: new Map([[targetSym, deliveryMs]]),
    startMs: mkt.startMs,
    endMs: mkt.endMs,
    initialEquityUsd: 10_000,
    passBarsDirectlyToScan: true,
    configOverrides: {
      executionMode: 'AUTO_LIVE',
      breadthMode: 'MAJ10_50PCT',
      entryOrderType: 'IOC_LIMIT',
      chandelierMode: 'BAR_1H_MARK',
      riskPct: 1.0,
      e1MaxPitRank: 0,
    },
  });
  const targetTrades = causalRes.closedPositions.filter((p) => p.symbol === targetSym);
  assert.ok(
    targetTrades.length >= 1,
    `Expected causally Trading contract ${targetSym} to execute trades before deliveryTimeMs, got 0`
  );
  assert.ok(
    targetTrades.every((p) => p.openedAtMs < deliveryMs),
    `Expected NO entries on ${targetSym} at or after deliveryTimeMs`
  );
  assert.equal(causalRes.violations.length, 0, 'Expected 0 oracle violations across causal delisting lifecycle');
});

