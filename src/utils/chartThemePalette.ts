import { useEffect, useState } from 'react';

export type ChartUiThemeId = 'quant' | 'terminal' | 'nordic' | 'monolith' | 'paper' | string;

export interface ChartOverlayPalette {
  isLight: boolean;
  // Base canvas / SVG chrome
  gridLine: string;
  axisText: string;
  candleUp: string;
  candleDown: string;
  candleBreakout: string;
  candleBreakoutStroke: string;
  volUp: string;
  volDown: string;
  volBreakout: string;
  // Pennant geometry & markers
  poleDotFill: string;
  poleDotStroke: string;
  poleText: string;
  wedgeFill: string;
  wedgeOpacity: number;
  upperTrendLine: string;
  lowerTrendLine: string;
  dailySupportLine: string;
  dailySupportText: string;
  // Trade / Radar action levels & markers
  entryLine: string;
  limitLine: string;
  slLine: string;
  slBadgeBg: string;
  limitBadgeBg: string;
  tp1Line: string;
  tp1BadgeBg: string;
  tp2Line: string;
  tp2Text: string;
  trailActLine: string;
  trailExitLine: string;
  exitWinLine: string;
  exitLossLine: string;
  longMarker: string;
  shortMarker: string;
  breakdownMarker: string;
  fillMarker: string;
  // Normalized BTC context shadow line
  btcShadow: string;
}

const PAPER_OVERLAY_PALETTE: ChartOverlayPalette = {
  isLight: true,
  gridLine: '#cbd5e1',
  axisText: '#334155', // 10.4:1 on #fff
  candleUp: '#047857', // 5.48:1 on #fff
  candleDown: '#be123c', // 6.14:1 on #fff
  candleBreakout: '#9f1239', // 8.06:1 on #fff
  candleBreakoutStroke: '#0f172a', // 17.85:1 on #fff (replaces invisible #fff1f2!)
  volUp: '#047857',
  volDown: '#be123c',
  volBreakout: '#9f1239',
  poleDotFill: '#be123c',
  poleDotStroke: '#ffffff',
  poleText: '#9f1239', // 8.06:1 on #fff
  wedgeFill: '#0369a1',
  wedgeOpacity: 0.1,
  upperTrendLine: '#b45309', // 5.02:1 on #fff
  lowerTrendLine: '#0369a1', // 5.93:1 on #fff
  dailySupportLine: '#7e22ce', // 6.98:1 on #fff
  dailySupportText: '#6b21a8', // 8.89:1 on #fff
  entryLine: '#0e7490', // 5.36:1 on #fff
  limitLine: '#b45309', // 5.02:1 on #fff
  slLine: '#be123c', // 6.14:1 on #fff
  slBadgeBg: '#be123c',
  limitBadgeBg: '#0e7490',
  tp1Line: '#047857', // 5.48:1 on #fff
  tp1BadgeBg: '#047857',
  tp2Line: '#0f766e', // 5.47:1 on #fff
  tp2Text: '#0f766e', // 5.47:1 on #fff (replaces invisible #5eead4!)
  trailActLine: '#047857', // 5.48:1 on #fff
  trailExitLine: '#b45309', // 5.02:1 on #fff
  exitWinLine: '#047857',
  exitLossLine: '#be123c',
  longMarker: '#047857',
  shortMarker: '#be123c',
  breakdownMarker: '#9f1239',
  fillMarker: '#0e7490',
  btcShadow: 'rgba(51, 65, 85, 0.80)', // ~5.95:1 blended on #fff (replaces invisible 0.45 light gray!)
};

const DARK_OVERLAY_PALETTE: ChartOverlayPalette = {
  isLight: false,
  gridLine: '#1e293b',
  axisText: '#94a3b8',
  candleUp: '#10b981',
  candleDown: '#ef4444',
  candleBreakout: '#fb7185',
  candleBreakoutStroke: '#fff1f2',
  volUp: '#065f46',
  volDown: '#7f1d1d',
  volBreakout: '#fb7185',
  poleDotFill: '#f43f5e',
  poleDotStroke: '#0f172a',
  poleText: '#fda4af',
  wedgeFill: '#38bdf8',
  wedgeOpacity: 0.07,
  upperTrendLine: '#fbbf24',
  lowerTrendLine: '#38bdf8',
  dailySupportLine: '#a855f7',
  dailySupportText: '#c084fc',
  entryLine: '#06b6d4',
  limitLine: '#f59e0b',
  slLine: '#f43f5e',
  slBadgeBg: '#be123c',
  limitBadgeBg: '#0e7490',
  tp1Line: '#10b981',
  tp1BadgeBg: '#047857',
  tp2Line: '#2dd4bf',
  tp2Text: '#5eead4',
  trailActLine: '#10b981',
  trailExitLine: '#f59e0b',
  exitWinLine: '#34d399',
  exitLossLine: '#fb7185',
  longMarker: '#10b981',
  shortMarker: '#f43f5e',
  breakdownMarker: '#fb7185',
  fillMarker: '#22d3ee',
  btcShadow: 'rgba(148, 163, 184, 0.55)',
};

export function getChartOverlayPalette(themeId?: ChartUiThemeId | null): ChartOverlayPalette {
  return themeId === 'paper' ? PAPER_OVERLAY_PALETTE : DARK_OVERLAY_PALETTE;
}

export function readActiveUiTheme(): string {
  if (typeof document === 'undefined') return 'quant';
  return document.documentElement.dataset.theme || 'quant';
}

export function useActiveUiTheme(): string {
  const [theme, setTheme] = useState<string>(readActiveUiTheme);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const sync = () => setTheme(document.documentElement.dataset.theme || 'quant');
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);

  return theme;
}
