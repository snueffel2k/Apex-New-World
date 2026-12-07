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

async function runColdBootVerification(): Promise<void> {
  console.log('\n▶ [4/5] Node 22 Native Production Cold-Boot Verification (`createApexV7Server`)');
  const { createApexV7Server } = await import('../server.ts');
  const srv = await createApexV7Server({
    dbPath: ':memory:',
    enableFrontend: true,
    startWatchdog: false,
    runInitialScan: false,
    env: {
      NODE_ENV: 'production',
      BYBIT_ENV: 'DEMO',
      EXECUTION_MODE: 'SHADOW',
      OWNER_PIN: '12345678',
      APEX_VAULT_SECRET: 'cold-boot-verify-secret-32-chars!!',
    },
  });

  const httpSrv = await srv.start(0);
  try {
    const addr = httpSrv.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Cold-boot server failed to bind an ephemeral TCP port');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const healthRes = await fetch(`${baseUrl}/api/health`);
    if (healthRes.status !== 200) {
      throw new Error(`Cold-boot /api/health returned HTTP ${healthRes.status}`);
    }
    const xfo = healthRes.headers.get('x-frame-options');
    if (xfo !== 'DENY') {
      throw new Error(`Cold-boot missing X-Frame-Options: DENY (got ${String(xfo)})`);
    }
    const healthJson = (await healthRes.json()) as { ok?: boolean; service?: string };
    if (!healthJson.ok) {
      throw new Error(`Cold-boot /api/health payload not ok: ${JSON.stringify(healthJson)}`);
    }

    const indexRes = await fetch(`${baseUrl}/`);
    if (indexRes.status !== 200) {
      throw new Error(`Cold-boot GET / returned HTTP ${indexRes.status}`);
    }
    const html = await indexRes.text();
    if (!html.includes('<div id="root">')) {
      throw new Error('Cold-boot GET / did not serve built dist/index.html');
    }

    console.log(`  ✓ Cold-boot OK (${baseUrl}/api/health -> 200, X-Frame-Options=DENY, dist/index.html served)`);
  } finally {
    await srv.shutdown();
  }
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log('====================================================================');
  console.log(' APEX v7.1 ZERO-UPSIE 5-GATE VERIFICATION SUITE (`verify:all`)');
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
  await runColdBootVerification();

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log('\n====================================================================');
  console.log(` ALL ZERO-UPSIE GATES PASSED IN ${elapsed}s`);
  console.log('====================================================================');
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
