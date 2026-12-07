import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Crosshair,
  Eye,
  History,
  Lock,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  TrendingDown,
  XCircle,
} from 'lucide-react';
import type {
  ApiRadarResponse,
  RadarGrade,
  RadarSetupRecord,
  RadarSetupStatus,
  RadarUserDecision,
} from '../shared/types.ts';
import { getInstrumentMinSpec } from '../server/config/universe.ts';
import { getChartOverlayPalette, useActiveUiTheme } from '../utils/chartThemePalette.ts';
import { formatDynamicPrice } from '../utils/pricePrecision.ts';
import { computeManualRadarSizing, computePresetRiskUsd } from '../utils/radarSizing.ts';
import { TradingViewLinkControls } from '../utils/tradingviewLinks.tsx';
import {
  CandlestickChart,
  type ChartFocusWindow,
  type ChartMarkerSpec,
  type ChartPriceLineSpec,
  type ChartTrendLineSpec,
} from './CandlestickChart.tsx';
import { InfoTip } from './InfoTip.tsx';

interface PennantRadarTabProps {
  radar: ApiRadarResponse | null;
  referenceEquityUsd: number;
  authenticated: boolean;
  onRefreshRadar: () => Promise<void>;
  onOpenPinModal: () => void;
}

const QUICK_NOTES = [
  'Sauberer Wimpel + Raum bis 2R',
  '1D-Support direkt im Weg',
  'Chart zu unsauber / News-Spike',
  'Max 2 Radar-Slots bereits belegt',
  'BTC-Bull Gegenwind',
  'Bereits Short im Apex v7 Live-Bot',
];

function formatTimeShort(tsMs: number | null | undefined): string {
  if (!tsMs || !Number.isFinite(tsMs)) return '—';
  return new Date(tsMs).toLocaleString('de-DE', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatRemaining(expiryTsMs: number, nowMs: number): string {
  const diff = expiryTsMs - nowMs;
  if (diff <= 0) return 'Abgelaufen';
  const hrs = Math.floor(diff / 3_600_000);
  const mins = Math.floor((diff % 3_600_000) / 60_000);
  return `${hrs}h ${mins}m übrig`;
}

function gradeBadgeClass(grade: RadarGrade): string {
  if (grade === 'A') return 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300';
  if (grade === 'B') return 'border-amber-500/50 bg-amber-500/15 text-amber-300';
  return 'border-slate-600 bg-slate-800 text-slate-300';
}

function statusBadgeInfo(status: RadarSetupStatus): { label: string; cls: string } {
  switch (status) {
    case 'ACTIVE':
      return {
        label: 'AKTIV · RETEST OFFEN',
        cls: 'border-cyan-500/50 bg-cyan-500/15 text-cyan-300',
      };
    case 'FILLED_SHADOW':
      return {
        label: 'RETEST GEFÜLLT (SHADOW)',
        cls: 'border-amber-500/50 bg-amber-500/15 text-amber-300',
      };
    case 'CLOSED_SHADOW':
      return {
        label: 'ABGESCHLOSSEN (SHADOW)',
        cls: 'border-slate-600 bg-slate-800/90 text-slate-200',
      };
    case 'EXPIRED_24H':
      return {
        label: 'ABGELAUFEN (>24h)',
        cls: 'border-slate-700 bg-slate-900 text-slate-400',
      };
    case 'RAN_AWAY_2R':
      return {
        label: 'WEGGELAUFEN (>2.0R)',
        cls: 'border-indigo-500/40 bg-indigo-500/10 text-indigo-300',
      };
    case 'INVALIDATED_UPPER':
      return {
        label: 'INVALIDIERT (>UPPER)',
        cls: 'border-rose-500/40 bg-rose-500/10 text-rose-300',
      };
  }
}

function decisionLabel(d: RadarUserDecision): { text: string; cls: string } {
  switch (d) {
    case 'TAKE_FULL':
      return { text: 'TAKE 1.0x', cls: 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300' };
    case 'TAKE_HALF':
      return { text: 'TAKE 0.5x', cls: 'border-sky-500/50 bg-sky-500/15 text-sky-300' };
    case 'SKIP':
      return { text: 'SKIP', cls: 'border-slate-600 bg-slate-800 text-slate-400' };
    default:
      return { text: 'OFFEN', cls: 'border-amber-500/40 bg-amber-500/10 text-amber-300' };
  }
}

function PennantSvgChart({
  setup,
  loadingSnapshot = false,
}: {
  setup: RadarSetupRecord;
  loadingSnapshot?: boolean;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const activeTheme = useActiveUiTheme();
  const pal = getChartOverlayPalette(activeTheme);
  const candles = setup.geometry.candles4h;

  if (candles.length === 0) {
    return (
      <div className="flex h-64 items-center justify-center rounded-xl border border-slate-800 bg-slate-950/60 text-xs text-slate-400">
        {loadingSnapshot
          ? 'Lade 4h-Signal-Snapshot...'
          : 'Keine 4h-Kerzendaten im Snapshot vorhanden.'}
      </div>
    );
  }

  const width = 820;
  const height = 360;
  const padL = 12;
  const padR = 78;
  const padT = 18;
  const padB = 64;
  const chartW = width - padL - padR;
  const chartH = height - padT - padB;
  const volTop = height - padB + 10;
  const volH = 42;

  const prices: number[] = [
    setup.slPrice,
    setup.retestLimitPrice,
    setup.tp1Price,
    setup.upperInvalidatePrice,
  ];
  for (const c of candles) prices.push(c.high, c.low);
  const cMin = Math.min(...candles.map((c) => c.low));
  const cMax = Math.max(...candles.map((c) => c.high));
  const visibleSupports = setup.geometry.dailySupportLevels.filter(
    (s) => s >= Math.min(cMin, setup.tp2RefPrice) * 0.94 && s <= cMax * 1.02
  );
  for (const s of visibleSupports) prices.push(s);
  if (setup.tp2RefPrice >= Math.min(cMin, setup.tp1Price) * 0.9) {
    prices.push(setup.tp2RefPrice);
  }

  const minP = Math.min(...prices) * 0.992;
  const maxP = Math.max(...prices) * 1.008;
  const spanP = Math.max(1e-12, maxP - minP);
  const maxVol = Math.max(1e-12, ...candles.map((c) => c.volume));

  const xAt = (idx: number) => padL + ((idx + 0.5) / Math.max(1, candles.length + 5)) * chartW;
  const yAt = (price: number) => padT + ((maxP - price) / spanP) * chartH;

  const findIdx = (ts: number): number => {
    let best = 0;
    let diff = Infinity;
    for (let i = 0; i < candles.length; i++) {
      const d = Math.abs(candles[i].openTime - ts);
      if (d < diff) {
        diff = d;
        best = i;
      }
    }
    return best;
  };

  const brkIdx = findIdx(setup.geometry.breakdownTime);
  const h1Idx = findIdx(setup.geometry.h1.openTime);
  const l1Idx = findIdx(setup.geometry.l1.openTime);
  const poleIdx = findIdx(setup.geometry.poleHighTime);
  const barW = Math.max(3, (chartW / (candles.length + 5)) * 0.62);
  const slAbs = Math.max(1e-12, setup.slPrice - setup.retestLimitPrice);

  const hovered = hoverIdx !== null ? candles[hoverIdx] : null;
  const lvlStartX = xAt(Math.max(0, brkIdx - 2));
  const lvlEndX = width - padR;

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-950/80 p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1">
            <span className="h-0.5 w-3 bg-amber-400" /> Obere Wimpel-Linie
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-0.5 w-3 bg-sky-400" /> Untere Wimpel-Linie
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-0.5 w-3 bg-cyan-400" /> Retest-Limit
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-0.5 w-3 bg-rose-500" /> SL
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-0.5 w-3 bg-emerald-400" /> TP1 (50%→BE)
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-0.5 w-3 border-t border-dashed border-purple-400" /> 1D Support
          </span>
        </div>
        {hovered ? (
          <span className="font-mono text-[11px] text-slate-200">
            {formatTimeShort(hovered.openTime)} · O:{formatDynamicPrice(hovered.open)} H:
            {formatDynamicPrice(hovered.high)} L:{formatDynamicPrice(hovered.low)} C:
            {formatDynamicPrice(hovered.close)}
          </span>
        ) : (
          <span className="font-mono text-[10px] text-slate-500">
            4h Snapshot bis Breakdown-Close
          </span>
        )}
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-auto w-full select-none"
        onMouseLeave={() => setHoverIdx(null)}
      >
        {/* Horizontal price grid */}
        {[0, 0.25, 0.5, 0.75, 1].map((f) => {
          const y = padT + chartH * f;
          const p = maxP - spanP * f;
          return (
            <g key={f}>
              <line
                x1={padL}
                y1={y}
                x2={lvlEndX}
                y2={y}
                stroke={pal.gridLine}
                strokeWidth="1"
                strokeDasharray="3 3"
              />
              <text
                x={lvlEndX + 4}
                y={y + 3}
                fill={pal.axisText}
                fontSize="9.5"
                fontFamily="monospace"
              >
                {formatDynamicPrice(p)}
              </text>
            </g>
          );
        })}

        {/* 1D Swing-Low Support lines */}
        {visibleSupports.map((sup, i) => {
          const y = yAt(sup);
          const distR = ((setup.retestLimitPrice - sup) / slAbs).toFixed(1);
          return (
            <g key={`sup-${i}`}>
              <line
                x1={padL}
                y1={y}
                x2={lvlEndX}
                y2={y}
                stroke={pal.dailySupportLine}
                strokeWidth="1.2"
                strokeDasharray="5 4"
                opacity="0.85"
              />
              <text
                x={padL + 4}
                y={y - 3}
                fill={pal.dailySupportText}
                fontSize="9"
                fontFamily="monospace"
              >
                1D Sup ({distR}R)
              </text>
            </g>
          );
        })}

        {/* Candles + Volume */}
        {candles.map((c, idx) => {
          const cx = xAt(idx);
          const isUp = c.close >= c.open;
          const isBrk = idx === brkIdx;
          const col = isBrk ? pal.candleBreakout : isUp ? pal.candleUp : pal.candleDown;
          const yOpen = yAt(c.open);
          const yClose = yAt(c.close);
          const bodyY = Math.min(yOpen, yClose);
          const bodyH = Math.max(1.5, Math.abs(yClose - yOpen));
          const vh = Math.max(1, (c.volume / maxVol) * volH);

          return (
            <g key={c.openTime} onMouseEnter={() => setHoverIdx(idx)}>
              <line
                x1={cx}
                y1={yAt(c.high)}
                x2={cx}
                y2={yAt(c.low)}
                stroke={col}
                strokeWidth={isBrk ? 1.8 : 1.1}
              />
              <rect
                x={cx - barW / 2}
                y={bodyY}
                width={barW}
                height={bodyH}
                fill={col}
                rx="0.8"
                stroke={isBrk ? pal.candleBreakoutStroke : 'none'}
                strokeWidth={isBrk ? 1 : 0}
              />
              <rect
                x={cx - barW / 2}
                y={volTop + volH - vh}
                width={barW}
                height={vh}
                fill={isBrk ? pal.volBreakout : isUp ? pal.volUp : pal.volDown}
                opacity="0.75"
              />
              {/* Invisible wide hit-area for smooth hover */}
              <rect
                x={cx - barW}
                y={padT}
                width={barW * 2}
                height={chartH}
                fill="transparent"
              />
            </g>
          );
        })}

        {/* Pole High Marker */}
        <g>
          <circle
            cx={xAt(poleIdx)}
            cy={yAt(setup.geometry.poleHighPrice)}
            r="3.5"
            fill={pal.poleDotFill}
            stroke={pal.poleDotStroke}
            strokeWidth="1"
          />
          <text
            x={Math.max(padL + 2, xAt(poleIdx) - 18)}
            y={Math.max(padT + 10, yAt(setup.geometry.poleHighPrice) - 6)}
            fill={pal.poleText}
            fontSize="9"
            fontFamily="monospace"
          >
            Pol {setup.factors.poleAtr}ATR
          </text>
        </g>

        {/* Pennant Shaded Wedge + Trendlines */}
        <polygon
          points={`${xAt(h1Idx)},${yAt(setup.geometry.h1.price)} ${xAt(brkIdx)},${yAt(setup.geometry.upperLineAtBrk)} ${xAt(brkIdx)},${yAt(setup.geometry.lowerLineAtBrk)} ${xAt(l1Idx)},${yAt(setup.geometry.l1.price)}`}
          fill={pal.wedgeFill}
          opacity={pal.wedgeOpacity}
        />
        <line
          x1={xAt(h1Idx)}
          y1={yAt(setup.geometry.h1.price)}
          x2={xAt(brkIdx + 2)}
          y2={yAt(setup.geometry.upperLineAtBrk)}
          stroke={pal.upperTrendLine}
          strokeWidth="2.2"
        />
        <line
          x1={xAt(l1Idx)}
          y1={yAt(setup.geometry.l1.price)}
          x2={xAt(brkIdx + 2)}
          y2={yAt(setup.geometry.lowerLineAtBrk)}
          stroke={pal.lowerTrendLine}
          strokeWidth="2.2"
        />

        {/* Action Levels (SL, Retest Limit, TP1 2R, TP2 3R) */}
        <g>
          {/* SL */}
          <line
            x1={lvlStartX}
            y1={yAt(setup.slPrice)}
            x2={lvlEndX}
            y2={yAt(setup.slPrice)}
            stroke={pal.slLine}
            strokeWidth="1.6"
          />
          <rect x={lvlEndX + 2} y={yAt(setup.slPrice) - 7} width="74" height="14" rx="3" fill={pal.slBadgeBg} />
          <text x={lvlEndX + 5} y={yAt(setup.slPrice) + 3} fill="#fff" fontSize="9" fontFamily="monospace">
            SL {formatDynamicPrice(setup.slPrice)}
          </text>

          {/* Retest Limit */}
          <line
            x1={lvlStartX}
            y1={yAt(setup.retestLimitPrice)}
            x2={lvlEndX}
            y2={yAt(setup.retestLimitPrice)}
            stroke={pal.entryLine}
            strokeWidth="1.8"
          />
          <rect
            x={lvlEndX + 2}
            y={yAt(setup.retestLimitPrice) - 7}
            width="74"
            height="14"
            rx="3"
            fill={pal.limitBadgeBg}
          />
          <text
            x={lvlEndX + 5}
            y={yAt(setup.retestLimitPrice) + 3}
            fill="#fff"
            fontSize="9"
            fontFamily="monospace"
          >
            LIM {formatDynamicPrice(setup.retestLimitPrice)}
          </text>

          {/* TP1 (2.0R) */}
          <line
            x1={lvlStartX}
            y1={yAt(setup.tp1Price)}
            x2={lvlEndX}
            y2={yAt(setup.tp1Price)}
            stroke={pal.tp1Line}
            strokeWidth="1.6"
          />
          <rect
            x={lvlEndX + 2}
            y={yAt(setup.tp1Price) - 7}
            width="74"
            height="14"
            rx="3"
            fill={pal.tp1BadgeBg}
          />
          <text
            x={lvlEndX + 5}
            y={yAt(setup.tp1Price) + 3}
            fill="#fff"
            fontSize="9"
            fontFamily="monospace"
          >
            2R {formatDynamicPrice(setup.tp1Price)}
          </text>

          {/* TP2 Ref (3.0R) */}
          {setup.tp2RefPrice >= minP && (
            <>
              <line
                x1={lvlStartX}
                y1={yAt(setup.tp2RefPrice)}
                x2={lvlEndX}
                y2={yAt(setup.tp2RefPrice)}
                stroke={pal.tp2Line}
                strokeWidth="1.2"
                strokeDasharray="4 3"
              />
              <text
                x={lvlEndX + 5}
                y={yAt(setup.tp2RefPrice) + 3}
                fill={pal.tp2Text}
                fontSize="8.5"
                fontFamily="monospace"
              >
                3R {formatDynamicPrice(setup.tp2RefPrice)}
              </text>
            </>
          )}
        </g>
      </svg>
    </div>
  );
}

function PennantLiveChart({
  setup,
  showBtcShadow,
  onToggleBtc,
}: {
  setup: RadarSetupRecord;
  showBtcShadow: boolean;
  onToggleBtc: () => void;
}) {
  const activeTheme = useActiveUiTheme();
  const pal = getChartOverlayPalette(activeTheme);
  const isWin = (setup.shadowNetR ?? 0) >= 0;
  const isSetupLive = setup.status === 'ACTIVE' || setup.status === 'FILLED_SHADOW';

  const priceLines = useMemo<ChartPriceLineSpec[]>(() => {
    const lines: ChartPriceLineSpec[] = [
      {
        price: setup.retestLimitPrice,
        color: pal.entryLine,
        lineWidth: 2,
        lineStyle: 'solid',
        title: 'RETEST LIMIT',
      },
      {
        price: setup.slPrice,
        color: pal.slLine,
        lineWidth: 2,
        lineStyle: 'dashed',
        title: 'SL',
      },
      {
        price: setup.tp1Price,
        color: pal.tp1Line,
        lineWidth: 2,
        lineStyle: 'dashed',
        title: 'TP1 2.0R',
      },
      {
        price: setup.tp2RefPrice,
        color: pal.tp2Line,
        lineWidth: 1,
        lineStyle: 'dotted',
        title: 'TP2 3.0R',
        axisLabelVisible: false,
      },
    ];

    const nearestSupports = setup.geometry.dailySupportLevels
      .filter((s) => Number.isFinite(s) && s > 0 && s < setup.retestLimitPrice)
      .sort((a, b) => b - a)
      .slice(0, 2);

    for (const sup of nearestSupports) {
      lines.push({
        price: sup,
        color: pal.dailySupportLine,
        lineWidth: 1,
        lineStyle: 'dotted',
        title: '1D SUP',
        axisLabelVisible: false,
      });
    }

    if (setup.shadowExitPrice !== null && Number.isFinite(setup.shadowExitPrice)) {
      lines.push({
        price: setup.shadowExitPrice,
        color: isWin ? pal.exitWinLine : pal.exitLossLine,
        lineWidth: 2,
        lineStyle: 'solid',
        title: 'SHADOW EXIT',
      });
    }

    return lines;
  }, [setup, isWin, pal]);

  const trendLines = useMemo<ChartTrendLineSpec[]>(
    () => [
      {
        points: [
          {
            timestamp: Math.floor(setup.geometry.h1.openTime / 1000),
            price: setup.geometry.h1.price,
          },
          {
            timestamp: Math.floor(setup.geometry.h2.openTime / 1000),
            price: setup.geometry.h2.price,
          },
          {
            timestamp: Math.floor(setup.geometry.breakdownTime / 1000),
            price: setup.geometry.upperLineAtBrk,
          },
        ],
        color: pal.upperTrendLine,
        lineWidth: 2,
        lineStyle: 'solid',
      },
      {
        points: [
          {
            timestamp: Math.floor(setup.geometry.l1.openTime / 1000),
            price: setup.geometry.l1.price,
          },
          {
            timestamp: Math.floor(setup.geometry.l2.openTime / 1000),
            price: setup.geometry.l2.price,
          },
          {
            timestamp: Math.floor(setup.geometry.breakdownTime / 1000),
            price: setup.geometry.lowerLineAtBrk,
          },
        ],
        color: pal.lowerTrendLine,
        lineWidth: 2,
        lineStyle: 'solid',
      },
    ],
    [setup, pal]
  );

  const markers = useMemo<ChartMarkerSpec[]>(() => {
    const list: ChartMarkerSpec[] = [
      {
        timestamp: Math.floor(setup.geometry.breakdownTime / 1000),
        position: 'aboveBar',
        color: pal.breakdownMarker,
        shape: 'arrowDown',
        text: 'BREAKDOWN',
      },
    ];
    if (setup.shadowEntryTsMs) {
      list.push({
        timestamp: Math.floor(setup.shadowEntryTsMs / 1000),
        position: 'aboveBar',
        color: pal.fillMarker,
        shape: 'arrowDown',
        text: 'FILL',
      });
    }
    if (setup.shadowExitTsMs) {
      list.push({
        timestamp: Math.floor(setup.shadowExitTsMs / 1000),
        position: 'belowBar',
        color: isWin ? pal.exitWinLine : pal.exitLossLine,
        shape: 'arrowUp',
        text:
          setup.shadowNetR !== null
            ? `${setup.shadowNetR >= 0 ? '+' : ''}${setup.shadowNetR.toFixed(2)}R`
            : 'EXIT',
      });
    }
    return list;
  }, [setup, isWin, pal]);

  const focusWindow = useMemo<ChartFocusWindow>(
    () => ({
      fromTimestamp: Math.floor(setup.geometry.poleHighTime / 1000),
      toTimestamp: Math.floor((setup.shadowExitTsMs ?? setup.expiryTsMs) / 1000),
    }),
    [setup]
  );

  const btcButton = (
    <button
      type="button"
      onClick={onToggleBtc}
      className={`cursor-pointer rounded border px-2 py-0.5 font-mono text-[10px] font-bold transition-colors ${
        showBtcShadow
          ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
          : 'border-slate-700 bg-slate-800/80 text-slate-300 hover:bg-slate-700'
      }`}
      title="Normalisierten BTC-Kontext im Chart ein-/ausblenden"
    >
      BTC
    </button>
  );

  const legend = (
    <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
      <span className="inline-flex items-center gap-1">
        <span className="h-0.5 w-3 bg-amber-400" /> Obere Wimpel-Linie
      </span>
      <span className="inline-flex items-center gap-1">
        <span className="h-0.5 w-3 bg-sky-400" /> Untere Wimpel-Linie
      </span>
      <span className="inline-flex items-center gap-1">
        <span className="h-0.5 w-3 bg-cyan-400" /> Retest-Limit
      </span>
      <span className="inline-flex items-center gap-1">
        <span className="h-0.5 w-3 bg-rose-500" /> SL
      </span>
      <span className="inline-flex items-center gap-1">
        <span className="h-0.5 w-3 bg-emerald-400" /> TP1 (2.0R)
      </span>
      <span className="inline-flex items-center gap-1">
        <span className="h-0.5 w-3 border-t border-dashed border-purple-400" /> 1D Support
      </span>
      {showBtcShadow && (
        <span className="inline-flex items-center gap-1">
          <span className="h-0.5 w-3 border-t border-dashed border-slate-400" /> BTC (norm.)
        </span>
      )}
    </div>
  );

  return (
    <CandlestickChart
      symbol={setup.symbol}
      syncKey={setup.id}
      initialTimeframe="4h"
      candleLimit={1000}
      defaultVisibleBars={90}
      referencePrice={setup.retestLimitPrice}
      timeframeOptions={[
        { value: '30m', label: '30m' },
        { value: '1h', label: '1h' },
        { value: '4h', label: '4h' },
        { value: '12h', label: '12h' },
        { value: '1d', label: 'Daily' },
      ]}
      priceLines={priceLines}
      trendLines={trendLines}
      markers={markers}
      focusWindow={focusWindow}
      canvasContainerClassName="h-[360px] sm:h-[420px]"
      showTradingViewLink={true}
      enableBtcShadow={showBtcShadow && setup.symbol !== 'BTCUSDT'}
      enableLivePolling={isSetupLive}
      focusLabel="Setup-Fokus"
      badgeContent={
        <div className="hidden items-center gap-1.5 rounded border border-cyan-500/30 bg-cyan-500/10 px-2 py-0.5 font-mono text-[11px] font-bold text-cyan-300 sm:flex">
          <TrendingDown className="h-3 w-3 text-rose-400" />
          <span>{setup.symbol} · 4H PENNANT</span>
        </div>
      }
      hudRightExtra={setup.symbol !== 'BTCUSDT' ? btcButton : undefined}
      bottomLegend={legend}
    />
  );
}

export function PennantRadarTab({
  radar,
  referenceEquityUsd,
  authenticated,
  onRefreshRadar,
  onOpenPinModal,
}: PennantRadarTabProps) {
  const setups = radar?.setups ?? [];
  const [filter, setFilter] = useState<'ALL' | 'ACTIVE' | 'GRADE_A' | 'TAKEN'>('ALL');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [chartView, setChartView] = useState<'live' | 'snapshot'>('live');
  const [showBtcShadow, setShowBtcShadow] = useState<boolean>(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const userEditedRiskRef = useRef(false);
  const [riskUsdInput, setRiskUsdInput] = useState<string>(() =>
    String(computePresetRiskUsd(referenceEquityUsd || 1000, 0.005))
  );
  const [entryMode, setEntryMode] = useState<'EXACT' | 'FRONTRUN'>('EXACT');
  const [noteDraft, setNoteDraft] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [snapshotCache, setSnapshotCache] = useState<Record<string, RadarSetupRecord>>({});
  const [snapshotLoadingId, setSnapshotLoadingId] = useState<string | null>(null);

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  // [P1-LF-10] Sync default 0.5% risk USD when live referenceEquityUsd loads (unless user edited it)
  useEffect(() => {
    if (userEditedRiskRef.current) return;
    if (!Number.isFinite(referenceEquityUsd) || referenceEquityUsd <= 0) return;
    setRiskUsdInput(String(computePresetRiskUsd(referenceEquityUsd, 0.005)));
  }, [referenceEquityUsd]);

  const filteredSetups = useMemo(() => {
    return setups.filter((s) => {
      if (filter === 'ACTIVE') return s.status === 'ACTIVE' || s.status === 'FILLED_SHADOW';
      if (filter === 'GRADE_A') return s.grade === 'A';
      if (filter === 'TAKEN') {
        return s.userDecision === 'TAKE_FULL' || s.userDecision === 'TAKE_HALF';
      }
      return true;
    });
  }, [setups, filter]);

  const selected = useMemo(() => {
    if (selectedId) {
      const found = filteredSetups.find((s) => s.id === selectedId);
      if (found) return found;
    }
    return filteredSetups[0] ?? setups[0] ?? null;
  }, [filteredSetups, setups, selectedId]);

  // [P1-EL-03] Lazy-load full geometry.candles4h only when Snapshot tab is opened on summary setups
  useEffect(() => {
    if (chartView !== 'snapshot' || !selected) return;
    if (selected.geometry.candles4h.length > 0 || snapshotCache[selected.id]) return;

    const controller = new AbortController();
    const targetId = selected.id;
    setSnapshotLoadingId(targetId);

    void (async () => {
      try {
        const res = await fetch(`/api/radar/${encodeURIComponent(targetId)}`, {
          credentials: 'include',
          signal: controller.signal,
        });
        if (!res.ok || controller.signal.aborted) return;
        const data = (await res.json()) as { ok?: boolean; setup?: RadarSetupRecord };
        if (!controller.signal.aborted && data.ok && data.setup) {
          setSnapshotCache((prev) => ({ ...prev, [targetId]: data.setup! }));
        }
      } catch {
        // ignore abort / transient fetch error
      } finally {
        if (!controller.signal.aborted) {
          setSnapshotLoadingId((cur) => (cur === targetId ? null : cur));
        }
      }
    })();

    return () => controller.abort();
  }, [chartView, selected, snapshotCache]);

  const snapshotSetup = useMemo(() => {
    if (!selected) return null;
    if (selected.geometry.candles4h.length > 0) return selected;
    return snapshotCache[selected.id] ?? selected;
  }, [selected, snapshotCache]);

  useEffect(() => {
    setNoteDraft(selected?.userNote ?? '');
  }, [selected?.id, selected?.userNote]);

  const copyValue = (key: string, val: string) => {
    void navigator.clipboard?.writeText(val);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1400);
  };

  const triggerRadarScan = async (lookbackDays = 0) => {
    if (!authenticated) {
      onOpenPinModal();
      return;
    }
    setBusy(lookbackDays > 0 ? 'seed' : 'scan');
    setFeedback(null);
    try {
      const res = await fetch('/api/radar/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ lookbackDays }),
      });
      const data = (await res.json()) as {
        ok: boolean;
        scannedSymbols?: number;
        newSetupsCount?: number;
        updatedLifecycleCount?: number;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setFeedback({ type: 'err', text: data.error ?? 'Radar-Scan fehlgeschlagen' });
      } else {
        setFeedback({
          type: 'ok',
          text:
            lookbackDays > 0
              ? `${lookbackDays}d-Rückblick abgeschlossen: ${data.scannedSymbols ?? 0} Coins · ${data.newSetupsCount ?? 0} neue Bear Pennants gefunden · ${data.updatedLifecycleCount ?? 0} Lifecycle-Updates`
              : `4h Live-Scan abgeschlossen: ${data.scannedSymbols ?? 0} Coins · ${data.newSetupsCount ?? 0} neue Setups · ${data.updatedLifecycleCount ?? 0} Lifecycle-Updates`,
        });
        await onRefreshRadar();
      }
    } catch (err) {
      setFeedback({
        type: 'err',
        text: `Netzwerkfehler: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setBusy(null);
    }
  };

  const saveDecision = async (decision: RadarUserDecision) => {
    if (!selected) return;
    if (!authenticated) {
      onOpenPinModal();
      return;
    }
    setBusy('decision');
    setFeedback(null);
    try {
      const res = await fetch(`/api/radar/${encodeURIComponent(selected.id)}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ decision, note: noteDraft }),
      });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!res.ok || !data.ok) {
        setFeedback({ type: 'err', text: data.error ?? 'Speichern fehlgeschlagen' });
      } else {
        setFeedback({ type: 'ok', text: `Journal gespeichert: ${decision}` });
        await onRefreshRadar();
      }
    } catch {
      setFeedback({ type: 'err', text: 'Netzwerkfehler beim Speichern der Entscheidung' });
    } finally {
      setBusy(null);
    }
  };

  const triggerAiReview = async () => {
    if (!selected) return;
    if (!authenticated) {
      onOpenPinModal();
      return;
    }
    setBusy('ai');
    setFeedback(null);
    try {
      const res = await fetch(`/api/radar/${encodeURIComponent(selected.id)}/ai-review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
      });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!res.ok || !data.ok) {
        setFeedback({ type: 'err', text: data.error ?? 'KI-Prüfung fehlgeschlagen' });
      } else {
        setFeedback({ type: 'ok', text: 'Gemini Devil’s Advocate Prüfung aktualisiert' });
        await onRefreshRadar();
      }
    } catch {
      setFeedback({ type: 'err', text: 'Netzwerkfehler bei Gemini KI-Prüfung' });
    } finally {
      setBusy(null);
    }
  };

  // Compute live Bybit Order Cheat-Sheet for selected setup ($700-safe, no $5 clamp, no || 25 fallback)
  const orderCalc = useMemo(() => {
    if (!selected) return null;
    const entry = entryMode === 'EXACT' ? selected.retestLimitPrice : selected.frontRunLimitPrice;
    const spec = getInstrumentMinSpec(selected.symbol);
    return computeManualRadarSizing({
      entry,
      sl: selected.slPrice,
      riskUsdRaw: riskUsdInput,
      spec,
    });
  }, [selected, riskUsdInput, entryMode]);

  const jStats = radar?.journalStats;

  return (
    <div className="space-y-4">
      {/* Top Safety Banner & Controls */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <TrendingDown className="h-4 w-4 text-rose-400" />
              <h2 className="text-sm font-bold text-slate-100">
                Bear-Pennant Semi-Auto Radar (4h)
              </h2>
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                <Eye className="h-3 w-3" /> READ-ONLY · 0% AUTO-EXECUTION
              </span>
              <InfoTip text="Strikt isoliertes Sidecar-Modul mit eigener SQLite-Tabelle (radar_setups). Kein Zugriff auf Order-Execution, Live-Bot-State oder SAFE-04. Du entscheidest manuell auf Bybit." />
            </div>
            <p className="text-xs text-slate-400">
              Empirisch kalibriert (Balanced 4h · harte 24h-TTL · 50% TP @ 2.0R → Breakeven + Runner · ~5 Alerts/Monat).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded-lg border px-2.5 py-1 font-mono text-[11px] font-semibold ${
                radar?.btcMacroBear === true
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                  : radar?.btcMacroBear === false
                    ? 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                    : 'border-slate-700 bg-slate-950 text-slate-400'
              }`}
            >
              BTC Makro:{' '}
              {radar?.btcMacroBear === true
                ? 'BEAR (<EMA50) ✓'
                : radar?.btcMacroBear === false
                  ? 'BULL (>EMA50) ⚠️'
                  : 'Unbekannt'}
            </span>

            <button
              type="button"
              onClick={() => void triggerRadarScan(0)}
              disabled={busy !== null}
              className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/15 px-3 py-1.5 text-xs font-semibold text-cyan-200 hover:bg-cyan-500/25 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${busy === 'scan' ? 'animate-spin' : ''}`} />
              <span>{busy === 'scan' ? 'Scanne 40 Coins...' : '4h Live-Scan'}</span>
            </button>

            <button
              type="button"
              onClick={() => void triggerRadarScan(30)}
              disabled={busy !== null}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              title="Scannt die letzten 30 Tage auf 4h-Daten (ohne Push-Spam) zum sofortigen Prüfen realer Setups"
            >
              <History className={`h-3.5 w-3.5 ${busy === 'seed' ? 'animate-spin' : ''}`} />
              <span>{busy === 'seed' ? 'Lade 30d...' : '30d Rückblick'}</span>
            </button>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-2.5 text-[11px] text-slate-400">
          <span>Letzter 4h-Scan: {formatTimeShort(radar?.lastScanAtMs)}</span>
          <span>
            Gemini Devil’s Advocate:{' '}
            {radar?.geminiConfigured ? (
              <span className="font-mono text-emerald-300">AKTIV ({radar.geminiModel})</span>
            ) : (
              <span className="font-mono text-slate-500">
                Optional (GEMINI_API_KEY nicht in .env)
              </span>
            )}
          </span>
        </div>

        {feedback && (
          <div
            className={`mt-3 rounded-lg border px-3 py-2 text-xs ${
              feedback.type === 'ok'
                ? 'border-emerald-500/40 bg-emerald-950/40 text-emerald-200'
                : 'border-rose-500/40 bg-rose-950/40 text-rose-200'
            }`}
          >
            {feedback.text}
          </div>
        )}
      </section>

      {/* Decision Journal Alpha Scorecard */}
      <section className="grid gap-3 sm:grid-cols-3">
        {[
          {
            title: 'Alle Shadow-Setups (Benchmark)',
            tip: 'Objektiver 30m-Shadow-Track aller erkannten 4h Bear Pennants (inkl. 10bps Fill-Penetration, 8bps Stop-Slippage & 50% TP@2R → BE).',
            bucket: jStats?.allClosed,
            accent: 'text-slate-100',
          },
          {
            title: 'Deine genommenen Trades (TAKE)',
            tip: 'Shadow-Ergebnis der Setups, die du mit TAKE 1.0x oder TAKE 0.5x markiert hast.',
            bucket: jStats?.takenClosed,
            accent: 'text-emerald-300',
          },
          {
            title: 'Übersprungene Alerts (SKIP)',
            tip: 'Kontrafaktischer Beweis: Wenn SKIP negativen Ø R hat, erzeugt dein Bauchgefühl + KI echtes Alpha!',
            bucket: jStats?.skippedClosed,
            accent: 'text-amber-300',
          },
        ].map((card) => (
          <div
            key={card.title}
            className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5"
          >
            <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-slate-400">
              <span>{card.title}</span>
              <InfoTip text={card.tip} />
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2 font-mono">
              <span className={`text-lg font-bold ${card.accent}`}>
                {card.bucket && card.bucket.closedCount > 0
                  ? `${card.bucket.totalR >= 0 ? '+' : ''}${card.bucket.totalR.toFixed(2)}R`
                  : '—'}
              </span>
              <span className="text-[11px] text-slate-400">
                n={card.bucket?.closedCount ?? 0} geschl. ({card.bucket?.count ?? 0} gesamt)
              </span>
            </div>
            <div className="mt-1 flex items-center justify-between font-mono text-[11px] text-slate-400">
              <span>
                WR: {card.bucket?.winRatePct != null ? `${card.bucket.winRatePct}%` : '—'}
              </span>
              <span>
                Ø R:{' '}
                {card.bucket?.avgR != null
                  ? `${card.bucket.avgR >= 0 ? '+' : ''}${card.bucket.avgR.toFixed(3)}R`
                  : '—'}
              </span>
            </div>
          </div>
        ))}
      </section>

      {/* Main Master-Detail Cockpit */}
      {setups.length === 0 ? (
        <section className="rounded-2xl border border-dashed border-slate-700 bg-slate-900/40 p-8 text-center">
          <Crosshair className="mx-auto h-8 w-8 text-slate-500" />
          <h3 className="mt-3 text-sm font-semibold text-slate-200">
            Noch keine Bear-Pennant-Setups gespeichert
          </h3>
          <p className="mx-auto mt-1 max-w-lg text-xs text-slate-400">
            Der Radar scannt automatisch zu jedem 4h-Kerzenschluss alle 40 Bybit Perpetuals (~5 Alerts/Monat).
            Klicke oben auf <strong className="text-slate-200">„30d Rückblick“</strong>, um sofort echte
            Bear Pennants der letzten 30 Tage inkl. Chart, Ampel und 30m-Shadow-Ausgang zu prüfen.
          </p>
        </section>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[330px_1fr]">
          {/* Left Queue */}
          <aside className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-3">
            <div className="flex flex-wrap gap-1">
              {(
                [
                  ['ALL', `Alle (${setups.length})`],
                  [
                    'ACTIVE',
                    `Aktiv (${setups.filter((s) => s.status === 'ACTIVE' || s.status === 'FILLED_SHADOW').length})`,
                  ],
                  ['GRADE_A', `Grade A (${setups.filter((s) => s.grade === 'A').length})`],
                  [
                    'TAKEN',
                    `Take (${setups.filter((s) => s.userDecision === 'TAKE_FULL' || s.userDecision === 'TAKE_HALF').length})`,
                  ],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setFilter(key)}
                  className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition ${
                    filter === key
                      ? 'bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40'
                      : 'bg-slate-950/70 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="max-h-[760px] space-y-2 overflow-y-auto pr-0.5">
              {filteredSetups.map((item) => {
                const isSel = selected?.id === item.id;
                const st = statusBadgeInfo(item.status);
                const dec = decisionLabel(item.userDecision);
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSelectedId(item.id)}
                    className={`w-full rounded-xl border p-3 text-left transition ${
                      isSel
                        ? 'border-cyan-500/60 bg-slate-800/80 shadow-md'
                        : 'border-slate-800 bg-slate-950/60 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-bold ${gradeBadgeClass(item.grade)}`}
                        >
                          {item.grade} · {item.score}/5
                        </span>
                        <span className="font-mono text-xs font-bold text-slate-100">
                          {item.symbol}
                        </span>
                      </div>
                      <span className="font-mono text-[10px] text-slate-400">
                        Tier {item.factors.tier}
                      </span>
                    </div>

                    <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 text-[10px]">
                      <span className={`rounded border px-1.5 py-0.5 font-mono font-semibold ${st.cls}`}>
                        {item.status === 'ACTIVE'
                          ? `AKTIV · ${formatRemaining(item.expiryTsMs, nowMs)}`
                          : item.status === 'CLOSED_SHADOW' && item.shadowNetR !== null
                            ? `${item.shadowNetR >= 0 ? '+' : ''}${item.shadowNetR.toFixed(2)}R`
                            : st.label}
                      </span>
                      <span className={`rounded border px-1.5 py-0.5 font-mono ${dec.cls}`}>
                        {dec.text}
                      </span>
                    </div>

                    <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-slate-500">
                      <span>{formatTimeShort(item.signalTsMs)}</span>
                      <span>
                        SL {item.slDistPct.toFixed(1)}% · Pol {item.factors.poleAtr}ATR
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </aside>

          {/* Right 60-Second Decision Cockpit */}
          {selected && (
            <div className="space-y-4">
              {/* Header + Live Invalidation Watchbar */}
              <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded-lg border px-2 py-1 font-mono text-xs font-bold ${gradeBadgeClass(selected.grade)}`}
                    >
                      GRADE {selected.grade} ({selected.score}/5)
                    </span>
                    <h3 className="font-mono text-base font-bold text-slate-100">
                      {selected.symbol} · 4h BEAR PENNANT SHORT
                    </h3>
                    <span className="rounded border border-slate-700 bg-slate-950 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                      Tier {selected.factors.tier}
                    </span>
                    {selected.factors.apexOverlap && (
                      <span className="inline-flex items-center gap-1 rounded border border-rose-500/50 bg-rose-500/15 px-2 py-0.5 font-mono text-[10px] font-bold text-rose-300">
                        <ShieldAlert className="h-3 w-3" /> APEX v7 OVERLAP!
                      </span>
                    )}
                    {selected.factors.crowdedFundingWarn && (
                      <span className="inline-flex items-center gap-1 rounded border border-amber-500/50 bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] font-bold text-amber-300">
                        <AlertTriangle className="h-3 w-3" /> CROWDED FUNDING ({selected.factors.fundingBp}bp)
                      </span>
                    )}
                  </div>
                  <TradingViewLinkControls symbol={selected.symbol} timeframe="4h" labelOverride="TradingView 4h" />
                </div>

                {/* Live Pre-Entry Kill-Switch Bar */}
                <div className="mt-3 grid gap-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs sm:grid-cols-3">
                  <div className="flex items-center gap-2">
                    <Clock className="h-4 w-4 shrink-0 text-cyan-400" />
                    <div>
                      <div className="text-[10px] uppercase tracking-wider text-slate-400">
                        1. Zeit-Limit (24h TTL)
                      </div>
                      <div className="font-mono font-semibold text-slate-100">
                        {selected.status === 'ACTIVE'
                          ? formatRemaining(selected.expiryTsMs, nowMs)
                          : statusBadgeInfo(selected.status).label}
                      </div>
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] uppercase tracking-wider text-slate-400">
                      2. Runaway-Cancel (≥ 2.0R)
                    </div>
                    <div className="font-mono font-semibold text-amber-300">
                      Cancel wenn &lt; {formatDynamicPrice(selected.runawayPrice)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] uppercase tracking-wider text-slate-400">
                      3. Fakeout-Cancel (Upper)
                    </div>
                    <div className="font-mono font-semibold text-rose-300">
                      Cancel wenn 30m Close &gt; {formatDynamicPrice(selected.upperInvalidatePrice)}
                    </div>
                  </div>
                </div>
                {selected.statusReason && (
                  <p className="mt-2 font-mono text-[11px] text-slate-300">
                    Lifecycle-Status: {selected.statusReason}
                    {selected.shadowNetR !== null && (
                      <span
                        className={`ml-2 font-bold ${selected.shadowNetR >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}
                      >
                        ({selected.shadowNetR >= 0 ? '+' : ''}
                        {selected.shadowNetR.toFixed(2)}R Net Shadow)
                      </span>
                    )}
                  </p>
                )}

                {/* Interactive Live Chart (Default) / Frozen Signal Snapshot Toggle */}
                <div className="mt-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="inline-flex rounded-lg border border-slate-700 bg-slate-950 p-0.5 text-xs">
                      <button
                        type="button"
                        onClick={() => setChartView('live')}
                        className={`cursor-pointer rounded-md px-2.5 py-1 font-medium transition-colors ${
                          chartView === 'live'
                            ? 'bg-cyan-500/20 text-cyan-200'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        Live-Chart (Outcome)
                      </button>
                      <button
                        type="button"
                        onClick={() => setChartView('snapshot')}
                        className={`cursor-pointer rounded-md px-2.5 py-1 font-medium transition-colors ${
                          chartView === 'snapshot'
                            ? 'bg-cyan-500/20 text-cyan-200'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        Signal-Snapshot (Gemini-Sicht)
                      </button>
                    </div>
                    <span className="font-mono text-[10px] text-slate-500">
                      {chartView === 'live'
                        ? 'Interaktiv · inkl. Retest, Fill & echtem Ausgang (auf 30m ~20 Tage Historie)'
                        : 'Eingefrorener 4h-Snapshot bis Breakdown (identisch zur KI-Prüfung)'}
                    </span>
                  </div>

                  {chartView === 'live' ? (
                    <PennantLiveChart
                      setup={selected}
                      showBtcShadow={showBtcShadow}
                      onToggleBtc={() => setShowBtcShadow((v) => !v)}
                    />
                  ) : (
                    <PennantSvgChart
                      setup={snapshotSetup ?? selected}
                      loadingSnapshot={snapshotLoadingId === selected.id}
                    />
                  )}
                </div>
              </section>

              {/* 5-Faktoren-Ampel + KI Devil's Advocate */}
              <div className="grid gap-4 xl:grid-cols-2">
                {/* 5-Faktoren-Ampel */}
                <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                      5-Faktoren-Qualitäts-Ampel ({selected.score}/5)
                    </h4>
                    <InfoTip text="Bewertet ohne Overfitting-Filter: Nur Faktoren, die sowohl in Train als auch Blind-OOS konsistent waren. Grade A (4-5/5) = 1.0x Größe; Grade B/C = halbe Größe oder extra genau prüfen." />
                  </div>

                  <ul className="mt-3 space-y-2 text-xs">
                    {[
                      {
                        ok: selected.factors.btcBear,
                        label: 'BTC-Makro Rückenwind (< Daily EMA50)',
                        val: selected.factors.btcBear ? 'BEAR ✓' : 'BULL ⚠️',
                      },
                      {
                        ok: selected.factors.coinBelowDailySma20,
                        label: 'Coin im Abwärtstrend (< Daily SMA20)',
                        val: selected.factors.coinBelowDailySma20 ? 'TREND ✓' : 'COUNTER ⚠️',
                      },
                      {
                        ok: selected.factors.tier12,
                        label: 'Liquiditäts-Klasse (Tier 1 Major / Tier 2 Alt)',
                        val: `Tier ${selected.factors.tier}`,
                      },
                      {
                        ok: selected.factors.strongPole,
                        label: 'Starker Abwärts-Impuls (Pol ≥ 4.5 ATR50)',
                        val: `${selected.factors.poleAtr.toFixed(2)} ATR`,
                      },
                      {
                        ok: selected.factors.tightSl,
                        label: 'Kompakter Struktur-SL (≤ 6.0%)',
                        val: `${selected.slDistPct.toFixed(2)}%`,
                      },
                    ].map((row) => (
                      <li
                        key={row.label}
                        className="flex items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-slate-950/60 px-2.5 py-1.5"
                      >
                        <span className="flex items-center gap-2 text-slate-300">
                          {row.ok ? (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                          ) : (
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                          )}
                          {row.label}
                        </span>
                        <span
                          className={`font-mono text-[11px] font-semibold ${row.ok ? 'text-emerald-300' : 'text-amber-300'}`}
                        >
                          {row.val}
                        </span>
                      </li>
                    ))}
                  </ul>

                  <div className="mt-3 grid grid-cols-3 gap-2 font-mono text-[10px] text-slate-400">
                    <div className="rounded bg-slate-950/70 px-2 py-1">
                      Konv: {(selected.factors.convergeRatio * 100).toFixed(0)}%
                    </div>
                    <div className="rounded bg-slate-950/70 px-2 py-1">
                      RVOL: {selected.factors.rvol.toFixed(2)}x
                    </div>
                    <div className="rounded bg-slate-950/70 px-2 py-1">
                      Vol-Dry: {selected.factors.volDry.toFixed(2)}x
                    </div>
                  </div>
                </section>

                {/* Layer 2: Gemini Vision Devil's Advocate */}
                <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <Bot className="h-4 w-4 text-purple-400" />
                      <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                        KI „Devil’s Advocate“ (Gemini Vision)
                      </h4>
                    </div>
                    <button
                      type="button"
                      onClick={() => void triggerAiReview()}
                      disabled={busy !== null || !radar?.geminiConfigured}
                      className="inline-flex items-center gap-1 rounded-lg border border-purple-500/40 bg-purple-500/15 px-2.5 py-1 text-[11px] font-semibold text-purple-200 hover:bg-purple-500/25 disabled:opacity-40"
                    >
                      <Sparkles className={`h-3 w-3 ${busy === 'ai' ? 'animate-spin' : ''}`} />
                      <span>
                        {busy === 'ai'
                          ? 'Prüfe Chart...'
                          : selected.aiReview
                            ? 'Neu prüfen'
                            : 'KI-Prüfung starten'}
                      </span>
                    </button>
                  </div>

                  {!radar?.geminiConfigured && !selected.aiReview ? (
                    <div className="mt-3 rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs text-slate-400">
                      <p className="font-semibold text-slate-300">
                        Ebene 2 ist optional (100% Betrieb auch ohne KI)
                      </p>
                      <p className="mt-1 leading-relaxed">
                        Trage <code className="font-mono text-slate-200">GEMINI_API_KEY</code> in
                        deine <code className="font-mono text-slate-200">.env</code> ein, um das
                        gerenderte 4h-Chart + 1D-Supports per Gemini Vision auf visuelle Sauberkeit,
                        nahe Böden und die 3 schärfsten Gegenargumente prüfen zu lassen.
                      </p>
                    </div>
                  ) : selected.aiReview ? (
                    <div className="mt-3 space-y-2.5 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded border px-2 py-0.5 font-mono text-[10px] font-bold ${
                            selected.aiReview.visualCleanliness === 'CLEAN'
                              ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                              : selected.aiReview.visualCleanliness === 'MESSY'
                                ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                                : 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                          }`}
                        >
                          CHART: {selected.aiReview.visualCleanliness}
                        </span>
                        <span
                          className={`rounded border px-2 py-0.5 font-mono text-[10px] font-bold ${
                            selected.aiReview.nearbySupportHazard
                              ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                              : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                          }`}
                        >
                          {selected.aiReview.nearbySupportHazard
                            ? '⚠️ 1D-SUPPORT NAH'
                            : '1D-SUPPORT FREI ✓'}
                        </span>
                      </div>

                      <p className="text-slate-200">{selected.aiReview.visualSummary}</p>
                      <p className="text-[11px] text-slate-400">
                        <strong className="text-slate-300">Support-Check:</strong>{' '}
                        {selected.aiReview.supportDetail}
                      </p>

                      <div className="rounded-lg border border-rose-500/20 bg-rose-950/20 p-2.5">
                        <div className="text-[10px] font-bold uppercase tracking-wider text-rose-300">
                          Top-3 Gegenargumente (Warum dieser Short scheitern könnte)
                        </div>
                        <ol className="mt-1.5 list-decimal space-y-1 pl-4 text-[11px] text-slate-300">
                          {selected.aiReview.top3Risks.map((risk, i) => (
                            <li key={i}>{risk}</li>
                          ))}
                        </ol>
                      </div>

                      <p className="font-mono text-[11px] text-purple-200">
                        Fazit: {selected.aiReview.devilVerdict}
                      </p>
                    </div>
                  ) : (
                    <div className="mt-3 rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-xs text-slate-400">
                      Klicke auf <strong className="text-purple-200">„KI-Prüfung starten“</strong>,
                      um das Chart-Bild inkl. 1D-Supports von Gemini Vision gegenprüfen zu lassen.
                    </div>
                  )}
                </section>
              </div>

              {/* Bybit Order Cheat-Sheet (50% TP @ 2.0R -> BE + 50% Runner) */}
              {orderCalc && (
                <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <h4 className="text-xs font-bold uppercase tracking-wider text-slate-200">
                        Bybit Order-Spickzettel (Manuell · Isolated One-Way)
                      </h4>
                      <InfoTip text="Exit-Standard: 50% Reduce-Only Limit TP bei 2.0R -> danach SL manuell auf Einstieg (Breakeven) ziehen + 50% Runner mit 1.5R trailen (oder alternativ 100% Fixed TP @ 3.0R)." />
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <label className="flex items-center gap-1.5 font-mono text-[11px] text-slate-300">
                        Risiko ($):
                        <input
                          type="number"
                          min="0.5"
                          step="0.5"
                          value={riskUsdInput}
                          onChange={(e) => {
                            userEditedRiskRef.current = true;
                            setRiskUsdInput(e.target.value);
                          }}
                          className="w-20 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-right font-mono text-xs text-slate-100 focus:border-cyan-500 focus:outline-none"
                        />
                      </label>
                      <button
                        type="button"
                        onClick={() => {
                          userEditedRiskRef.current = true;
                          setRiskUsdInput(
                            String(computePresetRiskUsd(referenceEquityUsd || 1000, 0.005))
                          );
                        }}
                        className="rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[10px] text-slate-300 hover:bg-slate-800"
                      >
                        0.5% (1.0x)
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          userEditedRiskRef.current = true;
                          setRiskUsdInput(
                            String(computePresetRiskUsd(referenceEquityUsd || 1000, 0.0025))
                          );
                        }}
                        className="rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[10px] text-slate-300 hover:bg-slate-800"
                      >
                        0.25% (0.5x)
                      </button>
                      <div className="inline-flex rounded-lg border border-slate-700 bg-slate-950 p-0.5 font-mono text-[10px]">
                        <button
                          type="button"
                          onClick={() => setEntryMode('EXACT')}
                          className={`rounded px-2 py-0.5 ${entryMode === 'EXACT' ? 'bg-cyan-500/20 text-cyan-200' : 'text-slate-400'}`}
                        >
                          Exakt (0 ATR)
                        </button>
                        <button
                          type="button"
                          onClick={() => setEntryMode('FRONTRUN')}
                          className={`rounded px-2 py-0.5 ${entryMode === 'FRONTRUN' ? 'bg-cyan-500/20 text-cyan-200' : 'text-slate-400'}`}
                        >
                          Front-Run (-0.15)
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
                    {[
                      {
                        key: 'entry',
                        label: 'Sell Limit (PostOnly)',
                        val: formatDynamicPrice(orderCalc.entry),
                        sub: `Gültig bis ${formatTimeShort(selected.expiryTsMs)}`,
                        cls: 'text-cyan-300',
                      },
                      {
                        key: 'sl',
                        label: 'Hard Stop-Loss',
                        val: formatDynamicPrice(orderCalc.sl),
                        sub: `+${orderCalc.slPct.toFixed(2)}% Abstand`,
                        cls: 'text-rose-300',
                      },
                      {
                        key: 'tp1',
                        label: 'TP1 (50% → SL auf BE)',
                        val: formatDynamicPrice(orderCalc.tp1),
                        sub: `2.0R · Qty: ${orderCalc.halfQty}`,
                        cls: 'text-emerald-300',
                      },
                      {
                        key: 'tp2',
                        label: 'TP2 Ref (Set & Forget)',
                        val: formatDynamicPrice(orderCalc.tp2),
                        sub: '3.0R (Alternative)',
                        cls: 'text-teal-300',
                      },
                      {
                        key: 'qty',
                        label: 'Gesamt-Menge (Qty)',
                        val: String(orderCalc.qty),
                        sub: `$${orderCalc.notionalUsd.toFixed(0)} · ≤${orderCalc.safeMaxLev}x Lev`,
                        cls: 'text-slate-100',
                      },
                    ].map((box) => (
                      <div
                        key={box.key}
                        className="flex flex-col justify-between rounded-xl border border-slate-800 bg-slate-950/75 p-2.5"
                      >
                        <div className="flex items-center justify-between gap-1 text-[10px] text-slate-400">
                          <span>{box.label}</span>
                          <button
                            type="button"
                            onClick={() => copyValue(box.key, box.val)}
                            className="text-slate-500 hover:text-slate-200"
                            title="Wert kopieren"
                          >
                            {copiedKey === box.key ? (
                              <Check className="h-3 w-3 text-emerald-400" />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                          </button>
                        </div>
                        <div className={`mt-1 font-mono text-sm font-bold ${box.cls}`}>
                          {box.val}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-slate-500">{box.sub}</div>
                      </div>
                    ))}
                  </div>

                  {orderCalc.invalidRiskInput && (
                    <p className="mt-2 text-[11px] text-rose-300">
                      Hinweis: Bitte gültiges Risiko &gt; $0 eingeben (kein automatischer Fallback).
                    </p>
                  )}
                  {orderCalc.belowMinQty && (
                    <p className="mt-2 text-[11px] text-amber-300">
                      Hinweis: Berechnete Menge (Qty = {orderCalc.qty}) liegt unter Bybits
                      Mindest-Menge ({orderCalc.minQty}) — Risiko ($) leicht anheben oder Setup
                      überspringen.
                    </p>
                  )}
                  {orderCalc.belowMinNotional && (
                    <p className="mt-2 text-[11px] text-amber-300">
                      Hinweis: Berechnetes Notional liegt unter Bybits Minimum ($
                      {orderCalc.minNotionalUsd.toFixed(2)}) — Risiko ($) leicht anheben oder
                      Setup überspringen.
                    </p>
                  )}
                  {orderCalc.halfQtyTooSmall && (
                    <p className="mt-2 text-[11px] text-amber-300">
                      Hinweis TP1 (50%): Halbe Menge (Qty = {orderCalc.halfQty}) liegt unter Bybits
                      Mindest-Menge ({orderCalc.minQty}) — bei kleiner Kontogröße ggf. 100%-Exit
                      (TP2) statt 50/50 Split planen.
                    </p>
                  )}
                </section>
              )}

              {/* Decision Journal Bar */}
              <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                    Deine Entscheidung & Journal-Log
                  </h4>
                  {!authenticated && (
                    <button
                      type="button"
                      onClick={onOpenPinModal}
                      className="inline-flex items-center gap-1 text-[11px] text-amber-300 hover:underline"
                    >
                      <Lock className="h-3 w-3" /> PIN entsperren zum Speichern
                    </button>
                  )}
                </div>

                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {QUICK_NOTES.map((chip) => (
                    <button
                      key={chip}
                      type="button"
                      onClick={() => setNoteDraft(chip)}
                      className="rounded-full border border-slate-700 bg-slate-950 px-2.5 py-0.5 text-[10px] text-slate-300 hover:border-slate-500"
                    >
                      {chip}
                    </button>
                  ))}
                </div>

                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={noteDraft}
                    onChange={(e) => setNoteDraft(e.target.value)}
                    placeholder="Kurze Begründung (z. B. Support nah, sauberer Retest...)"
                    className="min-w-[220px] flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void saveDecision('TAKE_FULL')}
                    className={`inline-flex items-center gap-1 rounded-lg border px-3 py-1.5 text-xs font-semibold ${
                      selected.userDecision === 'TAKE_FULL'
                        ? 'border-emerald-400 bg-emerald-700 text-white hover:bg-emerald-800'
                        : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                    }`}
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" /> TAKE 1.0x
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void saveDecision('TAKE_HALF')}
                    className={`inline-flex items-center gap-1 rounded-lg border px-3 py-1.5 text-xs font-semibold ${
                      selected.userDecision === 'TAKE_HALF'
                        ? 'border-sky-400 bg-sky-700 text-white hover:bg-sky-800'
                        : 'border-sky-500/40 bg-sky-500/15 text-sky-300 hover:bg-sky-500/25'
                    }`}
                  >
                    TAKE 0.5x
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void saveDecision('SKIP')}
                    className={`inline-flex items-center gap-1 rounded-lg border px-3 py-1.5 text-xs font-semibold ${
                      selected.userDecision === 'SKIP'
                        ? 'border-slate-500 bg-slate-200 text-slate-950'
                        : 'border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    <XCircle className="h-3.5 w-3.5" /> SKIP
                  </button>
                </div>
              </section>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
