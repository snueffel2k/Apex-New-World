import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type OpsecViolationCode =
  | 'OPSEC_TRACKED_AGENTS_METADATA'
  | 'OPSEC_TRACKED_ENV_FILE'
  | 'OPSEC_NTFY_LIVE_TOPIC'
  | 'OPSEC_TAILSCALE_OR_VPS_HOST'
  | 'OPSEC_PUBLIC_IPV4'
  | 'OPSEC_API_KEY_NUMERIC_ID'
  | 'OPSEC_HARDCODED_ENV_SECRET'
  | 'OPSEC_PRIVATE_KEY_MATERIAL'
  | 'OPSEC_HEALTHCHECKS_LIVE_UUID';

export interface OpsecViolation {
  code: OpsecViolationCode;
  file: string;
  line?: number;
  detail: string;
}

export interface OpsecScanReport {
  source: 'git-ls-files' | 'fs-walk';
  scannedFiles: number;
  violations: OpsecViolation[];
}

const ALLOWED_ENV_BASENAMES = new Set(['.env.example', '.env.sample', '.env.template']);
const WALK_EXCLUDED_DIRS = new Set(['.git', 'node_modules', 'dist', '.agents', '.aistudio', 'data']);
const BINARY_EXTENSION_RE =
  /\.(?:png|jpe?g|gif|ico|webp|woff2?|ttf|pdf|sqlite|sqlite-wal|sqlite-shm|zip|gz)$/i;

const PLACEHOLDER_EXACT_RE =
  /^(?:your|dein|deine|replace|change[-_]?me|example|placeholder|redacted|dummy|sample|test[-_]?topic|my[-_]?topic|topic|docs|app|random|xxx+)$/i;

const PLACEHOLDER_TOKEN_RE =
  /(?:YOUR[-_]|DEIN[-_]|DEINE[-_]|REPLACE[-_]|CHANGE[-_]?ME|PLACEHOLDER|REDACTED|EXAMPLE[-_]|DUMMY[-_]|SAMPLE[-_]|<[^>]+>|\$\{[A-Za-z_][A-Za-z0-9_]*\})/i;

const NTFY_URL_TOPIC_RE = /https?:\/\/ntfy\.sh\/([A-Za-z0-9_.-]+)/gi;
const APEX_NWO_TOPIC_RE = /\bapex-nwo-([A-Za-z0-9_-]{4,})\b/gi;
const NTFY_TOPIC_ASSIGN_RE = /\bNTFY_TOPIC\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s#`)'",;]+))/gi;

const TAILSCALE_MAGIC_DNS_RE = /\b[a-z0-9][a-z0-9-]*\.tail[0-9a-f]{4,}\.ts\.net\b/gi;
const CLOUD_VPS_HOSTNAME_RE =
  /\b(?:ubuntu|debian|centos|rocky|alma)-\d+(?:mb|gb)-(?:hel1|fsn1|nbg1|ash|hil|sin)-\d+\b/gi;

const IPV4_CANDIDATE_RE = /(?<![\dv.])\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b(?![.\d])/g;

const API_KEY_NUMERIC_ID_RE =
  /\b(?:api[-_ ]?keys?\b[^\n]{0,80}\b(\d{7,12})\b|\b(\d{7,12})\b[^\n]{0,80}\bapi[-_ ]?keys?\b)/gi;

const SENSITIVE_ENV_ASSIGN_RE =
  /\b(BYBIT_API_KEY|BYBIT_API_SECRET|OWNER_PIN|APEX_VAULT_SECRET|OWNER_TOTP_SECRET|GEMINI_API_KEY|HEARTBEAT_URL|HEALTHCHECKS_PING_URL)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s#`)'",;]+))/g;

// Constructed dynamically so this guard file never matches its own rule.
const PRIVATE_KEY_HEADER_RE = new RegExp(
  '-----' + 'BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----'
);

const HEALTHCHECKS_UUID_RE =
  /https?:\/\/hc-ping\.com\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

export function isSafePlaceholder(raw: string): boolean {
  const cleaned = raw.trim().replace(/^["'`]+|["'`]+$/g, '').trim();
  if (cleaned.length === 0) return true;
  if (cleaned.startsWith('<') && cleaned.endsWith('>')) return true;
  if (/^\$(?:[A-Z_][A-Z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/.test(cleaned)) return true;
  if (/^\{[A-Za-z_][A-Za-z0-9_.-]*\}$/.test(cleaned)) return true;
  if (PLACEHOLDER_EXACT_RE.test(cleaned)) return true;
  if (PLACEHOLDER_TOKEN_RE.test(cleaned)) return true;
  return false;
}

export function isAllowedIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;

  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return true;
    if (part.length > 1 && part.startsWith('0')) return true;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return true;
    octets.push(num);
  }

  const [a, b, c, d] = octets;

  // Unspecified & loopback
  if (a === 0 && b === 0 && c === 0 && d === 0) return true;
  if (a === 127) return true;

  // RFC 1918 private networks
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;

  // Link-local
  if (a === 169 && b === 254) return true;

  // RFC 5737 documentation ranges
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;

  // Existing synthetic unit-test IP
  if (a === 1 && b === 2 && c === 3 && d === 4) return true;

  return false;
}

export function scanTrackedPath(relPath: string): OpsecViolation[] {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const violations: OpsecViolation[] = [];

  if (norm === '.agents' || norm.startsWith('.agents/') || norm.includes('/.agents/')) {
    violations.push({
      code: 'OPSEC_TRACKED_AGENTS_METADATA',
      file: norm,
      detail: 'Agent teamwork metadata path must never be tracked in Git',
    });
  }

  const base = path.posix.basename(norm);
  if (/^\.env(\..+)?$/i.test(base) && !ALLOWED_ENV_BASENAMES.has(base.toLowerCase())) {
    violations.push({
      code: 'OPSEC_TRACKED_ENV_FILE',
      file: norm,
      detail: 'Environment secret file must never be tracked in Git',
    });
  }

  return violations;
}

export function scanTextContent(relPath: string, content: string): OpsecViolation[] {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const baseName = path.posix.basename(norm);
  const violations: OpsecViolation[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const line = lines[i];

    // 1. Live ntfy.sh topic URLs, apex-nwo-* topics, or hardcoded NTFY_TOPIC assignments
    for (const match of line.matchAll(NTFY_URL_TOPIC_RE)) {
      const topic = match[1] ?? '';
      if (!isSafePlaceholder(topic)) {
        violations.push({
          code: 'OPSEC_NTFY_LIVE_TOPIC',
          file: norm,
          line: lineNum,
          detail: 'Non-placeholder ntfy.sh topic URL detected',
        });
      }
    }

    for (const match of line.matchAll(APEX_NWO_TOPIC_RE)) {
      const suffix = match[1] ?? '';
      if (!isSafePlaceholder(suffix)) {
        violations.push({
          code: 'OPSEC_NTFY_LIVE_TOPIC',
          file: norm,
          line: lineNum,
          detail: 'Non-placeholder apex-nwo-* notification topic detected',
        });
      }
    }

    for (const match of line.matchAll(NTFY_TOPIC_ASSIGN_RE)) {
      const val = match[1] ?? match[2] ?? match[3] ?? '';
      if (val.length > 0 && !isSafePlaceholder(val)) {
        violations.push({
          code: 'OPSEC_NTFY_LIVE_TOPIC',
          file: norm,
          line: lineNum,
          detail: 'Non-placeholder NTFY_TOPIC assignment detected',
        });
      }
    }

    // 2. Real Tailscale MagicDNS URLs or cloud provider VPS hostnames
    if (TAILSCALE_MAGIC_DNS_RE.test(line)) {
      violations.push({
        code: 'OPSEC_TAILSCALE_OR_VPS_HOST',
        file: norm,
        line: lineNum,
        detail: 'Real Tailscale MagicDNS hostname detected',
      });
    }
    TAILSCALE_MAGIC_DNS_RE.lastIndex = 0;

    if (CLOUD_VPS_HOSTNAME_RE.test(line)) {
      violations.push({
        code: 'OPSEC_TAILSCALE_OR_VPS_HOST',
        file: norm,
        line: lineNum,
        detail: 'Cloud provider VPS default hostname detected',
      });
    }
    CLOUD_VPS_HOSTNAME_RE.lastIndex = 0;

    // 3. Public or CGNAT IPv4 addresses (skip package-lock.json only)
    if (baseName !== 'package-lock.json') {
      for (const match of line.matchAll(IPV4_CANDIDATE_RE)) {
        const ip = match[0];
        if (!isAllowedIpv4(ip)) {
          violations.push({
            code: 'OPSEC_PUBLIC_IPV4',
            file: norm,
            line: lineNum,
            detail: 'Non-local public or CGNAT IPv4 address detected',
          });
        }
      }
    }

    // 4. Numeric API-Key IDs near API-Key terminology
    if (API_KEY_NUMERIC_ID_RE.test(line)) {
      violations.push({
        code: 'OPSEC_API_KEY_NUMERIC_ID',
        file: norm,
        line: lineNum,
        detail: 'Numeric exchange API-Key identifier detected',
      });
    }
    API_KEY_NUMERIC_ID_RE.lastIndex = 0;

    // 5. Hardcoded sensitive environment variable assignments
    for (const match of line.matchAll(SENSITIVE_ENV_ASSIGN_RE)) {
      const keyName = match[1];
      const val = match[2] ?? match[3] ?? match[4] ?? '';
      if (val.length > 0 && !isSafePlaceholder(val)) {
        violations.push({
          code: 'OPSEC_HARDCODED_ENV_SECRET',
          file: norm,
          line: lineNum,
          detail: `Non-placeholder value assigned to ${keyName}`,
        });
      }
    }

    // 6. Private key PEM material
    if (PRIVATE_KEY_HEADER_RE.test(line)) {
      violations.push({
        code: 'OPSEC_PRIVATE_KEY_MATERIAL',
        file: norm,
        line: lineNum,
        detail: 'Private key PEM block header detected',
      });
    }

    // 7. Live Healthchecks.io RFC-4122 UUID ping URLs
    if (HEALTHCHECKS_UUID_RE.test(line)) {
      violations.push({
        code: 'OPSEC_HEALTHCHECKS_LIVE_UUID',
        file: norm,
        line: lineNum,
        detail: 'Live Healthchecks.io UUID ping URL detected',
      });
    }
    HEALTHCHECKS_UUID_RE.lastIndex = 0;
  }

  return violations;
}

function walkDirectory(rootDir: string, currentDir: string, acc: string[]): void {
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (WALK_EXCLUDED_DIRS.has(entry.name)) continue;
      walkDirectory(rootDir, full, acc);
    } else if (entry.isFile()) {
      acc.push(path.relative(rootDir, full).replace(/\\/g, '/'));
    }
  }
}

export function listRepoFilesForOpsec(
  rootDir: string
): { source: 'git-ls-files' | 'fs-walk'; files: string[] } {
  const gitPath = path.join(rootDir, '.git');
  if (fs.existsSync(gitPath)) {
    try {
      const raw = execFileSync('git', ['ls-files', '-z'], {
        cwd: rootDir,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
      const files = raw
        .split('\0')
        .map((f) => f.trim())
        .filter((f) => f.length > 0);
      return { source: 'git-ls-files', files };
    } catch {
      // Fallback to directory walk if git binary is unavailable.
    }
  }

  const files: string[] = [];
  walkDirectory(rootDir, rootDir, files);
  return { source: 'fs-walk', files };
}

export function scanRepositoryOpsec(rootDir: string): OpsecScanReport {
  const { source, files } = listRepoFilesForOpsec(rootDir);
  const violations: OpsecViolation[] = [];
  let scannedFiles = 0;

  for (const relPath of files) {
    violations.push(...scanTrackedPath(relPath));

    const fullPath = path.join(rootDir, relPath);
    if (!fs.existsSync(fullPath)) continue;

    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) continue;
    if (BINARY_EXTENSION_RE.test(relPath)) continue;

    const buf = fs.readFileSync(fullPath);
    if (buf.includes(0)) continue;

    scannedFiles += 1;
    violations.push(...scanTextContent(relPath, buf.toString('utf8')));
  }

  return {
    source,
    scannedFiles,
    violations,
  };
}

export function assertOpsecHygiene(rootDir: string): OpsecScanReport {
  const report = scanRepositoryOpsec(rootDir);
  if (report.violations.length > 0) {
    const formatted = report.violations.map((v) => {
      const loc = v.line !== undefined ? `${v.file}:${v.line}` : v.file;
      return `[${v.code}] ${loc} — ${v.detail}`;
    });
    throw new Error(
      `OpSec hygiene gate failed (${report.violations.length} violation(s) across ${report.scannedFiles} files via ${report.source}):\n  - ${formatted.join('\n  - ')}`
    );
  }
  return report;
}
