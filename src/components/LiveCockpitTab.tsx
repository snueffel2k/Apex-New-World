import { lazy, Suspense, useState } from 'react';
import {
  Activity,
  AlertOctagon,
  ChevronDown,
  Layers,
  Maximize2,
  ShieldAlert,
  TrendingUp,
  Zap,
} from 'lucide-react';
import type {
  ApiStateResponse,
  BreadthSnapshot,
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
  authenticated: boolean;
  onToggleKillSwitch: () => Promise<void>;
  onOpenPinModal: () => void;
  busyAction: string | null;
}

function formatUtc(tsMs: number | null): string {
  if (!tsMs) return '—';
  return new Date(tsMs).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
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
  const borderClass =
    disabledBadge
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
            <span className="ml-1 text-[10px] text-slate-500">(Offen/Pend)</span>
          </span>
        </div>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 font-mono text-xs sm:grid-cols-5">
        <div className="rounded bg-slate-950/60 px-2 py-1.5">
          <div className="text-[10px] text-slate-500">Closed</div>
          <div className="mt-0.5 font-semibold text-slate-200">
            {stats.closedCount}
            {stats.closedCount > 0 && (
              <span className="ml-1 text-[10px] font-normal text-slate-400">({stats.winCount}W)</span>
            )}
          </div>
        </div>
        <div className="rounded bg-slate-950/60 px-2 py-1.5">
          <div className="text-[10px] text-slate-500">Winrate</div>
          <div className="mt-0.5 font-semibold text-slate-200">
            {stats.winRatePct !== null ? `${stats.winRatePct.toFixed(1)}%` : '—'}
          </div>
        </div>
        <div className="rounded bg-slate-950/60 px-2 py-1.5">
          <div className="text-[10px] text-slate-500">Total True-R</div>
          <div className={`mt-0.5 font-semibold ${trueRColor}`}>
            {stats.totalTrueR >= 0 ? `+${stats.totalTrueR.toFixed(2)}R` : `${stats.totalTrueR.toFixed(2)}R`}
          </div>
        </div>
        <div className="rounded bg-slate-950/60 px-2 py-1.5">
          <div className="text-[10px] text-slate-500">Realised PnL</div>
          <div className={`mt-0.5 font-semibold ${pnlColor}`}>
            {stats.realisedPnlUsd >= 0
              ? `+$${stats.realisedPnlUsd.toFixed(2)}`
              : `-$${Math.abs(stats.realisedPnlUsd).toFixed(2)}`}
          </div>
        </div>
        <div className="col-span-2 rounded bg-slate-950/60 px-2 py-1.5 sm:col-span-1">
          <div className="text-[10px] text-slate-500">Fill-Rate</div>
          <div className="mt-0.5 font-semibold text-slate-200">
            {stats.fillRatePct !== null ? `${stats.fillRatePct.toFixed(0)}%` : '—'}
            <span className="ml-1 text-[10px] font-normal text-slate-500">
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
  active,
  passesLong,
  passesShort,
}: {
  label: string;
  longShare: number;
  shortShare: number;
  threshold: number;
  bullCount: number;
  totalCount: number;
  active: boolean;
  passesLong: boolean;
  passesShort: boolean;
}) {
  const longPct = Math.max(0, Math.min(100, longShare * 100));
  const shortPct = Math.max(0, Math.min(100, shortShare * 100));
  const anyPass = passesLong || passesShort;
  return (
    <div
      className={`rounded-lg border p-3 ${
        active ? 'border-emerald-500/40 bg-slate-900/90' : 'border-slate-800 bg-slate-900/40'
      }`}
    >
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-medium text-slate-200">
          {label}{' '}
          {active && (
            <span className="ml-1 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">
              AKTIV
            </span>
          )}
        </span>
        <span className={`font-mono font-semibold ${anyPass ? 'text-emerald-400' : 'text-amber-400'}`}>
          L {longPct.toFixed(1)}% ({bullCount}/{totalCount}) · S {shortPct.toFixed(1)}% ({Math.max(0, totalCount - bullCount)}/{totalCount}) · ≥ {(threshold * 100).toFixed(0)}%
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
        <span className={passesLong ? 'text-emerald-400' : 'text-slate-500'}>
          LONG {passesLong ? 'FREI' : 'GESPERRT'}
        </span>
        <span className={passesShort ? 'text-rose-400' : 'text-slate-500'}>
          SHORT {passesShort ? 'FREI' : 'GESPERRT'}
        </span>
      </div>
    </div>
  );
}

function SlotCard({
  index,
  position,
  order,
  defaultLimitTtlMs,
  defaultTrailR,
  s4bEnabled,
  nowMs,
  onInspect,
}: {
  index: number;
  position?: PositionRecord;
  order?: OrderRecord;
  defaultLimitTtlMs: number;
  defaultTrailR: number;
  s4bEnabled: boolean;
  nowMs: number;
  onInspect: (trade: InspectedTrade) => void;
}) {
  if (!position && !order) {
    return (
      <div className="flex h-36 flex-col items-center justify-center rounded-xl border border-dashed border-slate-800 bg-slate-900/30 text-xs text-slate-500">
        <span>Slot #{index + 1} Frei</span>
        <span className="mt-1 text-[11px] text-slate-600">
          {s4bEnabled ? 'Wartet auf E1_PURE / S4B_XSEC' : 'Wartet auf E1_PURE + Breadth'}
        </span>
      </div>
    );
  }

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
            <Maximize2 className="h-3.5 w-3.5 text-slate-500 transition-colors group-hover:text-cyan-400" />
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
          <Maximize2 className="h-3.5 w-3.5 text-slate-500 transition-colors group-hover:text-amber-300" />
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
  authenticated,
  onToggleKillSwitch,
  onOpenPinModal,
  busyAction,
}: LiveCockpitTabProps) {
  const [inspectedTrade, setInspectedTrade] = useState<InspectedTrade | null>(null);
  const [telemetryExpanded, setTelemetryExpanded] = useState(false);

  if (!state) {
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-8 text-center text-sm text-slate-400">
        Lade Apex v7.2 Echtzeit-Status...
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
  const slotCount = Math.max(effectiveMaxSlots, activeSlots.length);

  const sleeveStats = diagnostics?.sleeveStats;
  const volRatio = diagnostics?.marketVolRatio24v30d ?? breadth?.marketVolRatio24v30d;
  const invVolMult = diagnostics?.inverseVolMultiplier ?? breadth?.inverseVolMultiplier;
  const cppiMult = diagnostics?.cppiMultiplier;
  const effectiveRiskMult =
    diagnostics?.effectiveRiskMultiplier ??
    (invVolMult !== undefined || cppiMult !== undefined
      ? (invVolMult ?? 1) * (cppiMult ?? 1)
      : undefined);
  const showDualSleeveTelemetry = Boolean(
    sleeveStats || volRatio !== undefined || invVolMult !== undefined || effectiveRiskMult !== undefined
  );

  const renderBreadth = (b: BreadthSnapshot | null) => {
    if (!b) {
      return (
        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-4 text-xs text-slate-400">
          Noch kein 20d-EMA480 Marktbreiten-Snapshot vorhanden. Starte einen manuellen Scan im Tab „Signale“.
        </div>
      );
    }
    return (
      <div className="grid gap-3 md:grid-cols-2">
        <BreadthBar
          label="ALL40 Breite (EMA 480)"
          longShare={b.longAlignedAll40}
          shortShare={b.shortAlignedAll40}
          threshold={0.4}
          bullCount={b.all40BullCount}
          totalCount={b.all40TotalCount}
          active={config.breadthMode === 'ALL40_40PCT'}
          passesLong={b.passesLongAll40}
          passesShort={b.passesShortAll40}
        />
        <BreadthBar
          label="MAJ10 Breite (EMA 480)"
          longShare={b.longAlignedMaj10}
          shortShare={b.shortAlignedMaj10}
          threshold={0.5}
          bullCount={b.maj10BullCount}
          totalCount={b.maj10TotalCount}
          active={config.breadthMode === 'MAJ10_50PCT'}
          passesLong={b.passesLongMaj10}
          passesShort={b.passesShortMaj10}
        />
      </div>
    );
  };

  return (
    <div className="space-y-5">
      {/* Top KPI Grid */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span className="inline-flex flex-wrap items-center gap-1.5">
              <span>Equity ({config.executionMode})</span>
              {config.executionMode === 'AUTO_LIVE' && (() => {
                const eqSource =
                  safety.equitySource ??
                  diagnostics?.equitySource ??
                  (config.useUtaTotalEquity ? 'UTA_TOTAL_EQUITY' : 'USDT_COIN_EQUITY');
                const isUtaTotal = eqSource === 'UTA_TOTAL_EQUITY';
                return (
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
                );
              })()}
            </span>
            <TrendingUp className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-1.5 font-mono text-2xl font-bold text-slate-100">
            ${safety.currentEquityUsd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-400">
            Peak: ${safety.peakEquityUsd.toFixed(2)} · Risk: E1 {config.riskPct.toFixed(2)}%
            {config.s4bEnabled ? ` / S4B ${config.s4bRiskPct.toFixed(2)}%` : ''}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>SAFE-04 (24h R / Max DD)</span>
            <ShieldAlert className={`h-4 w-4 ${safety.safeModeHalted ? 'text-rose-400' : 'text-emerald-400'}`} />
          </div>
          <div className="mt-1.5 font-mono text-2xl font-bold text-slate-100">
            {safety.rolling24hR >= 0 ? `+${safety.rolling24hR.toFixed(2)}R` : `${safety.rolling24hR.toFixed(2)}R`}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-400">
            Cap: {safety.rolling24hLossCapR.toFixed(1)}R · DD: {safety.drawdownPct.toFixed(2)}% / {safety.maxEquityDdPct.toFixed(0)}%
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span className="inline-flex items-center gap-1">
              <span>GATE-01 US-Makro</span>
              <InfoTip text={macroStandDown.reason} label="GATE-01 Details" />
            </span>
            <Zap className={`h-4 w-4 ${macroStandDown.active ? 'text-amber-400' : 'text-emerald-400'}`} />
          </div>
          <div
            className={`mt-1.5 font-mono text-lg font-bold ${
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
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span className="inline-flex items-center gap-1">
              <span>Not-Aus</span>
              <InfoTip text={`Letzter Scan: ${formatUtc(lastScanAtMs)}`} label="Scan-Zeit" />
            </span>
            <AlertOctagon className={`h-4 w-4 ${safety.safeModeHalted ? 'text-rose-400' : 'text-slate-500'}`} />
          </div>
          <button
            type="button"
            disabled={busyAction === 'kill'}
            onClick={() => (authenticated ? void onToggleKillSwitch() : onOpenPinModal())}
            className={`mt-2 w-full rounded-lg px-3 py-2 text-xs font-semibold transition ${
              safety.safeModeHalted
                ? 'bg-emerald-600/20 text-emerald-300 ring-1 ring-emerald-500/50 hover:bg-emerald-600/30'
                : 'bg-rose-600/20 text-rose-300 ring-1 ring-rose-500/50 hover:bg-rose-600/30'
            } disabled:opacity-50`}
          >
            {busyAction === 'kill'
              ? 'Aktualisiere...'
              : safety.safeModeHalted
                ? 'Kill-Switch entsperren (PIN)'
                : 'NOT-AUS AKTIVIEREN'}
          </button>
        </div>
      </div>

      {safety.safeModeHalted && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-950/30 px-4 py-3 text-xs text-rose-200">
          <span className="font-semibold">SAFE-04 / Kill-Switch aktiv:</span> {safety.haltReason}
        </div>
      )}

      {/* 20d Market Breadth */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-emerald-400" />
            <h2 className="text-sm font-semibold text-slate-100">20d Market Breadth</h2>
            <InfoTip text={`20d EMA 480h · Aktives Profil: ${config.breadthMode}`} label="Breadth-Info" />
          </div>
        </div>
        {renderBreadth(breadth)}
      </section>

      {/* Portfolio Slots */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <h2 className="text-sm font-semibold text-slate-100">
              Portfolio-Slots ({activeSlots.length}/{effectiveMaxSlots})
            </h2>
            <InfoTip
              text={`Max ${effectiveMaxSameDir} je Richtung · Order-Präfix: v7-*`}
              label="Slot-Limits"
            />
          </div>
        </div>
        <div className="grid gap-3 md:grid-cols-3">
          {Array.from({ length: slotCount }, (_, idx) => (
            <SlotCard
              key={idx}
              index={idx}
              position={activeSlots[idx]?.position}
              order={activeSlots[idx]?.order}
              defaultLimitTtlMs={config.limitTtlMs}
              defaultTrailR={config.trailR}
              s4bEnabled={config.s4bEnabled}
              nowMs={timestampMs}
              onInspect={setInspectedTrade}
            />
          ))}
        </div>
      </section>

      {/* Dual-Sleeve Telemetrie & Risk-Scaling (eingeklappt per Default, ganz unten) */}
      {showDualSleeveTelemetry && (
        <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
          <button
            type="button"
            onClick={() => setTelemetryExpanded((v) => !v)}
            aria-expanded={telemetryExpanded}
            className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-2 text-left"
          >
            <div className="flex items-center gap-2">
              <Layers className="h-4 w-4 text-violet-400" />
              <h2 className="text-sm font-semibold text-slate-100">
                Dual-Sleeve Telemetrie & Risk-Scaling
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
              <span
                className={`rounded border px-2 py-0.5 ${
                  config.s4bEnabled
                    ? 'border-violet-500/40 bg-violet-500/15 text-violet-300'
                    : 'border-slate-700 bg-slate-800 text-slate-400'
                }`}
              >
                S4B_XSEC: {config.s4bEnabled ? 'AKTIV' : 'AUS'}
              </span>
              <span
                className={`rounded border px-2 py-0.5 ${
                  config.inverseVolEnabled
                    ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                    : 'border-slate-700 bg-slate-800 text-slate-400'
                }`}
              >
                InvVol: {config.inverseVolEnabled ? 'AN' : 'AUS'}
              </span>
              <span
                className={`rounded border px-2 py-0.5 ${
                  config.cppiMode === 'STD'
                    ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                    : 'border-slate-700 bg-slate-800 text-slate-400'
                }`}
              >
                CPPI: {config.cppiMode}
              </span>
              <ChevronDown
                className={`ml-1 h-4 w-4 text-slate-400 transition-transform duration-200 ${
                  telemetryExpanded ? 'rotate-180' : ''
                }`}
              />
            </div>
          </button>

          {telemetryExpanded && (
            <div className="mt-3">
              <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 font-mono">
                  <div className="text-[10px] text-slate-400">24h/30d VolRatio</div>
                  <div className="mt-0.5 text-sm font-bold text-slate-100">
                    {volRatio !== undefined ? `${volRatio.toFixed(2)}×` : '—'}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 font-mono">
                  <div className="text-[10px] text-slate-400">InvVol ×</div>
                  <div className="mt-0.5 text-sm font-bold text-sky-300">
                    {invVolMult !== undefined
                      ? `${invVolMult.toFixed(2)}×`
                      : config.inverseVolEnabled
                        ? '1.00×'
                        : '1.00× (Aus)'}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 font-mono">
                  <div className="text-[10px] text-slate-400">CPPI ×</div>
                  <div className="mt-0.5 text-sm font-bold text-amber-300">
                    {cppiMult !== undefined
                      ? `${cppiMult.toFixed(2)}×`
                      : config.cppiMode === 'OFF'
                        ? '1.00× (OFF)'
                        : '1.00×'}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 font-mono">
                  <div className="text-[10px] text-slate-400">Effektiver Risiko-Multiplikator</div>
                  <div
                    className={`mt-0.5 text-sm font-bold ${
                      effectiveRiskMult === undefined
                        ? 'text-slate-300'
                        : effectiveRiskMult < 0.85
                          ? 'text-amber-300'
                          : 'text-emerald-300'
                    }`}
                  >
                    {effectiveRiskMult !== undefined ? `${effectiveRiskMult.toFixed(2)}×` : '—'}
                  </div>
                </div>
              </div>

              {sleeveStats && (
                <div className="grid gap-3 md:grid-cols-2">
                  <SleeveTelemetryCard
                    title="Sleeve 1: E1_PURE (1h H-Div)"
                    subtitle={`Risk ${config.riskPct.toFixed(2)}% · Trail ${config.trailR.toFixed(1)}R · Max ${config.e1MaxSlots} Slots`}
                    stats={sleeveStats.E1_PURE}
                    accent="emerald"
                  />
                  <SleeveTelemetryCard
                    title="Sleeve 2: S4B_XSEC (00:00 UTC)"
                    subtitle={`Risk ${config.s4bRiskPct.toFixed(2)}% · Trail ${config.s4bTrailR.toFixed(1)}R · Max ${config.s4bMaxSlots} Slots`}
                    stats={sleeveStats.S4B_XSEC}
                    accent="violet"
                    disabledBadge={!config.s4bEnabled}
                  />
                </div>
              )}
            </div>
          )}
        </section>
      )}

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
