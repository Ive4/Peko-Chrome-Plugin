export const DEFAULT_EXTENSION_ID = 'jgonhmgkjekheeflnnfdkajkahhilfbl';

const MULTI_PART_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'me.uk',
  'net.uk',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'ac.cn',
  'com.hk',
  'org.hk',
  'edu.hk',
  'gov.hk',
  'com.tw',
  'org.tw',
  'edu.tw',
  'gov.tw',
  'net.tw',
  'co.jp',
  'ne.jp',
  'or.jp',
  'ac.jp',
  'go.jp',
  'ed.jp',
  'com.au',
  'net.au',
  'org.au',
  'edu.au',
  'gov.au',
  'com.sg',
  'org.sg',
  'edu.sg',
  'gov.sg',
  'com.br',
  'org.br',
  'net.br',
  'gov.br',
  'co.kr',
  'or.kr',
  'go.kr',
  'ac.kr',
  'co.in',
  'org.in',
  'net.in',
  'gov.in',
  'ac.in',
  'com.my',
  'org.my',
  'co.nz',
  'org.nz',
  'net.nz',
  'com.tr',
  'com.mx',
  'com.ru',
  'co.za',
  'co.id',
  'co.th',
  'com.vn',
  'com.ph',
  'com.ar',
  'com.co',
  'com.pe',
  'com.ua',
  'com.pl',
]);

export function isInspectableUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function canInjectOverlayUrl(rawUrl) {
  if (!isInspectableUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (host === 'chromewebstore.google.com') return false;
    if (host === 'chrome.google.com' && pathname.startsWith('/webstore')) return false;
    if (host === 'microsoftedge.microsoft.com' && pathname.startsWith('/addons')) return false;
    if (host === 'addons.opera.com') return false;
    return true;
  } catch {
    return false;
  }
}

export function resolveActionMode(
  rawUrl,
  { hasMainError = false, injectionFailed = false } = {}
) {
  // Always allow opening native popup even on chrome://newtab or non-web pages
  // so users can switch global proxy mode or open settings from any tab.
  if (!isInspectableUrl(rawUrl)) return 'popup';
  if (!canInjectOverlayUrl(rawUrl)) return 'popup';
  if (hasMainError || injectionFailed) return 'popup';
  return 'overlay';
}

export function extractHostFromUrl(rawUrl) {
  if (!isInspectableUrl(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl);
    return normalizeHost(parsed.hostname);
  } catch {
    return null;
  }
}

export function normalizeHost(rawHost) {
  if (typeof rawHost !== 'string') return null;
  let host = rawHost.trim().toLowerCase();
  if (!host) return null;
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  host = host.replace(/\.+$/, '');
  return host || null;
}

export function isIpv4Address(host) {
  if (typeof host !== 'string') return false;
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
  }
  return true;
}

export function isIpv6Address(host) {
  if (typeof host !== 'string') return false;
  const clean = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (!clean.includes(':')) return false;
  return /^[0-9a-f:.]+$/i.test(clean);
}

export function isIpAddress(host) {
  return isIpv4Address(host) || isIpv6Address(host);
}

export function extractRootDomain(rawHost) {
  const host = normalizeHost(rawHost);
  if (!host) return '';
  if (isIpAddress(host) || !host.includes('.')) {
    return host;
  }
  const labels = host.split('.').filter(Boolean);
  if (labels.length <= 2) {
    return labels.join('.');
  }
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (MULTI_PART_SUFFIXES.has(lastTwo) && labels.length >= 3) {
    return `${labels[labels.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

export function ipv4ToInt(ip) {
  if (!isIpv4Address(ip)) return null;
  const parts = ip.split('.').map(Number);
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

export function matchIpv4Cidr(ip, cidrPattern) {
  if (!isIpv4Address(ip) || typeof cidrPattern !== 'string') return false;
  const trimmed = cidrPattern.trim();
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx === -1) {
    return ip === trimmed;
  }
  const baseIp = trimmed.slice(0, slashIdx).trim();
  const prefix = Number(trimmed.slice(slashIdx + 1).trim());
  if (!isIpv4Address(baseIp) || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }
  const ipNum = ipv4ToInt(ip);
  const baseNum = ipv4ToInt(baseIp);
  if (prefix === 0) return true;
  const mask = (~0 << (32 - prefix)) >>> 0;
  return (ipNum & mask) === (baseNum & mask);
}

export function wildcardToRegExp(pattern) {
  const escaped = String(pattern || '')
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

export function matchDomainSuffix(host, domain) {
  const h = normalizeHost(host);
  const d = normalizeHost(String(domain || '').replace(/^\*\.|^\./, ''));
  if (!h || !d) return false;
  return h === d || h.endsWith(`.${d}`);
}

export function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

export function formatRelativeTime(timestamp, lang = 'zh-CN') {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) {
    return '';
  }
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (lang === 'zh-CN') {
    if (diffSec < 10) return '刚刚';
    if (diffSec < 60) return `${diffSec} 秒前`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin} 分钟前`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr} 小时前`;
    return `${Math.floor(diffHr / 24)} 天前`;
  }
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}
