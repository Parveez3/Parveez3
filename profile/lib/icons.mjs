import * as simpleIcons from 'simple-icons';

// Clean 24x24 line icons used when simple-icons does not ship a logo
const FALLBACK_LINE_ICONS = {
  linkedin: (color) =>
    `<rect x="3.2" y="3.2" width="17.6" height="17.6" rx="3.4" fill="none" stroke="${color}" stroke-width="1.9"/>` +
    `<circle cx="8" cy="8.2" r="1.2" fill="${color}"/>` +
    `<path d="M8 11v5.8M12.2 16.8V11m0 2.1c0-1.5 1.1-2.4 2.4-2.4 1.3 0 2.2.9 2.2 2.4v3.7" fill="none" stroke="${color}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>`,
  email: (color) =>
    `<rect x="2.8" y="5" width="18.4" height="14" rx="2.6" fill="none" stroke="${color}" stroke-width="1.9"/>` +
    `<path d="M3.6 6.4 12 12.9l8.4-6.5" fill="none" stroke="${color}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>`,
  reactnative: (color) =>
    `<rect x="6.5" y="2.6" width="11" height="18.8" rx="2.4" fill="none" stroke="${color}" stroke-width="1.8"/>` +
    `<circle cx="12" cy="11.2" r="1.3" fill="${color}"/>` +
    `<ellipse cx="12" cy="11.2" rx="4.2" ry="1.8" fill="none" stroke="${color}" stroke-width="1.3" transform="rotate(30 12 11.2)"/>` +
    `<ellipse cx="12" cy="11.2" rx="4.2" ry="1.8" fill="none" stroke="${color}" stroke-width="1.3" transform="rotate(-30 12 11.2)"/>` +
    `<path d="M10.4 18.2h3.2" stroke="${color}" stroke-width="1.6" stroke-linecap="round"/>`,
  globe: (color) =>
    `<circle cx="12" cy="12" r="9" fill="none" stroke="${color}" stroke-width="1.8"/>` +
    `<ellipse cx="12" cy="12" rx="4.2" ry="9" fill="none" stroke="${color}" stroke-width="1.5"/>` +
    `<path d="M3.5 9.2h17M3.5 14.8h17" fill="none" stroke="${color}" stroke-width="1.5"/>`,
  code: (color) =>
    `<path d="M8.5 7 3.5 12l5 5M15.5 7l5 5-5 5M13.5 5.5l-3 13" fill="none" stroke="${color}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>`,
};

function toExportName(slug) {
  const clean = String(slug || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!clean) return '';
  return 'si' + clean[0].toUpperCase() + clean.slice(1);
}

/**
 * Returns SVG markup (inside a 24x24 viewBox) for a simple-icons slug or fallback line icon.
 */
export function getIconMarkup(slug, color) {
  const exportName = toExportName(slug);
  const icon = exportName ? simpleIcons[exportName] : null;
  if (icon?.path) {
    return `<path d="${icon.path}" fill="${color}"/>`;
  }

  const key = String(slug || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (FALLBACK_LINE_ICONS[key]) {
    return FALLBACK_LINE_ICONS[key](color);
  }
  return FALLBACK_LINE_ICONS.code(color);
}

/**
 * Helper to create a nested <svg> icon placed at (x, y) with given pixel size.
 */
export function renderIcon(slug, x, y, size, color) {
  const inner = getIconMarkup(slug, color);
  return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`;
}
