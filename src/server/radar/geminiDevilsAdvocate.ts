import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { RadarAiReview, RadarSetupRecord } from '../../shared/types.ts';

const deflateAsync = promisify(zlib.deflate);

// --- Pure Zero-Dependency PNG Chart Rasterizer (Node built-in node:zlib only) ---

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function preparePngRawAndIhdr(
  width: number,
  height: number,
  rgb: Uint8Array
): { raw: Buffer; ihdr: Buffer } {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type 0 (None)
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: Truecolor RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return { raw, ihdr };
}

function assemblePng(ihdr: Buffer, compressed: Buffer): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeRgbPng(width: number, height: number, rgb: Uint8Array): Buffer {
  const { raw, ihdr } = preparePngRawAndIhdr(width, height, rgb);
  const compressed = zlib.deflateSync(raw, { level: 6 });
  return assemblePng(ihdr, compressed);
}

async function encodeRgbPngAsync(width: number, height: number, rgb: Uint8Array): Promise<Buffer> {
  const { raw, ihdr } = preparePngRawAndIhdr(width, height, rgb);
  const compressed = await deflateAsync(raw, { level: 6 });
  return assemblePng(ihdr, compressed);
}

type Rgb = readonly [number, number, number];

class TinyCanvas {
  public readonly rgb: Uint8Array;
  public readonly width: number;
  public readonly height: number;

  constructor(width: number, height: number, bg: Rgb) {
    this.width = width;
    this.height = height;
    this.rgb = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) {
      this.rgb[i * 3] = bg[0];
      this.rgb[i * 3 + 1] = bg[1];
      this.rgb[i * 3 + 2] = bg[2];
    }
  }

  public setPixel(x: number, y: number, color: Rgb): void {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= this.width || iy < 0 || iy >= this.height) return;
    const idx = (iy * this.width + ix) * 3;
    this.rgb[idx] = color[0];
    this.rgb[idx + 1] = color[1];
    this.rgb[idx + 2] = color[2];
  }

  public fillRect(x0: number, y0: number, x1: number, y1: number, color: Rgb): void {
    const minX = Math.max(0, Math.floor(Math.min(x0, x1)));
    const maxX = Math.min(this.width - 1, Math.ceil(Math.max(x0, x1)));
    const minY = Math.max(0, Math.floor(Math.min(y0, y1)));
    const maxY = Math.min(this.height - 1, Math.ceil(Math.max(y0, y1)));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const idx = (y * this.width + x) * 3;
        this.rgb[idx] = color[0];
        this.rgb[idx + 1] = color[1];
        this.rgb[idx + 2] = color[2];
      }
    }
  }

  public drawLine(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: Rgb,
    thickness = 1,
    dashed = false
  ): void {
    if (
      !Number.isFinite(x0) ||
      !Number.isFinite(y0) ||
      !Number.isFinite(x1) ||
      !Number.isFinite(y1)
    ) {
      return;
    }
    const dx = x1 - x0;
    const dy = y1 - y0;
    const maxSteps = Math.max(this.width, this.height) * 4;
    const steps = Math.min(maxSteps, Math.max(Math.abs(dx), Math.abs(dy), 1));
    const r = Math.max(0, Math.floor(thickness / 2));
    for (let s = 0; s <= steps; s++) {
      if (dashed && Math.floor(s / 6) % 2 === 1) continue;
      const x = x0 + (dx * s) / steps;
      const y = y0 + (dy * s) / steps;
      if (r === 0) {
        this.setPixel(x, y, color);
      } else {
        this.fillRect(x - r, y - r, x + r, y + r, color);
      }
    }
  }
}

function renderPennantCanvas(setup: RadarSetupRecord): { width: number; height: number; rgb: Uint8Array } {
  const width = 840;
  const height = 460;
  const padL = 24;
  const padR = 24;
  const padT = 24;
  const padB = 80;
  const chartW = width - padL - padR;
  const chartH = height - padT - padB;
  const volTop = height - padB + 12;
  const volH = 54;

  const canvas = new TinyCanvas(width, height, [15, 23, 42]); // slate-900
  const candles = setup.geometry.candles4h;
  if (candles.length === 0) {
    return { width, height, rgb: canvas.rgb };
  }

  // Price bounds include candles, SL, TP1, and nearby 1D supports
  const priceCandidates: number[] = [
    setup.slPrice,
    setup.tp1Price,
    setup.retestLimitPrice,
    setup.upperInvalidatePrice,
  ];
  for (const c of candles) {
    priceCandidates.push(c.high, c.low);
  }
  const cMin = Math.min(...candles.map((c) => c.low));
  const cMax = Math.max(...candles.map((c) => c.high));
  for (const sup of setup.geometry.dailySupportLevels) {
    if (sup >= Math.min(cMin, setup.tp2RefPrice) * 0.94 && sup <= cMax * 1.02) {
      priceCandidates.push(sup);
    }
  }
  const minP = Math.min(...priceCandidates) * 0.992;
  const maxP = Math.max(...priceCandidates) * 1.008;
  const spanP = Math.max(1e-12, maxP - minP);
  const maxVol = Math.max(1e-12, ...candles.map((c) => c.volume));

  const xAt = (idx: number): number =>
    padL + ((idx + 0.5) / Math.max(1, candles.length + 4)) * chartW;
  const yAt = (price: number): number => padT + ((maxP - price) / spanP) * chartH;

  // Subtle horizontal gridlines
  for (let g = 0; g <= 4; g++) {
    const y = padT + (chartH * g) / 4;
    canvas.drawLine(padL, y, width - padR, y, [30, 41, 59], 1, true);
  }

  // 1D Swing-Low Support Levels (violet dashed)
  for (const sup of setup.geometry.dailySupportLevels) {
    if (sup < minP || sup > maxP) continue;
    const y = yAt(sup);
    canvas.drawLine(padL, y, width - padR, y, [168, 85, 247], 2, true);
  }

  // Candles + Volume bars
  const barW = Math.max(2, Math.floor((chartW / (candles.length + 4)) * 0.65));
  const timeToIdx = new Map<number, number>();
  candles.forEach((c, idx) => {
    timeToIdx.set(c.openTime, idx);
    const cx = xAt(idx);
    const isUp = c.close >= c.open;
    const isBrk = c.openTime === setup.geometry.breakdownTime;
    const col: Rgb = isBrk
      ? [251, 113, 133] // bright rose highlight for breakdown bar
      : isUp
        ? [16, 185, 129]
        : [239, 68, 68];

    // Wick
    canvas.drawLine(cx, yAt(c.high), cx, yAt(c.low), col, 1);
    // Body
    const yOpen = yAt(c.open);
    const yClose = yAt(c.close);
    canvas.fillRect(cx - barW / 2, Math.min(yOpen, yClose), cx + barW / 2, Math.max(yOpen, yClose) + 1, col);

    // Volume bar
    const vh = Math.max(1, (c.volume / maxVol) * volH);
    const vCol: Rgb = isBrk ? [251, 113, 133] : isUp ? [20, 83, 45] : [127, 29, 29];
    canvas.fillRect(cx - barW / 2, volTop + volH - vh, cx + barW / 2, volTop + volH, vCol);
  });

  // Pennant Trendlines (H1 -> Breakdown upper, L1 -> Breakdown lower)
  const findClosestIdx = (ts: number): number => {
    const exact = timeToIdx.get(ts);
    if (exact !== undefined) return exact;
    let bestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < candles.length; i++) {
      const diff = Math.abs(candles[i].openTime - ts);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    return bestIdx;
  };

  const brkIdx = findClosestIdx(setup.geometry.breakdownTime);
  const h1Idx = findClosestIdx(setup.geometry.h1.openTime);
  const l1Idx = findClosestIdx(setup.geometry.l1.openTime);

  // [P2-LF-03] End pennant lines at exact xAt(brkIdx) to match upperLineAtBrk / lowerLineAtBrk slope accurately
  // Upper descending line (amber)
  canvas.drawLine(
    xAt(h1Idx),
    yAt(setup.geometry.h1.price),
    xAt(brkIdx),
    yAt(setup.geometry.upperLineAtBrk),
    [245, 158, 11],
    3
  );
  // Lower ascending line (sky)
  canvas.drawLine(
    xAt(l1Idx),
    yAt(setup.geometry.l1.price),
    xAt(brkIdx),
    yAt(setup.geometry.lowerLineAtBrk),
    [56, 189, 248],
    3
  );

  // Horizontal Action Levels from breakdown bar to right edge
  const levelStartX = xAt(Math.max(0, brkIdx - 2));
  const levelEndX = width - padR;
  canvas.drawLine(levelStartX, yAt(setup.slPrice), levelEndX, yAt(setup.slPrice), [244, 63, 94], 2); // SL rose
  canvas.drawLine(
    levelStartX,
    yAt(setup.retestLimitPrice),
    levelEndX,
    yAt(setup.retestLimitPrice),
    [34, 211, 238],
    2
  ); // Retest Limit cyan
  canvas.drawLine(levelStartX, yAt(setup.tp1Price), levelEndX, yAt(setup.tp1Price), [52, 211, 153], 2); // TP1 2R emerald
  if (setup.tp2RefPrice >= minP) {
    canvas.drawLine(
      levelStartX,
      yAt(setup.tp2RefPrice),
      levelEndX,
      yAt(setup.tp2RefPrice),
      [45, 212, 191],
      1,
      true
    ); // TP2 3R dashed teal
  }

  return { width, height, rgb: canvas.rgb };
}

/**
 * Renders a crisp 840x460 PNG candlestick + Bear Pennant geometry + 1D support chart
 * without any native graphics library (pure Node built-in zlib).
 */
export function renderPennantChartPngBuffer(setup: RadarSetupRecord): Buffer {
  const { width, height, rgb } = renderPennantCanvas(setup);
  return encodeRgbPng(width, height, rgb);
}

/**
 * Non-blocking async variant using libuv threadpool `zlib.deflate` ([P2-EL-02]).
 */
export async function renderPennantChartPngBufferAsync(setup: RadarSetupRecord): Promise<Buffer> {
  const { width, height, rgb } = renderPennantCanvas(setup);
  return encodeRgbPngAsync(width, height, rgb);
}

export function renderPennantChartPngBase64(setup: RadarSetupRecord): string {
  return renderPennantChartPngBuffer(setup).toString('base64');
}

export async function renderPennantChartPngBase64Async(setup: RadarSetupRecord): Promise<string> {
  return (await renderPennantChartPngBufferAsync(setup)).toString('base64');
}

export interface GeminiReviewOptions {
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function isGeminiConfigured(env: Record<string, string | undefined> = process.env): boolean {
  const key = env.GEMINI_API_KEY?.trim();
  return Boolean(key && key.length >= 10 && !key.startsWith('YOUR_'));
}

export function getGeminiModelName(env: Record<string, string | undefined> = process.env): string {
  return env.GEMINI_MODEL?.trim() || 'gemini-4-hydrogen';
}

export function sanitizeGeminiReviewPayload(
  rawText: string,
  model: string,
  nowMs = Date.now()
): RadarAiReview {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    throw new Error('Gemini lieferte kein gültiges JSON-Format');
  }

  const rawClean = String(parsed.visualCleanliness ?? '').toUpperCase();
  const visualCleanliness: RadarAiReview['visualCleanliness'] =
    rawClean === 'CLEAN' || rawClean === 'MESSY' ? rawClean : 'BORDERLINE';

  const visualSummary =
    typeof parsed.visualSummary === 'string' && parsed.visualSummary.trim()
      ? parsed.visualSummary.trim().slice(0, 320)
      : 'Keine visuelle Zusammenfassung übermittelt.';

  const nearbySupportHazard = Boolean(parsed.nearbySupportHazard);
  const supportDetail =
    typeof parsed.supportDetail === 'string' && parsed.supportDetail.trim()
      ? parsed.supportDetail.trim().slice(0, 260)
      : nearbySupportHazard
        ? '1D-Support liegt nahe unterhalb des Breakdown-Niveaus.'
        : 'Kein unmittelbarer 1D-Support vor TP1 (2.0R) erkennbar.';

  const top3RisksRaw = Array.isArray(parsed.top3Risks)
    ? parsed.top3Risks
        .map((item) => String(item ?? '').trim())
        .filter((s) => s.length > 0)
        .slice(0, 3)
    : [];
  while (top3RisksRaw.length < 3) {
    top3RisksRaw.push('Standard-Marktrisiko: BTC-Reversal oder Liquiditäts-Sweep über Struktur-SL.');
  }

  const devilVerdict =
    typeof parsed.devilVerdict === 'string' && parsed.devilVerdict.trim()
      ? parsed.devilVerdict.trim().slice(0, 260)
      : 'Nüchtern prüfen — nur mit festem Struktur-SL und 24h-Ablaufzeit handeln.';

  return {
    generatedAtMs: nowMs,
    model,
    visualCleanliness,
    visualSummary,
    nearbySupportHazard,
    supportDetail,
    top3Risks: top3RisksRaw,
    devilVerdict,
  };
}

/**
 * Layer 2 Optional AI "Devil's Advocate" (Gemini 4 Vision).
 * Strictly forbidden from predicting price probabilities or altering Entry/SL/TP levels.
 * Focuses exclusively on visual cleanliness, nearby 1D support hazards, and 3 counter-arguments.
 */
export async function analyzeSetupWithGemini(
  setup: RadarSetupRecord,
  options: GeminiReviewOptions = {}
): Promise<RadarAiReview> {
  const apiKey = options.apiKey?.trim() || process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey.length < 10 || apiKey.startsWith('YOUR_')) {
    throw new Error('GEMINI_API_KEY ist nicht in .env konfiguriert');
  }

  const model = options.model?.trim() || getGeminiModelName();
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 45_000;

  const pngBase64 = await renderPennantChartPngBase64Async(setup);

  const supportsBelow = setup.geometry.dailySupportLevels
    .filter((s) => s < setup.retestLimitPrice)
    .sort((a, b) => b - a)
    .slice(0, 4);

  const slAbs = Math.max(1e-12, setup.slPrice - setup.retestLimitPrice);
  const supportDistancesR = supportsBelow.map((s) => ({
    price: Number(s.toPrecision(6)),
    distR: Number(((setup.retestLimitPrice - s) / slAbs).toFixed(2)),
  }));

  const prompt = [
    'Du bist ein strenger, skeptischer Quant-Risikoprüfer ("Devil\'s Advocate") für ein Semi-Auto Crypto-Perpetual-Setup.',
    'WICHTIGE REGELN:',
    '- Du darfst KEINE Preisprognosen, Kursziele oder prozentualen Gewinnwahrscheinlichkeiten erfinden.',
    '- Du darfst KEINE neuen Entry-, SL- oder TP-Preise vorschlagen — die Levels sind deterministisch fixiert.',
    '- Deine einzige Aufgabe ist es, dem menschlichen Entscheider blinde Flecken, visuelle Unsauberkeiten und Gegenargumente aufzuzeigen.',
    '',
    'LEGENDE ZUM ANGEHÄNGTEN 4h-CHART-BILD:',
    '- Gelbe abfallende Linie = obere Wimpel-Trendlinie (H1 -> H2)',
    '- Hellblaue steigende Linie = untere Wimpel-Trendlinie (L1 -> L2)',
    '- Helle rosa Kerze = 4h-Breakdown-Kerze',
    '- Cyan horizontale Linie = Retest-Limit-Einstieg (SHORT)',
    '- Rote horizontale Linie = Struktur-Stop-Loss',
    '- Grüne horizontale Linie = TP1 (50% Teilgewinn bei 2.0R -> Stop auf Breakeven)',
    '- Gestrichelte violette Linien = 1D-Swing-Low-Supports der letzten 30 Tage',
    '',
    `SETUP-DATEN (${setup.symbol}, 4h BEAR PENNANT SHORT):`,
    `- Quant-Ampel: Grade ${setup.grade} (${setup.score}/5)`,
    `- BTC-Makro (< Daily EMA50): ${setup.factors.btcBear ? 'JA (Rückenwind)' : 'NEIN (Bull-Gegenwind!)'}`,
    `- Coin < Daily SMA20: ${setup.factors.coinBelowDailySma20 ? 'JA' : 'NEIN (Counter-Trend!)'}`,
    `- Liquiditäts-Tier: Tier ${setup.factors.tier} ${setup.factors.tier === 3 ? '(High-Vol Meme-Warnung)' : ''}`,
    `- Abwärts-Pol: ${setup.factors.poleAtr.toFixed(2)} ATR(50), Konvergenz: ${(setup.factors.convergeRatio * 100).toFixed(0)}%, RVOL: ${setup.factors.rvol.toFixed(2)}x, Vol-DryUp: ${setup.factors.volDry.toFixed(2)}x`,
    `- Struktur-SL Abstand: ${setup.slDistPct.toFixed(2)}%, Funding: ${setup.factors.fundingBp.toFixed(2)} bp${setup.factors.crowdedFundingWarn ? ' (CROWDED SHORT WARNUNG!)' : ''}`,
    `- Apex v7 Live-Bot Overlap auf ${setup.symbol}: ${setup.factors.apexOverlap ? 'JA (Doppel-Exposure Warnung!)' : 'NEIN'}`,
    `- Nächste 1D-Supports unter Retest-Limit (in R-Abstand): ${supportDistancesR.length > 0 ? JSON.stringify(supportDistancesR) : 'keine im 30d-Fenster'}`,
    '',
    'Antworte AUSSCHLIESSLICH auf Deutsch gemäß dem vorgegebenen JSON-Schema.',
  ].join('\n');

  // [P2-GAP-01] Send API key via x-goog-api-key header (never expose secrets in URL query params!)
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const responseSchema = {
    type: 'OBJECT',
    properties: {
      visualCleanliness: { type: 'STRING', enum: ['CLEAN', 'BORDERLINE', 'MESSY'] },
      visualSummary: { type: 'STRING' },
      nearbySupportHazard: { type: 'BOOLEAN' },
      supportDetail: { type: 'STRING' },
      top3Risks: { type: 'ARRAY', items: { type: 'STRING' } },
      devilVerdict: { type: 'STRING' },
    },
    required: [
      'visualCleanliness',
      'visualSummary',
      'nearbySupportHazard',
      'supportDetail',
      'top3Risks',
      'devilVerdict',
    ],
  };

  // Gemini 4 / Gemini 3.6+ best practice: omit deprecated sampling params (temperature/topP/topK)
  // and omit low maxOutputTokens caps so thinking tokens never truncate the final JSON.
  const generationConfig: Record<string, unknown> = {
    responseMimeType: 'application/json',
    responseSchema,
  };
  if (/^gemini-(4|3\.(5|6|8))/.test(model)) {
    generationConfig.thinkingConfig = { thinkingLevel: 'medium' };
  }

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { text: prompt },
              {
                inlineData: {
                  mimeType: 'image/png',
                  data: pngBase64,
                },
              },
            ],
          },
        ],
        generationConfig,
      }),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`Gemini API HTTP ${res.status}: ${errBody.slice(0, 200)}`);
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string; thought?: boolean }> };
      }>;
    };
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const outputParts = parts.filter((p) => p.thought !== true && typeof p.text === 'string');
    const text = outputParts
      .map((p) => p.text ?? '')
      .join('')
      .trim();

    if (!text) {
      throw new Error('Gemini API lieferte keine finale Antwort (nur leere oder thought-only Parts)');
    }

    return sanitizeGeminiReviewPayload(text, model, Date.now());
  } finally {
    clearTimeout(timer);
  }
}
