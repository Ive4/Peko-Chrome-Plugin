export const DEFAULT_EXTENSION_ID = 'jgonhmgkjekheeflnnfdkajkahhilfbl';
export const NATIVE_HOST_NAME = 'org.peko.browser';

export function isInspectableUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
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

export function collectProxyTargets(inspect) {
  const rawPolicies = Array.isArray(inspect?.policies) ? inspect.policies : [];
  const validPolicies = new Set(
    rawPolicies.filter((p) => typeof p === 'string' && p.trim())
  );
  const hasAllowlist = validPolicies.size > 0;

  const rawGroups = Array.isArray(inspect?.groups) ? inspect.groups : [];
  const groups = [];
  const groupNameSet = new Set();

  for (const g of rawGroups) {
    const name = typeof g?.name === 'string' ? g.name : '';
    if (!name || BUILTIN_POLICIES.has(name) || groupNameSet.has(name)) continue;
    if (hasAllowlist && !validPolicies.has(name)) continue;
    groupNameSet.add(name);
    groups.push({
      name,
      type: 'group',
      kind: typeof g.kind === 'string' ? g.kind : '',
      now: typeof g.now === 'string' ? g.now : '',
      resolvedLeaf:
        (typeof g.resolved_leaf === 'string' && g.resolved_leaf) ||
        (typeof g.now === 'string' ? g.now : ''),
      delay: positiveDelay(g.delay),
      selectable: Boolean(g.selectable),
      memberCount: Array.isArray(g.members) ? g.members.length : 0,
    });
  }

  const nodeMap = new Map();
  let hasUnroutableProviderNodes = false;

  for (const g of rawGroups) {
    const groupName = typeof g?.name === 'string' ? g.name : '';
    const members = Array.isArray(g?.members) ? g.members : [];
    for (const m of members) {
      const name = typeof m?.name === 'string' ? m.name : '';
      if (!name || m.is_group || BUILTIN_POLICIES.has(name) || groupNameSet.has(name)) continue;
      if (hasAllowlist && !validPolicies.has(name)) {
        hasUnroutableProviderNodes = true;
        continue;
      }
      const delay = positiveDelay(m.delay);
      const kind = typeof m.kind === 'string' ? m.kind.trim() : '';
      const existing = nodeMap.get(name);
      if (existing) {
        if (groupName && groupName !== 'GLOBAL' && !existing.groups.includes(groupName)) {
          existing.groups.push(groupName);
        }
        if (existing.delay === null && delay !== null) {
          existing.delay = delay;
        }
        if (!existing.kind && kind) {
          existing.kind = kind;
        }
      } else {
        nodeMap.set(name, {
          name,
          type: 'node',
          kind,
          delay,
          groups: groupName && groupName !== 'GLOBAL' ? [groupName] : [],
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
      name,
      type: 'node',
      kind: '',
      delay: null,
      groups: [],
    });
  }

  const nodes = Array.from(nodeMap.values());
  const allByName = new Map();
  for (const g of groups) allByName.set(g.name, g);
  for (const n of nodes) allByName.set(n.name, n);

  const defaultPolicy = groups[0]?.name || nodes[0]?.name || null;

  return {
    groups,
    nodes,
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
  { query = '', tab = 'all', sortByDelay = false } = {}
) {
  const q = String(query || '').trim().toLowerCase();
  const matchGroup = (g) =>
    !q ||
    g.name.toLowerCase().includes(q) ||
    (g.resolvedLeaf || '').toLowerCase().includes(q) ||
    (g.now || '').toLowerCase().includes(q) ||
    (g.kind || '').toLowerCase().includes(q);
  const matchNode = (n) =>
    !q ||
    n.name.toLowerCase().includes(q) ||
    (n.kind || '').toLowerCase().includes(q) ||
    (n.groups || []).some((grp) => grp.toLowerCase().includes(q));

  let groups = tab === 'nodes' ? [] : (targets?.groups || []).filter(matchGroup);
  let nodes = tab === 'groups' ? [] : (targets?.nodes || []).filter(matchNode);

  if (sortByDelay) {
    groups = sortTargetsByDelay(groups);
    nodes = sortTargetsByDelay(nodes);
  }

  return { groups, nodes };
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
