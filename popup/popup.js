import {
  DEFAULT_EXTENSION_ID,
  buildInstallCommand,
  buildRuleScopePayload,
  classifyNativeError,
  collectProxyTargets,
  delayQualityClass,
  detectCallerApp,
  filterProxyTargets,
  findMatchingSiteRule,
  formatBytes,
  formatDelay,
  formatGroupKind,
  formatLayerLabel,
  formatNodeProtocol,
  formatScopeLabel,
  normalizeRuleScope,
  normalizeSiteTarget,
  scopeMatchesKind,
  siteTargetsMatch,
  supportsRuleScopes,
} from '../shared/domain.js';
import { icon } from '../shared/brand.js';
import { resolveLanguage, t } from '../shared/i18n.js';

const urlParams = new URLSearchParams(window.location.search);
const VIEW_MODE = urlParams.get('mode') || 'popup';
const TARGET_TAB_ID =
  urlParams.get('tabId') && /^\d+$/.test(urlParams.get('tabId'))
    ? Number(urlParams.get('tabId'))
    : null;
const INITIAL_MAX_H = Number(urlParams.get('maxH'));

document.documentElement.dataset.mode = VIEW_MODE;
if (VIEW_MODE === 'overlay' && Number.isFinite(INITIAL_MAX_H) && INITIAL_MAX_H >= 180) {
  document.documentElement.style.setProperty(
    '--overlay-max-h',
    `${Math.max(180, Math.min(600, Math.round(INITIAL_MAX_H)))}px`
  );
}

let resizeRafId = null;
let lastReportedHeight = -1;
let lastReportedTheme = '';
let resizeObserverAttached = false;

function scheduleHostResize() {
  if (VIEW_MODE !== 'overlay') return;
  if (resizeRafId !== null) return;
  resizeRafId = requestAnimationFrame(() => {
    resizeRafId = null;
    const shell = document.getElementById('app');
    if (!shell) return;
    const currentTheme = document.documentElement.dataset.theme || 'light';
    const height = Math.ceil(shell.getBoundingClientRect().height);
    if (height <= 0) return;
    if (height === lastReportedHeight && currentTheme === lastReportedTheme) return;
    lastReportedHeight = height;
    lastReportedTheme = currentTheme;
    window.parent?.postMessage(
      { type: 'peko:overlay-resize', height, theme: currentTheme },
      '*'
    );
  });
}

if (VIEW_MODE === 'overlay') {
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || data.type !== 'peko:overlay-viewport') return;
    const maxH = Number(data.maxHeight);
    if (!Number.isFinite(maxH)) return;
    const clamped = Math.max(180, Math.min(600, Math.round(maxH)));
    document.documentElement.style.setProperty('--overlay-max-h', `${clamped}px`);
    lastReportedHeight = -1;
    scheduleHostResize();
  });
}

const state = {
  loading: true,
  busy: false,
  scope: 'domain-suffix', // 'domain-suffix' | 'domain' | 'ip-cidr'
  ruleScope: 'app', // 'app' | 'global' | 'pinned'
  ruleScopeDirty: false,
  lastSiteHost: null,
  nodePickerOpen: false,
  nodeCategoryKey: 'current',
  nodeQuery: '',
  nodeTab: 'all', // 'all' | 'groups' | 'nodes'
  nodeSortByDelay: false,
  testingDelay: false,
  subhostPickerHost: null,
  subhostCategoryKey: 'current',
  subhostQuery: '',
  expandedSubHosts: null,
  expandedConnections: null,
  prefs: {
    autoReloadOnRuleChange: true,
    themeOverride: 'sync',
    languageOverride: 'sync',
  },
  tab: null,
  inspect: null,
  errorCode: null,
  errorMessage: null,
  toast: null,
  toastTimer: null,
  copiedTimer: null,
  copiedKey: null,
};

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function sendMessage(type, payload = {}) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, payload }, (response) => {
      if (chrome.runtime.lastError) {
        const msg = chrome.runtime.lastError.message || 'Extension messaging failed';
        const err = new Error(msg);
        err.code = classifyNativeError(msg);
        reject(err);
        return;
      }
      if (!response?.ok) {
        const msg = response?.error || 'Request failed';
        const err = new Error(msg);
        err.code = response?.code || classifyNativeError(msg);
        reject(err);
        return;
      }
      resolve(response.data);
    });
  });
}

function currentLang() {
  const pekoLang = state.inspect?.peko?.theme?.language;
  const uiLang = chrome?.i18n?.getUILanguage ? chrome.i18n.getUILanguage() : navigator.language;
  return resolveLanguage(state.prefs.languageOverride, pekoLang, uiLang);
}

function applyThemeAndAccent() {
  const pekoTheme = state.inspect?.peko?.theme;
  const pref = state.prefs.themeOverride;
  let isDark = false;
  if (pref === 'dark') {
    isDark = true;
  } else if (pref === 'light') {
    isDark = false;
  } else if (pekoTheme) {
    if (pekoTheme.theme_mode === 'dark') isDark = true;
    else if (pekoTheme.theme_mode === 'light') isDark = false;
    else isDark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ?? pekoTheme.dark;
  } else {
    isDark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ?? false;
  }

  document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
  const accent = typeof pekoTheme?.accent_index === 'number' ? pekoTheme.accent_index : 0;
  document.documentElement.dataset.accent = String(Math.max(0, Math.min(5, accent)));
  document.documentElement.lang = currentLang();
  scheduleHostResize();
}

function showToast(message, isError = false) {
  clearTimeout(state.toastTimer);
  state.toast = { message, isError };
  render();
  state.toastTimer = setTimeout(() => {
    state.toast = null;
    render();
  }, 2400);
}

async function copyText(key, text) {
  try {
    await navigator.clipboard.writeText(text);
    state.copiedKey = key;
    clearTimeout(state.copiedTimer);
    state.copiedTimer = setTimeout(() => {
      state.copiedKey = null;
      render();
    }, 1400);
    render();
  } catch {
    // Clipboard unavailable in restricted contexts.
  }
}

function pickInitialCustomRuleForSite(site, callerApp) {
  const rules = (site?.matching_custom_rules || []).filter((r) => r?.enabled);
  if (rules.length === 0) return null;
  if (site?.matched_scope != null) {
    const matchedScopeKind = normalizeRuleScope(site.matched_scope).kind;
    const byMatchedScope = rules.find(
      (r) =>
        scopeMatchesKind(r.scope, matchedScopeKind, callerApp) &&
        (!site.effective_rule ||
          String(r.kind || '').toUpperCase() === String(site.effective_rule).toUpperCase())
    );
    if (byMatchedScope) return byMatchedScope;
    const byScopeOnly = rules.find((r) => scopeMatchesKind(r.scope, matchedScopeKind, callerApp));
    if (byScopeOnly) return byScopeOnly;
  }
  return rules.find((r) => r.rule_layer !== 'subscription') || rules[0];
}

function syncDefaultScopeForSite(site, forceSync = false) {
  const scopesSupported = supportsRuleScopes(state.inspect);
  const callerApp = detectCallerApp(state.inspect);
  if (!site) {
    if (!scopesSupported) {
      state.ruleScope = 'global';
    } else if (forceSync && !state.ruleScopeDirty) {
      state.ruleScope = callerApp ? 'app' : 'global';
    } else if (state.ruleScope === 'app' && !callerApp) {
      state.ruleScope = 'global';
    }
    return;
  }

  if (site.is_ip) {
    state.scope = 'ip-cidr';
  } else if (state.scope === 'ip-cidr') {
    state.scope = 'domain-suffix';
  }

  if (forceSync && !site.is_ip) {
    const activeCustom = pickInitialCustomRuleForSite(site, callerApp);
    if (activeCustom) {
      if (activeCustom.kind === 'DOMAIN') state.scope = 'domain';
      else if (activeCustom.kind === 'DOMAIN-SUFFIX') state.scope = 'domain-suffix';
    }
  }

  if (!scopesSupported) {
    state.ruleScope = 'global';
    return;
  }

  if (forceSync && !state.ruleScopeDirty) {
    const matchedScopeKind =
      site.matched_scope != null ? normalizeRuleScope(site.matched_scope).kind : null;
    const candidateKinds = [];
    for (const kind of [matchedScopeKind, 'pinned', callerApp ? 'app' : null, 'global']) {
      if (kind && !candidateKinds.includes(kind)) candidateKinds.push(kind);
    }
    let syncedKind = null;
    for (const kind of candidateKinds) {
      if (kind === 'app' && !callerApp) continue;
      const rule = findMatchingSiteRule(site, state.scope, kind, callerApp, {
        supportsScopes: true,
      });
      if (rule?.enabled) {
        syncedKind = kind;
        break;
      }
    }
    state.ruleScope = syncedKind || (callerApp ? 'app' : 'global');
  } else if (state.ruleScope === 'app' && !callerApp) {
    state.ruleScope = 'global';
  }
}

function scopePayloadForSite(site) {
  if (!site) return '';
  if (site.is_ip || state.scope === 'ip-cidr') return site.host;
  if (state.scope === 'domain') return site.host;
  return site.root_domain || site.host;
}

function findExactScopeRule(site) {
  if (!site) return null;
  const scopesSupported = supportsRuleScopes(state.inspect);
  const callerApp = detectCallerApp(state.inspect);
  return findMatchingSiteRule(site, state.scope, state.ruleScope, callerApp, {
    supportsScopes: scopesSupported,
  });
}

function lookupOutboundDelay(outbound) {
  if (!outbound || !state.inspect?.groups) return null;
  for (const g of state.inspect.groups) {
    if (g.name === outbound && g.delay) return g.delay;
    for (const m of g.members || []) {
      if (m.name === outbound && m.delay) return m.delay;
    }
  }
  return null;
}

async function refreshInspect(preserveState = true) {
  state.loading = true;
  if (!preserveState) {
    state.errorCode = null;
    state.errorMessage = null;
  }
  render();
  try {
    const inspectPayload = TARGET_TAB_ID !== null ? { tabId: TARGET_TAB_ID } : {};
    const res = await sendMessage('get_active_inspect', inspectPayload);
    state.tab = res.tab || null;
    state.inspect = res.inspect || null;
    if (!state.inspect?.connected) {
      state.errorCode = 'peko_not_running';
      state.errorMessage = null;
    } else {
      state.errorCode = null;
      state.errorMessage = null;
      const nextHost = state.inspect.site?.host || null;
      const siteChanged = nextHost !== state.lastSiteHost;
      if (!preserveState || siteChanged) {
        state.nodePickerOpen = false;
        state.nodeCategoryKey = 'current';
        state.nodeQuery = '';
        state.subhostPickerHost = null;
        state.subhostCategoryKey = 'current';
        state.subhostQuery = '';
        state.ruleScopeDirty = false;
      }
      syncDefaultScopeForSite(state.inspect.site, !preserveState || siteChanged);
      state.lastSiteHost = nextHost;
      const subHosts = state.inspect.sub_hosts || [];
      if (state.subhostPickerHost && !subHosts.some((item) => item.host === state.subhostPickerHost)) {
        state.subhostPickerHost = null;
        state.subhostQuery = '';
      }
      if (state.expandedSubHosts === null) {
        state.expandedSubHosts = subHosts.length > 0;
      }
      if (state.expandedConnections === null) {
        const site = state.inspect.site;
        state.expandedConnections = Boolean(
          (site?.live_connections || []).length > 0 || (site?.recent_history || []).length > 0
        );
      }
    }
  } catch (error) {
    state.errorCode = error?.code || classifyNativeError(error?.message);
    state.errorMessage = error?.message || String(error);
  } finally {
    state.loading = false;
    applyThemeAndAccent();
    render();
  }
}

async function runMutation(fn, successMessage, reloadIfEnabled = false) {
  if (state.busy) return;
  const lang = currentLang();
  state.busy = true;
  render();
  try {
    const result = await fn();
    const toastText =
      typeof successMessage === 'function' ? successMessage(result) : successMessage;
    const shouldReload = Boolean(
      reloadIfEnabled && state.prefs.autoReloadOnRuleChange && state.tab?.inspectable
    );
    const reloadPayload = TARGET_TAB_ID !== null ? { tabId: TARGET_TAB_ID } : {};

    if (VIEW_MODE === 'overlay' && shouldReload) {
      await refreshInspect(true);
      if (toastText) {
        showToast(toastText);
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      await sendMessage('reload_active_tab', reloadPayload).catch(() => {});
      return;
    }

    if (shouldReload) {
      await sendMessage('reload_active_tab', reloadPayload).catch(() => {});
    }
    await refreshInspect(true);
    if (toastText) {
      showToast(toastText);
    }
  } catch (error) {
    showToast(`${t(lang, 'toastErrorPrefix')}${error?.message || error}`, true);
  } finally {
    state.busy = false;
    render();
  }
}

function renderVerdictPill(lang, verdict) {
  const map = {
    proxy: { cls: 'is-proxy', key: 'verdictProxy' },
    direct: { cls: 'is-direct', key: 'verdictDirect' },
    reject: { cls: 'is-reject', key: 'verdictReject' },
    unknown: { cls: 'is-unknown', key: 'verdictUnknown' },
  };
  const info = map[verdict] || map.unknown;
  return `<span class="verdict-pill ${info.cls}"><span class="vdot"></span>${esc(t(lang, info.key))}</span>`;
}

function renderOnboardingOrOffline(lang) {
  if (state.errorCode === 'host_not_found') {
    const extId = chrome?.runtime?.id || DEFAULT_EXTENSION_ID;
    const cmd = buildInstallCommand(extId);
    const copied = state.copiedKey === 'install_cmd';
    return `
      <section class="panel state-panel">
        <h2 class="state-title">${esc(t(lang, 'hostMissingTitle'))}</h2>
        <p class="state-desc">${esc(t(lang, 'hostMissingBody'))}</p>
        <div class="cmd-box">
          <code class="cmd-text mono">${esc(cmd)}</code>
          <button type="button" class="mini-btn" data-action="copy-cmd" data-copy="${esc(cmd)}">
            ${esc(copied ? t(lang, 'copied') : t(lang, 'copyCommand'))}
          </button>
        </div>
        <div class="state-actions">
          <button type="button" class="primary-btn" data-action="reconnect">
            <span>${esc(t(lang, 'retryConnect'))}</span>
          </button>
        </div>
        <div class="muted-note">${esc(t(lang, 'hostMissingTip', { flag: '__FLAG__' })).replace('__FLAG__', '<code class="mono nowrap inline-code">--extension-id</code>')}</div>
      </section>
    `;
  }

  return `
    <section class="panel state-panel">
      <h2 class="state-title">${esc(t(lang, 'offlineTitle'))}</h2>
      <p class="state-desc">${esc(t(lang, 'offlineBody'))}</p>
      ${
        state.errorMessage && state.errorCode !== 'peko_not_running'
          ? `<div class="inline-notice is-info">${esc(state.errorMessage)}</div>`
          : ''
      }
      <div class="state-actions">
        <button type="button" class="primary-btn" data-action="reconnect">
          <span>${esc(t(lang, 'retry'))}</span>
        </button>
      </div>
    </section>
  `;
}

function groupKindLabel(lang, kind) {
  const keyMap = {
    selector: 'groupKindSelector',
    urltest: 'groupKindUrltest',
    fallback: 'groupKindFallback',
    loadbalance: 'groupKindLoadbalance',
  };
  const key = keyMap[formatGroupKind(kind)];
  return key ? t(lang, key) : '';
}

function activeProfileIdFromInspect() {
  return state.inspect?.peko?.active_profile?.id || '';
}

function categoryForSelection(targets, selectedTarget, selectedPolicy, activeProfileId) {
  if (!targets?.categories?.length) return 'current';
  if (selectedTarget) {
    const matched = targets.allItems.find(
      (item) => item.target && siteTargetsMatch(item.target, selectedTarget, activeProfileId)
    );
    if (matched) return matched.categoryKey;
  }
  if (selectedPolicy) {
    const matched = targets.allItems.find(
      (item) => item.isCurrentProfile && item.name === selectedPolicy
    );
    if (matched) return matched.categoryKey;
  }
  return targets.categories[0]?.key || 'current';
}

function resolveEffectiveCategoryKey(targets, desiredKey) {
  if (!targets?.categories?.length) return 'current';
  if (targets.categories.some((c) => c.key === desiredKey)) return desiredKey;
  return targets.categories[0].key;
}

function categoryLabelText(lang, cat) {
  if (cat.isCurrent) {
    return cat.label
      ? `${t(lang, 'profileCategoryCurrent')} · ${cat.label}`
      : t(lang, 'profileCategoryCurrent');
  }
  if (cat.isLoadBalance) {
    return t(lang, 'profileCategoryLb');
  }
  return cat.label || cat.key;
}

function renderProfileStripHtml(lang, targets, activeKey, selectedCategoryKey, action) {
  if (!targets?.categories || targets.categories.length <= 1) return '';
  return `
    <div class="picker-profiles" role="tablist">
      ${targets.categories
        .map((cat) => {
          const label = categoryLabelText(lang, cat);
          const isActive = cat.key === activeKey;
          const hasSelected = Boolean(selectedCategoryKey && cat.key === selectedCategoryKey);
          return `
            <button type="button"
              role="tab"
              aria-selected="${isActive}"
              class="picker-profile-pill ${isActive ? 'is-active' : ''} ${hasSelected ? 'has-selected' : ''}"
              data-action="${esc(action)}"
              data-category="${esc(cat.key)}"
              title="${esc(label)}">
              ${hasSelected ? '<span class="profile-pill-dot"></span>' : ''}
              <span class="truncate">${esc(label)}</span>
            </button>
          `;
        })
        .join('')}
    </div>
  `;
}

function renderPickerListHtml({
  lang,
  targets,
  query,
  categoryKey = 'current',
  tab = 'all',
  sortByDelay = false,
  action,
  extraDataset = '',
  selectedTarget = null,
  selectedPolicy = null,
  activeProfileId = '',
  effectiveGroup = null,
  effectiveOutbound = null,
  disabled = false,
}) {
  const { profiles, lbGroups, groups, nodes, isCrossProfileSearch } = filterProxyTargets(
    targets,
    { query, categoryKey, tab, sortByDelay }
  );
  const sections = [];

  const isSelected = (item) => {
    if (selectedTarget && item.target) {
      return siteTargetsMatch(item.target, selectedTarget, activeProfileId);
    }
    if (!selectedTarget && selectedPolicy && item.isCurrentProfile) {
      return item.name === selectedPolicy;
    }
    return false;
  };

  const renderProfileRow = (item) => {
    const selected = isSelected(item);
    const title = isCrossProfileSearch
      ? `${item.profileName || item.name} · ${t(lang, 'targetBadgeProfile')}`
      : t(lang, 'targetFullProfile');
    const sub = isCrossProfileSearch ? t(lang, 'targetFullProfile') : item.profileName || '';
    return `
      <button type="button"
        class="node-option is-full-profile ${selected ? 'is-selected' : ''}"
        role="option"
        aria-selected="${selected}"
        data-action="${esc(action)}"
        data-policy="${esc(item.name)}"
        data-target-index="${item.flatIndex}"
        ${extraDataset}
        ${disabled ? 'disabled' : ''}>
        <span class="node-option-left">
          <span class="node-option-check">${selected ? icon('check') : ''}</span>
          <span class="node-option-copy">
            <span class="node-option-name truncate" title="${esc(title)}">${esc(title)}</span>
            ${sub ? `<span class="node-option-sub truncate" title="${esc(sub)}">${esc(sub)}</span>` : ''}
          </span>
        </span>
        <span class="node-option-right">
          <span class="node-meta-tag is-profile">${esc(t(lang, 'targetBadgeProfile'))}</span>
        </span>
      </button>
    `;
  };

  const renderLbRow = (item) => {
    const selected = isSelected(item);
    const isCurrent = !selectedTarget && !selectedPolicy && effectiveGroup === item.name;
    const delayText = formatDelay(item.delay);
    const delayCls = delayQualityClass(item.delay);
    const subText = item.resolvedLeaf && item.resolvedLeaf !== item.name ? item.resolvedLeaf : '';
    return `
      <button type="button"
        class="node-option ${selected ? 'is-selected' : ''}"
        role="option"
        aria-selected="${selected}"
        data-action="${esc(action)}"
        data-policy="${esc(item.name)}"
        data-target-index="${item.flatIndex}"
        ${extraDataset}
        ${disabled ? 'disabled' : ''}>
        <span class="node-option-left">
          <span class="node-option-check">${selected ? icon('check') : ''}</span>
          <span class="node-option-copy">
            <span class="node-option-name truncate" title="${esc(item.name)}">${esc(item.name)}</span>
            ${subText ? `<span class="node-option-sub truncate" title="${esc(subText)}">${esc(subText)}</span>` : ''}
          </span>
        </span>
        <span class="node-option-right">
          ${isCurrent ? `<span class="node-current-tag">${esc(t(lang, 'nodeCurrentTag'))}</span>` : ''}
          <span class="node-meta-tag">${esc(t(lang, 'targetBadgeLb'))}</span>
          ${delayText ? `<span class="delay-badge tabular ${delayCls}">${esc(delayText)}</span>` : ''}
        </span>
      </button>
    `;
  };

  const renderGroupRow = (g) => {
    const selected = isSelected(g);
    const isCurrent =
      !selectedTarget && !selectedPolicy && g.isCurrentProfile && effectiveGroup === g.name;
    const kindLabel = groupKindLabel(lang, g.proxyKind);
    const delayText = formatDelay(g.delay);
    const delayCls = delayQualityClass(g.delay);
    const subText = g.resolvedLeaf && g.resolvedLeaf !== g.name ? g.resolvedLeaf : '';
    return `
      <button type="button"
        class="node-option ${selected ? 'is-selected' : ''}"
        role="option"
        aria-selected="${selected}"
        data-action="${esc(action)}"
        data-policy="${esc(g.name)}"
        data-target-index="${g.flatIndex}"
        ${extraDataset}
        ${disabled ? 'disabled' : ''}>
        <span class="node-option-left">
          <span class="node-option-check">${selected ? icon('check') : ''}</span>
          <span class="node-option-copy">
            <span class="node-option-name truncate" title="${esc(g.name)}">${esc(g.name)}</span>
            ${subText ? `<span class="node-option-sub truncate" title="${esc(subText)}">${esc(subText)}</span>` : ''}
          </span>
        </span>
        <span class="node-option-right">
          ${isCrossProfileSearch && g.profileName ? `<span class="node-profile-tag truncate" title="${esc(g.profileName)}">${esc(g.profileName)}</span>` : ''}
          ${isCurrent ? `<span class="node-current-tag">${esc(t(lang, 'nodeCurrentTag'))}</span>` : ''}
          ${kindLabel ? `<span class="node-meta-tag">${esc(kindLabel)}</span>` : ''}
          ${delayText ? `<span class="delay-badge tabular ${delayCls}">${esc(delayText)}</span>` : ''}
        </span>
      </button>
    `;
  };

  const renderNodeRow = (n) => {
    const selected = isSelected(n);
    const isCurrent =
      !selectedTarget && !selectedPolicy && n.isCurrentProfile && effectiveOutbound === n.name;
    const proto = formatNodeProtocol(n.proxyKind);
    const delayText = formatDelay(n.delay);
    const delayCls = delayQualityClass(n.delay);
    return `
      <button type="button"
        class="node-option ${selected ? 'is-selected' : ''}"
        role="option"
        aria-selected="${selected}"
        data-action="${esc(action)}"
        data-policy="${esc(n.name)}"
        data-target-index="${n.flatIndex}"
        ${extraDataset}
        ${disabled ? 'disabled' : ''}>
        <span class="node-option-left">
          <span class="node-option-check">${selected ? icon('check') : ''}</span>
          <span class="node-option-copy">
            <span class="node-option-name truncate" title="${esc(n.name)}">${esc(n.name)}</span>
          </span>
        </span>
        <span class="node-option-right">
          ${isCrossProfileSearch && n.profileName ? `<span class="node-profile-tag truncate" title="${esc(n.profileName)}">${esc(n.profileName)}</span>` : ''}
          ${isCurrent ? `<span class="node-current-tag">${esc(t(lang, 'nodeCurrentTag'))}</span>` : ''}
          ${proto ? `<span class="node-meta-tag">${esc(proto)}</span>` : ''}
          ${delayText ? `<span class="delay-badge tabular ${delayCls}">${esc(delayText)}</span>` : ''}
        </span>
      </button>
    `;
  };

  if (profiles.length > 0) {
    sections.push(`
      <div class="node-section-label">${esc(t(lang, 'nodeSectionProfile'))}</div>
      ${profiles.map(renderProfileRow).join('')}
    `);
  }

  if (lbGroups.length > 0) {
    sections.push(`
      <div class="node-section-label">${esc(t(lang, 'nodeSectionLb'))}</div>
      ${lbGroups.map(renderLbRow).join('')}
    `);
  }

  if (groups.length > 0) {
    sections.push(`
      <div class="node-section-label">${esc(t(lang, 'nodeSectionGroups'))}</div>
      ${groups.map(renderGroupRow).join('')}
    `);
  }

  if (nodes.length > 0) {
    sections.push(`
      <div class="node-section-label">${esc(t(lang, 'nodeSectionNodes'))}</div>
      ${nodes.map(renderNodeRow).join('')}
    `);
  }

  const activeCategory = targets.categories.find((c) => c.key === categoryKey);
  const showProviderHint =
    !String(query || '').trim() &&
    activeCategory?.isCurrent &&
    nodes.length === 0 &&
    targets.nodes.length === 0 &&
    targets.hasUnroutableProviderNodes;

  if (sections.length === 0) {
    if (tab === 'nodes' && showProviderHint) {
      sections.push(`<div class="muted-note picker-hint">${esc(t(lang, 'nodeProviderHint'))}</div>`);
    } else {
      sections.push(`<div class="picker-empty">${esc(t(lang, 'nodeNoMatch'))}</div>`);
    }
  } else if (tab === 'all' && showProviderHint) {
    sections.push(`<div class="muted-note picker-hint">${esc(t(lang, 'nodeProviderHint'))}</div>`);
  }

  return sections.join('');
}

function getSiteSelectionContext(site, targets) {
  const activeProfileId = activeProfileIdFromInspect();
  const currentOverride = findExactScopeRule(site);
  const activePolicy = currentOverride?.enabled ? currentOverride.policy : null;
  const isDirectActive = activePolicy === 'DIRECT';
  const isRejectActive = activePolicy === 'REJECT' || activePolicy === 'REJECT-DROP';
  const isProxyActive = Boolean(currentOverride?.enabled && !isDirectActive && !isRejectActive);
  const selectedTarget =
    isProxyActive && currentOverride?.target
      ? normalizeSiteTarget(currentOverride.target, activeProfileId)
      : null;
  const selectedPolicy = isProxyActive && !selectedTarget ? activePolicy : null;
  const selectedCategoryKey = isProxyActive
    ? categoryForSelection(targets, selectedTarget, selectedPolicy, activeProfileId)
    : null;
  return {
    currentOverride,
    activePolicy,
    isDirectActive,
    isRejectActive,
    isDefaultActive: !currentOverride,
    isProxyActive,
    selectedTarget,
    selectedPolicy,
    selectedCategoryKey,
    activeProfileId,
  };
}

function renderCurrentSitePickerList() {
  const site = state.inspect?.site;
  if (!site) return '';
  const lang = currentLang();
  const protectedLock = Boolean(state.inspect?.peko?.protected);
  const targets = collectProxyTargets(state.inspect);
  const sel = getSiteSelectionContext(site, targets);
  const effectiveCategory = resolveEffectiveCategoryKey(targets, state.nodeCategoryKey);
  const activeCat = targets.categories.find((c) => c.key === effectiveCategory) || targets.categories[0];
  const catItems = activeCat?.items || [];
  const hasGroups = catItems.some((i) => i.type === 'group' || i.type === 'load_balance_group');
  const hasNodes = catItems.some((i) => i.type === 'node');
  const effectiveTab =
    state.nodeTab === 'groups' && hasGroups
      ? 'groups'
      : state.nodeTab === 'nodes' && hasNodes
        ? 'nodes'
        : 'all';

  return renderPickerListHtml({
    lang,
    targets,
    query: state.nodeQuery,
    categoryKey: effectiveCategory,
    tab: effectiveTab,
    sortByDelay: state.nodeSortByDelay,
    action: 'apply-site-policy',
    selectedTarget: sel.selectedTarget,
    selectedPolicy: sel.selectedPolicy,
    activeProfileId: sel.activeProfileId,
    effectiveGroup: site.verdict === 'proxy' ? site.effective_policy : null,
    effectiveOutbound: site.verdict === 'proxy' ? site.effective_outbound : null,
    disabled: protectedLock || state.busy,
  });
}

function resolveSubhostRules(item, scopesSupported, callerApp) {
  const customRules = state.inspect?.custom_rules || [];
  const matchedById = item.custom_rule_id
    ? customRules.find((r) => r.id === item.custom_rule_id) || null
    : null;
  if (!scopesSupported) {
    return { activeRule: matchedById, scopedRule: matchedById };
  }
  const hostLower = String(item.host || '').trim().toLowerCase();
  const exactScoped =
    customRules.find(
      (r) =>
        r.enabled &&
        String(r.kind || '').trim().toUpperCase() === 'DOMAIN' &&
        String(r.payload || '').trim().toLowerCase() === hostLower &&
        scopeMatchesKind(r.scope, state.ruleScope, callerApp)
    ) || null;
  const scopedRule =
    exactScoped ||
    (matchedById && scopeMatchesKind(matchedById.scope, state.ruleScope, callerApp)
      ? matchedById
      : null);
  return { activeRule: matchedById, scopedRule };
}

function getSubhostSelectionContext(item, targets, customRuleOverride = undefined) {
  const activeProfileId = activeProfileIdFromInspect();
  const scopesSupported = supportsRuleScopes(state.inspect);
  const callerApp = detectCallerApp(state.inspect);
  const customRule =
    customRuleOverride !== undefined
      ? customRuleOverride
      : resolveSubhostRules(item, scopesSupported, callerApp).scopedRule;
  const hasScopedCustom = Boolean(customRule && customRule.enabled);
  const normalizedTarget =
    (scopesSupported ? hasScopedCustom : item.has_custom_rule) && customRule?.target
      ? normalizeSiteTarget(customRule.target, activeProfileId)
      : null;
  const proxySelectedTarget =
    normalizedTarget && normalizedTarget.kind !== 'direct' && normalizedTarget.kind !== 'reject'
      ? normalizedTarget
      : null;
  const rawPolicy =
    (scopesSupported ? hasScopedCustom : item.has_custom_rule) && !normalizedTarget
      ? customRule?.policy || (!scopesSupported ? item.policy : null) || null
      : null;
  const selectedPolicy =
    rawPolicy && rawPolicy !== 'DIRECT' && rawPolicy !== 'REJECT' && rawPolicy !== 'REJECT-DROP'
      ? rawPolicy
      : null;
  const selectedCategoryKey =
    proxySelectedTarget || selectedPolicy
      ? categoryForSelection(targets, proxySelectedTarget, selectedPolicy, activeProfileId)
      : null;
  return {
    customRule,
    selectedTarget: proxySelectedTarget,
    selectedPolicy,
    selectedCategoryKey,
    activeProfileId,
  };
}

function renderCurrentSubhostPickerList(host) {
  const lang = currentLang();
  const protectedLock = Boolean(state.inspect?.peko?.protected);
  const targets = collectProxyTargets(state.inspect);
  const item = (state.inspect?.sub_hosts || []).find((s) => s.host === host);
  if (!item) return '';
  const sel = getSubhostSelectionContext(item, targets);
  const effectiveCategory = resolveEffectiveCategoryKey(targets, state.subhostCategoryKey);

  return renderPickerListHtml({
    lang,
    targets,
    query: state.subhostQuery,
    categoryKey: effectiveCategory,
    tab: 'all',
    sortByDelay: state.nodeSortByDelay,
    action: 'subhost-rule',
    extraDataset: `data-host="${esc(host)}"`,
    selectedTarget: sel.selectedTarget,
    selectedPolicy: sel.selectedPolicy,
    activeProfileId: sel.activeProfileId,
    effectiveGroup: item.verdict === 'proxy' ? item.policy : null,
    effectiveOutbound: item.verdict === 'proxy' ? item.outbound : null,
    disabled: protectedLock || state.busy,
  });
}

function renderNodePickerPanel(lang, site, targets, sel, protectedLock) {
  const scopeTarget = state.scope === 'domain-suffix' ? `*.${site.root_domain}` : site.host;
  const scopesSupported = supportsRuleScopes(state.inspect);
  const callerApp = detectCallerApp(state.inspect);
  const activeRuleScope = scopesSupported
    ? buildRuleScopePayload(state.ruleScope, callerApp) || { kind: 'global' }
    : null;
  const pickerScopeHint = activeRuleScope
    ? t(lang, 'nodePickerApplyToScoped', {
        target: scopeTarget,
        scope: formatScopeLabel(activeRuleScope, lang),
      })
    : t(lang, 'nodePickerApplyTo', { target: scopeTarget });
  const effectiveCategory = resolveEffectiveCategoryKey(targets, state.nodeCategoryKey);
  const activeCat = targets.categories.find((c) => c.key === effectiveCategory) || targets.categories[0];
  const catItems = activeCat?.items || [];
  const hasGroups = catItems.some((i) => i.type === 'group' || i.type === 'load_balance_group');
  const hasNodes = catItems.some((i) => i.type === 'node');
  const effectiveTab =
    state.nodeTab === 'groups' && hasGroups
      ? 'groups'
      : state.nodeTab === 'nodes' && hasNodes
        ? 'nodes'
        : 'all';

  return `
    <div class="node-picker">
      <div class="picker-head">
        <span class="picker-scope-hint mono truncate" title="${esc(pickerScopeHint)}">
          ${esc(pickerScopeHint)}
        </span>
        <div class="picker-tools">
          <button type="button"
            class="picker-tool-btn ${state.nodeSortByDelay ? 'is-active' : ''}"
            data-action="toggle-node-sort"
            aria-pressed="${state.nodeSortByDelay}">
            <span>${esc(t(lang, 'nodeSortDelay'))}</span>
          </button>
          <button type="button"
            class="picker-tool-btn ${state.testingDelay ? 'is-spinning' : ''}"
            data-action="test-delay"
            ${protectedLock || state.busy || state.testingDelay ? 'disabled' : ''}>
            ${icon('zap')}
            <span>${esc(t(lang, state.testingDelay ? 'testingDelay' : 'testDelay'))}</span>
          </button>
        </div>
      </div>

      ${renderProfileStripHtml(
        lang,
        targets,
        effectiveCategory,
        sel.selectedCategoryKey,
        'set-node-category'
      )}

      <div class="picker-search-wrap">
        ${icon('search')}
        <input type="search"
          class="picker-search-input"
          data-node-search
          placeholder="${esc(t(lang, 'nodeSearchPlaceholder'))}"
          value="${esc(state.nodeQuery)}"
          autocomplete="off"
          spellcheck="false" />
      </div>

      ${
        hasGroups && hasNodes
          ? `<div class="picker-tabs" role="tablist">
              <button type="button" role="tab" aria-selected="${effectiveTab === 'all'}"
                class="picker-tab-btn ${effectiveTab === 'all' ? 'is-active' : ''}"
                data-action="set-node-tab" data-tab="all">
                ${esc(t(lang, 'nodeTabAll'))}
              </button>
              <button type="button" role="tab" aria-selected="${effectiveTab === 'groups'}"
                class="picker-tab-btn ${effectiveTab === 'groups' ? 'is-active' : ''}"
                data-action="set-node-tab" data-tab="groups">
                ${esc(t(lang, 'nodeTabGroups'))}
              </button>
              <button type="button" role="tab" aria-selected="${effectiveTab === 'nodes'}"
                class="picker-tab-btn ${effectiveTab === 'nodes' ? 'is-active' : ''}"
                data-action="set-node-tab" data-tab="nodes">
                ${esc(t(lang, 'nodeTabNodes'))}
              </button>
            </div>`
          : ''
      }

      <div class="node-picker-list" data-node-picker-list role="listbox">
        ${renderCurrentSitePickerList()}
      </div>
    </div>
  `;
}

function renderFailurePrompt(lang, site, targets, protectedLock) {
  const mainError = state.tab?.mainError;
  const failedSet = new Set(state.tab?.failedHosts || []);
  const mainFailed = Boolean(
    (mainError && mainError.host === site.host) || failedSet.has(site.host)
  );
  const isBlocked = site.verdict === 'reject';

  if (!mainFailed && !isBlocked) return '';

  const proxyPolicy = targets.defaultPolicy;
  const hasProxyTargets = (targets.allItems || []).length > 0;

  let hintKey = 'failDirectHint';
  let primaryAction = !proxyPolicy && hasProxyTargets ? 'open-node-picker' : 'quick-proxy';
  let primaryLabel =
    !proxyPolicy && hasProxyTargets ? t(lang, 'chooseNode') : t(lang, 'switchToProxy');
  let primaryDisabled = (!proxyPolicy && !hasProxyTargets) || protectedLock || state.busy;
  let primaryPolicy = proxyPolicy || '';
  let secondaryAction = proxyPolicy && hasProxyTargets ? 'open-node-picker' : null;
  let secondaryLabel = proxyPolicy && hasProxyTargets ? t(lang, 'chooseNode') : null;
  let secondaryPolicy = '';

  if (isBlocked) {
    hintKey = 'failRejectHint';
    secondaryAction = 'apply-site-policy';
    secondaryLabel = t(lang, 'switchToDirect');
    secondaryPolicy = 'DIRECT';
  } else if (site.verdict === 'proxy') {
    hintKey = 'failProxyHint';
    if (hasProxyTargets) {
      primaryAction = 'open-node-picker';
      primaryLabel = t(lang, 'changeNode');
      primaryDisabled = protectedLock || state.busy;
      primaryPolicy = '';
      secondaryAction = 'apply-site-policy';
      secondaryLabel = t(lang, 'switchToDirect');
      secondaryPolicy = 'DIRECT';
    } else {
      primaryAction = 'apply-site-policy';
      primaryLabel = t(lang, 'switchToDirect');
      primaryDisabled = protectedLock || state.busy;
      primaryPolicy = 'DIRECT';
      secondaryAction = null;
      secondaryLabel = null;
    }
  }

  const errCode = mainFailed && mainError?.error ? mainError.error.replace(/^net::/, '') : '';

  return `
    <section class="alert-banner ${isBlocked ? 'is-danger' : 'is-warning'}" role="alert">
      <div class="alert-head">
        ${icon('alert')}
        <div class="alert-copy">
          <div class="alert-title">${esc(t(lang, 'failTitle'))}${errCode ? `<span class="alert-code mono">${esc(errCode)}</span>` : ''}</div>
          <div class="alert-desc">${esc(t(lang, hintKey))}</div>
        </div>
      </div>
      <div class="alert-actions">
        ${
          secondaryAction
            ? `<button type="button" class="secondary-btn"
                data-action="${secondaryAction}"
                ${secondaryPolicy ? `data-policy="${esc(secondaryPolicy)}"` : ''}
                ${protectedLock || state.busy ? 'disabled' : ''}>
                ${esc(secondaryLabel)}
              </button>`
            : ''
        }
        <button type="button" class="primary-btn"
          data-action="${primaryAction}"
          ${primaryPolicy ? `data-policy="${esc(primaryPolicy)}"` : ''}
          ${primaryDisabled ? 'disabled' : ''}>
          ${esc(primaryLabel)}
        </button>
      </div>
    </section>
  `;
}

function layerBadgeClass(layer) {
  switch (String(layer || '').trim().toLowerCase()) {
    case 'pinned':
      return 'is-pinned';
    case 'app_site':
      return 'is-app-site';
    case 'global_site':
      return 'is-global-site';
    case 'app_default':
      return 'is-app-default';
    case 'subscription':
      return 'is-subscription';
    default:
      return '';
  }
}

function renderRuleContextBadges(lang, layer, rawScope, compact = false) {
  const layerText = layer ? formatLayerLabel(layer, lang) : '';
  const layerCls = layer ? layerBadgeClass(layer) : '';
  const scopeNorm = rawScope ? normalizeRuleScope(rawScope) : null;
  const scopeText =
    rawScope && (scopeNorm?.kind === 'app' || !layerText) ? formatScopeLabel(rawScope, lang) : '';
  const compactCls = compact ? 'is-compact' : '';
  const html = [
    layerText ? `<span class="layer-badge ${compactCls} ${layerCls}">${esc(layerText)}</span>` : '',
    scopeText
      ? `<span class="scope-tag ${compactCls} truncate" title="${esc(scopeText)}">${esc(scopeText)}</span>`
      : '',
  ]
    .filter(Boolean)
    .join('');
  return { layerText, scopeText, html };
}

function renderRuleScopeSelector(lang, site, scopesSupported, callerApp) {
  if (!scopesSupported) return '';
  const appLabel = callerApp
    ? t(lang, 'ruleScopeAppNamed', { app: callerApp })
    : t(lang, 'ruleScopeApp');
  const hasAppRule = Boolean(
    callerApp &&
      findMatchingSiteRule(site, state.scope, 'app', callerApp, { supportsScopes: true })?.enabled
  );
  const hasGlobalRule = Boolean(
    findMatchingSiteRule(site, state.scope, 'global', callerApp, { supportsScopes: true })?.enabled
  );
  const hasPinnedRule = Boolean(
    findMatchingSiteRule(site, state.scope, 'pinned', callerApp, { supportsScopes: true })?.enabled
  );
  const hint = !callerApp
    ? t(lang, 'ruleScopeNoCallerHint')
    : state.ruleScope === 'pinned'
      ? t(lang, 'ruleScopePinnedHint')
      : '';

  return `
    <div class="rule-scope-block">
      <div class="rule-scope-row">
        <span class="rule-scope-label">${esc(t(lang, 'ruleScopeLabel'))}</span>
        <div class="rule-scope-switch" role="group" aria-label="${esc(t(lang, 'ruleScopeLabel'))}">
          <button type="button"
            class="rule-scope-btn ${state.ruleScope === 'app' ? 'is-active' : ''} ${hasAppRule ? 'has-rule' : ''}"
            data-action="set-rule-scope"
            data-rule-scope="app"
            aria-pressed="${state.ruleScope === 'app'}"
            title="${esc(callerApp ? appLabel : t(lang, 'ruleScopeNoCallerHint'))}"
            ${!callerApp ? 'disabled' : ''}>
            ${hasAppRule ? '<span class="rule-scope-dot"></span>' : ''}
            <span class="truncate">${esc(appLabel)}</span>
          </button>
          <button type="button"
            class="rule-scope-btn ${state.ruleScope === 'global' ? 'is-active' : ''} ${hasGlobalRule ? 'has-rule' : ''}"
            data-action="set-rule-scope"
            data-rule-scope="global"
            aria-pressed="${state.ruleScope === 'global'}"
            title="${esc(t(lang, 'ruleScopeGlobal'))}">
            ${hasGlobalRule ? '<span class="rule-scope-dot"></span>' : ''}
            <span>${esc(t(lang, 'ruleScopeGlobal'))}</span>
          </button>
          <button type="button"
            class="rule-scope-btn is-pinned ${state.ruleScope === 'pinned' ? 'is-active' : ''} ${hasPinnedRule ? 'has-rule' : ''}"
            data-action="set-rule-scope"
            data-rule-scope="pinned"
            aria-pressed="${state.ruleScope === 'pinned'}"
            title="${esc(t(lang, 'ruleScopePinnedHint'))}">
            ${hasPinnedRule ? '<span class="rule-scope-dot"></span>' : ''}
            <span>${esc(t(lang, 'ruleScopePinned'))}</span>
          </button>
        </div>
      </div>
      ${hint ? `<div class="rule-scope-hint ${state.ruleScope === 'pinned' && callerApp ? 'is-pinned' : ''}">${esc(hint)}</div>` : ''}
    </div>
  `;
}

function renderSiteView(lang) {
  const peko = state.inspect.peko;
  const site = state.inspect.site;
  const protectedLock = Boolean(peko.protected);
  const failedSet = new Set(state.tab?.failedHosts || []);

  if (!peko.running) {
    return `
      <section class="panel state-panel">
        <h2 class="state-title">${esc(t(lang, 'coreStoppedTitle'))}</h2>
        <p class="state-desc">${esc(t(lang, 'coreStoppedBody'))}</p>
        <div class="state-actions">
          <button type="button" class="primary-btn" data-action="start-core" ${protectedLock || state.busy ? 'disabled' : ''}>
            ${icon('power')}
            <span>${esc(state.busy ? t(lang, 'startingCore') : t(lang, 'startCore'))}</span>
          </button>
        </div>
      </section>
    `;
  }

  if (!site) {
    return `
      <section class="panel state-panel">
        <h2 class="state-title">${esc(t(lang, 'nonWebTitle'))}</h2>
        <p class="state-desc">${esc(t(lang, 'nonWebBody'))}</p>
      </section>
    `;
  }

  const favUrl = state.tab?.favIconUrl || '';
  const hasFavicon = /^https?:\/\//i.test(favUrl);
  const outboundTarget = site.effective_outbound || site.effective_policy || '';
  const delayMs = lookupOutboundDelay(outboundTarget);
  const delayText = formatDelay(delayMs);
  const delayClass = delayQualityClass(delayMs);
  const showOutboundName =
    outboundTarget &&
    !(site.verdict === 'direct' && outboundTarget === 'DIRECT') &&
    !(site.verdict === 'reject' && (outboundTarget === 'REJECT' || outboundTarget === 'REJECT-DROP'));

  const trafficSummary =
    site.live_count > 0
      ? t(lang, 'liveTrafficSummary', {
          count: site.live_count,
          up: formatBytes(site.live_upload),
          down: formatBytes(site.live_download),
        })
      : '';

  const showScopeToggle = !site.is_ip && site.host && site.root_domain && site.host !== site.root_domain;
  const targets = collectProxyTargets(state.inspect);
  const sel = getSiteSelectionContext(site, targets);
  const {
    currentOverride,
    activePolicy,
    isDirectActive,
    isRejectActive,
    isDefaultActive,
    isProxyActive,
    selectedTarget,
    activeProfileId,
  } = sel;
  const proxyPolicy = targets.defaultPolicy;
  const hasProxyTargets = (targets.allItems || []).length > 0;

  const triggerItem = isProxyActive
    ? targets.allItems.find((item) =>
        selectedTarget && item.target
          ? siteTargetsMatch(item.target, selectedTarget, activeProfileId)
          : item.isCurrentProfile && item.name === activePolicy
      )
    : null;
  let triggerDisplayText = '';
  let triggerTitle = '';
  let triggerDelayMs = null;

  if (isProxyActive) {
    const baseLabel =
      currentOverride?.target_label ||
      (triggerItem?.type === 'profile'
        ? `${triggerItem.profileName || triggerItem.name} · ${t(lang, 'targetBadgeProfile')}`
        : triggerItem && !triggerItem.isCurrentProfile && triggerItem.profileName
          ? `${triggerItem.profileName} · ${triggerItem.name}`
          : activePolicy);
    const resolvedLeaf =
      triggerItem &&
      (triggerItem.type === 'group' || triggerItem.type === 'load_balance_group') &&
      triggerItem.resolvedLeaf &&
      triggerItem.resolvedLeaf !== triggerItem.name
        ? triggerItem.resolvedLeaf
        : '';
    triggerDisplayText = resolvedLeaf ? `${baseLabel} · ${resolvedLeaf}` : baseLabel;
    triggerTitle = triggerDisplayText;
    triggerDelayMs =
      triggerItem?.delay ?? (triggerItem?.isCurrentProfile ? lookupOutboundDelay(activePolicy) : null);
  } else if (site.verdict === 'proxy' && outboundTarget) {
    triggerDisplayText =
      site.effective_policy && site.effective_policy !== outboundTarget
        ? `${site.effective_policy} · ${outboundTarget}`
        : outboundTarget;
    triggerTitle = triggerDisplayText;
    triggerDelayMs = delayMs;
  }

  const triggerDelayText = formatDelay(triggerDelayMs);
  const triggerDelayCls = delayQualityClass(triggerDelayMs);
  const modeLower = String(peko.mode || '').toLowerCase();
  const isNonRuleMode = modeLower === 'global' || modeLower === 'direct';

  const subHosts = [...(state.inspect.sub_hosts || [])].sort((a, b) => {
    const af = failedSet.has(a.host) ? 0 : 1;
    const bf = failedSet.has(b.host) ? 0 : 1;
    return af - bf;
  });
  const scopesSupported = supportsRuleScopes(state.inspect);
  const callerApp = detectCallerApp(state.inspect);
  const failedSubCount = subHosts.filter((item) => failedSet.has(item.host)).length;
  const conns = site.live_connections || [];
  const recentHistory = site.recent_history || [];
  const ruleLine = [site.effective_rule, site.effective_rule_payload].filter(Boolean).join(' · ');
  const siteRuleBadges = renderRuleContextBadges(lang, site.rule_layer, site.matched_scope, false);
  const activeCustomScopeBadge =
    isProxyActive && scopesSupported
      ? formatScopeLabel(
          currentOverride?.scope || buildRuleScopePayload(state.ruleScope, callerApp) || { kind: 'global' },
          lang
        )
      : t(lang, 'nodePinnedTag');

  const parts = [];

  if (protectedLock) {
    parts.push(`
      <div class="guard-strip">
        ${icon('shield')}
        <span>${esc(t(lang, 'guardNotice'))}</span>
      </div>
    `);
  }

  if (isNonRuleMode) {
    const modeNoticeKey = modeLower === 'global' ? 'modeNoticeGlobal' : 'modeNoticeDirect';
    parts.push(`
      <div class="inline-notice mode-notice">
        ${icon('alert')}
        <span class="mode-notice-text">${esc(t(lang, modeNoticeKey))}</span>
      </div>
    `);
  }

  parts.push(`
    <section class="panel site-panel">
      <div class="site-identity">
        <div class="site-favicon-wrap" data-favicon-wrap>
          ${
            hasFavicon
              ? `<img class="site-favicon" src="${esc(favUrl)}" alt="" data-favicon-img />`
              : icon('globe')
          }
        </div>
        <div class="site-title-col">
          <div class="site-host-row">
            <span class="site-host mono truncate" title="${esc(site.host)}">${esc(site.host)}</span>
            ${
              showScopeToggle
                ? `<div class="scope-switch" role="group">
                    <button type="button" class="scope-btn ${state.scope === 'domain-suffix' ? 'is-active' : ''}" data-action="set-scope" data-scope="domain-suffix" title="*.${esc(site.root_domain)}">${esc(t(lang, 'scopeRoot'))}</button>
                    <button type="button" class="scope-btn ${state.scope === 'domain' ? 'is-active' : ''}" data-action="set-scope" data-scope="domain" title="${esc(site.host)}">${esc(t(lang, 'scopeHost'))}</button>
                  </div>`
                : ''
            }
          </div>
          <div class="site-status-row">
            ${renderVerdictPill(lang, site.verdict)}
            ${showOutboundName ? `<span class="outbound-name truncate" title="${esc(outboundTarget)}">${esc(outboundTarget)}</span>` : ''}
            ${delayText ? `<span class="delay-badge tabular ${delayClass}">${esc(delayText)}</span>` : ''}
            ${trafficSummary ? `<span class="traffic-inline tabular truncate">${esc(trafficSummary)}</span>` : ''}
          </div>
          ${
            ruleLine || siteRuleBadges.html
              ? `<div class="site-rule-row">
                  <span class="site-rule-label">${esc(t(lang, 'ruleMatchedLabel'))}:</span>
                  ${ruleLine ? `<span class="site-rule-value mono truncate" title="${esc(ruleLine)}">${esc(ruleLine)}</span>` : ''}
                  ${siteRuleBadges.html}
                </div>`
              : ''
          }
        </div>
      </div>

      ${
        site.pac_bypassed
          ? `<div class="inline-notice">${icon('alert')}<span>${esc(t(lang, 'pacBypassNotice'))}</span></div>`
          : ''
      }

      ${renderRuleScopeSelector(lang, site, scopesSupported, callerApp)}

      <div class="access-grid" role="group" aria-label="Site access control">
        <button type="button"
          class="access-btn ${isDefaultActive ? 'is-active' : ''}"
          data-action="quick-default"
          ${isDefaultActive || protectedLock || state.busy ? 'disabled' : ''}>
          ${esc(t(lang, 'quickDefault'))}
        </button>
        <button type="button"
          class="access-btn is-direct ${isDirectActive ? 'is-active' : ''}"
          data-action="apply-site-policy"
          data-policy="DIRECT"
          ${protectedLock || state.busy ? 'disabled' : ''}>
          ${esc(t(lang, 'quickDirect'))}
        </button>
        <button type="button"
          class="access-btn is-proxy ${isProxyActive ? 'is-active' : ''}"
          data-action="${isProxyActive ? 'toggle-node-picker' : proxyPolicy ? 'quick-proxy' : 'open-node-picker'}"
          data-policy="${esc(proxyPolicy || '')}"
          ${!hasProxyTargets || protectedLock || state.busy ? 'disabled' : ''}>
          ${esc(t(lang, 'quickProxy'))}
        </button>
        <button type="button"
          class="access-btn is-reject ${isRejectActive ? 'is-active' : ''}"
          data-action="apply-site-policy"
          data-policy="REJECT"
          ${protectedLock || state.busy ? 'disabled' : ''}>
          ${esc(t(lang, 'quickReject'))}
        </button>
      </div>

      ${
        hasProxyTargets
          ? `<div class="node-selector">
              <button type="button"
                class="node-trigger ${isProxyActive ? 'is-custom' : ''} ${state.nodePickerOpen ? 'is-open' : ''}"
                data-action="toggle-node-picker"
                aria-expanded="${state.nodePickerOpen}">
                <span class="node-trigger-left">
                  <span class="node-trigger-label">${esc(t(lang, 'siteProxyLabel'))}</span>
                  ${isProxyActive ? `<span class="node-custom-pill">${esc(activeCustomScopeBadge)}</span>` : ''}
                </span>
                <span class="node-trigger-right">
                  ${
                    triggerDisplayText
                      ? `<span class="node-trigger-name truncate" title="${esc(triggerTitle)}">${esc(triggerDisplayText)}</span>`
                      : `<span class="node-trigger-placeholder truncate">${esc(t(lang, 'chooseNodePlaceholder'))}</span>`
                  }
                  ${triggerDelayText ? `<span class="delay-badge tabular ${triggerDelayCls}">${esc(triggerDelayText)}</span>` : ''}
                  <span class="collapse-chevron">${icon('chevron')}</span>
                </span>
              </button>
              ${state.nodePickerOpen ? renderNodePickerPanel(lang, site, targets, sel, protectedLock) : ''}
            </div>`
          : ''
      }
    </section>
  `);

  const failurePrompt = renderFailurePrompt(lang, site, targets, protectedLock);
  if (failurePrompt) {
    parts.push(failurePrompt);
  }

  if (subHosts.length > 0) {
    parts.push(`
      <section class="panel">
        <button type="button" class="collapse-toggle"
          data-action="toggle-subhosts"
          aria-expanded="${Boolean(state.expandedSubHosts)}">
          <span class="collapse-left">
            <span class="panel-title">${esc(t(lang, 'subHostsTitle'))}</span>
            <span class="count-pill tabular">${subHosts.length}</span>
            ${failedSubCount > 0 ? `<span class="count-pill is-warn tabular">${failedSubCount} ${esc(t(lang, 'badgeFailed'))}</span>` : ''}
          </span>
          <span class="collapse-chevron">${icon('chevron')}</span>
        </button>
        ${
          state.expandedSubHosts
            ? `<div class="section-body">
                ${subHosts
                  .map((item) => {
                    const hasErr = failedSet.has(item.host);
                    const verdictCls = hasErr
                      ? 'is-unknown'
                      : item.verdict === 'direct'
                        ? 'is-direct'
                        : item.verdict === 'reject'
                          ? 'is-reject'
                          : item.verdict === 'proxy'
                            ? 'is-proxy'
                            : 'is-unknown';
                    const routeText =
                      item.verdict === 'direct'
                        ? t(lang, 'verdictDirect')
                        : item.verdict === 'reject'
                          ? t(lang, 'verdictReject')
                          : item.outbound || item.policy || t(lang, 'verdictProxy');
                    const metaText = [
                      routeText,
                      item.bytes_total > 0 ? formatBytes(item.bytes_total) : '',
                    ]
                      .filter(Boolean)
                      .join(' · ');
                    const { activeRule, scopedRule } = resolveSubhostRules(item, scopesSupported, callerApp);
                    const hasActiveScopedRule = Boolean(
                      scopesSupported ? scopedRule && scopedRule.enabled : item.has_custom_rule
                    );
                    const scopedPolicy = scopedRule?.policy || '';
                    const isSubDirect = scopesSupported
                      ? Boolean(hasActiveScopedRule && scopedPolicy === 'DIRECT')
                      : Boolean(item.has_custom_rule && item.verdict === 'direct');
                    const isSubProxy = scopesSupported
                      ? Boolean(
                          hasActiveScopedRule &&
                            scopedPolicy &&
                            scopedPolicy !== 'DIRECT' &&
                            scopedPolicy !== 'REJECT' &&
                            scopedPolicy !== 'REJECT-DROP'
                        )
                      : Boolean(item.has_custom_rule && item.verdict === 'proxy');
                    const subBadges = scopesSupported && activeRule
                      ? renderRuleContextBadges(lang, activeRule.rule_layer, activeRule.scope, true)
                      : { html: '' };
                    const removeRuleId = scopesSupported
                      ? scopedRule?.id || ''
                      : item.custom_rule_id || '';
                    const isSubPickerOpen = state.subhostPickerHost === item.host;
                    const subProxyAction = isSubProxy || !proxyPolicy ? 'toggle-subhost-picker' : 'subhost-rule';
                    const subSel = isSubPickerOpen
                      ? getSubhostSelectionContext(item, targets, scopedRule)
                      : null;
                    const effectiveSubCategory = isSubPickerOpen
                      ? resolveEffectiveCategoryKey(targets, state.subhostCategoryKey)
                      : 'current';
                    const subPickerScopeHint =
                      isSubPickerOpen && scopesSupported
                        ? t(lang, 'nodePickerApplyToScoped', {
                            target: item.host,
                            scope: formatScopeLabel(
                              buildRuleScopePayload(state.ruleScope, callerApp) || { kind: 'global' },
                              lang
                            ),
                          })
                        : '';
                    return `
                      <div class="subhost-item">
                        <div class="subhost-row ${hasErr ? 'is-failed' : ''}">
                          <div class="subhost-info">
                            <div class="subhost-top">
                              <span class="status-dot ${verdictCls}"></span>
                              <span class="subhost-domain mono truncate" title="${esc(item.host)}">${esc(item.host)}</span>
                              ${hasErr ? `<span class="error-tag">${esc(t(lang, 'badgeFailed'))}</span>` : ''}
                            </div>
                            <div class="subhost-sub">
                              <span class="truncate">${esc(metaText)}</span>
                              ${subBadges.html}
                            </div>
                          </div>
                          <div class="subhost-actions">
                            <button type="button"
                              class="tiny-pill-btn ${isSubDirect ? 'is-active' : ''}"
                              data-action="subhost-rule"
                              data-host="${esc(item.host)}"
                              data-policy="DIRECT"
                              ${protectedLock || state.busy ? 'disabled' : ''}>
                              ${esc(t(lang, 'quickDirect'))}
                            </button>
                            ${
                              hasProxyTargets
                                ? `<div class="tiny-split-group ${isSubProxy ? 'is-active' : ''} ${isSubPickerOpen ? 'is-open' : ''}">
                                    <button type="button"
                                      class="tiny-pill-btn tiny-split-main ${isSubProxy ? 'is-active' : ''}"
                                      data-action="${subProxyAction}"
                                      data-host="${esc(item.host)}"
                                      ${isSubProxy ? '' : `data-policy="${esc(proxyPolicy || '')}"`}
                                      ${protectedLock || state.busy ? 'disabled' : ''}>
                                      ${esc(t(lang, 'quickProxy'))}
                                    </button>
                                    <button type="button"
                                      class="tiny-pill-btn tiny-split-caret ${isSubPickerOpen ? 'is-open' : ''}"
                                      data-action="toggle-subhost-picker"
                                      data-host="${esc(item.host)}"
                                      title="${esc(t(lang, 'subhostPickNodeTitle'))}"
                                      aria-expanded="${isSubPickerOpen}"
                                      ${protectedLock || state.busy ? 'disabled' : ''}>
                                      ${icon('chevron')}
                                    </button>
                                  </div>`
                                : ''
                            }
                            ${
                              removeRuleId
                                ? `<button type="button" class="tiny-pill-btn"
                                    data-action="remove-rule"
                                    data-rule-id="${esc(removeRuleId)}"
                                    data-host="${esc(item.host)}"
                                    title="${esc(t(lang, 'quickDefault'))}"
                                    ${protectedLock || state.busy ? 'disabled' : ''}>
                                    ${esc(t(lang, 'quickDefault'))}
                                  </button>`
                                : ''
                            }
                          </div>
                        </div>
                        ${
                          isSubPickerOpen
                            ? `<div class="subhost-picker">
                                ${subPickerScopeHint ? `<div class="picker-scope-hint mono truncate" title="${esc(subPickerScopeHint)}">${esc(subPickerScopeHint)}</div>` : ''}
                                ${renderProfileStripHtml(
                                  lang,
                                  targets,
                                  effectiveSubCategory,
                                  subSel?.selectedCategoryKey || null,
                                  'set-subhost-category'
                                )}
                                <div class="picker-search-wrap is-compact">
                                  ${icon('search')}
                                  <input type="search"
                                    class="picker-search-input"
                                    data-subhost-search
                                    data-host="${esc(item.host)}"
                                    placeholder="${esc(t(lang, 'nodeSearchPlaceholder'))}"
                                    value="${esc(state.subhostQuery)}"
                                    autocomplete="off"
                                    spellcheck="false" />
                                </div>
                                <div class="node-picker-list subhost-picker-list" data-subhost-picker-list role="listbox">
                                  ${renderCurrentSubhostPickerList(item.host)}
                                </div>
                              </div>`
                            : ''
                        }
                      </div>
                    `;
                  })
                  .join('')}
              </div>`
            : ''
        }
      </section>
    `);
  }

  if (conns.length > 0 || site.live_count > 0 || recentHistory.length > 0) {
    const showLive = conns.length > 0 || site.live_count > 0;
    const sectionTitle = showLive ? t(lang, 'connectionsTitle') : t(lang, 'recentRequestsTitle');
    const sectionCount = showLive ? site.live_count : recentHistory.length;
    parts.push(`
      <section class="panel">
        <button type="button" class="collapse-toggle"
          data-action="toggle-connections"
          aria-expanded="${Boolean(state.expandedConnections)}">
          <span class="collapse-left">
            <span class="panel-title">${esc(sectionTitle)}</span>
            <span class="count-pill tabular">${sectionCount}</span>
          </span>
          <span class="collapse-chevron">${icon('chevron')}</span>
        </button>
        ${
          state.expandedConnections
            ? `<div class="section-body">
                ${
                  showLive
                    ? conns
                        .map((c) => {
                          const target = `${c.host}${c.destination_port ? `:${c.destination_port}` : ''}`;
                          const meta = [
                            c.outbound || c.policy,
                            `↓${formatBytes(c.download)} ↑${formatBytes(c.upload)}`,
                          ]
                            .filter(Boolean)
                            .join(' · ');
                          return `
                            <div class="conn-row">
                              <div class="conn-main">
                                <div class="conn-host mono truncate" title="${esc(target)}">${esc(target)}</div>
                                <div class="conn-meta tabular truncate" title="${esc(meta)}">${esc(meta)}</div>
                              </div>
                              <button type="button" class="icon-btn"
                                data-action="close-connection"
                                data-conn-id="${esc(c.id)}"
                                title="${esc(t(lang, 'closeOneTitle'))}"
                                ${protectedLock || state.busy ? 'disabled' : ''}>
                                ${icon('close')}
                              </button>
                            </div>
                          `;
                        })
                        .join('')
                    : recentHistory
                        .map((item) => {
                          const failedOutcome = item.outcome && item.outcome !== 'Connected' && item.outcome !== 'Ok';
                          const meta = [
                            item.outbound || item.policy,
                            [item.rule, item.rule_payload].filter(Boolean).join(' '),
                          ]
                            .filter(Boolean)
                            .join(' · ');
                          return `
                            <div class="conn-row ${failedOutcome ? 'is-failed' : ''}">
                              <div class="conn-main">
                                <div class="subhost-top">
                                  <span class="conn-host mono truncate" title="${esc(item.host)}">${esc(item.host)}</span>
                                  ${failedOutcome ? `<span class="error-tag">${esc(t(lang, 'outcomeFailed'))}</span>` : ''}
                                </div>
                                <div class="conn-meta tabular truncate" title="${esc(meta)}">${esc(meta)}</div>
                              </div>
                            </div>
                          `;
                        })
                        .join('')
                }
                ${
                  conns.length > 1
                    ? `<div class="form-actions">
                        <button type="button" class="mini-btn is-danger"
                          data-action="close-site-connections"
                          ${protectedLock || state.busy ? 'disabled' : ''}>
                          ${esc(t(lang, 'connectionsCloseAll'))}
                        </button>
                      </div>`
                    : ''
                }
              </div>`
            : ''
        }
      </section>
    `);
  }

  return parts.join('');
}

function renderFooter(lang) {
  const themePref = state.prefs.themeOverride;
  const themeIcon = themePref === 'dark' ? 'moon' : themePref === 'light' ? 'sun' : 'monitor';
  const themeTitle =
    themePref === 'dark'
      ? t(lang, 'themeTitleDark')
      : themePref === 'light'
        ? t(lang, 'themeTitleLight')
        : t(lang, 'themeTitleSync');

  return `
    <footer class="app-footer">
      <button type="button" class="reload-toggle" data-action="toggle-auto-reload"
        title="${esc(t(lang, 'footerAutoReload'))}">
        <span class="switch-pill is-sm ${state.prefs.autoReloadOnRuleChange ? 'is-on' : ''}"></span>
        <span>${esc(t(lang, 'autoReloadLabel'))}</span>
      </button>
      <div class="footer-right">
        <button type="button" class="footer-pill-btn" data-action="cycle-theme" title="${esc(themeTitle)}">
          ${icon(themeIcon)}
        </button>
        <button type="button" class="footer-pill-btn" data-action="toggle-lang" title="${esc(t(lang, 'langToggleTitle'))}">
          <span>${esc(lang === 'zh-CN' ? 'EN' : '中')}</span>
        </button>
      </div>
    </footer>
  `;
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;
  const lang = currentLang();
  const hasSite = Boolean(!state.errorCode && state.inspect?.connected && state.inspect?.peko?.running && state.inspect?.site);
  const site = state.inspect?.site;
  const hasRichContent = Boolean(
    hasSite &&
      (state.nodePickerOpen ||
        Boolean(state.subhostPickerHost) ||
        (state.inspect?.sub_hosts || []).length > 0 ||
        (site?.live_connections || []).length > 0 ||
        (site?.recent_history || []).length > 0 ||
        (state.tab?.mainError && state.tab.mainError.host === site?.host))
  );
  root.className = hasSite
    ? hasRichContent
      ? 'app-shell is-site is-rich'
      : 'app-shell is-site'
    : 'app-shell';

  let bodyHtml = '';
  if (state.loading && !state.inspect && !state.errorCode) {
    bodyHtml = `
      <div class="panel" style="display:flex;flex-direction:column;gap:8px;">
        <div class="skeleton" style="width:52%;"></div>
        <div class="skeleton" style="width:100%;height:34px;"></div>
      </div>
    `;
  } else if (state.errorCode || !state.inspect?.connected) {
    bodyHtml = renderOnboardingOrOffline(lang);
  } else {
    bodyHtml = renderSiteView(lang);
  }

  root.innerHTML = `
    <main class="app-main">${bodyHtml}</main>
    ${renderFooter(lang)}
    <div class="toast ${state.toast ? 'is-visible' : ''} ${state.toast?.isError ? 'is-error' : ''}" role="status">
      <span class="truncate">${esc(state.toast?.message || '')}</span>
    </div>
  `;

  const favImg = root.querySelector('[data-favicon-img]');
  if (favImg) {
    favImg.addEventListener('error', () => {
      const wrap = root.querySelector('[data-favicon-wrap]');
      if (wrap) wrap.innerHTML = icon('globe');
    });
  }
  scheduleHostResize();
}

function focusPickerInput(selector) {
  const input = document.querySelector(selector);
  if (input) {
    input.focus();
    const len = input.value.length;
    input.setSelectionRange?.(len, len);
  }
}

function siteSwitchToast(lang, target, policy, item = null, scopePayload = null) {
  const scopeLabel = scopePayload ? formatScopeLabel(scopePayload, lang) : '';
  if (policy === 'DIRECT') {
    return scopeLabel
      ? t(lang, 'toastSwitchedScoped', { target, scope: scopeLabel, policy: t(lang, 'quickDirect') })
      : t(lang, 'toastSwitched', { target, policy: t(lang, 'quickDirect') });
  }
  if (policy === 'REJECT' || policy === 'REJECT-DROP') {
    return scopeLabel
      ? t(lang, 'toastSwitchedScoped', { target, scope: scopeLabel, policy: t(lang, 'quickReject') })
      : t(lang, 'toastSwitched', { target, policy: t(lang, 'quickReject') });
  }
  let display = policy;
  if (item) {
    if (item.type === 'profile') {
      display = `${item.profileName || item.name} · ${t(lang, 'targetBadgeProfile')}`;
    } else if (!item.isCurrentProfile && item.profileName) {
      display = `${item.profileName} · ${item.name}`;
    } else {
      display = item.name;
    }
  }
  return scopeLabel
    ? t(lang, 'toastNodeSwitchedScoped', { target, scope: scopeLabel, policy: display })
    : t(lang, 'toastNodeSwitched', { target, policy: display });
}

function siteRestoreToast(lang, target, ruleScope = null) {
  if (!supportsRuleScopes(state.inspect)) {
    return t(lang, 'toastRestored', { target });
  }
  const callerApp = detectCallerApp(state.inspect);
  const scopeLabel = formatScopeLabel(
    ruleScope || buildRuleScopePayload(state.ruleScope, callerApp) || { kind: 'global' },
    lang
  );
  return t(lang, 'toastRestoredScoped', { target, scope: scopeLabel });
}

function resolveClickedTargetAndPolicy(btn) {
  const targetIdx = btn.dataset.targetIndex;
  const targets = collectProxyTargets(state.inspect);
  const selectedItem =
    targetIdx !== undefined && targetIdx !== ''
      ? targets.allItems[Number(targetIdx)] || null
      : null;
  const policy = selectedItem ? selectedItem.name : btn.dataset.policy;
  const isNonBuiltinPolicy =
    Boolean(policy) && policy !== 'DIRECT' && policy !== 'REJECT' && policy !== 'REJECT-DROP';
  const resolvedItem =
    selectedItem || (isNonBuiltinPolicy ? targets.allByName?.get(policy) || null : null);
  return { policy, resolvedItem };
}

function resolveMutationScopePayload(lang) {
  const scopesSupported = supportsRuleScopes(state.inspect);
  if (!scopesSupported) return { ok: true, scopePayload: null };
  const callerApp = detectCallerApp(state.inspect);
  const scopePayload = buildRuleScopePayload(state.ruleScope, callerApp);
  if (!scopePayload) {
    showToast(`${t(lang, 'toastErrorPrefix')}${t(lang, 'ruleScopeNoCallerHint')}`, true);
    return { ok: false, scopePayload: null };
  }
  return { ok: true, scopePayload };
}

document.addEventListener('input', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;
  if (target.matches('[data-node-search]')) {
    state.nodeQuery = target.value;
    const list = document.querySelector('[data-node-picker-list]');
    if (list) {
      list.innerHTML = renderCurrentSitePickerList();
      scheduleHostResize();
    }
  } else if (target.matches('[data-subhost-search]')) {
    state.subhostQuery = target.value;
    const host = target.dataset.host || state.subhostPickerHost;
    const list = document.querySelector('[data-subhost-picker-list]');
    if (list && host) {
      list.innerHTML = renderCurrentSubhostPickerList(host);
      scheduleHostResize();
    }
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  const target = event.target;
  if (target instanceof HTMLInputElement && target.matches('[data-node-search]')) {
    event.preventDefault();
    if (state.nodeQuery) {
      state.nodeQuery = '';
      target.value = '';
      const list = document.querySelector('[data-node-picker-list]');
      if (list) list.innerHTML = renderCurrentSitePickerList();
      scheduleHostResize();
    } else {
      state.nodePickerOpen = false;
      render();
    }
    return;
  }
  if (target instanceof HTMLInputElement && target.matches('[data-subhost-search]')) {
    event.preventDefault();
    if (state.subhostQuery) {
      state.subhostQuery = '';
      target.value = '';
      const host = target.dataset.host || state.subhostPickerHost;
      const list = document.querySelector('[data-subhost-picker-list]');
      if (list && host) list.innerHTML = renderCurrentSubhostPickerList(host);
      scheduleHostResize();
    } else {
      state.subhostPickerHost = null;
      render();
    }
    return;
  }

  if (state.nodePickerOpen || state.subhostPickerHost) {
    event.preventDefault();
    state.nodePickerOpen = false;
    state.nodeQuery = '';
    state.subhostPickerHost = null;
    state.subhostQuery = '';
    render();
    return;
  }
  if (VIEW_MODE === 'overlay') {
    event.preventDefault();
    window.parent?.postMessage({ type: 'peko:overlay-close' }, '*');
  } else {
    window.close();
  }
});

document.addEventListener('click', async (event) => {
  const btn = event.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const lang = currentLang();

  switch (action) {
    case 'reconnect':
      await refreshInspect(false);
      break;
    case 'set-scope':
      state.scope = btn.dataset.scope || 'domain-suffix';
      render();
      break;
    case 'set-rule-scope': {
      const nextScope = btn.dataset.ruleScope;
      if (!nextScope) break;
      const callerApp = detectCallerApp(state.inspect);
      if (nextScope === 'app' && !callerApp) {
        showToast(`${t(lang, 'toastErrorPrefix')}${t(lang, 'ruleScopeNoCallerHint')}`, true);
        break;
      }
      state.ruleScope = nextScope;
      state.ruleScopeDirty = true;
      render();
      break;
    }
    case 'toggle-node-picker':
      state.nodePickerOpen = !state.nodePickerOpen;
      if (state.nodePickerOpen) {
        const site = state.inspect?.site;
        const targets = collectProxyTargets(state.inspect);
        const sel = getSiteSelectionContext(site, targets);
        if (sel.selectedCategoryKey) {
          state.nodeCategoryKey = sel.selectedCategoryKey;
        } else {
          state.nodeCategoryKey = resolveEffectiveCategoryKey(targets, state.nodeCategoryKey);
        }
        state.subhostPickerHost = null;
        state.subhostQuery = '';
      }
      render();
      if (state.nodePickerOpen) {
        focusPickerInput('[data-node-search]');
      }
      break;
    case 'open-node-picker': {
      const site = state.inspect?.site;
      const targets = collectProxyTargets(state.inspect);
      const sel = getSiteSelectionContext(site, targets);
      state.nodeCategoryKey = sel.selectedCategoryKey
        ? sel.selectedCategoryKey
        : resolveEffectiveCategoryKey(targets, state.nodeCategoryKey);
      state.nodePickerOpen = true;
      state.subhostPickerHost = null;
      state.subhostQuery = '';
      render();
      focusPickerInput('[data-node-search]');
      break;
    }
    case 'set-node-category':
      state.nodeCategoryKey = btn.dataset.category || 'current';
      state.nodeQuery = '';
      render();
      focusPickerInput('[data-node-search]');
      break;
    case 'set-subhost-category':
      state.subhostCategoryKey = btn.dataset.category || 'current';
      state.subhostQuery = '';
      render();
      focusPickerInput('[data-subhost-search]');
      break;
    case 'set-node-tab':
      state.nodeTab = btn.dataset.tab || 'all';
      render();
      focusPickerInput('[data-node-search]');
      break;
    case 'toggle-node-sort':
      state.nodeSortByDelay = !state.nodeSortByDelay;
      render();
      break;
    case 'test-delay': {
      if (state.testingDelay || state.busy) break;
      state.testingDelay = true;
      render();
      try {
        await sendMessage('test_group_delay', {});
        await refreshInspect(true);
        showToast(t(lang, 'toastDelayed'));
      } catch (error) {
        showToast(`${t(lang, 'toastErrorPrefix')}${error?.message || error}`, true);
      } finally {
        state.testingDelay = false;
        render();
      }
      break;
    }
    case 'toggle-subhost-picker': {
      const host = btn.dataset.host;
      if (!host) break;
      if (state.subhostPickerHost === host) {
        state.subhostPickerHost = null;
        state.subhostQuery = '';
        render();
      } else {
        const targets = collectProxyTargets(state.inspect);
        const subItem = (state.inspect?.sub_hosts || []).find((s) => s.host === host);
        const subSel = subItem ? getSubhostSelectionContext(subItem, targets) : null;
        state.subhostCategoryKey = subSel?.selectedCategoryKey
          ? subSel.selectedCategoryKey
          : resolveEffectiveCategoryKey(targets, state.subhostCategoryKey);
        state.subhostPickerHost = host;
        state.subhostQuery = '';
        state.nodePickerOpen = false;
        render();
        focusPickerInput('[data-subhost-search]');
      }
      break;
    }
    case 'copy-cmd':
      await copyText('install_cmd', btn.dataset.copy || '');
      break;
    case 'toggle-subhosts':
      state.expandedSubHosts = !state.expandedSubHosts;
      render();
      break;
    case 'toggle-connections':
      state.expandedConnections = !state.expandedConnections;
      render();
      break;
    case 'apply-site-policy':
    case 'quick-proxy': {
      const { policy, resolvedItem } = resolveClickedTargetAndPolicy(btn);
      const site = state.inspect?.site;
      if ((!policy && !resolvedItem?.target) || !site) break;
      const scopeResult = resolveMutationScopePayload(lang);
      if (!scopeResult.ok) break;
      const payload = scopePayloadForSite(site);
      await runMutation(
        async () => {
          const req = {
            match_type: state.scope,
            payload,
            policy: policy || '',
            close_connections: true,
          };
          if (resolvedItem?.target) req.target = resolvedItem.target;
          if (scopeResult.scopePayload) req.scope = scopeResult.scopePayload;
          const res = await sendMessage('set_site_rule', req);
          state.nodePickerOpen = false;
          state.nodeQuery = '';
          return res;
        },
        siteSwitchToast(lang, payload, policy, resolvedItem, scopeResult.scopePayload),
        true
      );
      break;
    }
    case 'quick-default': {
      const site = state.inspect?.site;
      const rule = findExactScopeRule(site);
      if (!rule) break;
      const target = rule.payload || site.host;
      await runMutation(
        async () => {
          const res = await sendMessage('remove_site_rule', {
            rule_id: rule.id,
            close_connections: true,
          });
          state.nodePickerOpen = false;
          state.nodeQuery = '';
          return res;
        },
        siteRestoreToast(lang, target, rule.scope),
        true
      );
      break;
    }
    case 'subhost-rule': {
      const host = btn.dataset.host;
      const { policy, resolvedItem } = resolveClickedTargetAndPolicy(btn);
      if (!host || (!policy && !resolvedItem?.target)) break;
      const scopeResult = resolveMutationScopePayload(lang);
      if (!scopeResult.ok) break;
      await runMutation(
        async () => {
          const req = {
            match_type: 'domain',
            payload: host,
            policy: policy || '',
            close_connections: true,
          };
          if (resolvedItem?.target) req.target = resolvedItem.target;
          if (scopeResult.scopePayload) req.scope = scopeResult.scopePayload;
          const res = await sendMessage('set_site_rule', req);
          state.subhostPickerHost = null;
          state.subhostQuery = '';
          return res;
        },
        siteSwitchToast(lang, host, policy, resolvedItem, scopeResult.scopePayload),
        true
      );
      break;
    }
    case 'remove-rule': {
      const ruleId = btn.dataset.ruleId;
      if (!ruleId) break;
      const targetHost = btn.dataset.host || state.inspect?.site?.host || '';
      const matchedRule = (state.inspect?.custom_rules || []).find((r) => r.id === ruleId);
      await runMutation(
        async () => {
          const res = await sendMessage('remove_site_rule', {
            rule_id: ruleId,
            close_connections: true,
          });
          if (state.subhostPickerHost && state.subhostPickerHost === btn.dataset.host) {
            state.subhostPickerHost = null;
            state.subhostQuery = '';
          }
          return res;
        },
        siteRestoreToast(lang, targetHost, matchedRule?.scope),
        true
      );
      break;
    }
    case 'close-connection': {
      const id = btn.dataset.connId;
      if (!id) break;
      await runMutation(
        () => sendMessage('close_connections', { id }),
        t(lang, 'toastClosedCount', { count: 1 }),
        false
      );
      break;
    }
    case 'close-site-connections': {
      const ids = (state.inspect?.site?.live_connections || []).map((c) => c.id);
      if (ids.length === 0) break;
      await runMutation(
        () => sendMessage('close_connections', { ids }),
        (res) => t(lang, 'toastClosedCount', { count: res?.closed ?? ids.length }),
        false
      );
      break;
    }
    case 'start-core':
      await runMutation(() => sendMessage('start_core', {}), t(lang, 'toastStarted'), false);
      break;
    case 'toggle-auto-reload': {
      const next = !state.prefs.autoReloadOnRuleChange;
      state.prefs = await sendMessage('set_prefs', { autoReloadOnRuleChange: next });
      render();
      break;
    }
    case 'cycle-theme': {
      const order = ['sync', 'light', 'dark'];
      const next = order[(order.indexOf(state.prefs.themeOverride) + 1) % order.length];
      state.prefs = await sendMessage('set_prefs', { themeOverride: next });
      applyThemeAndAccent();
      render();
      break;
    }
    case 'toggle-lang': {
      const next = currentLang() === 'zh-CN' ? 'en' : 'zh-CN';
      state.prefs = await sendMessage('set_prefs', { languageOverride: next });
      applyThemeAndAccent();
      render();
      break;
    }
  }
});

(async function init() {
  try {
    state.prefs = await sendMessage('get_prefs');
  } catch {
    // Fallback to default preferences.
  }
  applyThemeAndAccent();
  render();
  if (VIEW_MODE === 'overlay' && typeof ResizeObserver !== 'undefined') {
    const root = document.getElementById('app');
    if (root && !resizeObserverAttached) {
      resizeObserverAttached = true;
      new ResizeObserver(() => scheduleHostResize()).observe(root);
    }
  }
  await refreshInspect(false);
})();
