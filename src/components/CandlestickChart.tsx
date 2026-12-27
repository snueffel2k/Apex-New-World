import React, { useEffect, useRef, useState } from 'react';
import {
  createChart,
  CandlestickSeries,
  LineSeries,
  LineStyle,
  ColorType,
  CrosshairMode,
  createSeriesMarkers,
  type IChartApi,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type IPriceLine,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { AlertTriangle, RefreshCw, RotateCcw, Target } from 'lucide-react';
import { getChartOverlayPalette } from '../utils/chartThemePalette.ts';
import { getDynamicPriceDecimals } from '../shared/pricePrecision.ts';
import { TradingViewLinkControls, toTvIntervalCode } from '../utils/tradingviewLinks.tsx';

export interface CandleBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export interface ChartPriceLineSpec {
  price: number;
  color: string;
  lineWidth?: 1 | 2 | 3 | 4;
  lineStyle?: 'solid' | 'dashed' | 'dotted' | 'largeDashed';
  title: string;
  axisLabelVisible?: boolean;
}

export interface ChartMarkerSpec {
  timestamp: number;
  position: 'belowBar' | 'aboveBar';
  color: string;
  shape: 'arrowUp' | 'arrowDown';
  text: string;
}

export interface ChartTrendLinePoint {
  timestamp: number;
  price: number;
}

export interface ChartTrendLineSpec {
  points: ChartTrendLinePoint[];
  color: string;
  lineWidth?: 1 | 2 | 3 | 4;
  lineStyle?: 'solid' | 'dashed' | 'dotted' | 'largeDashed';
  title?: string;
}

export interface ChartFocusWindow {
  fromTimestamp: number;
  toTimestamp?: number;
}

export interface CandlestickChartProps {
  symbol: string;
  initialTimeframe?: string;
  syncKey?: string | number;
  timeframeOptions?: Array<{ value: string; label: string }>;
  referencePrice?: number;
  priceLines: ChartPriceLineSpec[];
  trendLines?: ChartTrendLineSpec[];
  marker?: ChartMarkerSpec | null;
  markers?: ChartMarkerSpec[];
  focusWindow?: ChartFocusWindow | null;
  candleLimit?: number;
  defaultVisibleBars?: number;
  outerClassName?: string;
  canvasContainerClassName?: string;
  loadingText?: string;
  showAutofit?: boolean;
  showTradingViewLink?: boolean;
  focusLabel?: string;
  badgeContent?: React.ReactNode;
  hudLeftExtra?: React.ReactNode;
  hudRightExtra?: React.ReactNode;
  bottomLegend?: React.ReactNode;
  enableBtcShadow?: boolean;
  enableLivePolling?: boolean;
}

const DEFAULT_TIMEFRAME_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '5m', label: '5m' },
  { value: '15m', label: '15m' },
  { value: '30m', label: '30m' },
  { value: '1h', label: '1h' },
  { value: '4h', label: '4h' },
  { value: '12h', label: '12h' },
  { value: '1d', label: 'Daily (1D)' },
];

function resolveLineStyle(style?: ChartPriceLineSpec['lineStyle']): LineStyle {
  if (style === 'solid') return LineStyle.Solid;
  if (style === 'dotted') return LineStyle.Dotted;
  if (style === 'largeDashed') return LineStyle.LargeDashed;
  return LineStyle.Dashed;
}

function findNearestCandleIdx(candles: readonly CandleBar[], targetTsSec: number): number {
  let best = 0;
  let minDiff = Infinity;
  for (let i = 0; i < candles.length; i++) {
    const diff = Math.abs(candles[i].time - targetTsSec);
    if (diff < minDiff) {
      minDiff = diff;
      best = i;
    }
  }
  return best;
}

function applyFocusRange(
  chart: IChartApi,
  candles: readonly CandleBar[],
  defaultVisibleBars: number,
  focusWindow?: ChartFocusWindow | null
): void {
  const totalBars = candles.length;
  if (totalBars === 0) return;

  if (focusWindow && Number.isFinite(focusWindow.fromTimestamp)) {
    const barStep =
      totalBars >= 2 ? Math.max(60, candles[totalBars - 1].time - candles[totalBars - 2].time) : 3600;
    if (focusWindow.fromTimestamp >= candles[0].time - barStep * 2) {
      const fromIdx = findNearestCandleIdx(candles, focusWindow.fromTimestamp);
      const from = Math.max(0, fromIdx - 6);
      let to: number;
      if (focusWindow.toTimestamp && Number.isFinite(focusWindow.toTimestamp)) {
        const toIdx = findNearestCandleIdx(candles, focusWindow.toTimestamp);
        to = Math.min(totalBars + 12, Math.max(from + 36, toIdx + 18));
      } else {
        to = Math.min(totalBars + 12, Math.max(from + 40, from + defaultVisibleBars));
      }
      chart.timeScale().setVisibleLogicalRange({ from, to });
      return;
    }
  }

  chart.timeScale().setVisibleLogicalRange({
    from: Math.max(0, totalBars - defaultVisibleBars),
    to: totalBars + 14,
  });
}

export const CandlestickChart: React.FC<CandlestickChartProps> = ({
  symbol,
  initialTimeframe = '1h',
  syncKey,
  timeframeOptions = DEFAULT_TIMEFRAME_OPTIONS,
  referencePrice,
  priceLines,
  trendLines,
  marker,
  markers,
  focusWindow,
  candleLimit = 220,
  defaultVisibleBars = 75,
  outerClassName,
  canvasContainerClassName,
  loadingText = 'Lade Bybit V5 Live-Kerzen...',
  showAutofit = true,
  showTradingViewLink = true,
  focusLabel = 'Fokus',
  badgeContent,
  hudLeftExtra,
  hudRightExtra,
  bottomLegend,
  enableBtcShadow = false,
  enableLivePolling = true,
}) => {
  const chartContainerRef = useRef<HTMLDivElement | null>(null);
  const chartInstanceRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const btcShadowSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const trendLineSeriesRef = useRef<Array<ISeriesApi<'Line'>>>([]);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const markersPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const isDisposedRef = useRef<boolean>(false);
  const referencePriceRef = useRef<number | undefined>(referencePrice);
  referencePriceRef.current = referencePrice;

  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [prevSyncKey, setPrevSyncKey] = useState<string | number | undefined>(syncKey);
  const [activeTf, setActiveTf] = useState<string>(initialTimeframe || '1h');
  const [retryCount, setRetryCount] = useState<number>(0);

  if (syncKey !== undefined && syncKey !== prevSyncKey) {
    setPrevSyncKey(syncKey);
    if (initialTimeframe && initialTimeframe !== activeTf) {
      setActiveTf(initialTimeframe);
    }
  }

  const cleanSymbol = symbol.toUpperCase().trim();
  const [activeTheme, setActiveTheme] = useState<string>(
    () => (typeof document !== 'undefined' && document.documentElement.dataset.theme) || 'quant'
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const sync = () => setActiveTheme(document.documentElement.dataset.theme || 'quant');
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => obs.disconnect();
  }, []);

  const getChartPalette = (themeId: string) => {
    const overlay = getChartOverlayPalette(themeId);
    if (themeId === 'paper') {
      return {
        bg: '#FFFFFF',
        text: '#334155',
        grid: 'rgba(203, 213, 225, 0.7)',
        border: '#CBD5E1',
        crosshairBg: '#E2E8F0',
        up: '#047857',
        down: '#BE123C',
        btcShadow: overlay.btcShadow,
      };
    }
    if (themeId === 'terminal') {
      return {
        bg: '#050506',
        text: '#A1A9B8',
        grid: 'rgba(35, 38, 45, 0.6)',
        border: '#23262D',
        crosshairBg: '#16181D',
        up: '#00E676',
        down: '#FF5252',
        btcShadow: overlay.btcShadow,
      };
    }
    if (themeId === 'nordic') {
      return {
        bg: '#09111E',
        text: '#96ADC8',
        grid: 'rgba(34, 53, 82, 0.5)',
        border: '#223552',
        crosshairBg: '#101D32',
        up: '#5EEAD4',
        down: '#FB7185',
        btcShadow: overlay.btcShadow,
      };
    }
    if (themeId === 'monolith') {
      return {
        bg: '#111113',
        text: '#A8A8B3',
        grid: 'rgba(46, 46, 52, 0.55)',
        border: '#2E2E34',
        crosshairBg: '#1A1A1E',
        up: '#34D399',
        down: '#F87171',
        btcShadow: overlay.btcShadow,
      };
    }
    return {
      bg: '#090D16',
      text: '#94A3B8',
      grid: 'rgba(30, 41, 59, 0.45)',
      border: '#1E293B',
      crosshairBg: '#1E293B',
      up: '#10B981',
      down: '#F43F5E',
      btcShadow: overlay.btcShadow,
    };
  };

  // 1. Chart & Series einmalig auf Mount erstellen
  useEffect(() => {
    const container = chartContainerRef.current;
    if (!container) return;
    isDisposedRef.current = false;

    const pal = getChartPalette(
      (typeof document !== 'undefined' && document.documentElement.dataset.theme) || 'quant'
    );
    const chart = createChart(container, {
      width: Math.max(container.clientWidth, 200),
      height: container.clientHeight > 0 ? container.clientHeight : 420,
      layout: {
        background: {
          type: ColorType.Solid,
          color: pal.bg,
        },
        textColor: pal.text,
        fontFamily: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
        fontSize: 11,
      },
      grid: {
        vertLines: {
          color: pal.grid,
        },
        horzLines: {
          color: pal.grid,
        },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: '#64748B',
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: pal.crosshairBg,
        },
        horzLine: {
          color: '#64748B',
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: pal.crosshairBg,
        },
      },
      rightPriceScale: {
        borderColor: pal.border,
        scaleMargins: {
          top: 0.14,
          bottom: 0.14,
        },
      },
      timeScale: {
        borderColor: pal.border,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 15,
        barSpacing: 9,
        minBarSpacing: 2,
        shiftVisibleRangeOnNewBar: true,
      },
    });

    const series = chart.addSeries(CandlestickSeries, {
      upColor: pal.up,
      downColor: pal.down,
      borderVisible: false,
      wickUpColor: pal.up,
      wickDownColor: pal.down,
    });

    chartInstanceRef.current = chart;
    seriesRef.current = series;
    markersPluginRef.current = createSeriesMarkers(series, []);

    const observer = new ResizeObserver((entries) => {
      if (isDisposedRef.current || !chartInstanceRef.current) return;
      const entry = entries[0];
      if (entry && entry.contentRect.width > 0) {
        try {
          chartInstanceRef.current.applyOptions({
            width: entry.contentRect.width,
            height: entry.contentRect.height > 0 ? entry.contentRect.height : 420,
          });
        } catch {
          // ignore disposal race
        }
      }
    });
    observer.observe(container);

    return () => {
      isDisposedRef.current = true;
      observer.disconnect();
      priceLinesRef.current = [];
      markersPluginRef.current = null;
      trendLineSeriesRef.current = [];
      btcShadowSeriesRef.current = null;
      seriesRef.current = null;
      const chartToDispose = chartInstanceRef.current;
      chartInstanceRef.current = null;
      if (chartToDispose) {
        try {
          chartToDispose.remove();
        } catch {
          // ignore disposal race
        }
      }
    };
  }, []);

  useEffect(() => {
    if (isDisposedRef.current || !chartInstanceRef.current || !seriesRef.current) return;
    const pal = getChartPalette(activeTheme);
    try {
      chartInstanceRef.current.applyOptions({
        layout: {
          background: { type: ColorType.Solid, color: pal.bg },
          textColor: pal.text,
        },
        grid: {
          vertLines: { color: pal.grid },
          horzLines: { color: pal.grid },
        },
        crosshair: {
          vertLine: { labelBackgroundColor: pal.crosshairBg },
          horzLine: { labelBackgroundColor: pal.crosshairBg },
        },
        rightPriceScale: { borderColor: pal.border },
        timeScale: { borderColor: pal.border },
      });
      seriesRef.current.applyOptions({
        upColor: pal.up,
        downColor: pal.down,
        wickUpColor: pal.up,
        wickDownColor: pal.down,
      });
      if (btcShadowSeriesRef.current) {
        btcShadowSeriesRef.current.applyOptions({
          color: pal.btcShadow,
        });
      }
    } catch {
      // ignore
    }
  }, [activeTheme]);

  // 2. Kerzendaten nur bei Symbol-/Timeframe-/Limit-/Retry-Wechsel laden
  const candlesDataRef = useRef<CandleBar[]>([]);
  const btcCacheRef = useRef<{ key: string; candles: CandleBar[] } | null>(null);
  const [candlesVersion, setCandlesVersion] = useState<number>(0);

  useEffect(() => {
    if (isDisposedRef.current || !chartInstanceRef.current || !seriesRef.current) return;
    let isCancelled = false;
    const abortController = new AbortController();

    const chartOnStart = chartInstanceRef.current;
    const seriesOnStart = seriesRef.current;
    candlesDataRef.current = [];
    try {
      seriesOnStart.setData([]);
      for (const oldLine of priceLinesRef.current) {
        try {
          seriesOnStart.removePriceLine(oldLine);
        } catch {
          // ignore
        }
      }
      priceLinesRef.current = [];
      for (const oldTrend of trendLineSeriesRef.current) {
        try {
          chartOnStart.removeSeries(oldTrend);
        } catch {
          // ignore
        }
      }
      trendLineSeriesRef.current = [];
      if (btcShadowSeriesRef.current) {
        try {
          chartOnStart.removeSeries(btcShadowSeriesRef.current);
        } catch {
          // ignore
        }
        btcShadowSeriesRef.current = null;
      }
      markersPluginRef.current?.setMarkers([]);
      chartOnStart.priceScale('right').applyOptions({ autoScale: true });
    } catch {
      // ignore disposal race
    }

    setLoading(true);
    setError(null);

    const sleepAbortable = (ms: number) =>
      new Promise<void>((resolve) => {
        if (abortController.signal.aborted) {
          resolve();
          return;
        }
        const onAbort = () => {
          window.clearTimeout(t);
          resolve();
        };
        const t = window.setTimeout(() => {
          abortController.signal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        abortController.signal.addEventListener('abort', onAbort, { once: true });
      });

    const loadCandles = async () => {
      try {
        const tfInterval = toTvIntervalCode(activeTf);
        let data: { candles?: CandleBar[] } | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (isCancelled || abortController.signal.aborted || isDisposedRef.current) return;
          try {
            const res = await fetch(
              `/api/market/klines/${encodeURIComponent(cleanSymbol)}?interval=${encodeURIComponent(tfInterval)}&limit=${candleLimit}`,
              { headers: { Accept: 'application/json' }, signal: abortController.signal }
            );
            const contentType = res.headers.get('content-type') || '';
            if (res.ok && contentType.includes('application/json')) {
              data = (await res.json()) as { candles?: CandleBar[] };
              break;
            }
          } catch {
            if (abortController.signal.aborted) return;
            // transient network error
          }
          if (attempt < 2) {
            await sleepAbortable(700 * (attempt + 1));
          }
        }
        if (isCancelled || abortController.signal.aborted || isDisposedRef.current) return;
        if (!data) {
          throw new Error('Kerzendaten aktuell nicht erreichbar');
        }
        const candles = data.candles || [];
        if (
          isCancelled ||
          abortController.signal.aborted ||
          isDisposedRef.current ||
          !seriesRef.current ||
          !chartInstanceRef.current
        ) {
          return;
        }
        if (candles.length === 0) {
          throw new Error(`Keine Kerzen für ${cleanSymbol} verfügbar`);
        }

        const series = seriesRef.current;
        const chart = chartInstanceRef.current;

        const priceSample = referencePriceRef.current || candles[candles.length - 1]?.close || 1;
        const chartDecimals = getDynamicPriceDecimals(priceSample);
        const minMove = Number((1 / Math.pow(10, chartDecimals)).toFixed(chartDecimals));

        series.applyOptions({
          priceFormat: {
            type: 'price',
            precision: chartDecimals,
            minMove,
          },
        });

        candlesDataRef.current = candles;
        const formattedCandles = candles.map((c) => ({
          time: c.time as UTCTimestamp,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
        }));
        series.setData(formattedCandles);
        chart.priceScale('right').applyOptions({ autoScale: true });

        applyFocusRange(chart, candles, defaultVisibleBars, focusWindowRef.current);

        setCandlesVersion((v) => v + 1);
        setLoading(false);
      } catch (err: unknown) {
        if (!isCancelled && !abortController.signal.aborted && !isDisposedRef.current) {
          setError(err instanceof Error ? err.message : 'Fehler beim Laden des Charts');
          setLoading(false);
        }
      }
    };

    void loadCandles();

    return () => {
      isCancelled = true;
      abortController.abort();
    };
  }, [cleanSymbol, activeTf, candleLimit, defaultVisibleBars, retryCount]);

  const serializedFocusWindow = JSON.stringify(focusWindow ?? null);
  const focusWindowRef = useRef<ChartFocusWindow | null | undefined>(focusWindow);
  focusWindowRef.current = focusWindow;

  useEffect(() => {
    const candles = candlesDataRef.current;
    if (
      candlesVersion === 0 ||
      candles.length === 0 ||
      isDisposedRef.current ||
      !chartInstanceRef.current
    ) {
      return;
    }
    const parsedFocus = JSON.parse(serializedFocusWindow) as ChartFocusWindow | null;
    chartInstanceRef.current.priceScale('right').applyOptions({ autoScale: true });
    applyFocusRange(chartInstanceRef.current, candles, defaultVisibleBars, parsedFocus);
  }, [candlesVersion, serializedFocusWindow, defaultVisibleBars, syncKey]);

  // 3. Price-Lines, Trendlinien, Marker & optional BTC-Shadow flackerfrei in-place aktualisieren
  const serializedPriceLines = JSON.stringify(priceLines);
  const serializedTrendLines = JSON.stringify(trendLines ?? []);
  const serializedMarkers = JSON.stringify(
    markers && markers.length > 0 ? markers : marker ? [marker] : []
  );

  useEffect(() => {
    const candles = candlesDataRef.current;
    if (
      candlesVersion === 0 ||
      candles.length === 0 ||
      isDisposedRef.current ||
      !chartInstanceRef.current ||
      !seriesRef.current
    ) {
      return;
    }

    let isCancelled = false;
    const abortController = new AbortController();
    const series = seriesRef.current;
    const chart = chartInstanceRef.current;

    const priceSample = referencePrice || candles[candles.length - 1]?.close || 1;
    const chartDecimals = getDynamicPriceDecimals(priceSample);
    const minMove = Number((1 / Math.pow(10, chartDecimals)).toFixed(chartDecimals));

    series.applyOptions({
      priceFormat: {
        type: 'price',
        precision: chartDecimals,
        minMove,
      },
    });

    for (const oldLine of priceLinesRef.current) {
      try {
        series.removePriceLine(oldLine);
      } catch {
        // ignore
      }
    }
    priceLinesRef.current = [];

    const parsedLines = JSON.parse(serializedPriceLines) as ChartPriceLineSpec[];
    for (const pl of parsedLines) {
      if (typeof pl.price === 'number' && Number.isFinite(pl.price) && pl.price > 0) {
        priceLinesRef.current.push(
          series.createPriceLine({
            price: pl.price,
            color: pl.color,
            lineWidth: pl.lineWidth ?? 2,
            lineStyle: resolveLineStyle(pl.lineStyle),
            axisLabelVisible: pl.axisLabelVisible ?? true,
            title: pl.title,
          })
        );
      }
    }

    for (const oldTrendSeries of trendLineSeriesRef.current) {
      try {
        chart.removeSeries(oldTrendSeries);
      } catch {
        // ignore
      }
    }
    trendLineSeriesRef.current = [];

    const barStep =
      candles.length >= 2
        ? Math.max(60, candles[candles.length - 1].time - candles[candles.length - 2].time)
        : 3600;
    const minAllowedTs = candles[0].time - barStep * 2;
    const maxAllowedTs = candles[candles.length - 1].time + barStep * 2;

    const parsedTrendLines = JSON.parse(serializedTrendLines) as ChartTrendLineSpec[];
    for (const tl of parsedTrendLines) {
      const validPts = (tl.points ?? []).filter(
        (pt) =>
          typeof pt.timestamp === 'number' &&
          Number.isFinite(pt.timestamp) &&
          pt.timestamp > 0 &&
          typeof pt.price === 'number' &&
          Number.isFinite(pt.price) &&
          pt.price > 0
      );
      if (validPts.length < 2) continue;
      if (validPts.some((pt) => pt.timestamp < minAllowedTs || pt.timestamp > maxAllowedTs)) {
        continue;
      }

      const bySnappedTime = new Map<number, number>();
      for (const pt of validPts) {
        const snappedTime = candles[findNearestCandleIdx(candles, pt.timestamp)].time;
        bySnappedTime.set(snappedTime, pt.price);
      }
      const linePoints = [...bySnappedTime.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([time, value]) => ({ time: time as UTCTimestamp, value }));

      if (linePoints.length < 2) continue;

      const lineSeries = chart.addSeries(LineSeries, {
        color: tl.color,
        lineWidth: tl.lineWidth ?? 2,
        lineStyle: resolveLineStyle(tl.lineStyle ?? 'solid'),
        crosshairMarkerVisible: false,
        lastValueVisible: false,
        priceLineVisible: false,
        title: tl.title ?? '',
        priceFormat: {
          type: 'price',
          precision: chartDecimals,
          minMove,
        },
      });
      lineSeries.setData(linePoints);
      trendLineSeriesRef.current.push(lineSeries);
    }

    const parsedMarkers = JSON.parse(serializedMarkers) as ChartMarkerSpec[];
    if (markersPluginRef.current) {
      if (parsedMarkers.length === 0) {
        markersPluginRef.current.setMarkers([]);
      } else {
        const resolved = parsedMarkers
          .filter(
            (m) =>
              Number.isFinite(m.timestamp) &&
              m.timestamp > 0 &&
              m.timestamp >= minAllowedTs
          )
          .map((m) => {
            const targetCandle = candles[findNearestCandleIdx(candles, m.timestamp)];
            return {
              time: targetCandle.time as UTCTimestamp,
              position: m.position,
              color: m.color,
              shape: m.shape,
              text: m.text,
            };
          })
          .sort((a, b) => Number(a.time) - Number(b.time));
        markersPluginRef.current.setMarkers(resolved);
      }
    }

    if (btcShadowSeriesRef.current) {
      try {
        chart.removeSeries(btcShadowSeriesRef.current);
      } catch {
        // ignore
      }
      btcShadowSeriesRef.current = null;
    }

    if (enableBtcShadow && cleanSymbol !== 'BTCUSDT') {
      const renderBtcShadow = async () => {
        try {
          const tfInterval = toTvIntervalCode(activeTf);
          const cacheKey = `${tfInterval}|${candleLimit}`;
          let btcCandles: CandleBar[] = [];
          if (btcCacheRef.current && btcCacheRef.current.key === cacheKey) {
            btcCandles = btcCacheRef.current.candles;
          } else {
            const btcRes = await fetch(
              `/api/market/klines/BTCUSDT?interval=${encodeURIComponent(tfInterval)}&limit=${candleLimit}`,
              { signal: abortController.signal }
            );
            if (!isCancelled && !abortController.signal.aborted && !isDisposedRef.current && btcRes.ok) {
              const btcJson = (await btcRes.json()) as { candles?: CandleBar[] };
              btcCandles = btcJson.candles || [];
              if (btcCandles.length > 0) {
                btcCacheRef.current = { key: cacheKey, candles: btcCandles };
              }
            }
          }

          if (
            isCancelled ||
            abortController.signal.aborted ||
            isDisposedRef.current ||
            chartInstanceRef.current !== chart ||
            btcCandles.length <= 10 ||
            candles.length <= 10
          ) {
            return;
          }

          const anchorIndex = Math.max(0, candles.length - 36);
          const coinAnchorTime = candles[anchorIndex].time;
          const coinAnchorClose = candles[anchorIndex].close;
          const btcMap = new Map<number, number>();
          for (const b of btcCandles) btcMap.set(b.time, b.close);
          const btcAnchorClose =
            btcMap.get(coinAnchorTime) || btcCandles[Math.max(0, btcCandles.length - 36)].close;

          if (btcAnchorClose > 0 && coinAnchorClose > 0) {
            const normalizedBtcPoints: Array<{ time: UTCTimestamp; value: number }> = [];
            for (const c of candles) {
              const btcClose = btcMap.get(c.time);
              if (btcClose) {
                normalizedBtcPoints.push({
                  time: c.time as UTCTimestamp,
                  value: coinAnchorClose * (btcClose / btcAnchorClose),
                });
              }
            }
            if (normalizedBtcPoints.length > 5 && chartInstanceRef.current === chart) {
              const overlayPal = getChartOverlayPalette(
                (typeof document !== 'undefined' && document.documentElement.dataset.theme) || 'quant'
              );
              const btcShadowSeries = chart.addSeries(LineSeries, {
                color: overlayPal.btcShadow,
                lineWidth: 2,
                lineStyle: LineStyle.Dashed,
                crosshairMarkerVisible: false,
                lastValueVisible: true,
                priceLineVisible: false,
                title: 'BTC',
                priceFormat: {
                  type: 'price',
                  precision: chartDecimals,
                  minMove,
                },
              });
              btcShadowSeries.setData(normalizedBtcPoints);
              btcShadowSeriesRef.current = btcShadowSeries;
            }
          }
        } catch {
          // ignore secondary BTC shadow fetch issue / abort
        }
      };

      void renderBtcShadow();
    }

    return () => {
      isCancelled = true;
      abortController.abort();
    };
  }, [
    candlesVersion,
    cleanSymbol,
    activeTf,
    candleLimit,
    referencePrice,
    serializedPriceLines,
    serializedTrendLines,
    serializedMarkers,
    enableBtcShadow,
  ]);

  // 4. Nahtloses Live-6s-Polling der aktuellen Kerze (deaktiviert für geschlossene Trades / verborgenen Tab)
  useEffect(() => {
    if (!enableLivePolling) return;
    let isCancelled = false;
    let inFlightController: AbortController | null = null;

    const updateInterval = window.setInterval(async () => {
      if (
        isCancelled ||
        (typeof document !== 'undefined' && document.hidden) ||
        isDisposedRef.current ||
        !seriesRef.current ||
        loading ||
        error
      ) {
        return;
      }
      inFlightController?.abort();
      const controller = new AbortController();
      inFlightController = controller;
      try {
        const tfInterval = toTvIntervalCode(activeTf);
        const res = await fetch(
          `/api/market/klines/${encodeURIComponent(cleanSymbol)}?interval=${encodeURIComponent(tfInterval)}&limit=3`,
          {
            headers: { Accept: 'application/json' },
            signal: controller.signal,
            ...({ priority: 'low' } as RequestInit),
          }
        );
        if (isCancelled || controller.signal.aborted) return;
        const contentType = res.headers.get('content-type') || '';
        if (!res.ok || !contentType.includes('application/json')) return;
        const data = (await res.json()) as { candles?: CandleBar[] };
        if (isCancelled || controller.signal.aborted) return;
        const candles = data.candles || [];
        if (candles.length > 0 && seriesRef.current && !isDisposedRef.current) {
          const latest = candles[candles.length - 1];
          seriesRef.current.update({
            time: latest.time as UTCTimestamp,
            open: latest.open,
            high: latest.high,
            low: latest.low,
            close: latest.close,
          });
        }
      } catch {
        // silent background poll / abort
      } finally {
        if (inFlightController === controller) {
          inFlightController = null;
        }
      }
    }, 6000);

    return () => {
      isCancelled = true;
      window.clearInterval(updateInterval);
      inFlightController?.abort();
    };
  }, [cleanSymbol, activeTf, loading, error, enableLivePolling]);

  const handleResetFocus = () => {
    if (!chartInstanceRef.current || candlesDataRef.current.length === 0) return;
    chartInstanceRef.current.priceScale('right').applyOptions({ autoScale: true });
    applyFocusRange(
      chartInstanceRef.current,
      candlesDataRef.current,
      defaultVisibleBars,
      focusWindowRef.current
    );
  };

  const handleFitContent = () => {
    if (!chartInstanceRef.current || !seriesRef.current) return;
    chartInstanceRef.current.priceScale('right').applyOptions({ autoScale: true });
    const count = seriesRef.current.data().length;
    if (count > 0) {
      chartInstanceRef.current.timeScale().setVisibleLogicalRange({
        from: 0,
        to: count + 14,
      });
    } else {
      chartInstanceRef.current.timeScale().fitContent();
    }
  };

  const selectValue =
    activeTf.toLowerCase() === 'd' || activeTf.toLowerCase() === 'daily' ? '1d' : activeTf;

  return (
    <div
      className={
        outerClassName ||
        'relative flex h-full w-full flex-col overflow-hidden rounded-lg border border-slate-700/60 bg-slate-950 text-slate-200 shadow-inner'
      }
    >
      {/* Top HUD Control Bar */}
      <div className="z-20 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800/90 bg-slate-900/90 px-2.5 py-1.5 text-xs text-slate-200 backdrop-blur-md sm:px-3 sm:py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
          {badgeContent !== undefined ? (
            badgeContent
          ) : (
            <div className="hidden items-center gap-1.5 rounded border border-cyan-500/30 bg-cyan-500/10 px-2 py-0.5 font-mono text-[11px] font-bold text-cyan-400 sm:flex">
              <Target className="h-3 w-3 text-cyan-400" />
              <span>Precision Chart</span>
            </div>
          )}

          {/* Timeframe Selection */}
          <div className="flex items-center gap-1">
            <label className="font-mono text-[10px] font-semibold text-slate-400">TF:</label>
            <select
              value={selectValue}
              onChange={(e) => setActiveTf(e.target.value)}
              aria-label="Chart Timeframe"
              className="cursor-pointer rounded border border-slate-700 bg-slate-950 px-2 py-0.5 font-mono text-[11px] font-bold text-cyan-300 focus:outline-none"
            >
              {timeframeOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          {hudLeftExtra}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-1.5">
          {hudRightExtra}

          <button
            type="button"
            onClick={handleResetFocus}
            className="flex cursor-pointer items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[10px] font-medium text-slate-200 transition-colors hover:bg-slate-700 sm:text-[11px]"
            title="Signal-Fokus mit 15 Bars Freiraum rechts wiederherstellen"
          >
            <RotateCcw className="h-3 w-3 text-cyan-500" />
            <span>{focusLabel}</span>
          </button>

          {showAutofit && (
            <button
              type="button"
              onClick={handleFitContent}
              className="flex cursor-pointer items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[10px] font-medium text-slate-200 transition-colors hover:bg-slate-700 sm:text-[11px]"
              title="Gesamte Historie anzeigen"
            >
              <span>Autofit</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setRetryCount((c) => c + 1)}
            className="flex cursor-pointer items-center gap-1 rounded border border-slate-700 bg-slate-800 p-1 text-slate-300 transition-colors hover:bg-slate-700"
            title="Kerzen neu laden"
            aria-label="Kerzen neu laden"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-cyan-400' : ''}`} />
          </button>

          {showTradingViewLink && (
            <TradingViewLinkControls symbol={cleanSymbol} timeframe={activeTf} />
          )}
        </div>
      </div>

      {/* Chart Canvas & States */}
      <div
        className={
          canvasContainerClassName ||
          'relative h-full min-h-[280px] w-full flex-1 overflow-hidden bg-slate-950 sm:min-h-[380px]'
        }
      >
        {loading && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-slate-950/70 font-mono text-xs text-slate-300 backdrop-blur-xs">
            <RefreshCw className="h-5 w-5 animate-spin text-cyan-400" />
            <span>{loadingText}</span>
          </div>
        )}

        {error && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-slate-950/90 p-4 text-center font-mono text-xs text-rose-400">
            <AlertTriangle className="h-6 w-6 text-rose-500" />
            <span>{error}</span>
            <button
              type="button"
              onClick={() => setRetryCount((c) => c + 1)}
              className="mt-2 cursor-pointer rounded border border-slate-700 bg-slate-800 px-3 py-1 text-slate-200 hover:bg-slate-700"
            >
              Erneut versuchen
            </button>
          </div>
        )}

        <div ref={chartContainerRef} className="h-full w-full" />
      </div>

      {bottomLegend}
    </div>
  );
};
