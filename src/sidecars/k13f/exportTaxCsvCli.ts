import fs from 'node:fs';
import path from 'node:path';
import { K13fSqliteStore } from './sqliteStore.ts';
import { computeTaxLedgerSummary, exportTaxLedgerToCsv } from './taxLedger.ts';
import type { K13fMode } from './types.ts';

if (fs.existsSync('.env')) {
  process.loadEnvFile?.('.env');
}

function parseArgs(argv: string[]): {
  dbPath: string;
  outPath?: string;
  year?: number;
  mode: K13fMode | 'ALL';
  help: boolean;
} {
  let dbPath = (process.env.K13F_SQLITE_DB_PATH ?? 'data/k13f_sidecar.sqlite').trim() || 'data/k13f_sidecar.sqlite';
  let outPath: string | undefined;
  let year: number | undefined;
  let mode: K13fMode | 'ALL' = 'ALL';
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') help = true;
    else if (a === '--db' && argv[i + 1]) dbPath = argv[++i];
    else if (a.startsWith('--db=')) dbPath = a.slice('--db='.length);
    else if (a === '--out' && argv[i + 1]) outPath = argv[++i];
    else if (a.startsWith('--out=')) outPath = a.slice('--out='.length);
    else if (a === '--year' && argv[i + 1]) year = Number(argv[++i]);
    else if (a.startsWith('--year=')) year = Number(a.slice('--year='.length));
    else if (a === '--mode' && argv[i + 1]) {
      const m = argv[++i].toUpperCase();
      if (m === 'SHADOW' || m === 'DEMO_LIVE' || m === 'LIVE' || m === 'ALL') mode = m;
      else throw new Error(`Invalid --mode "${m}". Expected SHADOW | DEMO_LIVE | LIVE | ALL`);
    } else if (a.startsWith('--mode=')) {
      const m = a.slice('--mode='.length).toUpperCase();
      if (m === 'SHADOW' || m === 'DEMO_LIVE' || m === 'LIVE' || m === 'ALL') mode = m;
      else throw new Error(`Invalid --mode "${m}". Expected SHADOW | DEMO_LIVE | LIVE | ALL`);
    }
  }

  if (year !== undefined && (!Number.isInteger(year) || year < 2020 || year > 2100)) {
    throw new Error(`Invalid --year "${String(year)}"`);
  }

  return { dbPath, outPath, year, mode, help };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`
Apex K13-F Spot Sidecar — § 23 EStG Tax Ledger CSV Exporter

Usage:
  npm run sidecar:k13f:export-tax-csv [-- --year 2027 --mode LIVE --out k13f_tax_2027.csv]
`);
    return;
  }

  const store = new K13fSqliteStore(args.dbPath);
  try {
    const entries = store.listTaxLedgerEntries({ mode: args.mode, year: args.year });
    const csv = exportTaxLedgerToCsv(entries);
    const summary = computeTaxLedgerSummary(entries);

    if (args.outPath) {
      const resolved = path.resolve(args.outPath);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      fs.writeFileSync(resolved, csv, 'utf8');
      console.log(
        `[K13-F Tax Export] Wrote ${entries.length} ledger rows to ${resolved} (disposals=${summary.disposals}, taxableEstg23=${summary.taxableDisposalsEstg23}, realizedGainLoss=$${summary.totalRealizedGainLossUsd.toFixed(2)}, fees=$${summary.totalFeesUsd.toFixed(2)})`
      );
    } else {
      process.stdout.write(csv);
      console.error(
        `[K13-F Tax Export] rows=${entries.length} acquisitions=${summary.acquisitions} disposals=${summary.disposals} taxableEstg23=${summary.taxableDisposalsEstg23} realizedGainLoss=$${summary.totalRealizedGainLossUsd.toFixed(2)}`
      );
    }
  } finally {
    store.close();
  }
}

try {
  main();
} catch (err) {
  console.error(`[K13-F Tax Export] Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
