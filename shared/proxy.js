import {
  extractHostFromUrl,
  extractRootDomain,
  isIpAddress,
  isIpv4Address,
  matchDomainSuffix,
  matchIpv4Cidr,
  normalizeHost,
  wildcardToRegExp,
} from './domain.js';

export const BUILTIN_PROFILE_IDS = {
  DIRECT: 'direct',
  SYSTEM: 'system',
  AUTO_SWITCH: 'auto_switch',
  REJECT: 'reject',
};

export const PROXY_SCHEMES = ['http', 'https', 'socks4', 'socks5'];
export const RULE_MATCH_TYPES = ['domain-suffix', 'domain', 'wildcard', 'cidr'];

export const DEFAULT_BYPASS_LIST = ['127.0.0.1', '[::1]', 'localhost', '<local>'];

export const CONFIG_SCHEMA_VERSION = 1;

export function createDefaultConfig() {
  return {
    version: CONFIG_SCHEMA_VERSION,
    activeProfileId: BUILTIN_PROFILE_IDS.SYSTEM,
    profiles: [
      {
        id: 'proxy_default',
        name: 'Proxy',
        kind: 'fixed',
        scheme: 'http',
        host: '127.0.0.1',
        port: 7890,
        username: '',
        password: '',
        bypassList: [...DEFAULT_BYPASS_LIST],
        colorIndex: 0,
      },
    ],
    autoSwitch: {
      defaultProfileId: BUILTIN_PROFILE_IDS.DIRECT,
      rules: [],
      ruleList: {
        enabled: false,
        url: '',
        format: 'autoproxy', // 'autoproxy' | 'domains'
        profileId: 'proxy_default',
        lastUpdated: 0,
      },
    },
    prefs: {
      autoReloadOnRuleChange: true,
      defaultMatchType: 'domain-suffix',
      themeOverride: 'sync', // 'sync' | 'light' | 'dark'
      accentIndex: 0, // 0..5
      languageOverride: 'sync', // 'sync' | 'zh-CN' | 'en'
      syncCredentials: true,
    },
  };
}

export function generateId(prefix = 'id') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

export function sanitizeBypassList(rawList) {
  const arr = Array.isArray(rawList)
    ? rawList
    : typeof rawList === 'string'
      ? rawList.split(/[\n,]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const clean = String(item || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function sanitizeProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim() || generateId('proxy');
  if (Object.values(BUILTIN_PROFILE_IDS).includes(id)) return null;
  const name = String(raw.name || '').trim() || 'Proxy';
  const kind = raw.kind === 'pac' ? 'pac' : 'fixed';
  const colorIndex = Number.isInteger(raw.colorIndex)
    ? Math.max(0, Math.min(5, raw.colorIndex))
    : 0;

  if (kind === 'pac') {
    return {
      id,
      name,
      kind: 'pac',
      pacUrl: String(raw.pacUrl || '').trim(),
      pacScript: String(raw.pacScript || ''),
      colorIndex,
    };
  }

  const rawScheme = String(raw.scheme || 'http').trim().toLowerCase();
  const scheme = PROXY_SCHEMES.includes(rawScheme) ? rawScheme : 'http';
  const host = String(raw.host || '127.0.0.1').trim() || '127.0.0.1';
  const rawPort = Number(raw.port);
  const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 7890;

  return {
    id,
    name,
    kind: 'fixed',
    scheme,
    host,
    port,
    username: String(raw.username || ''),
    password: String(raw.password || ''),
    bypassList: sanitizeBypassList(raw.bypassList ?? DEFAULT_BYPASS_LIST),
    colorIndex,
  };
}

export function sanitizeRule(raw, validProfileIds) {
  if (!raw || typeof raw !== 'object') return null;
  const matchType = RULE_MATCH_TYPES.includes(raw.matchType) ? raw.matchType : 'domain-suffix';
  let pattern = String(raw.pattern || '').trim();
  if (!pattern) return null;
  if (matchType === 'domain-suffix') {
    pattern = pattern.replace(/^\*\.|^\./, '').toLowerCase();
  } else if (matchType === 'domain') {
    pattern = pattern.toLowerCase();
  }
  const rawProfileId = String(raw.profileId || BUILTIN_PROFILE_IDS.DIRECT).trim();
  const profileId =
    rawProfileId === BUILTIN_PROFILE_IDS.DIRECT ||
    rawProfileId === BUILTIN_PROFILE_IDS.REJECT ||
    validProfileIds.has(rawProfileId)
      ? rawProfileId
      : BUILTIN_PROFILE_IDS.DIRECT;

  return {
    id: String(raw.id || '').trim() || generateId('rule'),
    enabled: raw.enabled !== false,
    matchType,
    pattern,
    profileId,
  };
}

export function normalizeConfig(raw) {
  const defaults = createDefaultConfig();
  if (!raw || typeof raw !== 'object') return defaults;

  const profiles = [];
  const seenProfileIds = new Set();
  if (Array.isArray(raw.profiles)) {
    for (const item of raw.profiles) {
      const clean = sanitizeProfile(item);
      if (clean && !seenProfileIds.has(clean.id)) {
        seenProfileIds.add(clean.id);
        profiles.push(clean);
      }
    }
  } else {
    for (const p of defaults.profiles) {
      seenProfileIds.add(p.id);
      profiles.push(p);
    }
  }

  const fixedProfileIds = new Set(profiles.filter((p) => p.kind === 'fixed').map((p) => p.id));
  const allCustomIds = new Set(profiles.map((p) => p.id));

  const rawActive = String(raw.activeProfileId || defaults.activeProfileId).trim();
  const validGlobalIds = new Set([
    BUILTIN_PROFILE_IDS.DIRECT,
    BUILTIN_PROFILE_IDS.SYSTEM,
    BUILTIN_PROFILE_IDS.AUTO_SWITCH,
    ...allCustomIds,
  ]);
  const activeProfileId = validGlobalIds.has(rawActive) ? rawActive : BUILTIN_PROFILE_IDS.SYSTEM;

  const rawAuto = raw.autoSwitch && typeof raw.autoSwitch === 'object' ? raw.autoSwitch : {};
  const rawDefaultProfileId = String(
    rawAuto.defaultProfileId || BUILTIN_PROFILE_IDS.DIRECT
  ).trim();
  const defaultProfileId =
    rawDefaultProfileId === BUILTIN_PROFILE_IDS.DIRECT ||
    rawDefaultProfileId === BUILTIN_PROFILE_IDS.REJECT ||
    fixedProfileIds.has(rawDefaultProfileId)
      ? rawDefaultProfileId
      : BUILTIN_PROFILE_IDS.DIRECT;

  const rules = [];
  if (Array.isArray(rawAuto.rules)) {
    for (const item of rawAuto.rules) {
      const clean = sanitizeRule(item, fixedProfileIds);
      if (clean) rules.push(clean);
    }
  }

  const rawRuleList =
    rawAuto.ruleList && typeof rawAuto.ruleList === 'object' ? rawAuto.ruleList : {};
  const rlProfileId = String(rawRuleList.profileId || '').trim();
  const defaultFirstFixed = profiles.find((p) => p.kind === 'fixed')?.id || BUILTIN_PROFILE_IDS.DIRECT;

  const rawPrefs = raw.prefs && typeof raw.prefs === 'object' ? raw.prefs : {};
  const accentIndex = Number.isInteger(rawPrefs.accentIndex)
    ? Math.max(0, Math.min(5, rawPrefs.accentIndex))
    : defaults.prefs.accentIndex;

  return {
    version: CONFIG_SCHEMA_VERSION,
    activeProfileId,
    profiles,
    autoSwitch: {
      defaultProfileId,
      rules,
      ruleList: {
        enabled: Boolean(rawRuleList.enabled),
        url: String(rawRuleList.url || '').trim(),
        format: rawRuleList.format === 'domains' ? 'domains' : 'autoproxy',
        profileId:
          rlProfileId === BUILTIN_PROFILE_IDS.DIRECT ||
          rlProfileId === BUILTIN_PROFILE_IDS.REJECT ||
          fixedProfileIds.has(rlProfileId)
            ? rlProfileId
            : defaultFirstFixed,
        lastUpdated: Number.isFinite(Number(rawRuleList.lastUpdated))
          ? Number(rawRuleList.lastUpdated)
          : 0,
      },
    },
    prefs: {
      autoReloadOnRuleChange:
        typeof rawPrefs.autoReloadOnRuleChange === 'boolean'
          ? rawPrefs.autoReloadOnRuleChange
          : defaults.prefs.autoReloadOnRuleChange,
      defaultMatchType:
        rawPrefs.defaultMatchType === 'domain' ? 'domain' : 'domain-suffix',
      themeOverride: ['sync', 'light', 'dark'].includes(rawPrefs.themeOverride)
        ? rawPrefs.themeOverride
        : 'sync',
      accentIndex,
      languageOverride: ['sync', 'zh-CN', 'en'].includes(rawPrefs.languageOverride)
        ? rawPrefs.languageOverride
        : 'sync',
      syncCredentials:
        typeof rawPrefs.syncCredentials === 'boolean'
          ? rawPrefs.syncCredentials
          : defaults.prefs.syncCredentials,
    },
  };
}

export function getProfileById(config, profileId) {
  if (!profileId || !config) return null;
  return (config.profiles || []).find((p) => p.id === profileId) || null;
}

export function getFixedProfiles(config) {
  return (config?.profiles || []).filter((p) => p.kind === 'fixed');
}

export function getDefaultFixedProfileId(config) {
  const fixed = getFixedProfiles(config);
  return fixed[0]?.id || null;
}

export function formatProxyScheme(scheme) {
  const s = String(scheme || '').trim().toLowerCase();
  switch (s) {
    case 'http':
      return 'HTTP';
    case 'https':
      return 'HTTPS';
    case 'socks4':
      return 'SOCKS4';
    case 'socks5':
      return 'SOCKS5';
    default:
      return s.toUpperCase();
  }
}

export function formatProxyEndpoint(profile) {
  if (!profile) return '';
  if (profile.kind === 'pac') {
    return profile.pacUrl ? profile.pacUrl : 'PAC Script';
  }
  const host = profile.host.includes(':') && !profile.host.startsWith('[')
    ? `[${profile.host}]`
    : profile.host;
  return `${host}:${profile.port}`;
}

export function profileToPacDirective(profileOrId, config) {
  const id = typeof profileOrId === 'string' ? profileOrId : profileOrId?.id;
  if (!id || id === BUILTIN_PROFILE_IDS.DIRECT) return 'DIRECT';
  if (id === BUILTIN_PROFILE_IDS.REJECT) return 'PROXY 127.0.0.1:0';
  const profile = typeof profileOrId === 'object' ? profileOrId : getProfileById(config, id);
  if (!profile || profile.kind !== 'fixed') return 'DIRECT';
  const host =
    profile.host.includes(':') && !profile.host.startsWith('[')
      ? `[${profile.host}]`
      : profile.host;
  const addr = `${host}:${profile.port}`;
  switch (profile.scheme) {
    case 'https':
      return `HTTPS ${addr}`;
    case 'socks5':
      return `SOCKS5 ${addr}`;
    case 'socks4':
      return `SOCKS ${addr}`;
    case 'http':
    default:
      return `PROXY ${addr}`;
  }
}

export function hostMatchesBypassList(host, bypassList) {
  const h = normalizeHost(host);
  if (!h || !Array.isArray(bypassList) || bypassList.length === 0) return false;
  for (const rawEntry of bypassList) {
    const entry = String(rawEntry || '').trim().toLowerCase();
    if (!entry) continue;
    if (entry === '<local>') {
      if (!h.includes('.') || h === 'localhost' || h === '127.0.0.1' || h === '::1') {
        return true;
      }
      continue;
    }
    const cleanEntry = entry.startsWith('[') && entry.endsWith(']') ? entry.slice(1, -1) : entry;
    if (cleanEntry === h) return true;
    if (cleanEntry.startsWith('*.') || cleanEntry.startsWith('.')) {
      if (matchDomainSuffix(h, cleanEntry)) return true;
      continue;
    }
    if (cleanEntry.includes('/') && isIpv4Address(h)) {
      if (matchIpv4Cidr(h, cleanEntry)) return true;
      continue;
    }
    if (cleanEntry.includes('*') || cleanEntry.includes('?')) {
      if (wildcardToRegExp(cleanEntry).test(h)) return true;
    }
  }
  return false;
}

export function ruleMatchesTarget(rule, url, rawHost) {
  if (!rule || rule.enabled === false) return false;
  const host = normalizeHost(rawHost) || extractHostFromUrl(url);
  if (!host) return false;
  const pattern = String(rule.pattern || '').trim();
  if (!pattern) return false;

  switch (rule.matchType) {
    case 'domain-suffix':
      return matchDomainSuffix(host, pattern);
    case 'domain':
      return host === normalizeHost(pattern);
    case 'cidr': {
      const cleanPattern = pattern.startsWith('[') && pattern.endsWith(']')
        ? pattern.slice(1, -1).toLowerCase()
        : pattern.toLowerCase();
      if (isIpv4Address(host)) {
        return matchIpv4Cidr(host, cleanPattern);
      }
      const base = cleanPattern.replace(/\/\d+$/, '');
      return host === base;
    }
    case 'wildcard': {
      const targetStr = pattern.includes('://') || pattern.includes('/') ? String(url || `http://${host}/`) : host;
      return wildcardToRegExp(pattern).test(targetStr);
    }
    default:
      return false;
  }
}

function decodeBase64Utf8(b64) {
  const clean = b64.replace(/\s+/g, '');
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(clean, 'base64').toString('utf8');
  }
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function looksLikeBase64RuleList(text) {
  if (!text || text.startsWith('[') || text.startsWith('!') || text.startsWith('#')) {
    return false;
  }
  // Plain domain/AutoProxy lists contain dots, pipes, or colons; Base64 never does.
  if (/[.|:@]/.test(text)) return false;
  const compact = text.replace(/\s+/g, '');
  if (compact.length < 16 || compact.length % 4 !== 0) return false;
  return /^[A-Za-z0-9+/]+=*$/.test(compact);
}

function extractCleanHostToken(rawToken) {
  const token = String(rawToken || '')
    .trim()
    .split(/[/?#^]/)[0]
    .replace(/:\d+$/, '');
  return normalizeHost(token);
}

export function parseRuleList(rawText, format = 'autoproxy') {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { domains: [], exceptions: [], wildcards: [] };
  }
  let text = rawText.trim();
  // AutoProxy / GFWList files are commonly 64-char line-wrapped Base64.
  if (format === 'autoproxy' && looksLikeBase64RuleList(text)) {
    try {
      const decoded = decodeBase64Utf8(text);
      if (
        decoded.includes('\n') ||
        decoded.includes('||') ||
        decoded.includes('[AutoProxy') ||
        decoded.includes('.')
      ) {
        text = decoded;
      }
    } catch {
      // Keep original text if not valid base64.
    }
  }

  // Reject obvious HTML error pages instead of parsing markup tokens as domains.
  const headSample = text.slice(0, 256).trim().toLowerCase();
  if (headSample.startsWith('<!doctype html') || headSample.startsWith('<html')) {
    return { domains: [], exceptions: [], wildcards: [] };
  }

  const domains = new Set();
  const exceptions = new Set();
  const wildcardSet = new Set();

  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (
      !line ||
      line.startsWith('!') ||
      line.startsWith('#') ||
      line.startsWith('[') ||
      line.startsWith(';') ||
      line.startsWith('@with') ||
      line.toLowerCase() === 'payload:'
    ) {
      continue;
    }

    // Handle Clash YAML list items: e.g. `- '+.google.com'` or `- DOMAIN-SUFFIX,github.com`
    if (line.startsWith('- ')) {
      line = line.slice(2).trim().replace(/^['"]|['"]$/g, '').trim();
      if (!line) continue;
    }

    // Handle Clash / Surge typed rule lines: DOMAIN-SUFFIX,foo.com / HOST-SUFFIX,foo.com / DOMAIN,bar.com
    const clashMatch = line.match(/^(?:DOMAIN-SUFFIX|DOMAIN|HOST-SUFFIX|HOST)\s*,\s*([^,\s]+)/i);
    if (clashMatch) {
      const clean = extractCleanHostToken(clashMatch[1].replace(/^\+\.|^\*\.|^\./, ''));
      if (clean && clean.includes('.') && !clean.includes('*')) {
        domains.add(clean);
      }
      continue;
    }

    // Handle v2ray/sing-box domain prefixes: domain:foo.com / full:bar.com / +.foo.com
    if (/^(?:domain|full):/i.test(line)) {
      line = line.replace(/^(?:domain|full):/i, '').trim();
    } else if (line.startsWith('+.')) {
      line = line.slice(2).trim();
    }

    // Handle SwitchyOmega `[SwitchyOmega Conditions]` lines with trailing `+profile` / `+direct`
    let switchyDirect = false;
    const switchyActionMatch = line.match(/\s+\+(\S+)$/);
    if (switchyActionMatch) {
      const actionTarget = switchyActionMatch[1].toLowerCase();
      switchyDirect = actionTarget === 'direct';
      line = line.slice(0, switchyActionMatch.index).trim();
      line = line.replace(/^(?:HostWildcard|DomainWildcard|UrlWildcard):\s*/i, '').trim();
      if (!line || line === '*') continue;
    }

    if (format === 'domains') {
      const stripped = line.replace(/^\*\.|^\./, '');
      const clean = extractCleanHostToken(stripped);
      if (clean && clean.includes('.') && !clean.includes(' ') && !clean.includes('*')) {
        (switchyDirect ? exceptions : domains).add(clean);
      }
      continue;
    }

    // AutoProxy / SwitchyOmega format
    if (line.startsWith('@@')) {
      const inner = line
        .slice(2)
        .replace(/^\|\|/, '')
        .replace(/^\|https?:\/\//i, '')
        .replace(/^\*\.|^\./, '');
      const clean = extractCleanHostToken(inner);
      if (clean && !clean.includes('*') && clean.includes('.')) {
        exceptions.add(clean);
      }
      continue;
    }
    if (line.startsWith('/') && line.endsWith('/')) {
      // Skip arbitrary regexes to keep PAC safe and fast.
      continue;
    }
    if (line.startsWith('||')) {
      const body = line.slice(2);
      if (body.includes('*')) {
        const hostPart = body.split(/[/?#^]/)[0];
        if (hostPart.includes('*') && !body.includes('/')) {
          wildcardSet.add(hostPart);
        } else {
          wildcardSet.add(`*://${body}`);
        }
      } else {
        const clean = extractCleanHostToken(body);
        if (clean && clean.includes('.')) {
          (switchyDirect ? exceptions : domains).add(clean);
        }
      }
      continue;
    }
    if (line.startsWith('*.') && !line.slice(2).includes('*') && !line.includes('/')) {
      const clean = extractCleanHostToken(line.slice(2));
      if (clean && clean.includes('.')) {
        (switchyDirect ? exceptions : domains).add(clean);
      }
      continue;
    }
    if (line.startsWith('.')) {
      const body = line.slice(1);
      if (body.includes('*')) {
        wildcardSet.add(`*${line}`);
      } else {
        const clean = extractCleanHostToken(body);
        if (clean && clean.includes('.')) {
          (switchyDirect ? exceptions : domains).add(clean);
        }
      }
      continue;
    }
    if (/^\|https?:\/\//i.test(line)) {
      const body = line.slice(1);
      if (body.includes('*')) {
        wildcardSet.add(body);
      } else {
        const hostPart = body.replace(/^https?:\/\//i, '');
        const clean = extractCleanHostToken(hostPart);
        if (clean && clean.includes('.')) {
          (switchyDirect ? exceptions : domains).add(clean);
        }
      }
      continue;
    }
    if (line.includes('*')) {
      if (!switchyDirect) wildcardSet.add(line);
      continue;
    }
    const clean = extractCleanHostToken(line.replace(/^https?:\/\//i, ''));
    if (clean && clean.includes('.') && !clean.includes(' ')) {
      (switchyDirect ? exceptions : domains).add(clean);
    }
  }

  return {
    domains: Array.from(domains),
    exceptions: Array.from(exceptions),
    wildcards: Array.from(wildcardSet).slice(0, 500),
  };
}

function matchesRuleListHost(url, host, parsedList) {
  if (!parsedList || !host) return false;
  if (Array.isArray(parsedList.exceptions)) {
    for (const ex of parsedList.exceptions) {
      if (matchDomainSuffix(host, ex)) return false;
    }
  }
  if (Array.isArray(parsedList.domains)) {
    for (const d of parsedList.domains) {
      if (matchDomainSuffix(host, d)) return true;
    }
  }
  if (Array.isArray(parsedList.wildcards)) {
    for (const w of parsedList.wildcards) {
      const targetStr =
        w.includes('://') || w.includes('/') ? String(url || `http://${host}/`) : host;
      if (wildcardToRegExp(w).test(targetStr)) return true;
    }
  }
  return false;
}

export function evaluateRouting(config, url, rawHost = null, ruleListCache = null) {
  const host = normalizeHost(rawHost) || extractHostFromUrl(url) || '';
  const rootDomain = host ? extractRootDomain(host) : '';
  const isIp = host ? isIpAddress(host) : false;
  const activeId = config?.activeProfileId || BUILTIN_PROFILE_IDS.SYSTEM;

  const makeResult = ({
    verdict,
    profileId,
    profileName,
    profile,
    layer,
    matchedRule = null,
    bypassed = false,
  }) => ({
    host,
    rootDomain,
    isIp,
    verdict, // 'direct' | 'system' | 'proxy' | 'reject' | 'pac'
    profileId,
    profileName: profileName || '',
    profile: profile || null,
    layer, // 'global_mode' | 'custom_rule' | 'rule_list' | 'auto_default' | 'bypass'
    matchedRule,
    bypassed,
  });

  if (activeId === BUILTIN_PROFILE_IDS.DIRECT) {
    return makeResult({
      verdict: 'direct',
      profileId: BUILTIN_PROFILE_IDS.DIRECT,
      profileName: 'DIRECT',
      layer: 'global_mode',
    });
  }

  if (activeId === BUILTIN_PROFILE_IDS.SYSTEM) {
    return makeResult({
      verdict: 'system',
      profileId: BUILTIN_PROFILE_IDS.SYSTEM,
      profileName: 'SYSTEM',
      layer: 'global_mode',
    });
  }

  if (activeId !== BUILTIN_PROFILE_IDS.AUTO_SWITCH) {
    const profile = getProfileById(config, activeId);
    if (!profile) {
      return makeResult({
        verdict: 'direct',
        profileId: BUILTIN_PROFILE_IDS.DIRECT,
        profileName: 'DIRECT',
        layer: 'global_mode',
      });
    }
    if (profile.kind === 'pac') {
      return makeResult({
        verdict: 'pac',
        profileId: profile.id,
        profileName: profile.name,
        profile,
        layer: 'global_mode',
      });
    }
    if (host && hostMatchesBypassList(host, profile.bypassList)) {
      return makeResult({
        verdict: 'direct',
        profileId: BUILTIN_PROFILE_IDS.DIRECT,
        profileName: 'DIRECT',
        profile,
        layer: 'bypass',
        bypassed: true,
      });
    }
    return makeResult({
      verdict: 'proxy',
      profileId: profile.id,
      profileName: profile.name,
      profile,
      layer: 'global_mode',
    });
  }

  // Auto Switch mode
  const resolveTarget = (targetProfileId, layer, matchedRule = null) => {
    if (targetProfileId === BUILTIN_PROFILE_IDS.DIRECT) {
      return makeResult({
        verdict: 'direct',
        profileId: BUILTIN_PROFILE_IDS.DIRECT,
        profileName: 'DIRECT',
        layer,
        matchedRule,
      });
    }
    if (targetProfileId === BUILTIN_PROFILE_IDS.REJECT) {
      return makeResult({
        verdict: 'reject',
        profileId: BUILTIN_PROFILE_IDS.REJECT,
        profileName: 'REJECT',
        layer,
        matchedRule,
      });
    }
    const profile = getProfileById(config, targetProfileId);
    if (!profile || profile.kind !== 'fixed') {
      return makeResult({
        verdict: 'direct',
        profileId: BUILTIN_PROFILE_IDS.DIRECT,
        profileName: 'DIRECT',
        layer,
        matchedRule,
      });
    }
    if (host && hostMatchesBypassList(host, profile.bypassList)) {
      return makeResult({
        verdict: 'direct',
        profileId: BUILTIN_PROFILE_IDS.DIRECT,
        profileName: 'DIRECT',
        profile,
        layer: 'bypass',
        matchedRule,
        bypassed: true,
      });
    }
    return makeResult({
      verdict: 'proxy',
      profileId: profile.id,
      profileName: profile.name,
      profile,
      layer,
      matchedRule,
    });
  };

  if (host) {
    const rules = config?.autoSwitch?.rules || [];
    for (const rule of rules) {
      if (ruleMatchesTarget(rule, url, host)) {
        return resolveTarget(rule.profileId, 'custom_rule', rule);
      }
    }
    const rl = config?.autoSwitch?.ruleList;
    if (rl?.enabled && ruleListCache && matchesRuleListHost(url, host, ruleListCache)) {
      return resolveTarget(rl.profileId, 'rule_list', {
        id: '__rule_list__',
        matchType: 'rule-list',
        pattern: rl.url || 'Rule List',
        profileId: rl.profileId,
      });
    }
  }

  return resolveTarget(
    config?.autoSwitch?.defaultProfileId || BUILTIN_PROFILE_IDS.DIRECT,
    'auto_default',
    null
  );
}

export function findExactAutoSwitchRule(config, matchType, pattern) {
  const rules = config?.autoSwitch?.rules || [];
  const normalizedPattern =
    matchType === 'domain-suffix'
      ? String(pattern || '').trim().replace(/^\*\.|^\./, '').toLowerCase()
      : matchType === 'domain'
        ? String(pattern || '').trim().toLowerCase()
        : String(pattern || '').trim().toLowerCase();
  return (
    rules.find(
      (r) =>
        r.matchType === matchType &&
        String(r.pattern || '').trim().toLowerCase() === normalizedPattern
    ) || null
  );
}

export function upsertAutoSwitchRule(config, { matchType, pattern, profileId }) {
  const next = normalizeConfig(config);
  const fixedIds = new Set(getFixedProfiles(next).map((p) => p.id));
  const cleanRule = sanitizeRule(
    { matchType, pattern, profileId, enabled: true },
    fixedIds
  );
  if (!cleanRule) return next;

  const existingIdx = next.autoSwitch.rules.findIndex(
    (r) =>
      r.matchType === cleanRule.matchType &&
      r.pattern.toLowerCase() === cleanRule.pattern.toLowerCase()
  );

  if (existingIdx >= 0) {
    next.autoSwitch.rules[existingIdx] = {
      ...next.autoSwitch.rules[existingIdx],
      enabled: true,
      profileId: cleanRule.profileId,
    };
  } else {
    // Insert at top so newly added site rules take precedence over broader rules.
    next.autoSwitch.rules.unshift(cleanRule);
  }
  return next;
}

export function removeAutoSwitchRuleById(config, ruleId) {
  const next = normalizeConfig(config);
  next.autoSwitch.rules = next.autoSwitch.rules.filter((r) => r.id !== ruleId);
  return next;
}

export function generateAutoSwitchPac(config, ruleListCache = null) {
  const profilesById = {};
  for (const p of getFixedProfiles(config)) {
    profilesById[p.id] = {
      directive: profileToPacDirective(p, config),
      bypass: p.bypassList || [],
    };
  }

  const activeRules = (config?.autoSwitch?.rules || [])
    .filter((r) => r.enabled !== false && r.pattern)
    .map((r) => ({
      t: r.matchType,
      p: r.pattern,
      k: r.profileId,
    }));

  const rl = config?.autoSwitch?.ruleList;
  const rlData =
    rl?.enabled && ruleListCache
      ? {
          k: rl.profileId,
          d: Array.isArray(ruleListCache.domains) ? ruleListCache.domains : [],
          e: Array.isArray(ruleListCache.exceptions) ? ruleListCache.exceptions : [],
          w: Array.isArray(ruleListCache.wildcards) ? ruleListCache.wildcards : [],
        }
      : null;

  const fallbackKey = config?.autoSwitch?.defaultProfileId || BUILTIN_PROFILE_IDS.DIRECT;

  return `// Generated by Peko Switch
var PROFILES = ${JSON.stringify(profilesById)};
var RULES = ${JSON.stringify(activeRules)};
var RULE_LIST = ${JSON.stringify(rlData)};
var FALLBACK = ${JSON.stringify(fallbackKey)};

function _normHost(h) {
  if (!h) return '';
  h = String(h).toLowerCase();
  if (h.charAt(0) === '[' && h.charAt(h.length - 1) === ']') h = h.slice(1, -1);
  while (h.length > 0 && h.charAt(h.length - 1) === '.') h = h.slice(0, -1);
  return h;
}

function _isIpv4(h) {
  var parts = h.split('.');
  if (parts.length !== 4) return false;
  for (var i = 0; i < 4; i++) {
    if (!/^\\d{1,3}$/.test(parts[i])) return false;
    var n = parseInt(parts[i], 10);
    if (n < 0 || n > 255) return false;
  }
  return true;
}

function _ipv4Int(ip) {
  var p = ip.split('.');
  return ((((+p[0]) << 24) >>> 0) + ((+p[1]) << 16) + ((+p[2]) << 8) + (+p[3])) >>> 0;
}

function _matchCidr(ip, cidr) {
  if (!_isIpv4(ip)) {
    var base = cidr.replace(/\\/\\d+$/, '').toLowerCase();
    return ip === base;
  }
  var idx = cidr.indexOf('/');
  if (idx === -1) return ip === cidr;
  var baseIp = cidr.slice(0, idx);
  var prefix = parseInt(cidr.slice(idx + 1), 10);
  if (!_isIpv4(baseIp) || isNaN(prefix) || prefix < 0 || prefix > 32) return false;
  if (prefix === 0) return true;
  var mask = (~0 << (32 - prefix)) >>> 0;
  return (_ipv4Int(ip) & mask) === (_ipv4Int(baseIp) & mask);
}

function _matchSuffix(host, domain) {
  if (!host || !domain) return false;
  return host === domain || (host.length > domain.length && host.slice(host.length - domain.length - 1) === '.' + domain);
}

function _matchWildcard(str, pat) {
  var escaped = pat.replace(/[.+^$(){}|[\\]\\\\]/g, '\\\\$&').replace(/\\*/g, '.*').replace(/\\?/g, '.');
  return new RegExp('^' + escaped + '$', 'i').test(str);
}

function _isBypassed(host, bypass) {
  if (!bypass || !bypass.length) return false;
  for (var i = 0; i < bypass.length; i++) {
    var entry = String(bypass[i] || '').trim().toLowerCase();
    if (!entry) continue;
    if (entry === '<local>') {
      if (host.indexOf('.') === -1 || host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
      continue;
    }
    if (entry.charAt(0) === '[' && entry.charAt(entry.length - 1) === ']') entry = entry.slice(1, -1);
    if (entry === host) return true;
    if (entry.slice(0, 2) === '*.') {
      if (_matchSuffix(host, entry.slice(2))) return true;
      continue;
    }
    if (entry.charAt(0) === '.') {
      if (_matchSuffix(host, entry.slice(1))) return true;
      continue;
    }
    if (entry.indexOf('/') !== -1 && _isIpv4(host)) {
      if (_matchCidr(host, entry)) return true;
      continue;
    }
    if (entry.indexOf('*') !== -1 || entry.indexOf('?') !== -1) {
      if (_matchWildcard(host, entry)) return true;
    }
  }
  return false;
}

function _resolve(key, host) {
  if (key === 'direct') return 'DIRECT';
  if (key === 'reject') return 'PROXY 127.0.0.1:0';
  var prof = PROFILES[key];
  if (!prof) return 'DIRECT';
  if (_isBypassed(host, prof.bypass)) return 'DIRECT';
  return prof.directive;
}

var _RL_DOMAIN_SET = null;
var _RL_EX_SET = null;

function _matchRuleList(url, host) {
  if (!RULE_LIST) return false;
  if (_RL_DOMAIN_SET === null) {
    _RL_DOMAIN_SET = Object.create(null);
    for (var i = 0; i < RULE_LIST.d.length; i++) _RL_DOMAIN_SET[RULE_LIST.d[i]] = 1;
    _RL_EX_SET = Object.create(null);
    for (var j = 0; j < RULE_LIST.e.length; j++) _RL_EX_SET[RULE_LIST.e[j]] = 1;
  }
  var cur = host;
  while (cur) {
    if (_RL_EX_SET[cur]) return false;
    var dot = cur.indexOf('.');
    if (dot === -1) break;
    cur = cur.slice(dot + 1);
  }
  cur = host;
  while (cur) {
    if (_RL_DOMAIN_SET[cur]) return true;
    var dot2 = cur.indexOf('.');
    if (dot2 === -1) break;
    cur = cur.slice(dot2 + 1);
  }
  for (var w = 0; w < RULE_LIST.w.length; w++) {
    var pat = RULE_LIST.w[w];
    var target = (pat.indexOf('://') !== -1 || pat.indexOf('/') !== -1) ? url : host;
    if (_matchWildcard(target, pat)) return true;
  }
  return false;
}

function FindProxyForURL(url, host) {
  var h = _normHost(host);
  for (var i = 0; i < RULES.length; i++) {
    var r = RULES[i];
    if (r.t === 'domain-suffix') {
      if (_matchSuffix(h, r.p)) return _resolve(r.k, h);
    } else if (r.t === 'domain') {
      if (h === r.p) return _resolve(r.k, h);
    } else if (r.t === 'cidr') {
      if (_matchCidr(h, r.p)) return _resolve(r.k, h);
    } else if (r.t === 'wildcard') {
      var target = (r.p.indexOf('://') !== -1 || r.p.indexOf('/') !== -1) ? url : h;
      if (_matchWildcard(target, r.p)) return _resolve(r.k, h);
    }
  }
  if (RULE_LIST && _matchRuleList(url, h)) {
    return _resolve(RULE_LIST.k, h);
  }
  return _resolve(FALLBACK, h);
}
`;
}

export function buildChromeProxyConfig(config, ruleListCache = null) {
  const activeId = config?.activeProfileId || BUILTIN_PROFILE_IDS.SYSTEM;
  if (activeId === BUILTIN_PROFILE_IDS.DIRECT) {
    return { mode: 'direct' };
  }
  if (activeId === BUILTIN_PROFILE_IDS.SYSTEM) {
    return { mode: 'system' };
  }
  if (activeId === BUILTIN_PROFILE_IDS.AUTO_SWITCH) {
    return {
      mode: 'pac_script',
      pacScript: {
        data: generateAutoSwitchPac(config, ruleListCache),
        mandatory: false,
      },
    };
  }
  const profile = getProfileById(config, activeId);
  if (!profile) {
    return { mode: 'direct' };
  }
  if (profile.kind === 'pac') {
    if (profile.pacUrl) {
      return {
        mode: 'pac_script',
        pacScript: {
          url: profile.pacUrl,
          mandatory: false,
        },
      };
    }
    return {
      mode: 'pac_script',
      pacScript: {
        data: profile.pacScript || 'function FindProxyForURL() { return "DIRECT"; }',
        mandatory: false,
      },
    };
  }
  return {
    mode: 'fixed_servers',
    rules: {
      singleProxy: {
        scheme: profile.scheme,
        host: profile.host,
        port: Number(profile.port),
      },
      bypassList: profile.bypassList || [],
    },
  };
}
