import type { MacroEventEntry, MacroEventType, MacroStandDownStatus } from '../../shared/types.ts';

export const MACRO_PRE_EVENT_MS = 60 * 60 * 1000; // -60 minutes
export const MACRO_POST_EVENT_MS = 30 * 60 * 1000; // +30 minutes

/**
 * Default static US Macro schedule (CPI 13:30 UTC, NFP 13:30 UTC, FOMC 19:00/18:00 UTC).
 * Can be extended or overridden via `evaluateMacroStandDown(nowMs, customEvents)` or env JSON.
 */
export const DEFAULT_MACRO_EVENTS_UTC: readonly MacroEventEntry[] = [
  // 2026 FOMC / CPI / NFP key dates (UTC)
  { id: 'FOMC_2026_12_16', type: 'FOMC', label: 'FOMC Rate Decision', timestampMs: Date.UTC(2026, 11, 16, 19, 0, 0) },
  { id: 'CPI_2026_12_10', type: 'CPI', label: 'US CPI Release', timestampMs: Date.UTC(2026, 11, 10, 13, 30, 0) },
  { id: 'NFP_2026_12_04', type: 'NFP', label: 'US Non-Farm Payrolls', timestampMs: Date.UTC(2026, 11, 4, 13, 30, 0) },
  // 2027 Q1 FOMC / CPI / NFP key dates (UTC)
  { id: 'NFP_2027_01_08', type: 'NFP', label: 'US Non-Farm Payrolls', timestampMs: Date.UTC(2027, 0, 8, 13, 30, 0) },
  { id: 'CPI_2027_01_13', type: 'CPI', label: 'US CPI Release', timestampMs: Date.UTC(2027, 0, 13, 13, 30, 0) },
  { id: 'FOMC_2027_01_27', type: 'FOMC', label: 'FOMC Rate Decision', timestampMs: Date.UTC(2027, 0, 27, 19, 0, 0) },
];

export function createMacroEvent(
  type: MacroEventType,
  isoUtc: string,
  label?: string
): MacroEventEntry {
  const timestampMs = Date.parse(isoUtc);
  if (!Number.isFinite(timestampMs)) {
    throw new Error(`Invalid macro event UTC timestamp: ${isoUtc}`);
  }
  return {
    id: `${type}_${isoUtc}`,
    type,
    label: label ?? `${type} Release`,
    timestampMs,
  };
}

/**
 * Evaluates GATE-01 US Macro Stand-Down (`-60m` before to `+30m` after CPI / FOMC / NFP).
 */
export function evaluateMacroStandDown(
  nowMs: number = Date.now(),
  events: readonly MacroEventEntry[] = DEFAULT_MACRO_EVENTS_UTC,
  preWindowMs: number = MACRO_PRE_EVENT_MS,
  postWindowMs: number = MACRO_POST_EVENT_MS
): MacroStandDownStatus {
  let activeEvent: MacroEventEntry | null = null;
  let nextEvent: MacroEventEntry | null = null;

  const sorted = [...events].sort((a, b) => a.timestampMs - b.timestampMs);

  for (const ev of sorted) {
    const startMs = ev.timestampMs - preWindowMs;
    const endMs = ev.timestampMs + postWindowMs;
    if (nowMs >= startMs && nowMs <= endMs) {
      activeEvent = ev;
      break;
    }
    if (ev.timestampMs > nowMs && (!nextEvent || ev.timestampMs < nextEvent.timestampMs)) {
      nextEvent = ev;
    }
  }

  if (activeEvent) {
    const windowStartMs = activeEvent.timestampMs - preWindowMs;
    const windowEndMs = activeEvent.timestampMs + postWindowMs;
    return {
      active: true,
      reason: `GATE-01 Stand-Down active: ${activeEvent.type} (${activeEvent.label}) window [${new Date(windowStartMs).toISOString()} .. ${new Date(windowEndMs).toISOString()}]`,
      currentEvent: activeEvent,
      nextEvent,
      windowStartMs,
      windowEndMs,
    };
  }

  return {
    active: false,
    reason: nextEvent
      ? `Clear (next ${nextEvent.type} at ${new Date(nextEvent.timestampMs).toISOString()})`
      : 'Clear (no upcoming CPI/FOMC/NFP event in schedule)',
    currentEvent: null,
    nextEvent,
    windowStartMs: null,
    windowEndMs: null,
  };
}
