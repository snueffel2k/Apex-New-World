import { ExternalLink } from 'lucide-react';

export function toTvIntervalCode(tf?: string): string {
  if (!tf) return '60';
  const norm = tf.trim().toLowerCase();
  if (norm === '1m' || norm === '1') return '1';
  if (norm === '3m' || norm === '3') return '3';
  if (norm === '5m' || norm === '5') return '5';
  if (norm === '15m' || norm === '15') return '15';
  if (norm === '30m' || norm === '30') return '30';
  if (norm === '1h' || norm === '60' || norm === '60m') return '60';
  if (norm === '2h' || norm === '120' || norm === '120m') return '120';
  if (norm === '4h' || norm === '240' || norm === '240m') return '240';
  if (norm === '12h' || norm === '720' || norm === '720m') return '720';
  if (norm === '1d' || norm === 'd' || norm === 'daily' || norm === 'day') return 'D';
  if (norm === '1w' || norm === 'w' || norm === 'weekly' || norm === 'week') return 'W';

  const m = norm.match(/^(\d+)\s*([mhd])?$/);
  if (m) {
    const val = parseInt(m[1], 10);
    const unit = m[2];
    if (unit === 'h') return String(val * 60);
    if (unit === 'd') return 'D';
    return String(val);
  }
  return '60';
}

export function buildTradingViewChartUrl(symbol: string, timeframe = '1h'): string {
  const cleanBase = (symbol || 'BTCUSDT')
    .toUpperCase()
    .replace(/^BYBIT:/i, '')
    .replace(/\.P$/i, '')
    .replace(/USDT$/i, '');
  const fullBybitPerp = `BYBIT:${cleanBase}USDT.P`;
  const interval = toTvIntervalCode(timeframe);
  return `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(
    fullBybitPerp
  )}&interval=${encodeURIComponent(interval)}`;
}

interface TradingViewLinkControlsProps {
  symbol: string;
  timeframe: string;
  labelOverride?: string;
}

export function TradingViewLinkControls({
  symbol,
  timeframe,
  labelOverride,
}: TradingViewLinkControlsProps) {
  const tvUrl = buildTradingViewChartUrl(symbol, timeframe);

  return (
    <a
      href={tvUrl}
      target="_blank"
      rel="noreferrer noopener"
      onClick={(e) => e.stopPropagation()}
      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-semibold text-slate-200 transition-colors hover:bg-slate-700"
      title={`${symbol} (${timeframe}) direkt in TradingView öffnen`}
    >
      <span>{labelOverride || 'TV-Chart'}</span>
      <ExternalLink className="h-3 w-3 shrink-0" />
    </a>
  );
}
