import { Activity, AlertOctagon, ShieldAlert, TrendingUp, Zap } from 'lucide-react';
import type { ApiStateResponse, BreadthSnapshot, OrderRecord, PositionRecord } from '../shared/types.ts';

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
  limitTtlMs,
  nowMs,
}: {
  index: number;
  position?: PositionRecord;
  order?: OrderRecord;
  limitTtlMs: number;
  nowMs: number;
}) {
  if (!position && !order) {
    return (
      <div className="flex h-36 flex-col items-center justify-center rounded-xl border border-dashed border-slate-800 bg-slate-900/30 text-xs text-slate-500">
        <span>Slot #{index + 1} Frei</span>
        <span className="mt-1 text-[11px] text-slate-600">Wartet auf E1_PURE + Breadth</span>
      </div>
    );
  }

  if (position) {
    const isLong = position.side === 'LONG';
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-3.5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="font-mono text-sm font-bold text-slate-100">{position.symbol}</span>
            <span
              className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                isLong ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'
              }`}
            >
              {position.side}
            </span>
          </div>
          <span className="font-mono text-[11px] text-slate-400">
            {position.leverage}x {position.marginMode === 'ISOLATED_MARGIN' ? 'ISO' : ''}
          </span>
        </div>
        <div className="mt-2.5 grid grid-cols-2 gap-y-1 font-mono text-xs">
          <span className="text-slate-400">Entry</span>
          <span className="text-right text-slate-200">{formatPrice(position.entryPrice)}</span>
          <span className="text-slate-400">Swing16 SL</span>
          <span className="text-right text-rose-300">{formatPrice(position.slPrice)}</span>
          <span className="text-slate-400">1.4R Trail</span>
          <span className="text-right text-emerald-300">±{formatPrice(position.trailingStopDist)}</span>
          <span className="text-slate-400">Risk (1R)</span>
          <span className="text-right text-slate-200">${position.riskUsd.toFixed(2)}</span>
        </div>
        <div className="mt-2 flex items-center justify-between border-t border-slate-800 pt-2 text-[11px]">
          <span className={position.hardwareStopVerified ? 'text-emerald-400' : 'text-amber-400'}>
            {position.hardwareStopVerified ? '✓ Hardware-Trail aktiv' : '⏳ Self-Heal ausstehend'}
          </span>
          <span className="font-mono text-slate-500">{position.mode}</span>
        </div>
      </div>
    );
  }

  const isLong = order!.side === 'LONG';
  return (
    <div className="rounded-xl border border-amber-500/30 bg-slate-900/70 p-3.5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="font-mono text-sm font-bold text-slate-100">{order!.symbol}</span>
          <span
            className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
              isLong ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'
            }`}
          >
            {order!.side} LIMIT
          </span>
        </div>
        <span className="font-mono text-[11px] text-amber-300">
          {formatRemainingTtl(order!.createdAtMs, limitTtlMs, nowMs)}
        </span>
      </div>
      <div className="mt-2.5 grid grid-cols-2 gap-y-1 font-mono text-xs">
        <span className="text-slate-400">PostOnly</span>
        <span className="text-right text-slate-200">{formatPrice(order!.limitPrice)}</span>
        <span className="text-slate-400">Swing16 SL</span>
        <span className="text-right text-rose-300">{formatPrice(order!.slPrice)}</span>
        <span className="text-slate-400">Qty</span>
        <span className="text-right text-slate-200">{order!.qty}</span>
        <span className="text-slate-400">Risk (1R)</span>
        <span className="text-right text-slate-200">${order!.riskUsd.toFixed(2)}</span>
      </div>
    </div>
  );
}

export function LiveCockpitTab({
  state,
  authenticated,
  onToggleKillSwitch,
  onOpenPinModal,
  busyAction,
}: LiveCockpitTabProps) {
  if (!state) {
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-8 text-center text-sm text-slate-400">
        Lade Apex v7.0 Echtzeit-Status...
      </div>
    );
  }

  const { config, safety, breadth, macroStandDown, openPositions, pendingOrders, lastScanAtMs, timestampMs } = state;
  const activeSlots: Array<{ position?: PositionRecord; order?: OrderRecord }> = [
    ...openPositions.map((position) => ({ position })),
    ...pendingOrders.map((order) => ({ order })),
  ];
  const slotCount = Math.max(config.maxOpenSlots, activeSlots.length);

  const renderBreadth = (b: BreadthSnapshot | null) => {
    if (!b) {
      return (
        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-4 text-xs text-slate-400">
          Noch kein 20d-EMA480 Marktbreiten-Snapshot vorhanden. Starte einen manuellen Scan im Tab „Signal- & Fill-Forensik“.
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
            <span>Equity ({config.executionMode})</span>
            <TrendingUp className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-1.5 font-mono text-2xl font-bold text-slate-100">
            ${safety.currentEquityUsd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-400">
            Peak: ${safety.peakEquityUsd.toFixed(2)} · Risk/Trade: {config.riskPct.toFixed(1)}%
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
            <span>GATE-01 US-Makro-Schutz</span>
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
              ? 'STAND-DOWN AKTIV'
              : macroStandDown.scheduleExpired
                ? 'KALENDER ABGELAUFEN'
                : 'FREI (CLEAR)'}
          </div>
          <div className="mt-1 truncate text-[11px] text-slate-400" title={macroStandDown.reason}>
            {macroStandDown.reason}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Not-Aus (Kill-Switch)</span>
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
          <div className="mt-1.5 font-mono text-[10px] text-slate-500">
            Letzter Scan: {formatUtc(lastScanAtMs)}
          </div>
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
            <h2 className="text-sm font-semibold text-slate-100">20d Market Breadth (EMA 480h)</h2>
          </div>
          <span className="font-mono text-xs text-slate-400">Profil: {config.breadthMode}</span>
        </div>
        {renderBreadth(breadth)}
      </section>

      {/* Portfolio Slots */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-100">
            {config.maxOpenSlots}-Slot Portfolio ({activeSlots.length} / {config.maxOpenSlots} belegt · max {config.maxSameDir} je Richtung)
          </h2>
          <span className="font-mono text-xs text-slate-400">
            Order-Präfix: <span className="text-slate-200">v7-*</span>
          </span>
        </div>
        <div className="grid gap-3 md:grid-cols-3">
          {Array.from({ length: slotCount }, (_, idx) => (
            <SlotCard
              key={idx}
              index={idx}
              position={activeSlots[idx]?.position}
              order={activeSlots[idx]?.order}
              limitTtlMs={config.limitTtlMs}
              nowMs={timestampMs}
            />
          ))}
        </div>
      </section>
    </div>
  );
}
