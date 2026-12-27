import fs from 'node:fs';
import path from 'node:path';

export const MAX_SUMMARY_JSON_LINES = 150;

export interface HandoverArtifactPayload {
  run_id: string;
  generated_at_iso: string;
  mode: 'smoke' | 'full';
  multiple_testing_K: number;
  manifest?: {
    pit_snapshot_id: string;
    universe_hash: string;
    specs_hash: string;
    pit_schedule_hash?: string;
  };
  gates: Record<string, string>;
  metrics: Record<string, unknown>;
  four_way_r?: Record<string, unknown>;
  correlations?: Record<string, Record<string, number>>;
  g1_to_g5?: Record<string, unknown>;
  notes?: string[];
}

export interface HandoverWriteResult {
  summaryJsonPath: string;
  briefingMdPath: string;
  mirroredBriefingPath: string | null;
  summaryLineCount: number;
  consoleBlock: string;
}

/**
 * Formats summary JSON compactly while strictly enforcing `<= 150` lines.
 * Falls back to tighter compaction (compact sub-objects -> single-line JSON) if needed.
 */
export function formatSummaryJsonBounded(
  payload: HandoverArtifactPayload,
  maxLines = MAX_SUMMARY_JSON_LINES
): string {
  const pretty = JSON.stringify(payload, null, 2);
  if (pretty.split('\n').length <= maxLines) return pretty;

  // Compact nested maps/arrays to one line per top-level field (omitting undefined properties like JSON.stringify)
  const lines: string[] = ['{'];
  const serializedEntries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(payload)) {
    const serialized = JSON.stringify(v);
    if (serialized !== undefined) {
      serializedEntries.push([k, serialized]);
    }
  }
  serializedEntries.forEach(([k, serialized], idx) => {
    const comma = idx < serializedEntries.length - 1 ? ',' : '';
    lines.push(`  ${JSON.stringify(k)}: ${serialized}${comma}`);
  });
  lines.push('}');
  const semiCompact = lines.join('\n');
  if (semiCompact.split('\n').length <= maxLines) return semiCompact;

  return JSON.stringify(payload);
}

/**
 * Deterministically writes `artifacts/<run_id>.summary.json` (<= 150 lines)
 * and `artifacts/<run_id>.briefing.md` (<= 1-2 pages), plus optional mirror copy.
 */
export function writeHandoverArtifacts(params: {
  runId: string;
  payload: HandoverArtifactPayload;
  briefingMarkdown: string;
  artifactsDir?: string;
  mirrorBriefingPath?: string;
  headlineLines?: string[];
}): HandoverWriteResult {
  const artifactsDir = params.artifactsDir ?? 'artifacts';
  fs.mkdirSync(artifactsDir, { recursive: true });

  const safeRunId = params.runId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const summaryJsonPath = path.join(artifactsDir, `${safeRunId}.summary.json`);
  const briefingMdPath = path.join(artifactsDir, `${safeRunId}.briefing.md`);

  const jsonText = formatSummaryJsonBounded(params.payload, MAX_SUMMARY_JSON_LINES);
  const lineCount = jsonText.split('\n').length;
  if (lineCount > MAX_SUMMARY_JSON_LINES) {
    throw new Error(
      `Summary JSON exceeded ${MAX_SUMMARY_JSON_LINES} lines (got ${lineCount})`
    );
  }

  fs.writeFileSync(summaryJsonPath, `${jsonText}\n`, 'utf8');
  fs.writeFileSync(briefingMdPath, `${params.briefingMarkdown.trim()}\n`, 'utf8');

  let mirroredBriefingPath: string | null = null;
  if (params.mirrorBriefingPath) {
    fs.mkdirSync(path.dirname(params.mirrorBriefingPath), { recursive: true });
    fs.writeFileSync(params.mirrorBriefingPath, `${params.briefingMarkdown.trim()}\n`, 'utf8');
    mirroredBriefingPath = params.mirrorBriefingPath;
  }

  const gatePairs = Object.entries(params.payload.gates)
    .map(([k, v]) => `${k}=${v}`)
    .join(' | ');
  const consoleLines = [
    `[RUN] ${params.payload.run_id} (${params.payload.mode}, K=${params.payload.multiple_testing_K})`,
    `[GATES] ${gatePairs}`,
    ...(params.headlineLines ?? []).slice(0, 6),
    `[JSON] ${summaryJsonPath} (${lineCount} lines)`,
    `[BRIEF] ${briefingMdPath}${mirroredBriefingPath ? ` (+ ${mirroredBriefingPath})` : ''}`,
  ];

  return {
    summaryJsonPath,
    briefingMdPath,
    mirroredBriefingPath,
    summaryLineCount: lineCount,
    consoleBlock: consoleLines.join('\n'),
  };
}

export interface TrialRegisterEntry {
  trial_id: string;
  sleeve: string;
  created_at: string;
  is_neighbor_check: boolean;
  preset: string;
  status: string;
  metrics: Record<string, unknown>;
  dsr: number | null;
}

export interface TrialRegisterFile {
  schemaVersion: number;
  K: number;
  updated_at: string;
  entry_schema: string[];
  trials: TrialRegisterEntry[];
}

export function loadTrialRegister(filePath = path.join('artifacts', 'trial_register.json')): TrialRegisterFile {
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw) as TrialRegisterFile;
  if (typeof parsed.K !== 'number' || !Array.isArray(parsed.trials)) {
    throw new Error(`Invalid trial_register.json schema at ${filePath}`);
  }
  return parsed;
}
