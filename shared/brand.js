// Consistent 1.75px stroke UI icons and dynamic toolbar icon canvas renderer.

const STATUS_COLORS = {
  direct: { fill: '#167940', accent: '#167940' },
  system: { fill: '#6e6e73', accent: '#6e6e73' },
  auto: { fill: '#0066cc', accent: '#0066cc' },
  proxy: { fill: '#0066cc', accent: '#0066cc' },
  pac: { fill: '#743ae6', accent: '#743ae6' },
  reject: { fill: '#c82626', accent: '#c82626' },
  failed: { fill: '#d97706', accent: '#d97706' },
  conflict: { fill: '#c82626', accent: '#c82626' },
};

const ACCENT_HEX = [
  '#0066cc', // 0 Azure
  '#3f51dc', // 1 Indigo
  '#743ae6', // 2 Purple
  '#be185d', // 3 Rose
  '#a64d08', // 4 Amber
  '#3a3a40', // 5 Graphite
];

export function accentColorHex(index = 0) {
  const idx = Number.isInteger(index) ? Math.max(0, Math.min(ACCENT_HEX.length - 1, index)) : 0;
  return ACCENT_HEX[idx];
}

/**
 * Draws the minimal cat silhouette + status indicator onto a Canvas2D context
 * for chrome.action.setIcon, reflecting proxy/site routing status directly on the toolbar icon.
 * status: 'direct' | 'system' | 'auto' | 'proxy' | 'pac' | 'reject' | 'failed' | 'conflict'
 */
export function drawToolbarIcon(ctx, size, status = 'system', colorOverride = null) {
  if (!ctx) return;
  const basePalette = STATUS_COLORS[status] || STATUS_COLORS.system;
  const palette = colorOverride
    ? { fill: colorOverride, accent: colorOverride }
    : basePalette;
  const s = size / 32;
  ctx.clearRect(0, 0, size, size);

  ctx.save();
  ctx.scale(s, s);

  // Silhouette (ears + head)
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = palette.fill;
  ctx.lineWidth = 2.6;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  ctx.beginPath();
  ctx.moveTo(7.5, 24.5);
  ctx.quadraticCurveTo(5.5, 17.5, 7.5, 13.0);
  ctx.lineTo(8.2, 6.2);
  ctx.lineTo(12.6, 10.2);
  ctx.quadraticCurveTo(16.0, 9.2, 19.4, 10.2);
  ctx.lineTo(23.8, 6.2);
  ctx.lineTo(24.5, 13.0);
  ctx.quadraticCurveTo(26.5, 17.5, 24.5, 24.5);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Eyes (resting for system, X for reject/failed/conflict, alert dots for active proxy/direct)
  ctx.fillStyle = palette.fill;
  ctx.strokeStyle = palette.fill;
  if (status === 'system') {
    ctx.lineWidth = 1.9;
    ctx.beginPath();
    ctx.moveTo(10.8, 17.2);
    ctx.quadraticCurveTo(12.4, 18.8, 14.0, 17.2);
    ctx.moveTo(18.0, 17.2);
    ctx.quadraticCurveTo(19.6, 18.8, 21.2, 17.2);
    ctx.stroke();
  } else if (status === 'reject' || status === 'failed' || status === 'conflict') {
    ctx.lineWidth = 2.0;
    ctx.beginPath();
    ctx.moveTo(11.0, 15.6);
    ctx.lineTo(13.8, 18.4);
    ctx.moveTo(13.8, 15.6);
    ctx.lineTo(11.0, 18.4);
    ctx.moveTo(18.2, 15.6);
    ctx.lineTo(21.0, 18.4);
    ctx.moveTo(21.0, 15.6);
    ctx.lineTo(18.2, 18.4);
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.arc(12.4, 16.8, 1.8, 0, Math.PI * 2);
    ctx.arc(19.6, 16.8, 1.8, 0, Math.PI * 2);
    ctx.fill();
  }

  // Status bar at bottom
  ctx.fillStyle = palette.accent;
  ctx.beginPath();
  ctx.roundRect(5.5, 24.5, 21.0, 3.6, 1.8);
  ctx.fill();

  ctx.restore();
}

const ICONS = {
  copy:
    '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  globe:
    '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  monitor:
    '<rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/>',
  alert:
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  power: '<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.77.04"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  zap: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
  settings:
    '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
  cloudOff:
    '<path d="m2 2 20 20"/><path d="M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193"/><path d="M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10 5.07"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  trash:
    '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
  arrowUp: '<path d="m18 15-6-6-6 6"/>',
  arrowDown: '<path d="m6 9 6 6 6-6"/>',
  download:
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
  upload:
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>',
  refresh:
    '<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>',
  sliders:
    '<line x1="4" x2="4" y1="21" y2="14"/><line x1="4" x2="4" y1="10" y2="3"/><line x1="12" x2="12" y1="21" y2="12"/><line x1="12" x2="12" y1="8" y2="3"/><line x1="20" x2="20" y1="21" y2="16"/><line x1="20" x2="20" y1="12" y2="3"/><line x1="2" x2="6" y1="14" y2="14"/><line x1="10" x2="14" y1="8" y2="8"/><line x1="18" x2="22" y1="16" y2="16"/>',
  layers:
    '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
  server:
    '<rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/>',
};

export function icon(name, className = 'icon') {
  const body = ICONS[name] || '';
  return `<svg class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}
