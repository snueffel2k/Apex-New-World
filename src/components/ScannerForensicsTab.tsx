import { lazy, Suspense, useMemo, useState } from 'react';
import {
  Activity,
  ArrowDownUp,
  ClipboardList,
  Filter,
  Maximize2,
  Radar,
  RefreshCw,
  ShieldCheck,
  Table2,
} from 'lucide-react';
import type {
  ApiAttributionResponse,
  ApiPositionsResponse,
  BreadthSnapshot,
  GateScorecardRow,
  HealthSeverity,
  OrderRecord,
  PositionRecord,
  PureSignalV7,
  SleeveDriftReport,
  SleeveId,
} from '../shared/types.ts';
import type { InspectedTrade } from './TradeChartModal.tsx';
import { InfoTip } from './InfoTip.tsx';

const TradeChartModal = lazy(() =>
  import('./TradeChartModal.tsx').then((m) => ({ default: m.TradeChartModal }))
);

interface ScannerForensicsTabProps {
  breadth: BreadthSnapshot | null;
  signals: PureSignalV7[];
  rejectedSignals: PureSignalV7[];
  positions: ApiPositionsResponse | null;
  attribution?: ApiAttributionResponse | null;
  lastScanAtMs: number | null;
  authenticated: boolean;
  onTriggerScan: () => Promise<void>;
  onOpenPinModal: () => void;
  busyAction: string | null;
  scanResult: { type: 'ok' | 'err'; text: string } | null;
  defaultTrailR?: number;
  defaultActivationR?: number;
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

function formatUtcShort(tsMs: number | null): string {
  if (!tsMs) return '—';
  return new Date(tsMs).toISOString().slice(5, 16).replace('T', ' ');
}

function formatUtcFull(tsMs: number | null): string {
  if (!tsMs) return '—';
  return new Date(tsMs).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function getHeatmapStyle(distPct: number): { backgroundColor: string; borderColor: string } {
  const clamped = Math.max(-25, Math.min(25, distPct));
  const intensity = Math.min(1, Math.abs(clamped) / 22);
  const bgAlpha = 0.1 + intensity * 0.48;
  const borderAlpha = 0.22 + intensity * 0.58;
  if (distPct >= 0) {
    return {
      backgroundColor: `rgba(16, 185, 129, ${bgAlpha.toFixed(3)})`,
      borderColor: `rgba(52, 211, 153, ${borderAlpha.toFixed(3)})`,
    };
  }
  return {
    backgroundColor: `rgba(244, 63, 94, ${bgAlpha.toFixed(3)})`,
    borderColor: `rgba(251, 113, 133, ${borderAlpha.toFixed(3)})`,
  };
}

function SleeveBadge({ sleeve }: { sleeve?: SleeveId }) {
  const isS4b = sleeve === 'S4B_XSEC';
  return (
    <span
      title={isS4b ? 'Sleeve 2: S4B_XSEC (00:00 UTC)' : 'Sleeve 1: E1_PURE (1h H-Div)'}
      className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
        isS4b
          ? 'border-violet-500/40 bg-violet-500/15 text-violet-300'
          : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
      }`}
    >
      {isS4b ? 'S4B' : 'E1'}
    </span>
  );
}

function formatRejectBadge(reason: string): { label: string; className: string } {
  if (reason === 'LONDON_SWEEP_WINDOW') {
    return {
      label: 'London Sweep (07–13 UTC)',
      className: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
    };
  }
  if (reason.startsWith('GUARD2_ADVERSE_FUNDING_VETO')) {
    const detail = reason.replace(/^GUARD2_ADVERSE_FUNDING_VETO_?/, '').replaceAll('_', ' ');
    return {
      label: detail ? `GUARD-2: Crowded Funding (${detail})` : 'GUARD-2: Crowded Funding',
      className: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
    };
  }
  if (reason.startsWith('GUARD2_S4B_WIDE_SL')) {
    const detail = reason.replace(/^GUARD2_S4B_WIDE_SL_?/, '').replaceAll('_', ' ');
    return {
      label: detail ? `GUARD-2: S4B SL > 4.5% (${detail})` : 'GUARD-2: S4B SL > 4.5%',
      className: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
    };
  }
  if (reason.startsWith('HTF_TREND_')) {
    return {
      label: reason.replace('HTF_TREND_', '4h ST: ').replace('_NEQ_', ' ≠ '),
      className: 'border-sky-500/40 bg-sky-500/15 text-sky-300',
    };
  }
  if (reason.startsWith('WT1_SAME_SIDE_FAIL_')) {
    return {
      label: `WT1 < 24 (${reason.replace('WT1_SAME_SIDE_FAIL_', '')})`,
      className: 'border-violet-500/40 bg-violet-500/15 text-violet-300',
    };
  }
  return {
    label: reason,
    className: 'border-slate-700 bg-slate-800/80 text-slate-300',
  };
}

function orderStatusBadge(status: OrderRecord['status']): string {
  switch (status) {
    case 'FILLED':
      return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300';
    case 'PENDING_LIMIT':
      return 'border-amber-500/40 bg-amber-500/15 text-amber-300';
    case 'EXPIRED':
      return 'border-slate-600 bg-slate-800 text-slate-300';
    case 'CANCELLED':
    case 'REJECTED':
      return 'border-rose-500/40 bg-rose-500/15 text-rose-300';
  }
}

function severityBadge(severity: HealthSeverity): { label: string; className: string } {
  switch (severity) {
    case 'OK':
      return { label: 'OK', className: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300' };
    case 'WARN':
      return { label: 'BEOBACHTEN', className: 'border-amber-500/40 bg-amber-500/15 text-amber-300' };
    case 'ALERT':
      return { label: 'DRIFT-ALARM', className: 'border-rose-500/40 bg-rose-500/15 text-rose-300' };
    default:
      return { label: 'KALIBRIERT', className: 'border-slate-700 bg-slate-800/80 text-slate-300' };
  }
}

function driftStatusBadge(status: SleeveDriftReport['status']): { label: string; className: string } {
  switch (status) {
    case 'IN_BAND':
      return { label: 'IM 90%-BAND', className: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300' };
    case 'WATCH':
      return { label: 'BEOBACHTEN (N<50)', className: 'border-amber-500/40 bg-amber-500/15 text-amber-300' };
    case 'DRIFT_ALERT':
      return { label: 'EDGE-DRIFT!', className: 'border-rose-500/40 bg-rose-500/15 text-rose-300' };
    default:
      return { label: 'STICHPROBE <15', className: 'border-slate-700 bg-slate-800/80 text-slate-300' };
  }
}

function gateVerdictBadge(verdict: GateScorecardRow['verdict']): { label: string; className: string } {
  switch (verdict) {
    case 'PROTECTING':
      return { label: 'SCHÜTZT KAPITAL', className: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300' };
    case 'REVIEW_LEAK':
      return { label: 'ALPHA-LECK PRÜFEN', className: 'border-amber-500/40 bg-amber-500/15 text-amber-300' };
    case 'NEUTRAL':
      return { label: 'NEUTRAL', className: 'border-sky-500/40 bg-sky-500/15 text-sky-300' };
    default:
      return { label: 'SAMMELT (N<15)', className: 'border-slate-700 bg-slate-800/80 text-slate-400' };
  }
}

export function ScannerForensicsTab({
  breadth,
  signals,
  rejectedSignals,
  positions,
  attribution,
  lastScanAtMs,
  authenticated,
  onTriggerScan,
  onOpenPinModal,
  busyAction,
  scanResult,
  defaultTrailR = 1.4,
  defaultActivationR = 0.4,
}: ScannerForensicsTabProps) {
  const [sortByHeat, setSortByHeat] = useState(true);
  const [signalView, setSignalView] = useState<'passed' | 'rejected'>('passed');
  const [inspectedTrade, setInspectedTrade] = useState<InspectedTrade | null>(null);

  const closed = positions?.closedPositions ?? [];
  const recentOrders = positions?.recentOrders ?? [];
  const e1Signals = signals.filter((s) => s.passesE1Pure).slice(0, 25);
  const blockedSignals = rejectedSignals.slice(0, 30);
  const gateScorecard = attribution?.gateScorecard ?? [];
  const driftReport = attribution?.driftReport ?? null;

  const heatmapTiles = useMemo(() => {
    if (!breadth) return [];
    const enriched = breadth.symbols.map((sym) => {
      const distPct = sym.ema480 > 0 ? ((sym.close - sym.ema480) / sym.ema480) * 100 : 0;
      return { ...sym, distPct };
    });
    if (sortByHeat) {
      enriched.sort((a, b) => b.distPct - a.distPct);
    }
    return enriched;
  }, [breadth, sortByHeat]);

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
            Dual-Sleeve Scan (E1_PURE 1h + S4B_XSEC 00:00 UTC · GUARD-2) · 4h SuperTrend + Same-Side WT1 ≥ 24 ·{' '}
            <span className="font-mono text-slate-300">Letzter Scan: {formatUtcFull(lastScanAtMs)}</span>
          </p>
        </div>
        <button
          type="button"
          disabled={busyAction === 'scan'}
          onClick={() => (authenticated ? void onTriggerScan() : onOpenPinModal())}
          className="inline-flex items-center gap-2 rounded-lg bg-emerald-700 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-emerald-800 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${busyAction === 'scan' ? 'animate-spin' : ''}`} />
          {busyAction === 'scan' ? 'Scanne 40 Coins...' : 'Forensik-Scan (ohne Mid-Hour Orders)'}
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

      {/* 40-Coin EMA480 Heatmap */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">
              40-Coin Universe Heatmap ({heatmapTiles.length} Symbole · Abstand zur 20d EMA 480)
            </h3>
            <p className="mt-0.5 font-mono text-[11px] text-slate-400">
              Farbintensität = % Abstand zur EMA 480 · Hover zeigt exakten Close & EMA 480
            </p>
          </div>
          <div className="flex items-center gap-3">
            <div className="hidden items-center gap-1.5 font-mono text-[10px] text-slate-400 sm:flex">
              <span className="text-rose-300">-20%</span>
              <span className="h-2.5 w-24 rounded-full bg-gradient-to-r from-rose-500/80 via-slate-800 to-emerald-500/80 ring-1 ring-slate-700" />
              <span className="text-emerald-300">+20%</span>
            </div>
            <button
              type="button"
              onClick={() => setSortByHeat((prev) => !prev)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 font-mono text-[11px] text-slate-300 transition hover:border-slate-500"
            >
              <ArrowDownUp className="h-3 w-3 text-emerald-400" />
              {sortByHeat ? 'Sortiert: % Abstand' : 'Sortiert: Standard'}
            </button>
          </div>
        </div>
        {heatmapTiles.length === 0 ? (
          <div className="py-6 text-center text-xs text-slate-500">Keine Symbol-Daten geladen.</div>
        ) : (
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-8">
            {heatmapTiles.map((sym) => (
              <div
                key={sym.symbol}
                style={getHeatmapStyle(sym.distPct)}
                title={`${sym.symbol}\nClose: ${formatPrice(sym.close)}\nEMA 480: ${formatPrice(sym.ema480)}\nAbstand: ${sym.distPct >= 0 ? '+' : ''}${sym.distPct.toFixed(2)}%`}
                className="rounded-lg border px-2.5 py-2 font-mono text-[11px] transition hover:brightness-125"
              >
                <div className="flex items-center justify-between font-bold text-slate-100">
                  <span>{sym.symbol.replace('USDT', '')}</span>
                  {sym.isMaj10 && (
                    <span className="rounded bg-slate-950/60 px-1 text-[9px] text-sky-300">M10</span>
                  )}
                </div>
                <div
                  className={`mt-1 text-xs font-bold ${
                    sym.distPct >= 0 ? 'text-emerald-200' : 'text-rose-200'
                  }`}
                >
                  {sym.distPct >= 0 ? '+' : ''}
                  {sym.distPct.toFixed(1)}%
                </div>
                <div className="mt-0.5 truncate text-[10px] text-slate-300/80">
                  {formatPrice(sym.close)}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Signal & Gate Forensics (E1_PURE Passed vs. Intercepted/Blocked) */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <Filter className="h-4 w-4 text-emerald-400" />
            <span>Signal- & Gate-Forensik</span>
            <InfoTip
              text="Freigegeben = Coin-Sensor bestanden (4h ST + WT1 + GUARD-2). Ob danach eine Order platziert wird, hängt zusätzlich von 20d Market Breadth, Symbol-/Slot-Lock und Maker-Fill ab (siehe Order-Protokoll unten)."
              label="Erklärung Signal-Forensik"
            />
          </h3>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSignalView('passed')}
              className={`rounded-lg border px-2.5 py-1 font-mono text-xs font-semibold transition ${
                signalView === 'passed'
                  ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200'
                  : 'border-slate-800 bg-slate-900/60 text-slate-400 hover:text-slate-200'
              }`}
            >
              Dual-Sleeve Freigegeben
            </button>
            <button
              type="button"
              onClick={() => setSignalView('rejected')}
              className={`rounded-lg border px-2.5 py-1 font-mono text-xs font-semibold transition ${
                signalView === 'rejected'
                  ? 'border-amber-500/50 bg-amber-500/15 text-amber-200'
                  : 'border-slate-800 bg-slate-900/60 text-slate-400 hover:text-slate-200'
              }`}
            >
              Abgefangen / Geblockt
            </button>
          </div>
        </div>

        {signalView === 'passed' ? (
          e1Signals.length === 0 ? (
            <div className="py-4 text-center text-xs text-slate-500">
              Noch keine freigegebenen Dual-Sleeve Signale gespeichert.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left font-mono text-xs">
                <thead className="border-b border-slate-800 text-[11px] text-slate-400">
                  <tr>
                    <th className="py-2 pr-3">Zeit (UTC)</th>
                    <th className="py-2 pr-3">Sleeve</th>
                    <th className="py-2 pr-3">Symbol</th>
                    <th className="py-2 pr-3">Setup</th>
                    <th className="py-2 pr-3">4h ST</th>
                    <th className="py-2 pr-3">WT1</th>
                    <th className="py-2 pr-3">Entry</th>
                    <th className="py-2 pr-3">Stop-Loss</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {e1Signals.map((sig) => (
                    <tr key={sig.id} className="text-slate-200">
                      <td className="py-2 pr-3 text-slate-400">{formatUtcShort(sig.entryTsMs)}</td>
                      <td className="py-2 pr-3">
                        <SleeveBadge sleeve={sig.sleeve} />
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
          )
        ) : blockedSignals.length === 0 ? (
          <div className="py-4 text-center text-xs text-slate-500">
            Noch keine abgefangenen Signale protokolliert — starte einen Scan oder warte auf den nächsten XX:00:05 UTC Close.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left font-mono text-xs">
              <thead className="border-b border-slate-800 text-[11px] text-slate-400">
                <tr>
                  <th className="py-2 pr-3">Zeit (UTC)</th>
                  <th className="py-2 pr-3">Sleeve</th>
                  <th className="py-2 pr-3">Symbol</th>
                  <th className="py-2 pr-3">Roh-Setup</th>
                  <th className="py-2 pr-3">4h ST</th>
                  <th className="py-2 pr-3">WT1</th>
                  <th className="py-2">Abgefangen durch Gate</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {blockedSignals.map((sig) => (
                  <tr key={sig.id} className="text-slate-300">
                    <td className="py-2 pr-3 text-slate-400">{formatUtcShort(sig.entryTsMs)}</td>
                    <td className="py-2 pr-3">
                      <SleeveBadge sleeve={sig.sleeve} />
                    </td>
                    <td className="py-2 pr-3 font-bold text-slate-200">{sig.symbol}</td>
                    <td className="py-2 pr-3">
                      <span
                        className={sig.action === 'LONG' ? 'text-emerald-400/80' : 'text-rose-400/80'}
                      >
                        {sig.action} ({sig.setupName})
                      </span>
                    </td>
                    <td className="py-2 pr-3">{sig.htfTrend}</td>
                    <td className="py-2 pr-3">{sig.wt1.toFixed(1)}</td>
                    <td className="py-2">
                      <div className="flex flex-wrap gap-1">
                        {sig.rejectReasons.map((reason) => {
                          const badge = formatRejectBadge(reason);
                          return (
                            <span
                              key={reason}
                              className={`rounded border px-1.5 py-0.5 text-[10px] ${badge.className}`}
                            >
                              {badge.label}
                            </span>
                          );
                        })}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Feature 3: Live-vs.-Backtest 2-Tier Drift-Monitor */}
      {driftReport && (
        <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                <Activity className="h-4 w-4 text-cyan-400" />
                Live-vs.-Backtest Drift-Monitor (2-Stufen · Anti-Fehlalarm)
              </h3>
              <p className="mt-0.5 font-mono text-[11px] text-slate-400">
                Referenz: {driftReport.referenceSource} · Stufe 1 ab N≥10 (Physik), Stufe 2 als N-abhängiger 90%-Korridor
              </p>
            </div>
            {(() => {
              const b = severityBadge(driftReport.overallStatus);
              return (
                <span className={`rounded border px-2 py-0.5 font-mono text-[11px] font-semibold ${b.className}`}>
                  Gesamt: {b.label}
                </span>
              );
            })()}
          </div>

          {/* Tier 1: Execution Physics */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {driftReport.executionPhysics.map((chk) => {
              const badge = severityBadge(chk.severity);
              return (
                <div
                  key={chk.id}
                  title={chk.detail}
                  className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 font-mono text-xs"
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-[11px] text-slate-400">{chk.label}</span>
                    <span className={`rounded border px-1.5 py-0.5 text-[9px] font-semibold ${badge.className}`}>
                      {badge.label}
                    </span>
                  </div>
                  <div className="mt-1.5 flex items-baseline justify-between">
                    <span className="text-sm font-bold text-slate-100">{chk.actualFormatted}</span>
                    <span className="text-[10px] text-slate-500">Ref {chk.referenceFormatted}</span>
                  </div>
                  <div className="mt-1 text-[10px] text-slate-400 leading-snug">{chk.detail}</div>
                </div>
              );
            })}
          </div>

          {/* Tier 2: Sleeve Edge Corridors */}
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
            {driftReport.sleeves.map((sl) => {
              const badge = driftStatusBadge(sl.status);
              return (
                <div
                  key={sl.scope}
                  className="rounded-lg border border-slate-800 bg-slate-950/50 p-3 font-mono text-xs space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="font-sans text-xs font-semibold text-slate-200">{sl.label}</span>
                    <span className={`rounded border px-1.5 py-0.5 text-[9px] font-semibold ${badge.className}`}>
                      {badge.label}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-slate-400">
                      N={sl.closedCount} · WR {sl.winRatePct !== null ? `${sl.winRatePct.toFixed(1)}%` : '—'}
                    </span>
                    <span
                      className={`font-bold ${
                        sl.avgTrueR === null
                          ? 'text-slate-400'
                          : sl.avgTrueR >= 0
                            ? 'text-emerald-400'
                            : 'text-rose-400'
                      }`}
                    >
                      Ø {sl.avgTrueR !== null ? `${sl.avgTrueR >= 0 ? '+' : ''}${sl.avgTrueR.toFixed(3)}R` : '—'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[10px] text-slate-500">
                    <span>Ref: +{sl.referenceAvgR.toFixed(3)}R</span>
                    <span>
                      90%-Band:{' '}
                      {sl.band
                        ? `[${sl.band.p05AvgR.toFixed(2)}R .. +${sl.band.p90AvgR.toFixed(2)}R]`
                        : 'ab N=15'}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/60 pt-1.5 text-[10px] text-slate-400">
                    <span>
                      W-Miss:{' '}
                      {sl.winnerMissRatePct !== null
                        ? `${sl.winnerMissRatePct.toFixed(1)}% (${sl.missedWinsCount}/${sl.potentialWinsCount})`
                        : '—'}
                      {sl.loserMissRatePct !== null ? ` · L ${sl.loserMissRatePct.toFixed(1)}%` : ''}
                    </span>
                    <span>
                      Stop-Slip:{' '}
                      {sl.stopSlippageMedianBps !== null && sl.stopSlippageP95Bps !== null
                        ? `Med ${sl.stopSlippageMedianBps >= 0 ? '+' : ''}${sl.stopSlippageMedianBps.toFixed(1)} / P95 ${sl.stopSlippageP95Bps >= 0 ? '+' : ''}${sl.stopSlippageP95Bps.toFixed(1)} bp (N=${sl.stopSlippageSampleSize})`
                        : '—'}
                    </span>
                  </div>
                  <div className="text-[10px] text-slate-400">{sl.summary}</div>
                </div>
              );
            })}
          </div>

          {/* Gate #1 Altcoin Execution Cost Strip (ex-BTC/ETH/SOL) */}
          {driftReport.altcoinGate1 && (
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 font-mono text-[11px] text-slate-300 flex flex-wrap items-center justify-between gap-2">
              <span className="font-sans font-semibold text-slate-200">
                Gate #1 Altcoin-Kosten (ex-BTC/ETH/SOL):
              </span>
              <span>
                Stop-Slip Med{' '}
                <strong className="text-slate-100">
                  {driftReport.altcoinGate1.stopSlippageMedianBps !== null
                    ? `${driftReport.altcoinGate1.stopSlippageMedianBps >= 0 ? '+' : ''}${driftReport.altcoinGate1.stopSlippageMedianBps.toFixed(1)} bp`
                    : '—'}
                </strong>{' '}
                / P95{' '}
                {driftReport.altcoinGate1.stopSlippageP95Bps !== null
                  ? `${driftReport.altcoinGate1.stopSlippageP95Bps >= 0 ? '+' : ''}${driftReport.altcoinGate1.stopSlippageP95Bps.toFixed(1)} bp`
                  : '—'}{' '}
                (N={driftReport.altcoinGate1.stopSlippageSampleSize}) · All-In RT Ø{' '}
                <strong className="text-slate-100">
                  {driftReport.altcoinGate1.roundTripCostMeanBps !== null
                    ? `${driftReport.altcoinGate1.roundTripCostMeanBps.toFixed(1)} bp`
                    : '—'}
                </strong>{' '}
                (N={driftReport.altcoinGate1.roundTripCostSampleSize}, TIME_STOP={driftReport.altcoinGate1.timeStopExcludedCount}, DELIST={driftReport.altcoinGate1.delistedExcludedCount})
              </span>
            </div>
          )}
        </section>
      )}

      {/* Feature 3: Counterfactual Gate-ROI Scorecard (Phantom Ledger) */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-100">
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
              Counterfactual Gate-ROI-Scorecard (Phantom-Ledger)
            </h3>
            <p className="mt-0.5 font-mono text-[11px] text-slate-400">
              Simuliert geblockte Signale kausal mit exakter SHADOW-Physik (0 Extra-API-Calls) ·{' '}
              <span className="text-slate-300">{attribution?.openPhantomsCount ?? 0} aktive Phantome</span>
            </p>
          </div>
        </div>
        {gateScorecard.length === 0 ? (
          <div className="py-4 text-center text-xs text-slate-500">
            Noch keine kontrafaktischen Phantom-Trades gesammelt — füllt sich automatisch bei jedem stündlichen Scan.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left font-mono text-xs">
              <thead className="border-b border-slate-800 text-[11px] text-slate-400">
                <tr>
                  <th className="py-2 pr-3">Gate / Filter</th>
                  <th className="py-2 pr-3 text-right">Geblockt</th>
                  <th className="py-2 pr-3 text-right">Aktiv</th>
                  <th className="py-2 pr-3 text-right">Gefüllt</th>
                  <th className="py-2 pr-3 text-right">Gerettete R</th>
                  <th className="py-2 pr-3 text-right">Ø Phantom-R</th>
                  <th className="py-2 pr-3 text-right">Phantom-PF</th>
                  <th className="py-2 text-right">Urteil</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {gateScorecard.map((row) => {
                  const badge = gateVerdictBadge(row.verdict);
                  return (
                    <tr key={row.gateKey} className="text-slate-200">
                      <td className="py-2 pr-3 font-sans font-medium">{row.label}</td>
                      <td className="py-2 pr-3 text-right text-slate-300">{row.totalIntercepted}</td>
                      <td className="py-2 pr-3 text-right text-slate-400">{row.pendingOrOpenCount}</td>
                      <td className="py-2 pr-3 text-right text-slate-300">{row.closedCount}</td>
                      <td
                        className={`py-2 pr-3 text-right font-bold ${
                          row.closedCount === 0
                            ? 'text-slate-500'
                            : row.savedR >= 0
                              ? 'text-emerald-400'
                              : 'text-amber-300'
                        }`}
                      >
                        {row.closedCount > 0 ? `${row.savedR >= 0 ? '+' : ''}${row.savedR.toFixed(2)}R` : '—'}
                      </td>
                      <td className="py-2 pr-3 text-right text-slate-300">
                        {row.avgPhantomR !== null
                          ? `${row.avgPhantomR >= 0 ? '+' : ''}${row.avgPhantomR.toFixed(3)}R`
                          : '—'}
                      </td>
                      <td className="py-2 pr-3 text-right text-slate-300">
                        {row.phantomProfitFactor !== null ? row.phantomProfitFactor.toFixed(2) : '—'}
                      </td>
                      <td className="py-2 text-right">
                        <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${badge.className}`}>
                          {badge.label}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Order History Log */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold text-slate-100">
          <ClipboardList className="h-4 w-4 text-amber-400" />
          Order-Protokoll ({recentOrders.length} Orders)
        </h3>
        {recentOrders.length === 0 ? (
          <div className="py-4 text-center text-xs text-slate-500">
            Noch keine Orders im aktuellen Modus platziert.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left font-mono text-xs">
              <thead className="border-b border-slate-800 text-[11px] text-slate-400">
                <tr>
                  <th className="py-2 pr-3">Zeit (UTC)</th>
                  <th className="py-2 pr-3">Sleeve</th>
                  <th className="py-2 pr-3">Symbol</th>
                  <th className="py-2 pr-3">Side</th>
                  <th className="py-2 pr-3">Limit / Fill</th>
                  <th className="py-2 pr-3">SL</th>
                  <th className="py-2 pr-3">Risk (1R)</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2">Grund / Detail</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {recentOrders.map((ord) => (
                  <tr key={ord.id} className="text-slate-200">
                    <td className="py-2 pr-3 text-slate-400">{formatUtcShort(ord.createdAtMs)}</td>
                    <td className="py-2 pr-3">
                      <SleeveBadge sleeve={ord.sleeve} />
                    </td>
                    <td className="py-2 pr-3 font-bold">{ord.symbol}</td>
                    <td className="py-2 pr-3">
                      <span className={ord.side === 'LONG' ? 'text-emerald-400' : 'text-rose-400'}>
                        {ord.side}
                      </span>
                    </td>
                    <td className="py-2 pr-3">
                      {formatPrice(ord.limitPrice)}
                      {ord.fillPrice ? ` → ${formatPrice(ord.fillPrice)}` : ''}
                    </td>
                    <td className="py-2 pr-3 text-rose-300">{formatPrice(ord.slPrice)}</td>
                    <td className="py-2 pr-3">${ord.riskUsd.toFixed(2)}</td>
                    <td className="py-2 pr-3">
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${orderStatusBadge(ord.status)}`}
                      >
                        {ord.status}
                      </span>
                    </td>
                    <td className="py-2 text-slate-400">{ord.cancelReason ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* True-R & Fee Forensics */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <Table2 className="h-4 w-4 text-sky-400" />
            Fill-, Gebühren- & True-R-Forensik ({closed.length} geschlossene Trades)
          </h3>
          {closed.length > 0 && (
            <span className="font-mono text-[11px] text-slate-400">
              Klick auf Zeile öffnet Chart mit Entry & Exit
            </span>
          )}
        </div>
        {closed.length === 0 ? (
          <div className="py-4 text-center text-xs text-slate-500">
            Noch keine geschlossenen Trades für die True-R-Forensik vorhanden.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left font-mono text-xs">
              <thead className="border-b border-slate-800 text-[11px] text-slate-400">
                <tr>
                  <th className="py-2 pr-3">Sleeve</th>
                  <th className="py-2 pr-3">Symbol</th>
                  <th className="py-2 pr-3">Side</th>
                  <th className="py-2 pr-3">Entry → Exit</th>
                  <th className="py-2 pr-3">Risk (1R)</th>
                  <th className="py-2 pr-3">Fees / Fund</th>
                  <th className="py-2 pr-3">PnL ($)</th>
                  <th className="py-2 pr-3">True-R</th>
                  <th className="py-2 pr-3">Grund</th>
                  <th className="py-2 text-right">Chart</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {closed.map((p: PositionRecord) => (
                  <tr
                    key={p.id}
                    onClick={() => setInspectedTrade({ kind: 'position', position: p })}
                    className="group cursor-pointer text-slate-200 transition-colors hover:bg-slate-800/60"
                    title={`${p.symbol} Trade-Chart mit Entry & Exit öffnen`}
                  >
                    <td className="py-2 pr-3">
                      <SleeveBadge sleeve={p.sleeve} />
                    </td>
                    <td className="py-2 pr-3 font-bold group-hover:text-cyan-300">{p.symbol}</td>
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
                    <td className="py-2 pr-3 text-slate-400">{p.closeReason ?? '—'}</td>
                    <td className="py-2 text-right">
                      <span className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] text-cyan-300 transition-colors group-hover:border-cyan-500/60 group-hover:bg-cyan-500/15">
                        <Maximize2 className="h-3 w-3" />
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {inspectedTrade && (
        <Suspense fallback={null}>
          <TradeChartModal
            trade={inspectedTrade}
            defaultTrailR={defaultTrailR}
            defaultActivationR={defaultActivationR}
            onClose={() => setInspectedTrade(null)}
          />
        </Suspense>
      )}
    </div>
  );
}
