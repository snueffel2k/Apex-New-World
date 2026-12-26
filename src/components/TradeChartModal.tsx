import { useEffect, useState } from 'react';
import { Activity, Clock, ShieldCheck, X } from 'lucide-react';
import type { OrderRecord, PositionRecord } from '../shared/types.ts';
import { getChartOverlayPalette, useActiveUiTheme } from '../utils/chartThemePalette.ts';
import { formatDynamicPrice } from '../shared/pricePrecision.ts';
import {
  CandlestickChart,
  type ChartMarkerSpec,
  type ChartPriceLineSpec,
} from './CandlestickChart.tsx';

export type InspectedTrade =
  | { kind: 'position'; position: PositionRecord }
  | { kind: 'order'; order: OrderRecord };

interface TradeChartModalProps {
  trade: InspectedTrade | null;
  defaultTrailR: number;
  defaultActivationR: number;
  onClose: () => void;
}

function formatUtcShort(tsMs: number | null | undefined): string {
  if (!tsMs) return '—';
  return new Date(tsMs).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function pctDiff(target: number, base: number): string {
  if (!Number.isFinite(target) || !Number.isFinite(base) || base <= 0) return '';
  const pct = ((target - base) / base) * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
}

export function TradeChartModal({
  trade,
  defaultTrailR,
  defaultActivationR,
  onClose,
}: TradeChartModalProps) {
  const [showBtcShadow, setShowBtcShadow] = useState(false);
  const activeTheme = useActiveUiTheme();
  const overlayPal = getChartOverlayPalette(activeTheme);

  useEffect(() => {
    if (!trade) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [trade, onClose]);

  if (!trade) return null;

  const isPosition = trade.kind === 'position';
  const isClosedPosition =
    isPosition &&
    trade.position.status === 'CLOSED' &&
    trade.position.exitPrice !== null &&
    Number.isFinite(trade.position.exitPrice);
  const item = isPosition ? trade.position : trade.order;
  const isLong = item.side === 'LONG';
  const isS4b = item.sleeve === 'S4B_XSEC';
  const sleeveLabel = isS4b ? 'S4B_XSEC' : 'E1_PURE';
  const sleeveShort = isS4b ? 'S4B' : 'E1';

  const entryPrice = isPosition ? trade.position.entryPrice : trade.order.limitPrice;
  const slPrice = item.slPrice;
  const activationPrice = item.activationPrice;
  const trailingStopDist = item.trailingStopDist;
  const effectiveTrailR = item.trailR ?? defaultTrailR;
  const effectiveActR = item.activationR ?? defaultActivationR;
  const timeStopHours = item.timeStopHours ?? (isS4b ? 120 : 140);
  const openedAtMs = isPosition ? trade.position.openedAtMs : trade.order.createdAtMs;

  const slDiffStr = pctDiff(slPrice, entryPrice);
  const actDiffStr = pctDiff(activationPrice, entryPrice);
  const closedPos = isClosedPosition ? trade.position : null;
  const isWin = (closedPos?.trueR ?? closedPos?.realisedPnlUsd ?? 0) >= 0;
  const liveTrailExitPrice =
    isPosition &&
    !isClosedPosition &&
    typeof trade.position.liveTrailingStopPrice === 'number' &&
    Number.isFinite(trade.position.liveTrailingStopPrice) &&
    trade.position.liveTrailingStopPrice > 0
      ? trade.position.liveTrailingStopPrice
      : null;
  const liveTrailExitDiffStr =
    liveTrailExitPrice !== null ? pctDiff(liveTrailExitPrice, entryPrice) : '';
  const liveUnrealisedPnl =
    isPosition &&
    !isClosedPosition &&
    typeof trade.position.liveUnrealisedPnlUsd === 'number' &&
    Number.isFinite(trade.position.liveUnrealisedPnlUsd)
      ? trade.position.liveUnrealisedPnlUsd
      : null;

  const priceLines: ChartPriceLineSpec[] = [
    {
      price: entryPrice,
      color: isPosition ? overlayPal.entryLine : overlayPal.limitLine,
      lineWidth: 2,
      lineStyle: 'solid',
      title: isPosition ? 'ENTRY' : 'LIMIT',
    },
    {
      price: slPrice,
      color: overlayPal.slLine,
      lineWidth: 2,
      lineStyle: 'dashed',
      title: isS4b ? 'S4B SL' : 'SL',
    },
    {
      price: activationPrice,
      color: overlayPal.trailActLine,
      lineWidth: 2,
      lineStyle: 'dashed',
      title: `TRAIL +${effectiveActR.toFixed(1)}R`,
    },
  ];

  if (liveTrailExitPrice !== null) {
    priceLines.push({
      price: liveTrailExitPrice,
      color: overlayPal.trailExitLine,
      lineWidth: 2,
      lineStyle: 'solid',
      title: 'TRAIL EXIT',
    });
  }

  if (closedPos && closedPos.exitPrice !== null) {
    priceLines.push({
      price: closedPos.exitPrice,
      color: isWin ? overlayPal.exitWinLine : overlayPal.exitLossLine,
      lineWidth: 2,
      lineStyle: 'solid',
      title: 'EXIT',
    });
  }

  const markers: ChartMarkerSpec[] = [
    {
      timestamp: Math.floor(openedAtMs / 1000),
      position: isLong ? 'belowBar' : 'aboveBar',
      color: isLong ? overlayPal.longMarker : overlayPal.shortMarker,
      shape: isLong ? 'arrowUp' : 'arrowDown',
      text: isPosition ? `${sleeveShort} ${item.side}` : `${sleeveShort} LIMIT`,
    },
  ];

  if (closedPos && closedPos.closedAtMs) {
    const rText =
      closedPos.trueR !== null
        ? `${closedPos.trueR >= 0 ? '+' : ''}${closedPos.trueR.toFixed(2)}R`
        : 'EXIT';
    markers.push({
      timestamp: Math.floor(closedPos.closedAtMs / 1000),
      position: isLong ? 'aboveBar' : 'belowBar',
      color: isWin ? overlayPal.exitWinLine : overlayPal.exitLossLine,
      shape: isLong ? 'arrowDown' : 'arrowUp',
      text: `EXIT ${rText}`,
    });
  }

  const syncKey = isPosition
    ? `pos-${trade.position.id}-${trade.position.status}-${trade.position.symbol}`
    : `ord-${trade.order.id}-${trade.order.symbol}`;

  const hudPills = (
    <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] sm:text-[11px]">
      <span
        className={`rounded border px-1.5 py-0.5 font-semibold ${
          isPosition
            ? 'border-cyan-500/40 bg-cyan-500/15 text-cyan-300'
            : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
        }`}
      >
        {isPosition ? 'ENTRY' : 'LIMIT'} {formatDynamicPrice(entryPrice)}
      </span>
      <span className="rounded border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 font-semibold text-rose-300">
        SL {formatDynamicPrice(slPrice)} {slDiffStr ? `(${slDiffStr})` : ''}
      </span>
      <span className="rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 font-semibold text-emerald-300">
        TRAIL AKTIV {formatDynamicPrice(activationPrice)} {actDiffStr ? `(${actDiffStr})` : ''}
      </span>
      {liveTrailExitPrice !== null && (
        <span className="rounded border border-amber-400/60 bg-amber-500/20 px-1.5 py-0.5 font-semibold text-amber-200">
          TRAIL EXIT {formatDynamicPrice(liveTrailExitPrice)}{' '}
          {liveTrailExitDiffStr ? `(${liveTrailExitDiffStr})` : ''}
        </span>
      )}
      {closedPos && closedPos.exitPrice !== null && (
        <span
          className={`rounded border px-1.5 py-0.5 font-semibold ${
            isWin
              ? 'border-emerald-400/50 bg-emerald-500/20 text-emerald-200'
              : 'border-rose-400/50 bg-rose-500/20 text-rose-200'
          }`}
        >
          EXIT {formatDynamicPrice(closedPos.exitPrice)}
          {closedPos.trueR !== null
            ? ` (${closedPos.trueR >= 0 ? '+' : ''}${closedPos.trueR.toFixed(2)}R)`
            : ''}
        </span>
      )}
    </div>
  );

  const hudRightExtra =
    item.symbol.toUpperCase() !== 'BTCUSDT' ? (
      <button
        type="button"
        onClick={() => setShowBtcShadow((v) => !v)}
        className={`cursor-pointer rounded border px-2 py-1 text-[10px] font-medium transition-colors sm:text-[11px] ${
          showBtcShadow
            ? 'border-cyan-500/50 bg-cyan-500/20 text-cyan-200'
            : 'border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
        }`}
        title="Normalisierte BTC-Vergleichskurve ein-/ausblenden"
      >
        BTC
      </button>
    ) : null;

  const bottomLegend = (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-800 bg-slate-900/90 px-3 py-2 font-mono text-[10px] text-slate-400 sm:text-[11px]">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span>
          Qty: <strong className="text-slate-200">{item.qty}</strong>
        </span>
        <span>
          Risk (1R): <strong className="text-slate-200">${item.riskUsd.toFixed(2)}</strong>
        </span>
        {liveUnrealisedPnl !== null && (
          <span>
            uPnL:{' '}
            <strong className={liveUnrealisedPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
              {liveUnrealisedPnl >= 0 ? '+' : '-'}${Math.abs(liveUnrealisedPnl).toFixed(2)}
            </strong>
          </span>
        )}
        <span>
          Hardware-Chandelier:{' '}
          <strong className="text-emerald-300">
            {effectiveTrailR.toFixed(1)}R (±{formatDynamicPrice(trailingStopDist)})
          </strong>
        </span>
        <span className="inline-flex items-center gap-1">
          <Clock className="h-3 w-3 text-slate-500" />
          Time-Stop: <strong className="text-slate-200">{timeStopHours}h</strong>
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-3 text-slate-500">
        <span>
          {isPosition ? 'Eröffnet' : 'Order'}: {formatUtcShort(openedAtMs)}
        </span>
        {closedPos ? (
          <>
            <span>Closed: {formatUtcShort(closedPos.closedAtMs)}</span>
            <span className={`font-semibold ${isWin ? 'text-emerald-400' : 'text-rose-400'}`}>
              PnL: {(closedPos.realisedPnlUsd ?? 0) >= 0 ? '+' : '-'}$
              {Math.abs(closedPos.realisedPnlUsd ?? 0).toFixed(2)}
              {closedPos.closeReason ? ` · ${closedPos.closeReason}` : ''}
            </span>
          </>
        ) : (
          isPosition && (
            <span
              className={`inline-flex items-center gap-1 font-semibold ${
                trade.position.hardwareStopVerified ? 'text-emerald-400' : 'text-amber-400'
              }`}
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              {trade.position.hardwareStopVerified ? 'Hardware-Trail aktiv' : 'Self-Heal ausstehend'}
            </span>
          )
        )}
      </div>
    </div>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-1.5 backdrop-blur-sm sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Trade-Chart ${item.symbol}`}
      onClick={onClose}
    >
      <div
        className="flex h-[94vh] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-slate-700/80 bg-slate-950 shadow-2xl sm:h-[90vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900 px-3 py-2.5 sm:px-4">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                isS4b
                  ? 'border-violet-500/40 bg-violet-500/20 text-violet-300'
                  : 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
              }`}
            >
              {sleeveLabel}
            </span>
            <span className="font-mono text-base font-bold text-slate-100 sm:text-lg">
              {item.symbol}
            </span>
            <span
              className={`rounded px-2 py-0.5 font-mono text-[11px] font-semibold ${
                isLong ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'
              }`}
            >
              {isPosition ? item.side : `${item.side} LIMIT`}
            </span>
            {closedPos && (
              <span className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-300">
                CLOSED
              </span>
            )}
            {isPosition ? (
              <span className="rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 font-mono text-[11px] text-slate-300">
                {trade.position.leverage}x{' '}
                {trade.position.marginMode === 'ISOLATED_MARGIN' ? 'ISO' : 'ISOLATED'}
              </span>
            ) : (
              <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[11px] text-amber-300">
                {trade.order.entryOrderType === 'IOC_LIMIT' ? 'IOC-LIMIT' : 'POST-ONLY'}
              </span>
            )}
            <span className="hidden items-center gap-1 font-mono text-[11px] text-slate-400 sm:inline-flex">
              <Activity className="h-3.5 w-3.5 text-cyan-400" />
              {item.mode}
            </span>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700"
            aria-label="Chart schließen"
          >
            <X className="h-4 w-4" />
            <span className="hidden sm:inline">Schließen</span>
          </button>
        </div>

        {/* Full-Height Candlestick Chart */}
        <div className="min-h-0 flex-1">
          <CandlestickChart
            symbol={item.symbol}
            initialTimeframe="1h"
            syncKey={syncKey}
            referencePrice={entryPrice}
            priceLines={priceLines}
            markers={markers}
            candleLimit={240}
            defaultVisibleBars={80}
            outerClassName="relative flex h-full w-full flex-col overflow-hidden bg-slate-950 text-slate-200"
            canvasContainerClassName="relative h-full min-h-[260px] w-full flex-1 overflow-hidden bg-slate-950"
            focusLabel="Fokus"
            hudLeftExtra={hudPills}
            hudRightExtra={hudRightExtra}
            bottomLegend={bottomLegend}
            enableBtcShadow={showBtcShadow}
            enableLivePolling={!isClosedPosition}
          />
        </div>
      </div>
    </div>
  );
}
