/**
 * Single Source of Truth for Dynamic Price Precision.
 * - `< $0.01`  -> 6 decimals
 * - `< $1`     -> 5 decimals
 * - `< $10`    -> 4 decimals
 * - `< $100`   -> 3 decimals (matches Bybit 0.001 tick on LINK/AVAX/INJ/RENDER/ETC)
 * - `>= $100`  -> 2 decimals
 */
export function getDynamicPriceDecimals(price: number | null | undefined): number {
  const absPrice = Math.abs(Number(price) || 0);
  if (absPrice > 0 && absPrice < 0.01) return 6;
  if (absPrice < 1) return 5;
  if (absPrice < 10) return 4;
  if (absPrice < 100) return 3;
  return 2;
}

export function formatDynamicPrice(
  price: number | null | undefined,
  fallback = '0.00'
): string {
  const num = Number(price);
  if (price === null || price === undefined || !Number.isFinite(num)) {
    return fallback;
  }
  return num.toFixed(getDynamicPriceDecimals(num));
}

export function formatDynamicPriceUsd(
  price: number | null | undefined,
  fallback = '—'
): string {
  const num = Number(price);
  if (price === null || price === undefined || !Number.isFinite(num) || num <= 0) {
    return fallback;
  }
  return `$${num.toFixed(getDynamicPriceDecimals(num))}`;
}
