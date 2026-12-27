/**
 * Parses a text/number input field strictly: empty or whitespace-only strings return `NaN`
 * (preventing JavaScript's `Number("") === 0` pitfall from silently disabling numeric safety gates).
 */
export function parseSafetyNumericInput(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed === '') return Number.NaN;
  return Number(trimmed);
}
