import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { getChartOverlayPalette } from '../src/utils/chartThemePalette.ts';

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function parseColor(color: string, bg: Rgb = { r: 255, g: 255, b: 255 }): Rgb {
  const trimmed = color.trim();
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    const full =
      hex.length === 3
        ? hex
            .split('')
            .map((c) => c + c)
            .join('')
        : hex;
    assert.equal(full.length, 6, `Unsupported hex color: ${color}`);
    return {
      r: parseInt(full.slice(0, 2), 16),
      g: parseInt(full.slice(2, 4), 16),
      b: parseInt(full.slice(4, 6), 16),
    };
  }
  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(
    trimmed
  );
  if (rgba) {
    const r = Number(rgba[1]);
    const g = Number(rgba[2]);
    const b = Number(rgba[3]);
    const a = rgba[4] !== undefined ? Number(rgba[4]) : 1;
    return {
      r: Math.round(r * a + bg.r * (1 - a)),
      g: Math.round(g * a + bg.g * (1 - a)),
      b: Math.round(b * a + bg.b * (1 - a)),
    };
  }
  throw new Error(`Unsupported color format: ${color}`);
}

function relativeLuminance(rgb: Rgb): number {
  const toLin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLin(rgb.r) + 0.7152 * toLin(rgb.g) + 0.0722 * toLin(rgb.b);
}

function contrastRatio(fg: string, bg: string): number {
  const bgRgb = parseColor(bg);
  const fgRgb = parseColor(fg, bgRgb);
  const l1 = relativeLuminance(fgRgb);
  const l2 = relativeLuminance(bgRgb);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractPaperTokens(cssContent: string): Map<string, string> {
  const match = /:root\[data-theme='paper'\]\s*\{([\s\S]*?)\}/m.exec(cssContent);
  assert.ok(match, 'themes.css must define :root[data-theme="paper"]');
  const tokens = new Map<string, string>();
  const lineRe = /(--color-[a-z0-9-]+)\s*:\s*([^;]+);/g;
  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(match[1])) !== null) {
    tokens.set(m[1], m[2].trim());
  }
  return tokens;
}

function collectTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsxFiles(full));
    } else if (entry.isFile() && full.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

test('[P1-GAP-04][P1-GAP-07] Paper theme CSS tokens meet WCAG 2.1 AA contrast on light surfaces', () => {
  const cssPath = path.resolve(process.cwd(), 'src/styles/themes.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  const tokens = extractPaperTokens(css);

  // Required tokens that were previously missing in Paper theme
  const requiredTokens = [
    '--color-teal-200',
    '--color-teal-300',
    '--color-teal-400',
    '--color-rose-900',
    '--color-cyan-500',
  ];
  for (const tok of requiredTokens) {
    assert.ok(tokens.has(tok), `Paper theme must define ${tok}`);
  }

  const cardSurface = tokens.get('--color-slate-900') ?? '#ffffff';
  const pageSurface = tokens.get('--color-slate-950') ?? '#f8fafc';

  // All semantic foreground text tokens must satisfy WCAG 2.1 AA (>= 4.5:1) on Paper surfaces
  const fgTextTokens = [
    '--color-slate-100',
    '--color-slate-200',
    '--color-slate-300',
    '--color-slate-400',
    '--color-slate-500',
    '--color-slate-600',
    '--color-emerald-200',
    '--color-emerald-300',
    '--color-emerald-400',
    '--color-rose-200',
    '--color-rose-300',
    '--color-rose-400',
    '--color-amber-200',
    '--color-amber-300',
    '--color-amber-400',
    '--color-violet-200',
    '--color-violet-300',
    '--color-violet-400',
    '--color-sky-200',
    '--color-sky-300',
    '--color-sky-400',
    '--color-cyan-200',
    '--color-cyan-300',
    '--color-cyan-400',
    '--color-cyan-500',
    '--color-teal-200',
    '--color-teal-300',
    '--color-teal-400',
    '--color-indigo-200',
    '--color-indigo-300',
    '--color-indigo-400',
    '--color-purple-200',
    '--color-purple-300',
    '--color-purple-400',
  ];

  for (const tok of fgTextTokens) {
    const val = tokens.get(tok);
    assert.ok(val, `Missing Paper foreground token: ${tok}`);
    const onCard = contrastRatio(val, cardSurface);
    const onPage = contrastRatio(val, pageSurface);
    assert.ok(
      onCard >= 4.5,
      `Paper ${tok} (${val}) contrast on card ${cardSurface} is ${onCard.toFixed(2)}:1 (< 4.5:1)`
    );
    assert.ok(
      onPage >= 4.5,
      `Paper ${tok} (${val}) contrast on page ${pageSurface} is ${onPage.toFixed(2)}:1 (< 4.5:1)`
    );
  }

  // Light tinted alert backgrounds (--color-rose-900 / 950 / emerald-950 / amber-950) must have >= 4.5:1 with their -200 text
  assert.ok(
    contrastRatio(tokens.get('--color-rose-200')!, tokens.get('--color-rose-900')!) >= 4.5,
    'Paper rose-200 text on rose-900 surface must meet >= 4.5:1'
  );
  assert.ok(
    contrastRatio(tokens.get('--color-rose-200')!, tokens.get('--color-rose-950')!) >= 4.5,
    'Paper rose-200 text on rose-950 surface must meet >= 4.5:1'
  );
  assert.ok(
    contrastRatio(tokens.get('--color-emerald-200')!, tokens.get('--color-emerald-950')!) >= 4.5,
    'Paper emerald-200 text on emerald-950 surface must meet >= 4.5:1'
  );
  assert.ok(
    contrastRatio(tokens.get('--color-amber-200')!, tokens.get('--color-amber-950')!) >= 4.5,
    'Paper amber-200 text on amber-950 surface must meet >= 4.5:1'
  );
});

test('[P1-GAP-04][P1-GAP-07] Paper chart & SVG overlay palette meets WCAG 2.1 AA on white canvas', () => {
  const pal = getChartOverlayPalette('paper');
  assert.equal(pal.isLight, true);

  const white = '#ffffff';
  const textKeys: Array<keyof typeof pal> = [
    'axisText',
    'poleText',
    'dailySupportText',
    'tp2Text',
  ];
  for (const key of textKeys) {
    const color = String(pal[key]);
    const ratio = contrastRatio(color, white);
    assert.ok(
      ratio >= 4.5,
      `Paper chart text overlay ${key} (${color}) contrast on #fff is ${ratio.toFixed(2)}:1 (< 4.5:1)`
    );
  }

  const graphicKeys: Array<keyof typeof pal> = [
    'candleUp',
    'candleDown',
    'candleBreakout',
    'candleBreakoutStroke',
    'upperTrendLine',
    'lowerTrendLine',
    'dailySupportLine',
    'entryLine',
    'limitLine',
    'slLine',
    'tp1Line',
    'tp2Line',
    'trailActLine',
    'trailExitLine',
    'exitWinLine',
    'exitLossLine',
    'longMarker',
    'shortMarker',
    'breakdownMarker',
    'fillMarker',
    'btcShadow',
  ];
  for (const key of graphicKeys) {
    const color = String(pal[key]);
    const ratio = contrastRatio(color, white);
    assert.ok(
      ratio >= 3.0,
      `Paper chart graphic overlay ${key} (${color}) contrast on #fff is ${ratio.toFixed(2)}:1 (< 3.0:1)`
    );
  }

  // Badge backgrounds with white text
  for (const badgeBg of [pal.slBadgeBg, pal.limitBadgeBg, pal.tp1BadgeBg]) {
    const ratio = contrastRatio('#ffffff', badgeBg);
    assert.ok(
      ratio >= 4.5,
      `Badge white text on ${badgeBg} contrast is ${ratio.toFixed(2)}:1 (< 4.5:1)`
    );
  }
});

test('[P1-GAP-04][P1-GAP-07] No low-contrast primary CTA regressions (emerald-600/sky-600/slate-700 + text-white) in src/', () => {
  // Verify upgraded Tailwind CTA colors meet WCAG AA (>= 4.5:1) against white text
  assert.ok(contrastRatio('#ffffff', '#047857') >= 4.5, 'emerald-700 + white must be >= 4.5:1');
  assert.ok(contrastRatio('#ffffff', '#0369a1') >= 4.5, 'sky-700 + white must be >= 4.5:1');

  const srcDir = path.resolve(process.cwd(), 'src');
  const tsxFiles = collectTsxFiles(srcDir);
  assert.ok(tsxFiles.length > 0);

  const forbiddenPatterns = [
    /\bbg-emerald-600\b[^\n"'`]*\btext-white\b/,
    /\btext-white\b[^\n"'`]*\bbg-emerald-600\b/,
    /\bbg-sky-600\b[^\n"'`]*\btext-white\b/,
    /\btext-white\b[^\n"'`]*\bbg-sky-600\b/,
    /\bbg-slate-700\b[^\n"'`]*\btext-white\b/,
    /\btext-white\b[^\n"'`]*\bbg-slate-700\b/,
  ];

  for (const file of tsxFiles) {
    const content = fs.readFileSync(file, 'utf8');
    const rel = path.relative(process.cwd(), file);
    for (const pat of forbiddenPatterns) {
      assert.equal(
        pat.test(content),
        false,
        `Low-contrast Paper CTA pattern ${pat} found in ${rel}`
      );
    }
  }
});
