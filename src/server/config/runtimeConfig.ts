import type { BreadthMode, ExecutionMode, RuntimeConfig } from '../../shared/types.ts';

export const DEFAULT_RUNTIME_CONFIG: RuntimeConfig = {
  executionMode: 'SHADOW',
  allowDevLiveTrading: false,
  riskPct: 1.0,
  maxRiskPct: 2.5,
  breadthMode: 'ALL40_40PCT',
  maxOpenSlots: 3,
  maxSameDir: 2,
  limitTtlMs: 45 * 60_000,
  timeStopHours: 140,
  trailR: 1.4,
  activationR: 0.4,
  rolling24hLossCapR: -4.0,
  maxEquityDdPct: 25.0,
  htfSuperTrendFactor: 2.5,
  htfSuperTrendAtrPeriod: 10,
  htfAdxThreshold: 20.0,
  wt1Threshold: 24.0,
  shadowEquityUsd: 10_000,
  bybitTestnet: true,
};

export function clampRiskPct(riskPct: number, maxRiskPct = DEFAULT_RUNTIME_CONFIG.maxRiskPct): number {
  if (!Number.isFinite(riskPct) || riskPct <= 0) return DEFAULT_RUNTIME_CONFIG.riskPct;
  return Math.max(0.1, Math.min(maxRiskPct, riskPct));
}

function parseBooleanEnv(val: string | undefined, fallback: boolean): boolean {
  if (val === undefined) return fallback;
  const norm = val.trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes') return true;
  if (norm === 'false' || norm === '0' || norm === 'no') return false;
  return fallback;
}

function parseNumberEnv(val: string | undefined, fallback: number): number {
  if (val === undefined || val.trim() === '') return fallback;
  const parsed = Number(val);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadRuntimeConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): RuntimeConfig {
  const rawMode = env.EXECUTION_MODE?.trim().toUpperCase();
  const executionMode: ExecutionMode = rawMode === 'AUTO_LIVE' ? 'AUTO_LIVE' : 'SHADOW';
  const allowDevLiveTrading = parseBooleanEnv(env.ALLOW_DEV_LIVE_TRADING, false);

  const rawBreadth = env.BREADTH_MODE?.trim().toUpperCase();
  const breadthMode: BreadthMode = rawBreadth === 'MAJ10_50PCT' ? 'MAJ10_50PCT' : 'ALL40_40PCT';

  const maxRiskPct = DEFAULT_RUNTIME_CONFIG.maxRiskPct;
  const riskPct = clampRiskPct(parseNumberEnv(env.RISK_PCT, DEFAULT_RUNTIME_CONFIG.riskPct), maxRiskPct);

  const shadowEquityUsd = Math.max(
    100,
    parseNumberEnv(env.SHADOW_EQUITY_USD, DEFAULT_RUNTIME_CONFIG.shadowEquityUsd)
  );

  const htfSuperTrendFactor = parseNumberEnv(
    env.HTF_SUPERTREND_FACTOR,
    DEFAULT_RUNTIME_CONFIG.htfSuperTrendFactor
  );
  const htfAdxThreshold = parseNumberEnv(
    env.HTF_ADX_THRESHOLD,
    DEFAULT_RUNTIME_CONFIG.htfAdxThreshold
  );

  return {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode: allowDevLiveTrading || executionMode === 'SHADOW' ? executionMode : 'SHADOW',
    allowDevLiveTrading,
    riskPct,
    breadthMode,
    shadowEquityUsd,
    htfSuperTrendFactor: htfSuperTrendFactor > 0 ? htfSuperTrendFactor : 2.5,
    htfAdxThreshold: htfAdxThreshold >= 0 ? htfAdxThreshold : 20.0,
    bybitTestnet: parseBooleanEnv(env.BYBIT_TESTNET, DEFAULT_RUNTIME_CONFIG.bybitTestnet),
  };
}
