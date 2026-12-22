import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { renderIcon } from './lib/icons.mjs';
import { textToMatrix } from './lib/pixel-font.mjs';
import { buildSampleData, computeStreaks, mulberry32 } from './lib/sample-data.mjs';
import {
  buildEmbeddedFontCss,
  cardHeaderCorners,
  escapeXml,
  formatRange,
  sampleBadge,
  shortHash,
  wrapSvg,
  wrapText,
} from './lib/svg.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(__dirname);
const CONFIG_PATH = join(__dirname, 'config.json');
const DATA_PATH = join(__dirname, 'data', 'github.json');
const CARDS_DIR = join(__dirname, 'cards');

const config = JSON.parse(await readFile(CONFIG_PATH, 'utf8'));

let data;
if (existsSync(DATA_PATH)) {
  data = JSON.parse(await readFile(DATA_PATH, 'utf8'));
  data.isSample = false;
  console.log(`Loaded fetched GitHub data (${data.fetchedAt || 'local file'}).`);
} else {
  data = buildSampleData(config.github.username);
  console.log('No profile/data/github.json found; using clearly labeled sample data.');
}

const streakInfo = computeStreaks(data.calendar);
await mkdir(CARDS_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Portrait extraction: 40x40 grid of rounded squares in 7 accent shades
// Plain background becomes empty squares; light/dark polarity flips shades.
// ---------------------------------------------------------------------------
async function extractPortraitGrid(photoRelPath, cropCfg, gridSize = 40) {
  const fullPath = join(ROOT, photoRelPath);
  const meta = await sharp(fullPath).metadata();
  const imgW = meta.width ?? 100;
  const imgH = meta.height ?? 100;

  let left = cropCfg?.left ?? Math.floor(imgW * 0.1);
  let top = cropCfg?.top ?? Math.floor(imgH * 0.02);
  let size = cropCfg?.size ?? Math.floor(Math.min(imgW, imgH) * 0.72);
  size = Math.min(size, imgW, imgH);
  left = Math.max(0, Math.min(left, imgW - size));
  top = Math.max(0, Math.min(top, imgH - size));

  const { data: raw, info } = await sharp(fullPath)
    .extract({ left, top, width: size, height: size })
    .resize(gridSize, gridSize, { fit: 'cover' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const cells = [];
  for (let y = 0; y < gridSize; y++) {
    for (let x = 0; x < gridSize; x++) {
      const i = (y * gridSize + x) * info.channels;
      const r = raw[i];
      const g = raw[i + 1];
      const b = raw[i + 2];
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      cells.push({ x, y, r, g, b, lum });
    }
  }

  // Estimate plain background color from top corners and upper side margins
  const bgSamples = [];
  for (const c of cells) {
    const inTopBand = c.y <= 5 && (c.x <= 6 || c.x >= gridSize - 7);
    const inSideUpper = c.y <= 22 && (c.x <= 2 || c.x >= gridSize - 3);
    if (inTopBand || inSideUpper) bgSamples.push(c);
  }
  const bgR = bgSamples.reduce((s, c) => s + c.r, 0) / Math.max(1, bgSamples.length);
  const bgG = bgSamples.reduce((s, c) => s + c.g, 0) / Math.max(1, bgSamples.length);
  const bgB = bgSamples.reduce((s, c) => s + c.b, 0) / Math.max(1, bgSamples.length);

  const colorDist = (c) =>
    Math.sqrt((c.r - bgR) ** 2 + (c.g - bgG) ** 2 + (c.b - bgB) ** 2);

  // Flood-fill background from the outer top/left/right edges so interior skin tones stay solid
  const isBg = new Array(gridSize * gridSize).fill(false);
  const visited = new Array(gridSize * gridSize).fill(false);
  const queue = [];
  const threshold = 54;

  const pushIfBg = (x, y) => {
    if (x < 0 || y < 0 || x >= gridSize || y >= gridSize) return;
    const idx = y * gridSize + x;
    if (visited[idx]) return;
    visited[idx] = true;
    const c = cells[idx];
    // Protect center head/face zone from aggressive flood fill
    const dx = (x - gridSize * 0.48) / (gridSize * 0.34);
    const dy = (y - gridSize * 0.48) / (gridSize * 0.42);
    const inFaceEllipse = dx * dx + dy * dy < 0.72;
    if (!inFaceEllipse && colorDist(c) < threshold) {
      isBg[idx] = true;
      queue.push([x, y]);
    }
  };

  for (let x = 0; x < gridSize; x++) {
    pushIfBg(x, 0);
  }
  for (let y = 0; y < gridSize; y++) {
    pushIfBg(0, y);
    pushIfBg(gridSize - 1, y);
  }
  while (queue.length) {
    const [x, y] = queue.shift();
    pushIfBg(x + 1, y);
    pushIfBg(x - 1, y);
    pushIfBg(x, y + 1);
    pushIfBg(x, y - 1);
  }

  // Softly fade corners (squircle mask) + compute contrast-stretched luminance on foreground
  const fgLums = cells
    .filter((_, idx) => !isBg[idx])
    .map((c) => c.lum)
    .sort((a, b) => a - b);
  const minLum = fgLums[Math.floor(fgLums.length * 0.04)] ?? 0;
  const maxLum = fgLums[Math.floor(fgLums.length * 0.96)] ?? 255;
  const span = Math.max(1, maxLum - minLum);

  return cells.map((c, idx) => {
    if (isBg[idx]) {
      return { x: c.x, y: c.y, bg: true, level: 0 };
    }
    const norm = Math.max(0, Math.min(1, (c.lum - minLum) / span));
    // Gentle S-curve for facial clarity (glasses, eyes, brows, beard, highlights)
    const contrast = Math.pow(norm, 0.92);
    const level = Math.max(0, Math.min(6, Math.round(contrast * 6)));
    return { x: c.x, y: c.y, bg: false, level };
  });
}

const portraitCells = await extractPortraitGrid(
  config.profile.photo,
  config.profile.photoCrop,
  40
);

// ---------------------------------------------------------------------------
// Card 1: Header (1280 x 420)
// ---------------------------------------------------------------------------
async function renderHeader(mode, palette) {
  const width = 1280;
  const height = 420;
  const isDark = mode === 'dark';

  // Left: 40x40 portrait
  const pGrid = 40;
  const pCell = 7.4;
  const pGap = 1.6;
  const pSize = pGrid * pCell + (pGrid - 1) * pGap;
  const pX = 44;
  const pY = Math.round((height - pSize) / 2);

  const portraitRects = [];
  for (const cell of portraitCells) {
    const cx = (pX + cell.x * (pCell + pGap)).toFixed(1);
    const cy = (pY + cell.y * (pCell + pGap)).toFixed(1);
    if (cell.bg) {
      portraitRects.push(
        `<rect x="${cx}" y="${cy}" width="${pCell}" height="${pCell}" rx="1.8" fill="${palette.squares[0]}" opacity="0.45"/>`
      );
      continue;
    }
    // Flip shades between light and dark so the face always reads cleanly:
    // Light mode: dark hair/eyes -> darkest shade (6), light skin -> lightest shade (0)
    // Dark mode: dark hair/eyes -> deep shade (0/1), lit skin -> brightest shade (6)
    const shadeIdx = isDark ? cell.level : 6 - cell.level;
    const fill = palette.portraitShades[shadeIdx];
    const wave = ((cell.x + cell.y) / 78) * 1.4;
    const cls = `p${Math.round(wave * 10)}`;
    portraitRects.push(
      `<rect class="${cls}" x="${cx}" y="${cy}" width="${pCell}" height="${pCell}" rx="1.8" fill="${fill}"/>`
    );
  }

  // Group portrait animation delays into 15 buckets so CSS stays tiny
  const pDelayCss = Array.from({ length: 15 }, (_, i) => {
    const d = (i * 0.1).toFixed(2);
    return `.p${i}{animation:pPop 12s ease-in-out ${d}s infinite;transform-box:fill-box;transform-origin:center;}`;
  }).join('');

  // Right: 5x7 pixel font name on a grid of squares
  const nameCols = 43;
  const nameRows = 11;
  const nameMatrix = textToMatrix(config.profile.headerName, nameCols, nameRows);
  const nCell = 15.2;
  const nGap = 3.2;
  const gridW = nameCols * nCell + (nameCols - 1) * nGap;
  const nX = 448;
  const nY = 66;
  const rng = mulberry32(9137);

  const nameRects = [];
  const baseFill = palette.squares[0];
  rng();

  for (let r = 0; r < nameRows; r++) {
    for (let c = 0; c < nameCols; c++) {
      const x = (nX + c * (nCell + nGap)).toFixed(1);
      const y = (nY + r * (nCell + nGap)).toFixed(1);
      const isLit = nameMatrix[r][c];
      const bucket = Math.min(21, Math.floor(c / 2));

      if (isLit) {
        nameRects.push(
          `<rect class="nm-${bucket}" x="${x}" y="${y}" width="${nCell}" height="${nCell}" rx="3.2" fill="${isDark ? palette.squares[4] : palette.squares[3]}"/>`
        );
      } else {
        nameRects.push(
          `<rect class="bg-${(r * 7 + c * 3) % 4}" x="${x}" y="${y}" width="${nCell}" height="${nCell}" rx="3" fill="${baseFill}" opacity="0.45"/>`
        );
      }
    }
  }

  // Name sweep light overlay clipped to the pixel grid
  const sweepClipId = `name-grid-clip-${mode}`;
  const sweepGradId = `name-sweep-${mode}`;
  const gridH = nameRows * nCell + (nameRows - 1) * nGap;

  // CSS keyframes: resting state (0%..62%) is the finished readable name!
  // 66%..76%: softens into contribution graph, 78%..92%: lights up left-to-right, 93%..100%: hold + soft sweep
  const litCss = Array.from({ length: 22 }, (_, i) => {
    const delay = (i * 0.065).toFixed(3);
    return `.nm-${i}{animation:nmReveal 12s ease-in-out ${delay}s infinite;transform-box:fill-box;transform-origin:center;}`;
  }).join('');

  const role = config.profile.role;
  const location = config.profile.location;
  const fullName = config.profile.fullName;
  const handle = `@${config.github.username}`;
  const roleLines = wrapText(role, 54, 2);

  const fontText = `${config.profile.headerName}${fullName}${handle}${roleLines.join('')}${location}HEADMAIN`;
  const fontCss = await buildEmbeddedFontCss(ROOT, fontText, [400, 500, 700]);

  const pinIcon = `<svg x="${nX}" y="${350}" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 1 1 13 0c0 5.4-6.5 11-6.5 11Z" fill="none" stroke="${palette.squares[3]}" stroke-width="2" stroke-linejoin="round"/>
    <circle cx="12" cy="10" r="2.3" fill="${palette.squares[3]}"/>
  </svg>`;

  const css = `
    ${pDelayCss}
    @keyframes pPop{
      0%,64%,100%{opacity:1;transform:scale(1);}
      71%,76%{opacity:0.18;transform:scale(0.65);}
      85%{opacity:1;transform:scale(1.06);}
    }
    ${litCss}
    @keyframes nmReveal{
      0%,60%,100%{opacity:1;fill:${isDark ? palette.squares[4] : palette.squares[3]};transform:scale(1);}
      68%,74%{opacity:0.28;fill:${palette.squares[1]};transform:scale(0.76);}
      81%{opacity:1;fill:${isDark ? '#FFFFFF' : palette.squares[4]};transform:scale(1.08);}
      86%{opacity:1;fill:${isDark ? palette.squares[4] : palette.squares[3]};transform:scale(1);}
    }
    .bg-0{animation:bgFlickerA 12s ease-in-out 0.00s infinite;}
    .bg-1{animation:bgFlickerB 12s ease-in-out 0.14s infinite;}
    .bg-2{animation:bgFlickerA 12s ease-in-out 0.28s infinite;}
    .bg-3{animation:bgFlickerC 12s ease-in-out 0.08s infinite;}
    @keyframes bgFlickerA{
      0%,60%,100%{opacity:0.42;fill:${palette.squares[0]};}
      67%{opacity:0.95;fill:${palette.squares[2]};}
      74%{opacity:0.65;fill:${palette.squares[1]};}
      84%{opacity:0.42;fill:${palette.squares[0]};}
    }
    @keyframes bgFlickerB{
      0%,60%,100%{opacity:0.32;fill:${palette.squares[0]};}
      67%{opacity:0.9;fill:${palette.squares[1]};}
      74%{opacity:0.85;fill:${palette.squares[3]};}
      84%{opacity:0.32;fill:${palette.squares[0]};}
    }
    @keyframes bgFlickerC{
      0%,60%,100%{opacity:0.5;fill:${palette.squares[0]};}
      67%{opacity:0.6;fill:${palette.squares[0]};}
      74%{opacity:0.95;fill:${palette.squares[2]};}
      84%{opacity:0.5;fill:${palette.squares[0]};}
    }
    .sweep{animation:sweepMove 12s ease-in-out infinite;}
    @keyframes sweepMove{
      0%,36%{transform:translateX(-280px);opacity:0;}
      42%{opacity:0.52;}
      56%{transform:translateX(${Math.round(gridW + 240)}px);opacity:0;}
      57%,100%{transform:translateX(-280px);opacity:0;}
    }
    .caret{animation:blink 1.2s steps(1,end) infinite;}
    @keyframes blink{0%,49%{opacity:1;}50%,100%{opacity:0;}}
  `;

  const roleMarkup = roleLines
    .map(
      (line, idx) =>
        `<text x="${nX}" y="${308 + idx * 24}" font-size="16.5" font-weight="500" fill="${palette.text}">${escapeXml(line)}</text>`
    )
    .join('');

  // Randomize initial background color tint for random contribution graph vibe using static CSS layer?
  // Already handled via bgFlicker animation!
  const body = `
    <defs>
      <clipPath id="${sweepClipId}">
        <rect x="${nX}" y="${nY}" width="${gridW.toFixed(1)}" height="${gridH.toFixed(1)}" rx="6"/>
      </clipPath>
      <linearGradient id="${sweepGradId}" x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="${isDark ? '#FFFFFF' : '#FFF7F4'}" stop-opacity="0"/>
        <stop offset="50%" stop-color="${isDark ? '#FFFFFF' : '#FFF7F4'}" stop-opacity="0.72"/>
        <stop offset="100%" stop-color="${isDark ? '#FFFFFF' : '#FFF7F4'}" stop-opacity="0"/>
      </linearGradient>
    </defs>
    ${cardHeaderCorners(width, height, palette)}
    <rect x="${pX - 10}" y="${pY - 10}" width="${(pSize + 20).toFixed(1)}" height="${(pSize + 20).toFixed(1)}" rx="12" fill="${palette.card}" stroke="${palette.border}" stroke-width="1.2"/>
    <g aria-label="Pixel portrait">${portraitRects.join('')}</g>
    <g aria-label="${escapeXml(config.profile.headerName)}">${nameRects.join('')}</g>
    <g clip-path="url(#${sweepClipId})" aria-hidden="true">
      <g transform="translate(${nX} ${nY - 20}) skewX(-20)">
        <rect class="sweep" x="0" y="0" width="160" height="${(gridH + 40).toFixed(1)}" fill="url(#${sweepGradId})" opacity="0"/>
      </g>
    </g>
    <line x1="${nX}" y1="280" x2="${nX + gridW}" y2="280" stroke="${palette.border}" stroke-width="1.2"/>
    ${roleMarkup}
    ${pinIcon}
    <text x="${nX + 24}" y="363" font-size="14" font-weight="500" fill="${palette.secondary}">${escapeXml(location)}  ·  ${escapeXml(fullName)}  ·  ${escapeXml(handle)}</text>
    <rect class="caret" x="${nX + gridW - 10}" y="351" width="9" height="14" rx="2" fill="${palette.squares[3]}"/>
  `;

  return wrapSvg({
    width,
    height,
    title: `${fullName} — GitHub Profile Header`,
    fontCss,
    css,
    palette,
    body,
  });
}

// ---------------------------------------------------------------------------
// Card 2: About (git log --graph panel)
// ---------------------------------------------------------------------------
async function renderAbout(mode, palette) {
  const width = 1280;
  const entries = config.about ?? [];
  const rowH = 54;
  const startY = 88;
  const height = startY + entries.length * rowH + 26;
  const lineX = 56;
  const lineEndY = startY + (entries.length - 1) * rowH + 14;
  const lineLen = Math.max(10, lineEndY - (startY + 14));

  const itemsText = entries
    .map((e) => `${shortHash(e.message)}${e.message}${e.date}(HEAD -> ${config.profile.branch})`)
    .join('');
  const fontCss = await buildEmbeddedFontCss(
    ROOT,
    `ABOUT$ git log --graph --oneline${itemsText}`,
    [400, 500, 700]
  );

  const branchLabel = config.profile.branch || 'main';
  const rowsMarkup = entries
    .map((entry, idx) => {
      const cy = startY + idx * rowH + 14;
      const hash = shortHash(entry.message);
      const isHead = Boolean(entry.head || idx === 0);
      const nodeFill = isHead ? palette.squares[3] : palette.squares[2];
      const msgX = isHead ? 318 : 180;
      const headTag = isHead
        ? `<g>
            <rect x="180" y="${cy - 11}" width="124" height="22" rx="5" fill="${palette.squares[0]}" stroke="${palette.squares[3]}" stroke-width="1"/>
            <text x="242" y="${cy + 4}" text-anchor="middle" font-size="11" font-weight="700" fill="${palette.squares[mode === 'dark' ? 4 : 3]}">(HEAD -&gt; ${escapeXml(branchLabel)})</text>
          </g>`
        : '';

      return `<g class="ab-${idx}">
        <rect x="${lineX - 7}" y="${cy - 7}" width="14" height="14" rx="3.5" fill="${nodeFill}" stroke="${palette.card}" stroke-width="2"/>
        <text x="88" y="${cy + 5}" font-size="14" font-weight="700" fill="${palette.squares[mode === 'dark' ? 4 : 3]}">${hash}</text>
        ${headTag}
        <text x="${msgX}" y="${cy + 5}" font-size="14.5" font-weight="500" fill="${palette.text}">${escapeXml(entry.message)}</text>
        <text x="${width - 44}" y="${cy + 5}" text-anchor="end" font-size="13" font-weight="400" fill="${palette.secondary}">${escapeXml(entry.date)}</text>
      </g>`;
    })
    .join('');

  const rowCss = entries
    .map(
      (_, idx) =>
        `.ab-${idx}{animation:abRow 12s ease-in-out ${(idx * 0.22).toFixed(2)}s infinite;transform-box:fill-box;transform-origin:left center;}`
    )
    .join('');

  const css = `
    .branch-line{stroke-dasharray:${lineLen};stroke-dashoffset:0;animation:drawLine 12s ease-in-out infinite;}
    @keyframes drawLine{
      0%,62%,100%{stroke-dashoffset:0;opacity:1;}
      70%,75%{stroke-dashoffset:${lineLen};opacity:0.25;}
      90%{stroke-dashoffset:0;opacity:1;}
    }
    ${rowCss}
    @keyframes abRow{
      0%,62%,100%{opacity:1;transform:translateX(0);}
      70%,75%{opacity:0;transform:translateX(-10px);}
      85%{opacity:1;transform:translateX(0);}
    }
  `;

  const body = `
    ${cardHeaderCorners(width, height, palette)}
    <rect x="44" y="31" width="12" height="12" rx="3" fill="${palette.squares[3]}"/>
    <text x="66" y="42" font-size="14" font-weight="700" fill="${palette.text}" letter-spacing="1.2">ABOUT</text>
    <text x="138" y="42" font-size="13" font-weight="400" fill="${palette.secondary}">$ git log --graph --oneline</text>
    <line x1="44" y1="60" x2="${width - 44}" y2="60" stroke="${palette.border}" stroke-width="1"/>
    <line class="branch-line" x1="${lineX}" y1="${startY + 14}" x2="${lineX}" y2="${lineEndY}" stroke="${palette.squares[2]}" stroke-width="2.5" stroke-linecap="round"/>
    ${rowsMarkup}
  `;

  return wrapSvg({
    width,
    height,
    title: `About ${config.profile.fullName} — git log`,
    fontCss,
    css,
    palette,
    body,
  });
}

// ---------------------------------------------------------------------------
// Card 3: Stack (8 square tiles per row, flipping in one by one)
// ---------------------------------------------------------------------------
async function renderStack(mode, palette) {
  const width = 1280;
  const cols = 8;
  const items = (config.stack ?? []).slice(0, 16);
  const rows = Math.ceil(items.length / cols);
  const tileW = 136;
  const tileH = 112;
  const gapX = 15;
  const gapY = 15;
  const gridW = cols * tileW + (cols - 1) * gapX;
  const startX = Math.round((width - gridW) / 2);
  const startY = 82;
  const height = startY + rows * tileH + (rows - 1) * gapY + 34;

  const fontCss = await buildEmbeddedFontCss(
    ROOT,
    `STACK${items.length} tools & technologies${items.map((i) => i.name).join('')}`,
    [400, 500, 700]
  );

  const tilesMarkup = items
    .map((item, idx) => {
      const r = Math.floor(idx / cols);
      const c = idx % cols;
      const x = startX + c * (tileW + gapX);
      const y = startY + r * (tileH + gapY);
      const iconColor = mode === 'dark' ? palette.text : palette.text;
      const accentDot = palette.squares[(idx % 3) + 2];

      return `<g class="st-${idx}">
        <rect x="${x}" y="${y}" width="${tileW}" height="${tileH}" rx="10" fill="${palette.card}" stroke="${palette.border}" stroke-width="1.3"/>
        <rect x="${x + tileW - 18}" y="${y + 10}" width="8" height="8" rx="2" fill="${accentDot}" opacity="0.8"/>
        ${renderIcon(item.icon, x + (tileW - 36) / 2, y + 24, 36, iconColor)}
        <text x="${x + tileW / 2}" y="${y + 88}" text-anchor="middle" font-size="12.5" font-weight="500" fill="${palette.text}">${escapeXml(item.name)}</text>
      </g>`;
    })
    .join('');

  const tileCss = items
    .map(
      (_, idx) =>
        `.st-${idx}{animation:tileFlip 12s ease-in-out ${(idx * 0.085).toFixed(3)}s infinite;transform-box:fill-box;transform-origin:center;}`
    )
    .join('');

  const css = `
    ${tileCss}
    @keyframes tileFlip{
      0%,60%,100%{opacity:1;transform:scaleX(1);}
      68%,74%{opacity:0;transform:scaleX(0.05);}
      82%{opacity:1;transform:scaleX(1.03);}
      86%{opacity:1;transform:scaleX(1);}
    }
  `;

  const body = `
    ${cardHeaderCorners(width, height, palette)}
    <rect x="44" y="31" width="12" height="12" rx="3" fill="${palette.squares[3]}"/>
    <text x="66" y="42" font-size="14" font-weight="700" fill="${palette.text}" letter-spacing="1.2">STACK</text>
    <text x="138" y="42" font-size="13" font-weight="400" fill="${palette.secondary}">${items.length} tools &amp; technologies</text>
    <line x1="44" y1="60" x2="${width - 44}" y2="60" stroke="${palette.border}" stroke-width="1"/>
    ${tilesMarkup}
  `;

  return wrapSvg({
    width,
    height,
    title: `${config.profile.fullName} — Tech Stack`,
    fontCss,
    css,
    palette,
    body,
  });
}

// ---------------------------------------------------------------------------
// Card 4: Stats (half width 630 x 350, stacked block towers on log scale)
// ---------------------------------------------------------------------------
async function renderStats(mode, palette) {
  const width = 630;
  const height = 350;
  const metrics = [
    { key: 'commits', label: 'Commits', value: data.stats.commits ?? 0 },
    { key: 'pullRequests', label: 'PRs', value: data.stats.pullRequests ?? 0 },
    { key: 'issues', label: 'Issues', value: data.stats.issues ?? 0 },
    { key: 'stars', label: 'Stars', value: data.stats.stars ?? 0 },
    { key: 'repos', label: 'Repos', value: data.stats.repos ?? 0 },
  ];

  const maxLog = Math.max(1, ...metrics.map((m) => Math.log10(m.value + 1)));
  const maxBlocks = 10;
  const blockW = 64;
  const blockH = 14;
  const blockGap = 4;
  const baseLineY = 278;
  const colGap = 40;
  const totalW = metrics.length * blockW + (metrics.length - 1) * colGap;
  const startX = Math.round((width - totalW) / 2);

  const fontText =
    `STATS${data.stats.followers ?? 0} followersSample data` +
    metrics.map((m) => `${m.label}${m.value}`).join('');
  const fontCss = await buildEmbeddedFontCss(ROOT, fontText, [400, 500, 700]);

  const towers = [];
  const blockAnims = [];

  metrics.forEach((m, colIdx) => {
    const x = startX + colIdx * (blockW + colGap);
    const blockCount =
      m.value <= 0
        ? 0
        : Math.max(1, Math.min(maxBlocks, Math.round((Math.log10(m.value + 1) / maxLog) * maxBlocks)));

    // Faint ghost track so empty space reads as a 10-slot column
    for (let b = 0; b < maxBlocks; b++) {
      const y = baseLineY - (b + 1) * blockH - b * blockGap;
      towers.push(
        `<rect x="${x}" y="${y}" width="${blockW}" height="${blockH}" rx="3" fill="${palette.squares[0]}" opacity="0.38"/>`
      );
    }

    for (let b = 0; b < blockCount; b++) {
      const y = baseLineY - (b + 1) * blockH - b * blockGap;
      const colorIdx = b >= 7 ? 4 : b >= 4 ? 3 : b >= 2 ? 2 : 1;
      const delay = (colIdx * 0.16 + b * 0.065).toFixed(3);
      const cls = `sb-${colIdx}-${b}`;
      blockAnims.push(
        `.${cls}{animation:dropBlock 12s cubic-bezier(0.22,1,0.36,1) ${delay}s infinite;}`
      );
      towers.push(
        `<rect class="${cls}" x="${x}" y="${y}" width="${blockW}" height="${blockH}" rx="3" fill="${palette.squares[colorIdx]}"/>`
      );
    }

    const topY = baseLineY - Math.max(1, blockCount) * (blockH + blockGap) - 10;
    const valCls = `sv-${colIdx}`;
    blockAnims.push(
      `.${valCls}{animation:valPop 12s ease-in-out ${(colIdx * 0.16 + blockCount * 0.065).toFixed(3)}s infinite;}`
    );

    towers.push(
      `<text class="${valCls}" x="${x + blockW / 2}" y="${Math.max(88, topY)}" text-anchor="middle" font-size="18" font-weight="700" fill="${palette.text}">${m.value.toLocaleString('en-US')}</text>`
    );
    towers.push(
      `<text x="${x + blockW / 2}" y="${baseLineY + 28}" text-anchor="middle" font-size="12.5" font-weight="500" fill="${palette.secondary}">${escapeXml(m.label)}</text>`
    );
  });

  const css = `
    ${blockAnims.join('')}
    @keyframes dropBlock{
      0%,60%,100%{opacity:1;transform:translateY(0);}
      68%,73%{opacity:0;transform:translateY(-26px);}
      82%{opacity:1;transform:translateY(0);}
    }
    @keyframes valPop{
      0%,60%,100%{opacity:1;transform:translateY(0);}
      68%,75%{opacity:0;transform:translateY(6px);}
      84%{opacity:1;transform:translateY(0);}
    }
  `;

  const body = `
    ${cardHeaderCorners(width, height, palette)}
    <rect x="34" y="29" width="12" height="12" rx="3" fill="${palette.squares[3]}"/>
    <text x="56" y="40" font-size="14" font-weight="700" fill="${palette.text}" letter-spacing="1.2">STATS</text>
    <text x="128" y="40" font-size="12" font-weight="400" fill="${palette.secondary}">log scale · ${data.stats.followers ?? 0} followers</text>
    ${data.isSample ? sampleBadge(width - 32, 24, palette) : ''}
    <line x1="34" y1="58" x2="${width - 34}" y2="58" stroke="${palette.border}" stroke-width="1"/>
    ${towers.join('')}
    <line x1="38" y1="${baseLineY + 4}" x2="${width - 38}" y2="${baseLineY + 4}" stroke="${palette.border}" stroke-width="1.2"/>
    <text x="${width / 2}" y="330" text-anchor="middle" font-size="11.2" font-weight="400" fill="${palette.secondary}">Tower heights use log10 scale so smaller counts stay visible</text>
  `;

  return wrapSvg({
    width,
    height,
    title: `${config.profile.fullName} — GitHub Stats`,
    fontCss,
    css,
    palette,
    body,
  });
}

// ---------------------------------------------------------------------------
// Card 5: Languages (half width 630 x 350, 10x10 grid where 1 square = 1%)
// ---------------------------------------------------------------------------
function allocateHundred(rawLangs) {
  const top = (rawLangs ?? []).filter((l) => (l.percent ?? 0) > 0).slice(0, 5);
  if (!top.length) {
    return [{ name: 'No data', percent: 100 }];
  }
  const rest = (rawLangs ?? []).slice(5).reduce((s, l) => s + (l.percent ?? 0), 0);
  const list = top.map((l) => ({ name: l.name, exact: l.percent }));
  if (rest >= 1) list.push({ name: 'Other', exact: rest });

  const sum = list.reduce((s, l) => s + l.exact, 0) || 1;
  const normalized = list.map((l) => ({
    name: l.name,
    raw: (l.exact / sum) * 100,
    floor: Math.floor((l.exact / sum) * 100),
  }));

  let assigned = normalized.reduce((s, l) => s + l.floor, 0);
  normalized
    .map((l, idx) => ({ idx, rem: l.raw - l.floor }))
    .sort((a, b) => b.rem - a.rem)
    .forEach(({ idx }) => {
      if (assigned < 100) {
        normalized[idx].floor += 1;
        assigned += 1;
      }
    });

  return normalized
    .filter((l) => l.floor > 0)
    .map((l) => ({ name: l.name, percent: l.floor }));
}

async function renderLanguages(mode, palette) {
  const width = 630;
  const height = 350;
  const langs = allocateHundred(data.languages);
  const colors = config.languagePalette?.[mode] ?? palette.squares;

  const flat = [];
  langs.forEach((lang, lIdx) => {
    const color = colors[lIdx % colors.length];
    for (let i = 0; i < lang.percent; i++) {
      flat.push({ name: lang.name, color, lIdx });
    }
  });

  const cell = 19;
  const gap = 4;
  const gridX = 40;
  const gridY = 84;

  const cellsMarkup = flat.map((sq, idx) => {
    const r = Math.floor(idx / 10);
    const c = idx % 10;
    const x = gridX + c * (cell + gap);
    const y = gridY + r * (cell + gap);
    const bucket = Math.floor(idx / 5);
    return `<rect class="lg-${bucket}" x="${x}" y="${y}" width="${cell}" height="${cell}" rx="4" fill="${sq.color}"/>`;
  });

  const legendX = 310;
  const legendStartY = 98;
  const legendMarkup = langs
    .map((lang, idx) => {
      const y = legendStartY + idx * 36;
      const color = colors[idx % colors.length];
      return `<g>
        <rect x="${legendX}" y="${y}" width="14" height="14" rx="3.5" fill="${color}"/>
        <text x="${legendX + 24}" y="${y + 12}" font-size="14" font-weight="500" fill="${palette.text}">${escapeXml(lang.name)}</text>
        <text x="${width - 42}" y="${y + 12}" text-anchor="end" font-size="14" font-weight="700" fill="${palette.secondary}">${lang.percent}%</text>
        <rect x="${legendX}" y="${y + 21}" width="${Math.max(4, Math.round((lang.percent / 100) * (width - 42 - legendX)))}" height="3.5" rx="1.75" fill="${color}" opacity="0.65"/>
      </g>`;
    })
    .join('');

  const langCss = Array.from({ length: 20 }, (_, i) => {
    const d = (i * 0.08).toFixed(2);
    return `.lg-${i}{animation:lgPop 12s ease-in-out ${d}s infinite;transform-box:fill-box;transform-origin:center;}`;
  }).join('');

  const css = `
    ${langCss}
    @keyframes lgPop{
      0%,60%,100%{opacity:1;transform:scale(1);}
      68%,73%{opacity:0.1;transform:scale(0.45);}
      82%{opacity:1;transform:scale(1.06);}
    }
  `;

  const fontText =
    `LANGUAGES1 square = 1%Sample data` +
    langs.map((l) => `${l.name}${l.percent}%`).join('');
  const fontCss = await buildEmbeddedFontCss(ROOT, fontText, [400, 500, 700]);

  const body = `
    ${cardHeaderCorners(width, height, palette)}
    <rect x="34" y="29" width="12" height="12" rx="3" fill="${palette.squares[3]}"/>
    <text x="56" y="40" font-size="14" font-weight="700" fill="${palette.text}" letter-spacing="1.2">LANGUAGES</text>
    <text x="178" y="40" font-size="12" font-weight="400" fill="${palette.secondary}">1 square = 1%</text>
    ${data.isSample ? sampleBadge(width - 32, 24, palette) : ''}
    <line x1="34" y1="58" x2="${width - 34}" y2="58" stroke="${palette.border}" stroke-width="1"/>
    <g aria-label="10 by 10 language share grid">${cellsMarkup.join('')}</g>
    ${legendMarkup}
  `;

  return wrapSvg({
    width,
    height,
    title: `${config.profile.fullName} — Languages`,
    fontCss,
    css,
    palette,
    body,
  });
}

// ---------------------------------------------------------------------------
// Card 6: Streak (full year graph + longest streak lights up day by day)
// ---------------------------------------------------------------------------
async function renderStreak(mode, palette) {
  const width = 1280;
  const height = 292;
  const weeks = (data.calendar?.weeks ?? []).slice(-53);
  const longestDates = streakInfo.longestStreakDates ?? [];
  const longestIndexMap = new Map(longestDates.map((d, i) => [d, i]));

  const cell = 13.5;
  const gap = 3.2;
  const gridX = 44;
  const gridY = 98;

  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthLabels = [];
  let lastMonth = -1;

  const dayRects = [];
  weeks.forEach((week, wIdx) => {
    const firstDay = week[0];
    if (firstDay?.date) {
      const m = new Date(firstDay.date + 'T00:00:00Z').getUTCMonth();
      if (m !== lastMonth) {
        lastMonth = m;
        monthLabels.push(
          `<text x="${(gridX + wIdx * (cell + gap)).toFixed(1)}" y="${gridY - 12}" font-size="11" font-weight="400" fill="${palette.secondary}">${monthNames[m]}</text>`
        );
      }
    }

    week.forEach((day, dIdx) => {
      const x = (gridX + wIdx * (cell + gap)).toFixed(1);
      const y = (gridY + dIdx * (cell + gap)).toFixed(1);
      const lvl = Math.max(0, Math.min(4, day.level ?? 0));
      const fill = palette.squares[lvl];
      const streakOrder = longestIndexMap.get(day.date);

      if (streakOrder !== undefined) {
        const cls = `ls-${Math.min(39, Math.floor((streakOrder / Math.max(1, longestDates.length)) * 28))}`;
        dayRects.push(
          `<rect class="${cls}" x="${x}" y="${y}" width="${cell}" height="${cell}" rx="2.8" fill="${fill}" stroke="${palette.squares[mode === 'dark' ? 4 : 3]}" stroke-width="1.2"/>`
        );
      } else {
        dayRects.push(
          `<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="2.8" fill="${fill}"/>`
        );
      }
    });
  });

  const graphW = weeks.length * (cell + gap);
  const statsX = Math.max(960, Math.round(gridX + graphW + 34));
  const statsW = width - statsX - 40;

  const totalText = streakInfo.totalContributions.toLocaleString('en-US');
  const curText = `${streakInfo.currentStreak.count} ${streakInfo.currentStreak.count === 1 ? 'day' : 'days'}`;
  const longText = `${streakInfo.longestStreak.count} ${streakInfo.longestStreak.count === 1 ? 'day' : 'days'}`;
  const curRange = formatRange(streakInfo.currentStreak.start, streakInfo.currentStreak.end);
  const longRange = formatRange(streakInfo.longestStreak.start, streakInfo.longestStreak.end);

  const fontText =
    `STREAKcontribution calendarLessMoreSample dataTotal contributionsCurrent streakLongest streak` +
    `${totalText}${curText}${longText}${curRange}${longRange}${monthNames.join('')}past year`;
  const fontCss = await buildEmbeddedFontCss(ROOT, fontText, [400, 500, 700]);

  const streakCss = Array.from({ length: 28 }, (_, i) => {
    const d = (i * 0.08).toFixed(2);
    return `.ls-${i}{animation:lsGlow 12s ease-in-out ${d}s infinite;transform-box:fill-box;transform-origin:center;}`;
  }).join('');

  const css = `
    ${streakCss}
    @keyframes lsGlow{
      0%,55%,100%{opacity:1;fill:${palette.squares[mode === 'dark' ? 4 : 3]};transform:scale(1);}
      64%,70%{opacity:0.35;fill:${palette.squares[1]};transform:scale(0.84);}
      76%{opacity:1;fill:${mode === 'dark' ? '#FFFFFF' : palette.squares[4]};transform:scale(1.12);}
      82%{opacity:1;fill:${palette.squares[mode === 'dark' ? 4 : 3]};transform:scale(1);}
    }
  `;

  const legendY = gridY + 7 * (cell + gap) + 18;
  const legendSquares = palette.squares
    .map(
      (c, i) =>
        `<rect x="${gridX + 42 + i * 16}" y="${legendY}" width="12" height="12" rx="2.5" fill="${c}"/>`
    )
    .join('');

  const statPanels = [
    { label: 'Total contributions', value: totalText, sub: 'past year', y: 80 },
    { label: 'Current streak', value: curText, sub: curRange, y: 146 },
    { label: 'Longest streak', value: longText, sub: longRange, y: 212, highlight: true },
  ]
    .map(
      (p) => `<g>
        <rect x="${statsX}" y="${p.y}" width="${statsW}" height="56" rx="9" fill="${palette.card}" stroke="${p.highlight ? palette.squares[3] : palette.border}" stroke-width="${p.highlight ? 1.5 : 1.1}"/>
        <text x="${statsX + 14}" y="${p.y + 20}" font-size="11" font-weight="500" fill="${palette.secondary}">${escapeXml(p.label)}</text>
        <text x="${statsX + 14}" y="${p.y + 42}" font-size="18" font-weight="700" fill="${p.highlight ? palette.squares[mode === 'dark' ? 4 : 3] : palette.text}">${escapeXml(p.value)}</text>
        <text x="${statsX + statsW - 14}" y="${p.y + 41}" text-anchor="end" font-size="10.5" font-weight="400" fill="${palette.secondary}">${escapeXml(p.sub)}</text>
      </g>`
    )
    .join('');

  const body = `
    ${cardHeaderCorners(width, height, palette)}
    <rect x="44" y="31" width="12" height="12" rx="3" fill="${palette.squares[3]}"/>
    <text x="66" y="42" font-size="14" font-weight="700" fill="${palette.text}" letter-spacing="1.2">STREAK</text>
    <text x="148" y="42" font-size="13" font-weight="400" fill="${palette.secondary}">contribution calendar</text>
    ${data.isSample ? sampleBadge(width - 42, 26, palette) : ''}
    <line x1="44" y1="60" x2="${width - 44}" y2="60" stroke="${palette.border}" stroke-width="1"/>
    ${monthLabels.join('')}
    <g aria-label="Full year contribution graph">${dayRects.join('')}</g>
    <text x="${gridX}" y="${legendY + 10}" font-size="11" fill="${palette.secondary}">Less</text>
    ${legendSquares}
    <text x="${gridX + 128}" y="${legendY + 10}" font-size="11" fill="${palette.secondary}">More</text>
    <rect x="${gridX + 186}" y="${legendY}" width="12" height="12" rx="2.5" fill="${palette.squares[mode === 'dark' ? 4 : 3]}" stroke="${palette.squares[3]}" stroke-width="1.2"/>
    <text x="${gridX + 205}" y="${legendY + 10}" font-size="11" fill="${palette.secondary}">Longest streak</text>
    ${statPanels}
  `;

  return wrapSvg({
    width,
    height,
    title: `${config.profile.fullName} — Contribution Streak`,
    fontCss,
    css,
    palette,
    body,
  });
}

// ---------------------------------------------------------------------------
// Card 7a: Projects Heading (1280 x 82)
// ---------------------------------------------------------------------------
async function renderProjectsHeading(mode, palette) {
  const width = 1280;
  const height = 82;
  const count = (config.projects ?? []).length;
  const squares = Array.from({ length: 8 }, (_, i) => {
    const fill = palette.squares[i % 5];
    return `<rect class="ph-${i}" x="${width - 44 - (8 - i) * 14}" y="34" width="10" height="10" rx="2.5" fill="${fill}"/>`;
  }).join('');

  const css = `
    ${Array.from({ length: 8 }, (_, i) => `.ph-${i}{animation:phPulse 12s ease-in-out ${(i * 0.14).toFixed(2)}s infinite;}`).join('')}
    @keyframes phPulse{
      0%,62%,100%{opacity:1;}
      70%{opacity:0.2;}
      82%{opacity:1;}
    }
  `;

  const fontCss = await buildEmbeddedFontCss(
    ROOT,
    `PROJECTS${count} selected repositories`,
    [400, 700]
  );

  const body = `
    <rect x="44" y="34" width="12" height="12" rx="3" fill="${palette.squares[3]}"/>
    <text x="66" y="45" font-size="14" font-weight="700" fill="${palette.text}" letter-spacing="1.2">PROJECTS</text>
    <text x="174" y="45" font-size="13" font-weight="400" fill="${palette.secondary}">${count} selected repositories</text>
    ${squares}
  `;

  return wrapSvg({
    width,
    height,
    title: `${config.profile.fullName} — Projects`,
    fontCss,
    css,
    palette,
    body,
  });
}

// ---------------------------------------------------------------------------
// Card 7b: Individual Project Card (half width 630 x 216)
// ---------------------------------------------------------------------------
async function renderProjectCard(project, idx, mode, palette) {
  const width = 630;
  const height = 216;
  const descLines = wrapText(project.description, 58, 2);
  const tags = (project.tags ?? []).slice(0, 3);

  const repoIcon = `<svg x="32" y="28" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M5 4.5A2.5 2.5 0 0 1 7.5 2H19v16H7.5A2.5 2.5 0 0 0 5 20.5v-16Z" fill="none" stroke="${palette.squares[3]}" stroke-width="1.9" stroke-linejoin="round"/>
    <path d="M5 18.5A2.5 2.5 0 0 1 7.5 16H19v4H7.5A2.5 2.5 0 0 1 5 18.5Z" fill="none" stroke="${palette.squares[3]}" stroke-width="1.7"/>
  </svg>`;

  let tagX = 32;
  const tagMarkup = tags
    .map((tag) => {
      const w = Math.max(54, tag.length * 7.8 + 20);
      const node = `<g>
        <rect x="${tagX}" y="132" width="${w.toFixed(1)}" height="24" rx="5" fill="${palette.squares[0]}" stroke="${palette.border}" stroke-width="1"/>
        <text x="${(tagX + w / 2).toFixed(1)}" y="148" text-anchor="middle" font-size="11.2" font-weight="500" fill="${palette.secondary}">${escapeXml(tag)}</text>
      </g>`;
      tagX += w + 8;
      return node;
    })
    .join('');

  const barSquares = Array.from({ length: 12 }, (_, i) => {
    const x = width - 32 - (12 - i) * 11;
    const fill = palette.squares[i % 5 === 0 ? 1 : (i + idx) % 4 + 1];
    return `<rect class="pr-${i}" x="${x}" y="180" width="8" height="8" rx="2" fill="${fill}"/>`;
  }).join('');

  const css = `
    ${Array.from({ length: 12 }, (_, i) => `.pr-${i}{animation:prWave 12s ease-in-out ${(idx * 0.2 + i * 0.08).toFixed(2)}s infinite;}`).join('')}
    @keyframes prWave{
      0%,64%,100%{opacity:1;}
      72%{opacity:0.18;}
      84%{opacity:1;}
    }
  `;

  const fontText = `${project.name}${descLines.join('')}${project.language}${tags.join('')}↗`;
  const fontCss = await buildEmbeddedFontCss(ROOT, fontText, [400, 500, 700]);

  const descMarkup = descLines
    .map(
      (line, i) =>
        `<text x="32" y="${84 + i * 22}" font-size="13.5" font-weight="400" fill="${palette.secondary}">${escapeXml(line)}</text>`
    )
    .join('');

  const body = `
    ${cardHeaderCorners(width, height, palette)}
    ${repoIcon}
    <text x="60" y="42" font-size="17" font-weight="700" fill="${palette.text}">${escapeXml(project.name)}</text>
    <text x="${width - 32}" y="42" text-anchor="end" font-size="16" font-weight="700" fill="${palette.squares[mode === 'dark' ? 4 : 3]}">↗</text>
    <line x1="32" y1="56" x2="${width - 32}" y2="56" stroke="${palette.border}" stroke-width="1"/>
    ${descMarkup}
    ${tagMarkup}
    <circle cx="38" cy="184" r="5.5" fill="${project.languageColor || palette.squares[3]}"/>
    <text x="51" y="188.5" font-size="12.5" font-weight="500" fill="${palette.text}">${escapeXml(project.language)}</text>
    ${barSquares}
  `;

  return wrapSvg({
    width,
    height,
    title: `${project.name} — ${project.description}`,
    fontCss,
    css,
    palette,
    body,
  });
}

// ---------------------------------------------------------------------------
// Card 8: Link Button Card (295 x 88)
// ---------------------------------------------------------------------------
async function renderLinkCard(link, idx, mode, palette) {
  const width = 295;
  const height = 88;
  const fontCss = await buildEmbeddedFontCss(
    ROOT,
    `${link.label}${link.handle}↗`,
    [400, 500, 700]
  );

  const dots = Array.from({ length: 3 }, (_, i) => {
    const fill = palette.squares[i + 2];
    return `<rect class="lk-${i}" x="${width - 22 - (2 - i) * 9}" y="16" width="6" height="6" rx="1.5" fill="${fill}"/>`;
  }).join('');

  const css = `
    ${Array.from({ length: 3 }, (_, i) => `.lk-${i}{animation:lkBeat 12s ease-in-out ${(idx * 0.25 + i * 0.14).toFixed(2)}s infinite;}`).join('')}
    @keyframes lkBeat{
      0%,64%,100%{opacity:1;}
      72%{opacity:0.2;}
      84%{opacity:1;}
    }
  `;

  const body = `
    <rect x="20" y="20" width="48" height="48" rx="10" fill="${palette.squares[0]}" stroke="${palette.border}" stroke-width="1"/>
    ${renderIcon(link.icon, 32, 32, 24, palette.text)}
    <text x="82" y="39" font-size="15" font-weight="700" fill="${palette.text}">${escapeXml(link.label)}</text>
    <text x="82" y="60" font-size="11.2" font-weight="400" fill="${palette.secondary}">${escapeXml(link.handle)}</text>
    ${dots}
  `;

  return wrapSvg({
    width,
    height,
    title: `${link.label}: ${link.handle}`,
    fontCss,
    css,
    palette,
    body,
  });
}

// ---------------------------------------------------------------------------
// Card 9: Footer (1280 x 110)
// ---------------------------------------------------------------------------
async function renderFooter(mode, palette) {
  const width = 1280;
  const height = 110;
  const branch = config.profile.branch || 'main';
  const cmd = `$ git push origin ${branch}`;
  const doneMsg = 'Everything up-to-date';
  const fontCss = await buildEmbeddedFontCss(ROOT, `${cmd}${doneMsg}`, [400, 500, 700]);

  const count = 44;
  const sq = 16;
  const gap = 5;
  const barX = 44;
  const barY = 58;
  const barSquares = Array.from({ length: count }, (_, i) => {
    const shade = i >= 35 ? 4 : i >= 22 ? 3 : i >= 10 ? 2 : 1;
    return `<rect x="${barX + i * (sq + gap)}" y="${barY}" width="${sq}" height="${sq}" rx="3.2" fill="${palette.squares[0]}"/>
            <rect class="ft-${i}" x="${barX + i * (sq + gap)}" y="${barY}" width="${sq}" height="${sq}" rx="3.2" fill="${palette.squares[shade]}"/>`;
  }).join('');

  const barCss = Array.from({ length: count }, (_, i) => {
    const d = (i * 0.045).toFixed(3);
    return `.ft-${i}{animation:ftFill 12s ease-in-out ${d}s infinite;}`;
  }).join('');

  const css = `
    ${barCss}
    @keyframes ftFill{
      0%,60%,100%{opacity:1;}
      67%,72%{opacity:0;}
      78%{opacity:1;}
    }
    .done-msg{animation:doneFade 12s ease-in-out infinite;}
    @keyframes doneFade{
      0%,60%,100%{opacity:1;transform:translateX(0);}
      67%,78%{opacity:0;transform:translateX(-6px);}
      88%{opacity:1;transform:translateX(0);}
    }
  `;

  const statusX = barX + count * (sq + gap) + 22;
  const body = `
    <rect x="44" y="25" width="10" height="10" rx="2.5" fill="${palette.squares[3]}"/>
    <text x="64" y="35" font-size="14" font-weight="700" fill="${palette.text}">${escapeXml(cmd)}</text>
    ${barSquares}
    <text class="done-msg" x="${statusX}" y="71" font-size="14" font-weight="500" fill="${palette.squares[mode === 'dark' ? 4 : 3]}">${escapeXml(doneMsg)}</text>
    <text x="${width - 44}" y="35" text-anchor="end" font-size="12" font-weight="400" fill="${palette.secondary}">${escapeXml(config.github.username)}</text>
  `;

  return wrapSvg({
    width,
    height,
    title: `git push origin ${branch} — Everything up-to-date`,
    fontCss,
    css,
    palette,
    body,
  });
}

// ---------------------------------------------------------------------------
// Render all cards in light & dark modes
// ---------------------------------------------------------------------------
const writtenFiles = [];
async function saveCard(name, mode, svg) {
  const filename = `${name}-${mode}.svg`;
  await writeFile(join(CARDS_DIR, filename), svg, 'utf8');
  writtenFiles.push(filename);
}

for (const mode of ['light', 'dark']) {
  const palette = config.theme[mode];
  await saveCard('header', mode, await renderHeader(mode, palette));
  await saveCard('about', mode, await renderAbout(mode, palette));
  await saveCard('stack', mode, await renderStack(mode, palette));
  await saveCard('stats', mode, await renderStats(mode, palette));
  await saveCard('languages', mode, await renderLanguages(mode, palette));
  await saveCard('streak', mode, await renderStreak(mode, palette));
  await saveCard('projects-heading', mode, await renderProjectsHeading(mode, palette));

  for (let i = 0; i < (config.projects ?? []).length; i++) {
    await saveCard(
      `project-${i + 1}`,
      mode,
      await renderProjectCard(config.projects[i], i, mode, palette)
    );
  }
  for (let i = 0; i < (config.links ?? []).length; i++) {
    await saveCard(
      `link-${i + 1}`,
      mode,
      await renderLinkCard(config.links[i], i, mode, palette)
    );
  }

  await saveCard('footer', mode, await renderFooter(mode, palette));
}

// ---------------------------------------------------------------------------
// Write README.md using <picture> with prefers-color-scheme
// ---------------------------------------------------------------------------
function pictureTag(name, alt, widthAttr) {
  return `<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./profile/cards/${name}-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./profile/cards/${name}-light.svg" />
  <img alt="${escapeXml(alt)}" src="./profile/cards/${name}-light.svg" width="${widthAttr}" />
</picture>`;
}

function linkedPictureTag(url, name, alt, widthAttr) {
  return `<a href="${escapeXml(url)}">${pictureTag(name, alt, widthAttr)}</a>`;
}

const projects = config.projects ?? [];
const links = config.links ?? [];

const projectRows = [];
for (let i = 0; i < projects.length; i += 2) {
  const left = projects[i];
  const right = projects[i + 1];
  const parts = [
    linkedPictureTag(
      left.url,
      `project-${i + 1}`,
      `${left.name} — ${left.description}`,
      '49%'
    ),
  ];
  if (right) {
    parts.push(
      linkedPictureTag(
        right.url,
        `project-${i + 2}`,
        `${right.name} — ${right.description}`,
        '49%'
      )
    );
  }
  projectRows.push(`<p align="center">\n${parts.join('\n&nbsp;\n')}\n</p>`);
}

const linkButtons = links
  .map((l, i) =>
    linkedPictureTag(l.url, `link-${i + 1}`, `${l.label}: ${l.handle}`, '23%')
  )
  .join('\n&nbsp;\n');

const readme = `<!-- Auto-generated by profile/render.mjs — edit profile/config.json instead. -->
<p align="center">
${pictureTag('header', `${config.profile.fullName} — ${config.profile.role} (${config.profile.location})`, '100%')}
</p>

<p align="center">
${pictureTag('about', `About ${config.profile.fullName} — git log`, '100%')}
</p>

<p align="center">
${pictureTag('stack', `${config.profile.fullName} — tech stack`, '100%')}
</p>

<p align="center">
${pictureTag('stats', `${config.profile.fullName} — GitHub stats`, '49%')}
&nbsp;
${pictureTag('languages', `${config.profile.fullName} — programming languages`, '49%')}
</p>

<p align="center">
${pictureTag('streak', `${config.profile.fullName} — GitHub contribution streak`, '100%')}
</p>

<p align="center">
${pictureTag('projects-heading', 'Selected projects heading', '100%')}
</p>

${projectRows.join('\n\n')}

<p align="center">
${linkButtons}
</p>

<p align="center">
${pictureTag('footer', 'git push origin main — Everything up-to-date', '100%')}
</p>
`;

await writeFile(join(ROOT, 'README.md'), readme, 'utf8');
console.log(`Rendered ${writtenFiles.length} SVG cards into profile/cards/ and updated README.md.`);
