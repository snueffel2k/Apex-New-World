import type { BybitInstrumentSpec } from '../../shared/types.ts';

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
 * Fallback Bybit Linear Perpetual minimum lot size / step / notional specs.
 * Uses $5.50 conservative min-notional buffer above Bybit's $5.00 hard floor.
 */
export const BYBIT_INSTRUMENT_MIN_SPECS: Readonly<Record<string, BybitInstrumentSpec>> = {
  BTCUSDT: { symbol: 'BTCUSDT', minQty: 0.001, qtyStep: 0.001, minNotionalUsd: 5.5 },
  ETHUSDT: { symbol: 'ETHUSDT', minQty: 0.01, qtyStep: 0.01, minNotionalUsd: 5.5 },
  SOLUSDT: { symbol: 'SOLUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  XRPUSDT: { symbol: 'XRPUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  BNBUSDT: { symbol: 'BNBUSDT', minQty: 0.01, qtyStep: 0.01, minNotionalUsd: 5.5 },
  DOGEUSDT: { symbol: 'DOGEUSDT', minQty: 1, qtyStep: 1, minNotionalUsd: 5.5 },
  ADAUSDT: { symbol: 'ADAUSDT', minQty: 1, qtyStep: 1, minNotionalUsd: 5.5 },
  AVAXUSDT: { symbol: 'AVAXUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  LTCUSDT: { symbol: 'LTCUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  BCHUSDT: { symbol: 'BCHUSDT', minQty: 0.01, qtyStep: 0.01, minNotionalUsd: 5.5 },
  TRXUSDT: { symbol: 'TRXUSDT', minQty: 1, qtyStep: 1, minNotionalUsd: 5.5 },
  LINKUSDT: { symbol: 'LINKUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  DOTUSDT: { symbol: 'DOTUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  ATOMUSDT: { symbol: 'ATOMUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  SUIUSDT: { symbol: 'SUIUSDT', minQty: 10, qtyStep: 10, minNotionalUsd: 5.5 },
  APTUSDT: { symbol: 'APTUSDT', minQty: 0.01, qtyStep: 0.01, minNotionalUsd: 5.5 },
  NEARUSDT: { symbol: 'NEARUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  ARBUSDT: { symbol: 'ARBUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  OPUSDT: { symbol: 'OPUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  ICPUSDT: { symbol: 'ICPUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  FILUSDT: { symbol: 'FILUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  ETCUSDT: { symbol: 'ETCUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  XLMUSDT: { symbol: 'XLMUSDT', minQty: 1, qtyStep: 1, minNotionalUsd: 5.5 },
  HBARUSDT: { symbol: 'HBARUSDT', minQty: 1, qtyStep: 1, minNotionalUsd: 5.5 },
  ALGOUSDT: { symbol: 'ALGOUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  STXUSDT: { symbol: 'STXUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  UNIUSDT: { symbol: 'UNIUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  AAVEUSDT: { symbol: 'AAVEUSDT', minQty: 0.01, qtyStep: 0.01, minNotionalUsd: 5.5 },
  INJUSDT: { symbol: 'INJUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  RENDERUSDT: { symbol: 'RENDERUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  TIAUSDT: { symbol: 'TIAUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  SEIUSDT: { symbol: 'SEIUSDT', minQty: 1, qtyStep: 1, minNotionalUsd: 5.5 },
  WLDUSDT: { symbol: 'WLDUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  RUNEUSDT: { symbol: 'RUNEUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  SNXUSDT: { symbol: 'SNXUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  CRVUSDT: { symbol: 'CRVUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  LDOUSDT: { symbol: 'LDOUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  DYDXUSDT: { symbol: 'DYDXUSDT', minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 },
  PYTHUSDT: { symbol: 'PYTHUSDT', minQty: 1, qtyStep: 1, minNotionalUsd: 5.5 },
  '1000PEPEUSDT': { symbol: '1000PEPEUSDT', minQty: 100, qtyStep: 100, minNotionalUsd: 5.5 },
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
  return { symbol: norm, minQty: 0.1, qtyStep: 0.1, minNotionalUsd: 5.5 };
}
