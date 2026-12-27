import type { BybitInstrumentSpec } from './types.ts';

export const BYBIT_BTC_ANCHOR_SYMBOL = 'BTCUSDT';

/**
 * Objective Top-40 liquid Bybit Linear USDT Perpetuals listed on Bybit <= 2024-06.
 * Zero hindsight cherry-picking; matches BYBIT_OBJECTIVE_TOP40_UNIVERSE bit-for-bit.
 */
export const APEX_V7_UNIVERSE: readonly string[] = [
  // Majors & Core L1 (14)
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'XRPUSDT',
  'BNBUSDT',
  'DOGEUSDT',
  'ADAUSDT',
  'AVAXUSDT',
  'LTCUSDT',
  'BCHUSDT',
  'TRXUSDT',
  'LINKUSDT',
  'DOTUSDT',
  'ATOMUSDT',
  // L1 / L2 / Infrastructure (12)
  'SUIUSDT',
  'APTUSDT',
  'NEARUSDT',
  'ARBUSDT',
  'OPUSDT',
  'ICPUSDT',
  'FILUSDT',
  'ETCUSDT',
  'XLMUSDT',
  'HBARUSDT',
  'ALGOUSDT',
  'STXUSDT',
  // DeFi / AI / Liquid Mid-Caps (14)
  'UNIUSDT',
  'AAVEUSDT',
  'INJUSDT',
  'RENDERUSDT',
  'TIAUSDT',
  'SEIUSDT',
  'WLDUSDT',
  'RUNEUSDT',
  'SNXUSDT',
  'CRVUSDT',
  'LDOUSDT',
  'DYDXUSDT',
  'PYTHUSDT',
  '1000PEPEUSDT',
] as const;

/**
 * 10 Pre-2021 Liquid Majors (0 Survivorship Bias).
 */
export const MAJ10_SYMBOLS: readonly string[] = [
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'XRPUSDT',
  'DOGEUSDT',
  'ADAUSDT',
  'LINKUSDT',
  'AVAXUSDT',
  'LTCUSDT',
  'DOTUSDT',
] as const;

export const MAJ10_SYMBOL_SET: ReadonlySet<string> = new Set(MAJ10_SYMBOLS);

/**
 * Fallback Bybit Linear Perpetual minimum lot size / step / tick / leverage / notional specs.
 * Uses $5.50 conservative min-notional buffer above Bybit's $5.00 hard floor.
 * Refreshed live on boot via batch `client.getInstrumentsInfo()`.
 */
export const BYBIT_INSTRUMENT_MIN_SPECS: Readonly<Record<string, BybitInstrumentSpec>> = {
  BTCUSDT: { symbol: 'BTCUSDT', minQty: 0.001, qtyStep: 0.001, tickSize: 0.1, minNotionalUsd: 5.5, maxLeverage: 100 },
  ETHUSDT: { symbol: 'ETHUSDT', minQty: 0.01, qtyStep: 0.01, tickSize: 0.01, minNotionalUsd: 5.5, maxLeverage: 100 },
  SOLUSDT: { symbol: 'SOLUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.01, minNotionalUsd: 5.5, maxLeverage: 100 },
  XRPUSDT: { symbol: 'XRPUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.0001, minNotionalUsd: 5.5, maxLeverage: 75 },
  BNBUSDT: { symbol: 'BNBUSDT', minQty: 0.01, qtyStep: 0.01, tickSize: 0.01, minNotionalUsd: 5.5, maxLeverage: 75 },
  DOGEUSDT: { symbol: 'DOGEUSDT', minQty: 1, qtyStep: 1, tickSize: 0.00001, minNotionalUsd: 5.5, maxLeverage: 75 },
  ADAUSDT: { symbol: 'ADAUSDT', minQty: 1, qtyStep: 1, tickSize: 0.0001, minNotionalUsd: 5.5, maxLeverage: 75 },
  AVAXUSDT: { symbol: 'AVAXUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.001, minNotionalUsd: 5.5, maxLeverage: 50 },
  LTCUSDT: { symbol: 'LTCUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.01, minNotionalUsd: 5.5, maxLeverage: 75 },
  BCHUSDT: { symbol: 'BCHUSDT', minQty: 0.01, qtyStep: 0.01, tickSize: 0.01, minNotionalUsd: 5.5, maxLeverage: 75 },
  TRXUSDT: { symbol: 'TRXUSDT', minQty: 1, qtyStep: 1, tickSize: 0.00001, minNotionalUsd: 5.5, maxLeverage: 50 },
  LINKUSDT: { symbol: 'LINKUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.001, minNotionalUsd: 5.5, maxLeverage: 50 },
  DOTUSDT: { symbol: 'DOTUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.001, minNotionalUsd: 5.5, maxLeverage: 50 },
  ATOMUSDT: { symbol: 'ATOMUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.001, minNotionalUsd: 5.5, maxLeverage: 50 },
  // Live-verified Bybit V5 spec: minOrderQty=10, qtyStep=10, tickSize=0.0001
  SUIUSDT: { symbol: 'SUIUSDT', minQty: 10, qtyStep: 10, tickSize: 0.0001, minNotionalUsd: 5.5, maxLeverage: 50 },
  APTUSDT: { symbol: 'APTUSDT', minQty: 0.01, qtyStep: 0.01, tickSize: 0.001, minNotionalUsd: 5.5, maxLeverage: 50 },
  NEARUSDT: { symbol: 'NEARUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.001, minNotionalUsd: 5.5, maxLeverage: 50 },
  ARBUSDT: { symbol: 'ARBUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.0001, minNotionalUsd: 5.5, maxLeverage: 50 },
  OPUSDT: { symbol: 'OPUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.0001, minNotionalUsd: 5.5, maxLeverage: 50 },
  ICPUSDT: { symbol: 'ICPUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.001, minNotionalUsd: 5.5, maxLeverage: 50 },
  FILUSDT: { symbol: 'FILUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.001, minNotionalUsd: 5.5, maxLeverage: 50 },
  ETCUSDT: { symbol: 'ETCUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.005, minNotionalUsd: 5.5, maxLeverage: 50 },
  XLMUSDT: { symbol: 'XLMUSDT', minQty: 1, qtyStep: 1, tickSize: 0.00001, minNotionalUsd: 5.5, maxLeverage: 50 },
  HBARUSDT: { symbol: 'HBARUSDT', minQty: 1, qtyStep: 1, tickSize: 0.00001, minNotionalUsd: 5.5, maxLeverage: 50 },
  ALGOUSDT: { symbol: 'ALGOUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.0001, minNotionalUsd: 5.5, maxLeverage: 50 },
  STXUSDT: { symbol: 'STXUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.0001, minNotionalUsd: 5.5, maxLeverage: 50 },
  UNIUSDT: { symbol: 'UNIUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.001, minNotionalUsd: 5.5, maxLeverage: 50 },
  AAVEUSDT: { symbol: 'AAVEUSDT', minQty: 0.01, qtyStep: 0.01, tickSize: 0.01, minNotionalUsd: 5.5, maxLeverage: 50 },
  INJUSDT: { symbol: 'INJUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.001, minNotionalUsd: 5.5, maxLeverage: 50 },
  RENDERUSDT: { symbol: 'RENDERUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.001, minNotionalUsd: 5.5, maxLeverage: 50 },
  TIAUSDT: { symbol: 'TIAUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.0001, minNotionalUsd: 5.5, maxLeverage: 50 },
  SEIUSDT: { symbol: 'SEIUSDT', minQty: 1, qtyStep: 1, tickSize: 0.0001, minNotionalUsd: 5.5, maxLeverage: 50 },
  WLDUSDT: { symbol: 'WLDUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.0001, minNotionalUsd: 5.5, maxLeverage: 50 },
  RUNEUSDT: { symbol: 'RUNEUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.001, minNotionalUsd: 5.5, maxLeverage: 25 },
  SNXUSDT: { symbol: 'SNXUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.001, minNotionalUsd: 5.5, maxLeverage: 25 },
  CRVUSDT: { symbol: 'CRVUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.0001, minNotionalUsd: 5.5, maxLeverage: 50 },
  LDOUSDT: { symbol: 'LDOUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.0001, minNotionalUsd: 5.5, maxLeverage: 50 },
  DYDXUSDT: { symbol: 'DYDXUSDT', minQty: 0.1, qtyStep: 0.1, tickSize: 0.0001, minNotionalUsd: 5.5, maxLeverage: 25 },
  PYTHUSDT: { symbol: 'PYTHUSDT', minQty: 1, qtyStep: 1, tickSize: 0.0001, minNotionalUsd: 5.5, maxLeverage: 50 },
  '1000PEPEUSDT': { symbol: '1000PEPEUSDT', minQty: 100, qtyStep: 100, tickSize: 0.000001, minNotionalUsd: 5.5, maxLeverage: 50 },
};

export function normalizeBybitSymbol(symbol: string): string {
  const cleaned = String(symbol || '')
    .toUpperCase()
    .replace(/\.P$/i, '')
    .replace(/[^A-Z0-9]/g, '');
  if (!cleaned) return '';
  return cleaned.endsWith('USDT') ? cleaned : `${cleaned}USDT`;
}

export function getInstrumentMinSpec(
  symbol: string,
  overrides?: ReadonlyMap<string, BybitInstrumentSpec>
): BybitInstrumentSpec {
  const norm = normalizeBybitSymbol(symbol);
  const ov = overrides?.get(norm);
  if (ov) return ov;
  const known = BYBIT_INSTRUMENT_MIN_SPECS[norm];
  if (known) return known;
  return { symbol: norm, minQty: 0.1, qtyStep: 0.1, tickSize: 0.0001, minNotionalUsd: 5.5, maxLeverage: 10 };
}
