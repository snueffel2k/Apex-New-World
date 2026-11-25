import { RefreshCw, Radar, Table2 } from 'lucide-react';
import type {
  ApiPositionsResponse,
  BreadthSnapshot,
  PureSignalV7,
} from '../shared/types.ts';

interface ScannerForensicsTabProps {
  breadth: BreadthSnapshot | null;
  signals: PureSignalV7[];
  positions: ApiPositionsResponse | null;
  authenticated: boolean;
  onTriggerScan: () => Promise<void>;
  onOpenPinModal: () => void;
  busyAction: string | null;
  scanResult: { type: 'ok' | 'err'; text: string } | null;
}

function formatPrice(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const abs = Math.abs(val);
  if (abs === 0) return '0';
  if (abs >= 1000) return val.toFixed(2);
  if (abs >= 1) return val.toFixed(4);
  if (abs >= 0.01) return val.toFixed(5);
  return val.toFixed(7);
}

export function ScannerForensicsTab({
  breadth,
  signals,
  positions,
  authenticated,
  onTriggerScan,
  onOpenPinModal,
  busyAction,
  scanResult,
}: ScannerForensicsTabProps) {
  const closed = positions?.closedPositions ?? [];
  const e1Signals = signals.filter((s) => s.passesE1Pure).slice(0, 20);

  return (
    <div className="space-y-5">
      {/* Manual Scan Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/60 p-4">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <Radar className="h-4 w-4 text-emerald-400" />
            40-Coin Pure Sensor Scanner & Forensik
          </h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Stündlicher Close-Scan (XX:00:05 UTC) · E1_PURE + 4h SuperTrend + Same-Side WT1 ≥ 24
          </p>
        </div>
        <button
          type="button"
          disabled={busyAction === 'scan'}
          onClick={() => (authenticated ? void onTriggerScan() : onOpenPinModal())}
          className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${busyAction === 'scan' ? 'animate-spin' : ''}`} />
          {busyAction === 'scan' ? 'Scanne 40 Coins...' : 'Manuellen Scan starten'}
        </button>
      </div>

      {scanResult && (
        <div
          className={`rounded-lg border px-4 py-2.5 font-mono text-xs ${
            scanResult.type === 'err'
              ? 'border-rose-500/40 bg-rose-950/30 text-rose-200'
              : 'border-emerald-500/30 bg-emerald-950/30 text-emerald-200'
          }`}
        >
          {scanResult.text}
        </div>
      )}

      {/* 40-Coin Universe Matrix */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-100">
            40-Coin Universe Matrix ({breadth?.symbols.length ?? 0} Symbole · EMA 480)
          </h3>
          <span className="font-mono text-xs text-slate-400">Grün = über EMA480 · Rot = darunter</span>
        </div>
        {!breadth || breadth.symbols.length === 0 ? (
          <div className="py-6 text-center text-xs text-slate-500">Keine Symbol-Daten geladen.</div>
        ) : (
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-8">
            {breadth.symbols.map((sym) => (
              <div
                key={sym.symbol}
                className={`rounded-lg border px-2.5 py-2 font-mono text-[11px] ${
                  sym.aboveEma480
                    ? 'border-emerald-500/30 bg-emerald-950/20 text-emerald-200'
                    : 'border-rose-500/30 bg-rose-950/20 text-rose-200'
                }`}
              >
                <div className="flex items-center justify-between font-bold">
                  <span>{sym.symbol.replace('USDT', '')}</span>
                  {sym.isMaj10 && (
                    <span className="rounded bg-slate-800 px-1 text-[9px] text-sky-300">M10</span>
                  )}
                </div>
                <div className="mt-0.5 truncate text-[10px] text-slate-400">
                  {formatPrice(sym.close)}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Recent E1_PURE Signals */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <h3 className="mb-3 text-sm font-semibold text-slate-100">
          Letzte E1_PURE Signale ({e1Signals.length})
        </h3>
        {e1Signals.length === 0 ? (
          <div className="py-4 text-center text-xs text-slate-500">Noch keine E1_PURE Signale gespeichert.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left font-mono text-xs">
              <thead className="border-b border-slate-800 text-[11px] text-slate-400">
                <tr>
                  <th className="py-2 pr-3">Zeit (UTC)</th>
                  <th className="py-2 pr-3">Symbol</th>
                  <th className="py-2 pr-3">Setup</th>
                  <th className="py-2 pr-3">4h ST</th>
                  <th className="py-2 pr-3">WT1</th>
                  <th className="py-2 pr-3">Entry</th>
                  <th className="py-2 pr-3">Swing16 SL</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {e1Signals.map((sig) => (
                  <tr key={sig.id} className="text-slate-200">
                    <td className="py-2 pr-3 text-slate-400">
                      {new Date(sig.entryTsMs).toISOString().slice(5, 16).replace('T', ' ')}
                    </td>
                    <td className="py-2 pr-3 font-bold">{sig.symbol}</td>
                    <td className="py-2 pr-3">
                      <span
                        className={
                          sig.action === 'LONG' ? 'text-emerald-400' : 'text-rose-400'
                        }
                      >
                        {sig.action} ({sig.setupName})
                      </span>
                    </td>
                    <td className="py-2 pr-3">{sig.htfTrend}</td>
                    <td className="py-2 pr-3">{sig.wt1.toFixed(1)}</td>
                    <td className="py-2 pr-3">{formatPrice(sig.entryPrice)}</td>
                    <td className="py-2 pr-3 text-rose-300">
                      {formatPrice(sig.swing16SlPrice)} ({sig.slDistPct.toFixed(2)}%)
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* True-R & Fee Forensics */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Table2 className="h-4 w-4 text-sky-400" />
          Fill-, Gebühren- & True-R-Forensik ({closed.length} geschlossene Trades)
        </h3>
        {closed.length === 0 ? (
          <div className="py-4 text-center text-xs text-slate-500">
            Noch keine geschlossenen Trades für die True-R-Forensik vorhanden.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left font-mono text-xs">
              <thead className="border-b border-slate-800 text-[11px] text-slate-400">
                <tr>
                  <th className="py-2 pr-3">Symbol</th>
                  <th className="py-2 pr-3">Side</th>
                  <th className="py-2 pr-3">Entry → Exit</th>
                  <th className="py-2 pr-3">Risk (1R)</th>
                  <th className="py-2 pr-3">Fees / Fund</th>
                  <th className="py-2 pr-3">PnL ($)</th>
                  <th className="py-2 pr-3">True-R</th>
                  <th className="py-2">Grund</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {closed.map((p) => (
                  <tr key={p.id} className="text-slate-200">
                    <td className="py-2 pr-3 font-bold">{p.symbol}</td>
                    <td className="py-2 pr-3">{p.side}</td>
                    <td className="py-2 pr-3">
                      {formatPrice(p.entryPrice)} → {formatPrice(p.exitPrice)}
                    </td>
                    <td className="py-2 pr-3">${p.riskUsd.toFixed(2)}</td>
                    <td className="py-2 pr-3 text-slate-400">
                      ${p.feesUsd.toFixed(2)} / ${p.fundingUsd.toFixed(2)}
                    </td>
                    <td
                      className={`py-2 pr-3 font-semibold ${
                        (p.realisedPnlUsd ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      ${(p.realisedPnlUsd ?? 0).toFixed(2)}
                    </td>
                    <td
                      className={`py-2 pr-3 font-bold ${
                        (p.trueR ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {p.trueR !== null ? `${p.trueR >= 0 ? '+' : ''}${p.trueR.toFixed(2)}R` : '—'}
                    </td>
                    <td className="py-2 text-slate-400">{p.closeReason ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
