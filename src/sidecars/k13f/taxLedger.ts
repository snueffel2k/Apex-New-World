import type { K13fTaxLedgerEntry } from './types.ts';

export const TAX_CSV_HEADERS = [
  'id',
  'rebalance_date',
  'mode',
  'order_id',
  'event_type',
  'asset',
  'symbol',
  'reason',
  'qty',
  'unit_price_usd',
  'gross_proceeds_or_cost_usd',
  'fee_usd',
  'fee_raw',
  'fee_currency',
  'acquired_at_utc',
  'disposed_at_utc',
  'holding_days',
  'taxable_estg_23',
  'fifo_cost_basis_usd',
  'realized_gain_loss_usd',
  'created_at_utc',
] as const;

export interface TaxLedgerSummary {
  totalEntries: number;
  acquisitions: number;
  disposals: number;
  taxableDisposalsEstg23: number;
  taxFreeDisposalsOver1Year: number;
  totalGrossDisposalProceedsUsd: number;
  totalFifoCostBasisUsd: number;
  totalFeesUsd: number;
  totalRealizedGainLossUsd: number;
  taxableRealizedGainLossUsd: number;
}

function escapeCsvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  let s = String(value);
  // Prevent CSV spreadsheet formula injection when opened in Excel/LibreOffice
  if (/^[=+\-@\t\r]/.test(s) && typeof value === 'string') {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function formatNum(val: number | null | undefined, decimals = 8): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '';
  return val.toFixed(decimals);
}

/**
 * Formats immutable `k13f_tax_ledger` rows into RFC-4180 CSV suitable for German `§ 23 EStG`
 * tax reporting / CoinTracking / Blockpit / Steuerberater import.
 */
export function exportTaxLedgerToCsv(entries: readonly K13fTaxLedgerEntry[]): string {
  const lines: string[] = [TAX_CSV_HEADERS.join(',')];

  for (const e of entries) {
    const row = [
      escapeCsvCell(e.id ?? ''),
      escapeCsvCell(e.rebalanceDate),
      escapeCsvCell(e.mode),
      escapeCsvCell(e.orderId),
      escapeCsvCell(e.eventType),
      escapeCsvCell(e.asset),
      escapeCsvCell(e.symbol),
      escapeCsvCell(e.reason),
      escapeCsvCell(formatNum(e.qty, 8)),
      escapeCsvCell(formatNum(e.unitPriceUsd, 6)),
      escapeCsvCell(formatNum(e.grossProceedsOrCostUsd, 6)),
      escapeCsvCell(formatNum(e.feeUsd, 6)),
      escapeCsvCell(formatNum(e.feeRaw, 8)),
      escapeCsvCell(e.feeCurrency),
      escapeCsvCell(e.acquiredAtUtc),
      escapeCsvCell(e.disposedAtUtc ?? ''),
      escapeCsvCell(e.holdingDays ?? ''),
      escapeCsvCell(e.taxableEstg23 ? 'YES' : 'NO'),
      escapeCsvCell(formatNum(e.fifoCostBasisUsd, 6)),
      escapeCsvCell(formatNum(e.realizedGainLossUsd, 6)),
      escapeCsvCell(e.createdAtUtc),
    ];
    lines.push(row.join(','));
  }

  return `${lines.join('\n')}\n`;
}

export function computeTaxLedgerSummary(entries: readonly K13fTaxLedgerEntry[]): TaxLedgerSummary {
  let acquisitions = 0;
  let disposals = 0;
  let taxableDisposalsEstg23 = 0;
  let taxFreeDisposalsOver1Year = 0;
  let totalGrossDisposalProceedsUsd = 0;
  let totalFifoCostBasisUsd = 0;
  let totalFeesUsd = 0;
  let totalRealizedGainLossUsd = 0;
  let taxableRealizedGainLossUsd = 0;

  for (const e of entries) {
    totalFeesUsd += Number.isFinite(e.feeUsd) ? e.feeUsd : 0;
    if (e.eventType === 'ACQUISITION') {
      acquisitions += 1;
    } else {
      disposals += 1;
      totalGrossDisposalProceedsUsd += e.grossProceedsOrCostUsd;
      totalFifoCostBasisUsd += e.fifoCostBasisUsd ?? 0;
      const gain = e.realizedGainLossUsd ?? 0;
      totalRealizedGainLossUsd += gain;
      if (e.taxableEstg23) {
        taxableDisposalsEstg23 += 1;
        taxableRealizedGainLossUsd += gain;
      } else {
        taxFreeDisposalsOver1Year += 1;
      }
    }
  }

  return {
    totalEntries: entries.length,
    acquisitions,
    disposals,
    taxableDisposalsEstg23,
    taxFreeDisposalsOver1Year,
    totalGrossDisposalProceedsUsd: Number(totalGrossDisposalProceedsUsd.toFixed(6)),
    totalFifoCostBasisUsd: Number(totalFifoCostBasisUsd.toFixed(6)),
    totalFeesUsd: Number(totalFeesUsd.toFixed(6)),
    totalRealizedGainLossUsd: Number(totalRealizedGainLossUsd.toFixed(6)),
    taxableRealizedGainLossUsd: Number(taxableRealizedGainLossUsd.toFixed(6)),
  };
}
