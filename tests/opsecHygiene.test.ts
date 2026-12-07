import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  isAllowedIpv4,
  isSafePlaceholder,
  scanRepositoryOpsec,
  scanTextContent,
  scanTrackedPath,
} from '../src/server/verification/opsecHygiene.ts';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

test('scanTrackedPath blocks .agents metadata and secret .env files while allowing templates', () => {
  for (const forbidden of ['.agents/teamwork/handoff.md', '.agents', 'sub/.agents/x.md']) {
    const violations = scanTrackedPath(forbidden);
    assert.ok(
      violations.some((v) => v.code === 'OPSEC_TRACKED_AGENTS_METADATA'),
      `Expected OPSEC_TRACKED_AGENTS_METADATA for ${forbidden}`
    );
  }

  for (const forbiddenEnv of ['.env', '.env.local', '.env.production', 'deploy/.env']) {
    const violations = scanTrackedPath(forbiddenEnv);
    assert.ok(
      violations.some((v) => v.code === 'OPSEC_TRACKED_ENV_FILE'),
      `Expected OPSEC_TRACKED_ENV_FILE for ${forbiddenEnv}`
    );
  }

  for (const allowed of ['.env.example', '.env.sample', '.env.template', 'AGENTS.md', 'src/App.tsx']) {
    assert.deepEqual(scanTrackedPath(allowed), [], `Expected ${allowed} to be allowed`);
  }
});

test('scanTextContent catches live ntfy topics and allows safe placeholders', () => {
  const syntheticUrl = ['https://ntfy', 'sh/' + ['apex', 'nwo', 'deadbeef'].join('-')].join('.');
  const syntheticTopic = ['apex', 'nwo', 'a1b2c3d4'].join('-');
  const syntheticAssign = ['NTFY_TOPIC', '"prod-secret-99"'].join('=');

  for (const sample of [syntheticUrl, syntheticTopic, syntheticAssign]) {
    const violations = scanTextContent('docs/sample.md', sample);
    assert.ok(
      violations.some((v) => v.code === 'OPSEC_NTFY_LIVE_TOPIC'),
      'Expected OPSEC_NTFY_LIVE_TOPIC for synthetic live ntfy fixture'
    );
  }

  const safeLines = [
    'NTFY_BASE_URL="https://ntfy.sh"',
    'Push URL: https://ntfy.sh/<NTFY_TOPIC>',
    'Docs: https://ntfy.sh/your-secret-topic',
    'Docs: https://ntfy.sh/example-topic',
    'Placeholder: apex-nwo-<redacted>',
    'NTFY_TOPIC=""',
    'NTFY_TOPIC="CHANGE_ME"',
  ].join('\n');

  assert.deepEqual(scanTextContent('docs/safe.md', safeLines), []);
  assert.equal(isSafePlaceholder('<NTFY_TOPIC>'), true);
  assert.equal(isSafePlaceholder('CHANGE_ME'), true);
  assert.equal(isSafePlaceholder('prod-secret-99'), false);
});

test('scanTextContent catches Tailscale MagicDNS and cloud VPS hostnames while allowing safe docs', () => {
  const syntheticTailscale = ['https://', ['node-1', 'tail' + 'a1b2c3', 'ts', 'net'].join('.'), '/'].join('');
  const syntheticVpsHost = ['ubuntu', '2gb', 'hel1', '3'].join('-');

  for (const sample of [syntheticTailscale, syntheticVpsHost]) {
    const violations = scanTextContent('docs/sample.md', sample);
    assert.ok(
      violations.some((v) => v.code === 'OPSEC_TAILSCALE_OR_VPS_HOST'),
      'Expected OPSEC_TAILSCALE_OR_VPS_HOST for synthetic hostname fixture'
    );
  }

  const safeLines = [
    'runs-on: ubuntu-latest',
    'Tailscale Serve: https://<vps-host>.<tailnet>.ts.net/',
    'Example: https://my-host.tailnet.ts.net/',
  ].join('\n');

  assert.deepEqual(scanTextContent('docs/safe.md', safeLines), []);
});

test('scanTextContent distinguishes public/CGNAT IPv4s from allowed local, RFC, and test IPs', () => {
  const syntheticPublicIp = ['198', '18', '42', '77'].join('.');
  const syntheticCgnatIp = ['100', '88', '12', '34'].join('.');

  assert.equal(isAllowedIpv4(syntheticPublicIp), false);
  assert.equal(isAllowedIpv4(syntheticCgnatIp), false);

  for (const ip of [syntheticPublicIp, syntheticCgnatIp]) {
    const violations = scanTextContent('docs/sample.md', `whitelist ${ip}`);
    assert.ok(
      violations.some((v) => v.code === 'OPSEC_PUBLIC_IPV4'),
      'Expected OPSEC_PUBLIC_IPV4 for synthetic non-local IPv4 fixture'
    );
  }

  const allowedIps = [
    '127.0.0.1',
    '0.0.0.0',
    '10.0.0.99',
    '172.16.5.4',
    '192.168.1.10',
    '192.0.2.1',
    '198.51.100.42',
    '203.0.113.9',
    '1.2.3.4',
  ];

  for (const ip of allowedIps) {
    assert.equal(isAllowedIpv4(ip), true, `Expected ${ip} to be allowed`);
  }

  const safeText = [...allowedIps, 'version v1.2.3.4'].join('\n');
  assert.deepEqual(scanTextContent('docs/safe.md', safeText), []);
});

test('scanTextContent catches API-Key numeric IDs, hardcoded env secrets, private keys, and Healthchecks UUIDs', () => {
  const apiKeyIdLine = ['Bybit API-Key ', ['9876', '54321'].join(''), ' active'].join('');
  assert.ok(
    scanTextContent('docs/sample.md', apiKeyIdLine).some((v) => v.code === 'OPSEC_API_KEY_NUMERIC_ID')
  );

  const envSecretLine = ['BYBIT_API_SECRET', '"AbCdEf1234567890REAL"'].join('=');
  assert.ok(
    scanTextContent('docs/sample.md', envSecretLine).some((v) => v.code === 'OPSEC_HARDCODED_ENV_SECRET')
  );

  const privateKeyLine = '-----' + 'BEGIN OPENSSH PRIVATE KEY-----';
  assert.ok(
    scanTextContent('docs/sample.md', privateKeyLine).some((v) => v.code === 'OPSEC_PRIVATE_KEY_MATERIAL')
  );

  const hcUuidLine =
    'https://hc-ping.com/' + ['12345678', '1234', '4123', '8123', '1234567890ab'].join('-');
  assert.ok(
    scanTextContent('docs/sample.md', hcUuidLine).some((v) => v.code === 'OPSEC_HEALTHCHECKS_LIVE_UUID')
  );

  const safeEnvLines = [
    'BYBIT_API_KEY="YOUR_BYBIT_V5_API_KEY"',
    'BYBIT_API_KEY="DEIN_DEMO_KEY"',
    'OWNER_TOTP_SECRET="${secret}"',
    'HEARTBEAT_URL="https://hc-ping.com/DEINE_UUID"',
    'HEALTHCHECKS_PING_URL=',
  ].join('\n');

  assert.deepEqual(scanTextContent('docs/safe.md', safeEnvLines), []);
});

test('live repository OpSec hygiene invariant gate passes with zero violations and .agents ignored', () => {
  const report = scanRepositoryOpsec(ROOT_DIR);
  assert.ok(
    report.scannedFiles >= 50,
    `Expected at least 50 scanned files, got ${report.scannedFiles}`
  );
  assert.deepEqual(
    report.violations,
    [],
    `OpSec hygiene violations found:\n${report.violations
      .map((v) => `  - [${v.code}] ${v.file}${v.line !== undefined ? `:${v.line}` : ''} — ${v.detail}`)
      .join('\n')}`
  );

  // Verify zero self-exclusions: both the scanner and this test file must be self-clean
  for (const selfFile of [
    'src/server/verification/opsecHygiene.ts',
    'tests/opsecHygiene.test.ts',
  ]) {
    const content = fs.readFileSync(path.join(ROOT_DIR, selfFile), 'utf8');
    assert.deepEqual(
      scanTextContent(selfFile, content),
      [],
      `Expected ${selfFile} to pass self-scan with zero violations`
    );
  }

  const gitignore = fs.readFileSync(path.join(ROOT_DIR, '.gitignore'), 'utf8');
  const dockerignore = fs.readFileSync(path.join(ROOT_DIR, '.dockerignore'), 'utf8');
  assert.match(gitignore, /^\.agents\/?$/m, '.gitignore must ignore .agents');
  assert.match(dockerignore, /^\.agents\/?$/m, '.dockerignore must ignore .agents');

  if (fs.existsSync(path.join(ROOT_DIR, '.git'))) {
    execFileSync('git', ['check-ignore', '-q', '.agents/probe.md'], { cwd: ROOT_DIR });
    const trackedAgents = execFileSync('git', ['ls-files', '.agents'], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
    }).trim();
    assert.equal(trackedAgents, '', '.agents must have zero tracked files in Git');
  }
});
