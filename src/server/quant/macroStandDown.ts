import type { MacroEventEntry, MacroEventType, MacroStandDownStatus } from '../../shared/types.ts';

export const MACRO_PRE_EVENT_MS = 60 * 60 * 1000; // -60 minutes
export const MACRO_POST_EVENT_MS = 30 * 60 * 1000; // +30 minutes
const SCHEDULE_EXPIRY_WARNING_MS = 14 * 24 * 60 * 60 * 1000; // 14 days before last event

/**
 * Default static US Macro schedule (CPI 13:30/12:30 UTC, NFP 13:30/12:30 UTC, FOMC 19:00/18:00 UTC, DST-adjusted).
 * Can be extended or overridden via `evaluateMacroStandDown(nowMs, customEvents)` or `MACRO_EVENTS_JSON` env variable.
 * Official BLS CPI/NFP & Federal Reserve FOMC 2026-2027 release dates.
 */
export const DEFAULT_MACRO_EVENTS_UTC: readonly MacroEventEntry[] = [
  // 2026 Dec FOMC / CPI / NFP key dates (UTC)
  { id: 'NFP_2026_12_04', type: 'NFP', label: 'US Non-Farm Payrolls', timestampMs: Date.UTC(2026, 11, 4, 13, 30, 0) },
  { id: 'CPI_2026_12_10', type: 'CPI', label: 'US CPI Release', timestampMs: Date.UTC(2026, 11, 10, 13, 30, 0) },
  { id: 'FOMC_2026_12_16', type: 'FOMC', label: 'FOMC Rate Decision', timestampMs: Date.UTC(2026, 11, 16, 19, 0, 0) },
  // 2027 Q1 (EST = UTC-5)
  { id: 'NFP_2027_01_08', type: 'NFP', label: 'US Non-Farm Payrolls', timestampMs: Date.UTC(2027, 0, 8, 13, 30, 0) },
  { id: 'CPI_2027_01_13', type: 'CPI', label: 'US CPI Release', timestampMs: Date.UTC(2027, 0, 13, 13, 30, 0) },
  { id: 'FOMC_2027_01_27', type: 'FOMC', label: 'FOMC Rate Decision', timestampMs: Date.UTC(2027, 0, 27, 19, 0, 0) },
  { id: 'NFP_2027_02_05', type: 'NFP', label: 'US Non-Farm Payrolls', timestampMs: Date.UTC(2027, 1, 5, 13, 30, 0) },
  { id: 'CPI_2027_02_11', type: 'CPI', label: 'US CPI Release', timestampMs: Date.UTC(2027, 1, 11, 13, 30, 0) },
  { id: 'NFP_2027_03_05', type: 'NFP', label: 'US Non-Farm Payrolls', timestampMs: Date.UTC(2027, 2, 5, 13, 30, 0) },
  { id: 'CPI_2027_03_10', type: 'CPI', label: 'US CPI Release', timestampMs: Date.UTC(2027, 2, 10, 13, 30, 0) },
  // EDT starts 2027-03-14 (EDT = UTC-4: 08:30 ET -> 12:30 UTC, 14:00 ET -> 18:00 UTC)
  { id: 'FOMC_2027_03_17', type: 'FOMC', label: 'FOMC Rate Decision', timestampMs: Date.UTC(2027, 2, 17, 18, 0, 0) },
  // 2027 Q2 (EDT = UTC-4)
  { id: 'NFP_2027_04_02', type: 'NFP', label: 'US Non-Farm Payrolls', timestampMs: Date.UTC(2027, 3, 2, 12, 30, 0) },
  { id: 'CPI_2027_04_13', type: 'CPI', label: 'US CPI Release', timestampMs: Date.UTC(2027, 3, 13, 12, 30, 0) },
  { id: 'FOMC_2027_04_28', type: 'FOMC', label: 'FOMC Rate Decision', timestampMs: Date.UTC(2027, 3, 28, 18, 0, 0) },
  { id: 'NFP_2027_05_07', type: 'NFP', label: 'US Non-Farm Payrolls', timestampMs: Date.UTC(2027, 4, 7, 12, 30, 0) },
  { id: 'CPI_2027_05_12', type: 'CPI', label: 'US CPI Release', timestampMs: Date.UTC(2027, 4, 12, 12, 30, 0) },
  { id: 'NFP_2027_06_04', type: 'NFP', label: 'US Non-Farm Payrolls', timestampMs: Date.UTC(2027, 5, 4, 12, 30, 0) },
  { id: 'FOMC_2027_06_09', type: 'FOMC', label: 'FOMC Rate Decision', timestampMs: Date.UTC(2027, 5, 9, 18, 0, 0) },
  { id: 'CPI_2027_06_10', type: 'CPI', label: 'US CPI Release', timestampMs: Date.UTC(2027, 5, 10, 12, 30, 0) },
  // 2027 Q3 (EDT = UTC-4)
  { id: 'NFP_2027_07_02', type: 'NFP', label: 'US Non-Farm Payrolls', timestampMs: Date.UTC(2027, 6, 2, 12, 30, 0) },
  { id: 'CPI_2027_07_14', type: 'CPI', label: 'US CPI Release', timestampMs: Date.UTC(2027, 6, 14, 12, 30, 0) },
  { id: 'FOMC_2027_07_28', type: 'FOMC', label: 'FOMC Rate Decision', timestampMs: Date.UTC(2027, 6, 28, 18, 0, 0) },
  { id: 'NFP_2027_08_06', type: 'NFP', label: 'US Non-Farm Payrolls', timestampMs: Date.UTC(2027, 7, 6, 12, 30, 0) },
  { id: 'CPI_2027_08_11', type: 'CPI', label: 'US CPI Release', timestampMs: Date.UTC(2027, 7, 11, 12, 30, 0) },
  { id: 'NFP_2027_09_03', type: 'NFP', label: 'US Non-Farm Payrolls', timestampMs: Date.UTC(2027, 8, 3, 12, 30, 0) },
  { id: 'CPI_2027_09_14', type: 'CPI', label: 'US CPI Release', timestampMs: Date.UTC(2027, 8, 14, 12, 30, 0) },
  { id: 'FOMC_2027_09_15', type: 'FOMC', label: 'FOMC Rate Decision', timestampMs: Date.UTC(2027, 8, 15, 18, 0, 0) },
  // 2027 Q4 (EDT until 2027-11-07, then EST = UTC-5)
  { id: 'NFP_2027_10_08', type: 'NFP', label: 'US Non-Farm Payrolls', timestampMs: Date.UTC(2027, 9, 8, 12, 30, 0) },
  { id: 'CPI_2027_10_14', type: 'CPI', label: 'US CPI Release', timestampMs: Date.UTC(2027, 9, 14, 12, 30, 0) },
  { id: 'NFP_2027_11_05', type: 'NFP', label: 'US Non-Farm Payrolls', timestampMs: Date.UTC(2027, 10, 5, 12, 30, 0) },
  { id: 'CPI_2027_11_10', type: 'CPI', label: 'US CPI Release', timestampMs: Date.UTC(2027, 10, 10, 13, 30, 0) },
  { id: 'FOMC_2027_11_17', type: 'FOMC', label: 'FOMC Rate Decision', timestampMs: Date.UTC(2027, 10, 17, 19, 0, 0) },
  { id: 'NFP_2027_12_03', type: 'NFP', label: 'US Non-Farm Payrolls', timestampMs: Date.UTC(2027, 11, 3, 13, 30, 0) },
  { id: 'CPI_2027_12_10', type: 'CPI', label: 'US CPI Release', timestampMs: Date.UTC(2027, 11, 10, 13, 30, 0) },
  { id: 'FOMC_2027_12_15', type: 'FOMC', label: 'FOMC Rate Decision', timestampMs: Date.UTC(2027, 11, 15, 19, 0, 0) },
];

const EXPLICIT_TZ_ISO_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

function parseExplicitUtcIso(raw: string): number {
  const trimmed = raw.trim();
  if (!EXPLICIT_TZ_ISO_RE.test(trimmed)) {
    return Number.NaN;
  }
  return Date.parse(trimmed);
}

export function createMacroEvent(
  type: MacroEventType,
  isoUtc: string,
  label?: string
): MacroEventEntry {
  const timestampMs = parseExplicitUtcIso(isoUtc);
  if (!Number.isFinite(timestampMs)) {
    throw new Error(`Invalid macro event UTC timestamp (must include Z or explicit offset): ${isoUtc}`);
  }
  return {
    id: `${type}_${isoUtc}`,
    type,
    label: label ?? `${type} Release`,
    timestampMs,
  };
}

const SORTED_DEFAULT_MACRO_EVENTS: readonly MacroEventEntry[] = [...DEFAULT_MACRO_EVENTS_UTC].sort(
  (a, b) => a.timestampMs - b.timestampMs
);

let memoizedMacroRawJson: string | undefined;
let memoizedMacroEvents: readonly MacroEventEntry[] = SORTED_DEFAULT_MACRO_EVENTS;

function getMemoizedEnvMacroEvents(
  rawJson: string | undefined = process.env.MACRO_EVENTS_JSON
): readonly MacroEventEntry[] {
  const normalized = rawJson && rawJson.trim() !== '' ? rawJson : undefined;
  if (normalized === memoizedMacroRawJson) {
    return memoizedMacroEvents;
  }
  memoizedMacroRawJson = normalized;
  memoizedMacroEvents =
    normalized === undefined
      ? SORTED_DEFAULT_MACRO_EVENTS
      : loadMacroEventsFromEnv(normalized);
  return memoizedMacroEvents;
}

export function loadMacroEventsFromEnv(
  rawJson: string | undefined = process.env.MACRO_EVENTS_JSON
): MacroEventEntry[] {
  if (!rawJson || rawJson.trim() === '') {
    return [...SORTED_DEFAULT_MACRO_EVENTS];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    console.warn('[Apex v7] Failed to parse MACRO_EVENTS_JSON, falling back to default calendar:', err);
    return [...SORTED_DEFAULT_MACRO_EVENTS];
  }

  if (!Array.isArray(parsed)) {
    console.warn('[Apex v7] MACRO_EVENTS_JSON must be a JSON array, falling back to default calendar.');
    return [...SORTED_DEFAULT_MACRO_EVENTS];
  }

  const customEvents: MacroEventEntry[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const type = obj.type;
    if (type !== 'CPI' && type !== 'FOMC' && type !== 'NFP') continue;

    let timestampMs = typeof obj.timestampMs === 'number' ? obj.timestampMs : Number.NaN;
    if (!Number.isFinite(timestampMs) && typeof obj.isoUtc === 'string') {
      timestampMs = parseExplicitUtcIso(obj.isoUtc);
    }
    if (!Number.isFinite(timestampMs) && typeof obj.timestamp === 'string') {
      timestampMs = parseExplicitUtcIso(obj.timestamp);
    }
    if (!Number.isFinite(timestampMs) || timestampMs <= 0) continue;

    const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : `${type} Release`;
    const id =
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim()
        : `${type}_${new Date(timestampMs).toISOString()}`;
    customEvents.push({ id, type, label, timestampMs });
  }

  if (customEvents.length === 0) {
    console.warn('[Apex v7] MACRO_EVENTS_JSON contained no valid events, falling back to default calendar.');
    return [...SORTED_DEFAULT_MACRO_EVENTS];
  }

  const merged = new Map<string, MacroEventEntry>();
  for (const ev of DEFAULT_MACRO_EVENTS_UTC) {
    merged.set(ev.id, ev);
  }
  for (const ev of customEvents) {
    merged.set(ev.id, ev);
  }
  return Array.from(merged.values()).sort((a, b) => a.timestampMs - b.timestampMs);
}

function isAlreadySorted(events: readonly MacroEventEntry[]): boolean {
  for (let i = 1; i < events.length; i++) {
    if (events[i].timestampMs < events[i - 1].timestampMs) return false;
  }
  return true;
}

/**
 * Evaluates GATE-01 US Macro Stand-Down (`-60m` before to `+30m` after CPI / FOMC / NFP).
 */
export function evaluateMacroStandDown(
  nowMs: number = Date.now(),
  events?: readonly MacroEventEntry[],
  preWindowMs: number = MACRO_PRE_EVENT_MS,
  postWindowMs: number = MACRO_POST_EVENT_MS
): MacroStandDownStatus {
  const sorted: readonly MacroEventEntry[] =
    events === undefined
      ? getMemoizedEnvMacroEvents()
      : isAlreadySorted(events)
        ? events
        : [...events].sort((a, b) => a.timestampMs - b.timestampMs);

  let activeEvent: MacroEventEntry | null = null;
  let nextEvent: MacroEventEntry | null = null;

  const lastEventTsMs = sorted.length > 0 ? sorted[sorted.length - 1].timestampMs : 0;
  const scheduleExpired = sorted.length === 0 || nowMs > lastEventTsMs + postWindowMs;
  const scheduleExpiringSoon =
    !scheduleExpired && lastEventTsMs > 0 && lastEventTsMs - nowMs <= SCHEDULE_EXPIRY_WARNING_MS;

  for (const ev of sorted) {
    const startMs = ev.timestampMs - preWindowMs;
    const endMs = ev.timestampMs + postWindowMs;
    if (!activeEvent && nowMs >= startMs && nowMs <= endMs) {
      activeEvent = ev;
      continue;
    }
    if (ev.timestampMs > nowMs && (!activeEvent || ev.id !== activeEvent.id)) {
      nextEvent = ev;
      // Sorted ascending: once we found nextEvent (and any activeEvent window containing nowMs has already been checked or passed)
      if (activeEvent || startMs > nowMs) {
        break;
      }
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
      scheduleExpiringSoon,
      scheduleExpired,
    };
  }

  let reason: string;
  if (nextEvent) {
    const expiryNote = scheduleExpiringSoon ? ' [WARNUNG: Makro-Kalender läuft in <14 Tagen ab]' : '';
    reason = `Clear (next ${nextEvent.type} at ${new Date(nextEvent.timestampMs).toISOString()})${expiryNote}`;
  } else {
    reason = 'WARNUNG: Makro-Kalender abgelaufen — keine zukünftigen CPI/FOMC/NFP-Termine hinterlegt (MACRO_EVENTS_JSON aktualisieren)';
  }

  return {
    active: false,
    reason,
    currentEvent: null,
    nextEvent,
    windowStartMs: null,
    windowEndMs: null,
    scheduleExpiringSoon,
    scheduleExpired,
  };
}
