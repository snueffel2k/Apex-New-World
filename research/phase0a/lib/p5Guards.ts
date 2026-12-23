/**
 * Phase 0a Isolated P5 Accounting Guards & H3 Fail-Closed Risk Configuration.
 *
 * Strictly isolated under `research/phase0a/` (`GATE_PROD_UNTOUCHED = ACTIVE`).
 * All guards are fail-closed with zero silent fallbacks.
 */

export const ONE_HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const DEFAULT_USD_CONSERVATION_EPS = 1e-6;
export const DEFAULT_MAX_RISK_FRACTION = 0.025; // 2.5% ceiling matching RuntimeConfig.maxRiskPct

export function formatUtcMonthKey(tsMs: number): string {
  const d = new Date(tsMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// ============================================================================
// P5.1 — True 4-Way USD Conservation (non-tautological, against realisedPnlUsd)
// ============================================================================

export interface FourWayUsdConservationInput {
  /** Pure price PnL before fees/slippage (signed USD). */
  grossUsd: number;
  /** Total fee + slippage cost (positive USD cost magnitude; negative = net rebate). */
  feeSlipUsd: number;
  /** Signed funding cashflow (+ received, - paid). */
  fundingUsd: number;
  /** Independent exchange/ledger settled realised PnL (signed USD). */
  realisedPnlUsd: number;
  /** Optional raw trade cashflow fields for independent grossUsd cross-verification. */
  cashflow?: {
    side: 'LONG' | 'SHORT';
    qty: number;
    entryPrice: number;
    exitPrice: number;
    unslippedExitPrice?: number;
    feesUsd: number;
  };
}

export interface FourWayUsdConservationResult {
  grossUsd: number;
  feeSlipUsd: number;
  fundingUsd: number;
  reconstructedNetUsd: number;
  realisedPnlUsd: number;
  driftUsd: number;
}

/**
 * P5.1: Verifies true 4-way USD conservation against independent `realisedPnlUsd`:
 *   `|grossUsd - feeSlipUsd + fundingUsd - realisedPnlUsd| <= eps` (default `1e-6`).
 *
 * When `cashflow` is supplied, also independently verifies `grossUsd` and `feeSlipUsd`
 * from raw entry/exit prices, qty, and fees so no tautological sum can mask drift.
 * Throws a fatal Error on any non-finite input or USD drift above `eps`.
 */
export function assertTrueFourWayUsdConservation(
  input: FourWayUsdConservationInput,
  eps = DEFAULT_USD_CONSERVATION_EPS,
  context = 'P5.1'
): FourWayUsdConservationResult {
  const { grossUsd, feeSlipUsd, fundingUsd, realisedPnlUsd } = input;
  const values = [grossUsd, feeSlipUsd, fundingUsd, realisedPnlUsd, eps];
  if (!values.every((v) => Number.isFinite(v)) || eps <= 0) {
    throw new Error(
      `P5_1_USD_CONSERVATION_VIOLATION [${context}]: non-finite input (${JSON.stringify({
        grossUsd,
        feeSlipUsd,
        fundingUsd,
        realisedPnlUsd,
        eps,
      })})`
    );
  }

  if (input.cashflow) {
    const cf = input.cashflow;
    const cfVals = [cf.qty, cf.entryPrice, cf.exitPrice, cf.feesUsd];
    if (
      !cfVals.every((v) => Number.isFinite(v)) ||
      cf.qty <= 0 ||
      cf.entryPrice <= 0 ||
      cf.exitPrice <= 0
    ) {
      throw new Error(
        `P5_1_USD_CONSERVATION_VIOLATION [${context}]: invalid cashflow parameters (${JSON.stringify(cf)})`
      );
    }
    const grossExitRef =
      typeof cf.unslippedExitPrice === 'number' &&
      Number.isFinite(cf.unslippedExitPrice) &&
      cf.unslippedExitPrice > 0
        ? cf.unslippedExitPrice
        : cf.exitPrice;

    const independentGrossUsd =
      cf.side === 'LONG'
        ? (grossExitRef - cf.entryPrice) * cf.qty
        : (cf.entryPrice - grossExitRef) * cf.qty;

    const independentExitSlipCostUsd =
      cf.side === 'LONG'
        ? (grossExitRef - cf.exitPrice) * cf.qty
        : (cf.exitPrice - grossExitRef) * cf.qty;

    const independentFeeSlipCostUsd = Math.abs(cf.feesUsd) + independentExitSlipCostUsd;

    const grossMismatch = Math.abs(grossUsd - independentGrossUsd);
    if (grossMismatch > eps) {
      throw new Error(
        `P5_1_USD_CONSERVATION_VIOLATION [${context}]: grossUsd mismatch vs cashflow ` +
          `(reported=${grossUsd.toFixed(8)}, independent=${independentGrossUsd.toFixed(8)}, err=${grossMismatch.toExponential(3)})`
      );
    }
    const feeSlipMismatch = Math.abs(feeSlipUsd - independentFeeSlipCostUsd);
    if (feeSlipMismatch > eps) {
      throw new Error(
        `P5_1_USD_CONSERVATION_VIOLATION [${context}]: feeSlipUsd mismatch vs cashflow ` +
          `(reported=${feeSlipUsd.toFixed(8)}, independent=${independentFeeSlipCostUsd.toFixed(8)}, err=${feeSlipMismatch.toExponential(3)})`
      );
    }
  }

  const reconstructedNetUsd = grossUsd - feeSlipUsd + fundingUsd;
  const driftUsd = Math.abs(reconstructedNetUsd - realisedPnlUsd);

  if (driftUsd > eps) {
    throw new Error(
      `P5_1_USD_CONSERVATION_VIOLATION [${context}]: USD drift ${driftUsd.toExponential(4)} > ${eps.toExponential(2)} ` +
        `(gross=${grossUsd.toFixed(6)}, feeSlip=${feeSlipUsd.toFixed(6)}, funding=${fundingUsd.toFixed(6)}, ` +
        `reconstructed=${reconstructedNetUsd.toFixed(6)}, realised=${realisedPnlUsd.toFixed(6)})`
    );
  }

  return {
    grossUsd,
    feeSlipUsd,
    fundingUsd,
    reconstructedNetUsd,
    realisedPnlUsd,
    driftUsd,
  };
}

// ============================================================================
// P5.2 — Uncapped Cursor-Paginated Funding Fetch (Fail-Closed on Truncation)
// ============================================================================

export interface FundingSettlementItem {
  id: string;
  symbol: string;
  funding: number;
  transactionTime: number;
}

export interface FundingPageResponse {
  list: readonly FundingSettlementItem[];
  nextPageCursor?: string | null;
}

export interface FetchAllFundingOptions {
  /** Page fetcher accepting `(cursor, limit)`. */
  fetchPage: (cursor: string | undefined, limit: number) => Promise<FundingPageResponse>;
  /** Optional symbol filter (if set, only rows matching `symbol` are accumulated). */
  symbol?: string;
  /** Page size requested per API call (default 50). */
  pageLimit?: number;
  /** Safety ceiling against runaway infinite streams (default 1000 pages = 50,000 rows). */
  maxPages?: number;
  /**
   * Fail-closed if a response returns a full page (`list.length >= pageLimit`) with an empty
   * `nextPageCursor`, which indicates server-side silent truncation (default `true`).
   */
  failOnFullPageWithoutCursor?: boolean;
  /**
   * Optional explicit duplicate handling:
   * - `'DEDUPE_EXACT'` (default): deduplicates identical overlapping boundary rows by `id`,
   *   throws if the same `id` appears with conflicting payload.
   * - `'THROW_ON_ANY_DUPLICATE'`: throws fail-closed on any duplicate `id`.
   */
  duplicatePolicy?: 'DEDUPE_EXACT' | 'THROW_ON_ANY_DUPLICATE';
}

export interface FetchAllFundingResult {
  items: FundingSettlementItem[];
  totalFundingUsd: number;
  pagesFetched: number;
  duplicatesRemoved: number;
}

/**
 * P5.2: Cursor-paginated funding fetcher with zero silent `limit = 50` truncation.
 * Fails closed if:
 *  - a full page (`list.length >= pageLimit`) arrives without `nextPageCursor`,
 *  - a settlement row lacks a non-empty `id` or has non-finite `funding`,
 *  - duplicate settlement IDs conflict (or under `THROW_ON_ANY_DUPLICATE`),
 *  - cursor loops or exceeds `maxPages` with remaining pages.
 */
export async function fetchAllFundingWithCursor(
  opts: FetchAllFundingOptions
): Promise<FetchAllFundingResult> {
  const pageLimit = Math.max(1, Math.trunc(opts.pageLimit ?? 50));
  const maxPages = Math.max(1, Math.trunc(opts.maxPages ?? 1_000));
  const failOnFullPageWithoutCursor = opts.failOnFullPageWithoutCursor ?? true;
  const duplicatePolicy = opts.duplicatePolicy ?? 'DEDUPE_EXACT';

  const byId = new Map<string, FundingSettlementItem>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pagesFetched = 0;
  let duplicatesRemoved = 0;

  while (true) {
    if (pagesFetched >= maxPages) {
      throw new Error(
        `P5_2_FUNDING_MAX_PAGES_EXCEEDED: exceeded maxPages=${maxPages} with active cursor=${cursor ?? ''}`
      );
    }

    const page = await opts.fetchPage(cursor, pageLimit);
    pagesFetched += 1;

    if (!page || !Array.isArray(page.list)) {
      throw new Error(`P5_2_FUNDING_INVALID_RESPONSE: page ${pagesFetched} missing list array`);
    }

    for (const row of page.list) {
      if (opts.symbol && row.symbol !== opts.symbol) continue;
      const id = typeof row.id === 'string' ? row.id.trim() : '';
      if (!id) {
        throw new Error(
          `P5_2_FUNDING_MISSING_ID: settlement row at page ${pagesFetched} has empty id (${JSON.stringify(row)})`
        );
      }
      if (!Number.isFinite(row.funding) || !Number.isFinite(row.transactionTime)) {
        throw new Error(
          `P5_2_FUNDING_NON_FINITE: settlement id=${id} has non-finite funding/timestamp`
        );
      }

      const existing = byId.get(id);
      if (existing) {
        if (duplicatePolicy === 'THROW_ON_ANY_DUPLICATE') {
          throw new Error(`P5_2_DUPLICATE_SETTLEMENT: duplicate settlement id=${id}`);
        }
        const samePayload =
          existing.symbol === row.symbol &&
          Math.abs(existing.funding - row.funding) <= 1e-12 &&
          existing.transactionTime === row.transactionTime;
        if (!samePayload) {
          throw new Error(
            `P5_2_DUPLICATE_SETTLEMENT_CONFLICT: id=${id} payload mismatch ` +
              `(${JSON.stringify(existing)} vs ${JSON.stringify(row)})`
          );
        }
        duplicatesRemoved += 1;
        continue;
      }

      byId.set(id, {
        id,
        symbol: row.symbol,
        funding: row.funding,
        transactionTime: row.transactionTime,
      });
    }

    const nextCursor =
      typeof page.nextPageCursor === 'string' ? page.nextPageCursor.trim() : '';

    if (!nextCursor) {
      if (failOnFullPageWithoutCursor && page.list.length >= pageLimit) {
        throw new Error(
          `P5_2_FUNDING_TRUNCATION_ERROR: page ${pagesFetched} returned ${page.list.length} items ` +
            `(>= pageLimit=${pageLimit}) with empty nextPageCursor — possible silent API cap`
        );
      }
      break;
    }

    if (seenCursors.has(nextCursor)) {
      throw new Error(
        `P5_2_FUNDING_CURSOR_LOOP: repeated nextPageCursor="${nextCursor}" at page ${pagesFetched}`
      );
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  const items = Array.from(byId.values()).sort(
    (a, b) => a.transactionTime - b.transactionTime || a.id.localeCompare(b.id)
  );
  // Post-condition invariant: strictly unique IDs
  const uniqueCheck = new Set(items.map((i) => i.id));
  if (uniqueCheck.size !== items.length) {
    throw new Error('P5_2_UNRESOLVED_DUPLICATES: duplicate settlement IDs remained after dedupe');
  }

  const totalFundingUsd = items.reduce((s, r) => s + r.funding, 0);
  if (!Number.isFinite(totalFundingUsd)) {
    throw new Error('P5_2_NON_FINITE_TOTAL_FUNDING: funding sum is non-finite');
  }

  return {
    items,
    totalFundingUsd,
    pagesFetched,
    duplicatesRemoved,
  };
}

// ============================================================================
// P5.3 — Deterministic Contract Delisting Exit Labeling
// ============================================================================

export interface ContractExitClassificationInput {
  /** Exchange closed-PnL `execType` (e.g., `'Trade'`, `'Settle'`, `'AdlTrade'`). */
  execType?: string | null;
  /** Known contract delivery/delisting timestamp (ms), if any. */
  deliveryTimeMs?: number | null;
  /** Exit timestamp (ms). */
  exitTsMs: number;
  /** True if the position was closed at the hard end of the contract's available bar data. */
  isAtHardContractDataEnd?: boolean;
  /** Optional explicit forced close reason (e.g. `'TIME_STOP'`, `'KILL_SWITCH'`, `'END_OF_REPLAY_CLEANUP'`). */
  forcedCloseReason?: string | null;
}

/**
 * P5.3: Deterministically labels `execType === 'Settle'` and hard contract data-end exits
 * as `'CONTRACT_DELISTED'` — never masked as `'BYBIT_HARDWARE_EXIT'`.
 */
export function classifyContractExitReason(input: ContractExitClassificationInput): string {
  const execTypeNorm = (input.execType ?? '').trim().toLowerCase();
  if (execTypeNorm === 'settle') {
    return 'CONTRACT_DELISTED';
  }
  if (
    typeof input.deliveryTimeMs === 'number' &&
    Number.isFinite(input.deliveryTimeMs) &&
    input.deliveryTimeMs > 0 &&
    input.exitTsMs >= input.deliveryTimeMs
  ) {
    return 'CONTRACT_DELISTED';
  }
  if (input.isAtHardContractDataEnd === true) {
    return 'CONTRACT_DELISTED';
  }
  if (input.forcedCloseReason && input.forcedCloseReason.trim().length > 0) {
    return input.forcedCloseReason.trim();
  }
  return 'BYBIT_HARDWARE_EXIT';
}

// ============================================================================
// P5.4 — PIT Snapshot Recency & Stale-Candle-Freeze Guard
// ============================================================================

export interface PitFreshAndCandlesInput {
  /** Current scan/evaluation timestamp (ms). */
  asOfMs: number;
  /** Resolved PIT monthly snapshot boundary timestamp (`YYYY-MM-01T00:00:00Z` in ms). */
  pitSnapshotAsOfMs: number;
  /** Whether `passBarsDirectlyToScan` mode is active. */
  passBarsDirectlyToScan: boolean;
  /** Latest closed 1h bar `open_time` (ms) passed to scan (required when `passBarsDirectlyToScan: true`). */
  latestClosed1hBarOpenMs?: number | null;
  /** Optional symbol name for diagnostic error messages. */
  symbol?: string;
  /** Maximum allowed PIT snapshot age in days (default 31 days + exact UTC month check). */
  maxPitAgeDays?: number;
  /** Enforce exact UTC month match `YYYY-MM` between `asOfMs` and `pitSnapshotAsOfMs` (default `true`). */
  requireExactUtcMonth?: boolean;
  /** Maximum allowed bar lag in 1h bars behind expected latest closed bar (default `0`). */
  maxAllowedStaleBars?: number;
}

/**
 * P5.4: Fail-closed guard against stale PIT monthly snapshots and stale-candle freezes
 * when `passBarsDirectlyToScan: true`.
 */
export function assertPitFreshAndCandlesCurrent(input: PitFreshAndCandlesInput): void {
  const symLabel = input.symbol ? ` (${input.symbol})` : '';
  if (!Number.isFinite(input.asOfMs) || !Number.isFinite(input.pitSnapshotAsOfMs)) {
    throw new Error(`P5_4_INVALID_TIMESTAMPS${symLabel}: non-finite asOfMs or pitSnapshotAsOfMs`);
  }

  // 1. Causal PIT snapshot check (no future lookahead)
  if (input.pitSnapshotAsOfMs > input.asOfMs) {
    throw new Error(
      `P5_4_PIT_LOOKAHEAD_VIOLATION${symLabel}: pitSnapshotAsOfMs=${new Date(input.pitSnapshotAsOfMs).toISOString()} ` +
        `> asOfMs=${new Date(input.asOfMs).toISOString()}`
    );
  }

  // 2. PIT snapshot recency check for month M
  const requireExactUtcMonth = input.requireExactUtcMonth ?? true;
  const expectedMonth = formatUtcMonthKey(input.asOfMs);
  const actualMonth = formatUtcMonthKey(input.pitSnapshotAsOfMs);
  if (requireExactUtcMonth && actualMonth !== expectedMonth) {
    throw new Error(
      `P5_4_STALE_PIT_SNAPSHOT${symLabel}: resolved month=${actualMonth} does not match ` +
        `active month=${expectedMonth} at asOf=${new Date(input.asOfMs).toISOString()}`
    );
  }

  const maxPitAgeDays = input.maxPitAgeDays ?? 31;
  const pitAgeMs = input.asOfMs - input.pitSnapshotAsOfMs;
  if (pitAgeMs > maxPitAgeDays * DAY_MS) {
    throw new Error(
      `P5_4_STALE_PIT_SNAPSHOT${symLabel}: snapshot age ${(pitAgeMs / DAY_MS).toFixed(2)}d ` +
        `exceeds maxPitAgeDays=${maxPitAgeDays}d`
    );
  }

  // 3. Stale-Candle-Freeze guard when passBarsDirectlyToScan is enabled
  if (input.passBarsDirectlyToScan) {
    if (
      input.latestClosed1hBarOpenMs === undefined ||
      input.latestClosed1hBarOpenMs === null ||
      !Number.isFinite(input.latestClosed1hBarOpenMs)
    ) {
      throw new Error(
        `P5_4_STALE_CANDLE_FREEZE${symLabel}: missing latestClosed1hBarOpenMs under passBarsDirectlyToScan=true`
      );
    }

    // Zero lookahead: bar must be strictly closed at asOfMs (open_time + 1h <= asOfMs)
    if (input.latestClosed1hBarOpenMs + ONE_HOUR_MS > input.asOfMs) {
      throw new Error(
        `P5_4_CANDLE_LOOKAHEAD_VIOLATION${symLabel}: bar open_time=${new Date(input.latestClosed1hBarOpenMs).toISOString()} ` +
          `is not closed at asOf=${new Date(input.asOfMs).toISOString()}`
      );
    }

    const currentHourBoundaryMs = Math.floor(input.asOfMs / ONE_HOUR_MS) * ONE_HOUR_MS;
    const expectedLatestClosedOpenMs = currentHourBoundaryMs - ONE_HOUR_MS;
    const maxAllowedLagMs = Math.max(0, Math.trunc(input.maxAllowedStaleBars ?? 0)) * ONE_HOUR_MS;

    if (input.latestClosed1hBarOpenMs < expectedLatestClosedOpenMs - maxAllowedLagMs) {
      const lagHours = (expectedLatestClosedOpenMs - input.latestClosed1hBarOpenMs) / ONE_HOUR_MS;
      throw new Error(
        `P5_4_STALE_CANDLE_FREEZE${symLabel}: latest closed 1h bar open=${new Date(input.latestClosed1hBarOpenMs).toISOString()} ` +
          `lags expected=${new Date(expectedLatestClosedOpenMs).toISOString()} by ${lagHours.toFixed(2)}h ` +
          `(asOf=${new Date(input.asOfMs).toISOString()})`
      );
    }
  }
}

// ============================================================================
// H3 — Fail-Closed Explicit Sleeve Risk Configuration (No Silent 0.0075 Default)
// ============================================================================

export interface ExplicitSleeveRiskInput {
  /** E1_PURE risk fraction per trade (e.g. `0.005` = 0.50%). Required, no default. */
  e1RiskPct?: number | null;
  /** S4B_XSEC risk fraction per trade (e.g. `0.005` = 0.50%). Required, no default. */
  s4bRiskPct?: number | null;
  /** Optional upper safety bound as fraction (default `0.025` = 2.50%). */
  maxRiskFraction?: number;
}

export interface ResolvedExplicitSleeveRisk {
  /** Decimal fraction for E1 (e.g. `0.005`). */
  e1RiskFraction: number;
  /** Decimal fraction for S4B (e.g. `0.005`). */
  s4bRiskFraction: number;
  /** Percentage points for `RuntimeConfig.riskPct` (e.g. `0.5`). */
  e1RiskPctConfig: number;
  /** Percentage points for `RuntimeConfig.s4bRiskPct` (e.g. `0.5`). */
  s4bRiskPctConfig: number;
}

/**
 * H3: Enforces explicit positive `e1RiskPct` and `s4bRiskPct` (decimal fractions, e.g. `0.005`).
 * Eliminates the silent `DEFAULT_RUNTIME_CONFIG.s4bRiskPct = 0.75` (`0.0075`) fallback bug.
 */
export function resolveExplicitSleeveRiskPct(
  input: ExplicitSleeveRiskInput
): ResolvedExplicitSleeveRisk {
  const maxFrac = input.maxRiskFraction ?? DEFAULT_MAX_RISK_FRACTION;
  if (!Number.isFinite(maxFrac) || maxFrac <= 0 || maxFrac > 0.1) {
    throw new Error(`H3_INVALID_MAX_RISK_FRACTION: maxRiskFraction=${maxFrac}`);
  }

  const e1 = input.e1RiskPct;
  const s4b = input.s4bRiskPct;

  if (typeof e1 !== 'number' || !Number.isFinite(e1) || e1 <= 0 || e1 > maxFrac) {
    throw new Error(
      `H3_MISSING_OR_INVALID_E1_RISK_PCT: e1RiskPct must be explicitly set in (0, ${maxFrac}], got ${String(e1)}`
    );
  }
  if (typeof s4b !== 'number' || !Number.isFinite(s4b) || s4b <= 0 || s4b > maxFrac) {
    throw new Error(
      `H3_MISSING_OR_INVALID_S4B_RISK_PCT: s4bRiskPct must be explicitly set in (0, ${maxFrac}] ` +
        `(no silent 0.0075 fallback!), got ${String(s4b)}`
    );
  }

  return {
    e1RiskFraction: e1,
    s4bRiskFraction: s4b,
    e1RiskPctConfig: Number((e1 * 100).toFixed(6)),
    s4bRiskPctConfig: Number((s4b * 100).toFixed(6)),
  };
}
