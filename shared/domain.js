import { t } from './i18n.js';

export const DEFAULT_EXTENSION_ID = 'jgonhmgkjekheeflnnfdkajkahhilfbl';
export const NATIVE_HOST_NAME = 'org.peko.browser';
export const RULE_SCOPES = ['app', 'global', 'pinned'];
export const POLICY_LAYERS = ['pinned', 'app_site', 'global_site', 'app_default', 'subscription'];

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
  if (!isInspectableUrl(rawUrl)) return 'none';
  if (!canInjectOverlayUrl(rawUrl)) return 'popup';
  if (hasMainError || injectionFailed) return 'popup';
  return 'overlay';
}

export function extractHostFromUrl(rawUrl) {
  if (!isInspectableUrl(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl);
    let host = parsed.hostname.toLowerCase();
    if (host.startsWith('[') && host.endsWith(']')) {
      host = host.slice(1, -1);
    }
    host = host.replace(/\.+$/, '');
    return host || null;
  } catch {
    return null;
  }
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

export function formatDelay(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  return `${Math.round(ms)} ms`;
}

export function buildInstallCommand(extensionId) {
  if (extensionId && extensionId !== DEFAULT_EXTENSION_ID && /^[a-p]{32}$/.test(extensionId)) {
    return `peko-cli browser install --extension-id ${extensionId}`;
  }
  return 'peko-cli browser install';
}

export function classifyNativeError(message) {
  const text = String(message || '').toLowerCase();
  if (
    text.includes('specified native messaging host not found') ||
    text.includes('native host has exited') ||
    text.includes('host not found') ||
    text.includes('access to the specified native messaging host is forbidden')
  ) {
    return 'host_not_found';
  }
  if (text.includes('peko 后台未运行') || text.includes('peko_not_running')) {
    return 'peko_not_running';
  }
  if (text.includes('claude 保护') || text.includes('protected')) {
    return 'protected';
  }
  return 'command_failed';
}

export const BUILTIN_POLICIES = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'GLOBAL']);

function positiveDelay(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

export function normalizeSiteTarget(target, activeProfileId = '') {
  if (!target || typeof target !== 'object') return null;
  const kind = typeof target.kind === 'string' ? target.kind.trim() : '';
  if (!kind) return null;
  const rawProfileId = typeof target.profile_id === 'string' ? target.profile_id.trim() : '';
  const profile_id =
    kind !== 'profile' && activeProfileId && rawProfileId === activeProfileId ? '' : rawProfileId;
  return {
    kind,
    name: typeof target.name === 'string' ? target.name : '',
    provider: typeof target.provider === 'string' ? target.provider : '',
    fingerprint: typeof target.fingerprint === 'string' ? target.fingerprint : '',
    profile_id,
  };
}

export function siteTargetsMatch(a, b, activeProfileId = '') {
  const na = normalizeSiteTarget(a, activeProfileId);
  const nb = normalizeSiteTarget(b, activeProfileId);
  if (!na || !nb || na.kind !== nb.kind) return false;
  if (na.kind === 'profile') {
    return Boolean(na.profile_id) && na.profile_id === nb.profile_id;
  }
  if (na.profile_id !== nb.profile_id || na.name !== nb.name) return false;
  if (na.fingerprint && nb.fingerprint && na.fingerprint !== nb.fingerprint) return false;
  return true;
}

export function collectProxyTargets(inspect) {
  const rawPolicies = Array.isArray(inspect?.policies) ? inspect.policies : [];
  const validPolicies = new Set(rawPolicies.filter((p) => typeof p === 'string' && p.trim()));
  const hasAllowlist = validPolicies.size > 0;

  const rawGroups = Array.isArray(inspect?.groups) ? inspect.groups : [];
  const inspectGroupByName = new Map();
  const inspectGroupOrder = [];
  const nodeParentGroups = new Map();
  const inspectMemberByName = new Map();
  let hasUnroutableProviderNodes = false;

  for (const g of rawGroups) {
    const gName = typeof g?.name === 'string' ? g.name : '';
    if (!gName || BUILTIN_POLICIES.has(gName) || inspectGroupByName.has(gName)) continue;
    inspectGroupByName.set(gName, g);
    inspectGroupOrder.push(gName);
    const members = Array.isArray(g?.members) ? g.members : [];
    for (const m of members) {
      const mName = typeof m?.name === 'string' ? m.name : '';
      if (!mName || m.is_group || BUILTIN_POLICIES.has(mName)) continue;
      if (hasAllowlist && !validPolicies.has(mName)) {
        hasUnroutableProviderNodes = true;
        continue;
      }
      if (!nodeParentGroups.has(mName)) nodeParentGroups.set(mName, []);
      if (gName !== 'GLOBAL') {
        const arr = nodeParentGroups.get(mName);
        if (!arr.includes(gName)) arr.push(gName);
      }
      const memberDelay = positiveDelay(m.delay);
      const memberKind = typeof m.kind === 'string' ? m.kind.trim() : '';
      if (!inspectMemberByName.has(mName)) {
        inspectMemberByName.set(mName, { delay: memberDelay, kind: memberKind });
      } else {
        const prev = inspectMemberByName.get(mName);
        if (prev.delay === null && memberDelay !== null) {
          prev.delay = memberDelay;
        }
        if (!prev.kind && memberKind) {
          prev.kind = memberKind;
        }
      }
    }
  }

  const rawSiteTargets = Array.isArray(inspect?.site_targets) ? inspect.site_targets : [];
  const activeProfileId = inspect?.peko?.active_profile?.id || '';
  const activeProfileName = inspect?.peko?.active_profile?.name || '';
  const rawProfiles = Array.isArray(inspect?.profiles) ? inspect.profiles : [];

  if (rawSiteTargets.length > 0) {
    const currentGroups = [];
    const currentNodes = [];
    const lbItems = [];
    const subMap = new Map();
    const seenKeys = new Set();

    for (const st of rawSiteTargets) {
      const target = normalizeSiteTarget(st, activeProfileId);
      if (!target) continue;
      if (target.kind !== 'profile' && (!target.name || BUILTIN_POLICIES.has(target.name))) {
        continue;
      }
      const dedupeKey = `${target.kind}|${target.profile_id}|${target.name}|${target.fingerprint}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const isCurrent =
        target.kind !== 'profile' &&
        target.kind !== 'load_balance_group' &&
        (Boolean(st.is_current_profile) || !target.profile_id);
      const categoryKey =
        target.kind === 'load_balance_group'
          ? 'lb'
          : isCurrent
            ? 'current'
            : `sub:${target.profile_id}`;

      const inspectGroup = isCurrent ? inspectGroupByName.get(target.name) : null;
      const inspectMember = isCurrent ? inspectMemberByName.get(target.name) : null;
      const delay =
        positiveDelay(st.delay) ??
        positiveDelay(inspectGroup?.delay) ??
        positiveDelay(inspectMember?.delay);
      const proxyKind =
        (typeof st.proxy_kind === 'string' && st.proxy_kind.trim()) ||
        (typeof inspectGroup?.kind === 'string' && inspectGroup.kind.trim()) ||
        (typeof inspectMember?.kind === 'string' && inspectMember.kind.trim()) ||
        '';
      const resolvedLeaf =
        (typeof st.resolved_leaf === 'string' && st.resolved_leaf) ||
        (typeof inspectGroup?.resolved_leaf === 'string' && inspectGroup.resolved_leaf) ||
        (typeof inspectGroup?.now === 'string' && inspectGroup.now) ||
        '';

      const profileName =
        (typeof st.profile_name === 'string' && st.profile_name) ||
        (isCurrent ? activeProfileName : '');

      const item = {
        kind: target.kind,
        type: target.kind,
        name: target.name,
        provider: target.provider,
        fingerprint: target.fingerprint,
        profileId: target.profile_id,
        profileName,
        categoryKey,
        categoryLabel: isCurrent ? activeProfileName : profileName,
        delay,
        kindLabel: proxyKind,
        proxyKind,
        resolvedLeaf,
        now: typeof inspectGroup?.now === 'string' ? inspectGroup.now : '',
        selectable: Boolean(inspectGroup?.selectable),
        memberCount: Array.isArray(inspectGroup?.members) ? inspectGroup.members.length : 0,
        isCurrentProfile: isCurrent,
        groups: isCurrent ? nodeParentGroups.get(target.name) || [] : [],
        target,
        flatIndex: -1,
      };

      if (target.kind === 'load_balance_group') {
        lbItems.push(item);
      } else if (isCurrent) {
        if (target.kind === 'group') currentGroups.push(item);
        else currentNodes.push(item);
      } else {
        let bucket = subMap.get(target.profile_id);
        if (!bucket) {
          bucket = {
            profileId: target.profile_id,
            label: profileName || target.name || target.profile_id,
            items: [],
          };
          subMap.set(target.profile_id, bucket);
        }
        if (!bucket.label && profileName) bucket.label = profileName;
        bucket.items.push(item);
      }
    }

    const groupOrderRank = new Map(inspectGroupOrder.map((name, idx) => [name, idx]));
    currentGroups.sort((a, b) => {
      const ra = groupOrderRank.has(a.name) ? groupOrderRank.get(a.name) : Number.MAX_SAFE_INTEGER;
      const rb = groupOrderRank.has(b.name) ? groupOrderRank.get(b.name) : Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    });

    const categories = [];
    const currentItems = [...currentGroups, ...currentNodes];
    if (currentItems.length > 0) {
      categories.push({
        key: 'current',
        label: activeProfileName,
        isCurrent: true,
        items: currentItems,
      });
    }
    if (lbItems.length > 0) {
      categories.push({
        key: 'lb',
        label: '',
        isLoadBalance: true,
        items: lbItems,
      });
    }

    const orderedSubIds = [];
    const pushedSubIds = new Set();
    for (const p of rawProfiles) {
      if (p?.id && subMap.has(p.id) && !pushedSubIds.has(p.id)) {
        orderedSubIds.push(p.id);
        pushedSubIds.add(p.id);
      }
    }
    for (const id of subMap.keys()) {
      if (!pushedSubIds.has(id)) orderedSubIds.push(id);
    }

    const subRank = { profile: 0, group: 1, node: 2 };
    for (const id of orderedSubIds) {
      const bucket = subMap.get(id);
      bucket.items.sort((a, b) => (subRank[a.type] ?? 3) - (subRank[b.type] ?? 3));
      categories.push({
        key: `sub:${id}`,
        label: bucket.label,
        profileId: id,
        items: bucket.items,
      });
    }

    const allItems = [];
    for (const cat of categories) {
      for (const item of cat.items) {
        item.flatIndex = allItems.length;
        allItems.push(item);
      }
    }

    const allByName = new Map();
    for (const g of currentGroups) allByName.set(g.name, g);
    for (const n of currentNodes) allByName.set(n.name, n);
    for (const lb of lbItems) {
      if (!allByName.has(lb.name)) allByName.set(lb.name, lb);
    }

    const defaultPolicy =
      currentGroups[0]?.name || currentNodes[0]?.name || lbItems[0]?.name || null;

    return {
      categories,
      groups: currentGroups,
      nodes: currentNodes,
      allItems,
      allByName,
      defaultPolicy,
      hasUnroutableProviderNodes,
    };
  }

  // Legacy fallback when Peko backend does not emit site_targets.
  const groups = [];
  const groupNameSet = new Set();

  for (const g of rawGroups) {
    const name = typeof g?.name === 'string' ? g.name : '';
    if (!name || BUILTIN_POLICIES.has(name) || groupNameSet.has(name)) continue;
    if (hasAllowlist && !validPolicies.has(name)) continue;
    groupNameSet.add(name);
    groups.push({
      kind: 'group',
      type: 'group',
      name,
      provider: '',
      fingerprint: '',
      profileId: '',
      profileName: activeProfileName,
      categoryKey: 'current',
      categoryLabel: activeProfileName,
      proxyKind: typeof g.kind === 'string' ? g.kind : '',
      now: typeof g.now === 'string' ? g.now : '',
      resolvedLeaf:
        (typeof g.resolved_leaf === 'string' && g.resolved_leaf) ||
        (typeof g.now === 'string' ? g.now : ''),
      delay: positiveDelay(g.delay),
      selectable: Boolean(g.selectable),
      memberCount: Array.isArray(g.members) ? g.members.length : 0,
      isCurrentProfile: true,
      groups: [],
      target: null,
      flatIndex: -1,
    });
  }

  const nodeMap = new Map();
  for (const g of rawGroups) {
    const groupName = typeof g?.name === 'string' ? g.name : '';
    const members = Array.isArray(g?.members) ? g.members : [];
    for (const m of members) {
      const name = typeof m?.name === 'string' ? m.name : '';
      if (!name || m.is_group || BUILTIN_POLICIES.has(name) || groupNameSet.has(name)) continue;
      if (hasAllowlist && !validPolicies.has(name)) continue;
      const delay = positiveDelay(m.delay);
      const kind = typeof m.kind === 'string' ? m.kind.trim() : '';
      const existing = nodeMap.get(name);
      if (existing) {
        if (groupName && groupName !== 'GLOBAL' && !existing.groups.includes(groupName)) {
          existing.groups.push(groupName);
        }
        if (existing.delay === null && delay !== null) existing.delay = delay;
        if (!existing.proxyKind && kind) existing.proxyKind = kind;
      } else {
        nodeMap.set(name, {
          kind: 'node',
          type: 'node',
          name,
          provider: '',
          fingerprint: '',
          profileId: '',
          profileName: activeProfileName,
          categoryKey: 'current',
          categoryLabel: activeProfileName,
          proxyKind: kind,
          resolvedLeaf: '',
          delay,
          isCurrentProfile: true,
          groups: groupName && groupName !== 'GLOBAL' ? [groupName] : [],
          target: null,
          flatIndex: -1,
        });
      }
    }
  }

  for (const name of rawPolicies) {
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      BUILTIN_POLICIES.has(name) ||
      groupNameSet.has(name) ||
      nodeMap.has(name)
    ) {
      continue;
    }
    nodeMap.set(name, {
      kind: 'node',
      type: 'node',
      name,
      provider: '',
      fingerprint: '',
      profileId: '',
      profileName: activeProfileName,
      categoryKey: 'current',
      categoryLabel: activeProfileName,
      proxyKind: '',
      resolvedLeaf: '',
      delay: null,
      isCurrentProfile: true,
      groups: [],
      target: null,
      flatIndex: -1,
    });
  }

  const nodes = Array.from(nodeMap.values());
  const allItems = [...groups, ...nodes];
  allItems.forEach((item, idx) => {
    item.flatIndex = idx;
  });
  const categories =
    allItems.length > 0
      ? [{ key: 'current', label: activeProfileName, isCurrent: true, items: allItems }]
      : [];

  const allByName = new Map();
  for (const g of groups) allByName.set(g.name, g);
  for (const n of nodes) allByName.set(n.name, n);

  const defaultPolicy = groups[0]?.name || nodes[0]?.name || null;

  return {
    categories,
    groups,
    nodes,
    allItems,
    allByName,
    defaultPolicy,
    hasUnroutableProviderNodes,
  };
}

function sortTargetsByDelay(list) {
  return list.slice().sort((a, b) => {
    const aHas = positiveDelay(a.delay) !== null;
    const bHas = positiveDelay(b.delay) !== null;
    if (aHas && bHas) return a.delay - b.delay;
    if (aHas) return -1;
    if (bHas) return 1;
    return 0;
  });
}

export function filterProxyTargets(
  targets,
  { query = '', categoryKey = 'current', tab = 'all', sortByDelay = false } = {}
) {
  const q = String(query || '').trim().toLowerCase();
  const matchItem = (item) =>
    !q ||
    item.name.toLowerCase().includes(q) ||
    (item.profileName || '').toLowerCase().includes(q) ||
    (item.resolvedLeaf || '').toLowerCase().includes(q) ||
    (item.now || '').toLowerCase().includes(q) ||
    (item.proxyKind || '').toLowerCase().includes(q) ||
    (!item.type && (item.kind || '').toLowerCase().includes(q)) ||
    (item.groups || []).some((grp) => grp.toLowerCase().includes(q));

  if (Array.isArray(targets?.categories) && targets.categories.length > 0) {
    const isCrossProfileSearch = Boolean(q && targets.categories.length > 1);
    const pool = isCrossProfileSearch
      ? targets.allItems || []
      : (
          targets.categories.find((c) => c.key === categoryKey) || targets.categories[0]
        )?.items || [];

    const filtered = pool.filter(matchItem);
    let profiles = [];
    let lbGroups = [];
    let groups = [];
    let nodes = [];

    for (const item of filtered) {
      if (item.type === 'profile') profiles.push(item);
      else if (item.type === 'load_balance_group') lbGroups.push(item);
      else if (item.type === 'group') groups.push(item);
      else nodes.push(item);
    }

    if (tab === 'groups') {
      profiles = [];
      nodes = [];
    } else if (tab === 'nodes') {
      profiles = [];
      lbGroups = [];
      groups = [];
    }

    if (sortByDelay) {
      lbGroups = sortTargetsByDelay(lbGroups);
      groups = sortTargetsByDelay(groups);
      nodes = sortTargetsByDelay(nodes);
    }

    return { profiles, lbGroups, groups, nodes, isCrossProfileSearch };
  }

  let groups = tab === 'nodes' ? [] : (targets?.groups || []).filter(matchItem);
  let nodes = tab === 'groups' ? [] : (targets?.nodes || []).filter(matchItem);

  if (sortByDelay) {
    groups = sortTargetsByDelay(groups);
    nodes = sortTargetsByDelay(nodes);
  }

  return { profiles: [], lbGroups: [], groups, nodes, isCrossProfileSearch: false };
}

export function delayQualityClass(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  if (ms <= 220) return 'is-good';
  if (ms >= 600) return 'is-slow';
  return '';
}

export function formatGroupKind(kind) {
  const raw = String(kind || '').trim().toLowerCase();
  if (raw === 'selector' || raw === 'select') return 'selector';
  if (raw === 'urltest' || raw === 'url-test') return 'urltest';
  if (raw === 'fallback') return 'fallback';
  if (raw === 'loadbalance' || raw === 'load-balance') return 'loadbalance';
  return '';
}

const PROTOCOL_LABELS = {
  shadowsocks: 'SS',
  ss: 'SS',
  shadowsocksr: 'SSR',
  ssr: 'SSR',
  hysteria2: 'HY2',
  hy2: 'HY2',
  hysteria: 'HY',
  wireguard: 'WG',
  tuic: 'TUIC',
  trojan: 'Trojan',
  vless: 'VLESS',
  vmess: 'VMess',
  anytls: 'AnyTLS',
  socks5: 'SOCKS5',
  http: 'HTTP',
};

export function formatNodeProtocol(kind) {
  const trimmed = String(kind || '').trim();
  if (!trimmed) return '';
  const mapped = PROTOCOL_LABELS[trimmed.toLowerCase()];
  if (mapped) return mapped;
  return trimmed.length <= 10 ? trimmed : '';
}

export function normalizeRuleScope(rawScope) {
  if (!rawScope || typeof rawScope !== 'object') {
    return { kind: 'global' };
  }
  const kind = typeof rawScope.kind === 'string' ? rawScope.kind.trim().toLowerCase() : '';
  if (kind === 'pinned') {
    return { kind: 'pinned' };
  }
  if (kind === 'app') {
    const app = typeof rawScope.app === 'string' ? rawScope.app.trim() : '';
    return app ? { kind: 'app', app } : { kind: 'global' };
  }
  return { kind: 'global' };
}

export function detectCallerApp(inspect) {
  const top = typeof inspect?.caller_app === 'string' ? inspect.caller_app.trim() : '';
  if (top) return top;
  return typeof inspect?.site?.caller_app === 'string' ? inspect.site.caller_app.trim() : '';
}

export function supportsRuleScopes(inspect) {
  if (!inspect || typeof inspect !== 'object') return false;
  if (
    inspect.routing_pipeline_order != null ||
    inspect.caller_app != null ||
    inspect.site?.rule_layer != null ||
    inspect.site?.matched_scope != null ||
    inspect.site?.caller_app != null
  ) {
    return true;
  }
  const customRules = Array.isArray(inspect.custom_rules) ? inspect.custom_rules : [];
  if (customRules.some((r) => r?.scope != null || r?.rule_layer != null)) {
    return true;
  }
  const siteRules = Array.isArray(inspect.site?.matching_custom_rules)
    ? inspect.site.matching_custom_rules
    : [];
  return siteRules.some((r) => r?.scope != null || r?.rule_layer != null);
}

export function buildRuleScopePayload(ruleScopeKind, callerApp = '') {
  const kind = typeof ruleScopeKind === 'string' ? ruleScopeKind.trim().toLowerCase() : '';
  if (kind === 'pinned') {
    return { kind: 'pinned' };
  }
  if (kind === 'app') {
    const app = typeof callerApp === 'string' ? callerApp.trim() : '';
    return app ? { kind: 'app', app } : null;
  }
  return { kind: 'global' };
}

function stripAppSuffix(name) {
  return String(name || '')
    .trim()
    .replace(/\.(app|exe)$/i, '');
}

function appScopeNamesMatch(a, b) {
  const left = String(a || '').trim();
  const right = String(b || '').trim();
  if (!left || !right) return false;
  const leftLower = left.toLowerCase();
  const rightLower = right.toLowerCase();
  const leftStem = stripAppSuffix(left).toLowerCase();
  const rightStem = stripAppSuffix(right).toLowerCase();
  return (
    leftLower === rightLower ||
    leftLower === rightStem ||
    leftStem === rightLower ||
    leftStem === rightStem
  );
}

export function scopeMatchesKind(rawScope, targetKind, callerApp = '') {
  const target = typeof targetKind === 'string' ? targetKind.trim().toLowerCase() : 'global';
  if (!RULE_SCOPES.includes(target)) return false;
  const scope = normalizeRuleScope(rawScope);
  if (scope.kind !== target) return false;
  if (target === 'pinned' || target === 'global') return true;
  return appScopeNamesMatch(scope.app, callerApp);
}

export function formatScopeLabel(rawScope, langOrOptions = 'en') {
  const scope = normalizeRuleScope(rawScope);
  if (typeof langOrOptions === 'function') {
    if (scope.kind === 'pinned') return langOrOptions('ruleScopePinned');
    if (scope.kind === 'app') return langOrOptions('ruleScopeAppNamed', { app: scope.app });
    return langOrOptions('ruleScopeGlobal');
  }
  if (langOrOptions && typeof langOrOptions === 'object') {
    if (scope.kind === 'pinned') return langOrOptions.pinned || t('en', 'ruleScopePinned');
    if (scope.kind === 'app') {
      return typeof langOrOptions.appNamed === 'function'
        ? langOrOptions.appNamed(scope.app)
        : langOrOptions.app || scope.app;
    }
    return langOrOptions.global || t('en', 'ruleScopeGlobal');
  }
  const lang = langOrOptions === 'zh-CN' ? 'zh-CN' : 'en';
  if (scope.kind === 'pinned') return t(lang, 'ruleScopePinned');
  if (scope.kind === 'app') return t(lang, 'ruleScopeAppNamed', { app: scope.app });
  return t(lang, 'ruleScopeGlobal');
}

const LAYER_I18N_KEYS = {
  pinned: 'layerPinned',
  app_site: 'layerAppSite',
  global_site: 'layerGlobalSite',
  app_default: 'layerAppDefault',
  subscription: 'layerSubscription',
};

export function formatLayerLabel(layer, lang = 'en') {
  const key = LAYER_I18N_KEYS[String(layer || '').trim().toLowerCase()];
  if (!key) return '';
  return t(lang === 'zh-CN' ? 'zh-CN' : 'en', key);
}

function normalizeRulePayload(rawPayload) {
  return String(rawPayload || '')
    .trim()
    .replace(/\/\d+$/, '')
    .toLowerCase();
}

export function siteRuleTargetForScope(site, matchScope = 'domain-suffix') {
  if (!site) return null;
  const effectiveScope = site.is_ip ? 'ip-cidr' : matchScope || 'domain-suffix';
  const rawPayload =
    effectiveScope === 'ip-cidr'
      ? site.host
      : effectiveScope === 'domain'
        ? site.host
        : site.root_domain || site.host;
  const payload = String(rawPayload || '').trim().toLowerCase();
  if (!payload) return null;
  const wantKind =
    effectiveScope === 'ip-cidr'
      ? payload.includes(':')
        ? 'IP-CIDR6'
        : 'IP-CIDR'
      : effectiveScope === 'domain'
        ? 'DOMAIN'
        : 'DOMAIN-SUFFIX';
  return { matchScope: effectiveScope, wantKind, payload };
}

export function findMatchingSiteRule(
  site,
  matchScope = 'domain-suffix',
  targetRuleScopeKind = 'global',
  callerApp = undefined,
  options = {}
) {
  if (!site || !Array.isArray(site.matching_custom_rules) || site.matching_custom_rules.length === 0) {
    return null;
  }
  const rules = site.matching_custom_rules;
  const target = siteRuleTargetForScope(site, matchScope);
  if (!target) return null;

  const desiredScopeKind =
    typeof targetRuleScopeKind === 'string' && targetRuleScopeKind.trim()
      ? targetRuleScopeKind.trim().toLowerCase()
      : 'global';
  const effectiveCaller =
    callerApp === undefined
      ? typeof site.caller_app === 'string'
        ? site.caller_app.trim()
        : ''
      : typeof callerApp === 'string'
        ? callerApp.trim()
        : '';

  const exactMatches = rules.filter((rule) => {
    const ruleKind = String(rule?.kind || '').trim().toUpperCase();
    const rulePayload = normalizeRulePayload(rule?.payload);
    return (
      ruleKind === target.wantKind &&
      rulePayload === target.payload &&
      scopeMatchesKind(rule?.scope, desiredScopeKind, effectiveCaller)
    );
  });
  if (exactMatches.length > 0) {
    return exactMatches.find((r) => r?.enabled) || exactMatches[0];
  }

  const inferredScopesSupported =
    typeof options?.supportsScopes === 'boolean'
      ? options.supportsScopes
      : Boolean(
          effectiveCaller ||
            site.caller_app != null ||
            site.rule_layer != null ||
            site.matched_scope != null ||
            rules.some((r) => r?.scope != null || r?.rule_layer != null)
        );

  if (!inferredScopesSupported && desiredScopeKind === 'global' && rules.length === 1) {
    return rules[0];
  }
  return null;
}
