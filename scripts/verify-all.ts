import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertOpsecHygiene } from '../src/server/verification/opsecHygiene.ts';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

function collectTsFiles(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === '.git' ||
      entry.name === '.agents'
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTsFiles(full, acc);
    } else if (/\.(ts|tsx|js|json)$/.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

function assertPortableRepoNoExternalPaths(): void {
  const files = [
    path.join(ROOT_DIR, 'server.ts'),
    ...collectTsFiles(path.join(ROOT_DIR, 'src')),
    ...collectTsFiles(path.join(ROOT_DIR, 'tests')),
    ...collectTsFiles(path.join(ROOT_DIR, 'scripts')),
  ];
  const forbiddenPatterns = [
    /\/home\/[a-zA-Z0-9_-]+/,
    /\/Users\/[a-zA-Z0-9_-]+/,
    /bybit_research_2y\.sqlite/,
  ];

  const offenders: string[] = [];
  for (const file of files) {
    if (path.resolve(file) === path.resolve(import.meta.filename)) continue;
    const content = fs.readFileSync(file, 'utf8');
    for (const pat of forbiddenPatterns) {
      if (pat.test(content)) {
        offenders.push(`${path.relative(ROOT_DIR, file)} matched ${pat}`);
      }
    }
  }

  if (offenders.length > 0) {
    throw new Error(
      `Portability gate failed — external machine paths found:\n  - ${offenders.join('\n  - ')}`
    );
  }
}

function runStep(label: string, cmd: string, args: string[], envOverrides?: Record<string, string>): void {
  console.log(`\n▶ ${label}`);
  execFileSync(cmd, args, {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    env: { ...process.env, ...envOverrides },
  });
}

function main(): void {
  const t0 = Date.now();
  console.log('====================================================================');
  console.log(' APEX v7.0 ZERO-UPSIE 5-GATE VERIFICATION SUITE (`verify:all`)');
  console.log('====================================================================');

  console.log('\n▶ [0/5] Portability, Standalone & OpSec Hygiene Check (0 external paths, 0 secrets)');
  assertPortableRepoNoExternalPaths();
  const opsec = assertOpsecHygiene(ROOT_DIR);
  console.log(
    `  ✓ Clean (100% standalone, portable & OpSec-safe across ${opsec.scannedFiles} files via ${opsec.source})`
  );

  runStep('[1/5] Strict TypeScript Contract Check (`tsc --noEmit`)', 'npm', ['run', 'lint']);
  runStep(
    '[2/5] Gates 1–4 Automated Suite (Unit + Hostile Bybit V5 Twin + Chaos Fuzzer + Full-Stack Parity)',
    'npm',
    ['test']
  );
  runStep('[3/5] Production Frontend Bundle (`vite build`)', 'npm', ['run', 'build']);
  runStep(
    '[4/5] Node 22 Native Production Cold-Boot Verification',
    process.execPath,
    ['--no-warnings', 'server.ts'],
    { NODE_ENV: 'production', APEX_V7_NO_LISTEN: '1' }
  );

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log('\n====================================================================');
  console.log(` ALL ZERO-UPSIE GATES PASSED IN ${elapsed}s`);
  console.log('====================================================================');
}

main();
