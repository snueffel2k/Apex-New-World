import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatDynamicPrice,
  formatDynamicPriceUsd,
  getDynamicPriceDecimals,
} from '../src/shared/pricePrecision.ts';
import {
  computeManualRadarSizing,
  computePresetRiskUsd,
  decimalsForQtyStep,
  floorQtyToStep,
  parseRiskUsdInput,
} from '../src/utils/radarSizing.ts';

test('[P1-LF-10][P1-GAP-07] integer-scaled floorQtyToStep fixes IEEE-754 drift (0.3 / 0.1 === 0.3) and never rounds up', () => {
  assert.equal(decimalsForQtyStep(0.1), 1);
  assert.equal(decimalsForQtyStep(0.001), 3);
  assert.equal(decimalsForQtyStep(1e-5), 5);
  assert.equal(decimalsForQtyStep(100), 0);

  // Classic IEEE-754 trap: Math.floor(0.3 / 0.1) * 0.1 === 0.2 in naive floating point!
  assert.equal(floorQtyToStep(0.3, 0.1), 0.3);
  assert.equal(floorQtyToStep(0.6, 0.1), 0.6);
  assert.equal(floorQtyToStep(0.7, 0.1), 0.7);
  assert.equal(floorQtyToStep(0.003, 0.001), 0.003);
  assert.equal(floorQtyToStep(0.2999, 0.1), 0.2);
  assert.equal(floorQtyToStep(299.99, 100), 200);
  assert.equal(floorQtyToStep(300, 100), 300);
  assert.equal(floorQtyToStep(0, 0.1), 0);
  assert.equal(floorQtyToStep(-5, 0.1), 0);
  assert.equal(floorQtyToStep(Number.NaN, 0.1), 0);
});

test('[P1-LF-10][P1-GAP-07] $700 account presets have no $5 clamp, empty/0 input never jumps to $25, and minQty/halfQty/maxLeverage work accurately', () => {
  // 1) $700 presets: 0.5% = $3.50, 0.25% = $1.75 (NO $5 clamp!)
  assert.equal(computePresetRiskUsd(700, 0.005), 3.5);
  assert.equal(computePresetRiskUsd(700, 0.0025), 1.75);
  assert.equal(computePresetRiskUsd(333, 0.005), 1.67);

  // 2) Strict input parsing: empty, '0', negative, garbage -> null (NEVER fallback to 25!)
  assert.equal(parseRiskUsdInput(''), null);
  assert.equal(parseRiskUsdInput('   '), null);
  assert.equal(parseRiskUsdInput('0'), null);
  assert.equal(parseRiskUsdInput('-3.5'), null);
  assert.equal(parseRiskUsdInput('abc'), null);
  assert.equal(parseRiskUsdInput('3.5'), 3.5);
  assert.equal(parseRiskUsdInput('3,5'), 3.5);

  const ethSpec = { minQty: 0.01, qtyStep: 0.01, minNotionalUsd: 5.5, maxLeverage: 50 };

  // 3) Empty input yields qty=0 + invalidRiskInput=true (NOT $25 risk!)
  const emptyCalc = computeManualRadarSizing({
    entry: 2000,
    sl: 2060, // 3% SL
    riskUsdRaw: '',
    spec: ethSpec,
  });
  assert.equal(emptyCalc.invalidRiskInput, true);
  assert.equal(emptyCalc.riskUsd, 0);
  assert.equal(emptyCalc.qty, 0);
  assert.equal(emptyCalc.halfQty, 0);

  // 4) Zero input also yields qty=0 + invalidRiskInput=true
  const zeroCalc = computeManualRadarSizing({
    entry: 2000,
    sl: 2060,
    riskUsdRaw: '0',
    spec: ethSpec,
  });
  assert.equal(zeroCalc.invalidRiskInput, true);
  assert.equal(zeroCalc.qty, 0);

  // 5) $700 account at 0.25% ($1.75 risk) on high-price BTCUSDT where qty=0.001 -> halfQty=0 triggers halfQtyTooSmall!
  const btcSpec = { minQty: 0.001, qtyStep: 0.001, minNotionalUsd: 5.5, maxLeverage: 100 };
  const btcTight = computeManualRadarSizing({
    entry: 60000,
    sl: 61500, // slAbs = 1500 -> rawQty = 1.75 / 1500 = 0.001166 -> qty = 0.001, halfQty = 0
    riskUsdRaw: '1.75',
    spec: btcSpec,
  });
  assert.equal(btcTight.invalidRiskInput, false);
  assert.equal(btcTight.qty, 0.001);
  assert.equal(btcTight.halfQty, 0);
  assert.equal(btcTight.belowMinQty, false);
  assert.equal(btcTight.halfQtyTooSmall, true);

  // 6) Tiny risk below minQty triggers belowMinQty warning
  const tinyCalc = computeManualRadarSizing({
    entry: 60000,
    sl: 63000, // slAbs = 3000 -> rawQty = 1.75 / 3000 = 0.000583 -> qty = 0 < minQty(0.001)
    riskUsdRaw: '1.75',
    spec: btcSpec,
  });
  assert.equal(tinyCalc.qty, 0);
  assert.equal(tinyCalc.belowMinQty, true);

  // 7) Instrument maxLeverage cap respected (e.g. maxLeverage = 5 caps safeMaxLev <= 5 even on tight 2% SL)
  const lowLevSpec = { minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5, maxLeverage: 5 };
  const levCalc = computeManualRadarSizing({
    entry: 10,
    sl: 10.2, // 2% SL -> 65/2 = 32, global cap 10, instrument cap 5 -> 5
    riskUsdRaw: '3.5',
    spec: lowLevSpec,
  });
  assert.equal(levCalc.safeMaxLev, 5);
});

test('[P1-GAP-07] pricePrecision.ts formats dynamic decimals across all price tiers cleanly', () => {
  assert.equal(getDynamicPriceDecimals(0.00042), 6);
  assert.equal(getDynamicPriceDecimals(0.00999), 6);
  assert.equal(getDynamicPriceDecimals(0.01), 5);
  assert.equal(getDynamicPriceDecimals(0.45123), 5);
  assert.equal(getDynamicPriceDecimals(1.2345), 4);
  assert.equal(getDynamicPriceDecimals(9.9999), 4);
  assert.equal(getDynamicPriceDecimals(10), 3);
  assert.equal(getDynamicPriceDecimals(99.99), 3);
  assert.equal(getDynamicPriceDecimals(100), 2);
  assert.equal(getDynamicPriceDecimals(68420.5), 2);
  assert.equal(getDynamicPriceDecimals(0), 5);
  assert.equal(getDynamicPriceDecimals(null), 5);

  assert.equal(formatDynamicPrice(0.0012346), '0.001235');
  assert.equal(formatDynamicPrice(0.51234), '0.51234');
  assert.equal(formatDynamicPrice(4.25), '4.2500');
  assert.equal(formatDynamicPrice(18.456), '18.456');
  assert.equal(formatDynamicPrice(125.4), '125.40');
  assert.equal(formatDynamicPrice(null, 'N/A'), 'N/A');
  assert.equal(formatDynamicPrice(Number.NaN, '—'), '—');

  assert.equal(formatDynamicPriceUsd(2.3456), '$2.3456');
  assert.equal(formatDynamicPriceUsd(100), '$100.00');
  assert.equal(formatDynamicPriceUsd(0), '—');
  assert.equal(formatDynamicPriceUsd(-5), '—');
  assert.equal(formatDynamicPriceUsd(undefined), '—');
});
