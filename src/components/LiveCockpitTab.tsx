import { lazy, Suspense, useState } from 'react';
import {
  Activity,
  AlertOctagon,
  ChevronDown,
  Coins,
  Layers,
  Maximize2,
  ShieldAlert,
  TrendingUp,
  Zap,
} from 'lucide-react';
import type {
  ApiStateResponse,
  BreadthSnapshot,
  K13fSidecarMode,
  K13fSidecarStatusResponse,
  OrderRecord,
  PositionRecord,
  SleeveId,
  SleevePerfStats,
} from '../shared/types.ts';
import type { InspectedTrade } from './TradeChartModal.tsx';
import { InfoTip } from './InfoTip.tsx';

const TradeChartModal = lazy(() =>
  import('./TradeChartModal.tsx').then((m) => ({ default: m.TradeChartModal }))
);

interface LiveCockpitTabProps {
  state: ApiStateResponse | null;
  k13fStatus?: K13fSidecarStatusResponse | null;
  authenticated: boolean;
  onToggleKillSwitch: () => Promise<void>;
  onOpenPinModal: () => void;
  busyAction: string | null;
}

function formatUtc(tsMs: number | null): string {
  if (!tsMs) return '—';
  return new Date(tsMs).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function formatIsoShortUtc(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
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

function formatSignedPct(val: number | null | undefined, decimals = 1): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return `${val >= 0 ? '+' : ''}${val.toFixed(decimals)}%`;
}

function formatRemainingTtl(createdAtMs: number, limitTtlMs: number, nowMs: number): string {
  const remainingMs = Math.max(0, createdAtMs + limitTtlMs - nowMs);
  const mins = Math.ceil(remainingMs / 60_000);
  if (mins <= 0) return 'Abgelaufen';
  return `${mins}m Rest-TTL`;
}

function SleeveBadge({ sleeve }: { sleeve?: SleeveId }) {
  const isS4b = sleeve === 'S4B_XSEC';
  return (
    <span
      title={isS4b ? 'Sleeve 2: S4B_XSEC (00:00 UTC)' : 'Sleeve 1: E1_PURE (1h H-Div)'}
      className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
        isS4b
          ? 'border-violet-500/40 bg-violet-500/20 text-violet-300'
          : 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
      }`}
    >
      {isS4b ? 'S4B' : 'E1'}
    </span>
  );
}

function getK13fModeBadge(mode: K13fSidecarMode): { label: string; className: string } {
  switch (mode) {
    case 'LIVE':
      return {
        label: 'LIVE',
        className: 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300',
      };
    case 'DEMO_LIVE':
      return {
        label: 'DEMO_LIVE',
        className: 'border-amber-500/45 bg-amber-500/15 text-amber-300',
      };
    default:
      return {
        label: 'SHADOW (VIRTUELL)',
        className: 'border-sky-500/45 bg-sky-500/15 text-sky-300',
      };
  }
}

function getK13fRebalanceStatusClass(status: string | null | undefined): string {
  switch (status) {
    case 'EXECUTED':
      return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300';
    case 'NO_OP':
      return 'border-slate-700 bg-slate-950/70 text-slate-300';
    case 'CAPPED':
      return 'border-amber-500/40 bg-amber-500/15 text-amber-300';
    case 'BLOCKED':
    case 'FAILED':
      return 'border-rose-500/40 bg-rose-500/15 text-rose-300';
    default:
      return 'border-slate-700 bg-slate-950/70 text-slate-400';
  }
}

function K13fSidecarCard({ status }: { status?: K13fSidecarStatusResponse | null }) {
  const [historyOpen, setHistoryOpen] = useState(false);

  if (!status || !status.available) {
    return (
      <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Coins className="h-4 w-4 text-cyan-400" />
            <h2 className="text-sm font-semibold text-slate-100">K13-F · Spot Sidecar</h2>
            <span className="rounded border border-slate-700 bg-slate-950/70 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-400">
              READ-ONLY
            </span>
          </div>
          <span className="font-mono text-[11px] text-slate-400">
            {status?.reason ?? 'SIDECAR_NOT_INITIALIZED'}
          </span>
        </div>
        <p className="mt-1.5 text-xs text-slate-400">
          Sidecar noch nicht initialisiert — erwartet{' '}
          <code className="font-mono text-slate-300">data/k13f_sidecar.sqlite</code> oder Status-JSON (kein Einfluss auf den Perp-Kern).
        </p>
      </section>
    );
  }

  const mode = status.mode ?? 'SHADOW';
  const modeBadge = getK13fModeBadge(mode);
  const symbols = status.symbols ?? ['BTCUSDT', 'XAUTUSDT'];
  const btcSym = symbols[0] ?? 'BTCUSDT';
  const goldSym = symbols[1] ?? 'XAUTUSDT';
  const current = status.currentState;
  const sig = status.signal;
  const guards = status.guards;
  const schedule = status.schedule;
  const tax = status.taxSummary;
  const recent = status.recentRebalances ?? [];

  const targetAsset = current?.targetAsset ?? 'CASH';
  const targetLabel =
    targetAsset === 'BTC' ? btcSym : targetAsset === 'GOLD' ? goldSym : 'CASH (USDT)';
  const btcMom = sig?.btcMomPct ?? null;
  const goldMom = sig?.goldMomPct ?? null;
  const btcLeads =
    targetAsset === 'BTC' || (btcMom !== null && goldMom !== null && btcMom >= goldMom && btcMom > 0);
  const goldLeads =
    targetAsset === 'GOLD' || (btcMom !== null && goldMom !== null && goldMom > btcMom && goldMom > 0);

  const hasProblem = Boolean(
    guards?.killSwitchActive ||
      schedule?.lastStatus === 'BLOCKED' ||
      schedule?.lastStatus === 'FAILED'
  );
  const hasWarning = Boolean(
    status.stale ||
      schedule?.lastStatus === 'CAPPED' ||
      (guards?.freeUsdtPct !== null &&
        guards?.freeUsdtPct !== undefined &&
        guards.freeUsdtPct < guards.minFreeUsdtPct) ||
      (current?.reconcilerDriftUsd !== null &&
        current?.reconcilerDriftUsd !== undefined &&
        current.reconcilerDriftUsd > 5)
  );
  const dotClass = hasProblem
    ? 'bg-rose-400'
    : hasWarning
      ? 'bg-amber-400'
      : 'bg-emerald-400';

  const freePctLow =
    guards?.freeUsdtPct !== null &&
    guards?.freeUsdtPct !== undefined &&
    guards.freeUsdtPct < guards.minFreeUsdtPct;

  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-3">
      {/* Kopf */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className={`h-2.5 w-2.5 rounded-full ${dotClass}`} aria-hidden="true" />
          <Coins className="h-4 w-4 text-cyan-400" />
          <h2 className="text-sm font-semibold text-slate-100">K13-F · Spot Sidecar</h2>
          <span className={`rounded border px-2 py-0.5 font-mono text-[10px] font-bold ${modeBadge.className}`}>
            {modeBadge.label}
          </span>
          {status.stale && (
            <span className="rounded border border-amber-500/45 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-300">
              STALE (&gt;8d)
            </span>
          )}
          <InfoTip
            text={
              mode === 'SHADOW'
                ? 'Strikt read-only & virtuell: SHADOW-Spot-Bestände werden niemals auf die reale UTA-Equity addiert. 30% Spot-Pot · 4/8/12W Momentum · 20% Vol-Cap · Mi 00:02 UTC.'
                : 'Read-only Telemetrie des isolierten 1x-Spot-Sidecars (BTCUSDT / XAUTUSDT / USDT). Keine Order-Buttons im Dashboard.'
            }
            label="K13-F Info"
          />
        </div>
        <div className="flex items-center gap-1.5 font-mono text-[11px]">
          <span className={`rounded border px-1.5 py-0.5 ${getK13fRebalanceStatusClass(schedule?.lastStatus)}`}>
            {schedule?.lastStatus ?? 'WARTET'}
          </span>
          <span className="text-slate-400">
            {symbols.join(' / ')}
          </span>
        </div>
      </div>

      {/* Kernzeile */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 font-mono">
          <div className="text-[10px] text-slate-400">Aktives Asset</div>
          <div
            className={`mt-0.5 text-sm font-bold ${
              targetAsset === 'BTC'
                ? 'text-emerald-300'
                : targetAsset === 'GOLD'
                  ? 'text-amber-300'
                  : 'text-slate-200'
            }`}
          >
            {targetLabel}
          </div>
          {mode === 'SHADOW' && (
            <div className="text-[10px] text-sky-300">virtuell (getrennt von UTA)</div>
          )}
        </div>

        <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 font-mono">
          <div className="text-[10px] text-slate-400">Zielgewicht</div>
          <div className="mt-0.5 text-sm font-bold text-slate-100">
            {(current?.targetWeightPct ?? 0).toFixed(1)}%
            {current?.targetNotionalUsd !== null && current?.targetNotionalUsd !== undefined && (
              <span className="ml-1.5 text-xs font-normal text-slate-400">
                (${current.targetNotionalUsd.toFixed(0)})
              </span>
            )}
          </div>
          <div className="text-[10px] text-slate-400">
            Ist:{' '}
            {current?.actualWeightPct !== null && current?.actualWeightPct !== undefined
              ? `${current.actualWeightPct.toFixed(1)}%`
              : '—'}
          </div>
        </div>

        <div className="col-span-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 font-mono sm:col-span-1">
          <div className="text-[10px] text-slate-400">Vol-Cap (20% / rv12w)</div>
          <div className="mt-0.5 text-sm font-bold text-cyan-300">
            {sig?.volCapScale !== null && sig?.volCapScale !== undefined
              ? `${sig.volCapScale.toFixed(2)}×`
              : '—'}
          </div>
          <div className="text-[10px] text-slate-400">
            RV12W:{' '}
            {sig?.rv12wAnnPct !== null && sig?.rv12wAnnPct !== undefined
              ? `${sig.rv12wAnnPct.toFixed(1)}%`
              : '—'}
          </div>
        </div>
      </div>

      {/* Signal-Zeile: BTC 4/8/12W vs XAUT 4/8/12W */}
      <div className="grid gap-2 sm:grid-cols-2">
        <div
          className={`rounded-lg border px-3 py-2 font-mono text-xs ${
            btcLeads
              ? 'border-emerald-500/40 bg-emerald-500/10'
              : 'border-slate-800 bg-slate-950/50'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-slate-200">
              {btcSym.replace('USDT', '')} 4/8/12W
              {btcLeads && (
                <span className="ml-1.5 rounded bg-emerald-500/20 px-1 py-0.5 text-[9px] font-bold text-emerald-300">
                  FÜHRT
                </span>
              )}
            </span>
            <span
              className={`font-bold ${
                btcMom === null ? 'text-slate-400' : btcMom > 0 ? 'text-emerald-300' : 'text-rose-300'
              }`}
            >
              {formatSignedPct(btcMom, 2)}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap gap-x-3 text-[10px] text-slate-400">
            <span>4W {formatSignedPct(sig?.btcRet28dPct)}</span>
            <span>8W {formatSignedPct(sig?.btcRet56dPct)}</span>
            <span>12W {formatSignedPct(sig?.btcRet84dPct)}</span>
          </div>
        </div>

        <div
          className={`rounded-lg border px-3 py-2 font-mono text-xs ${
            goldLeads
              ? 'border-amber-500/40 bg-amber-500/10'
              : 'border-slate-800 bg-slate-950/50'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-slate-200">
              {goldSym.replace('USDT', '')} 4/8/12W
              {goldLeads && (
                <span className="ml-1.5 rounded bg-amber-500/20 px-1 py-0.5 text-[9px] font-bold text-amber-300">
                  FÜHRT
                </span>
              )}
            </span>
            <span
              className={`font-bold ${
                goldMom === null ? 'text-slate-400' : goldMom > 0 ? 'text-emerald-300' : 'text-rose-300'
              }`}
            >
              {formatSignedPct(goldMom, 2)}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap gap-x-3 text-[10px] text-slate-400">
            <span>4W {formatSignedPct(sig?.goldRet28dPct)}</span>
            <span>8W {formatSignedPct(sig?.goldRet56dPct)}</span>
            <span>12W {formatSignedPct(sig?.goldRet84dPct)}</span>
          </div>
        </div>
      </div>

      {/* Guard-Leiste */}
      <div className="grid grid-cols-2 gap-2 font-mono text-[11px] sm:grid-cols-4">
        <div className="rounded border border-slate-800/80 bg-slate-950/50 px-2.5 py-1.5">
          <div className="text-[10px] text-slate-400">
            Free USDT (Res. {guards?.minFreeUsdtPct ?? 35}%)
          </div>
          <div className={`mt-0.5 font-semibold ${freePctLow ? 'text-amber-300' : 'text-emerald-300'}`}>
            {guards?.freeUsdtPct !== null && guards?.freeUsdtPct !== undefined
              ? `${guards.freeUsdtPct.toFixed(1)}%`
              : '—'}
          </div>
        </div>

        <div className="rounded border border-slate-800/80 bg-slate-950/50 px-2.5 py-1.5">
          <div className="text-[10px] text-slate-400">Reconciler-Drift</div>
          <div
            className={`mt-0.5 font-semibold ${
              current?.reconcilerDriftUsd !== null &&
              current?.reconcilerDriftUsd !== undefined &&
              current.reconcilerDriftUsd > 5
                ? 'text-rose-300'
                : 'text-slate-200'
            }`}
          >
            {current?.reconcilerDriftUsd !== null && current?.reconcilerDriftUsd !== undefined
              ? `$${current.reconcilerDriftUsd.toFixed(2)}`
              : '—'}
          </div>
        </div>

        <div className="rounded border border-slate-800/80 bg-slate-950/50 px-2.5 py-1.5">
          <div className="text-[10px] text-slate-400">Nächster Run</div>
          <div className="mt-0.5 truncate font-semibold text-slate-200" title={schedule?.nextRebalanceUtc}>
            {schedule?.nextRebalanceUtc ? formatIsoShortUtc(schedule.nextRebalanceUtc) : 'Mi 00:02 UTC'}
          </div>
        </div>

        <div className="rounded border border-slate-800/80 bg-slate-950/50 px-2.5 py-1.5">
          <div className="text-[10px] text-slate-400">§ 23 Events (YTD)</div>
          <div className="mt-0.5 font-semibold text-slate-200">
            {tax?.spotSellEventsYtd ?? 0}
            <span className="ml-1 text-[10px] font-normal text-slate-400">
              ({tax?.totalOrdersYtd ?? 0} Ord.)
            </span>
          </div>
        </div>
      </div>

      {schedule?.blockReason && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-950/30 px-3 py-2 font-mono text-[11px] text-amber-200">
          Hinweis / Guard: {schedule.blockReason}
        </div>
      )}

      {/* Aufklappbare Historie (letzte 8 Mittwochs-Rebalances) */}
      {recent.length > 0 && (
        <div className="border-t border-slate-800/80 pt-2">
          <button
            type="button"
            onClick={() => setHistoryOpen((v) => !v)}
            aria-expanded={historyOpen}
            className="flex w-full cursor-pointer items-center justify-between py-1 text-xs font-medium text-slate-300 hover:text-slate-100"
          >
            <span>Letzte {recent.length} Mittwochs-Rebalances</span>
            <ChevronDown
              className={`h-4 w-4 text-slate-400 transition-transform duration-200 ${
                historyOpen ? 'rotate-180' : ''
              }`}
            />
          </button>

          {historyOpen && (
            <div className="mt-2">
              {/* Mobile Cards */}
              <div className="space-y-1.5 sm:hidden">
                {recent.map((row) => (
                  <div
                    key={row.rebalanceDate}
                    className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5 font-mono text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-slate-200">{row.rebalanceDate}</span>
                      <span className={`rounded border px-1.5 py-0.5 text-[9px] font-semibold ${getK13fRebalanceStatusClass(row.status)}`}>
                        {row.status}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-slate-300">
                      <span>
                        Ziel: <strong>{row.targetAsset}</strong> ({row.targetWeightPct.toFixed(1)}%)
                      </span>
                      <span className="text-slate-400">
                        Drift {row.reconcileMaxDriftUsd !== null ? `$${row.reconcileMaxDriftUsd.toFixed(2)}` : '—'}
                      </span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap gap-x-3 text-[10px] text-slate-400">
                      <span>BTC {formatSignedPct(row.btcMomPct)}</span>
                      <span>GOLD {formatSignedPct(row.goldMomPct)}</span>
                      <span>DD {row.drawdownPct.toFixed(1)}%</span>
                    </div>
                  </div>
                ))}
              </div>

              {/* Desktop Table */}
              <div className="hidden overflow-x-auto sm:block">
                <table className="w-full min-w-[600px] text-left font-mono text-[11px]">
                  <thead className="border-b border-slate-800 text-[10px] text-slate-400">
                    <tr>
                      <th className="py-1.5 pr-3 whitespace-nowrap">Datum</th>
                      <th className="py-1.5 pr-3 whitespace-nowrap">Ziel</th>
                      <th className="py-1.5 pr-3 text-right whitespace-nowrap">Gewicht</th>
                      <th className="py-1.5 pr-3 text-right whitespace-nowrap">BTC Mom</th>
                      <th className="py-1.5 pr-3 text-right whitespace-nowrap">GOLD Mom</th>
                      <th className="py-1.5 pr-3 text-right whitespace-nowrap">RV12W</th>
                      <th className="py-1.5 pr-3 text-right whitespace-nowrap">Drift</th>
                      <th className="py-1.5 text-right whitespace-nowrap">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {recent.map((row) => (
                      <tr key={row.rebalanceDate} className="text-slate-200">
                        <td className="py-1.5 pr-3 whitespace-nowrap">{row.rebalanceDate}</td>
                        <td className="py-1.5 pr-3 font-bold whitespace-nowrap">{row.targetAsset}</td>
                        <td className="py-1.5 pr-3 text-right whitespace-nowrap">{row.targetWeightPct.toFixed(1)}%</td>
                        <td className="py-1.5 pr-3 text-right whitespace-nowrap text-slate-300">
                          {formatSignedPct(row.btcMomPct)}
                        </td>
                        <td className="py-1.5 pr-3 text-right whitespace-nowrap text-slate-300">
                          {formatSignedPct(row.goldMomPct)}
                        </td>
                        <td className="py-1.5 pr-3 text-right whitespace-nowrap text-slate-400">
                          {row.rv12wAnnPct !== null ? `${row.rv12wAnnPct.toFixed(1)}%` : '—'}
                        </td>
                        <td className="py-1.5 pr-3 text-right whitespace-nowrap text-slate-300">
                          {row.reconcileMaxDriftUsd !== null ? `$${row.reconcileMaxDriftUsd.toFixed(2)}` : '—'}
                        </td>
                        <td className="py-1.5 text-right whitespace-nowrap">
                          <span className={`rounded border px-1.5 py-0.5 text-[9px] font-semibold ${getK13fRebalanceStatusClass(row.status)}`}>
                            {row.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function SleeveTelemetryCard({
  title,
  subtitle,
  stats,
  accent,
  disabledBadge,
}: {
  title: string;
  subtitle: string;
  stats: SleevePerfStats;
  accent: 'emerald' | 'violet';
  disabledBadge?: boolean;
}) {
  const borderClass = disabledBadge
    ? 'border-slate-800 bg-slate-900/40 opacity-80'
    : accent === 'violet'
      ? 'border-violet-500/30 bg-slate-900/80'
      : 'border-emerald-500/30 bg-slate-900/80';
  const titleAccent = accent === 'violet' ? 'text-violet-300' : 'text-emerald-300';
  const pnlColor = stats.realisedPnlUsd >= 0 ? 'text-emerald-400' : 'text-rose-400';
  const trueRColor = stats.totalTrueR >= 0 ? 'text-emerald-400' : 'text-rose-400';

  return (
    <div className={`rounded-lg border p-3.5 ${borderClass}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className={`text-xs font-semibold ${titleAccent}`}>{title}</div>
          <div className="font-mono text-[10px] text-slate-400">{subtitle}</div>
        </div>
        <div className="flex items-center gap-1.5">
          {disabledBadge && (
            <span className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
              AUS
            </span>
          )}
          <span className="rounded border border-slate-700 bg-slate-950/70 px-2 py-0.5 font-mono text-[11px] text-slate-200">
            Slots {stats.openCount}/{stats.pendingCount}
            <span className="ml-1 text-[10px] text-slate-400">(Offen/Pend)</span>
          </span>
        </div>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 font-mono text-xs sm:grid-cols-5">
        <div className="rounded bg-slate-950/60 px-2 py-1.5">
          <div className="text-[10px] text-slate-400">Closed</div>
          <div className="mt-0.5 font-semibold text-slate-200">
            {stats.closedCount}
            {stats.closedCount > 0 && (
              <span className="ml-1 text-[10px] font-normal text-slate-400">({stats.winCount}W)</span>
            )}
          </div>
        </div>
        <div className="rounded bg-slate-950/60 px-2 py-1.5">
          <div className="text-[10px] text-slate-400">Winrate</div>
          <div className="mt-0.5 font-semibold text-slate-200">
            {stats.winRatePct !== null ? `${stats.winRatePct.toFixed(1)}%` : '—'}
          </div>
        </div>
        <div className="rounded bg-slate-950/60 px-2 py-1.5">
          <div className="text-[10px] text-slate-400">Total True-R</div>
          <div className={`mt-0.5 font-semibold ${trueRColor}`}>
            {stats.totalTrueR >= 0 ? `+${stats.totalTrueR.toFixed(2)}R` : `${stats.totalTrueR.toFixed(2)}R`}
          </div>
        </div>
        <div className="rounded bg-slate-950/60 px-2 py-1.5">
          <div className="text-[10px] text-slate-400">Realised PnL</div>
          <div className={`mt-0.5 font-semibold ${pnlColor}`}>
            {stats.realisedPnlUsd >= 0
              ? `+$${stats.realisedPnlUsd.toFixed(2)}`
              : `-$${Math.abs(stats.realisedPnlUsd).toFixed(2)}`}
          </div>
        </div>
        <div className="col-span-2 rounded bg-slate-950/60 px-2 py-1.5 sm:col-span-1">
          <div className="text-[10px] text-slate-400">Fill-Rate</div>
          <div className="mt-0.5 font-semibold text-slate-200">
            {stats.fillRatePct !== null ? `${stats.fillRatePct.toFixed(0)}%` : '—'}
            <span className="ml-1 text-[10px] font-normal text-slate-400">
              ({stats.filledOrdersCount}/{stats.expiredOrdersCount})
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

function BreadthBar({
  label,
  longShare,
  shortShare,
  threshold,
  bullCount,
  totalCount,
  passesLong,
  passesShort,
}: {
  label: string;
  longShare: number;
  shortShare: number;
  threshold: number;
  bullCount: number;
  totalCount: number;
  passesLong: boolean;
  passesShort: boolean;
}) {
  const longPct = Math.max(0, Math.min(100, longShare * 100));
  const shortPct = Math.max(0, Math.min(100, shortShare * 100));
  const anyPass = passesLong || passesShort;
  return (
    <div className="rounded-lg border border-emerald-500/35 bg-slate-900/90 p-3">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-medium text-slate-200">
          {label}{' '}
          <span className="ml-1 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">
            AKTIV
          </span>
        </span>
        <span className={`font-mono font-semibold ${anyPass ? 'text-emerald-400' : 'text-amber-400'}`}>
          L {longPct.toFixed(1)}% ({bullCount}/{totalCount}) · S {shortPct.toFixed(1)}% (
          {Math.max(0, totalCount - bullCount)}/{totalCount}) · ≥ {(threshold * 100).toFixed(0)}%
        </span>
      </div>
      <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
        <div
          className={`h-full transition-all duration-300 ${
            passesLong ? 'bg-emerald-500' : passesShort ? 'bg-rose-500' : 'bg-amber-500'
          }`}
          style={{ width: `${longPct}%` }}
        />
        <div
          className="absolute top-0 bottom-0 w-0.5 bg-slate-200/80"
          style={{ left: `${threshold * 100}%` }}
        />
      </div>
      <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-slate-400">
        <span className={passesLong ? 'text-emerald-400' : 'text-slate-400'}>
          LONG {passesLong ? 'FREI' : 'GESPERRT'}
        </span>
        <span className={passesShort ? 'text-rose-400' : 'text-slate-400'}>
          SHORT {passesShort ? 'FREI' : 'GESPERRT'}
        </span>
      </div>
    </div>
  );
}

function ActiveSlotCard({
  position,
  order,
  defaultLimitTtlMs,
  defaultTrailR,
  nowMs,
  onInspect,
}: {
  position?: PositionRecord;
  order?: OrderRecord;
  defaultLimitTtlMs: number;
  defaultTrailR: number;
  nowMs: number;
  onInspect: (trade: InspectedTrade) => void;
}) {
  if (position) {
    const isLong = position.side === 'LONG';
    const effectiveTrailR = position.trailR ?? defaultTrailR;
    const isS4b = position.sleeve === 'S4B_XSEC';
    return (
      <button
        type="button"
        onClick={() => onInspect({ kind: 'position', position })}
        className="group w-full cursor-pointer rounded-xl border border-slate-800 bg-slate-900/80 p-3.5 text-left transition-all hover:border-cyan-500/60 hover:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-cyan-500/50"
        title={`${position.symbol} Precision-Chart öffnen`}
      >
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <SleeveBadge sleeve={position.sleeve} />
            <span className="font-mono text-sm font-bold text-slate-100">{position.symbol}</span>
            <span
              className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                isLong ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'
              }`}
            >
              {position.side}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="font-mono text-[11px] text-slate-400">
              {position.leverage}x {position.marginMode === 'ISOLATED_MARGIN' ? 'ISO' : ''}
            </span>
            <Maximize2 className="h-3.5 w-3.5 text-slate-400 transition-colors group-hover:text-cyan-400" />
          </div>
        </div>
        <div className="mt-2.5 grid grid-cols-2 gap-y-1 font-mono text-xs">
          <span className="text-slate-400">Entry</span>
          <span className="text-right text-slate-200">{formatPrice(position.entryPrice)}</span>
          <span className="text-slate-400">{isS4b ? 'S4B SL' : 'Swing16 SL'}</span>
          <span className="text-right text-rose-300">{formatPrice(position.slPrice)}</span>
          <span className="text-slate-400">{effectiveTrailR.toFixed(1)}R Trail</span>
          <span className="text-right text-emerald-300">±{formatPrice(position.trailingStopDist)}</span>
          {typeof position.liveTrailingStopPrice === 'number' &&
            position.liveTrailingStopPrice > 0 && (
              <>
                <span className="text-amber-300">Trail Exit (Live)</span>
                <span className="text-right font-semibold text-amber-300">
                  {formatPrice(position.liveTrailingStopPrice)}
                </span>
              </>
            )}
          <span className="text-slate-400">Risk (1R)</span>
          <span className="text-right text-slate-200">
            ${position.riskUsd.toFixed(2)}
            {typeof position.liveUnrealisedPnlUsd === 'number' &&
              Number.isFinite(position.liveUnrealisedPnlUsd) && (
                <span
                  className={`ml-1.5 font-semibold ${
                    position.liveUnrealisedPnlUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  ({position.liveUnrealisedPnlUsd >= 0 ? '+' : '-'}$
                  {Math.abs(position.liveUnrealisedPnlUsd).toFixed(2)})
                </span>
              )}
          </span>
        </div>
        <div className="mt-2 flex items-center justify-between border-t border-slate-800 pt-2 text-[11px]">
          <span className={position.hardwareStopVerified ? 'text-emerald-400' : 'text-amber-400'}>
            {position.hardwareStopVerified ? '✓ Hardware-Trail aktiv' : '⏳ Self-Heal ausstehend'}
          </span>
          <span className="font-mono text-cyan-400 transition-colors group-hover:text-cyan-300">
            Chart öffnen →
          </span>
        </div>
      </button>
    );
  }

  const isLong = order!.side === 'LONG';
  const isS4b = order!.sleeve === 'S4B_XSEC';
  const orderTtlMs = order!.limitTtlMs ?? defaultLimitTtlMs;
  return (
    <button
      type="button"
      onClick={() => onInspect({ kind: 'order', order: order! })}
      className="group w-full cursor-pointer rounded-xl border border-amber-500/30 bg-slate-900/70 p-3.5 text-left transition-all hover:border-amber-400/70 hover:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-500/50"
      title={`${order!.symbol} Limit-Order Chart öffnen`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <SleeveBadge sleeve={order!.sleeve} />
          <span className="font-mono text-sm font-bold text-slate-100">{order!.symbol}</span>
          <span
            className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
              isLong ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'
            }`}
          >
            {order!.side} LIMIT
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="font-mono text-[11px] text-amber-300">
            {formatRemainingTtl(order!.createdAtMs, orderTtlMs, nowMs)}
          </span>
          <Maximize2 className="h-3.5 w-3.5 text-slate-400 transition-colors group-hover:text-amber-300" />
        </div>
      </div>
      <div className="mt-2.5 grid grid-cols-2 gap-y-1 font-mono text-xs">
        <span className="text-slate-400">
          {order!.entryOrderType === 'IOC_LIMIT' ? 'IOC Limit' : 'PostOnly'}
        </span>
        <span className="text-right text-slate-200">{formatPrice(order!.limitPrice)}</span>
        <span className="text-slate-400">{isS4b ? 'S4B SL' : 'Swing16 SL'}</span>
        <span className="text-right text-rose-300">{formatPrice(order!.slPrice)}</span>
        <span className="text-slate-400">Qty</span>
        <span className="text-right text-slate-200">{order!.qty}</span>
        <span className="text-slate-400">Risk (1R)</span>
        <span className="text-right text-slate-200">${order!.riskUsd.toFixed(2)}</span>
      </div>
      <div className="mt-2 flex items-center justify-end border-t border-slate-800/80 pt-1.5 text-[11px]">
        <span className="font-mono text-amber-300 transition-colors group-hover:text-amber-200">
          Chart öffnen →
        </span>
      </div>
    </button>
  );
}

export function LiveCockpitTab({
  state,
  k13fStatus,
  authenticated,
  onToggleKillSwitch,
  onOpenPinModal,
  busyAction,
}: LiveCockpitTabProps) {
  const [inspectedTrade, setInspectedTrade] = useState<InspectedTrade | null>(null);
  const [overviewExpanded, setOverviewExpanded] = useState(false);

  if (!state) {
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-8 text-center text-sm text-slate-400">
        Lade Apex v8.0-LEAN Echtzeit-Status...
      </div>
    );
  }

  const {
    config,
    safety,
    diagnostics,
    breadth,
    macroStandDown,
    openPositions,
    pendingOrders,
    lastScanAtMs,
    timestampMs,
  } = state;
  const activeSlots: Array<{ position?: PositionRecord; order?: OrderRecord }> = [
    ...openPositions.map((position) => ({ position })),
    ...pendingOrders.map((order) => ({ order })),
  ];
  const effectiveMaxSlots = config.s4bEnabled ? config.maxOpenSlots : config.e1MaxSlots;
  const effectiveMaxSameDir = config.s4bEnabled ? config.maxSameDir : config.e1MaxSameDir;
  const freeSlotCount = Math.max(0, effectiveMaxSlots - activeSlots.length);

  const eqSource =
    safety.equitySource ??
    diagnostics?.equitySource ??
    (config.useUtaTotalEquity ? 'UTA_TOTAL_EQUITY' : 'USDT_COIN_EQUITY');
  const isUtaTotal = eqSource === 'UTA_TOTAL_EQUITY';

  const sleeveStats = diagnostics?.sleeveStats;
  const activeUniverse = diagnostics?.activeUniverse;

  const renderBreadth = (b: BreadthSnapshot | null) => {
    if (!b) {
      return (
        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-3.5 text-xs text-slate-400">
          Noch kein 20d-EMA480 Marktbreiten-Snapshot vorhanden. Starte einen manuellen Scan im Tab „Signale“.
        </div>
      );
    }
    return (
      <BreadthBar
        label="ALL40 Breite (EMA 480)"
        longShare={b.longAlignedAll40}
        shortShare={b.shortAlignedAll40}
        threshold={0.4}
        bullCount={b.all40BullCount}
        totalCount={b.all40TotalCount}
        passesLong={b.passesLongAll40}
        passesShort={b.passesShortAll40}
      />
    );
  };

  return (
    <div className="space-y-4">
      {/* Kompakter KPI-Kopf: Equity + SAFE-04 (2 Spalten), darunter GATE-01 + Not-Aus */}
      <div className="space-y-2.5">
        <div className="grid grid-cols-2 gap-2.5">
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3 sm:p-4">
            <div className="flex items-start justify-between gap-1 text-[11px] text-slate-400 sm:text-xs">
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <span>Equity ({config.executionMode})</span>
                {config.executionMode === 'AUTO_LIVE' && (
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                      isUtaTotal
                        ? 'border-cyan-500/40 bg-cyan-500/15 text-cyan-300'
                        : 'border-slate-700 bg-slate-950/70 text-slate-200'
                    }`}
                    title={
                      isUtaTotal
                        ? 'Bybit V5 UTA list[0].totalEquity (USDT + Spot + Perp uPnL); freie Perp-Margin bleibt strikt USDT-only'
                        : 'Bybit V5 coin[USDT].equity (Standard ohne Spot-Kombination)'
                    }
                  >
                    {isUtaTotal ? 'UTA Total' : 'USDT Coin'}
                  </span>
                )}
              </span>
              <TrendingUp className="hidden h-4 w-4 shrink-0 text-emerald-400 sm:block" />
            </div>
            <div className="mt-1 font-mono text-xl font-bold text-slate-100 sm:text-2xl">
              $
              {safety.currentEquityUsd.toLocaleString('en-US', {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              })}
            </div>
            <div className="mt-1 font-mono text-[10px] text-slate-400 sm:text-[11px]">
              Peak: ${safety.peakEquityUsd.toFixed(2)} · Risk: E1 {config.riskPct.toFixed(2)}%
              {config.s4bEnabled ? ` / S4B ${config.s4bRiskPct.toFixed(2)}%` : ''}
            </div>
          </div>

          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3 sm:p-4">
            <div className="flex items-start justify-between gap-1 text-[11px] text-slate-400 sm:text-xs">
              <span>SAFE-04 (24h R / DD)</span>
              <ShieldAlert
                className={`hidden h-4 w-4 shrink-0 sm:block ${
                  safety.safeModeHalted ? 'text-rose-400' : 'text-emerald-400'
                }`}
              />
            </div>
            <div className="mt-1 font-mono text-xl font-bold text-slate-100 sm:text-2xl">
              {safety.rolling24hR >= 0
                ? `+${safety.rolling24hR.toFixed(2)}R`
                : `${safety.rolling24hR.toFixed(2)}R`}
            </div>
            <div className="mt-1 font-mono text-[10px] text-slate-400 sm:text-[11px]">
              Cap: {safety.rolling24hLossCapR.toFixed(1)}R · DD: {safety.drawdownPct.toFixed(2)}% /{' '}
              {safety.maxEquityDdPct.toFixed(0)}%
            </div>
          </div>
        </div>

        {/* Schlanke Status-/Aktionsleiste direkt darunter */}
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/70 px-3.5 py-2.5">
            <div className="flex items-center gap-1.5 text-xs text-slate-400">
              <Zap
                className={`h-3.5 w-3.5 shrink-0 ${
                  macroStandDown.active ? 'text-amber-400' : 'text-emerald-400'
                }`}
              />
              <span>GATE-01 US-Makro</span>
              <InfoTip text={macroStandDown.reason} label="GATE-01 Details" />
            </div>
            <span
              className={`font-mono text-xs font-bold ${
                macroStandDown.active
                  ? 'text-amber-300'
                  : macroStandDown.scheduleExpired
                    ? 'text-rose-300'
                    : 'text-emerald-300'
              }`}
            >
              {macroStandDown.active
                ? 'STAND-DOWN'
                : macroStandDown.scheduleExpired
                  ? 'ABGELAUFEN'
                  : 'FREI (CLEAR)'}
            </span>
          </div>

          <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/70 px-3.5 py-2">
            <div className="flex items-center gap-1.5 text-xs text-slate-400">
              <AlertOctagon
                className={`h-3.5 w-3.5 shrink-0 ${
                  safety.safeModeHalted ? 'text-rose-400' : 'text-slate-400'
                }`}
              />
              <span>Not-Aus</span>
              <InfoTip text={`Letzter Scan: ${formatUtc(lastScanAtMs)}`} label="Scan-Zeit" />
            </div>
            <button
              type="button"
              disabled={busyAction === 'kill'}
              onClick={() => (authenticated ? void onToggleKillSwitch() : onOpenPinModal())}
              className={`rounded-lg px-3 py-1.5 text-[11px] font-semibold transition whitespace-nowrap ${
                safety.safeModeHalted
                  ? 'bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/50 hover:bg-emerald-500/30'
                  : 'bg-rose-500/20 text-rose-300 ring-1 ring-rose-500/50 hover:bg-rose-500/30'
              } disabled:opacity-50`}
            >
              {busyAction === 'kill'
                ? 'Aktualisiere...'
                : safety.safeModeHalted
                  ? 'Entsperren (PIN)'
                  : 'NOT-AUS AKTIVIEREN'}
            </button>
          </div>
        </div>
      </div>

      {safety.safeModeHalted && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-950/30 px-4 py-3 text-xs text-rose-200">
          <span className="font-semibold">SAFE-04 / Kill-Switch aktiv:</span> {safety.haltReason}
        </div>
      )}

      {/* 20d Market Breadth (nur aktives ALL40-Profil) */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <div className="mb-2.5 flex items-center gap-2">
          <Activity className="h-4 w-4 text-emerald-400" />
          <h2 className="text-sm font-semibold text-slate-100">20d Market Breadth</h2>
          <InfoTip
            text={`20d EMA 480h · Aktives v8.0-LEAN Profil: ${config.breadthMode}`}
            label="Breadth-Info"
          />
        </div>
        {renderBreadth(breadth)}
      </section>

      {/* Verdichtete Perp-Slots */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <h2 className="text-sm font-semibold text-slate-100">
              Perp-Slots ({activeSlots.length}/{effectiveMaxSlots})
            </h2>
            <InfoTip
              text={`Max ${effectiveMaxSameDir} je Richtung · E1 3/2 · S4B 2/2 · Order-Präfix: v7-*`}
              label="Slot-Limits"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-400">
            <div className="flex items-center gap-1" aria-label={`Slot-Auslastung ${activeSlots.length} von ${effectiveMaxSlots}`}>
              {Array.from({ length: effectiveMaxSlots }, (_, idx) => {
                const slot = activeSlots[idx];
                const isPos = Boolean(slot?.position);
                const isOrd = Boolean(slot?.order);
                return (
                  <span
                    key={idx}
                    className={`h-2.5 w-6 rounded-full border transition ${
                      isPos
                        ? 'border-emerald-400/70 bg-emerald-500/40'
                        : isOrd
                          ? 'border-amber-400/70 bg-amber-500/40'
                          : 'border-slate-700 bg-slate-950/70'
                    }`}
                    title={
                      slot?.position
                        ? `Slot ${idx + 1}: ${slot.position.symbol} (${slot.position.side})`
                        : slot?.order
                          ? `Slot ${idx + 1}: ${slot.order.symbol} (LIMIT)`
                          : `Slot ${idx + 1}: frei`
                    }
                  />
                );
              })}
            </div>
            <span>
              {freeSlotCount > 0
                ? `${freeSlotCount}/${effectiveMaxSlots} frei · wartet auf E1_PURE / S4B_XSEC`
                : 'Alle Slots belegt'}
            </span>
          </div>
        </div>

        {activeSlots.length > 0 && (
          <div className="mt-3 grid gap-3 md:grid-cols-2 lg:grid-cols-3">
            {activeSlots.map((slot, idx) => (
              <ActiveSlotCard
                key={slot.position?.id ?? slot.order?.id ?? idx}
                position={slot.position}
                order={slot.order}
                defaultLimitTtlMs={config.limitTtlMs}
                defaultTrailR={config.trailR}
                nowMs={timestampMs}
                onInspect={setInspectedTrade}
              />
            ))}
          </div>
        )}
      </section>

      {/* Neue Sleeve-3-Karte: K13-F Spot Sidecar (Read-Only) */}
      <K13fSidecarCard status={k13fStatus} />

      {/* Schlanke 3-Sleeve-Systemübersicht (eingeklappt per Default) */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <button
          type="button"
          onClick={() => setOverviewExpanded((v) => !v)}
          aria-expanded={overviewExpanded}
          className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-2 text-left"
        >
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-violet-400" />
            <h2 className="text-sm font-semibold text-slate-100">
              3-Sleeve-Systemübersicht
            </h2>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
            <span className="rounded border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-emerald-300">
              E1_PURE
            </span>
            <span
              className={`rounded border px-2 py-0.5 ${
                config.s4bEnabled
                  ? 'border-violet-500/40 bg-violet-500/15 text-violet-300'
                  : 'border-slate-700 bg-slate-950/60 text-slate-400'
              }`}
            >
              S4B_XSEC
            </span>
            <span
              className={`rounded border px-2 py-0.5 ${
                k13fStatus?.available
                  ? 'border-cyan-500/40 bg-cyan-500/15 text-cyan-300'
                  : 'border-slate-700 bg-slate-950/60 text-slate-400'
              }`}
            >
              K13-F{k13fStatus?.available ? ` (${k13fStatus.mode ?? 'SHADOW'})` : ''}
            </span>
            <span
              className={`rounded border px-2 py-0.5 ${
                isUtaTotal
                  ? 'border-cyan-500/40 bg-cyan-500/15 text-cyan-300'
                  : 'border-slate-700 bg-slate-950/70 text-slate-200'
              }`}
            >
              {eqSource}
            </span>
            <ChevronDown
              className={`ml-0.5 h-4 w-4 text-slate-400 transition-transform duration-200 ${
                overviewExpanded ? 'rotate-180' : ''
              }`}
            />
          </div>
        </button>

        {overviewExpanded && (
          <div className="mt-3 space-y-3">
            <div className="grid gap-2 font-mono text-[11px] sm:grid-cols-3">
              <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2">
                <div className="text-[10px] text-slate-400">Aktive Equity-Quelle</div>
                <div className={`mt-0.5 font-semibold ${isUtaTotal ? 'text-cyan-300' : 'text-slate-200'}`}>
                  {eqSource}
                </div>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2">
                <div className="text-[10px] text-slate-400">Universum</div>
                <div className="mt-0.5 font-semibold text-slate-200">
                  {activeUniverse
                    ? `${activeUniverse.mode} (${activeUniverse.count}${activeUniverse.monthKey ? ` · ${activeUniverse.monthKey}` : ''})`
                    : 'PIT-40'}
                </div>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2">
                <div className="text-[10px] text-slate-400">Version</div>
                <div className="mt-0.5 font-semibold text-emerald-300">
                  {state.appVersion ?? 'v8.0-LEAN'}
                </div>
              </div>
            </div>

            {sleeveStats && (
              <div className="grid gap-3 md:grid-cols-2">
                <SleeveTelemetryCard
                  title="Sleeve 1: E1_PURE (1h H-Div)"
                  subtitle={`Risk ${config.riskPct.toFixed(2)}% · Trail ${config.trailR.toFixed(1)}R · Top-${config.e1MaxPitRank || 40} PIT`}
                  stats={sleeveStats.E1_PURE}
                  accent="emerald"
                />
                <SleeveTelemetryCard
                  title="Sleeve 2: S4B_XSEC (00:00 UTC)"
                  subtitle={`Risk ${config.s4bRiskPct.toFixed(2)}% · Trail ${config.s4bTrailR.toFixed(1)}R · SHORT-only`}
                  stats={sleeveStats.S4B_XSEC}
                  accent="violet"
                  disabledBadge={!config.s4bEnabled}
                />
              </div>
            )}

            <div className="rounded-lg border border-cyan-500/25 bg-slate-900/70 p-3 font-mono text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-sans text-xs font-semibold text-cyan-300">
                  Sleeve 3: K13-F Spot Sidecar (Read-Only · 30% Pot)
                </span>
                <span className="text-[10px] text-slate-400">
                  {k13fStatus?.available
                    ? `${k13fStatus.mode ?? 'SHADOW'} · ${k13fStatus.currentState?.targetAsset ?? 'CASH'} ${(k13fStatus.currentState?.targetWeightPct ?? 0).toFixed(1)}% · §23 YTD: ${k13fStatus.taxSummary?.spotSellEventsYtd ?? 0}`
                    : 'Nicht initialisiert'}
                </span>
              </div>
            </div>
          </div>
        )}
      </section>

      {inspectedTrade && (
        <Suspense fallback={null}>
          <TradeChartModal
            trade={
              inspectedTrade.kind === 'position'
                ? {
                    kind: 'position',
                    position:
                      openPositions.find((p) => p.id === inspectedTrade.position.id) ??
                      inspectedTrade.position,
                  }
                : {
                    kind: 'order',
                    order:
                      pendingOrders.find((o) => o.id === inspectedTrade.order.id) ??
                      inspectedTrade.order,
                  }
            }
            defaultTrailR={config.trailR}
            defaultActivationR={config.activationR}
            onClose={() => setInspectedTrade(null)}
          />
        </Suspense>
      )}
    </div>
  );
}
