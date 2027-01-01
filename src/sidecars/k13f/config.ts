import type { K13fConfig, K13fMode } from './types.ts';

const PLACEHOLDER_RE =
  /^(?:|YOUR[_-].*|REPLACE[_-].*|PLACEHOLDER.*|CHANGE[_-]?ME.*|DUMMY.*|SAMPLE.*)$/i;

export function isConfiguredCredential(value: string | undefined): boolean {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return false;
  return !PLACEHOLDER_RE.test(trimmed);
}

export function parseK13fMode(raw: string | undefined): K13fMode {
  const normalized = (raw ?? 'SHADOW').trim().toUpperCase();
  if (normalized === '' || normalized === 'SHADOW') return 'SHADOW';
  if (normalized === 'DEMO_LIVE') return 'DEMO_LIVE';
  if (normalized === 'LIVE') return 'LIVE';
  throw new Error(
    `K13F_MODE fail-closed: unsupported value "${raw}". Must be one of SHADOW | DEMO_LIVE | LIVE.`
  );
}

export function resolveDefaultBybitBaseUrl(mode: K13fMode): string {
  if (mode === 'DEMO_LIVE') {
    return 'https://api-demo.bybit.com';
  }
  return 'https://api.bybit.com';
}

function parseFinitePositive(
  raw: string | undefined,
  fallback: number,
  name: string,
  minValue: number,
  maxValue: number
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < minValue || parsed > maxValue) {
    throw new Error(
      `K13-F config fail-closed: ${name}="${raw}" must be a finite number in [${minValue}, ${maxValue}].`
    );
  }
  return parsed;
}

function normalizeSpotSymbol(raw: string | undefined, fallback: string, name: string): string {
  const sym = (raw ?? fallback).trim().toUpperCase();
  if (!/^[A-Z0-9]{2,20}USDT$/.test(sym)) {
    throw new Error(
      `K13-F config fail-closed: ${name}="${sym}" must be a valid USDT spot pair (e.g. BTCUSDT, XAUTUSDT).`
    );
  }
  return sym;
}

/**
 * Loads and fail-closed validates K13-F Spot Sidecar configuration from environment variables.
 *
 * Security & Isolation Invariants:
 * - Default mode is strictly `SHADOW` (guaranteed 0 orders).
 * - `LIVE` requires BOTH `K13F_MODE=LIVE` AND `K13F_CONFIRM_LIVE=YES` (exact double opt-in).
 * - Dedicated Spot-Only credentials (`K13F_BYBIT_API_KEY`, `K13F_BYBIT_API_SECRET`) are mandatory
 *   for `DEMO_LIVE` and `LIVE`. Fallback to `BYBIT_API_KEY`/`BYBIT_API_SECRET` is permitted
 *   EXCLUSIVELY in `SHADOW` mode for read-only UTA inspection.
 */
export function loadK13fConfig(
  env: Record<string, string | undefined> = process.env
): K13fConfig {
  const mode = parseK13fMode(env.K13F_MODE);
  const confirmLive = (env.K13F_CONFIRM_LIVE ?? '').trim() === 'YES';

  if (mode === 'LIVE' && !confirmLive) {
    throw new Error(
      'K13-F LIVE fail-closed: K13F_MODE=LIVE requires explicit double opt-in K13F_CONFIRM_LIVE=YES.'
    );
  }

  const btcSymbol = normalizeSpotSymbol(env.K13F_BTC_SYMBOL, 'BTCUSDT', 'K13F_BTC_SYMBOL');
  const goldSymbol = normalizeSpotSymbol(env.K13F_GOLD_SYMBOL, 'XAUTUSDT', 'K13F_GOLD_SYMBOL');
  if (btcSymbol === goldSymbol) {
    throw new Error(
      `K13-F config fail-closed: K13F_BTC_SYMBOL and K13F_GOLD_SYMBOL must be distinct (both "${btcSymbol}").`
    );
  }

  const dedicatedKey = (env.K13F_BYBIT_API_KEY ?? '').trim();
  const dedicatedSecret = (env.K13F_BYBIT_API_SECRET ?? '').trim();
  const hasDedicatedCreds =
    isConfiguredCredential(dedicatedKey) && isConfiguredCredential(dedicatedSecret);

  let bybitApiKey = '';
  let bybitApiSecret = '';
  let usingShadowReadOnlyFallbackKey = false;

  if (hasDedicatedCreds) {
    bybitApiKey = dedicatedKey;
    bybitApiSecret = dedicatedSecret;
  } else if (mode === 'SHADOW') {
    const fallbackKey = (env.BYBIT_API_KEY ?? '').trim();
    const fallbackSecret = (env.BYBIT_API_SECRET ?? '').trim();
    if (isConfiguredCredential(fallbackKey) && isConfiguredCredential(fallbackSecret)) {
      bybitApiKey = fallbackKey;
      bybitApiSecret = fallbackSecret;
      usingShadowReadOnlyFallbackKey = true;
    }
  } else {
    throw new Error(
      `K13-F ${mode} fail-closed: dedicated Spot-Only credentials K13F_BYBIT_API_KEY and K13F_BYBIT_API_SECRET are required (fallback to BYBIT_API_KEY is forbidden outside SHADOW mode).`
    );
  }

  const customBaseUrl = (env.K13F_BYBIT_BASE_URL ?? '').trim().replace(/\/+$/, '');
  const bybitBaseUrl = customBaseUrl || resolveDefaultBybitBaseUrl(mode);
  if (!/^https?:\/\/.+/.test(bybitBaseUrl)) {
    throw new Error(`K13-F config fail-closed: invalid K13F_BYBIT_BASE_URL="${bybitBaseUrl}".`);
  }

  const minFreeUsdtPct = parseFinitePositive(
    env.K13F_MIN_FREE_USDT_PCT,
    35,
    'K13F_MIN_FREE_USDT_PCT',
    0,
    95
  );
  const globalPerpSlots = Math.round(
    parseFinitePositive(env.K13F_GLOBAL_PERP_SLOTS, 5, 'K13F_GLOBAL_PERP_SLOTS', 0, 20)
  );
  const perpRiskPct = parseFinitePositive(env.K13F_PERP_RISK_PCT, 0.5, 'K13F_PERP_RISK_PCT', 0.1, 2.0);
  const shadowEquityUsd = parseFinitePositive(
    env.K13F_SHADOW_EQUITY_USD,
    700,
    'K13F_SHADOW_EQUITY_USD',
    10,
    10_000_000
  );
  const catchUpWindowMinutes = Math.round(
    parseFinitePositive(env.K13F_CATCHUP_WINDOW_MIN, 60, 'K13F_CATCHUP_WINDOW_MIN', 0, 720)
  );

  const sqliteDbPath = (env.K13F_SQLITE_DB_PATH ?? 'data/k13f_sidecar.sqlite').trim() || 'data/k13f_sidecar.sqlite';
  const statusJsonPath = (env.K13F_STATUS_JSON_PATH ?? 'data/k13f_status.json').trim() || 'data/k13f_status.json';

  const ntfyTopic = (env.K13F_NTFY_TOPIC ?? env.NTFY_TOPIC ?? '').trim();
  const ntfyBaseUrl = (env.K13F_NTFY_BASE_URL ?? env.NTFY_BASE_URL ?? 'https://ntfy.sh')
    .trim()
    .replace(/\/+$/, '');
  const webhookUrl = (env.K13F_WEBHOOK_URL ?? '').trim();

  return {
    mode,
    confirmLive,
    btcSymbol,
    goldSymbol,
    bybitBaseUrl,
    bybitApiKey,
    bybitApiSecret,
    usingShadowReadOnlyFallbackKey,
    sqliteDbPath,
    statusJsonPath,
    minFreeUsdtPct,
    globalPerpSlots,
    perpRiskPct,
    shadowEquityUsd,
    ntfyTopic,
    ntfyBaseUrl,
    webhookUrl,
    catchUpWindowMinutes,
  };
}
