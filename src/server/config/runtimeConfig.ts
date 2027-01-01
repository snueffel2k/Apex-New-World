import type {
  BreadthMode,
  BybitEnvironment,
  ChandelierMode,
  CppiMode,
  EntryOrderType,
  ExecutionMode,
  RuntimeConfig,
  SleeveId,
} from '../../shared/types.ts';

/**
 * Resolves the effective EntryOrderType for a sleeve.
 * Explicit per-sleeve overrides (`e1EntryOrderType`, `s4bEntryOrderType`) take precedence;
 * otherwise falls back to legacy global `config.entryOrderType` so existing configs/tests stay intact.
 */
export function resolveSleeveEntryOrderType(
  sleeve: SleeveId | undefined,
  config: Pick<RuntimeConfig, 'entryOrderType' | 'e1EntryOrderType' | 's4bEntryOrderType'>
): EntryOrderType {
  if (sleeve === 'S4B_XSEC') {
    return config.s4bEntryOrderType ?? config.entryOrderType;
  }
  return config.e1EntryOrderType ?? config.entryOrderType;
}

export const DEFAULT_RUNTIME_CONFIG: RuntimeConfig = {
  executionMode: 'SHADOW',
  allowDevLiveTrading: false,
  liveExecutionPermitted: false,
  entryOrderType: 'POST_ONLY',
  maxEntrySlippageBps: 15,
  chandelierMode: 'BAR_1H_MARK',
  riskPct: 0.5,
  s4bRiskPct: 0.5,
  maxRiskPct: 2.5,
  breadthMode: 'ALL40_40PCT',
  s4bEnabled: true,
  s4bAllowLong: false,
  e1MaxPitRank: 15,
  s4bRebalanceUtcHour: 0,
  maxOpenSlots: 5,
  maxSameDir: 3,
  e1MaxSlots: 3,
  e1MaxSameDir: 2,
  s4bMaxSlots: 2,
  s4bMaxSameDir: 2,
  limitTtlMs: 45 * 60_000,
  s4bLimitTtlMs: 60 * 60_000,
  timeStopHours: 140,
  s4bTimeStopHours: 120,
  trailR: 1.4,
  activationR: 0.4,
  s4bTrailR: 1.6,
  s4bActivationR: 0.6,
  inverseVolEnabled: false,
  cppiMode: 'OFF',
  e1AdverseFundingVetoBps: 2.0,
  s4bMaxSlPct: 4.5,
  rolling24hLossCapR: -4.0,
  maxEquityDdPct: 25.0,
  htfSuperTrendFactor: 2.5,
  htfSuperTrendAtrPeriod: 10,
  htfAdxThreshold: 20.0,
  wt1Threshold: 24.0,
  hourlyScanDelaySec: 25,
  shadowEquityUsd: 10_000,
  bybitTestnet: true,
  bybitEnvironment: 'TESTNET',
  s4bRolloverEnabled: true,
  dynamicFundingSqueezeVetoEnabled: true,
  pitUniverseRotationEnabled: true,
  s4bPriorityAt00Utc: true,
  useUtaTotalEquity: false,
};

export function clampRiskPct(riskPct: number, maxRiskPct = DEFAULT_RUNTIME_CONFIG.maxRiskPct): number {
  if (!Number.isFinite(riskPct) || riskPct <= 0) return DEFAULT_RUNTIME_CONFIG.riskPct;
  return Math.max(0.1, Math.min(maxRiskPct, riskPct));
}

export function clampHtfSuperTrendFactor(val: number): number {
  if (!Number.isFinite(val) || val <= 0) return DEFAULT_RUNTIME_CONFIG.htfSuperTrendFactor;
  return Math.max(0.5, Math.min(10.0, val));
}

export function clampHtfAdxThreshold(val: number): number {
  if (!Number.isFinite(val) || val < 0) return DEFAULT_RUNTIME_CONFIG.htfAdxThreshold;
  return Math.max(0, Math.min(60, val));
}

export function clampAdverseFundingVetoBps(val: number): number {
  if (!Number.isFinite(val) || val < 0) return DEFAULT_RUNTIME_CONFIG.e1AdverseFundingVetoBps;
  if (val === 0) return 0; // Explicitly disabled
  return Math.max(0.5, Math.min(25.0, Number(val.toFixed(2))));
}

export function clampS4bMaxSlPct(val: number): number {
  if (!Number.isFinite(val) || val < 0) return DEFAULT_RUNTIME_CONFIG.s4bMaxSlPct;
  if (val === 0) return 0; // Explicitly disabled
  return Math.max(2.0, Math.min(8.0, Number(val.toFixed(2))));
}

export function clampS4bRebalanceUtcHour(val: number): number {
  if (!Number.isFinite(val)) return DEFAULT_RUNTIME_CONFIG.s4bRebalanceUtcHour;
  return Math.max(0, Math.min(23, Math.floor(val)));
}

export function clampE1MaxPitRank(val: number): number {
  if (!Number.isFinite(val) || val <= 0) return 0;
  return Math.max(1, Math.min(40, Math.floor(val)));
}

export function clampHourlyScanDelaySec(val: number): number {
  if (!Number.isFinite(val)) return DEFAULT_RUNTIME_CONFIG.hourlyScanDelaySec;
  return Math.max(5, Math.min(300, Math.floor(val)));
}

export function clampS4bLimitTtlMs(val: number): number {
  if (!Number.isFinite(val) || val <= 0) return DEFAULT_RUNTIME_CONFIG.s4bLimitTtlMs;
  return Math.max(15 * 60_000, Math.min(240 * 60_000, Math.floor(val)));
}

export function normalizeCppiMode(val: unknown): CppiMode {
  if (typeof val === 'string' && val.trim().toUpperCase() === 'STD') {
    return 'STD';
  }
  return 'OFF';
}

export function parseBooleanEnv(val: string | undefined, fallback: boolean): boolean {
  if (val === undefined || val.trim() === '') return fallback;
  const norm = val.trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes' || norm === 'on') return true;
  if (norm === 'false' || norm === '0' || norm === 'no' || norm === 'off') return false;
  throw new Error(
    `Invalid boolean env value="${val}". Expected one of: true|false|1|0|yes|no|on|off (fail-closed).`
  );
}

function parseNumberEnv(val: string | undefined, fallback: number): number {
  if (val === undefined || val.trim() === '') return fallback;
  const parsed = Number(val);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Single source of truth for merging persisted SQLite overrides or API config patches
 * onto a base `RuntimeConfig` with identical clamping and fail-closed validation across
 * server boot (`server.ts`), `POST /api/config` (`apiRoutes.ts`), and `verify-preflight.ts`.
 */
export function mergeRuntimeConfigOverrides(
  base: RuntimeConfig,
  saved: Partial<RuntimeConfig> | null | undefined,
  options?: { preserveBaseSleeveEntryOrderTypes?: boolean }
): RuntimeConfig {
  if (!saved) return base;
  const preserveBaseSleeves = options?.preserveBaseSleeveEntryOrderTypes === true;
  return {
    ...base,
    executionMode:
      saved.executionMode === 'SHADOW' || saved.executionMode === 'AUTO_LIVE'
        ? saved.executionMode
        : base.executionMode,
    entryOrderType:
      saved.entryOrderType === 'IOC_LIMIT' || saved.entryOrderType === 'POST_ONLY'
        ? saved.entryOrderType
        : base.entryOrderType,
    ...(saved.e1EntryOrderType === 'IOC_LIMIT' || saved.e1EntryOrderType === 'POST_ONLY'
      ? { e1EntryOrderType: saved.e1EntryOrderType }
      : !preserveBaseSleeves &&
          (saved.entryOrderType === 'IOC_LIMIT' || saved.entryOrderType === 'POST_ONLY')
        ? { e1EntryOrderType: undefined }
        : {}),
    ...(saved.s4bEntryOrderType === 'IOC_LIMIT' || saved.s4bEntryOrderType === 'POST_ONLY'
      ? { s4bEntryOrderType: saved.s4bEntryOrderType }
      : !preserveBaseSleeves &&
          (saved.entryOrderType === 'IOC_LIMIT' || saved.entryOrderType === 'POST_ONLY')
        ? { s4bEntryOrderType: undefined }
        : {}),
    chandelierMode:
      saved.chandelierMode === 'BAR_1H_MARK' || saved.chandelierMode === 'BYBIT_LASTPRICE_TICK'
        ? saved.chandelierMode
        : base.chandelierMode,
    breadthMode:
      saved.breadthMode === 'ALL40_40PCT' || saved.breadthMode === 'MAJ10_50PCT'
        ? saved.breadthMode
        : base.breadthMode,
    riskPct:
      typeof saved.riskPct === 'number'
        ? clampRiskPct(saved.riskPct, base.maxRiskPct)
        : base.riskPct,
    s4bEnabled: typeof saved.s4bEnabled === 'boolean' ? saved.s4bEnabled : base.s4bEnabled,
    s4bAllowLong: typeof saved.s4bAllowLong === 'boolean' ? saved.s4bAllowLong : base.s4bAllowLong,
    e1MaxPitRank:
      typeof saved.e1MaxPitRank === 'number'
        ? clampE1MaxPitRank(saved.e1MaxPitRank)
        : base.e1MaxPitRank,
    s4bRiskPct:
      typeof saved.s4bRiskPct === 'number'
        ? clampRiskPct(saved.s4bRiskPct, base.maxRiskPct)
        : base.s4bRiskPct,
    s4bLimitTtlMs:
      typeof saved.s4bLimitTtlMs === 'number'
        ? clampS4bLimitTtlMs(saved.s4bLimitTtlMs)
        : base.s4bLimitTtlMs,
    inverseVolEnabled:
      typeof saved.inverseVolEnabled === 'boolean'
        ? saved.inverseVolEnabled
        : base.inverseVolEnabled,
    cppiMode: saved.cppiMode !== undefined ? normalizeCppiMode(saved.cppiMode) : base.cppiMode,
    e1AdverseFundingVetoBps:
      typeof saved.e1AdverseFundingVetoBps === 'number'
        ? clampAdverseFundingVetoBps(saved.e1AdverseFundingVetoBps)
        : base.e1AdverseFundingVetoBps,
    s4bMaxSlPct:
      typeof saved.s4bMaxSlPct === 'number'
        ? clampS4bMaxSlPct(saved.s4bMaxSlPct)
        : base.s4bMaxSlPct,
    htfSuperTrendFactor:
      typeof saved.htfSuperTrendFactor === 'number'
        ? clampHtfSuperTrendFactor(saved.htfSuperTrendFactor)
        : base.htfSuperTrendFactor,
    htfAdxThreshold:
      typeof saved.htfAdxThreshold === 'number'
        ? clampHtfAdxThreshold(saved.htfAdxThreshold)
        : base.htfAdxThreshold,
    s4bRolloverEnabled:
      typeof saved.s4bRolloverEnabled === 'boolean'
        ? saved.s4bRolloverEnabled
        : base.s4bRolloverEnabled,
    dynamicFundingSqueezeVetoEnabled:
      typeof saved.dynamicFundingSqueezeVetoEnabled === 'boolean'
        ? saved.dynamicFundingSqueezeVetoEnabled
        : base.dynamicFundingSqueezeVetoEnabled,
    pitUniverseRotationEnabled:
      typeof saved.pitUniverseRotationEnabled === 'boolean'
        ? saved.pitUniverseRotationEnabled
        : base.pitUniverseRotationEnabled,
    s4bPriorityAt00Utc:
      typeof saved.s4bPriorityAt00Utc === 'boolean'
        ? saved.s4bPriorityAt00Utc
        : base.s4bPriorityAt00Utc,
  };
}

/**
 * Checks whether live execution (`AUTO_LIVE`) is permitted in this runtime.
 * Permitted in production (`NODE_ENV=production`) OR when `ALLOW_DEV_LIVE_TRADING=true`.
 */
export function isLiveExecutionPermitted(
  env: Record<string, string | undefined> = process.env
): boolean {
  const nodeEnv = String(env.NODE_ENV ?? '').trim().toLowerCase();
  const allowDevLive = parseBooleanEnv(env.ALLOW_DEV_LIVE_TRADING, false);
  return nodeEnv === 'production' || allowDevLive;
}

/**
 * Resolves `BYBIT_ENV` fail-closed. Throws immediately if `BYBIT_ENV` is set to an unknown value.
 */
export function resolveBybitEnvironment(
  env: Record<string, string | undefined> = process.env
): BybitEnvironment {
  const raw = env.BYBIT_ENV;
  if (raw !== undefined && raw.trim() !== '') {
    const normalized = raw.trim().toUpperCase();
    if (normalized === 'DEMO' || normalized === 'TESTNET' || normalized === 'MAINNET') {
      return normalized;
    }
    throw new Error(
      `Invalid BYBIT_ENV="${raw}". Expected one of: DEMO | TESTNET | MAINNET (fail-closed to prevent accidental MAINNET routing).`
    );
  }
  const bybitTestnet = parseBooleanEnv(env.BYBIT_TESTNET, DEFAULT_RUNTIME_CONFIG.bybitTestnet);
  return bybitTestnet ? 'TESTNET' : 'MAINNET';
}

export function loadRuntimeConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): RuntimeConfig {
  const rawMode = env.EXECUTION_MODE?.trim().toUpperCase();
  const requestedMode: ExecutionMode = rawMode === 'AUTO_LIVE' ? 'AUTO_LIVE' : 'SHADOW';
  const allowDevLiveTrading = parseBooleanEnv(env.ALLOW_DEV_LIVE_TRADING, false);
  const liveExecutionPermitted = isLiveExecutionPermitted(env);
  const bybitEnvironment = resolveBybitEnvironment(env);
  const bybitTestnet =
    bybitEnvironment === 'TESTNET' ||
    (bybitEnvironment !== 'MAINNET' &&
      bybitEnvironment !== 'DEMO' &&
      parseBooleanEnv(env.BYBIT_TESTNET, DEFAULT_RUNTIME_CONFIG.bybitTestnet));

  const rawBreadth = env.BREADTH_MODE?.trim().toUpperCase();
  const breadthMode: BreadthMode = rawBreadth === 'MAJ10_50PCT' ? 'MAJ10_50PCT' : 'ALL40_40PCT';

  const rawEntryOrderType = env.ENTRY_ORDER_TYPE?.trim().toUpperCase();
  const entryOrderType: EntryOrderType =
    rawEntryOrderType === 'IOC_LIMIT' ? 'IOC_LIMIT' : 'POST_ONLY';
  const rawE1EntryOrderType = env.E1_ENTRY_ORDER_TYPE?.trim().toUpperCase();
  const e1EntryOrderType: EntryOrderType | undefined =
    rawE1EntryOrderType === 'IOC_LIMIT' || rawE1EntryOrderType === 'POST_ONLY'
      ? rawE1EntryOrderType
      : undefined;
  const rawS4bEntryOrderType = env.S4B_ENTRY_ORDER_TYPE?.trim().toUpperCase();
  const s4bEntryOrderType: EntryOrderType | undefined =
    rawS4bEntryOrderType === 'IOC_LIMIT' || rawS4bEntryOrderType === 'POST_ONLY'
      ? rawS4bEntryOrderType
      : undefined;

  const maxEntrySlippageBps = Math.max(
    1,
    Math.min(100, parseNumberEnv(env.MAX_ENTRY_SLIPPAGE_BPS, DEFAULT_RUNTIME_CONFIG.maxEntrySlippageBps))
  );

  const rawChandelierMode = env.CHANDELIER_MODE?.trim().toUpperCase();
  const chandelierMode: ChandelierMode =
    rawChandelierMode === 'BAR_1H_MARK' || rawChandelierMode === 'BYBIT_LASTPRICE_TICK'
      ? rawChandelierMode
      : DEFAULT_RUNTIME_CONFIG.chandelierMode;

  const maxRiskPct = DEFAULT_RUNTIME_CONFIG.maxRiskPct;
  const riskPct = clampRiskPct(parseNumberEnv(env.RISK_PCT, DEFAULT_RUNTIME_CONFIG.riskPct), maxRiskPct);
  const s4bRiskPct = clampRiskPct(
    parseNumberEnv(env.S4B_RISK_PCT, DEFAULT_RUNTIME_CONFIG.s4bRiskPct),
    maxRiskPct
  );
  const s4bEnabled = parseBooleanEnv(env.S4B_ENABLED, DEFAULT_RUNTIME_CONFIG.s4bEnabled);
  const s4bAllowLong = parseBooleanEnv(env.S4B_ALLOW_LONG, DEFAULT_RUNTIME_CONFIG.s4bAllowLong);
  const e1MaxPitRank = clampE1MaxPitRank(
    parseNumberEnv(env.E1_MAX_PIT_RANK, DEFAULT_RUNTIME_CONFIG.e1MaxPitRank)
  );
  const s4bRebalanceUtcHour = clampS4bRebalanceUtcHour(
    parseNumberEnv(env.S4B_REBALANCE_UTC_HOUR, DEFAULT_RUNTIME_CONFIG.s4bRebalanceUtcHour)
  );
  const s4bLimitTtlMin = parseNumberEnv(
    env.S4B_LIMIT_TTL_MIN,
    DEFAULT_RUNTIME_CONFIG.s4bLimitTtlMs / 60_000
  );
  const s4bLimitTtlMs = clampS4bLimitTtlMs(s4bLimitTtlMin * 60_000);
  const inverseVolEnabled = parseBooleanEnv(
    env.INVERSE_VOL_ENABLED,
    DEFAULT_RUNTIME_CONFIG.inverseVolEnabled
  );
  const cppiMode = normalizeCppiMode(env.CPPI_MODE ?? DEFAULT_RUNTIME_CONFIG.cppiMode);
  const e1AdverseFundingVetoBps = clampAdverseFundingVetoBps(
    parseNumberEnv(env.E1_ADVERSE_FUNDING_VETO_BPS, DEFAULT_RUNTIME_CONFIG.e1AdverseFundingVetoBps)
  );
  const s4bMaxSlPct = clampS4bMaxSlPct(
    parseNumberEnv(env.S4B_MAX_SL_PCT, DEFAULT_RUNTIME_CONFIG.s4bMaxSlPct)
  );
  const s4bRolloverEnabled = parseBooleanEnv(
    env.S4B_ROLLOVER_ENABLED,
    DEFAULT_RUNTIME_CONFIG.s4bRolloverEnabled ?? true
  );
  const dynamicFundingSqueezeVetoEnabled = parseBooleanEnv(
    env.DYNAMIC_FUNDING_SQUEEZE_VETO_ENABLED,
    DEFAULT_RUNTIME_CONFIG.dynamicFundingSqueezeVetoEnabled ?? true
  );
  const pitUniverseRotationEnabled = parseBooleanEnv(
    env.PIT_UNIVERSE_ROTATION_ENABLED,
    DEFAULT_RUNTIME_CONFIG.pitUniverseRotationEnabled ?? true
  );
  const s4bPriorityAt00Utc = parseBooleanEnv(
    env.S4B_PRIORITY_AT_00_UTC,
    DEFAULT_RUNTIME_CONFIG.s4bPriorityAt00Utc ?? true
  );
  const useUtaTotalEquity = parseBooleanEnv(
    env.USE_UTA_TOTAL_EQUITY,
    DEFAULT_RUNTIME_CONFIG.useUtaTotalEquity ?? false
  );

  const shadowEquityUsd = Math.max(
    100,
    parseNumberEnv(env.SHADOW_EQUITY_USD, DEFAULT_RUNTIME_CONFIG.shadowEquityUsd)
  );

  const htfSuperTrendFactor = clampHtfSuperTrendFactor(
    parseNumberEnv(env.HTF_SUPERTREND_FACTOR, DEFAULT_RUNTIME_CONFIG.htfSuperTrendFactor)
  );
  const htfAdxThreshold = clampHtfAdxThreshold(
    parseNumberEnv(env.HTF_ADX_THRESHOLD, DEFAULT_RUNTIME_CONFIG.htfAdxThreshold)
  );

  const wt1Threshold = DEFAULT_RUNTIME_CONFIG.wt1Threshold;
  const hourlyScanDelaySec = clampHourlyScanDelaySec(
    parseNumberEnv(env.HOURLY_SCAN_DELAY_SEC, DEFAULT_RUNTIME_CONFIG.hourlyScanDelaySec)
  );

  const executionMode: ExecutionMode =
    requestedMode === 'AUTO_LIVE' && liveExecutionPermitted ? 'AUTO_LIVE' : 'SHADOW';

  return {
    ...DEFAULT_RUNTIME_CONFIG,
    executionMode,
    allowDevLiveTrading,
    liveExecutionPermitted,
    entryOrderType,
    ...(e1EntryOrderType !== undefined ? { e1EntryOrderType } : {}),
    ...(s4bEntryOrderType !== undefined ? { s4bEntryOrderType } : {}),
    maxEntrySlippageBps,
    chandelierMode,
    riskPct,
    s4bRiskPct,
    s4bEnabled,
    s4bAllowLong,
    e1MaxPitRank,
    s4bRebalanceUtcHour,
    s4bLimitTtlMs,
    inverseVolEnabled,
    cppiMode,
    e1AdverseFundingVetoBps,
    s4bMaxSlPct,
    breadthMode,
    shadowEquityUsd,
    htfSuperTrendFactor,
    htfAdxThreshold,
    wt1Threshold,
    hourlyScanDelaySec,
    bybitTestnet,
    bybitEnvironment,
    s4bRolloverEnabled,
    dynamicFundingSqueezeVetoEnabled,
    pitUniverseRotationEnabled,
    s4bPriorityAt00Utc,
    useUtaTotalEquity,
  };
}
