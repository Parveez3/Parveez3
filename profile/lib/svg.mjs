import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import subsetFont from 'subset-font';

const fontBufferCache = new Map();

export function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function shortHash(text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 7);
}

export function wrapText(text, maxChars, maxLines = 2) {
  const words = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word;
      if (lines.length === maxLines - 1) break;
    }
  }

  const usedWords = lines.join(' ').split(/\s+/).filter(Boolean).length;
  const remaining = words.slice(usedWords).join(' ');
  if (remaining) {
    if (remaining.length <= maxChars) {
      lines.push(remaining);
    } else {
      lines.push(remaining.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…');
    }
  } else if (current && lines.length < maxLines) {
    lines.push(current);
  }

  return lines.slice(0, maxLines);
}

async function loadFontBuffer(rootDir, weight) {
  const key = `${weight}`;
  if (fontBufferCache.has(key)) return fontBufferCache.get(key);
  const filePath = join(
    rootDir,
    'node_modules',
    '@fontsource',
    'jetbrains-mono',
    'files',
    `jetbrains-mono-latin-${weight}-normal.woff2`
  );
  const buf = await readFile(filePath);
  fontBufferCache.set(key, buf);
  return buf;
}

/**
 * Subsets JetBrains Mono to only the characters used on a card and returns inline @font-face CSS.
 */
export async function buildEmbeddedFontCss(rootDir, text, weights = [400, 700]) {
  const uniqueChars = [...new Set(String(text ?? '') + ' …→·-$():/')].join('');
  const rules = [];

  for (const weight of weights) {
    const raw = await loadFontBuffer(rootDir, weight);
    const subset = await subsetFont(raw, uniqueChars, { targetFormat: 'woff2' });
    const b64 = Buffer.from(subset).toString('base64');
    rules.push(
      `@font-face{font-family:'JetBrains Mono';font-style:normal;font-weight:${weight};font-display:swap;src:url('data:font/woff2;base64,${b64}') format('woff2');}`
    );
  }

  return rules.join('');
}

export function formatShortDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso + (iso.length === 10 ? 'T00:00:00Z' : ''));
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

export function formatRange(start, end) {
  if (!start || !end) return 'No active days';
  if (start === end) return formatShortDate(start);
  const s = new Date(start + 'T00:00:00Z');
  const e = new Date(end + 'T00:00:00Z');
  if (s.getUTCFullYear() !== e.getUTCFullYear()) {
    return `${formatShortDate(start)}, ${s.getUTCFullYear()} – ${formatShortDate(end)}, ${e.getUTCFullYear()}`;
  }
  return `${formatShortDate(start)} – ${formatShortDate(end)}`;
}

export function sampleBadge(x, y, palette) {
  const w = 96;
  const h = 22;
  return `<g aria-label="Sample data">
    <rect x="${x - w}" y="${y}" width="${w}" height="${h}" rx="5" fill="${palette.squares[0]}" stroke="${palette.border}" stroke-width="1"/>
    <rect x="${x - w + 8}" y="${y + 7}" width="8" height="8" rx="2" fill="${palette.squares[2]}"/>
    <text x="${x - w + 21}" y="${y + 15}" font-family="'JetBrains Mono',monospace" font-size="10.2" font-weight="500" fill="${palette.secondary}">Sample data</text>
  </g>`;
}

export function cardHeaderCorners(width, height, palette) {
  // Subtle 2x2 pixel corner marks matching the square-grid aesthetic
  const s = 4;
  const g = 2;
  const o = 12;
  return `<g opacity="0.55" aria-hidden="true">
    <rect x="${o}" y="${o}" width="${s}" height="${s}" rx="1" fill="${palette.squares[1]}"/>
    <rect x="${o + s + g}" y="${o}" width="${s}" height="${s}" rx="1" fill="${palette.squares[0]}"/>
    <rect x="${o}" y="${o + s + g}" width="${s}" height="${s}" rx="1" fill="${palette.squares[0]}"/>
    <rect x="${width - o - s}" y="${height - o - s}" width="${s}" height="${s}" rx="1" fill="${palette.squares[2]}"/>
    <rect x="${width - o - 2 * s - g}" y="${height - o - s}" width="${s}" height="${s}" rx="1" fill="${palette.squares[1]}"/>
    <rect x="${width - o - s}" y="${height - o - 2 * s - g}" width="${s}" height="${s}" rx="1" fill="${palette.squares[1]}"/>
  </g>`;
}

export function wrapSvg({ width, height, title, fontCss, css, palette, body }) {
  const reducedMotion = `@media (prefers-reduced-motion: reduce){*,*::before,*::after{animation:none!important;transition:none!important;}}`;
  const baseStyle = `text{font-family:'JetBrains Mono',monospace;}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(title)}">
  <title>${escapeXml(title)}</title>
  <style>${fontCss}${baseStyle}${css}${reducedMotion}</style>
  <rect x="0.75" y="0.75" width="${width - 1.5}" height="${height - 1.5}" rx="14" fill="${palette.card}" stroke="${palette.border}" stroke-width="1.5"/>
  ${body}
</svg>\n`;
}
